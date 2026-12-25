"""Rank the first audible track of a Wave. The shared index holds no user data."""
import asyncio
from collections import Counter
from datetime import datetime, timedelta, timezone
import logging
import random
import time

import numpy as np

from config import COLLECTION_NAME
from repositories.base import get_connection, get_catalog_version
from services.media_locations import qdrant_point_id
from services.taste_profile import instant

# Initial hypotheses, shared by the live selector and the isolated comparison.
MIN_NEIGHBOURS = 3
MIN_SIMILARITY = .80
KNOWN_PRIOR = .5
UNEXPLORED_PRIOR = .05
SIMILARITY_COST = 8.
LEGACY_GAP = timedelta(minutes=45)


def evidence(snapshot):
    """Credit the beginning of the first run of three finishes once per search.

    Old clients didn't record search IDs. Split their Wave runs on manual
    playback or a long gap and keep each client's history independent.
    """
    now = datetime.now(timezone.utc)
    events = []
    for event in snapshot['events']:
        if event.get('provenance') in ('qa', 'import') or event.get('event_type') == 'like':
            continue
        try:
            at = instant(event['ts'])
            if at > now or instant(event.get('received_at', at)) > now:
                continue
        except (KeyError, ValueError, TypeError, AttributeError):
            continue
        events.append((at, event.get('event_order', 0), event))

    known = set(snapshot['likes'])
    wins = Counter()
    runs, last, legacy = {}, {}, {}
    for at, _, event in sorted(events, key=lambda row: row[:2]):
        track = str(event['track_id'])
        finished = event['event_type'] == 'finish'
        if finished:
            known.add(track)
        client = event.get('client')
        if event.get('context') != 'wave':
            last.pop(client, None)
            continue
        search = event.get('wave_search_id')
        if not search:
            if client not in last or at - last[client] > LEGACY_GAP:
                legacy[client] = object()
            last[client] = at
            search = legacy[client]
        key = (client, search)
        run = runs.setdefault(key, [])
        if len(run) == 3:
            continue
        if not finished or event.get('wave_opening'):
            run.clear()
        if finished:
            run.append(track)
            if len(run) == 3:
                wins[run[0]] += 1
    return known, wins


class WaveCatalog:
    """Deterministic cosine neighbourhoods, without an N by N distance matrix."""

    def __init__(self, ids, vectors):
        self.ids = tuple(ids)
        self.index = {tid: i for i, tid in enumerate(ids)}
        self.vectors = vectors  # unit length, same row order as ids
        free = np.ones(len(ids), dtype=bool)
        self.groups = []
        for i in range(len(ids)):
            if not free[i]:
                continue
            similar = np.einsum('ij,j->i', vectors, vectors[i]) >= MIN_SIMILARITY
            members = np.flatnonzero(similar & free)
            if len(members) >= MIN_NEIGHBOURS:
                free[members] = False
                self.groups.append(members)

    def weight_pairs(self, snapshot):
        """Return first-launch and restart weights from the same listening window."""
        known, wins = evidence(snapshot)
        # On the first launch, all weak evidence combined gets less weight
        # than one successful search, even with hundreds of one-off plays.
        scores = []
        for group in self.groups:
            votes = sum(wins[self.ids[i]] for i in group)
            supported = votes or any(self.ids[i] in known for i in group)
            scores.append(votes if supported else None)
        unknown = scores.count(None)
        prior = KNOWN_PRIOR / max(1, len(scores) - unknown)
        discovery = UNEXPLORED_PRIOR / max(1, unknown)
        # On an explicit change, different groups can still reflect the same
        # past mood. Give all past wins together at most the familiar prior.
        total = sum(votes for votes in scores if votes is not None)
        scale = KNOWN_PRIOR / max(1, total)
        return [(votes + prior, votes * scale + prior) if votes is not None
                else (discovery, discovery) for votes in scores]

    def weights(self, snapshot, *, restart=False):
        return [retry if restart else first for first, retry in self.weight_pairs(snapshot)]

    def _probe_similarity(self, vectors, probes):
        """Nearest audible attempt for each track, including ungrouped tracks."""
        similarity = np.zeros(len(vectors), dtype=np.float32)
        for key in probes:
            i = self.index.get(key)
            if i is None:
                continue
            np.maximum(similarity, np.einsum('ij,j->i', vectors, self.vectors[i]), out=similarity)
        return similarity

    def changed_direction(self, current, probes):
        """Only anchor a new run when both sides of the comparison are known."""
        i = self.index.get(current)
        if i is None or not any(key in self.index for key in probes):
            return False
        return self._probe_similarity(self.vectors[i:i + 1], probes)[0] < MIN_SIMILARITY

    def defer_repeats(self, tracks, probes):
        """Preserve mix order within both tiers and keep a playable fallback."""
        if not probes or len(tracks) < 2:
            return tracks
        rows = [self.index[str(p.id)] for p in tracks if str(p.id) in self.index]
        if not rows:
            return tracks
        close = self._probe_similarity(self.vectors[rows], probes) >= MIN_SIMILARITY
        later = {self.ids[i] for i, repeat in zip(rows, close) if repeat}
        return sorted(tracks, key=lambda p: str(p.id) in later)

    def shortlist(self, snapshot, hard, recent, queued, probes, *, rng=random):
        """Draw a direction first and rank individual recordings within it."""
        forbidden = hard | probes | snapshot['dislikes']
        similarity = self._probe_similarity(self.vectors, probes)
        novelty = np.exp(-SIMILARITY_COST * similarity**2)
        choices, weights = [], []
        for group, weight in zip(self.groups, self.weights(snapshot, restart=bool(probes))):
            candidates = [i for i in group if self.ids[i] not in forbidden]
            if not candidates:
                continue
            fresh = [i for i in candidates if self.ids[i] not in queued and self.ids[i] not in recent]
            eligible = fresh or [i for i in candidates if self.ids[i] not in queued] or candidates
            choices.append(eligible)
            # One outlier must not make a whole familiar group look new.
            # Keep heard groups eligible if the library has no better options.
            if probes:
                heard = any(self.ids[i] in probes for i in group)
                close = 1. if heard else float(similarity[eligible].mean())
                weight *= np.exp(-SIMILARITY_COST * close**2)
            weights.append(weight * (1. if fresh else .1))
        if not choices:
            return []
        picks = rng.choices(choices, weights=weights, k=1)[0]
        # Weighted shuffle without replacement. Similar neighbours still have
        # a chance if a mistaken grouping puts the desired beat next to a miss.
        picks.sort(key=lambda i: rng.expovariate(float(novelty[i])))
        return [self.ids[i] for i in picks[:8]]


