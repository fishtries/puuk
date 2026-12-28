"""Choose automatic Wave pages from an immutable audio index and listener-owned evidence.

Only the caller commits a page. Keep track IDs rather than vector offsets in the
session because WaveCatalog can be replaced between two requests.
"""
import random
import re
import unicodedata

import numpy as np

from repositories.base import read_connection, sqlite_batches
from repositories.wave import taste_snapshot
from repositories.wave_openings import recent_openings
from services import wave_starts
from services.taste_profile import track_weights


class VibeUnavailable(RuntimeError):
    """The audio index has not been published yet."""


# A handful of actual recordings preserve separate tastes better than their mean.
_MAX_ANCHORS = 8
# Permit a wider neighbourhood than the opening group, but don't fill a depleted
# session with unrelated tracks just because there is room on the page.
_MIN_FIT = wave_starts.MIN_SIMILARITY ** 2
_VERSION_SUFFIX = re.compile(r"(?:\([^()]*\)|\[[^\[\]]*\]|\s[-–—]\s.+)$")
_VERSION_TAG = re.compile(
    r"\b(?:mix|remix|remaster(?:ed)?|version|takes?|instrumental|acoustic|live|demo|"
    r"edit|mono|stereo|slowed|sped[ -]up|nightcore)\b"
)


def _work(title, primary, tid):
    """Conservative metadata proxy for a work, scoped to the lead artist."""
    name = " ".join(unicodedata.normalize("NFKC", title).casefold().split())
    while (suffix := _VERSION_SUFFIX.search(name)) and _VERSION_TAG.search(suffix[0]):
        name = name[:suffix.start()].strip()
    return (primary, name) if name and primary else (None, tid)


def _metadata(conn, ids):
    """Look up live titles and all credits in batches, without loading track DTOs."""
    result = {}
    for batch in sqlite_batches(list(ids)):
        binds = ",".join("?" for _ in batch)
        rows = conn.execute(f"""
            SELECT t.id, t.title, t.artist, a.artist_id
            FROM tracks t LEFT JOIN track_artists a ON a.track_id=t.id
            WHERE t.id IN ({binds}) ORDER BY t.id, a.position
        """, batch)
        for tid, title, artist, credit in rows:
            if tid not in result:
                lead = credit or artist
                result[tid] = (_work(title, lead, tid), {lead} if lead else set())
            elif credit:
                result[tid][1].add(credit)
    return result


def _known(conn, user_id):
    """No client history cutoff. Hidden plays prevent repeats without being surfaced."""
    return conn.execute("""
        WITH known AS (
            SELECT track_id FROM user_history WHERE user_id=:uid
            UNION SELECT track_id FROM user_wave_feedback WHERE user_id=:uid AND provenance!='qa'
            UNION SELECT track_id FROM user_favorites WHERE user_id=:uid
            UNION SELECT t.id FROM user_saved_albums s JOIN tracks t ON t.album_id=s.album_id
                  WHERE s.user_id=:uid
            UNION SELECT pt.track_id FROM playlist_tracks pt WHERE pt.playlist_id IN (
                SELECT id FROM playlists WHERE user_id=:uid
                UNION SELECT s.playlist_id FROM user_saved_playlists s JOIN playlists p ON p.id=s.playlist_id
                      WHERE s.user_id=:uid AND p.is_public=1)
            UNION SELECT t.id FROM tracks t WHERE t.added_by_user_id=:uid AND (
                (SELECT role FROM users WHERE id=:uid)!='admin'
                OR EXISTS (SELECT 1 FROM telegram_track_imports i WHERE i.track_id=t.id))
        )
        SELECT t.id, t.title, COALESCE(a.artist_id, t.artist) FROM known k
        JOIN tracks t ON t.id=k.track_id
        LEFT JOIN track_artists a ON a.track_id=t.id AND a.position=0
    """, {"uid": user_id})


def known_on_replay(user_id, track_ids):
    """Filter a lost Discoveries response against listens on other devices.

    Keep the committed order and cursor. Only retries need this extra read,
    since fresh pages already used the listener's current library.
    """
    with read_connection() as conn:
        works = {work: tid for tid, (work, _) in _metadata(conn, track_ids).items()}
        return {works[key] for tid, title, artist in _known(conn, user_id)
                if (key := _work(title, artist, tid)) in works}


