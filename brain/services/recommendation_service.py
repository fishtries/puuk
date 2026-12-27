"""«Моя Волна» recommendations: hybrid vector search, BPM re-ranking, diversity penalty."""
import os
import logging
import random
import re
import sqlite3
from collections import Counter
from typing import Optional

import numpy as np
from qdrant_client import QdrantClient
from qdrant_client.models import Prefetch, RecommendQuery, RecommendInput, Filter, FieldCondition, MatchValue

import db
from repositories.artist_credits import get_credit_states, artist_id_for_name
from repositories.wave import (
    get_recent_artist_counts, recent_wave_exposure, wave_input_versions, wave_profile_metadata,
)
from config import QDRANT_CONNECTION, COLLECTION_NAME, WAVE_PERSONALIZATION_WEIGHT
from services import wave_transition
from user_profile import embedding_needs_refresh, get_or_compute_user_embedding

qdrant_client = QdrantClient(**QDRANT_CONNECTION)

client = qdrant_client  # historical alias used by tests and internal callers

# Ограничение размера пула кандидатов из Qdrant (защита от чрезмерной нагрузки).
# Запас соседей даёт выбор для персонализации и разнообразия внутри контекста.
CANDIDATE_POOL_FLOOR = 40
CANDIDATE_POOL_CEILING = 500
CANDIDATE_POOL_MULTIPLIER = 5

# Мягкий лимит треков одного исполнителя в одной пачке рекомендаций.
MAX_TRACKS_PER_ARTIST = 2

# Перемешивание кандидатов внутри групп почти равного score (controlled variety).
SELECT_BAND_SCORE_EPS = 0.02

# Размер пула для случайного выбора при cold start (вместо всегда первой точки).
SCROLL_POOL_SIZE = 50


def _artist_from_file_path(file_path: Optional[str]) -> Optional[str]:
    """
    Извлечение исполнителя из имени файла вида "Artist - Title.ext".
    Без обращения к диску. Если разделителя нет, имя файла не считается
    исполнителем: иначе каждый трек получил бы искусственного «артиста».
    """
    if not file_path:
        return None
    name = os.path.splitext(os.path.basename(file_path))[0]
    if " - " not in name:
        return None
    return name.split(" - ", 1)[0].strip() or None


_EDIT_VERSION = re.compile(r"\b(slowed|sped[ -]up|nightcore|acoustic|instrumental)\b", re.I)


def _edit_version(payload):
    title = payload.get("title") or os.path.basename(payload.get("file_path") or "")
    match = _EDIT_VERSION.search(title)
    return match[1].casefold().replace("-", " ") if match else None


class _ArtistResolver:
    """Per-request SQLite-first credit cache; missing rows use payload only."""

    def __init__(self):
        self._cache = {}
        self._failed = False

    @property
    def failed(self):
        return self._failed

    def prefetch(self, track_ids):
        missing = list(dict.fromkeys(str(t) for t in track_ids if str(t) not in self._cache))
        if not missing:
            return
        if self._failed:
            self._cache.update({tid: None for tid in missing})
            return
        try:
            states = get_credit_states('track', missing)
            for tid in missing:
                state = states.get(tid)
                self._cache[tid] = frozenset(a['id'] for a in state['artists']) if state is not None else None
        except Exception:
            logging.getLogger(__name__).warning('Artist credit lookup failed; using payload for this request', exc_info=True)
            self._failed = True
            self._cache.update({tid: None for tid in missing})

    def recent_counts(self, user_id):
        if not user_id or self._failed:
            return {}
        try:
            return get_recent_artist_counts(user_id, limit=5)
        except Exception:
            logging.getLogger(__name__).warning('Artist credit history lookup failed; omitting recent penalty', exc_info=True)
            self._failed = True
            return {}

    def keys(self, payload, track_id):
        cached = self._cache.get(str(track_id))
        if cached is not None:
            return cached
        payload = payload if isinstance(payload, dict) else {}
        if isinstance(payload.get('artists'), list):
            return frozenset(artist_id_for_name(a.get('name')) for a in payload['artists']
                             if isinstance(a, dict) and isinstance(a.get('name'), str) and artist_id_for_name(a['name']))
        name = payload.get('artist') or _artist_from_file_path(payload.get('file_path'))
        key = artist_id_for_name(name) if isinstance(name, str) else None
        return frozenset([key]) if key else frozenset()


