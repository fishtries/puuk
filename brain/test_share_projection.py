"""Characterize the public projection and its snapshot across album batches."""
import test_db_path  # noqa: F401

from contextlib import closing
from threading import Event
import time
import uuid

from fastapi import HTTPException
from fastapi.testclient import TestClient
import pytest
from starlette.requests import Request

import db
from api import app
from auth import create_access_token
from repositories import artist_credits
from repositories.base import deadline_context
from routers import share
from serializers import serialize_share_tracks


@pytest.fixture
def library(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "share.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    user = db.create_user("share-listener")
    album = db.resolve_album("Music", "Singer")
    token = create_access_token(db.get_user_by_id(user))
    return user, album, "Bearer " + token


def resolve_album(library, *, cancel=None):
    _, album, auth = library
    request = Request({"type": "http", "headers": [(b"authorization", auth.encode())]})
    return share.resolve_share(request, "album", str(album), time.monotonic() + 10, cancel)


def test_shared_tracks_match_full_rows_including_unicode_spaces_and_format(library, monkeypatch):
    user, album, auth = library
    texts = [None, "", " \n\t\r", "\u0085\xa0\u2005\u3000", "\x1c\x1d\x1f",
             "\x00", "\u200b", "\ufeff", " [00:03] три ", "песня" * 12000]
    ids = [str(uuid.uuid4()) for _ in texts]
    with closing(db.get_connection()) as conn, conn:
        for i, (tid, lyrics) in enumerate(zip(ids, texts)):
            db.add_or_update_track(
                tid, f"private/{i}.flac", f"Song {i}", album, "Singer",
                lyrics=lyrics, genre="Pop", duration=i + .25, conn=conn,
                artist_source=artist_credits.CreditSource("tags", ["Singer", "Guest"]),
            )
        conn.execute("UPDATE tracks SET comment='private', cover_version=4, format=NULL")
        conn.execute("UPDATE delivery_versions SET state='ready', content_version=? WHERE track_id=?",
                     ("a" * 64, ids[0]))
        conn.execute("INSERT INTO user_favorites(user_id,track_id) VALUES(?,?)", (user, ids[1]))
        full = conn.execute("SELECT t.*, a.title AS album FROM tracks t JOIN albums a ON a.id=t.album_id")
        hydrated = artist_credits.hydrate_track_credits(full.fetchall(), conn=conn)
        expected = {t["id"]: t for t in serialize_share_tracks(hydrated, "https://web.puuk.fun", user, conn=conn)}

    def check_columns(rows, **kwargs):
        for row in rows:
            assert "has_lyrics" in row.keys()
            assert {"lyrics", "comment", "auto_genres", "added_by_user_id"}.isdisjoint(row.keys())
        return artist_credits.hydrate_track_credits(rows, **kwargs)

    monkeypatch.setattr(share, "hydrate_track_credits", check_columns)
    artist_id = artist_credits.artist_id_for_name("Guest")
    with closing(TestClient(app, headers={"Authorization": auth})) as client:
        for kind, key in [("album", album), ("artist", artist_id), ("track", ids[3])]:
            response = client.get(f"/api/share/{kind}/{key}")
            assert response.status_code == 200
            result = response.json()
            if kind == "track":
                assert result["tracks"] == [result["entity"]] == [expected[key]]
            else:
                assert result["tracks"] == [expected[tid] for tid in ids]
    assert [expected[tid]["has_lyrics"] for tid in ids] == [False] * 5 + [True] * 5
    assert expected[ids[0]]["format"] == "flac"
    assert expected[ids[0]]["content_version"] == "a" * 64
    assert expected[ids[1]]["is_liked"]


def add_rows(album, count):
    with closing(db.get_connection()) as conn, conn:
        conn.executemany(
            "INSERT INTO tracks(id, file_path, title, album_id, duration) VALUES(?,?,?,?,?)",
            ((str(i), f"{i}.mp3", f"Track {i}", album, 3.25) for i in reversed(range(count))),
        )


def test_exact_album_bound_and_too_large_before_loading_tracks(library, monkeypatch):
    _, album, _ = library
    add_rows(album, 5000)
    sizes = []
    queries = []

    def traced_connection(**kwargs):
        conn = db.get_connection(**kwargs)
        conn.set_trace_callback(queries.append)
        return conn

    def collect(rows, **kwargs):
        sizes.append(len(rows))
        return artist_credits.hydrate_track_credits(rows, **kwargs)

    monkeypatch.setattr(share, "get_connection", traced_connection)
    monkeypatch.setattr(share, "hydrate_track_credits", collect)
    page = resolve_album(library)
    assert [row["id"] for row in page["tracks"]] == [str(i) for i in reversed(range(5000))]
    assert page["entity"]["cover_id"] == "4999"
    assert page["entity"]["track_count"] == 5000
    assert page["entity"]["total_duration"] == 16250
    assert page["tracks"][-1]["album_artists"] == page["entity"]["artists"]
    assert sum("FROM album_artists" in sql for sql in queries) == 1
    assert sum(sizes) == 5000 and max(sizes) <= 400
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO tracks(id, file_path, title, album_id) VALUES('x','x.mp3','x',?)", (album,))
    sizes.clear()
    with pytest.raises(HTTPException) as exc:
        resolve_album(library)
    assert exc.value.status_code == 422 and exc.value.detail["code"] == "entity_too_large"
    assert not sizes


def test_album_credits_are_only_reused_for_matching_display_batches(library):
    _, album, _ = library
    other = db.resolve_album("Elsewhere", "Guest")
    with closing(db.get_connection()) as conn:
        row = conn.execute("SELECT * FROM albums WHERE id=?", (album,)).fetchone()
        hydrated, = artist_credits.hydrate_album_credits([row], conn=conn, read_only=True)
        rows = [{"id": "1", "album_id": album}, {"id": "2", "album_id": other}]
        tracks = artist_credits.hydrate_track_credits(rows, conn=conn, read_only=True, hydrated_album=hydrated)
        assert [track["album_artist"] for track in tracks] == ["Singer", "Guest"]
        hydrated["artists"] = []
        full, = artist_credits.hydrate_track_credits(rows[:1], conn=conn, hydrated_album=hydrated)
        assert full["album_artist"] == "Singer"


def test_likes_and_versions_across_batches_are_from_one_snapshot(library, monkeypatch):
    user, album, _ = library
    add_rows(album, 401)
    written = False

    def edit_after_first(rows, base, user_id, *, conn):
        nonlocal written
        result = serialize_share_tracks(rows, base, user_id, conn=conn)
        if not written:
            with closing(db.get_connection()) as writer, writer:
                writer.execute("INSERT INTO user_favorites(user_id, track_id) VALUES(?, '0')", (user,))
                writer.execute("INSERT INTO delivery_versions(track_id, state, content_version) VALUES('0','ready',?)",
                               ("b" * 64,))
                writer.execute("UPDATE tracks SET title='Changed' WHERE id='0'")
            written = True
        return result

    monkeypatch.setattr(share, "serialize_share_tracks", edit_after_first)
    old = resolve_album(library)["tracks"][-1]
    new = resolve_album(library)["tracks"][-1]
    assert old["id"] == new["id"] == "0"
    assert (old["title"], old["is_liked"], old["content_version"]) == ("Track 0", False, None)
    assert (new["title"], new["is_liked"], new["content_version"]) == ("Changed", True, "b" * 64)


def test_cancellation_after_first_batch_stops_credit_reads(library, monkeypatch):
    _, album, _ = library
    add_rows(album, 700)
    cancel = Event()

    def stop(rows, base, user_id, *, conn):
        assert not cancel.is_set()
        result = serialize_share_tracks(rows, base, user_id, conn=conn)
        cancel.set()
        return result

    monkeypatch.setattr(share, "serialize_share_tracks", stop)
    with deadline_context(cancel=cancel), pytest.raises(TimeoutError, match="delivery_busy"):
        resolve_album(library)
    assert cancel.is_set()
