import test_db_path  # noqa: F401 - before config/db

import asyncio
from contextlib import closing
import os
import threading
from types import SimpleNamespace
from unittest.mock import Mock, patch
import uuid

import pytest
from qdrant_client import QdrantClient, models

import db
from services import embedding_queue_service as queue
from services.loudness_sync_service import sync_loudness_from_qdrant


def pending():
    with closing(db.get_connection()) as conn:
        return {r["track_id"]: dict(r) for r in conn.execute("SELECT * FROM telegram_import_analysis")}


@pytest.fixture
def imports(tmp_path, monkeypatch):
    root = tmp_path / "music"
    root.mkdir()
    monkeypatch.setenv("MUSIC_DIR", str(root))
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "imports.db"))
    monkeypatch.setenv("EMBEDDING_QUEUE_ENABLED", "true")
    db.init_db()
    local = QdrantClient(":memory:")
    local.create_collection(queue.COLLECTION_NAME, vectors_config=models.VectorParams(
        size=queue.VECTOR_SIZE, distance=models.Distance.DOT,
    ))
    client = Mock(wraps=local)
    client.close = Mock()  # keep local open for assertions and retries
    monkeypatch.setattr(queue, "get_qdrant_client", Mock(return_value=client))

    def add(refresh=False, *, existing=None, key=None):
        key = key or str(uuid.uuid4())
        path = root / f"{key}.mp3"
        path.write_bytes(b"song")
        stat = path.stat()
        db.add_or_update_track(key, path.name, "Song", None, "Artist", genre="Manual",
                               file_size=stat.st_size, file_mtime_ns=stat.st_mtime_ns)
        with closing(db.get_connection()) as conn, conn:
            conn.execute("INSERT INTO telegram_import_analysis VALUES (?,?,?)",
                         (key, f"{stat.st_size}:{stat.st_mtime_ns}", refresh))
        if existing is not None:
            payload = dict(file_path=path.name, file_size=stat.st_size, file_mtime_ns=stat.st_mtime_ns,
                           needs_embedding=False, marker="keep")
            payload.update(existing)
            local.upsert(queue.COLLECTION_NAME, [models.PointStruct(
                id=queue.coerce_point_id(key), vector=[0.25] * queue.VECTOR_SIZE, payload=payload,
            )])
        return key

    with closing(local):
        yield root, add, client, local


def test_existing_imports_need_one_bounded_read_without_hydration(imports):
    root, add, client, _ = imports
    for i in range(21):
        add(True, existing={}, key=str(i))
    with patch.object(db, "get_tracks_for_embedding_reconcile") as hydrate:
        queue.publish_import_analysis(root)
        hydrate.assert_not_called()
    assert len(pending()) == 1
    client.retrieve.assert_called_once()
    request = client.retrieve.call_args.kwargs
    assert len(request["ids"]) == 20 and all(type(pid) is int for pid in request["ids"])
    assert request["with_vectors"] is False
    assert set(request["with_payload"]) == {"file_path", "file_size", "file_mtime_ns"}
    client.batch_update_points.assert_not_called()
    client.close.assert_called_once()
    queue.publish_import_analysis(root)
    queue.publish_import_analysis(root)
    assert not pending() and client.retrieve.call_count == 2


def test_unresolved_delete_cannot_attach_another_files_analysis_to_the_old_track(imports):
    root, add, client, local = imports
    tid = add(refresh=True)
    original = db.get_track(tid)
    path = root / original["file_path"]
    st = path.stat()
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO track_deletion_files VALUES (?,?,?,?,?)",
                     (tid, str(path), uuid.uuid4().hex, str(st.st_dev), str(st.st_ino)))
    path.rename(root / "backup")
    path.write_bytes(b"different recording")
    queue.publish_import_analysis(root)
    assert set(pending()) == {tid}
    assert queue.reconcile_embedding_queue(client)["examined"] == 0
    assert not db.get_tracks_for_embedding_reconcile([tid]) and not db.get_worker_track_files()
    client.retrieve.assert_not_called()

    # Even a result already in Qdrant must not reach SQLite via CLI recovery.
    st = path.stat()
    payload = dict(file_path=path.name, file_size=st.st_size, file_mtime_ns=st.st_mtime_ns,
                   loudness_file_size=st.st_size, loudness_file_mtime_ns=st.st_mtime_ns,
                   loudness_status="analyzed", loudness_lufs=-4, true_peak_db=-1,
                   normalization_gain_db=-10, loudness_analysis_version="r128-v1")
    local.upsert(queue.COLLECTION_NAME, [models.PointStruct(
        id=tid, vector=[0.25] * queue.VECTOR_SIZE, payload=payload,
    )])
    for create_missing in (False, True):
        result = sync_loudness_from_qdrant(local, create_missing=create_missing)
        assert result["synced"] == result["created"] == result["failed"] == 0
        assert db.get_track(tid) == original