def select_diverse_recommendations(
    scored_points: list,
    limit: int,
    max_tracks_per_artist: int = MAX_TRACKS_PER_ARTIST,
    resolver: Optional["_ArtistResolver"] = None,
    band_score_eps: float = 0.0,
    *,
    seed_artists: frozenset = frozenset(),
    allow_artist_refill: bool = True,
    rank_uncredited: bool = False,
) -> list:
    """
    Выбирает финальную пачку, ограничивая долю одного исполнителя.
    Если альтернатив нет — мягко ослабляет лимит, чтобы не вернуть пустой список.
    Кандидаты с известным исполнителем предпочитаются кандидатам без него.

    band_score_eps > 0 перемешивает кандидатов внутри группы близких по score,
    чтобы выдача не была каждый раз одинаковым топ-N (controlled variety).
    """
    if limit <= 0:
        return []

    resolver = resolver or _ArtistResolver()
    ordered = sorted(scored_points, key=lambda x: x.score, reverse=True)

    if band_score_eps > 0:
        ordered = _shuffle_score_bands(ordered, band_score_eps)

    resolver.prefetch([str(p.id) for p in ordered])
    keyed: list = []
    seen = set()
    unknown: list = []
    for point in ordered:
        track_id = str(point.id)
        if track_id in seen:
            continue
        seen.add(track_id)
        keys = resolver.keys(point.payload or {}, track_id)
        if not keys and rank_uncredited:
            # Share one allowance among uncredited tracks without fabricating artist metadata.
            keys = frozenset({None})
        if keys:
            keyed.append((keys, point))
        else:
            unknown.append(point)

    selected: list = []
    artist_counts = Counter(seed_artists)
    # Start with the highest-ranked different artist, then resume score order.
    if seed_artists:
        for index, (keys, _) in enumerate(keyed):
            if keys.isdisjoint(seed_artists):
                keyed.insert(0, keyed.pop(index))
                break

    for keys, point in keyed:
        if len(selected) >= limit:
            break
        if any(artist_counts[key] >= max_tracks_per_artist for key in keys):
            continue
        selected.append(point)
        artist_counts.update(keys)

    # Fallback 1: кандидаты с неизвестным исполнителем (не ломают diversity-группы).
    if len(selected) < limit:
        for point in unknown:
            if len(selected) >= limit:
                break
            selected.append(point)

    # Fallback 2: мягкое ослабление лимита исполнителя, если пачка всё ещё не набрана.
    if allow_artist_refill and len(selected) < limit:
        chosen = {str(point.id) for point in selected}
        for _, point in keyed:
            if len(selected) >= limit:
                break
            if str(point.id) in chosen:
                continue
            selected.append(point)
            chosen.add(str(point.id))

    return selected


def _shuffle_score_bands(ordered: list, band_score_eps: float) -> list:
    """
    Перемешивает кандидатов внутри групп с почти равным score (разница <= eps),
    сохраняя общий порядок сверху вниз. Качество ранжирования не искажает:
    обмен происходит только между практически равнозначными треками.
    """
    banded: list = []
    i = 0
    while i < len(ordered):
        anchor_score = ordered[i].score
        j = i + 1
        while j < len(ordered) and anchor_score - ordered[j].score <= band_score_eps:
            j += 1
        group = ordered[i:j]
        if len(group) > 1:
            random.shuffle(group)
        banded.extend(group)
        i = j
    return banded


