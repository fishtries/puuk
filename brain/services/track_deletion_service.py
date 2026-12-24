"""Delete a track without retiring its identity before the local commit."""

from contextlib import ExitStack, closing
import hashlib
import logging
import os
import shutil
import time
import uuid
from typing import Dict, Any, List, Optional

from fastapi import HTTPException

from qdrant_client.models import PointIdsList

import db
from config import get_effective_music_dir, COLLECTION_NAME
from metadata import track_mutation_lock, validate_safe_path
from repositories import delivery, share_entities
from services.recommendation_service import client as qdrant_client
from services.track_metadata_service import check_track_edit_permissions


logger = logging.getLogger(__name__)


def _temp_audio_dir() -> str:
    return os.path.realpath(
        os.path.join(os.path.dirname(os.path.dirname(__file__)), "temp_audio")
    )


def _deletion_roots() -> List[str]:
    """Разрешённые корни, внутри которых допустимо удалять файлы."""
    roots = [get_effective_music_dir()]
    temp_audio = _temp_audio_dir()
    if os.path.isdir(temp_audio) and temp_audio not in roots:
        roots.append(temp_audio)
    return roots


def _is_inside_roots(real_path: str, roots: List[str]) -> bool:
    for root in roots:
        real_root = os.path.realpath(root)
        if real_path == real_root or real_path.startswith(real_root + os.sep):
            return True
    return False


def _collect_deletion_candidates(db_file_path: Optional[str], roots: List[str]) -> List[str]:
    """
    Удалять можно только по точному пути. Одноимённый файл в другом альбоме
    может принадлежать другому треку. Возвращает существующие совпадения;
    больше одного совпадения — вызывающий код отменяет удаление (409).
    Абсолютный путь из БД допускается только внутри разрешённых корней.
    """
    found: List[str] = []
    rel = db_file_path or ""
    if not rel:
        return found

    if os.path.isabs(rel):
        real = os.path.realpath(rel)
        if real == os.path.abspath(rel) and os.path.isfile(real) and _is_inside_roots(real, roots):
            found.append(real)
        return found

    if ".." in rel:
        return found

    for root in roots:
        try:
            candidate = validate_safe_path(rel, root)
        except (PermissionError, ValueError):
            continue
        if (candidate == os.path.abspath(os.path.join(root, rel))
                and os.path.isfile(candidate) and candidate not in found):
            found.append(candidate)
    return found


