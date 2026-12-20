import test_db_path  # noqa: F401 — isolate the database before importing db

from contextlib import closing
import sqlite3
from threading import Event
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

import db
import serializers
from auth import create_access_token
from repositories.base import deadline_context
from repositories.wave import reset_taste

with patch("qdrant_client.QdrantClient"):
    from api import app


VERSION = "a" * 64


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "catalog.db"))
    db.init_db()
    user = db.create_user("listener")
    album = db.resolve_album("Album", album_artist="Artist")
    for track_id, lyrics in [("a", "line"), ("b", "\t"), ("c", None)]:
        db.add_or_update_track(track_id, f"{track_id}.mp3", f"Song {track_id}", album, "Artist", lyrics=lyrics)
    with closing(db.get_connection()) as conn, conn:
        conn.executemany("UPDATE delivery_versions SET state=?, content_version=? WHERE track_id=?", [
            ("ready", VERSION, "a"), ("pending", "b" * 64, "b"),
        ])
        conn.execute("DELETE FROM delivery_versions WHERE track_id='c'")
    db.add_favorite(user, "a", provenance="import")
    reset_taste(user)
    db.add_favorite(db.create_user("other"), "b")

    token = create_access_token(db.get_user_by_id(user))
    # Keep the app lifespan (library scan and background workers) disabled.
    with closing(TestClient(app, headers={"Authorization": f"Bearer {token}"})) as client:
        yield client, user, album


def test_catalog_likes_survive_taste_reset_and_off_page_likes_change_etag(catalog):
    client, user, _ = catalog
    page = client.get("/api/tracks?limit=1")
    track, = page.json()
    assert (track["id"], track["is_liked"], track["content_version"]) == ("a", True, VERSION)
    assert track["has_lyrics"] and track["lyrics"] == ""
    assert client.get("/api/tracks/a?credits_only=true").json() == track
    assert client.get("/api/tracks/b?credits_only=true").json()["is_liked"] is False
    favorite, = client.get("/api/favorites").json()
    assert favorite["favorited_at"]
    assert favorite == {**track, "favorited_at": favorite["favorited_at"]}

    headers = {"If-None-Match": page.headers["etag"]}
    assert client.get("/api/tracks?limit=1", headers=headers).status_code == 304
    db.add_favorite(user, "c")
    refreshed = client.get("/api/tracks?limit=1", headers=headers)
    assert refreshed.headers["etag"] != page.headers["etag"]
    assert refreshed.json() == [track]


def test_one_track_preview_still_checks_the_runner_up(catalog):
    client, _, _ = catalog
    preview = client.get("/api/search?q=song&limit=1").json()
    assert preview["best_match"] is None
    track, = preview["tracks"]
    assert (track["id"], track["content_version"], track["is_liked"]) == ("a", VERSION, True)
    page = client.get("/api/search/tracks?q=song&limit=1").json()
    assert page == {"tracks": [track], "next_offset": 1}


def test_history_repeated_plays_keep_their_own_times_and_cursor(catalog):
    client, user, _ = catalog
    times = [f"2025-01-0{day}T00:00:00+00:00" for day in (1, 2, 3)]
    for track_id, played_at in zip(("b", "a", "a"), times):
        db.add_history(user, track_id, playback_id=played_at, occurred_at=played_at)

    first = client.get("/api/history/plays?limit=2").json()
    newest, previous = first["items"]
    assert [(t["id"], t["played_at"], t["content_version"], t["is_liked"]) for t in first["items"]] == [
        ("a", times[2], VERSION, True), ("a", times[1], VERSION, True),
    ]
    assert newest["history_id"] != previous["history_id"]
    assert first["next_cursor"] == {"before_time": times[1], "before_id": previous["history_id"]}
    last = client.get("/api/history/plays", params=first["next_cursor"]).json()
    oldest, = last["items"]
    assert (oldest["id"], oldest["is_liked"], oldest["content_version"]) == ("b", False, None)
    assert last["next_cursor"] is None
    assert client.get("/api/history").json() == [newest, oldest]


def test_playlist_keeps_each_entry_in_position_order(catalog):
    client, user, _ = catalog
    playlist = db.create_playlist("Repeats", user)
    with closing(db.get_connection()) as conn, conn:
        conn.executemany("INSERT INTO playlist_tracks(id, playlist_id, track_id, position, added_at) VALUES (?,?,?,?,?)", [
            (11, playlist, "a", 2, "2025-01-01"),
            (12, playlist, "b", 1, "2025-01-02"),
            (13, playlist, "a", 0, "2025-01-03"),
        ])
    rows = client.get(f"/api/playlists/{playlist}").json()["tracks"]
    assert [(t["playlist_entry_id"], t["added_at"], t["id"], t["content_version"], t["is_liked"]) for t in rows] == [
        (13, "2025-01-03", "a", VERSION, True),
        (12, "2025-01-02", "b", None, False),
        (11, "2025-01-01", "a", VERSION, True),
    ]


