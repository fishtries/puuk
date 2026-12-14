"""Deliver completed heavy_worker classifications to the API's own SQLite."""
from contextlib import closing
from datetime import datetime
import json
import os

from config import COLLECTION_NAME, get_effective_music_dir
from repositories.tracks import fill_missing_auto_genres, tracks_missing_auto_genres
from services.embedding_queue_service import get_qdrant_client
from services.genre_taxonomy import DISCOGS_MODEL, infer_family
from services.media_locations import qdrant_point_id, resolve_safe_music_file

_BATCH_SIZE = 250
_REVISION = ("file_path", "file_size", "file_mtime_ns")
_PAYLOAD = [*_REVISION, "needs_embedding", "auto_genre_status", "auto_genres",
            "auto_genre_model", "auto_genre_updated_at"]


def _valid_classification(payload):
    genres = payload.get("auto_genres")
    model = payload.get("auto_genre_model")
    if not isinstance(model, str) or not model.strip() or not isinstance(genres, list):
        return False
    try:
        datetime.fromisoformat(payload.get("auto_genre_updated_at"))
    except (TypeError, ValueError):
        return False
    # [] is a completed analysis with no predictions above the threshold.
    for genre in genres:
        if not isinstance(genre, dict):
            return False
        name, score = genre.get("name"), genre.get("confidence")
        if not isinstance(name, str) or not name.strip():
            return False
        if type(score) not in (int, float) or not 0 < score <= 1:
            return False
    return True


def _matches_recording(track, payload, root):
    # These are the server's original queue fields, with nanosecond precision.
    if any(track[k] != payload.get(k) for k in _REVISION):
        return False
    path = resolve_safe_music_file(track["file_path"], root)
    if not path:
        return False
    try:
        stat = os.stat(path)
    except OSError:
        return False
    return stat.st_size == track["file_size"] and stat.st_mtime_ns == track["file_mtime_ns"]


def _read_batch(client, ids, backfill):
    if not ids:
        return {}
    records = client.retrieve(collection_name=COLLECTION_NAME, ids=ids,
                              with_payload=_PAYLOAD, with_vectors=backfill)
    by_id = {record.id: record for record in records}
    if not backfill:
        # Older workers return [] below the style threshold. Request vectors
        # only for those recordings, not every new or pending track.
        empty_ids = [r.id for r in records if r.payload and r.payload.get("auto_genres") == []
                     and r.payload.get("auto_genre_model") == DISCOGS_MODEL
                     and r.payload.get("needs_embedding") is False]
        if empty_ids:
            for key in empty_ids:
                del by_id[key]
            for record in client.retrieve(collection_name=COLLECTION_NAME, ids=empty_ids,
                                          with_payload=_PAYLOAD, with_vectors=True):
                by_id[record.id] = record
    return by_id


def sync_missing_genres(client, *, dry_run=False, music_root=None, backfill=False):
    """Deliver new results or revisit completed empty Discogs predictions on demand."""
    root = music_root or get_effective_music_dir()
    counts = dict(examined=0, unavailable=0, invalid=0, stale=0, inferred=0, would_sync=0, synced=0)
    after_id = ""
    empty_model = DISCOGS_MODEL if backfill else None
    while batch := tracks_missing_auto_genres(after_id, _BATCH_SIZE, empty_model=empty_model):
        after_id = batch[-1]["id"]
        counts["examined"] += len(batch)
        ids = [qdrant_point_id(track["id"]) for track in batch]
        requested = [key for key in ids if key is not None]
        by_id = _read_batch(client, requested, backfill)
        updates = []
        for track, key in zip(batch, ids):
            record = by_id.get(key)
            payload = record.payload if record else None
            if (not payload or payload.get("needs_embedding") is not False
                    or payload.get("auto_genre_status") != "classified"):
                counts["unavailable"] += 1
                continue
            if not _valid_classification(payload):
                counts["invalid"] += 1
                continue
            if not _matches_recording(track, payload, root):
                counts["stale"] += 1
                continue
            genres = payload["auto_genres"]
            if backfill and (genres or payload["auto_genre_model"] != DISCOGS_MODEL
                             or payload["auto_genre_updated_at"] != track["auto_genre_updated_at"]):
                counts["stale"] += 1
                continue
            if not genres and payload["auto_genre_model"] == DISCOGS_MODEL:
                vector = getattr(record, "vector", None)
                if not isinstance(vector, list) or len(vector) != 400:
                    counts["invalid"] += 1
                    continue
                family = infer_family(vector)
                if family:
                    genres = [family]
                    counts["inferred"] += 1
                elif backfill:
                    continue
            updates.append(dict(
                track, previous_genres=track["auto_genres"], previous_updated_at=track["auto_genre_updated_at"],
                auto_genres=json.dumps(genres, ensure_ascii=False),
                auto_genre_model=payload["auto_genre_model"],
                auto_genre_updated_at=payload["auto_genre_updated_at"],
            ))
        counts["would_sync"] += len(updates)
        if updates and not dry_run:
            counts["synced"] += fill_missing_auto_genres(updates)
    return counts


def run_genre_sync(*, dry_run=False, backfill=False):
    with closing(get_qdrant_client(timeout=10)) as client:
        return sync_missing_genres(client, dry_run=dry_run, backfill=backfill)