def apply_diversity_penalty(
    scored_points: list,
    recent_artists: dict[str, int],
    penalty: float = 0.05,
    resolver: Optional["_ArtistResolver"] = None,
) -> list:
    """
    Снижает скор треков исполнителей, которые уже звучали в последних прослушиваниях пользователя.
    Предотвращает зацикливание Моей Волны на одном исполнителе (diversity boost).
    """
    if not recent_artists:
        scored_points.sort(key=lambda x: x.score, reverse=True)
        return scored_points

    resolver = resolver or _ArtistResolver()
    artist_counts = recent_artists
    resolver.prefetch([str(p.id) for p in scored_points])

    adjusted = []
    for p in scored_points:
        keys = resolver.keys(p.payload or {}, str(p.id))
        reps = max((artist_counts.get(key, 0) for key in keys), default=0)
        if reps > 0:
            p.score -= penalty * reps
        adjusted.append(p)

    adjusted.sort(key=lambda x: x.score, reverse=True)
    return adjusted


class WaveInputs:
    """One queue uses the first exposure time for each listening revision.

    Points and resolver failures belong to one neighbourhood.
    """

    def __init__(self, user_id, revision=None, *, exposure=None, snapshot=None):
        self.user_id = user_id
        self.snapshot = snapshot
        self._revision = revision
        self._catalog_version = None
        self._embedding = None
        self._exposure = exposure
        self._skipped_by_artist = None
        self._recent_artists = None

    @staticmethod
    def versions(user_id, *, conn=None):
        try:
            return wave_input_versions(user_id, conn=conn)
        except sqlite3.Error:
            logging.getLogger(__name__).warning("Could not verify Wave inputs", exc_info=True)
            return None, None

    def reusable_for(self, user_id):
        return self.user_id == user_id and self._revision is not None

    def current_snapshot(self):
        if self.snapshot is not None:
            revision, _ = self.versions(self.user_id)
            if revision is not None and self.snapshot.get('revision') == revision:
                return self.snapshot
        return None

    def embedding(self):
        if self._embedding is not None and self._revision is not None:
            # A Qdrant failure can return a stale vector. Retry on the next
            # neighbourhood unless this exact vector is still fresh in SQLite.
            try:
                metadata = wave_profile_metadata(self.user_id, self._revision, self._embedding)
                if not embedding_needs_refresh(metadata, self._revision):
                    return self._embedding
            except sqlite3.Error:
                logging.getLogger(__name__).warning("Could not verify Wave profile", exc_info=True)
        self._embedding = get_or_compute_user_embedding(self.user_id, client)
        return self._embedding

    def for_ranking(self):
        # Recheck after Qdrant, without keeping a SQLite transaction open during I/O.
        if self._revision is not None:
            revision, catalog = self.versions(self.user_id)
            if revision is None:
                return WaveInputs(self.user_id)
            if revision != self._revision:
                self._exposure = self._embedding = None
            if revision != self._revision or catalog != self._catalog_version:
                self._recent_artists = self._skipped_by_artist = None
            self._revision, self._catalog_version = revision, catalog
        return self

    def penalties(self, resolver, points):
        if self._exposure is None:
            self._exposure = recent_wave_exposure(self.user_id) if self.user_id is not None else {}
        ids = [str(p.id) for p in points]
        if self._skipped_by_artist is not None:
            resolver.prefetch(ids)
            if not resolver.failed:
                return self._exposure, self._skipped_by_artist

        skipped = [tid for tid, (_, early) in self._exposure.items() if early]
        resolver.prefetch(ids + skipped)
        # Each distinct skipped song counts once for each credited participant.
        counts = Counter(key for tid in skipped for key in resolver.keys({}, tid))
        if not resolver.failed:
            self._skipped_by_artist = counts
        return self._exposure, counts

    def recent_artists(self, resolver):
        if resolver.failed:
            return {}
        if self._recent_artists is None:
            counts = resolver.recent_counts(self.user_id)
            if resolver.failed:
                return {}
            self._recent_artists = counts
        return self._recent_artists