def test_mixed_imports_preserve_ready_vectors_user_data_and_current_loudness(imports):
    root, add, client, local = imports
    plain = add(existing={"file_path": "legacy.mp3"})
    current = add(True, existing={})
    old = add(True, existing={"file_size": 1, "auto_genres": ["Old"], "auto_genre_status": "classified",
                              "embedding_status": "missing_file", "needs_embedding": True})
    new = add(key=str(uuid.uuid4()).upper())
    with closing(db.get_connection()) as conn, conn:
        conn.execute("""UPDATE tracks SET loudness_status='analyzed', loudness_file_size=file_size,
                        loudness_file_mtime_ns=file_mtime_ns, loudness_lufs=-12, true_peak_db=-1.2,
                        normalization_gain_db=-2, loudness_analysis_version='r128-v1' WHERE id=?""", (new,))
    client.retrieve.side_effect = lambda **kw: list(reversed(local.retrieve(**kw)))
    queue.publish_import_analysis(root)
    assert not pending()
    assert client.retrieve.call_count == 2
    assert set(client.retrieve.call_args.kwargs["ids"]) == {old, new.lower()}
    client.batch_update_points.assert_called_once()
    assert client.batch_update_points.call_args.kwargs["wait"] is True
    records = {row.id: row for row in local.retrieve(
        queue.COLLECTION_NAME, ids=[plain, current, old, new.lower()], with_vectors=True,
    )}
    for key in (plain, current, old):
        assert records[key].vector == [0.25] * queue.VECTOR_SIZE
        assert records[key].payload["marker"] == "keep"
    assert records[plain].payload["file_path"] == "legacy.mp3"
    assert records[current].payload["needs_embedding"] is False
    assert records[old].payload["needs_embedding"] is True
    assert records[old].payload.get("embedding_status") is None
    assert records[old].payload["auto_genres"] is None
    assert records[old].payload["auto_genre_status"] is None
    assert records[old].payload["genre"] == "Manual"
    created = records[new.lower()]
    assert created.vector == [0.0] * queue.VECTOR_SIZE
    assert created.payload["loudness_lufs"] == -12
    assert created.payload["loudness_status"] == "analyzed"
    assert created.payload["artists"][0]["name"] == "Artist"


@pytest.mark.parametrize("old_path", [False, True])
def test_reconcile_unblocks_a_returned_file_without_replacing_the_vector(imports, old_path):
    root, add, _, local = imports
    fields = dict(embedding_status="missing_file", needs_embedding=True, loudness_status="analyzed")
    if old_path:
        fields["file_path"] = "gone.mp3"
    tid = add(existing=fields)
    path = root / f"{tid}.mp3"
    path.rename(root / "away")
    assert queue.reconcile_embedding_queue(local)["missing_file"] == 1
    (root / "away").rename(path)
    assert queue.reconcile_embedding_queue(local, dry_run=True)["would_enqueue"] == 1
    assert queue.reconcile_embedding_queue(local, limit=0)["enqueued"] == 0
    assert queue.reconcile_embedding_queue(local)["enqueued"] == 1
    point, = local.retrieve(queue.COLLECTION_NAME, [tid], with_vectors=True)
    assert point.vector == [0.25] * queue.VECTOR_SIZE
    assert point.payload["file_path"] == path.name
    assert point.payload["marker"] == "keep"
    assert point.payload["loudness_status"] == ("pending" if old_path else "analyzed")
    assert point.payload["needs_embedding"] and not point.payload.get("embedding_status")
    assert queue.reconcile_embedding_queue(local)["would_enqueue"] == 0


