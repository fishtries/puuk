import test_db_path  # noqa: F401 — isolate SQLite before importing db

from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import sqlite3
from threading import Event
from unittest.mock import call, patch

from mutagen.id3 import ID3, TIT2, TPE1
import pytest

import db
import metadata
from repositories import delivery

with patch("qdrant_client.QdrantClient"):
    from services import library_service, media_locations, telegram_import_service


@pytest.fixture
def published(tmp_path, monkeypatch):
    root = tmp_path / "music"
    root.mkdir()
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "ingest.db"))
    monkeypatch.setenv("MUSIC_DIR", str(root))
    db.init_db()

    source = tmp_path / "incoming.mp3"
    source.write_bytes((b"\xff\xfb\x90\x44" + bytes(413)) * 10)
    tags = ID3()
    tags.add(TIT2(encoding=3, text="File title"))
    tags.add(TPE1(encoding=3, text="File artist"))
    tags.save(source)
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    track_id, _ = telegram_import_service.publish(
        1, {"type": "vk", "title": "Catalog title", "artist": "Catalog artist"},
        {"path": str(source), "sha256": digest}, root, position=1,
    )
    track = db.get_track(track_id)
    path = root / track["file_path"]
    stat = path.stat()
    with delivery.transaction() as conn:
        conn.execute("""
            UPDATE delivery_versions SET state='ready', content_version=?, fingerprint=?, content_length=?
            WHERE track_id=?
        """, (digest, json.dumps(delivery.fingerprint(stat), separators=(",", ":")), stat.st_size, track_id))
    return root, path, track


def test_scans_skip_only_confirmed_imports_and_still_restore_library_tags(published):
    root, path, track = published
    ordinary = root / "local.MP3"
    ordinary.write_bytes(path.read_bytes())
    temp = path.parent / ".tmp_mutations" / "editing.mp3"
    temp.parent.mkdir()
    temp.write_bytes(path.read_bytes())
    (root / "editing.mp3").symlink_to(temp)
    (root / "outside.mp3").symlink_to(root.parent / "incoming.mp3")
    (root / "extra.txt").write_bytes(b"not music")
    original_version = delivery.get_version(track["id"])

    with patch.object(metadata, "read_audio_metadata", wraps=metadata.read_audio_metadata) as read, \
            patch.object(library_service, "_deliver_embedding_queue", return_value={"examined": 2}) as queue, \
            patch.object(media_locations.client, "scroll", return_value=([], None)):
        assert library_service.scan_library() == {
            "status": "success", "tracks_scanned": 2, "embedding_queue": {"examined": 2},
        }
        with delivery.transaction() as conn:
            conn.execute("UPDATE tracks SET title='Missing' WHERE file_path=?", (ordinary.name,))
        assert library_service.sync_missing_tracks_to_db() == {
            "status": "success", "synced_from_qdrant": 0, "synced_from_disk": 2,
        }
        queue.assert_called_once_with()
        assert read.call_args_list == [call(str(ordinary)), call(str(ordinary))]
    assert {row["file_path"]: row["title"] for row in db.get_all_tracks()} == {
        track["file_path"]: "Catalog title", ordinary.name: "File title",
    }
    assert db.get_track(track["id"]) == track
    assert delivery.get_version(track["id"]) == original_version
    assert path.read_bytes() == ordinary.read_bytes()


def test_walk_preserves_order_and_rechecks_new_renamed_and_removed_files(tmp_path):
    for rel_path in ["other.WAV", "sub/song.MP3", "notes.txt", "sub/.tmp_mutations/edit.flac"]:
        path = tmp_path / rel_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.touch()
    (tmp_path / "directory.ogg").mkdir()
    discovered = list(tmp_path.rglob("*"))
    audio = [tmp_path / "other.WAV", tmp_path / "sub/song.MP3"]
    with patch.object(Path, "rglob", return_value=reversed(discovered)):
        assert list(library_service.iter_music_files(tmp_path)) == [
            path for path in reversed(discovered) if path in audio
        ]
    audio[0].unlink()
    renamed = audio[1].rename(tmp_path / "renamed.MP3")
    added = tmp_path / "added.opus"
    added.touch()
    assert set(library_service.iter_music_files(tmp_path)) == {renamed, added}


