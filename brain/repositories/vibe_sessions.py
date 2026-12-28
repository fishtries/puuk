"""One acknowledged page per authenticated wave session, including retry state."""
from contextlib import closing
from dataclasses import dataclass
import hashlib
import json
import time
from uuid import uuid4

from repositories.base import get_connection, read_connection
from repositories.wave_openings import remember_opening

SESSION_TTL = 24 * 60 * 60
MAX_SESSIONS = 24


@dataclass(frozen=True)
class Page:
    picks: list[dict]
    cursor: str | None
    replayed: bool


class Conflict(Exception):
    """A changed retry, different mode or competing request for this cursor."""


class Expired(Exception):
    """The client no longer has resumable state on this server."""


def _load(conn, user_id, body, digest):
    row = conn.execute("SELECT * FROM wave_sessions WHERE user_id=? AND session_id=?",
                       (user_id, body["session_id"])).fetchone()
    if row is None:
        if body["cursor"] is not None:
            raise Expired
        return None, None
    if row["updated_at"] <= time.time() - SESSION_TTL:
        raise Expired
    if row["request_id"] == body["request_id"]:
        if row["request_hash"] != digest:
            raise Conflict
        return None, Page(json.loads(row["picks"]), row["next_cursor"], replayed=True)
    if (row["next_cursor"] is None or row["next_cursor"] != body["cursor"]
            or row["vibe"] != body["vibe"] or row["artist_id"] != body["artist_id"]):
        raise Conflict
    return json.loads(row["state"]), None


def advance(user_id, body, choose_page) -> Page:
    """Compute outside the writer lock, then compare the original cursor again.

    A lost response is recoverable even if two workers raced the same request.
    Only the winning calculation can advance feedback, rotation and the cursor.
    """
    digest = hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()
    with read_connection() as conn:
        state, replay = _load(conn, user_id, body, digest)
    if replay is not None:
        return replay
    state = state or {"events": [], "flow": {}}
    seen = set(state["events"])
    fresh = []
    for event in body["events"]:
        key = event["event_id"]
        if key not in seen:
            seen.add(key)
            fresh.append(event)
            state["events"].append(key)
    state["events"] = state["events"][-512:]
    picks = choose_page(user_id, {**body, "events": fresh}, state["flow"])
    cursor = uuid4().hex if picks else None
    saved = json.dumps(state)
    with closing(get_connection()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        _, replay = _load(conn, user_id, body, digest)
        if replay is not None:
            return replay
        now = int(time.time())
        if body["cursor"] is None:
            conn.execute("DELETE FROM wave_sessions WHERE updated_at <= ?", (now - SESSION_TTL,))
            conn.execute("""DELETE FROM wave_sessions WHERE rowid IN (
                SELECT rowid FROM wave_sessions WHERE user_id=?
                ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?)""",
                         (user_id, MAX_SESSIONS - 1))
            if picks:
                remember_opening(conn, user_id, picks[0]["id"])
        conn.execute("""INSERT INTO wave_sessions
            (user_id, session_id, vibe, artist_id, request_id, request_hash,
             next_cursor, state, picks, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, session_id) DO UPDATE SET
                request_id=excluded.request_id, request_hash=excluded.request_hash,
                next_cursor=excluded.next_cursor, state=excluded.state,
                picks=excluded.picks, updated_at=excluded.updated_at""",
                     (user_id, body["session_id"], body["vibe"], body["artist_id"],
                      body["request_id"], digest, cursor, saved, json.dumps(picks), now))
    return Page(picks, cursor, replayed=False)