def test_reconcile_isolates_an_invalid_stamp_and_retries_a_legacy_point(imports):
    _, add, _, local = imports
    job = dict(embedding_status="missing_file", needs_embedding=True)
    bad = add(existing=dict(job, file_mtime_ns=1.7e18))
    legacy = add(existing=job)
    local.delete_payload(queue.COLLECTION_NAME, ["file_size", "file_mtime_ns"], [legacy])
    counters = queue.reconcile_embedding_queue(local)
    assert counters["failed"] == counters["enqueued"] == 1
    assert local.retrieve(queue.COLLECTION_NAME, [bad])[0].payload["embedding_status"] == "missing_file"
    recovered, = local.retrieve(queue.COLLECTION_NAME, [legacy])
    assert recovered.payload["embedding_status"] is None
    assert recovered.payload["file_mtime_ns"] == db.get_track(legacy)["file_mtime_ns"]


@pytest.mark.parametrize("race", ["ready", "replaced"])
def test_reconcile_does_not_unblock_a_different_job_at_write_time(imports, race):
    _, add, client, local = imports
    tid = add(existing=dict(embedding_status="missing_file", needs_embedding=True))
    change = {"needs_embedding": False} if race == "ready" else {"file_mtime_ns": 123}

    def write(**kwargs):
        local.set_payload(queue.COLLECTION_NAME, change, [tid])
        return local.batch_update_points(**kwargs)

    client.batch_update_points.side_effect = write
    queue.reconcile_embedding_queue(client)
    client.batch_update_points.assert_called_once()
    point, = local.retrieve(queue.COLLECTION_NAME, [tid])
    assert point.payload["embedding_status"] == "missing_file"
    assert change.items() <= point.payload.items()


def test_partial_analysis_still_enters_worker_queue(imports):
    root, add, _, local = imports
    tid = add()
    with closing(db.get_connection()) as conn, conn:
        conn.execute("""UPDATE tracks SET loudness_status='analyzed', loudness_file_size=file_size,
                        loudness_file_mtime_ns=file_mtime_ns, loudness_lufs=-12 WHERE id=?""", (tid,))
    queue.publish_import_analysis(root)
    point, = local.retrieve(queue.COLLECTION_NAME, ids=[tid])
    assert point.payload["loudness_status"] == "pending"
    assert point.payload["loudness_lufs"] is None
    assert not pending()


def test_recheck_never_resets_concurrently_completed_or_changed_points(imports):
    root, add, client, local = imports
    missing, stale, changed = add(), add(True, existing={"file_size": 1}), add(True)

    def retrieve(**kwargs):
        if client.retrieve.call_count == 2:
            for key in (missing, stale, changed):
                track = db.get_track(key)
                track["needs_embedding"] = False
                if key == changed:
                    track["file_path"] = "other.mp3"
                local.upsert(queue.COLLECTION_NAME, [models.PointStruct(
                    id=key, vector=[0.5] * queue.VECTOR_SIZE, payload=track,
                )])
        return local.retrieve(**kwargs)

    client.retrieve.side_effect = retrieve
    queue.publish_import_analysis(root)
    client.batch_update_points.assert_not_called()
    assert set(pending()) == {changed}


def test_new_imports_only_check_ids_and_use_latest_catalog_metadata(imports):
    root, add, client, local = imports
    valid, broken = add(), add()

    def retrieve(**kwargs):
        assert kwargs["with_vectors"] is False and kwargs["with_payload"] is False
        if client.retrieve.call_count == 2:
            with closing(db.get_connection()) as conn, conn:
                conn.execute("UPDATE tracks SET title='Edited' WHERE id=?", (valid,))
                conn.execute("""UPDATE tracks SET loudness_status='analyzed',
                    loudness_file_size='invalid', loudness_file_mtime_ns=1 WHERE id=?""", (broken,))
        return local.retrieve(**kwargs)

    client.retrieve.side_effect = retrieve
    queue.publish_import_analysis(root)
    assert set(pending()) == {broken}
    point, = local.retrieve(queue.COLLECTION_NAME, ids=[valid, broken])
    assert point.id == valid and point.payload["title"] == "Edited"