def get_smart_recommendations(
    current_track_id: str,
    limit: int,
    existing_track,
    dislike_ids: set = None,
    exclude_ids: set = None,
    queued_ids: set = None,
    user_id: Optional[int] = None,
    personalization_weight: float = WAVE_PERSONALIZATION_WEIGHT,
    personal_mix: bool = False,
    *,
    inputs: Optional[WaveInputs] = None,
    continuation: bool = False,
) -> list:
    """
    Гибридные векторные рекомендации:
    blend(current_track, user_embedding) с учетом BPM и штрафа за повторы исполнителей (diversity boost).

    Уровни исключений:
      dislike_ids — жёсткие (никогда не возвращаются);
      queued_ids — треки, уже стоящие в очереди клиента (не возвращаются,
                   пока есть хоть какие-то альтернативы);
      exclude_ids — недавно проигранное (ослабляется первым, только если
                    без него не набирается limit).
    """
    if inputs is None or not inputs.reusable_for(user_id):
        inputs = WaveInputs(user_id)

    # Определяем базовые значения
    seed = existing_track[0] if isinstance(existing_track, list) and existing_track else existing_track
    payload = getattr(seed, 'payload', None) or {}

    base_bpm = payload.get("bpm", 0)
    version = _edit_version(payload) if personal_mix else None

    # 1. Извлекаем вектор текущего трека
    current_vector = None
    try:
        vector = getattr(seed, 'vector', None)
        if vector is None:
            current_points = client.retrieve(
                collection_name=COLLECTION_NAME, ids=[current_track_id], with_vectors=True, with_payload=False
            )
            vector = current_points[0].vector if current_points else None
        if vector is not None:
            current_vector = np.array(vector, dtype=np.float32)
    except Exception as e:
        print(f"[SmartRec] Warning retrieving current track vector {current_track_id}: {e}")

    # Search a neighbourhood of the playing track first. Personalization can
    # reorder that neighbourhood, including when the user has no BPM metadata.
    ready_filter = Filter(must=[FieldCondition(key="needs_embedding", match=MatchValue(value=False))])
    withheld = (exclude_ids or set()) | (queued_ids or set()) | (dislike_ids or set())
    candidate_limit = min(CANDIDATE_POOL_CEILING,
                          max(CANDIDATE_POOL_FLOOR, limit * CANDIDATE_POOL_MULTIPLIER) + len(withheld))
    if version:
        # Alternate edits of the same recording style can lie outside the closest audio neighbours.
        candidate_limit = CANDIDATE_POOL_CEILING
    seed_credit = payload.get("artist") or _artist_from_file_path(payload.get("file_path"))
    seed_query = (current_vector.tolist() if current_vector is not None else
                  RecommendQuery(recommend=RecommendInput(positive=[current_track_id])))
    blended_query = None
    if current_vector is not None and user_id is not None and personalization_weight > 0:
        try:
            user_vec = inputs.embedding()
        except Exception:
            logging.getLogger(__name__).warning("Taste profile unavailable for Wave", exc_info=True)
            user_vec = None
        if user_vec is not None:
            blended = (1 - personalization_weight) * current_vector + personalization_weight * user_vec
            if np.linalg.norm(blended) > 0:
                blended_query = blended.tolist()

    def neighbours(size):
        prefetch = Prefetch(query=seed_query, filter=ready_filter, limit=size) if blended_query is not None else None
        return list(client.query_points(
            collection_name=COLLECTION_NAME, prefetch=prefetch, query=blended_query if blended_query is not None else seed_query,
            query_filter=ready_filter, limit=size, with_payload=True,
        ).points)

    candidate_points = neighbours(candidate_limit)
    exclude_ids = exclude_ids or set()
    queued_ids = queued_ids or set()
    resolver = _ArtistResolver()
    resolver.prefetch([current_track_id, *(p.id for p in candidate_points)])
    seed_artists = resolver.keys(payload, current_track_id)
    if len(candidate_points) == candidate_limit and candidate_limit < CANDIDATE_POOL_CEILING:
        fresh = [p for p in candidate_points if str(p.id) != str(current_track_id) and str(p.id) not in withheld]
        diverse = select_diverse_recommendations(
            fresh, limit, resolver=resolver, seed_artists=seed_artists, allow_artist_refill=False, rank_uncredited=personal_mix,
        )
        if len(diverse) < limit:
            try:
                candidate_points = neighbours(CANDIDATE_POOL_CEILING)
            except Exception:
                logging.getLogger(__name__).warning("Could not widen Wave neighbourhood", exc_info=True)

    recent_excluded = []
    queued_excluded = []
    seen_ids = set()

    inputs = inputs.for_ranking()
    exposure, skipped_by_artist = inputs.penalties(resolver, candidate_points)

    # 4. BPM re-ranking, жёсткие исключения (текущий трек, дизлайки, дубли)
    scored_points = []
    for p in candidate_points:
        track_id = str(p.id)
        if track_id == str(current_track_id):
            continue
        if track_id in seen_ids:
            continue
        if dislike_ids and track_id in dislike_ids:
            continue
        seen_ids.add(track_id)

        cand_payload = p.payload or {}
        t_bpm = cand_payload.get("bpm", base_bpm)
        if t_bpm == 0 or base_bpm == 0:
            bpm_diff = 0
        else:
            diff1 = abs(t_bpm - base_bpm)
            diff2 = abs(t_bpm - base_bpm * 2)
            diff3 = abs(t_bpm - base_bpm / 2)
            bpm_diff = min(diff1, diff2, diff3)

        penalty = bpm_diff * 0.005
        play_weight, _ = exposure.get(track_id, (0.0, False))
        artists = resolver.keys(cand_payload, track_id)
        skips = max((skipped_by_artist[key] for key in artists), default=0)
        repeat_penalty = 0.09 * min(play_weight, 3.0)
        skip_penalty = 0.06 * min(4, max(0, skips - 1))
        p.score -= penalty + repeat_penalty + skip_penalty
        if version and _edit_version(cand_payload) == version:
            p.score += 0.05
            edit_credit = cand_payload.get("artist") or _artist_from_file_path(cand_payload.get("file_path"))
            if seed_credit and edit_credit and seed_credit.casefold() == edit_credit.casefold():
                p.score += 0.12

        if track_id in queued_ids:
            queued_excluded.append(p)
        elif track_id in exclude_ids:
            recent_excluded.append(p)
        else:
            scored_points.append(p)

    recent_artists = inputs.recent_artists(resolver)

    # 5. Diversity penalty (избегание повторения недавних артистов)
    if recent_artists:
        scored_points = apply_diversity_penalty(
            scored_points, recent_artists, penalty=0.05, resolver=resolver
        )
    else:
        scored_points.sort(key=lambda x: x.score, reverse=True)

    compare_edges = continuation and wave_transition.FIELD in payload
    selected = select_diverse_recommendations(
        scored_points, max(wave_transition.SHORTLIST, limit) if compare_edges else limit,
        resolver=resolver, band_score_eps=SELECT_BAND_SCORE_EPS, seed_artists=seed_artists,
        rank_uncredited=personal_mix
    )
    if compare_edges:
        wave_transition.prefer_continuation(
            payload, selected, seed_artists, resolver, score_margin=2 * SELECT_BAND_SCORE_EPS,
        )
        del selected[limit:]

    # 6. Мягкое ослабление исключений, строго по уровням:
    #    6a. сначала недавно проигранное (exclude_ids);
    #    6b. только затем — треки из очереди (queued_ids), если всё ещё не хватает.
    for candidates in (recent_excluded, queued_excluded):
        if len(selected) >= limit or not candidates:
            continue
        if recent_artists:
            candidates = apply_diversity_penalty(
                candidates, recent_artists, penalty=0.05, resolver=resolver
            )
        else:
            candidates.sort(key=lambda x: x.score, reverse=True)

        chosen = {str(p.id) for p in selected}
        for point in candidates:
            if len(selected) >= limit:
                break
            if str(point.id) in chosen:
                continue
            selected.append(point)
            chosen.add(str(point.id))

    if os.getenv("WAVE_RECO_DEBUG"):
        known_keys = set().union(*(resolver.keys(p.payload or {}, str(p.id)) for p in selected))
        print(
            f"[SmartRec] user={user_id} track={current_track_id} "
            f"pool={len(candidate_points)} "
            f"skipped_recent={len(recent_excluded)} skipped_queued={len(queued_excluded)} "
            f"returned={len(selected)} unique_artists={len(known_keys)}"
        )

    return selected