def test_verify_ready_version_again_under_both_locks_in_one_transaction(published, monkeypatch):
    _, path, track = published
    active_locks, checks, opened = [], [], []
    lock, ready, connect = metadata.track_mutation_lock, delivery.ready_version, sqlite3.connect

    @contextmanager
    def observe_lock(key, *args):
        with lock(key, *args):
            active_locks.append(key)
            try:
                yield
            finally:
                active_locks.pop()

    def observe_ready(track_id, stat, *, conn):
        checks.append((conn.in_transaction, active_locks.copy()))
        return ready(track_id, stat, conn=conn)

    def observe_connect(*args, **kwargs):
        opened.append(connect(*args, **kwargs))
        return opened[-1]

    monkeypatch.setattr(metadata, "track_mutation_lock", observe_lock)
    monkeypatch.setattr(delivery, "ready_version", observe_ready)
    monkeypatch.setattr(sqlite3, "connect", observe_connect)
    assert media_locations.ensure_track_from_file(str(path)) == track
    key = "ingest-path-" + hashlib.sha256(track["file_path"].encode()).hexdigest()
    assert checks == [(False, []), (True, [key, track["id"]])]
    assert len(opened) == 1
    with pytest.raises(sqlite3.ProgrammingError):
        opened[0].execute("SELECT 1")


def replace_with_same_stamps(path):
    stat = path.stat()
    replacement = path.with_suffix(".new")
    replacement.write_bytes(path.read_bytes()[:-1] + b"x")
    os.utime(replacement, ns=(stat.st_atime_ns, stat.st_mtime_ns))
    replacement.replace(path)
    assert path.stat().st_ino != stat.st_ino


def test_failed_probe_cannot_redirect_the_tag_reader_outside_music(published):
    root, path, track = published

    def replace_during_lookup(*args, **kwargs):
        path.unlink()
        path.symlink_to(root.parent / "incoming.mp3")
        return None

    with patch.object(delivery, "ready_version", side_effect=replace_during_lookup), \
            patch.object(metadata, "read_audio_metadata") as read:
        assert media_locations.ingest_music_file(path, source="import") is None
        read.assert_not_called()
    assert db.get_track(track["id"]) == track


@pytest.mark.parametrize("reason", ["pending", "different_digest", "same_stamps", "prepared", "replaced", "failed"])
def test_uncertain_file_or_mutation_keeps_original_post_read_guard(published, reason):
    _, path, track = published
    if reason == "same_stamps":
        replace_with_same_stamps(path)
    elif reason == "pending":
        delivery.invalidate(track["id"])
    elif reason == "different_digest":
        with delivery.transaction() as conn:
            conn.execute("UPDATE telegram_track_imports SET sha256=?", ("0" * 64,))
    else:
        db.log_mutation_journal(track["id"], reason)
    version = delivery.get_version(track["id"])
    journal = db.get_uncommitted_mutations()
    with patch.object(metadata, "read_audio_metadata", wraps=metadata.read_audio_metadata) as read:
        assert media_locations.ingest_music_file(path, source="import") == track
        read.assert_called_once_with(str(path))
    assert delivery.get_version(track["id"]) == version
    assert db.get_uncommitted_mutations() == journal


