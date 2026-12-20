"""Delivery must recheck identity and path before opening the actual file."""
import test_db_path  # noqa: F401
from contextlib import closing, contextmanager
import sqlite3
from threading import Event
import time
from unittest.mock import Mock
import uuid

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest

import db
import metadata
from api import app
from auth import create_access_token
from repositories import share_entities
from services import delivery_service as service, media_locations


@pytest.fixture
def media(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "delivery.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    tid = str(uuid.uuid4())
    (tmp_path / "old.mp3").write_bytes(b"old recording")
    (tmp_path / "new.mp3").write_bytes(b"replacement")
    db.add_or_update_track(tid, "old.mp3", "Title", None, "A", lyrics="x" * 65536)
    token = create_access_token(db.get_user_by_username("admin"))
    with closing(TestClient(app, headers={"Authorization": "Bearer " + token})) as client:
        yield client, tid


def test_one_short_connection_per_phase_excludes_lyrics_and_closes_before_open(media, monkeypatch):
    client, tid = media
    connect = sqlite3.connect
    queries = []

    def trace(*args, **kw):
        conn = connect(*args, **kw)
        statements = []
        conn.set_trace_callback(statements.append)
        queries.append((conn, statements))
        return conn

    monkeypatch.setattr(sqlite3, "connect", trace)
    open_file = service.open_safe
    phases = []

    def open_checked(path):
        for conn, statements in queries:
            access = [s for s in statements if "FROM share_entities" in s]
            if access:
                assert len(access) == 1
                assert sum("FROM tracks WHERE id" in s for s in statements) == 1
                assert not any("lyrics" in s or "SELECT *" in s for s in statements)
                with pytest.raises(sqlite3.ProgrammingError):
                    conn.execute("SELECT 1")
                phases.append(conn)
        return open_file(path)

    monkeypatch.setattr(service, "open_safe", open_checked)
    response = client.get("/api/stream/" + tid, headers={"Range": "bytes=0-2"})
    assert response.status_code == 206 and response.content == b"old"
    assert len(phases) == 2 and phases[0] is not phases[1]


@pytest.mark.parametrize("change", ["retired", "blocked", "deleted", "replaced"])
@pytest.mark.parametrize("ticket", [False, True])
def test_change_before_lock_is_observed_in_the_second_phase(media, monkeypatch, change, ticket):
    client, tid = media
    actual_lock = metadata.track_mutation_lock

    @contextmanager
    def change_before_lock(*args):
        with closing(db.get_connection()) as writer, writer:
            if change == "retired":
                share_entities.tombstone(writer, "track", tid)
            elif change == "blocked":
                writer.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id=?", (tid,))
            elif change == "deleted":
                writer.execute("DELETE FROM tracks WHERE id=?", (tid,))
            else:
                writer.execute("UPDATE tracks SET file_path='new.mp3' WHERE id=?", (tid,))
        with actual_lock(*args):
            yield

    monkeypatch.setattr(metadata, "track_mutation_lock", change_before_lock)
    recover = Mock(side_effect=AssertionError("recovery under the mutation lock"))
    monkeypatch.setattr(media_locations, "ensure_track_in_db", recover)
    opened = Mock(wraps=service.open_safe)
    monkeypatch.setattr(service, "open_safe", opened)
    if ticket:
        response = client.post("/api/media-ticket", json={"track_id": tid})
    else:
        response = client.get("/api/stream/" + tid)
    if change == "replaced":
        assert response.status_code == 200
        opened.assert_called_once_with("new.mp3")
        if not ticket:
            assert response.content == b"replacement"
    else:
        assert response.status_code == 404
        opened.assert_not_called()
    recover.assert_not_called()


def test_only_an_active_missing_track_may_recover_after_releasing_snapshot(media, monkeypatch):
    _, tid = media
    with closing(db.get_connection()) as conn, conn:
        conn.execute("DELETE FROM tracks WHERE id=?", (tid,))
    deadline, cancel = time.monotonic() + 5, Event()
    get_connection = service.get_connection
    reads = []

    def connect(**kwargs):
        reads.append(get_connection(**kwargs))
        return reads[-1]

    def recover(key, **kwargs):
        assert key == tid and kwargs == {"deadline": deadline, "cancel": cancel}
        with pytest.raises(sqlite3.ProgrammingError):
            reads[-1].execute("SELECT 1")
        return {"id": key, "file_path": "old.mp3"}

    monkeypatch.setattr(service, "get_connection", connect)
    recovery = Mock(side_effect=recover)
    monkeypatch.setattr(media_locations, "ensure_track_in_db", recovery)
    assert service._track(tid, deadline, cancel)["id"] == tid
    with closing(db.get_connection()) as conn, conn:
        share_entities.tombstone(conn, "track", tid)
    with pytest.raises(HTTPException) as blocked:
        service._track(tid, deadline, cancel)
    assert blocked.value.status_code == 404
    cancel.set()
    with pytest.raises(TimeoutError):
        service._track(tid, deadline, cancel)
    with pytest.raises(TimeoutError):
        service._track(tid, time.monotonic() - 1, Event())
    assert len(reads) == 2
    recovery.assert_called_once()
