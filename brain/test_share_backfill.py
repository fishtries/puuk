import test_db_path  # noqa: F401 -- isolate the database before importing repositories

from contextlib import closing
from unittest.mock import patch

from repositories import schema, share_entities
from repositories.base import get_connection


def test_backfill_respects_claim_owners_id_order_and_inactive_tracks(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "claims.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    schema.init_db()
    with closing(get_connection()) as conn, conn:
        conn.executemany("INSERT INTO tracks(id, file_path, title) VALUES (?, ?, 'Song')", [
            ("z", "album/song.mp3"),
            ("a", str(tmp_path / "album/song.mp3")),
            ("blocked", "taken.mp3"),
            ("bound", "new.mp3"),
            ("deleted", "deleted.mp3"),
            ("alias", "alias.mp3"),
            ("outside", str(tmp_path.parent / "outside.mp3")),
            ("invalid", "../invalid.mp3"),
            (None, "missing-id.mp3"),
        ])
        conn.executemany("INSERT INTO track_path_claims(rel_path, track_id) VALUES (?, ?)", [
            ("taken.mp3", "owner"),
            ("old.mp3", "bound"),
        ])
        share_entities.register(conn, "track", "blocked")
        share_entities.tombstone(conn, "track", "deleted")
        conn.execute("""INSERT INTO share_entities(entity_type, public_id, state, target_id)
                        VALUES ('track', 'alias', 'alias', 'a')""")
        conn.execute("UPDATE share_entities SET created_at = 10, changed_at = 20")
        conn.execute("PRAGMA reverse_unordered_selects = ON")
        statements = []
        conn.set_trace_callback(statements.append)
        share_entities.backfill(conn)
        conn.set_trace_callback(None)
        assert sum(sql.lstrip().upper().startswith("SELECT") for sql in statements) == 1
        assert dict(conn.execute("SELECT rel_path, track_id FROM track_path_claims")) == {
            "album/song.mp3": "a",
            "taken.mp3": "owner",
            "old.mp3": "bound",
        }
        assert share_entities.resolve(conn, "track", "deleted") == (None, "deleted")
        assert share_entities.resolve(conn, "track", "alias") == ("a", "active")
        assert share_entities.resolve(conn, "track", "bound") == ("bound", "active")
        assert conn.execute("""SELECT COUNT(*) FROM share_entities
                               WHERE created_at = 10 AND changed_at = 20""").fetchone()[0] == 3


def test_init_repairs_each_database_and_skips_already_claimed_paths(tmp_path, monkeypatch):
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    for name in ("upgrade", "repair"):
        monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / f"{name}.db"))
        schema.init_db()
        path = str(tmp_path / f"{name}.mp3")
        with closing(get_connection()) as conn, conn:
            conn.execute("INSERT INTO tracks(id, file_path, title) VALUES ('7', ?, 'Song')", (path,))
            conn.execute("INSERT INTO albums(id, title) VALUES (7, 'Album')")
            conn.execute("INSERT INTO artists(id, normalized_name, name) VALUES ('7', 'artist', 'Artist')")
            conn.execute("DELETE FROM share_entities")
            if name == "upgrade":
                conn.execute("DELETE FROM schema_migrations WHERE version = 16")

        with patch.object(share_entities, "normalize_rel_path", wraps=share_entities.normalize_rel_path) as normalize:
            schema.init_db()
            normalize.assert_called_once_with(path)
            normalize.reset_mock()
            schema.init_db()
            normalize.assert_not_called()

        with closing(get_connection()) as conn:
            assert dict(conn.execute("SELECT rel_path, track_id FROM track_path_claims")) == {f"{name}.mp3": "7"}
            assert dict(conn.execute("SELECT entity_type, public_id FROM share_entities")) == {
                "track": "7", "album": "7", "artist": "7",
            }