@pytest.mark.parametrize("change", ["retired", "cleanup", "replaced", "missing", "other_owner", "journal", "unlink_source"])
def test_revalidate_after_waiting_for_the_owner_lock(published, change):
    _, path, track = published
    lock = metadata.track_mutation_lock
    attempted = False

    @contextmanager
    def interleave(key, *args):
        nonlocal attempted
        if key == track["id"] and not attempted:
            attempted = True
            with delivery.transaction() as conn:
                if change == "retired":
                    conn.execute("INSERT INTO retired_import_paths VALUES (?, ?)", (track["file_path"], key))
                elif change == "cleanup":
                    conn.execute("INSERT INTO track_replacement_cleanup VALUES (?, ?, ?)", (track["file_path"], key, "[]"))
                elif change == "replaced":
                    replace_with_same_stamps(path)
                elif change == "missing":
                    path.unlink()
                elif change == "other_owner":
                    db.delete_track(key, conn=conn)
                    db.add_or_update_track("new", track["file_path"], "New", None, "Artist", conn=conn)
                elif change == "journal":
                    conn.execute("INSERT INTO track_mutation_journal(track_id, status) VALUES (?, 'prepared')", (key,))
                elif change == "unlink_source":
                    conn.execute("DELETE FROM telegram_track_imports WHERE track_id=?", (key,))
        with lock(key, *args):
            yield

    with patch.object(metadata, "track_mutation_lock", interleave), \
            patch.object(metadata, "read_audio_metadata", wraps=metadata.read_audio_metadata) as read:
        result = media_locations.ingest_music_file(path, source="import")
    assert attempted
    if change in ("other_owner", "unlink_source", "journal"):
        read.assert_called_once_with(str(path))
        if change == "journal":
            assert result == track
            assert db.get_uncommitted_mutations()
        else:
            expected = "new" if change == "other_owner" else track["id"]
            assert (result["id"], result["title"]) == (expected, "File title")
    else:
        assert result is None
        assert db.get_track(track["id"]) == track


def test_changed_import_still_refreshes_tags_and_invalidates_loudness_and_version(published):
    _, path, track = published
    db.update_track_loudness(track["id"], -16, -2, 1)
    path.write_bytes(path.read_bytes() + bytes(20))
    result = media_locations.ingest_music_file(path, source="import")
    assert (result["id"], result["title"], result["file_size"]) == (track["id"], "File title", path.stat().st_size)
    assert db.get_track(track["id"])["loudness_status"] == "pending"
    assert delivery.get_version(track["id"])["state"] == "pending"


def test_missing_telegram_binding_parses_outside_locks_and_closes_on_error(published, monkeypatch):
    _, path, track = published
    with delivery.transaction() as conn:
        conn.execute("DELETE FROM telegram_track_imports WHERE track_id=?", (track["id"],))
    opened = []
    connect = sqlite3.connect

    def trace(*args, **kwargs):
        opened.append(connect(*args, **kwargs))
        return opened[-1]

    def fail_read(file_path):
        assert all(not conn.in_transaction for conn in opened)
        raise OSError("unreadable")

    monkeypatch.setattr(sqlite3, "connect", trace)
    monkeypatch.setattr(metadata, "read_audio_metadata", fail_read)
    with patch.object(metadata, "track_mutation_lock") as lock, pytest.raises(OSError, match="unreadable"):
        media_locations.ingest_music_file(path, source="import")
    lock.assert_not_called()
    assert len(opened) == 1
    with pytest.raises(sqlite3.ProgrammingError):
        opened[0].execute("SELECT 1")


def test_borrowed_connection_only_commits_or_rolls_back_its_own_transaction():
    with closing(sqlite3.connect(":memory:")) as conn:
        conn.execute("CREATE TEMP TABLE edits(value TEXT)")
        conn.execute("INSERT INTO edits VALUES ('caller')")
        with pytest.raises(ValueError, match="transaction_already_active"):
            with delivery.transaction(conn=conn):
                pytest.fail("An active caller transaction cannot be borrowed")
        assert conn.in_transaction
        assert conn.execute("SELECT value FROM edits").fetchone()[0] == "caller"
        conn.rollback()
        with pytest.raises(RuntimeError):
            with delivery.transaction(conn=conn) as tx:
                tx.execute("INSERT INTO edits VALUES ('rolled back')")
                raise RuntimeError("interrupted")
        cancel = Event()
        with pytest.raises(TimeoutError):
            with delivery.transaction(conn=conn, cancel=cancel) as tx:
                tx.execute("INSERT INTO edits VALUES ('cancelled')")
                cancel.set()
        with delivery.transaction(conn=conn) as tx:
            tx.execute("INSERT INTO edits VALUES ('committed')")
        assert not conn.in_transaction
        assert [row[0] for row in conn.execute("SELECT value FROM edits")] == ["committed"]