@pytest.mark.parametrize("phase", ["read", "recheck", "write"])
def test_job_and_file_changes_in_flight_prevent_stale_writes_and_acknowledgments(imports, phase):
    root, add, client, local = imports
    okay, blocked, changed, moved, replaced, refresh, removed = [add() for _ in range(7)]
    disk = add(True, existing={"file_path": "old.mp3"})
    ready = add(existing={})

    def race():
        with closing(db.get_connection()) as conn, conn:
            conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id IN (?,?)", (blocked, ready))
            conn.execute("UPDATE tracks SET file_size=file_size+1 WHERE id=?", (changed,))
            conn.execute("UPDATE tracks SET file_path='moved.mp3' WHERE id=?", (moved,))
            conn.execute("UPDATE telegram_import_analysis SET revision='1:2' WHERE track_id=?", (replaced,))
            conn.execute("UPDATE telegram_import_analysis SET refresh=1 WHERE track_id=?", (refresh,))
            conn.execute("DELETE FROM telegram_import_analysis WHERE track_id=?", (removed,))
        path = root / f"{disk}.mp3"
        stamp = path.stat().st_mtime_ns
        other = root / "replacement"
        other.write_bytes(b"xxxx")
        os.utime(other, ns=(stamp, stamp))
        other.replace(path)

    def retrieve(**kwargs):
        if (client.retrieve.call_count, phase) in ((1, "read"), (2, "recheck")):
            race()
        return local.retrieve(**kwargs)

    def write(**kwargs):
        if phase == "write":
            race()
        return local.batch_update_points(**kwargs)

    client.retrieve.side_effect = retrieve
    client.batch_update_points.side_effect = write
    queue.publish_import_analysis(root)
    jobs = pending()
    assert set(jobs) == {blocked, changed, moved, replaced, refresh, disk, ready}
    assert jobs[replaced]["revision"] == "1:2"
    assert jobs[refresh]["refresh"] == 1
    if phase != "write":
        operation, = client.batch_update_points.call_args.kwargs["update_operations"]
        assert operation.upsert.points[0].id == okay


def test_obsolete_jobs_at_entry_are_discarded_and_unsafe_files_never_sent(imports, tmp_path):
    root, add, _, _ = imports
    stale, mismatch, blocked, missing, escaped = [add() for _ in range(5)]
    invalid = add(key="invalid")
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE telegram_import_analysis SET revision='1:2' WHERE track_id=?", (stale,))
        conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id=?", (blocked,))
    (root / f"{mismatch}.mp3").write_bytes(b"changed")
    (root / f"{missing}.mp3").unlink()
    outside = tmp_path / "outside.mp3"
    (root / f"{escaped}.mp3").rename(outside)
    (root / f"{escaped}.mp3").symlink_to(outside)
    queue.publish_import_analysis(root)
    assert set(pending()) == {blocked, missing, escaped, invalid}
    queue.get_qdrant_client.assert_not_called()


@pytest.mark.parametrize("phase", ["read", "recheck", "write", "short"])
def test_failures_never_assume_absence_and_only_completed_items_are_acknowledged(imports, phase):
    root, add, client, local = imports
    ready, retry = add(existing={}), add()
    if phase == "read":
        client.retrieve.side_effect = TimeoutError()
    elif phase == "recheck":
        client.retrieve.side_effect = [local.retrieve(queue.COLLECTION_NAME, ids=[ready]), TimeoutError()]
    elif phase == "write":
        client.batch_update_points.side_effect = TimeoutError()
    else:
        client.batch_update_points.return_value = []
    with pytest.raises(queue.EmbeddingQueueError if phase == "short" else TimeoutError):
        queue.publish_import_analysis(root)
    assert set(pending()) == ({ready, retry} if phase == "read" else {retry})
    if phase in ("read", "recheck"):
        client.batch_update_points.assert_not_called()
    client.close.assert_called_once()


