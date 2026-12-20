import test_db_path  # noqa: F401

from contextlib import closing
import json

import pytest

import db
from repositories import recording_reviews


@pytest.fixture
def imports(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "imports.db"))
    db.init_db()
    with closing(db.get_connection()) as conn, conn:
        for track_id, mtime in [("repeat", 10), ("single", 20), ("scan", 30)]:
            db.add_or_update_track(track_id, f"{track_id}.mp3", track_id, None, "Artist",
                                   file_size=50, file_mtime_ns=mtime, conn=conn)
        conn.executemany(
            "INSERT INTO telegram_track_imports(source, track_id, sha256, evidence) VALUES (?,?,?,?)",
            [
                ("vk:track:none", "repeat", "a", "{}"),
                ("vk:track:z", "repeat", "a", '{"reference":{"preview_url":"first"}}'),
                ("spotify:track:one", "single", "b", "{}"),
                ("vk:track:a", "repeat", "a", '{"reference":{"preview_url":"last"}}'),
            ],
        )


def test_import_index_upgrades_existing_rows_and_keeps_latest_source_order(imports):
    with closing(db.get_connection()) as conn:
        conn.execute("DROP INDEX idx_telegram_track_imports_track")
        conn.execute("DELETE FROM schema_migrations WHERE version = 36")
        db.apply_migrations(conn)
        db.apply_migrations(conn)
        columns = conn.execute("PRAGMA index_info(idx_telegram_track_imports_track)")
        assert [column["name"] for column in columns] == ["track_id"]

    tracks, total = db.get_user_bot_imports(1, role="admin")
    assert total == 2
    assert [track["id"] for track in tracks] == ["repeat", "single"]
    assert db.get_user_bot_imports(1, role="admin", limit=1) == (tracks[:1], total)


def test_review_uses_first_available_reference_even_if_scan_order_changes(imports, monkeypatch):
    def reversed_connection():
        conn = db.get_connection()
        conn.execute("PRAGMA reverse_unordered_selects = ON")
        return conn

    monkeypatch.setattr(recording_reviews, "get_connection", reversed_connection)
    assert recording_reviews.request("repeat", 1, "50:10") == "queued"
    assert json.loads(recording_reviews.claim()["source"]) == {"preview_url": "first"}
