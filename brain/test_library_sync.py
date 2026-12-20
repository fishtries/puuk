import test_db_path  # noqa: F401 — isolate SQLite before importing db

from contextlib import closing
from pathlib import Path
import sqlite3
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

import db
from metadata import AudioMetadata

with patch("qdrant_client.QdrantClient"):
    from services import library_service, media_locations


@pytest.fixture
def scroll(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "catalog.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    client = Mock(spec=["scroll"])
    monkeypatch.setattr(media_locations, "client", client)
    return client.scroll


def point(track_id, path="unused.mp3"):
    return SimpleNamespace(id=track_id, payload={"file_path": path})


def test_existing_points_use_one_id_query_per_nonempty_page(scroll, monkeypatch):
    ids = [*range(248), 2**64 - 1, "63db7906-4b29-4ccc-b9e5-f03b1d66daae"]
    with closing(db.get_connection()) as conn, conn:
        conn.executemany("INSERT INTO tracks(id, file_path, title) VALUES (?, ?, ?)",
                         [(str(tid), f"{tid}.mp3", "Track") for tid in ids])
    scroll.side_effect = [([point(tid) for tid in ids], 0), ([point(0), point("0")], 1), ([], None)]
    connect = sqlite3.connect
    opened, queries = [], []

    def trace(*args, **kwargs):
        conn = connect(*args, **kwargs)
        conn.set_trace_callback(queries.append)
        opened.append(conn)
        return conn

    monkeypatch.setattr(sqlite3, "connect", trace)
    with patch.object(media_locations, "ensure_track_in_db") as recover:
        assert library_service.sync_missing_tracks_to_db() == {
            "status": "success", "synced_from_qdrant": 0, "synced_from_disk": 0,
        }
        recover.assert_not_called()
    assert [call.kwargs["offset"] for call in scroll.call_args_list] == [None, 0, 1]
    assert len(opened) == 2
    reads = [sql for sql in queries if sql.lstrip().upper().startswith("SELECT")]
    assert len(reads) == 2
    assert all(sql.startswith("SELECT id FROM tracks WHERE id IN") for sql in reads)
    assert reads[1].count("'0'") == 1
    for conn in opened:
        with pytest.raises(sqlite3.ProgrammingError):
            conn.execute("SELECT 1")


def test_retry_failed_duplicate_and_keep_first_successful_owner(scroll, tmp_path):
    (tmp_path / "shared.mp3").write_bytes(b"synthetic")
    (tmp_path / "local.FLAC").write_bytes(b"synthetic")
    records = [point(8, "missing.mp3"), point("8", "shared.mp3"),
               point(8, "local.FLAC"), point(1, "shared.mp3")]
    scroll.side_effect = [(records, 5), ([point(8, "shared.mp3")], None)]

    with patch("metadata.read_audio_metadata", side_effect=lambda _: AudioMetadata(title="Track")), \
         patch.object(media_locations, "ensure_track_in_db", wraps=media_locations.ensure_track_in_db) as recover:
        result = library_service.sync_missing_tracks_to_db()

    assert [call.args for call in recover.call_args_list] == [
        (str(record.id), record.payload) for record in (records[0], records[1], records[3])
    ]
    assert result == {"status": "success", "synced_from_qdrant": 1, "synced_from_disk": 2}
    assert db.get_track("8")["file_path"] == "shared.mp3"
    assert db.get_track("1") is None
    assert {row["file_path"] for row in db.get_all_tracks()} == {"shared.mp3", "local.FLAC"}


def test_recovery_rechecks_concurrent_deletion_path_owner_and_file_change(scroll, tmp_path):
    for tid in range(5):
        (tmp_path / f"{tid}.mp3").write_bytes(b"synthetic")
    db.add_or_update_track("1", "1.mp3", "Original", None, "Artist")
    scroll.return_value = ([point(tid, f"{tid}.mp3") for tid in range(5)], None)

    def read_tags(path):
        # Interleave other writers after the page lookup and before the path claim.
        if Path(path).name == "0.mp3":
            db.delete_track("0")
            db.delete_track("1")
            db.add_or_update_track("2", "new.mp3", "Already restored", None, "Artist")
            db.add_or_update_track("owner", "3.mp3", "New owner", None, "Artist")
        if Path(path).name == "4.mp3":
            Path(path).write_bytes(b"different file")
        return AudioMetadata(title="Stale")

    with patch("metadata.read_audio_metadata", side_effect=read_tags), \
         patch.object(media_locations, "ensure_track_from_file", return_value=None):
        result = library_service.sync_missing_tracks_to_db()

    assert result["synced_from_qdrant"] == 0
    assert media_locations.ensure_track_in_db("2")["title"] == "Already restored"
    assert {(row["id"], row["file_path"], row["title"]) for row in db.get_all_tracks()} == {
        ("2", "new.mp3", "Already restored"), ("owner", "3.mp3", "New owner"),
    }


@pytest.mark.parametrize("failure", ["scroll", "lookup"])
def test_failure_still_checks_disk(scroll, tmp_path, capsys, failure):
    path = tmp_path / "only.mp3"
    path.write_bytes(b"synthetic")
    scroll.side_effect = [([point(1)], 2), RuntimeError("offline")]
    lookup = [set()] if failure == "scroll" else sqlite3.OperationalError("busy")
    with patch.object(library_service, "get_existing_track_ids", side_effect=lookup), \
         patch.object(media_locations, "ensure_track_in_db", return_value={"id": "1"}) as recover, \
         patch.object(media_locations, "ensure_track_from_file", return_value={"id": "2"}) as disk:
        result = library_service.sync_missing_tracks_to_db()

    expected = 1 if failure == "scroll" else 0
    assert result == {"status": "success", "synced_from_qdrant": expected, "synced_from_disk": 1}
    assert recover.call_count == expected
    disk.assert_called_once_with(str(path))
    assert "Qdrant scroll warning" in capsys.readouterr().out
