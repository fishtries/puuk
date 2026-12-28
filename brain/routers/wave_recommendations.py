"""«Моя Волна» endpoints: next track, personalized queue."""
import logging
import random
from types import SimpleNamespace
import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from qdrant_client.http.exceptions import ApiException

import db
from auth import get_current_user
from config import COLLECTION_NAME, WAVE_PERSONALIZATION_WEIGHT, WAVE_START_PREFETCH_ENABLED, get_base_url
from repositories import interactions
from repositories.base import read_connection
from repositories.wave import recent_wave_exposure, taste_snapshot
from repositories.wave_openings import recent_openings, reserve_opening
from repositories.recording_reviews import blocked_track_ids
from services.offline_wave import rank_downloads
from services.aurora import point_hint, tag_hint
from services.media_locations import qdrant_point_id
from services import wave_mix, wave_starts
from routers import vibe_pages
from services.recommendation_service import (
    WaveInputs,
    build_wave_track_payload,
    client,
    get_smart_recommendations,
    retrieve_track_point,
)

router = APIRouter(prefix="/api/wave", tags=["wave-recommendations"])
router.include_router(vibe_pages.router)

# Максимум исключаемых ID за один запрос (protection против раздутого клиента).
MAX_EXCLUDE_IDS = 100


def _wave_track(pick, base_url, favorites, db_track=None):
    track = build_wave_track_payload(pick, base_url, favorites, db_track=db_track)
    hint = tag_hint(db_track) or point_hint(pick)
    if hint:
        track.update(hint)
    return track


def _normalize_exclude_ids(raw_ids: list[str] | None) -> set[str]:
    """Дедуплицирует и ограничивает список exclude_track_ids от клиента."""
    if not raw_ids:
        return set()
    cleaned = [track_id.strip() for track_id in raw_ids if track_id and track_id.strip()]
    return set(cleaned[-MAX_EXCLUDE_IDS:])


def _group_queue(catalog, inputs, limit, hard, recent, queued, probes, preview, trace):
    user_id = inputs.user_id
    ids = catalog.shortlist(inputs.snapshot, hard, recent, queued, probes)
    if not ids:
        return []
    # Keep rotation inside the sampled direction. Refresh the actual audio
    # metadata before starting, since the catalog is periodically rebuilt.
    live = db.get_tracks_by_ids(ids)
    if not live:
        return []
    try:
        points = client.retrieve(collection_name=COLLECTION_NAME,
                                 ids=[qdrant_point_id(tid) for tid in ids if tid in live],
                                 with_vectors=True, with_payload=True, timeout=3)
    except (ApiException, OSError):
        logging.getLogger(__name__).warning('Wave opening lookup failed', exc_info=True)
        return []
    ready = {str(p.id): p for p in points if p.vector is not None and not (p.payload or {}).get('needs_embedding')}
    available = [tid for tid in ids if tid in ready and tid in live]
    if not available:
        return []
    tid = available[0] if preview else reserve_opening(user_id, available, recent, queued)
    first = ready[tid]
    result = [SimpleNamespace(id=tid, payload=first.payload or {}, score=1.)]
    if limit > 1:
        try:
            neighbours = get_smart_recommendations(
                tid, limit - 1, first, dislike_ids=hard | probes, exclude_ids=recent,
                queued_ids=queued, user_id=user_id, personal_mix=True, inputs=inputs, continuation=True,
            )
            result.extend(catalog.defer_repeats(neighbours, probes))
        except (ApiException, OSError):
            # The player can refill from this head after a transient outage.
            logging.getLogger(__name__).warning('Wave continuation unavailable', exc_info=True)
    if trace is not None:
        for i, track in enumerate(result, 1):
            trace[str(track.id)] = dict(anchor_id=tid, source='group' if i == 1 else 'current',
                                        mix_position=i)
        trace[tid]['allow_preview'] = WAVE_START_PREFETCH_ENABLED
    return result


