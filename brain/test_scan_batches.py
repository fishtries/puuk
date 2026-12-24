"""CLI scan uses the canonical SQLite ID and only needs vectors for changed points."""
import test_db_path  # noqa: F401

from contextlib import closing
import os
from types import SimpleNamespace
from unittest.mock import Mock
import uuid

import pytest
from qdrant_client import QdrantClient, models

import db
import scan
from metadata import AudioMetadata


@pytest.fixture
def library(tmp_path, monkeypatch):
    root = tmp_path / "music"
    root.mkdir()
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "scan.db"))
    monkeypatch.setenv("MUSIC_DIR", str(root))
    monkeypatch.setattr(scan, "MUSIC_DIR", str(root))
    db.init_db()
    monkeypatch.setattr("metadata.read_audio_metadata", lambda _: AudioMetadata(
        title="Song", artist="Artist", artists=["Singer", "Guest"], genre="Rock",
    ))
    monkeypatch.setattr(scan, "process_audio_file", Mock(side_effect=lambda p, _: {
        "bpm": 90.25, "file_path": p.name, "file_size": p.stat().st_size,
        "file_mtime_ns": p.stat().st_mtime_ns, "needs_embedding": True,
    }))
    return root


def stamp(path):
    stat = path.stat()
    return {"file_size": stat.st_size, "file_mtime_ns": stat.st_mtime_ns}


def make_file(root, name):
    path = root / name
    path.write_bytes(b"synthetic audio")
    return path, str(uuid.uuid5(uuid.NAMESPACE_URL, name))


def test_two_pages_no_vectors_for_unchanged_files(library, monkeypatch):
    files = dict(make_file(library, f"{i}.mp3") for i in range(251))
    stamps = {tid: stamp(path) for path, tid in files.items()}
    client = Mock()
    client.retrieve.side_effect = lambda **kw: [
        SimpleNamespace(id=tid, payload=stamps[tid]) for tid in reversed(kw["ids"])
    ]
    with closing(db.get_connection()) as conn, conn:
        conn.executemany("INSERT INTO tracks(id, file_path, title) VALUES (?, ?, 'Song')",
                         [(tid, path.name) for path, tid in files.items()])

    def indexed(path, *_):
        tid = files[path]
        return dict(id=tid, file_path=path.name, **stamps[tid])

    monkeypatch.setattr(scan, "_index_scanned_file", indexed)
    monkeypatch.setattr(db, "get_tracks_for_embedding_reconcile", Mock(side_effect=AssertionError("unneeded credits")))
    scan._scan_once(client, library)
    calls = client.retrieve.call_args_list
    assert [len(c.kwargs["ids"]) for c in calls] == [250, 1]
    assert {tid for c in calls for tid in c.kwargs["ids"]} == set(stamps)
    assert all(c.kwargs["with_vectors"] is False and
               set(c.kwargs["with_payload"]) == {"file_size", "file_mtime_ns"} for c in calls)
    db.get_tracks_for_embedding_reconcile.assert_not_called()
    scan.process_audio_file.assert_not_called()
    client.upsert.assert_not_called()
    client.set_payload.assert_not_called()


