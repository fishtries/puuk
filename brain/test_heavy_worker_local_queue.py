"""Local SQLite recovery and bounded reads during a worker run."""
import test_db_path  # noqa: F401

from contextlib import closing
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest
from qdrant_client import QdrantClient, models

import db
import heavy_worker as worker
from repositories import artist_credits, schema
from services.embedding_queue_service import EmbeddingQueueError
from services.loudness_sync_service import sync_loudness_from_qdrant


@pytest.fixture
def queue(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "queue.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    schema.init_db()
    monkeypatch.setattr(worker, "_QUEUE_PAGE_SIZE", 2)
    monkeypatch.setattr(worker, "WORKER_AUDIO_MODE", "local")
    client = QdrantClient(":memory:")
    client.create_collection(
        worker.COLLECTION_NAME, vectors_config=models.VectorParams(size=400, distance=models.Distance.DOT),
    )
    with closing(client):
        yield client


def seed(keys):
    with closing(db.get_connection()) as conn, conn:
        conn.executemany("""
            INSERT INTO tracks(id, file_path, title, file_size, file_mtime_ns, lyrics)
            VALUES (?, ?, ?, 123, 456, ?)
        """, [(str(i), f"{i}.mp3", "Song", f"[00:00.00] {i}") for i in keys])


def existing(client, key, path):
    client.upsert(worker.COLLECTION_NAME, [
        models.PointStruct(id=key, payload={"file_path": path}, vector=[0.75] * 400),
    ])


def test_bad_loudness_stamp_cannot_block_a_legacy_job(queue, monkeypatch, tmp_path):
    queue.upsert(worker.COLLECTION_NAME, [
        models.PointStruct(id=key, vector=[0.0] * 400, payload={
            "file_path": f"{key}.mp3", "loudness_status": "pending", **fields,
        }) for key, fields in [(1, {"file_mtime_ns": 1.7e18}), (2, {})]
    ])
    bad, = queue.retrieve(worker.COLLECTION_NAME, [1])
    source = Mock()
    source.stat.return_value = SimpleNamespace(st_size=123, st_mtime=1_700_000_000)
    monkeypatch.setattr(worker, "TEMP_DIR", tmp_path)
    monkeypatch.setattr(worker, "measure_file_loudness",
                        Mock(return_value=worker.LoudnessMeasurement(-17, -2, 1, "r128-v1")))
    job, = worker.get_loudness_tracks(queue, limit=1)
    assert job.id == 2
    assert not worker.process_loudness_for_track(queue, bad, source)
    assert db.get_track("1") is None
    source.stat.assert_not_called()
    assert worker.process_loudness_for_track(queue, job, source)
    assert queue.retrieve(worker.COLLECTION_NAME, [2])[0].payload["loudness_status"] == "analyzed"
    assert not worker.get_loudness_tracks(queue)


def test_sftp_recovery_preserves_queue_stamp_and_whole_second_measurement(queue, monkeypatch, tmp_path):
    second = 1_700_000_000_000_000_000
    stamp = second + 210_000_000
    path = tmp_path / "3.mp3"
    path.write_bytes(b"audio")
    os.utime(path, ns=(stamp, stamp))
    fields = dict(file_size=path.stat().st_size, file_mtime_ns=stamp)
    queue.upsert(worker.COLLECTION_NAME, [models.PointStruct(
        id=3, vector=[0.0] * 400, payload=dict(file_path=path.name, loudness_status="pending", **fields),
    )])
    source = Mock()
    source.stat.return_value = SimpleNamespace(st_size=fields["file_size"], st_mtime=second // 1_000_000_000)
    monkeypatch.setattr(worker, "TEMP_DIR", tmp_path)
    monkeypatch.setattr(worker, "measure_file_loudness",
                        Mock(return_value=worker.LoudnessMeasurement(-17, -2, 1, "r128-v1")))
    job, = worker.get_loudness_tracks(queue)
    assert worker.process_loudness_for_track(queue, job, source)
    for attempt in range(2):
        queue.delete(worker.COLLECTION_NAME, [3])
        assert worker.sync_sqlite_tracks_to_qdrant(queue, source=source) == 1
        point, = queue.retrieve(worker.COLLECTION_NAME, [3])
        assert point.payload["file_mtime_ns"] == stamp
        assert point.payload["loudness_file_mtime_ns"] == second
        assert not worker.get_loudness_tracks(queue)
        with patch.dict(os.environ, PUUK_DB_PATH=str(tmp_path / "server.db")):
            if attempt == 0:
                schema.init_db()
                db.add_or_update_track("3", path.name, "Song", None, "Artist", **fields)
            result = sync_loudness_from_qdrant(queue, create_missing=False)
            assert result["synced" if attempt == 0 else "skipped_unchanged"] == 1
            assert db.get_track("3")["loudness_file_mtime_ns"] == stamp

    # Precision alone must not bypass the cooldown after a later failure.
    db.set_track_loudness_status("3", "failed")
    queue.set_payload(worker.COLLECTION_NAME, {"loudness_status": "failed"}, [3])
    assert not worker.get_loudness_tracks(queue)


def test_sync_hydrates_only_surviving_candidates_and_preserves_complete_payload(queue):
    seed(["invalid", 3, 5, 7, 0, 8, 6])
    existing(queue, 3, "another.mp3")
    existing(queue, 55, "5.mp3")
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO albums(id,title) VALUES (1,'Album')")
        conn.execute("""
            UPDATE tracks SET album_id=1, duration=20.5, genre='House', loudness_status='analyzed',
                loudness_lufs=-16.0, true_peak_db=-1.5, normalization_gain_db=0.5, loudness_file_size=123,
                loudness_file_mtime_ns=456, loudness_analysis_version='v3', loudness_retry_count=1,
                loudness_error='prior' WHERE id='0'
        """)
        for kind, key, names in [("track", "0", ["First", "Second"]), ("album", "1", ["Third", "Fourth"])]:
            artist_credits.ingest_artist_credits(conn, kind, key, artist_credits.CreditSource("tags", names))
        artist_credits.replace_artist_credits(
            conn, "track", "0", [{"name": "Edited"}, {"name": "Second"}], expected_revision=1,
        )

    def check_file(path):
        if path == "7.mp3":
            raise FileNotFoundError(path)

    source = Mock()
    source.stat.side_effect = check_file
    with patch.object(db, "get_all_tracks", side_effect=AssertionError("read the whole catalog")), \
            patch.object(db, "get_tracks_for_embedding_reconcile", wraps=db.get_tracks_for_embedding_reconcile) as load, \
            patch.object(queue, "scroll", wraps=queue.scroll) as scroll, \
            patch.object(queue, "upsert", wraps=queue.upsert) as upsert:
        assert worker.sync_sqlite_tracks_to_qdrant(queue, source=source, limit=2) == 2
    assert [call.args[0] for call in source.stat.call_args_list] == ["7.mp3", "0.mp3", "8.mp3"]
    assert all(call.kwargs["with_payload"] == ["file_path"] and not call.kwargs["with_vectors"]
               for call in scroll.call_args_list)
    load.assert_called_once_with(["0", "8"], include_lyrics=True)
    assert [point.id for point in upsert.call_args.kwargs["points"]] == [0, 8]
    original = next(t for t in db.get_all_tracks() if t["id"] == "0")
    point, = queue.retrieve(worker.COLLECTION_NAME, [0], with_vectors=True)
    assert point.vector == [0.0] * 400
    assert point.payload == {**{name: original[name] for name in (
        "file_path", "title", "artist", "artists", "album_artists", "duration", "genre", "lyrics",
        "loudness_status", "loudness_lufs", "true_peak_db", "normalization_gain_db",
        "loudness_analysis_version", "loudness_file_size", "loudness_file_mtime_ns", "loudness_error",
        "loudness_retry_count", "file_size", "file_mtime_ns",
    )}, "needs_embedding": True}
    assert [a["name"] for a in point.payload["artists"]] == ["Edited", "Second"]
    assert [a["name"] for a in point.payload["album_artists"]] == ["Third", "Fourth"]


@pytest.mark.parametrize(("limit", "sizes"), [(None, [2, 2, 1]), (0, [2, 2, 1]), (3, [2, 1]), (-3, [1])])
def test_sync_batch_bound_and_title_order(queue, limit, sizes):
    seed([8, 5, 7, 3, 2])
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE tracks SET title='A' WHERE id IN ('5','7')")
    with patch.object(queue, "upsert", wraps=queue.upsert) as upsert:
        assert worker.sync_sqlite_tracks_to_qdrant(queue, source=Mock(), limit=limit) == sum(sizes)
    batches = [call.kwargs["points"] for call in upsert.call_args_list]
    assert [len(batch) for batch in batches] == sizes
    assert [p.id for batch in batches for p in batch] == [5, 7, 8, 3, 2][:sum(sizes)]


def test_deleted_changed_and_concurrently_completed_candidates_do_not_count_against_limit(queue):
    seed([1, 2, 3, 4, 5, 6, 7])
    source = Mock()

    def change(path):
        if path == "2.mp3":
            with closing(db.get_connection()) as conn, conn:
                conn.execute("DELETE FROM tracks WHERE id='1'")
                conn.execute("UPDATE tracks SET file_path='changed.mp3' WHERE id='2'")
        if path == "4.mp3":
            existing(queue, 3, "done.mp3")
            with closing(db.get_connection()) as conn, conn:
                conn.execute("UPDATE tracks SET file_mtime_ns=457 WHERE id='4'")
        if path == "6.mp3":
            with closing(db.get_connection()) as conn, conn:
                conn.execute("UPDATE tracks SET lyrics='current' WHERE id='5'")

    source.stat.side_effect = change
    assert worker.sync_sqlite_tracks_to_qdrant(queue, source=source, limit=2) == 2
    assert source.stat.call_count == 6
    points = {r.id: r for r in queue.scroll(worker.COLLECTION_NAME, with_vectors=True)[0]}
    assert set(points) == {3, 5, 6}
    assert points[3].vector == [0.75] * 400
    assert points[5].payload["lyrics"] == "current"


def test_last_moment_race_keeps_completed_vector(queue, monkeypatch):
    if not worker._CONDITIONAL_UPSERT:
        pytest.skip("Client has no conditional inserts")
    seed([1])
    upsert = queue.upsert

    def concurrent_write(**kwargs):
        upsert(worker.COLLECTION_NAME, [models.PointStruct(id=1, vector=[0.25] * 400, payload={"ready": True})])
        return upsert(**kwargs)

    monkeypatch.setattr(queue, "upsert", concurrent_write)
    worker.sync_sqlite_tracks_to_qdrant(queue, source=Mock())
    point, = queue.retrieve(worker.COLLECTION_NAME, [1], with_vectors=True)
    assert point.vector == [0.25] * 400 and point.payload == {"ready": True}


def test_sync_rejects_invalid_credit_source_and_ambiguous_queue_reads(queue):
    seed([1])
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO artist_credit_state(entity_type,entity_id,source_names_json) VALUES('track','1','{')")
    with patch.object(queue, "upsert") as upsert:
        with patch.object(queue, "retrieve", side_effect=OSError("connection lost")), pytest.raises(EmbeddingQueueError):
            worker.sync_sqlite_tracks_to_qdrant(queue, source=Mock())
        with patch.object(queue, "retrieve", return_value=[models.Record(id=99)]), pytest.raises(EmbeddingQueueError):
            worker.sync_sqlite_tracks_to_qdrant(queue, source=Mock())
        with pytest.raises(json.JSONDecodeError):
            worker.sync_sqlite_tracks_to_qdrant(queue, source=Mock())
        upsert.assert_not_called()


@pytest.mark.parametrize("error", [None, "retrieve", "connect"])
def test_main_retries_only_current_page_and_replaces_client_for_writes(monkeypatch, tmp_path, error):
    first, second = Mock(), Mock()
    first.retrieve.side_effect = OSError("closed")
    second.retrieve.return_value = [SimpleNamespace(id=2, payload={"needs_embedding": True, "file_path": "2.mp3"})]
    if error == "retrieve":
        second.retrieve.side_effect = OSError("unavailable")
    factory = Mock(side_effect=[first, OSError("connect") if error == "connect" else second])
    tracks = [worker._QueuedTrack(1, {"file_path": "1.mp3"}), worker._QueuedTrack(2)]
    select = Mock(return_value=tracks)
    ssh, sftp = Mock(), Mock()
    sftp.get.side_effect = lambda remote, local: Path(local).write_bytes(b"test")
    write, volume = Mock(), Mock()
    monkeypatch.setattr(sys, "argv", ["worker.py", "--embedding-backfill", "--limit", "2"])
    monkeypatch.setattr(worker, "AUTO_GENRE_BACKFILL", False)
    monkeypatch.setattr(worker, "QdrantClient", factory)
    monkeypatch.setattr(worker, "TEMP_DIR", tmp_path)
    monkeypatch.setattr(worker, "init_models", lambda: (object(), None))
    monkeypatch.setattr(worker, "setup_audio_source", lambda: (ssh, sftp))
    monkeypatch.setattr(worker, "sync_sqlite_tracks_to_qdrant", Mock())
    monkeypatch.setattr(worker, "get_unprocessed_tracks", select)
    monkeypatch.setattr(worker, "get_loudness_tracks", Mock(return_value=[object()]))
    monkeypatch.setattr(worker, "_sync_sqlite_track_safely", Mock(return_value=True))
    monkeypatch.setattr(worker, "process_audio_file", Mock(return_value=([0.0] * 400, [], "test", "now")))
    monkeypatch.setattr(worker, "update_database_records", write)
    monkeypatch.setattr(worker, "process_loudness_for_track", volume)
    if error:
        with pytest.raises(worker.EmbeddingQueueReadError):
            worker.main()
        volume.assert_not_called()
        assert write.call_count == 1
    else:
        worker.main()
        assert [call.args[:2] for call in write.call_args_list] == [(first, 1), (second, 2)]
        assert volume.call_args.args[0] is second
    assert not list(tmp_path.iterdir())
    first.close.assert_called_once()
    assert first.retrieve.call_args.kwargs["ids"] == [2]
    if error != "connect":
        second.retrieve.assert_called_once_with(**first.retrieve.call_args.kwargs)
    assert sftp.close.call_count == ssh.close.call_count == 2
    select.assert_called_once_with(first, limit=2)
    assert factory.call_count == 2


@pytest.mark.parametrize("key", [0, "AACDEF00-1200-47CE-9A6E-D099AAAA0002", "abcdef00120047ce9a6ed099aaaa0003"])
def test_recover_deleted_id_preserves_catalog_spelling(queue, key):
    seed([key, 42])
    existing(queue, key, f"{key}.mp3")
    queue.delete(worker.COLLECTION_NAME, [key])
    assert worker.sync_sqlite_tracks_to_qdrant(queue, source=Mock(), limit=1) == 1
    record, = queue.scroll(worker.COLLECTION_NAME)[0]
    assert record.id == key and record.payload["file_path"] == f"{key}.mp3"


@pytest.mark.parametrize("failure", ["second_stat_batch", "upsert_before_write", "lost_ack", "queue_read"])
def test_recovery_limit_survives_reconnects(queue, monkeypatch, tmp_path, failure):
    seed(range(1, 8))
    source = Mock()
    reads = Mock(return_value=[])
    original = queue.upsert
    writes = []

    def write(**kwargs):
        writes.append([point.id for point in kwargs["points"]])
        if len(writes) == 1:
            if failure == "upsert_before_write":
                raise OSError("write failed")
            if failure == "lost_ack":
                original(**kwargs)
                raise OSError("response lost")
        return original(**kwargs)

    if failure == "second_stat_batch":
        source.stat.side_effect = [None, None, OSError("disconnected"), None]
    elif failure == "queue_read":
        reads.side_effect = [OSError("read failed"), []]
    monkeypatch.setattr(sys, "argv", ["worker.py", "--embedding-backfill", "--limit", "3"])
    monkeypatch.setattr(worker, "TEMP_DIR", tmp_path)
    monkeypatch.setattr(worker, "AUTO_GENRE_BACKFILL", False)
    monkeypatch.setattr(worker, "init_models", lambda: (object(), None))
    monkeypatch.setattr(worker, "setup_audio_source", lambda: (None, source))
    monkeypatch.setattr(worker, "QdrantClient", Mock(return_value=queue))
    monkeypatch.setattr(worker, "get_unprocessed_tracks", reads)
    monkeypatch.setattr(worker, "get_loudness_tracks", Mock(return_value=[]))
    monkeypatch.setattr(worker, "time", Mock())
    worker.time.sleep.side_effect = [None, AssertionError("unexpected reconnect")]
    with patch.object(queue, "upsert", side_effect=write), patch.object(queue, "close"):
        worker.main()
    assert [p.id for p in queue.scroll(worker.COLLECTION_NAME)[0]] == [1, 2, 3]
    assert writes == ([[1, 2], [1, 2], [3]] if failure == "upsert_before_write" else [[1, 2], [3]])
    assert reads.call_args.kwargs["limit"] == 3
    worker.time.sleep.assert_called_once_with(5)