def _sync_parent(path):
    fd = os.open(os.path.dirname(path), os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _backup_path(original, token):
    # The sibling is on the same filesystem and has no scannable audio suffix.
    return os.path.join(os.path.dirname(original), ".puuk-delete-" + uuid.UUID(token).hex)


class _DeletionConflict(Exception):
    """Neither the backup nor a new occupant may be discarded on a retry."""


def _owns_file(path, pending):
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return False
    return (str(st.st_dev), str(st.st_ino)) == (pending["device"], pending["inode"])


def _recover_detached(original, backup, pending):
    """Recover a crash between renaming the public entry and unlinking it."""
    detached = backup + ".detached"
    if not os.path.lexists(detached):
        return
    if not _owns_file(detached, pending):
        # A different inode arrived just before rename. Put it back only
        # if another file has not already taken its place.
        try:
            os.link(detached, original, follow_symlinks=False)
        except FileExistsError:
            raise _DeletionConflict("New file occupies the original path") from None
        _sync_parent(original)
        os.unlink(detached)
        _sync_parent(detached)
        raise _DeletionConflict("File changed during deletion")
    if not _owns_file(backup, pending):
        raise _DeletionConflict("Deletion backup changed")
    os.unlink(detached)
    _sync_parent(detached)


def _finish_deletion(track_id):
    """Caller holds the track lock. SQLite decides whether to restore or discard."""
    with ExitStack() as files:
        with delivery.transaction(time.monotonic() + .25) as conn:
            pending = conn.execute(
                "SELECT * FROM track_deletion_files WHERE track_id=?", (track_id,)
            ).fetchone()
            if pending is None:
                return
            original = pending["original_path"]
            if not _is_inside_roots(original, _deletion_roots()) or os.path.realpath(original) != original:
                raise _DeletionConflict("Deletion path is no longer safe")
            backup = _backup_path(original, pending["token"])
            _recover_detached(original, backup, pending)
            restore = db.get_track(track_id, conn=conn) is not None
            saved = None
            if os.path.lexists(backup):
                if not _owns_file(backup, pending):
                    raise _DeletionConflict("Deletion backup changed")
                if restore:
                    if not os.path.lexists(original):
                        try:
                            os.link(backup, original)
                        except FileExistsError:
                            raise _DeletionConflict("New file occupies the original path") from None
                        _sync_parent(original)
                    if not _owns_file(original, pending):
                        raise _DeletionConflict("New file occupies the original path")
                    # Pin the bytes until after checking the restored name.
                    saved = files.enter_context(open(backup, "rb"))
                os.unlink(backup)
                _sync_parent(backup)
            if not restore or _owns_file(original, pending):
                conn.execute("DELETE FROM track_deletion_files WHERE track_id=?", (track_id,))
                return
            if saved is None:
                raise _DeletionConflict("Could not verify the original file")

        # An external writer replaced the restored name during unlink. This
        # exceptional copy runs outside the SQLite write transaction. Keep
        # the journal and update its identity to the rescued backup.
        with open(backup, "xb") as output:
            shutil.copyfileobj(saved, output, 1024 * 1024)
            output.flush()
            os.fsync(output.fileno())
            st = os.fstat(output.fileno())
        _sync_parent(backup)
        with delivery.transaction(time.monotonic() + .25) as conn:
            conn.execute(
                "UPDATE track_deletion_files SET device=?,inode=? WHERE track_id=? AND token=?",
                (str(st.st_dev), str(st.st_ino), track_id, pending["token"]),
            )
        raise _DeletionConflict("New file occupies the original path")


def reconcile_deletions():
    """Recover interrupted unlinks before startup scans and delivery can see a missing file."""
    with closing(db.get_connection()) as conn:
        pending = conn.execute("SELECT track_id FROM track_deletion_files").fetchall()
    for (track_id,) in pending:
        try:
            with track_mutation_lock(track_id, get_effective_music_dir(), time.monotonic() + .25):
                _finish_deletion(track_id)
        except _DeletionConflict as exc:
            logger.warning("Deletion recovery blocked for %s: %s", track_id, exc)
        except Exception:
            logger.exception("Could not reconcile deletion of %s", track_id)


def _delete_local(track_id, current_user, snapshot, roots, candidates, fingerprint):
    """Revalidate after network I/O. Ownership, delivery and all cascades commit together."""
    target = candidates[0] if candidates else None
    token = uuid.uuid4().hex
    # Persist the recovery key independently of the transaction that may roll back.
    if target:
        with delivery.transaction(time.monotonic() + .25) as conn:
            if (_collect_deletion_candidates(snapshot["file_path"], roots) != candidates
                    or delivery.fingerprint(os.lstat(target)) != fingerprint):
                raise HTTPException(409, detail="Файл изменился во время удаления")
            conn.execute(
                "INSERT INTO track_deletion_files(track_id,original_path,token,device,inode) "
                "VALUES (?,?,?,?,?)",
                (track_id, target, token, str(fingerprint[0]), str(fingerprint[1])),
            )
    try:
        with delivery.transaction(time.monotonic() + .5) as conn:
            current = db.get_track(track_id, conn=conn)
            if not current:
                raise HTTPException(404, detail="Трек не найден")
            check_track_edit_permissions(current, current_user)
            if (current["file_path"] != snapshot["file_path"]
                    or _collect_deletion_candidates(current["file_path"], roots) != candidates
                    or (target and delivery.fingerprint(os.lstat(target)) != fingerprint)):
                raise HTTPException(409, detail="Файл изменился во время удаления")
            if target:
                claim = conn.execute(
                    "SELECT track_id FROM track_path_claims WHERE rel_path=?",
                    (os.path.relpath(target, roots[0]),),
                ).fetchone()
                if claim and claim["track_id"] != track_id:
                    # Interrupted legacy deletion: this path has already been reused.
                    target = None
            db.delete_track(track_id, conn=conn)
            db.delete_empty_albums(conn=conn)
            if target:
                # A hard link preserves the original bytes through a failed COMMIT or crash.
                # Refuse deletion if the filesystem cannot provide this guarantee.
                backup = _backup_path(target, token)
                os.link(target, backup)
                _sync_parent(backup)
                if (delivery.fingerprint(os.lstat(backup))[:4] != fingerprint[:4]
                        or not os.path.samefile(target, backup)):
                    raise HTTPException(409, detail="Файл изменился во время удаления")
                # A writer outside our locks can swap the name after samefile().
                # Unlink only the entry we actually moved and verified.
                detached = backup + ".detached"
                if os.path.lexists(detached):
                    raise HTTPException(409, detail="Файл изменился во время удаления")
                os.rename(target, detached)
                if delivery.fingerprint(os.lstat(detached))[:4] != fingerprint[:4]:
                    raise HTTPException(409, detail="Файл изменился во время удаления")
                os.remove(detached)
                _sync_parent(target)
    finally:
        if candidates:
            try:
                _finish_deletion(track_id)
            except _DeletionConflict as exc:
                logger.warning("Deletion recovery blocked for %s: %s", track_id, exc)
            except Exception:
                # Keep the journal for startup. A committed delete must not be undone.
                logger.exception("Pending deletion recovery for %s", track_id)
    return {"status": "success", "file_deleted": bool(target)}


def delete_track_everywhere(track_id: str, current_user: Dict[str, Any]) -> Dict[str, Any]:
    """Delete a track for its owner/admin. A missing file permits stale-row cleanup."""
    db_track = db.get_track(track_id)
    if not db_track:
        from services.media_locations import ensure_track_in_db
        db_track = ensure_track_in_db(track_id)
    if not db_track:
        raise HTTPException(status_code=404, detail="Трек не найден")
    check_track_edit_permissions(db_track, current_user)
    roots = _deletion_roots()
    try:
        rel = share_entities.normalize_rel_path(db_track["file_path"])
    except share_entities.IdentityNotClaimed:
        rel = "unavailable-" + track_id
    path_key = "ingest-path-" + hashlib.sha256(rel.encode()).hexdigest()
    # Resolve an interrupted operation before selecting a target or issuing a
    # second remote delete. A conflict must keep both files and the journal.
    with closing(db.get_connection()) as conn:
        pending = conn.execute("SELECT 1 FROM track_deletion_files WHERE track_id=?", (track_id,)).fetchone()
    if pending:
        try:
            with track_mutation_lock(track_id, roots[0], time.monotonic() + .25):
                _finish_deletion(track_id)
        except _DeletionConflict:
            raise HTTPException(409, detail="Конфликт при восстановлении аудиофайла") from None
        except TimeoutError:
            raise HTTPException(503, detail="Delivery busy", headers={"Retry-After": "1"}) from None
    candidates = _collect_deletion_candidates(db_track.get("file_path"), roots)
    if len(candidates) > 1:
        raise HTTPException(409, detail="Найдено несколько файлов с совпадающим именем")
    fingerprint = delivery.fingerprint(os.lstat(candidates[0])) if candidates else None

    # Keep the existing 502 contract. No irreversible SQLite or file changes on failure.
    # If the local transaction later fails, embedding reconciliation can rebuild the point.
    try:
        qdrant_client.delete(
            collection_name=COLLECTION_NAME,
            points_selector=PointIdsList(points=[track_id]),
            wait=True, timeout=5,
        )
    except Exception:
        raise HTTPException(502, detail="Не удалось удалить вектор из Qdrant") from None

    try:
        deadline = time.monotonic() + .25
        with (track_mutation_lock(path_key, roots[0], deadline),
              track_mutation_lock(track_id, roots[0], deadline)):
            _finish_deletion(track_id)
            return _delete_local(track_id, current_user, db_track, roots, candidates, fingerprint)
    except _DeletionConflict:
        raise HTTPException(409, detail="Конфликт при восстановлении аудиофайла") from None
    except TimeoutError:
        raise HTTPException(503, detail={"code": "delivery_busy", "message": "Delivery busy"},
                            headers={"Retry-After": "1"}) from None
    except OSError:
        raise HTTPException(500, detail="Не удалось удалить аудиофайл") from None
