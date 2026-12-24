"""Server-side embedding queue reconciliation: SQLite catalog -> Qdrant queue points.

The API and the Telegram bot own the SQLite catalog, while historically only the
legacy ``scan.py`` wrote Qdrant queue points. When a track is registered through
the API or the bot it can therefore exist in SQLite without ever entering the
embedding worker queue. This module closes that gap.

Design constraints:
  * No ML dependencies: importing this module must not pull ``essentia`` /
    ``tensorflow`` or ``heavy_worker``. The server only needs to write queue
    placeholders; the worker performs the actual analysis.
  * The Qdrant client is always injected so the logic is testable without a
    live instance.
  * Reconciliation restores missing-file jobs once audio is available again.
    It preserves existing vectors and leaves ready and active jobs untouched.

Concurrency note: the minimum supported Qdrant client lacks conditional
"insert only if absent" upserts. Full reconciles are serialized per process.
Each write batch rechecks point existence, catalog identity and file identity.
Another writer can still race between these checks and the write.
"""
from __future__ import annotations

import logging
import os
import re
import threading
import uuid
from contextlib import closing, contextmanager
from itertools import islice
from stat import S_ISREG
from typing import Any, Dict, Iterable, List, NamedTuple, Optional, Tuple

from qdrant_client import models
from qdrant_client.models import PointStruct

import db
from config import COLLECTION_NAME, QDRANT_CONNECTION, get_effective_music_dir
from repositories.base import get_connection, read_connection, sqlite_batches
from repositories.delivery import fingerprint
from repositories.recording_reviews import revision
from repositories.tracks import get_embedding_candidates

logger = logging.getLogger(__name__)

VECTOR_SIZE = 400
DEFAULT_LOUDNESS_ANALYSIS_VERSION = "r128-v1"
RETRIEVE_BATCH_SIZE = 250
UPSERT_BATCH_SIZE = 100
_CANONICAL_UUID = re.compile(r"[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}")
_RECORDING_FIELDS = ("file_path", "file_size", "file_mtime_ns")
_QUEUE_FIELDS = ["needs_embedding", "embedding_status"]

# Serializes reconciles inside a single process (API periodic task, scan, bot).
_RECONCILE_LOCK = threading.Lock()


class EmbeddingQueueError(RuntimeError):
    """Qdrant could not be read, so "point absent" cannot be trusted."""


def is_queue_delivery_enabled() -> bool:
    """Feature flag checked at call time (tests disable it to avoid live Qdrant)."""
    return os.getenv("EMBEDDING_QUEUE_ENABLED", "true").lower() in ("true", "1", "yes")


def get_qdrant_client(*, timeout=None):
    """Creates a fresh Qdrant client from configuration (lazy import)."""
    from qdrant_client import QdrantClient

    return QdrantClient(**QDRANT_CONNECTION, timeout=timeout)


def _value(track: Any, key: str, default: Any = None) -> Any:
    """Reads a field from a dict or sqlite3.Row without assuming its type."""
    try:
        return track[key]
    except (KeyError, IndexError, TypeError):
        return default


def coerce_point_id(track_id: Any) -> Optional[Any]:
    """Normalizes a SQLite id into a valid Qdrant point id, or None if invalid.

    Qdrant accepts only unsigned integers or UUIDs. UUIDs are canonicalized so
    that lookup keys compare equal regardless of the textual form stored.
    """
    if track_id is None:
        return None
    raw = str(track_id)
    if _CANONICAL_UUID.fullmatch(raw):
        return raw
    try:
        return str(uuid.UUID(raw))
    except (ValueError, AttributeError, TypeError):
        pass
    if raw.isascii() and raw.isdecimal():
        value = int(raw)
        if 0 <= value < 2 ** 64:
            return value
    return None