def test_partial_completion_is_retried_per_operation(imports):
    root, add, client, local = imports
    for _ in range(3):
        add()

    def partial(**kwargs):
        first, _, _ = kwargs["update_operations"]
        return local.batch_update_points(queue.COLLECTION_NAME, [first]) + [
            SimpleNamespace(status="wait_timeout"), SimpleNamespace(status="acknowledged"),
        ]

    client.batch_update_points.side_effect = partial
    queue.publish_import_analysis(root)
    ops = client.batch_update_points.call_args.kwargs["update_operations"]
    retry = {op.upsert.points[0].id for op in ops[1:]}
    assert set(pending()) == retry
    client.batch_update_points.side_effect = None
    queue.publish_import_analysis(root)
    assert set(client.retrieve.call_args.kwargs["ids"]) == retry
    assert not pending()


def test_runner_preserves_pass_failure_and_closes_client(monkeypatch):
    client = Mock()
    client.close.side_effect = OSError()
    monkeypatch.setattr(queue, "get_qdrant_client", Mock(return_value=client))
    monkeypatch.setattr(queue, "reconcile_embedding_queue", Mock(side_effect=TimeoutError()))
    with pytest.raises(TimeoutError):
        queue.run_embedding_reconcile(dry_run=True, limit=3)
    queue.reconcile_embedding_queue.assert_called_once_with(client, dry_run=True, limit=3)
    client.close.assert_called_once()


def test_api_retries_on_next_tick_and_closes_each_client_before_imports(monkeypatch, tmp_path):
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    with patch("qdrant_client.QdrantClient"):
        import api

    failed, recovered = Mock(), Mock()
    clients = Mock(side_effect=[failed, recovered])
    monkeypatch.setattr(queue, "get_qdrant_client", clients)
    monkeypatch.setattr(queue, "reconcile_embedding_queue", Mock(side_effect=[TimeoutError(), {}]))
    closed_before_import = []
    monkeypatch.setattr(queue, "publish_import_analysis", lambda _: closed_before_import.append(recovered.close.called))
    ticks = []

    async def sleep(interval):
        ticks.append(interval)
        failed.close.assert_called_once()
        if len(ticks) == 1:
            assert not closed_before_import
        else:
            recovered.close.assert_called_once()
            assert closed_before_import == [True]
            raise asyncio.CancelledError

    with patch.object(api.asyncio, "sleep", sleep), pytest.raises(asyncio.CancelledError):
        asyncio.run(api._embedding_reconcile_loop())
    assert ticks == [api.EMBEDDING_RECONCILE_INTERVAL_SEC] * 2
    assert all(call.kwargs["timeout"] == 5 for call in clients.call_args_list)


def test_api_cancellation_closes_client_only_after_worker_finishes(monkeypatch):
    with patch("qdrant_client.QdrantClient"):
        import api

    async def run():
        loop = asyncio.get_running_loop()
        started, closed = asyncio.Event(), asyncio.Event()
        resume = threading.Event()
        threads = []
        client = Mock()

        def create(**kwargs):
            threads.append(threading.get_ident())
            return client

        def reconcile(active, **kwargs):
            assert active is client
            threads.append(threading.get_ident())
            loop.call_soon_threadsafe(started.set)
            resume.wait(5)
            return {}

        def close():
            threads.append(threading.get_ident())
            loop.call_soon_threadsafe(closed.set)

        client.close.side_effect = close
        monkeypatch.setattr(queue, "get_qdrant_client", create)
        monkeypatch.setattr(queue, "reconcile_embedding_queue", reconcile)
        monkeypatch.setattr(queue, "publish_import_analysis", Mock())
        task = asyncio.create_task(api._embedding_reconcile_loop())
        try:
            await asyncio.wait_for(started.wait(), timeout=3)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            client.close.assert_not_called()
        finally:
            resume.set()
        await asyncio.wait_for(closed.wait(), timeout=3)
        assert len(threads) == 3 and len(set(threads)) == 1 and threads[0] != threading.get_ident()
        client.close.assert_called_once()
        queue.publish_import_analysis.assert_not_called()

    asyncio.run(run())
