import test_db_path  # noqa: F401

from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import sqlite3
from threading import Barrier

import pytest

from repositories import schema, users, vibe_sessions
from repositories.base import get_connection
from repositories.wave_openings import recent_openings


@pytest.fixture
def account(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "sessions.db"))
    schema.init_db()
    schema.init_db()
    return users.create_user("sessions")


def body(request_id, cursor=None, events=()):
    return dict(session_id="session", request_id=request_id, vibe="recent",
                artist_id=None, cursor=cursor, events=list(events))


def test_racing_different_requests_do_not_both_advance(account):
    cursor = vibe_sessions.advance(account, body("one"), lambda *_: [{"id": "first"}]).cursor
    barrier = Barrier(2, timeout=5)

    def choose(_, payload, state):
        barrier.wait()
        return [{"id": payload["request_id"]}]

    def run(key):
        try:
            return vibe_sessions.advance(account, body(key, cursor), choose)
        except vibe_sessions.Conflict:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        replies = list(pool.map(run, ("left", "right")))
    assert replies.count(None) == 1
    winner = next(filter(None, replies))
    replay = vibe_sessions.advance(account, body(winner.picks[0]["id"], cursor), None)
    assert replay.replayed and (replay.picks, replay.cursor) == (winner.picks, winner.cursor)
    assert recent_openings(account) == ["first"]


def test_replay_accounts_for_each_reaction_once_and_preserves_new_feedback(account):
    observed = []

    def choose(_, payload, state):
        observed.append([r["kind"] for r in payload["events"]])
        return [{"id": "next"}]

    first = vibe_sessions.advance(account, body("one"), choose).cursor
    like = dict(event_id="like-1", kind="like", track_id="next")
    skip = dict(event_id="skip-2", kind="skip", track_id="next")
    pending = body("two", first, [like, like])
    second = vibe_sessions.advance(account, pending, choose)
    assert not second.replayed
    replay = vibe_sessions.advance(account, pending, choose)
    assert replay.replayed and replay.picks == second.picks and replay.cursor == second.cursor
    with pytest.raises(vibe_sessions.Conflict):
        vibe_sessions.advance(account, body("two", first, [like, skip]), choose)
    vibe_sessions.advance(account, body("three", second.cursor, [like, skip]), choose)
    assert observed == [[], ["like"], ["skip"]]


def test_failed_commit_rolls_back_rotation_and_does_not_consume_cursor(account):
    with closing(get_connection()) as conn, conn:
        conn.execute("""CREATE TRIGGER fail_commit BEFORE INSERT ON wave_sessions
                        BEGIN SELECT RAISE(ABORT, 'forced failure'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="forced failure"):
        vibe_sessions.advance(account, body("one"), lambda *_: [{"id": "lost"}])
    assert not recent_openings(account)
    with closing(get_connection()) as conn, conn:
        conn.execute("DROP TRIGGER fail_commit")
    vibe_sessions.advance(account, body("one"), lambda *_: [{"id": "kept"}])
    assert recent_openings(account) == ["kept"]


def test_session_cap_and_user_deletion_are_isolated(account, monkeypatch):
    other = users.create_user("other")
    monkeypatch.setattr(vibe_sessions, "MAX_SESSIONS", 2)
    choose = lambda *_: [{"id": "first"}]
    cursor = vibe_sessions.advance(other, body("one"), choose).cursor
    for i in range(4):
        vibe_sessions.advance(account, {**body("one"), "session_id": str(i)}, choose)
    with closing(get_connection()) as conn, conn:
        assert conn.execute("SELECT count(*) FROM wave_sessions WHERE user_id=?", (account,)).fetchone()[0] == 2
        conn.execute("DELETE FROM users WHERE id=?", (account,))
        assert conn.execute("SELECT count(*) FROM wave_sessions").fetchone()[0] == 1
    assert vibe_sessions.advance(other, body("one"), None).cursor == cursor