def recording_filter(point_id, payload, **state) -> Optional[models.Filter]:
    """Return no selector when Qdrant cannot match the original fields exactly."""
    conditions = [models.HasIdCondition(has_id=[point_id])]
    identity = {key: payload.get(key) for key in _RECORDING_FIELDS}
    for key, value in {**identity, **state}.items():
        if value is None:
            # Legacy points may have neither file stamp. A newer stamped point
            # with the same path must not match this unstamped job.
            conditions.append(models.IsEmptyCondition(is_empty=models.PayloadField(key=key)))
        elif (type(value) not in (bool, int, str)
              or (type(value) is int and not -(2**63) <= value < 2**63)
              or (key == "file_path" and not isinstance(value, str))):
            # Never round a float timestamp or drop a field from the condition.
            logger.warning("Некорректное поле %s в точке Qdrant %s, пропускаю.", key, point_id)
            return None
        else:
            conditions.append(models.FieldCondition(key=key, match=models.MatchValue(value=value)))
    return models.Filter(must=conditions)


def _resolve_audio_file(file_path: Any, music_root: str) -> Optional[Tuple[str, os.stat_result]]:
    """Resolve a regular file inside the caller's canonical music root.

    Paths that escape the music root, point to directories, or do not exist are
    rejected. No basename fallback is applied: an unverifiable path must never
    become a queue point.
    """
    if not file_path or not isinstance(file_path, str) or not file_path.strip():
        return None
    try:
        target = os.path.realpath(os.path.join(music_root, file_path))
        if not target.startswith(music_root + os.sep):
            return None
        stat = os.stat(target)
    except (OSError, ValueError):
        return None
    if not S_ISREG(stat.st_mode):
        return None
    return target[len(music_root) + 1:], stat


def _verified_file_stat(file_path, root, relative, expected_fingerprint):
    audio = _resolve_audio_file(file_path, root)
    if audio and audio[0] == relative and fingerprint(audio[1]) == expected_fingerprint:
        return audio[1]
    return None


def _loudness_payload(track: Any, stat: os.stat_result) -> Dict[str, Any]:
    """Loudness fields matching the project contract.

    A completed result is kept only when its recorded file size and mtime match
    the file on disk. Otherwise the track is marked pending and stale results
    are cleared, mirroring ``reset_track_loudness_pending``.
    """
    status = _value(track, "loudness_status") or "pending"
    l_size = _value(track, "loudness_file_size")
    l_mtime = _value(track, "loudness_file_mtime_ns")
    matches = (
        status == "analyzed"
        and l_size is not None
        and l_mtime is not None
        and int(l_size) == stat.st_size
        and int(l_mtime) == stat.st_mtime_ns
    )
    if matches:
        return {
            "loudness_status": "analyzed",
            "loudness_lufs": _value(track, "loudness_lufs"),
            "true_peak_db": _value(track, "true_peak_db"),
            "normalization_gain_db": _value(track, "normalization_gain_db"),
            "loudness_analysis_version": _value(track, "loudness_analysis_version"),
            "loudness_file_size": l_size,
            "loudness_file_mtime_ns": l_mtime,
            "loudness_error": _value(track, "loudness_error"),
            "loudness_retry_count": _value(track, "loudness_retry_count") or 0,
        }
    return {
        "loudness_status": "pending",
        "loudness_lufs": None,
        "true_peak_db": None,
        "normalization_gain_db": None,
        "loudness_analysis_version": DEFAULT_LOUDNESS_ANALYSIS_VERSION,
        "loudness_file_size": stat.st_size,
        "loudness_file_mtime_ns": stat.st_mtime_ns,
        "loudness_error": None,
        "loudness_retry_count": 0,
    }