def test_shared_album_filters_private_fields_and_blank_lyrics(catalog):
    client, _, album = catalog
    # SQLite trim() keeps a tab in summary rows. Share uses Python strip().
    detail = client.get(f"/api/albums/{album}").json()["tracks"]
    assert [(t["id"], t["content_version"], t["is_liked"], t["has_lyrics"]) for t in detail] == [
        ("a", VERSION, True, True), ("b", None, False, True), ("c", None, False, False),
    ]
    rows = client.get(f"/api/share/album/{album}").json()["tracks"]
    assert [(t["id"], t["content_version"], t["is_liked"], t["has_lyrics"]) for t in rows] == [
        ("a", VERSION, True, True), ("b", None, False, False), ("c", None, False, False),
    ]
    for row in rows:
        assert row["coverArt"].startswith("https://web.puuk.fun/api/cover/")
        assert {"lyrics", "file_path", "stream_url", "audio_revision", "favorited_at"}.isdisjoint(row)


@pytest.fixture
def trace_reads(monkeypatch):
    opened, queries = [], []
    connect = sqlite3.connect

    def traced_connect(*args, **kwargs):
        conn = connect(*args, **kwargs)
        conn.set_trace_callback(queries.append)
        opened.append(conn)
        return conn

    monkeypatch.setattr(sqlite3, "connect", traced_connect)
    return opened, queries


def test_batch_reads_only_unique_ids_on_one_connection(catalog, trace_reads):
    _, user, _ = catalog
    ids = [f"track-{i}" for i in range(997)]
    with closing(db.get_connection()) as conn, conn:
        conn.executemany("INSERT INTO tracks(id, file_path, title) VALUES (?, ?, ?)",
                         ((tid, tid + ".mp3", tid) for tid in ids))
        conn.executemany("INSERT OR REPLACE INTO delivery_versions(track_id, state, content_version) VALUES (?, ?, ?)",
                         [(ids[0], "hashing", VERSION), (ids[400], "failed", VERSION), (ids[-1], "ready", VERSION)])
        conn.executemany("INSERT INTO user_favorites(user_id, track_id) VALUES (?, ?)",
                         [(user, "c"), (user, ids[400]), (user, ids[-1])])

    opened, queries = trace_reads
    opened.clear()
    queries.clear()
    assert serializers.serialize_tracks([], "", user_id=user) == []
    assert not opened
    # Include more than a full batch of duplicates and both accepted ID keys.
    order = ["a", "b", "c", *ids] + ["a"] * 401
    rows = [{"id": tid} for tid in order]
    rows[-1] = {"track_id": "a"}
    tracks = serializers.serialize_tracks(rows, "", user_id=user)
    assert [t["id"] for t in tracks] == order
    assert {t["id"] for t in tracks if t["is_liked"]} == {"a", "c", ids[400], ids[-1]}
    assert [t["content_version"] for t in tracks] == [
        VERSION if tid in ("a", ids[-1]) else None for tid in order
    ]
    assert len(opened) == 1
    for table in ("delivery_versions", "user_favorites"):
        assert sum(f"FROM {table}" in sql for sql in queries) == 3
    with pytest.raises(sqlite3.ProgrammingError):
        opened[0].execute("SELECT 1")


def test_page_metadata_excludes_lookahead_and_skips_cached_responses(catalog, trace_reads):
    client, user, _ = catalog
    _, queries = trace_reads
    for tid in ("b", "a"):
        db.add_history(user, tid)

    def metadata_queries():
        return [sql for sql in queries if "FROM delivery_versions" in sql or "SELECT track_id FROM user_favorites" in sql]

    for url in ("/api/search?q=song&limit=1", "/api/search/tracks?q=song&limit=1",
                "/api/history/plays?limit=1", "/api/tracks?limit=1"):
        queries.clear()
        page = client.get(url)
        assert page.status_code == 200
        assert len(metadata_queries()) == 2
        assert all("'a'" in sql and "'b'" not in sql for sql in metadata_queries())

    queries.clear()
    assert client.get("/api/tracks?limit=1", headers={"If-None-Match": page.headers["etag"]}).status_code == 304
    assert not metadata_queries()


def test_versions_and_likes_share_a_snapshot_only_within_one_response(catalog):
    _, user, _ = catalog
    read_versions = serializers.get_content_versions

    def concurrent_change(ids, *, conn):
        versions = read_versions(ids, conn=conn)
        with closing(db.get_connection()) as writer, writer:
            writer.execute("UPDATE delivery_versions SET state='hashing' WHERE track_id='a'")
            writer.execute("DELETE FROM user_favorites WHERE user_id=? AND track_id='a'", (user,))
        return versions

    with patch.object(serializers, "get_content_versions", concurrent_change):
        current = serializers.serialize_track({"id": "a"}, "", user_id=user)
    following = serializers.serialize_track({"id": "a"}, "", user_id=user)
    assert (current["content_version"], current["is_liked"]) == (VERSION, True)
    assert (following["content_version"], following["is_liked"]) == (None, False)


def test_share_honors_cancellation_during_projection_and_keeps_borrowed_connection(catalog, monkeypatch):
    _, user, _ = catalog
    cancel = Event()
    project = serializers.share_track

    def cancel_after_first(dto):
        assert not cancel.is_set()
        cancel.set()
        return project(dto)

    monkeypatch.setattr(serializers, "share_track", cancel_after_first)
    with closing(db.get_connection()) as conn:
        conn.execute("BEGIN")
        with deadline_context(cancel=cancel), pytest.raises(TimeoutError, match="delivery_busy"):
            serializers.serialize_share_tracks([{"id": "a"}, {"id": "b"}], "", user, conn=conn)
        assert cancel.is_set() and conn.in_transaction