def test_new_changed_and_unchanged_preserve_vectors_and_other_payload(library):
    new, new_id = make_file(library, "new.mp3")
    old, old_id = make_file(library, "old.mp3")
    ready, ready_id = make_file(library, "ready.mp3")
    old_payload = dict(stamp(old), file_path=old.name, loudness_status="analyzed", loudness_lufs=-13.0,
                       normalization_gain_db=1.5, true_peak_db=-1.0, loudness_retry_count=2,
                       loudness_error="obsolete", custom={"preserved": True}, needs_embedding=False)
    old_payload["file_size"] -= 1
    ready_payload = dict(stamp(ready), marker="ready")
    vector = [i / 1024 for i in range(400)]
    with closing(QdrantClient(":memory:")) as local:
        local.create_collection(scan.COLLECTION_NAME, vectors_config=models.VectorParams(
            size=400, distance=models.Distance.DOT,
        ))
        local.upsert(scan.COLLECTION_NAME, points=[
            models.PointStruct(id=old_id, vector=vector, payload=old_payload),
            models.PointStruct(id=ready_id, vector=vector, payload=ready_payload),
        ])
        client = Mock(wraps=local)
        scan._scan_once(client, library)
        records = {r.id: r for r in local.retrieve(scan.COLLECTION_NAME, [new_id, old_id, ready_id],
                                                   with_payload=True, with_vectors=True)}
        assert records[ready_id].payload == ready_payload
        assert records[ready_id].vector == records[old_id].vector == vector
        payload = records[old_id].payload
        assert payload["custom"] == old_payload["custom"] and payload["needs_embedding"] is False
        assert payload["file_size"] == old.stat().st_size
        assert payload["loudness_status"] == "pending" and payload["loudness_retry_count"] == 0
        assert all(payload[key] is None for key in
                   ("loudness_lufs", "normalization_gain_db", "true_peak_db", "loudness_error"))
        assert records[new_id].vector == [0.0] * 400
        assert records[new_id].payload["bpm"] == 90.25 and records[new_id].payload["genre"] == "Rock"
        for tid in (new_id, old_id):
            assert [a["name"] for a in records[tid].payload["artists"]] == ["Singer", "Guest"]
        assert [call.kwargs["ids"] for call in client.retrieve.call_args_list
                if call.kwargs["with_vectors"]] == [[old_id]]
        scan.process_audio_file.assert_called_once_with(new, library)
        client.reset_mock()
        scan._scan_once(client, library)
        assert client.retrieve.call_count == 1
        client.upsert.assert_not_called()
        client.set_payload.assert_not_called()
    assert all(p.read_bytes() == b"synthetic audio" for p in (new, old, ready))


def test_alias_and_target_share_one_bpm_pass_and_queue_the_canonical_path(library, monkeypatch):
    target, tid = make_file(library, "target.mp3")
    alias = library / "alias.mp3"
    alias.symlink_to(target)
    monkeypatch.setattr(scan, "scan_directory", lambda _: [alias, target])
    with closing(QdrantClient(":memory:")) as local:
        local.create_collection(scan.COLLECTION_NAME, vectors_config=models.VectorParams(
            size=400, distance=models.Distance.DOT,
        ))
        scan._scan_once(local, library)
        alias.unlink()
        record, = local.retrieve(scan.COLLECTION_NAME, ids=[tid], with_payload=True)
        assert record.payload["file_path"] == db.get_track(tid)["file_path"] == target.name
    scan.process_audio_file.assert_called_once()


@pytest.mark.parametrize("change", ["file", "ready", "deleted", "offline", "moved"])
def test_new_point_rechecks_after_bpm_before_upsert(library, change):
    path, tid = make_file(library, "race.mp3")
    client = Mock()

    def retrieve(**kw):
        if client.retrieve.call_count == 1:
            return []
        if change == "file":
            path.write_bytes(b"a new version")
        elif change == "ready":
            return [SimpleNamespace(id=tid, payload=stamp(path))]
        elif change == "deleted":
            db.delete_track(tid)
        elif change == "offline":
            raise OSError("offline")
        else:
            with closing(db.get_connection()) as conn, conn:
                conn.execute("UPDATE tracks SET file_path='moved.mp3' WHERE id=?", (tid,))
        return []

    client.retrieve.side_effect = retrieve
    scan._scan_once(client, library)
    scan.process_audio_file.assert_called_once()
    assert client.retrieve.call_count == 2
    client.upsert.assert_not_called()
    client.set_payload.assert_not_called()


def test_qdrant_outage_keeps_sqlite_ingest_and_skips_temporary_audio(library):
    one, first_id = make_file(library, "first.FLAC")
    two, second_id = make_file(library, "second.ogg")
    (library / ".tmp_mutations").mkdir()
    make_file(library / ".tmp_mutations", "ignore.mp3")
    client = Mock()
    client.retrieve.side_effect = OSError("offline")
    scan._scan_once(client, library)
    assert set(db.get_tracks_by_ids([first_id, second_id])) == {first_id, second_id}
    assert {t["file_path"] for t in db.get_all_tracks()} == {one.name, two.name}
    assert client.retrieve.call_count == 1
    client.upsert.assert_not_called()
    scan.process_audio_file.assert_not_called()


