"""Artwork selection, authorization and exact preview bytes with generated data."""
import test_db_path  # noqa: F401

import io
import random
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from threading import Event
from unittest.mock import patch

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from mutagen.id3 import APIC, ID3
from PIL import Image, ImageOps

import auth
import db
from repositories import base
from routers import streaming
from services import cover_extractor as covers, media_locations, telegram_import_service as imports

TRACK = "aa000000-0000-4000-8000-000000000001"
USER = {"id": 1, "username": "admin", "role": "admin"}


def image(color):
    output = io.BytesIO()
    exif = Image.Exif()
    exif[274] = 6
    Image.new("RGBA", (320, 200), color).save(output, "PNG", exif=exif)
    return output.getvalue()


def preview(data, size):
    # Original conversion profile, independent of the cache and its renderer.
    output = io.BytesIO()
    with Image.open(io.BytesIO(data)) as source:
        rotated = ImageOps.exif_transpose(source)
        rotated.thumbnail((size, size), Image.Resampling.LANCZOS)
        rotated.convert("RGB").save(output, format="JPEG", quality=82, optimize=True)
    return output.getvalue()


@pytest.fixture(autouse=True)
def clear_previews():
    covers._cached_preview.cache_clear()
    yield
    covers._cached_preview.cache_clear()
    covers._cover_preview.cache_clear()


@pytest.fixture
def artwork(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "test.db"))
    monkeypatch.setattr(media_locations, "get_effective_music_dir", lambda: str(tmp_path))
    monkeypatch.setattr(streaming, "get_effective_music_dir", lambda: str(tmp_path))
    monkeypatch.setattr(streaming.client, "retrieve", lambda **kwargs: [])
    monkeypatch.setattr(streaming, "DEFAULT_COVER_PATH", str(tmp_path / "fallback.jpg"))
    db.init_db()
    album = db.resolve_album("Cover", "Artist")
    db.add_or_update_track(TRACK, "audio.mp3", "Song", album, "Artist", lyrics="x" * 100_000, file_mtime_ns=42)
    tags = ID3()
    tags.add(APIC(mime="image/png", type=3, data=image("green")))
    tags.save(tmp_path / "audio.mp3")
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO telegram_album_covers VALUES (?,?,?)", (album, image("blue"), "image/png"))
        conn.execute("INSERT INTO telegram_track_covers VALUES (?,?,?)", (TRACK, image("red"), "image/png"))
        conn.execute("INSERT INTO telegram_track_imports VALUES (?,?,?,?)",
                     ("vk:track:1", TRACK, "hash", '{"catalog_metadata":{}}'))
    return album