def _build_payload(track: Any, rel_path: str, stat: os.stat_result) -> Dict[str, Any]:
    payload = {
        "file_path": rel_path,
        "title": _value(track, "title")
        or os.path.splitext(os.path.basename(rel_path))[0]
        or str(_value(track, "id")),
        "artist": _value(track, "artist") or "Неизвестный исполнитель",
        "duration": _value(track, "duration"),
        "genre": _value(track, "genre"),
        "needs_embedding": True,
        "file_size": stat.st_size,
        "file_mtime_ns": stat.st_mtime_ns,
    }
    for key in ("artists", "album_artists"):
        values = _value(track, key)
        if values is not None:
            payload[key] = values
    payload.update(_loudness_payload(track, stat))
    return payload


def _retrieve_points(client, point_ids, *, fields=False):
    """Never treat a read error as permission to overwrite a live vector."""
    points = {}
    for start in range(0, len(point_ids), RETRIEVE_BATCH_SIZE):
        batch = point_ids[start:start + RETRIEVE_BATCH_SIZE]
        try:
            records = client.retrieve(
                collection_name=COLLECTION_NAME,
                ids=batch,
                with_payload=fields,
                with_vectors=False,
            )
        except Exception as exc:  # noqa: BLE001 - boundary: normalize client errors
            raise EmbeddingQueueError(
                f"Не удалось прочитать существующие точки Qdrant: {exc}"
            ) from exc
        requested = set(batch)
        for record in records:
            pid = record.id if record.id in requested else coerce_point_id(record.id)
            if pid not in requested:
                raise EmbeddingQueueError("Неожиданный ID в ответе Qdrant при сверке очереди")
            points[str(pid)] = (record.payload or {}) if fields else {}
    return points


def retrieve_existing_keys(client, point_ids: List[Any]) -> set:
    return set(_retrieve_points(client, point_ids))


def _missing_file_job(payload):
    return payload.get("needs_embedding") is True and payload.get("embedding_status") == "missing_file"


class _Candidate(NamedTuple):
    point_id: Any
    track: Any
    relative: str
    fingerprint: list[int]
    retry: bool = False


def _valid_candidates(tracks, root, counters):
    seen_keys = set()
    for track in tracks:
        counters["examined"] += 1
        point_id = coerce_point_id(_value(track, "id"))
        if point_id is None:
            counters["invalid_id"] += 1
            continue
        key = str(point_id)
        if key in seen_keys:
            continue
        seen_keys.add(key)

        audio = _resolve_audio_file(_value(track, "file_path"), root)
        if audio is None:
            counters["missing_file"] += 1
            continue
        relative, stat = audio
        yield _Candidate(point_id, track, relative, fingerprint(stat))


def _catalog_file(track):
    return tuple(_value(track, key) for key in _RECORDING_FIELDS)