def retrieve_track_point(track_id: str, with_payload: bool = True):
    """Возвращает список точек Qdrant для трека или пустой список."""
    try:
        return client.retrieve(
            collection_name=COLLECTION_NAME,
            ids=[track_id],
            with_payload=with_payload,
            with_vectors=True,
        )
    except Exception as exc:
        raise RuntimeError(str(exc))


def _pick_random_from_scroll(scroll_filter: Filter | None):
    """Скроллит пул точек и выбирает случайную — cold start без permanently-одинакового старта."""
    scroll_kwargs = dict(
        collection_name=COLLECTION_NAME,
        limit=SCROLL_POOL_SIZE,
        with_payload=True,
        with_vectors=False,
    )
    if scroll_filter is not None:
        scroll_kwargs["scroll_filter"] = scroll_filter

    records, _ = client.scroll(**scroll_kwargs)
    if not records:
        return []
    return [random.choice(records)]


def scroll_random_ready_track():
    """
    Случайный готовый трек (needs_embedding=false) из Qdrant с fallback на всю коллекцию.
    Выбор из пула вместо scroll(limit=1): первая точка коллекции возвращалась бы всегда.
    """
    picked = _pick_random_from_scroll(
        Filter(must=[FieldCondition(key="needs_embedding", match=MatchValue(value=False))])
    )
    if not picked:
        picked = _pick_random_from_scroll(None)
    return picked


