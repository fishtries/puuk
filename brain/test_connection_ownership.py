import test_db_path  # noqa: F401

import sqlite3
from contextlib import closing
from unittest.mock import Mock

import pytest

import db
from metadata import AudioMetadata
from repositories import albums, interactions, playlists, tracks, users, wave
from services import track_metadata_service


@pytest.mark.parametrize("operation, args, failure", [
    (albums.backfill_album_identities, (), "cursor"),
    (playlists.add_playlist_entry, (1, "song"), "cursor"),
    (tracks.get_tracks_page, (), "execute"),
    (wave.get_wave_stats_summary, (), "execute"),
    (interactions.add_favorite, (1, "song"), "commit"),
    (users.create_user, ("listener",), "commit"),
    (tracks.update_track_cover_color, ("song", "#112233"), "commit"),
    (tracks.upsert_track_word_lyrics, ("song", "{}", "rev", "hash", "song.mp3", 1, 1), "commit"),
])
def test_repository_closes_own_connection_on_error(monkeypatch, operation, args, failure):
    conn = Mock(spec=sqlite3.Connection)
    target = conn.cursor.return_value if failure == "execute" else conn
    getattr(target, failure).side_effect = sqlite3.OperationalError(failure)
    monkeypatch.setattr(f"{operation.__module__}.get_connection", lambda: conn)

    with pytest.raises(sqlite3.OperationalError, match=failure):
        operation(*args)
    conn.close.assert_called_once_with()


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    path = tmp_path / "catalog.db"
    monkeypatch.setenv("PUUK_DB_PATH", str(path))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    audio = tmp_path / "song.mp3"
    audio.touch()
    album_id = db.resolve_album("Release")
    db.add_or_update_track("song", audio.name, "Song", album_id, "Band",
                           file_size=0, file_mtime_ns=audio.stat().st_mtime_ns)
    return path


def test_metadata_closes_connection_on_album_lookup_error(catalog, monkeypatch):
    monkeypatch.setattr(track_metadata_service, "read_audio_metadata", lambda path: AudioMetadata())
    with closing(sqlite3.connect(":memory:")) as conn:
        monkeypatch.setattr(db, "get_connection", lambda: conn)
        with pytest.raises(sqlite3.OperationalError, match="no such table: albums"):
            track_metadata_service.get_track_metadata_details("song", None)
        with pytest.raises(sqlite3.ProgrammingError, match="closed"):
            conn.execute("SELECT 1")


class FalseyConnection(sqlite3.Connection):
    # Only None means the repository should open a new connection.
    def __bool__(self):
        return False


def test_caller_can_rollback_album_backfill_and_stats(catalog, monkeypatch):
    for repository in (albums, wave):
        monkeypatch.setattr(repository, "get_connection", lambda: pytest.fail("unexpected second connection"))
    with closing(sqlite3.connect(catalog, factory=FalseyConnection)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("SAVEPOINT caller")
        conn.execute("UPDATE albums SET title = 'Edited'")
        albums.backfill_album_identities(conn=conn)
        wave.update_track_stats("song", "finish", 1.0, conn=conn)

        assert conn.execute("SELECT title_normalized FROM albums").fetchone()[0] == "edited"
        assert conn.execute("SELECT play_count FROM track_stats").fetchone()[0] == 1
        conn.execute("ROLLBACK TO caller")
        row = conn.execute("SELECT title, title_normalized FROM albums").fetchone()
        assert tuple(row) == ("Release", "release")
        assert conn.execute("SELECT * FROM track_stats").fetchone() is None