def _publish_candidates(client, batch, root, catalog, details) -> Tuple[int, int]:
    """Preserve newly ready vectors and skip recordings that changed during I/O."""
    fields = [*_QUEUE_FIELDS, *_RECORDING_FIELDS] if any(item.retry for item in batch) else False
    recheck = _retrieve_points(client, [item.point_id for item in batch], fields=fields)
    if catalog is not None:
        ids = [item.track["id"] for item in batch]
        current = {row["id"]: _catalog_file(row) for row in get_embedding_candidates(catalog, ids)}

    points, retries = [], []
    invalid = 0
    for item in batch:
        existing = recheck.get(str(item.point_id))
        if item.retry:
            if not existing or not _missing_file_job(existing):
                continue
        elif existing is not None:
            continue
        track = item.track
        if catalog is not None:
            key = item.track["id"]
            version = _catalog_file(item.track)
            track = details.get(key)
            if track is None or _catalog_file(track) != version or current.get(key) != version:
                continue
        stat = _verified_file_stat(track["file_path"], root, item.relative, item.fingerprint)
        if stat is None:
            continue
        if item.retry:
            # Preserve the vector and unrelated payload, including a loudness
            # result that may have arrived while the file was unavailable.
            changes = {"embedding_status": None}
            if _catalog_file(existing) != (item.relative, stat.st_size, stat.st_mtime_ns):
                changes.update(_build_payload(track, item.relative, stat), auto_genres=None, auto_genre_status=None)
            selector = recording_filter(item.point_id, existing, needs_embedding=True, embedding_status="missing_file")
            if selector is None:
                invalid += 1
                continue
            retries.append(models.SetPayloadOperation(set_payload=models.SetPayload(filter=selector, payload=changes)))
            continue
        points.append(PointStruct(
            id=item.point_id, vector=[0.0] * VECTOR_SIZE, payload=_build_payload(track, item.relative, stat)
        ))
    completed = 0
    if points:
        # Publish missing IDs immediately after the recheck. Only the
        # conditional retries below can safely wait for another network call.
        try:
            client.upsert(collection_name=COLLECTION_NAME, points=points, wait=True)
            completed += len(points)
        except Exception as exc:
            logger.error("Не удалось записать %d точек очереди Qdrant: %s", len(points), exc)
    if retries:
        try:
            results = client.batch_update_points(collection_name=COLLECTION_NAME, update_operations=retries, wait=True)
            if len(results) != len(retries):
                raise EmbeddingQueueError("Неполный ответ Qdrant при восстановлении заданий")
            completed += sum(r.status == models.UpdateStatus.COMPLETED for r in results)
        except Exception as exc:
            logger.error("Не удалось вернуть %d заданий в очередь Qdrant: %s", len(retries), exc)
    return completed, invalid + len(points) + len(retries) - completed


def _empty_counters() -> Dict[str, int]:
    return {
        "examined": 0,
        "existing": 0,
        "enqueued": 0,
        "missing_file": 0,
        "invalid_id": 0,
        "failed": 0,
    }


def enqueue_missing_tracks(
    client,
    tracks: Iterable[Any],
    music_root: Optional[str] = None,
    *,
    dry_run: bool = False,
    limit: Optional[int] = None,
    catalog=None,
) -> Dict[str, Any]:
    """Create absent queue points and unblock jobs that lost their file.

    Only tracks with a valid Qdrant ID and a file inside the music root
    can be enqueued. Read full metadata only for IDs to be written.
    """
    counters = _empty_counters()
    counters["dry_run"] = bool(dry_run)
    counters["would_enqueue"] = 0

    root = os.path.realpath(music_root) if music_root else get_effective_music_dir()
    candidates = _valid_candidates(tracks, root, counters)
    to_create = []
    missing = 0
    # Finish all existence checks before any writes. Retain only actionable gaps.
    while batch := list(islice(candidates, RETRIEVE_BATCH_SIZE)):
        existing = _retrieve_points(client, [item.point_id for item in batch], fields=_QUEUE_FIELDS)
        for item in batch:
            payload = existing.get(str(item.point_id))
            if payload is not None:
                if not _missing_file_job(payload):
                    counters["existing"] += 1
                    continue
                item = item._replace(retry=True)
            missing += 1
            if not dry_run and (limit is None or limit < 0 or missing <= limit):
                to_create.append(item)
    # Keep the original slice semantics, including negative CLI limits, without
    # retaining the full list in dry runs or when only a few IDs are requested.
    counters["would_enqueue"] = len(range(missing)[:limit])

    if dry_run or not counters["would_enqueue"]:
        return counters

    del to_create[counters["would_enqueue"]:]
    for page in sqlite_batches(to_create):
        details = {}
        if catalog is not None:
            # The SQLite ID may differ from the normalized Qdrant ID. End this
            # snapshot before the network request so the recheck sees new changes.
            ids = [item.track["id"] for item in page]
            with catalog:
                catalog.execute("BEGIN")
                rows = db.get_tracks_for_embedding_reconcile(ids, conn=catalog)
                details = {row["id"]: row for row in rows}
        for start in range(0, len(page), UPSERT_BATCH_SIZE):
            batch = page[start:start + UPSERT_BATCH_SIZE]
            created, failed = _publish_candidates(client, batch, root, catalog, details)
            counters["enqueued"] += created
            counters["failed"] += failed
    logger.info("Очередь embedding: %s", counters)
    return counters