def scroll_any_track():
    """Случайная точка коллекции (cold start /wave/next): пул вместо всегда первой точки."""
    return _pick_random_from_scroll(None)


def build_wave_track_payload(
    pick,
    base_url: str,
    fav_ids: set[str],
    db_track: Optional[dict] = None,
) -> dict:
    """Формирует JSON-ответ трека Волны из точки Qdrant с обогащением из SQLite.

    db_track позволяет пачкам (например /wave/queue) переиспользовать один
    batch-SELECT вместо отдельных db.get_track на каждый трек.
    """
    track_id = str(pick.id)
    if db_track is None:
        db_track = db.get_track(track_id)
    if not db_track:
        from services.media_locations import ensure_track_in_db
        db_track = ensure_track_in_db(track_id, pick.payload)
    if db_track and "artists" not in db_track:
        hydrated = db.get_tracks_by_ids([track_id]).get(track_id)
        if hydrated:
            db_track = {**db_track, **hydrated}
    if not db_track:
        from services.media_locations import extract_full_metadata
        title, artist, _, _, duration = extract_full_metadata(pick.payload.get("file_path", ""))
        file_path = pick.payload.get("file_path", "")
        cover_color = None
    else:
        title = db_track['title']
        artist = db_track['artist']
        file_path = db_track['file_path']
        cover_color = db_track.get('cover_color')
        duration = db_track.get('duration')

    payload = {
        "id": track_id,
        "track_id": track_id,
        "title": title,
        "artist": artist,
        "artist_id": db_track.get("artist_id") if db_track else None,
        "album_id": db_track.get("album_id") if db_track else None,
        "album": db_track.get("album") if db_track else None,
        "artists": db_track.get("artists", []) if db_track else pick.payload.get("artists", []),
        "artists_revision": db_track.get("artists_revision", 0) if db_track else 0,
        "album_artists": db_track.get("album_artists", []) if db_track else [],
        "album_artists_revision": db_track.get("album_artists_revision", 0) if db_track else 0,
        "duration": duration,
        "file_path": file_path,
        "bpm": pick.payload.get("bpm"),
        "stream_url": f"{base_url}/api/stream/{track_id}",
        "coverArt": f"{base_url}/api/cover/{track_id}",
        "cover_color": cover_color,
        "is_liked": track_id in fav_ids,
        "normalization_gain_db": db_track.get("normalization_gain_db") if db_track else pick.payload.get("normalization_gain_db"),
        "loudness_status": (db_track.get("loudness_status") if db_track else pick.payload.get("loudness_status")) or "pending",
        "loudness_lufs": db_track.get("loudness_lufs") if db_track else pick.payload.get("loudness_lufs"),
        "true_peak_db": db_track.get("true_peak_db") if db_track else pick.payload.get("true_peak_db"),
        "score": round(pick.score, 3),
    }
    if db_track:
        from repositories.recording_reviews import revision
        payload['audio_revision'] = revision(db_track)
    return payload