def test_priorities_auth_and_304(artwork, tmp_path):
    app = FastAPI()
    app.include_router(streaming.router)
    path = f"/api/cover/{TRACK}"
    token = auth.create_access_token(USER)
    headers = {"Authorization": f"Bearer {token}"}
    fallback = tmp_path / "fallback.jpg"
    Image.new("RGB", (180, 180), "gray").save(fallback)
    original = (tmp_path / "audio.mp3").read_bytes()
    with TestClient(app) as client, closing(db.get_connection()) as conn:
        def check(data, mime="image/png"):
            full = client.get(path, headers=headers)
            assert (full.status_code, full.content, full.headers["content-type"]) == (200, data, mime)
            resized = client.get(path, headers=headers, params={"size": 128})
            assert resized.content == preview(data, 128)
            assert resized.headers["content-type"] == "image/jpeg"
            assert resized.headers["cache-control"] == "private, max-age=86400"
            assert resized.headers["etag"] == f'"{TRACK}-0-42-preview-128-jpeg82"'
            return resized.headers["etag"]

        tag = check(image("red"))
        with patch.object(db, "get_track", side_effect=AssertionError), \
             patch.object(streaming, "_resolve_stream_file_path", side_effect=AssertionError), \
             patch.object(imports, "resolve_import_cover", side_effect=AssertionError):
            assert set(db.get_track_cover_identity(TRACK)) == {
                "id", "album_id", "cover_version", "file_mtime_ns", "file_path",
            }
            match = {"If-None-Match": f'"other", {tag}'}
            url = f"{path}?size=128"
            assert client.get(url, headers=match).status_code == 401
            assert client.get(url, headers=match, params={"ct": auth.create_cover_ticket(USER, "other")}).status_code == 401
            with_ticket = client.get(url + "&ct=" + auth.create_cover_ticket(USER, TRACK), headers=match)
            assert (with_ticket.status_code, with_ticket.content, with_ticket.headers["etag"]) == (304, b"", tag)

        # A catalog lookup error still goes directly to the default image.
        with conn:
            conn.execute("UPDATE telegram_track_imports SET evidence='invalid'")
        check(fallback.read_bytes(), "image/jpeg")
        with conn:
            conn.execute("UPDATE telegram_track_imports SET evidence='{}'")
        check(image("blue"))
        with conn:
            conn.execute("DELETE FROM telegram_album_covers")
        check(image("red"))
        with conn:
            conn.execute("DELETE FROM telegram_track_covers")
        check(image("green"))
        assert (tmp_path / "audio.mp3").read_bytes() == original
        (tmp_path / "audio.mp3").unlink()
        check(fallback.read_bytes(), "image/jpeg")
        Image.new("RGB", (180, 180), "pink").save(fallback)
        check(fallback.read_bytes(), "image/jpeg")
        fallback.unlink()
        assert client.get(path, headers=headers).status_code == 404
        auth.revoke_session(token)
        assert client.get(url, headers={**headers, **match}).status_code == 401


def test_one_cover_snapshot_while_import_changes(artwork):
    with closing(db.get_connection()) as writer:
        def concurrent_import(conn, track_id):
            with writer:
                writer.execute("UPDATE telegram_track_imports SET evidence='{}'")
                writer.execute("DELETE FROM telegram_track_covers")
            return original(conn, track_id)

        original = imports._catalog_metadata_exists
        with patch.object(base, "get_connection", wraps=base.get_connection) as opened, \
             patch.object(imports, "_catalog_metadata_exists", concurrent_import), \
             patch.object(imports, "album_cover", side_effect=AssertionError):
            assert imports.resolve_import_cover(TRACK, artwork) == (image("red"), "image/png")
            assert opened.call_count == 1
        assert imports.resolve_import_cover(TRACK, artwork) == (image("blue"), "image/png")
        assert imports.resolve_import_cover(TRACK, None) == (None, None)


def test_etag_and_import_are_one_snapshot_released_before_file_lookup(artwork, tmp_path):
    app = FastAPI()
    app.include_router(streaming.router)
    path = f"/api/cover/{TRACK}"
    headers = {"Authorization": "Bearer " + auth.create_access_token(USER)}
    old, new = image("red"), image("yellow")
    connections = []
    identity = db.get_track_cover_identity
    resolve = streaming._resolve_stream_file_path

    def replace_after_identity(key, *, conn):
        row = identity(key, conn=conn)
        connections.append(conn)
        with closing(db.get_connection()) as writer, writer:
            assert imports.store_track_cover(writer, key, new, "image/png")
        return row

    def resolve_after_close(*args, **kwargs):
        with pytest.raises(sqlite3.ProgrammingError, match="closed"):
            connections[-1].execute("SELECT 1")
        return resolve(*args, **kwargs)

    with TestClient(app) as client:
        with patch.object(db, "get_track_cover_identity", replace_after_identity), \
             patch.object(streaming, "_resolve_stream_file_path", resolve_after_close):
            first = client.get(path, headers=headers)
        assert first.headers["etag"] == f'"{TRACK}-0-42"' and first.content == old
        latest = client.get(path, headers={**headers, "If-None-Match": first.headers["etag"]})
        assert latest.headers["etag"] == f'"{TRACK}-1-42"' and latest.content == new

        # Imported bytes must never bypass the physical file requirement.
        (tmp_path / "audio.mp3").unlink()
        assert client.get(path, headers=headers).status_code == 404