@contextmanager
def _queue_client():
    """Own the client for one synchronous pass, even if its awaiter is cancelled."""
    client = get_qdrant_client(timeout=5)
    try:
        yield client
    finally:
        close = getattr(client, "close", None)
        if callable(close):
            try:
                close()
            except Exception as exc:
                logger.warning("Не удалось закрыть Qdrant-клиент: %s", exc)


def run_embedding_reconcile(*, dry_run: bool = False, limit: Optional[int] = None) -> Dict[str, Any]:
    with _queue_client() as client:
        return reconcile_embedding_queue(client, dry_run=dry_run, limit=limit)


def _delete_import_jobs(jobs):
    """A new revision, refresh request, path or review block wins over our snapshot."""
    if not jobs:
        return
    with closing(get_connection()) as conn, conn:
        conn.executemany("""
            DELETE FROM telegram_import_analysis
            WHERE track_id=:track_id AND revision=:revision AND refresh=:refresh
              AND NOT EXISTS (SELECT 1 FROM track_deletion_files WHERE track_id=:track_id)
              AND EXISTS (SELECT 1 FROM tracks WHERE id=:track_id AND audio_review_blocked=0
                          AND file_path=:file_path AND file_size IS :file_size
                          AND file_mtime_ns IS :file_mtime_ns)
        """, jobs)


def _pending_imports(root):
    with closing(get_connection()) as conn:
        rows = conn.execute("""
            SELECT i.track_id, i.revision, i.refresh, t.file_path, t.file_size, t.file_mtime_ns
            FROM telegram_import_analysis i JOIN tracks t ON t.id=i.track_id
            WHERE t.audio_review_blocked=0
              AND NOT EXISTS (SELECT 1 FROM track_deletion_files WHERE track_id=t.id)
            LIMIT 20
        """).fetchall()
    pending, obsolete = {}, []
    for row in rows:
        job = dict(row)
        audio = _resolve_audio_file(job["file_path"], root)
        if not audio:
            continue
        relative, stat = audio
        if job["revision"] != revision(job) or job["revision"] != f"{stat.st_size}:{stat.st_mtime_ns}":
            obsolete.append(job)
            continue
        pid = coerce_point_id(job["track_id"])
        if pid is not None:
            pending.setdefault(pid, dict(job, relative=relative, fingerprint=fingerprint(stat)))
    # Discard only jobs that were already obsolete on entry, never a change during I/O.
    _delete_import_jobs(obsolete)
    return pending


def _import_file_stat(job, root):
    return _verified_file_stat(job["file_path"], root, job["relative"], job["fingerprint"])


def _import_points(client, jobs):
    refresh = any(job["refresh"] for job in jobs.values())
    records = client.retrieve(
        collection_name=COLLECTION_NAME, ids=list(jobs), with_vectors=False,
        with_payload=["file_path", "file_size", "file_mtime_ns"] if refresh else False,
    )
    points = {}
    for record in records:
        pid = coerce_point_id(record.id)
        if pid not in jobs or pid in points:
            raise EmbeddingQueueError("Неожиданный ID в ответе Qdrant на сверку импортов")
        points[pid] = dict(record.payload or {}) if refresh else {}
    return points


def _plan_imports(jobs, points, *, previous=None):
    """Keep a changed point for a later pass unless it already satisfies the job."""
    done, writes = [], {}
    for pid, job in jobs.items():
        payload = points.get(pid)
        # Plain imports require only existence. Replacements also need the right recording.
        if payload is not None:
            matches = (payload.get("file_path") == job["relative"]
                       and payload.get("file_mtime_ns") == job["file_mtime_ns"]
                       and payload.get("file_size", job["file_size"]) == job["file_size"])
            if not job["refresh"] or matches:
                done.append(job)
                continue
        if previous is None or payload == previous.get(pid):
            writes[pid] = job
    return done, writes