def _start_queue(user_id, last, limit, hard, recent, queued, *, trace=None, probes=None, preview=False):
    probes = probes or set()
    last = last or next(iter(db.get_user_listening_history(user_id, limit=1)), None)
    if last:
        hard = hard | {str(last)}
    with read_connection() as conn:
        revision, _ = WaveInputs.versions(user_id, conn=conn)
        exposure = recent_wave_exposure(user_id, conn=conn)
    avoid = recent | {tid for tid, (plays, skipped) in exposure.items() if plays >= 3 or skipped}
    withheld = avoid | set(recent_openings(user_id))
    catalog = wave_starts.catalog
    snapshot = taste_snapshot(user_id) if catalog is not None else None
    inputs = WaveInputs(user_id, revision, exposure=exposure, snapshot=snapshot)
    if catalog is not None:
        result = _group_queue(catalog, inputs, limit, hard, withheld, queued, probes, preview, trace)
        if result:
            return result
    # No complete groups yet, a tiny catalog, or recovery during refresh.
    previous = None
    if last and (point_id := qdrant_point_id(last)) is not None:
        records = retrieve_track_point(point_id)
        previous = records[0] if records else None
    hard = hard | probes
    points = wave_mix.mixed_queue(user_id, previous, True, max(limit, 8), hard, withheld, queued,
                                  trace=trace, inputs=inputs)
    if not points:
        return []
    ids = [str(p.id) for p in points]
    index = 0 if preview else ids.index(reserve_opening(user_id, ids, avoid, queued))
    return [points[index], *points[:index], *points[index + 1:]][:limit]


@router.get("/next")
def get_next_track(
    request: Request,
    current_track_id: str = Query(..., description="UUID текущего трека (или 'random' для старта)"),
    exclude_track_ids: list[str] = Query(default=[], description="ID недавно проигранных треков"),
    queued_track_ids: list[str] = Query(default=[], description="ID треков, уже стоящих в очереди клиента"),
    current_user: dict = Depends(get_current_user)
):
    """Возвращает следующий трек для «Моей волны» на основе CLAP-эмбеддингов с учетом дизлайков."""
    base_url = get_base_url(request)
    user_id = current_user["id"]
    dislike_ids = db.get_user_dislike_ids(user_id) | blocked_track_ids()
    exclude_ids = _normalize_exclude_ids(exclude_track_ids)
    queued_ids = _normalize_exclude_ids(queued_track_ids)
    if current_track_id.lower() == "random":
        points = _start_queue(user_id, None, 1, dislike_ids, exclude_ids, queued_ids)
        if not points:
            raise HTTPException(status_code=404, detail="Похожих треков не найдено.")
        pick = points[0]
        fav_ids = interactions.get_favorite_ids_for_tracks(user_id, [str(pick.id)])
        return _wave_track(pick, base_url, fav_ids)

    try:
        uuid.UUID(current_track_id)
    except ValueError:
        raise HTTPException(status_code=400, detail=f"ID '{current_track_id}' не является валидным UUID.")
    try:
        existing = retrieve_track_point(current_track_id, with_payload=True)
    except RuntimeError as e:
        raise HTTPException(status_code=500, detail=str(e))

    if not existing:
        raise HTTPException(status_code=404, detail=f"Трек {current_track_id} не найден.")

    queued_ids.discard(str(current_track_id))

    recommendations = get_smart_recommendations(
        current_track_id=current_track_id,
        limit=5,
        existing_track=existing,
        dislike_ids=dislike_ids,
        exclude_ids=exclude_ids,
        queued_ids=queued_ids,
        user_id=current_user["id"],
        personalization_weight=WAVE_PERSONALIZATION_WEIGHT
    )

    if not recommendations:
        raise HTTPException(status_code=404, detail="Похожих треков не найдено.")

    pick = random.choice(recommendations[:3])
    fav_ids = interactions.get_favorite_ids_for_tracks(user_id, [str(pick.id)])
    return _wave_track(pick, base_url, fav_ids)