def _period(conn, user_id, *, vault):
    # A pending autoplay start is not an endorsement. Pair modern history with
    # its outcome, and retain manual and legacy plays with no outcome available.
    rows = conn.execute("""
        WITH listened AS (
            SELECT h.track_id, julianday(h.played_at) AS at FROM user_history h
            WHERE h.user_id=:uid AND h.hidden=0 AND COALESCE(h.context,'manual')!='wave'
              AND NOT EXISTS (SELECT 1 FROM user_wave_feedback f
                              WHERE f.user_id=:uid AND f.playback_id=h.playback_id)
            UNION ALL
            SELECT track_id, julianday(COALESCE(occurred_at,created_at)) FROM user_wave_feedback
            WHERE user_id=:uid AND event_type='finish' AND NOT wave_restarted
              AND provenance NOT IN ('qa','import')
            UNION ALL
            SELECT track_id, julianday(added_at) FROM user_favorites WHERE user_id=:uid AND :vault
        )
        SELECT track_id, MAX(at) AS last_play FROM listened WHERE at<=julianday('now')
        GROUP BY track_id HAVING (last_play<julianday('now','-14 days'))=:vault
        ORDER BY CASE WHEN :vault THEN COUNT(*) END DESC, last_play DESC, track_id LIMIT 128
    """, {"uid": user_id, "vault": vault})
    return [row[0] for row in rows]


def _starts(conn, user_id, request, state, catalog, blocked, unavailable, openings, rng):
    """Resolve the source once, before any of this session's autoplay enters history."""
    vibe = request["vibe"]
    if vibe in ("vault", "recent"):
        return [tid for tid in _period(conn, user_id, vault=vibe == "vault")
                if tid in catalog.index and tid not in blocked]

    snapshot = taste_snapshot(user_id)
    weights = track_weights(snapshot)

    def ranked(ids):
        return sorted((tid for tid in ids if tid in catalog.index and tid not in blocked),
                      key=lambda tid: (-weights.get(tid, 0), tid))

    if vibe == "favorites":
        return ranked(r[0] for r in conn.execute(
            "SELECT track_id FROM user_favorites WHERE user_id=?", (user_id,)))
    if vibe == "artist":
        # The displayed artist must actually participate in this listener's music.
        rows = conn.execute("""
            SELECT a.track_id FROM track_artists a WHERE a.artist_id=:artist AND (
                EXISTS (SELECT 1 FROM user_favorites WHERE user_id=:uid AND track_id=a.track_id)
                OR EXISTS (SELECT 1 FROM user_history WHERE user_id=:uid AND track_id=a.track_id AND hidden=0)
                OR EXISTS (SELECT 1 FROM user_wave_feedback WHERE user_id=:uid AND track_id=a.track_id
                           AND event_type='finish' AND provenance NOT IN ('qa','import') AND NOT wave_restarted))
        """, {"uid": user_id, "artist": request.get("artist_id")})
        return ranked(r[0] for r in rows)
    # Use the same durable support as wave_mix whenever we have it. A single
    # unconfirmed automatic start must not become a separate taste direction.
    personal = ranked(tid for tid, weight in weights.items() if weight > 1 or tid in snapshot["likes"])
    if not personal:
        personal = ranked({e["track_id"] for e in snapshot["events"] if e["track_id"] in weights
                           and (e["event_type"] == "finish" or e.get("context") != "wave")})
    if vibe == "other":
        reference = request.get("current_id")
        if reference not in catalog.index:
            reference = next(iter(personal), None)
        if not reference:
            return []
        state["contrast_from"] = reference
        # Commit to a contrasting *personal* direction once, not another reversal
        # every time a new current_id arrives.
        similarity = np.einsum("ij,j->i", catalog.vectors, catalog.vectors[catalog.index[reference]])
        alternatives = [tid for tid in personal if similarity[catalog.index[tid]] < wave_starts.MIN_SIMILARITY]
        if not alternatives:
            return []
        return [min(alternatives, key=lambda tid: similarity[catalog.index[tid]] - .1 * weights[tid])]
    if vibe == "discoveries":
        return personal

    group = catalog.shortlist(snapshot, unavailable, openings, set(), set(), rng=rng)
    if not group and not personal:
        available = [tid for tid in catalog.ids if tid not in unavailable]
        if available:
            group = [rng.choice(available)]
    return group[:1] + personal