def _write_imports(client, jobs, points, root):
    from services.loudness_sync_service import has_current_analysis

    ids = [job["track_id"] for job in jobs.values()]
    binds = ",".join("?" for _ in ids)
    # Load job state and effective credits in one short snapshot after the last network read.
    with read_connection() as conn:
        current = {row["track_id"]: (row["revision"], row["refresh"]) for row in conn.execute(
            f"SELECT track_id, revision, refresh FROM telegram_import_analysis WHERE track_id IN ({binds})", ids
        )}
        tracks = {t["id"]: t for t in db.get_tracks_for_embedding_reconcile(ids, conn=conn)}
    operations, submitted = [], []
    for pid, job in jobs.items():
        tid = job["track_id"]
        track = tracks.get(tid)
        if current.get(tid) != (job["revision"], job["refresh"]):
            continue
        if not track or track["audio_review_blocked"] or _catalog_file(track) != _catalog_file(job):
            continue
        stat = _import_file_stat(job, root)
        if not stat:
            continue
        try:
            payload = _build_payload(track, job["relative"], stat)
            if payload["loudness_status"] == "analyzed" and not has_current_analysis(payload, stat):
                # A partial analysis must still be picked up by the worker.
                payload.update(_loudness_payload({}, stat))
        except (TypeError, ValueError, OverflowError) as exc:
            logger.warning("Не удалось подготовить импорт %s: %s", tid, exc)
            continue
        if pid in points:
            payload.update(auto_genres=None, auto_genre_status=None, embedding_status=None)
            operation = models.SetPayloadOperation(set_payload=models.SetPayload(points=[pid], payload=payload))
        else:
            point = PointStruct(id=pid, vector=[0.0] * VECTOR_SIZE, payload=payload)
            operation = models.UpsertOperation(upsert=models.PointsList(points=[point]))
        operations.append(operation)
        submitted.append(job)

    if not operations:
        return []
    # One operation per job gives a distinct completion status in the same order.
    results = client.batch_update_points(collection_name=COLLECTION_NAME, update_operations=operations, wait=True)
    if len(results) != len(submitted):
        raise EmbeddingQueueError("Неполный ответ Qdrant на запись импортов")
    completed = [job for job, result in zip(submitted, results)
                 if getattr(result, "status", None) == models.UpdateStatus.COMPLETED]
    if len(completed) != len(submitted):
        logger.warning("Qdrant подтвердил %d из %d импортов", len(completed), len(submitted))
    return completed


def publish_import_analysis(music_root):
    """Send up to 20 imports, rechecking both stores before mutating either one."""
    if not is_queue_delivery_enabled():
        return
    root = os.path.realpath(music_root)
    jobs = _pending_imports(root)
    if not jobs:
        return
    with _queue_client() as client:
        points = _import_points(client, jobs)
        done, writes = _plan_imports(jobs, points)
        try:
            if writes:
                latest = _import_points(client, writes)
                ready, unchanged = _plan_imports(writes, latest, previous=points)
                done.extend(ready)
                if unchanged:
                    done.extend(_write_imports(client, unchanged, latest, root))
        finally:
            _delete_import_jobs([job for job in done if _import_file_stat(job, root)])


def reconcile_embedding_queue(
    client,
    *,
    dry_run: bool = False,
    limit: Optional[int] = None,
) -> Dict[str, Any]:
    """Full SQLite catalog -> Qdrant reconciliation.

    Runs independently of whether the current pass created any SQLite rows:
    backlog tracks that already exist in the catalog are recovered too.
    """
    with _RECONCILE_LOCK, closing(get_connection()) as conn:
        return enqueue_missing_tracks(
            client, get_embedding_candidates(conn), dry_run=dry_run, limit=limit,
            catalog=conn,
        )