def _ready_vectors(client, ids):
    """Release each Qdrant response before downloading the next page."""
    points = client.retrieve(collection_name=COLLECTION_NAME, ids=ids,
                             with_vectors=True, with_payload=['needs_embedding'], timeout=5)
    for point in sorted(points, key=lambda p: str(p.id)):
        if (point.payload or {}).get('needs_embedding') or point.vector is None:
            continue
        try:
            vec = np.asarray(point.vector, dtype=np.float32)
        except (TypeError, ValueError):
            continue
        if vec.shape != (400,) or not np.isfinite(vec).all():
            continue
        norm = np.linalg.norm(vec)
        if not np.isfinite(norm) or norm <= 0:
            continue
        yield str(point.id), vec / norm


def build_catalog(client, previous=None):
    """Recheck every Qdrant page before reusing an unchanged snapshot."""
    conn = get_connection()
    try:
        ids = [key for row in conn.execute('SELECT id FROM tracks ORDER BY id')
               if (key := qdrant_point_id(row[0])) is not None]
    finally:
        conn.close()
    keys, suffix = [], []
    comparable = previous is not None and previous.vectors.dtype == np.float32
    for offset in range(0, len(ids), 256):
        for key, row in _ready_vectors(client, ids[offset:offset+256]):
            i = len(keys)
            keys.append(key)
            # Save only the suffix from the first mismatch. The matching
            # prefix is available in the previous snapshot until publication.
            if (comparable and not suffix and i < len(previous.ids)
                    and previous.ids[i] == key and previous.vectors[i].tobytes() == row.tobytes()):
                continue
            suffix.append(row)
    if not keys:
        return None
    if comparable and not suffix and len(keys) == len(previous.ids):
        return previous
    prefix = len(keys) - len(suffix)
    vectors = np.empty((len(keys), 400), dtype=np.float32)
    if prefix:
        vectors[:prefix] = previous.vectors[:prefix]
    if suffix:
        np.stack(suffix, out=vectors[prefix:])
    return WaveCatalog(keys, vectors)


# One immutable snapshot per API process. The request path never scans Qdrant.
catalog = None


async def refresh_catalog(client):
    global catalog
    version, refresh_at = None, 0.
    while True:
        try:
            current = await asyncio.to_thread(get_catalog_version)
            if current != version or time.monotonic() >= refresh_at:
                new = await asyncio.to_thread(build_catalog, client, catalog)
                catalog = new
                if current != version:
                    logging.getLogger('uvicorn.error').info(
                        'Wave start index: %d tracks, %d groups',
                        len(new.ids) if new else 0, len(new.groups) if new else 0,
                    )
                version, refresh_at = current, time.monotonic() + 600
        except Exception:
            logging.getLogger(__name__).warning('Wave catalog refresh failed, retaining previous index', exc_info=True)
        await asyncio.sleep(60)