def _anchors(catalog, seeds):
    """Let a small, distant taste survive hundreds of very similar favourites."""
    anchors = []
    for tid in seeds:
        vector = catalog.vectors[catalog.index[tid]]
        if all(np.dot(vector, catalog.vectors[catalog.index[key]]) < wave_starts.MIN_SIMILARITY
               for key in anchors):
            anchors.append(tid)
            if len(anchors) == _MAX_ANCHORS:
                break
    return anchors


def _react(state, events, issued):
    """One signal per issued song. A like survives that song's eventual finish."""
    signals = state.setdefault("signals", [])
    for event in events:
        tid, kind = event["track_id"], event["kind"]
        if tid not in issued:
            continue
        if kind == "finish" and [tid, "like"] in signals:
            continue
        signals[:] = [s for s in signals if s[0] != tid]
        signals.append([tid, kind])
        if kind == "skip" and len(signals) >= 2 and signals[-2][1] == "skip":
            del signals[:-2]
    del signals[:-6]


def _reaction_bias(catalog, signals):
    """A single skip nudges the next choice. Two release the previous direction."""
    weights = {"like": .42, "finish": .13, "skip": -.16}
    direction = np.zeros(catalog.vectors.shape[1], dtype=np.float32)
    for age, (tid, kind) in enumerate(reversed(signals)):
        if tid in catalog.index:
            direction += catalog.vectors[catalog.index[tid]] * (weights[kind] * .72 ** age)
    return direction / max(1., np.linalg.norm(direction) / .45)


def _rank(catalog, state, anchors, unavailable, openings, rng):
    """One N x (at most eight) cosine table per page. No pairwise catalogue matrix."""
    vectors = catalog.vectors
    positions = [catalog.index[tid] for tid in anchors]
    fit = np.einsum("ij,kj->ik", vectors, vectors[positions])
    focus = state.get("focus", anchors[0])
    focus = anchors.index(focus) if focus in anchors else 0
    base = fit.max(axis=1)
    base[base < _MIN_FIT] = -np.inf
    if "contrast_from" in state:
        origin = catalog.index.get(state["contrast_from"])
        if origin is None:
            raise VibeUnavailable("Missing contrast reference")
        original_fit = np.einsum("ij,j->i", vectors, vectors[origin])
        base[(original_fit >= wave_starts.MIN_SIMILARITY) | (original_fit >= base)] = -np.inf
    base[[catalog.index[tid] for tid in unavailable if tid in catalog.index]] = -np.inf
    rng_np = np.random.default_rng(rng.getrandbits(64))
    base += rng_np.uniform(0, .025, size=len(base))
    if not state["issued"]:
        for tid in openings:
            if tid in catalog.index:
                base[catalog.index[tid]] -= .5
    rotation = list(range(len(anchors)))
    signals = state["signals"]
    if signals:
        bias = np.einsum("ij,j->i", vectors, _reaction_bias(catalog, signals))
        base += bias
        if signals[-1][1] != "skip":
            focus = int(bias[positions].argmax())
        elif len(signals) > 1 and signals[-2][1] == "skip":
            # Do not rotate straight back to the rejected branch in the
            # second half of the page. A single-source vibe keeps its anchors.
            rejected = {int(fit[catalog.index[tid]].argmax()) for tid, _ in signals[-2:]
                        if tid in catalog.index}
            rotation = [i for i in rotation if i not in rejected] or rotation
            focus = max(rotation, key=lambda i: bias[positions[i]])
    return base, fit, focus, rotation


def _familiarity(history, seeds):
    """Open on a recognisable example. Let equally fitting neighbours compete
    immediately, with a soft preference against long runs of either kind.
    """
    if not history:
        return .12
    balance = sum((1 if tid in seeds else -1) * .6 ** age
                  for age, tid in enumerate(reversed(history[-4:])))
    return -.012 * balance


def _best_candidate(conn, catalog, scores, metadata, forbidden_works, recent):
    """Rerank a local neighbourhood by credits, including guests across pages.

    Only widen the search when no valid recording remains in the shortlist.
    A single-artist scene should not force scanning the entire catalogue for
    a different artist on every transition.
    """
    batch = 96
    while np.isfinite(scores).any():
        count = min(batch, len(scores))
        top = np.argpartition(-scores, count - 1)[:count]
        ids = [catalog.ids[i] for i in top if np.isfinite(scores[i])]
        metadata.update(_metadata(conn, set(ids).difference(metadata)))
        best = None
        for tid in ids:
            if tid not in metadata or metadata[tid][0] in forbidden_works:
                continue
            credits = metadata[tid][1]
            penalty = max((p for p, prior in zip((.6, .22, .1), reversed(recent))
                           if credits & prior), default=0)
            choice = (float(scores[catalog.index[tid]]) - penalty, tid)
            if best is None or choice > best:
                best = choice
        if best is not None:
            return best[1]
        scores[top] = -np.inf
        batch *= 2
    return None