@router.get("/queue")
def get_wave_queue_endpoint(
    request: Request,
    current_track_id: str = Query(None, description="UUID текущего трека (или 'random' / None для холодного старта)"),
    limit: int = Query(10, ge=1, le=50),
    exclude_track_ids: list[str] = Query(default=[], description="ID недавно проигранных треков"),
    queued_track_ids: list[str] = Query(default=[], description="ID треков, уже стоящих в очереди клиента"),
    mode: Literal["start", "mix", "similar"] | None = None,
    previous_track_id: str | None = None,
    probe_track_ids: list[str] = Query(default=[], max_length=100),
    preview: bool = False,
    explain: bool = False,
    current_user: dict = Depends(get_current_user)
):
    """Возвращает персонализированную очередь треков Моей Волны."""
    base_url = get_base_url(request)
    user_id = current_user["id"]
    restart = mode == "start" or not current_track_id or current_track_id.lower() == "random"
    hard = db.get_user_dislike_ids(user_id) | blocked_track_ids()
    recent = _normalize_exclude_ids(exclude_track_ids)
    queued = _normalize_exclude_ids(queued_track_ids)
    trace = {} if explain else None
    probes = _normalize_exclude_ids(probe_track_ids)
    if restart:
        recommendations = _start_queue(user_id, previous_track_id, limit, hard, recent, queued, trace=trace,
                                       probes=probes, preview=preview)
    else:
        try:
            existing = retrieve_track_point(current_track_id)
        except RuntimeError as e:
            raise HTTPException(status_code=500, detail=str(e))
        if not existing:
            raise HTTPException(status_code=404, detail=f"Трек {current_track_id} не найден.")
        queued.discard(current_track_id)
        mix = mode == "mix"
        catalog = wave_starts.catalog
        if mix:
            probes.discard(current_track_id)
            hard = hard | probes
        # A sync after two skips would otherwise insert a contrasting past
        # favourite just two songs into a newly discovered direction.
        if mix and (not probes or catalog is None or not catalog.changed_direction(current_track_id, probes)):
            recommendations = wave_mix.mixed_queue(user_id, existing[0], False, limit, hard,
                                                    recent, queued, trace=trace)
        else:
            recommendations = get_smart_recommendations(
                current_track_id=current_track_id, limit=limit, existing_track=existing,
                dislike_ids=hard, exclude_ids=recent, queued_ids=queued, user_id=user_id,
                personalization_weight=WAVE_PERSONALIZATION_WEIGHT, personal_mix=mix, continuation=mix,
            )
            if explain:
                trace = {str(p.id): dict(anchor_id=current_track_id, source='current', mix_position=i)
                         for i, p in enumerate(recommendations, 1)}
        if mix and catalog is not None and probes:
            recommendations = catalog.defer_repeats(recommendations, probes)

    if not recommendations:
        return []

    ids = [str(pick.id) for pick in recommendations]
    fav_ids = interactions.get_favorite_ids_for_tracks(user_id, ids)
    # Один batch-SELECT на пачку вместо db.get_track на каждый трек.
    lookup_ids = set(ids)
    if trace:
        lookup_ids.update(trace[tid]['anchor_id'] for tid in ids if tid in trace)
    tracks_by_id = db.get_tracks_by_ids(lookup_ids)
    result = []
    for position, pick in enumerate(recommendations, 1):
        tid = str(pick.id)
        track = _wave_track(pick, base_url, fav_ids, db_track=tracks_by_id.get(tid))
        if trace and tid in trace:
            origin = trace[tid]
            anchor = tracks_by_id.get(origin['anchor_id']) or {}
            track['wave_trace'] = dict(origin, anchor_title=anchor.get('title'), server_position=position)
        result.append(track)
    return result


class OfflineWaveLibrary(BaseModel):
    track_ids: list[Annotated[str, Field(min_length=1, max_length=128)]] = Field(max_length=512)


@router.post("/offline-plan")
def offline_wave_plan(library: OfflineWaveLibrary, current_user: dict = Depends(get_current_user)):
    return rank_downloads(current_user["id"], library.track_ids, client)