@pytest.mark.parametrize("change", ["path", "analysis", "file", "delete", "failed_write"])
def test_changed_point_cannot_reset_another_revision_during_publication(library, change):
    path, tid = make_file(library, "changed.mp3")
    old = SimpleNamespace(id=tid, payload={"file_size": 1, "file_mtime_ns": 5}, vector=[0.5] * 400)
    client = Mock()
    client.retrieve.side_effect = [[old], [old]]
    expected = {}

    def publish(**kwargs):
        if change == "path":
            with closing(db.get_connection()) as conn, conn:
                conn.execute("UPDATE tracks SET file_path='replacement.mp3', file_size=123 WHERE id=?", (tid,))
        elif change == "analysis":
            db.update_track_loudness(tid, -14.0, -1.0, 0.25, analysis_version="r128-v2", **stamp(path))
        elif change == "file":
            path.write_bytes(b"replacement")
        elif change == "delete":
            db.delete_track(tid)
        expected.update(track=db.get_track(tid), version=db.get_catalog_version())
        if change == "failed_write":
            raise TimeoutError("not committed")

    client.set_payload.side_effect = publish
    scan._scan_once(client, library)
    client.set_payload.assert_called_once()
    assert db.get_track(tid) == expected["track"]
    assert db.get_catalog_version() == expected["version"]


@pytest.mark.parametrize("mode", [
    "fresh", "sftp", "stale", "ambiguous", "restored_second", "restored_fraction", "invalid", "wrong_path",
])
def test_file_stamp_update_preserves_only_verified_recent_worker_results(library, mode):
    path, tid = make_file(library, "measured.mp3")
    second = 1_700_000_000_000_000_000
    timestamp = second if mode == "restored_second" else second + 210_000_000
    os.utime(path, ns=(timestamp, timestamp))
    size = path.stat().st_size
    payload = dict(
        file_path="previous.mp3" if mode == "wrong_path" else path.name,
        file_size=size, file_mtime_ns=second + 100 if mode == "ambiguous" else second - 1,
        loudness_lufs=-16.0, true_peak_db=-1.2, loudness_status="analyzed",
        normalization_gain_db=float("inf") if mode == "invalid" else 2.0,
        loudness_analysis_version="r128-v1", loudness_file_size=size,
        loudness_file_mtime_ns=second if mode in ("sftp", "ambiguous") else timestamp,
    )
    if mode == "stale":
        payload["loudness_file_mtime_ns"] -= 1
    if mode.startswith("restored_"):
        # A previous worker copied the original file's timestamp from SQLite
        # while measuring a different recording within the same second.
        payload["file_mtime_ns"] = second + 800_000_000
    client = Mock()
    client.retrieve.return_value = [SimpleNamespace(id=tid, payload=payload, vector=[0.7] * 400)]
    scan._scan_once(client, library)
    update = client.set_payload.call_args.kwargs["payload"]
    assert update["file_mtime_ns"] == timestamp
    if mode in ("fresh", "sftp"):
        assert not any(k.startswith("loudness_") for k in update)
        assert "normalization_gain_db" not in update
    else:
        assert update["loudness_status"] == "pending"
        assert update["normalization_gain_db"] is None


@pytest.mark.parametrize("concurrent", [True, False])
def test_empty_vector_fallback_rechecks_after_catalog_read(library, concurrent):
    path, tid = make_file(library, "empty.mp3")
    payload = {"file_path": path.name, "marker": "keep"}
    empty = SimpleNamespace(id=tid, payload=payload, vector={})
    latest = SimpleNamespace(id=tid, payload=payload, vector=[0.7] * 400 if concurrent else {})
    client = Mock()
    client.retrieve.side_effect = [[empty], [empty], [latest]]
    scan._scan_once(client, library)
    if concurrent:
        client.upsert.assert_not_called()
        client.set_payload.assert_called_once()
    else:
        point, = client.upsert.call_args.kwargs["points"]
        assert point.vector == [0.0] * 400 and point.payload["marker"] == "keep"


def test_init_failure_closes_client_without_masking_original_error(monkeypatch):
    client = Mock()
    client.collection_exists.side_effect = TimeoutError("offline")
    client.close.side_effect = RuntimeError("close failed")
    monkeypatch.setattr(scan, "QdrantClient", Mock(return_value=client))
    with pytest.raises(TimeoutError, match="offline"):
        scan.init_qdrant()
    client.close.assert_called_once()