def _select(conn, catalog, state, request, ranking, anchors, metadata, forbidden_works):
    base, fit, focus, rotation = ranking
    limit = request.get("limit", 8)
    result = []
    seeds = set(state["seeds"])
    seed_rows = [catalog.index[tid] for tid in seeds if tid in catalog.index]
    history = state["issued"][-4:]
    previous = [*state["issued"][-3:], *request.get("queued_ids", [])][-3:]
    recent = [metadata[tid][1] for tid in previous if tid in metadata]
    while len(result) < limit:
        scores = base + .55 * fit[:, focus]
        scores[seed_rows] += _familiarity(history, seeds)
        if result:
            last = catalog.index[result[-1]["id"]]
            scores += .18 * np.einsum("ij,j->i", catalog.vectors, catalog.vectors[last])
        tid = _best_candidate(conn, catalog, scores, metadata, forbidden_works, recent)
        if tid is None:
            break
        history.append(tid)
        i = catalog.index[tid]
        work, credits = metadata[tid]
        forbidden_works.add(work)
        base[i] = -np.inf
        recent = [*recent[-2:], credits]
        nearest = int(fit[i].argmax())
        result.append({"id": tid, "wave_trace": {
            "source": request["vibe"], "anchor_id": anchors[nearest],
            "similarity": round(float(fit[i, nearest]), 4),
        }})
        if request["vibe"] == "wave" and (len(state["issued"]) + len(result)) % 4 == 0:
            focus = rotation[(rotation.index(focus) + 1) % len(rotation)]
    state["focus"] = anchors[focus]
    state["issued"].extend(row["id"] for row in result)
    return result


def choose_page(user_id: int, request: dict, state: dict) -> list[dict]:
    catalog = wave_starts.catalog
    if catalog is None or not catalog.ids:
        raise VibeUnavailable("Wave catalog unavailable")

    issued = set(state.get("issued", []))
    rng = random.Random(f"{request['session_id']}:{len(issued)}")
    openings = set(recent_openings(user_id)) if not issued else set()
    _react(state, request.get("events", []), issued)
    current = request.get("current_id")
    heard = state.setdefault("heard", [])
    if current and current not in issued and current not in heard:
        heard.append(current)

    with read_connection() as conn:
        blocked = {r[0] for r in conn.execute("SELECT id FROM tracks WHERE audio_review_blocked=1")}
        blocked.update(r[0] for r in conn.execute("SELECT track_id FROM user_dislikes WHERE user_id=?", (user_id,)))
        unavailable = blocked.union(issued, heard, request.get("queued_ids", []), request.get("exclude_ids", []))
        metadata = _metadata(conn, unavailable)
        forbidden_works = {work for work, _ in metadata.values()}
        if request["vibe"] == "discoveries":
            for tid, title, artist in _known(conn, user_id):
                unavailable.add(tid)
                forbidden_works.add(_work(title, artist, tid))

        if "anchors" not in state:
            seeds = _starts(conn, user_id, request, state, catalog, blocked, unavailable, openings, rng)
            initial = _anchors(catalog, seeds)
            if request["vibe"] == "discoveries":
                # Sample interests, not recordings. A niche with one reliable
                # example deserves a chance even against hundreds of likes.
                rng.shuffle(initial)
            state.update(anchors=initial, seeds=seeds[:128], issued=[])
        anchors = [tid for tid in state["anchors"] if tid in catalog.index and tid not in blocked]
        if len(anchors) != len(state["anchors"]):
            remaining = [tid for tid in state["seeds"] if tid in catalog.index and tid not in blocked]
            anchors = _anchors(catalog, anchors + remaining)
            state["anchors"] = anchors
        if not anchors:
            return []
        ranking = _rank(catalog, state, anchors, unavailable, openings, rng)
        if request["vibe"] == "artist":
            base = ranking[0]
            for row in conn.execute("SELECT track_id FROM track_artists WHERE artist_id=?",
                                    (request["artist_id"],)):
                if row[0] in catalog.index:
                    base[catalog.index[row[0]]] += .04 if issued else .25
        return _select(conn, catalog, state, request, ranking, anchors, metadata, forbidden_works)