def test_late_preview_cannot_overwrite_replacement(artwork):
    app = FastAPI()
    app.include_router(streaming.router)
    url = f"/api/cover/{TRACK}?size=128"
    headers = {"Authorization": f"Bearer {auth.create_access_token(USER)}"}
    old, new = image("red"), image("yellow")
    started, resume = Event(), Event()

    def resize(data, size):
        if data == old:
            started.set()
            assert resume.wait(10)
        return covers.resize_cover_image(data, size)

    with TestClient(app) as client, ThreadPoolExecutor(max_workers=1) as pool, \
         patch.object(streaming, "resize_cover_image", resize):
        pending = pool.submit(client.get, url, headers=headers)
        try:
            assert started.wait(10)
            with closing(db.get_connection()) as conn, conn:
                assert imports.store_track_cover(conn, TRACK, new, "image/png")
            latest = client.get(url, headers=headers)
        finally:
            resume.set()
        late = pending.result()
        assert late.content == preview(old, 128)
        assert latest.content == preview(new, 128)
        assert late.headers["etag"] != latest.headers["etag"]
        retry = client.get(url, headers={**headers, "If-None-Match": late.headers["etag"]})
        assert retry.content == latest.content and retry.headers["etag"] == latest.headers["etag"]


def test_empty_art_and_missing_album_preserve_original_fallbacks(artwork):
    with closing(db.get_connection()) as conn:
        with conn:
            conn.execute("UPDATE telegram_track_covers SET image=x''")
        assert imports.resolve_import_cover(TRACK, artwork) == (image("blue"), "image/png")
        with conn:
            conn.execute("UPDATE telegram_track_covers SET image=?", (image("red"),))
            conn.execute("UPDATE telegram_track_imports SET evidence='{}'")
            conn.execute("UPDATE telegram_album_covers SET image=x''")
        assert imports.resolve_import_cover(TRACK, artwork) == (image("red"), "image/png")
        with conn:
            conn.execute("UPDATE telegram_track_imports SET evidence='invalid'")
        # Without an album there is no precedence decision or catalog lookup.
        assert imports.resolve_import_cover(TRACK, None) == (image("red"), "image/png")


def test_preview_limits_eviction_and_concurrent_requests():
    data = image("red")
    expected = preview(data, 192)
    with ThreadPoolExecutor(max_workers=6) as pool:
        results = list(pool.map(lambda _: covers.resize_cover_image(data, 192), range(30)))
    assert results == [(expected, "image/jpeg")] * 30
    assert covers._cached_preview.cache_info().currsize == 1
    with patch.object(Image, "open", wraps=Image.open) as decoded:
        assert covers.resize_cover_image(bytes(bytearray(data)), 192)[0] == expected
        assert decoded.call_count == 0
        for size in range(128, 136):
            covers.resize_cover_image(data, size)
        assert covers._cached_preview.cache_info().currsize == 8
        covers.resize_cover_image(data, 192)
        assert decoded.call_count == 9

    oversized = data + bytes(covers._MAX_CACHED_SOURCE)
    before = covers._cached_preview.cache_info()
    assert covers.resize_cover_image(oversized, 192)[0] == expected
    assert covers._cached_preview.cache_info() == before
    for _ in range(2):
        with pytest.raises(OSError):
            covers.resize_cover_image(b"bad", 192)
    assert covers._cached_preview.cache_info().misses == before.misses + 2

    # Simulate a large decoded source without actually allocating its pixels.
    with patch.object(Image, "open") as opened, pytest.raises(ValueError, match="decode budget"):
        source = opened.return_value.__enter__.return_value
        source.width, source.height = 4001, 4000
        covers.resize_cover_image(b"large", 192)
    noisy = Image.frombytes("RGB", (1024, 1024), random.Random(1).randbytes(3 * 1024**2))
    buf = io.BytesIO()
    noisy.save(buf, "PNG")
    with pytest.raises(ValueError, match="output budget"):
        covers.resize_cover_image(buf.getvalue(), 1024)
