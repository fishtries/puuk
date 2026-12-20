import test_db_path  # noqa: F401

from contextlib import closing

import pytest

import db
from repositories import delivery
from services.content_version_service import HashSupervisor


@pytest.fixture
def conn(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "hash.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    with closing(db.get_connection()) as connection:
        yield connection


def test_hash_indexes_upgrade_existing_queue_and_allow_reapplication(conn):
    indexes = {"idx_delivery_hash_lease": "lease_until", "idx_delivery_hash_queue": "changed_at"}
    for name in indexes:
        conn.execute(f"DROP INDEX {name}")
    conn.executemany(
        "INSERT INTO delivery_versions(track_id, state, attempts, lease_until) VALUES (?,?,?,?)",
        [("a", "ready", 1, None), ("b", "hashing", 2, 10), ("c", "pending", 0, None)],
    )
    before = conn.execute("SELECT rowid, * FROM delivery_versions ORDER BY rowid").fetchall()
    for _ in range(2):
        conn.execute("DELETE FROM schema_migrations WHERE version=37")
        db.apply_migrations(conn)

    partial = {row["name"] for row in conn.execute("PRAGMA index_list(delivery_versions)") if row["partial"]}
    for name, column in indexes.items():
        assert name in partial
        assert [row["name"] for row in conn.execute(f"PRAGMA index_info({name})")] == [column]
    assert conn.execute("SELECT rowid, * FROM delivery_versions ORDER BY rowid").fetchall() == before
    assert conn.execute("PRAGMA integrity_check").fetchone()[0] == "ok"


def test_idle_hash_queries_use_partial_indexes_before_and_after_analyze(conn, monkeypatch):
    conn.executemany(
        "INSERT INTO delivery_versions(track_id, state) VALUES (?, 'ready')",
        ((str(i),) for i in range(2000)),
    )
    conn.commit()
    statements = []

    def traced_connection(**kwargs):
        traced = db.get_connection(**kwargs)
        traced.set_trace_callback(statements.append)
        return traced

    monkeypatch.setattr(delivery, "get_connection", traced_connection)
    HashSupervisor().tick()
    delivery.enqueue("probe")
    conn.execute("DELETE FROM delivery_versions WHERE track_id='probe'")

    def plan(fragment):
        statement, = (sql for sql in statements if fragment in sql.upper())
        return " ".join(row["detail"] for row in conn.execute("EXPLAIN QUERY PLAN " + statement))

    for analyze in (False, True):
        if analyze:
            conn.execute("ANALYZE delivery_versions")
        assert "idx_delivery_hash_lease" in plan("UPDATE DELIVERY_VERSIONS")
        selection = plan("TRACK_MUTATION_JOURNAL")
        assert "idx_delivery_hash_queue" in selection
        assert "TEMP B-TREE" not in selection
        assert "idx_delivery_hash_queue" in plan("COUNT(*)")
