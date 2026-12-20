import test_db_path  # noqa: F401

from contextlib import closing

import pytest

import db
from repositories import recording_reviews


@pytest.fixture
def conn(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "blocked.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    with closing(db.get_connection()) as connection:
        yield connection


def test_blocked_index_upgrade_preserves_existing_tracks_and_can_be_reapplied(conn):
    conn.execute("DROP INDEX idx_tracks_audio_review_blocked")
    conn.executemany(
        "INSERT INTO tracks(id, file_path, title, audio_review_blocked) VALUES(?,?,?,?)",
        [("a", "a.mp3", "First", 0), ("b", "b.mp3", "Second", 1)],
    )
    before = conn.execute("SELECT rowid, * FROM tracks ORDER BY rowid").fetchall()
    for _ in range(2):
        conn.execute("DELETE FROM schema_migrations WHERE version=38")
        db.apply_migrations(conn)

    partial = {row["name"] for row in conn.execute("PRAGMA index_list(tracks)") if row["partial"]}
    assert "idx_tracks_audio_review_blocked" in partial
    assert [r["name"] for r in conn.execute("PRAGMA index_info(idx_tracks_audio_review_blocked)")] == ["id"]
    assert conn.execute("SELECT rowid, * FROM tracks ORDER BY rowid").fetchall() == before
    assert recording_reviews.blocked_track_ids() == {"b"}
    assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"


def test_wave_reads_blocked_ids_from_partial_index_and_sees_changes(conn, monkeypatch):
    conn.executemany(
        "INSERT INTO tracks(id, file_path, title, audio_review_blocked) VALUES(?,?,?,?)",
        ((str(i), f"{i}.mp3", "Song", i in (5, 7, 9)) for i in range(2000)),
    )
    conn.commit()
    statements = []

    def traced_connection():
        traced = db.get_connection()
        traced.set_trace_callback(statements.append)
        return traced

    monkeypatch.setattr(recording_reviews, "get_connection", traced_connection)
    assert recording_reviews.blocked_track_ids() == {"5", "7", "9"}
    query, = (sql for sql in statements if "FROM tracks" in sql)
    for analyze in (False, True):
        if analyze:
            conn.execute("ANALYZE tracks")
        plan = " ".join(row["detail"] for row in conn.execute("EXPLAIN QUERY PLAN " + query))
        assert "idx_tracks_audio_review_blocked" in plan

    with conn:
        conn.execute("UPDATE tracks SET audio_review_blocked=0 WHERE id='5'")
        conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id='11'")
        conn.execute("DELETE FROM tracks WHERE id='7'")
    assert recording_reviews.blocked_track_ids() == {"9", "11"}
