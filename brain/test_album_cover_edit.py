"""Whole-album cover edits with real tag writes on generated MP3 frames."""
import test_db_path  # noqa: F401

import base64
import io
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import pytest
from services.cover_colors import ColorThief
from fastapi import HTTPException
from PIL import Image

import db
import metadata
from routers.albums import AlbumEditPayload
from services import album_service as albums, delivery_service, track_metadata_service as service
from services.cover_extractor import extract_cover_bytes

OWNER = {"id": 1, "role": "user"}
AUDIO = (bytes.fromhex("fffb9044") + bytes(413)) * 10


def image(color):
    output = io.BytesIO()
    Image.new("RGBA", (40, 30), color).save(output, "PNG")
    return output.getvalue()


def payload(data):
    return AlbumEditPayload(cover_base64="data:image/png;base64," + base64.b64encode(data).decode())


@pytest.fixture
def album(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "catalog.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    album_id = db.resolve_album("Release", "Band")
    for track in "abc":
        path = tmp_path / f"{track}.mp3"
        path.write_bytes(AUDIO)
        metadata.mutate_audio_file(str(path), metadata.MetadataPatch(
            fields_set={"title", "artist", "album", "album_artist", "lyrics"},
            title=track, artist="Band", album="Release", album_artist="Band", lyrics="lyrics",
        ))
        db.add_or_update_track(track, path.name, track, album_id, "Band", added_by_user_id=1)
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO telegram_track_covers SELECT id,x'01','image/png' FROM tracks")
    return album_id


def journal():
    with closing(db.get_connection()) as conn:
        return [tuple(row) for row in conn.execute("SELECT track_id,status FROM track_mutation_journal ORDER BY id")]


def test_each_file_verified_and_colored_on_every_edit(album, tmp_path):
    data = image("indigo")
    expected = metadata.clean_cover_bytes(data)
    color = "#%02x%02x%02x" % ColorThief(io.BytesIO(expected[0])).get_color(quality=1)
    with patch.object(service, "clean_cover_bytes", wraps=metadata.clean_cover_bytes) as clean, \
         patch.object(service, "ColorThief", wraps=ColorThief) as thief, \
         patch.object(metadata, "verify_mutated_file", wraps=metadata.verify_mutated_file) as verified, \
         patch.object(service, "read_audio_metadata", wraps=metadata.read_audio_metadata) as reread, \
         patch.object(service, "track_mutation_lock", wraps=metadata.track_mutation_lock) as lock, \
         patch.object(delivery_service, "observe", wraps=delivery_service.observe) as observe:
        for version in (1, 2):
            result = albums.update_album(album, payload(data), OWNER, "")
            assert result["status"] == "success" and not result["failed_tracks"]
            assert clean.call_count == thief.call_count == version
            assert verified.call_count == reread.call_count == 3 * version
            assert lock.call_count == observe.call_count == 6 * version
            assert journal() == [(track, "committed") for track in "abc"] * version
            for track in "abc":
                path = tmp_path / f"{track}.mp3"
                assert path.read_bytes().endswith(AUDIO)
                assert extract_cover_bytes(str(path)) == expected
                row = db.get_track(track)
                assert (row["cover_version"], row["cover_color"], row["lyrics"]) == (version, color, "lyrics")
            assert [t["cover_color"] for t in result["tracks"]] == [color] * 3
        with closing(db.get_connection()) as conn:
            assert conn.execute("SELECT count(*) FROM telegram_track_covers").fetchone()[0] == 0
        albums.update_album(album, AlbumEditPayload(cover_action="remove"), OWNER, "")
        assert clean.call_count == thief.call_count == 2
        for track in "abc":
            assert db.get_track(track)["cover_color"] is None
            assert extract_cover_bytes(str(tmp_path / f"{track}.mp3")) == (None, None)


def test_url_rechecks_each_file_and_only_reuses_equal_bytes(album, tmp_path):
    red, blue = image("red"), image("blue")
    edit = AlbumEditPayload(cover_url="https://example.org/cover")
    with patch.object(service, "fetch_cover_from_url_safe", side_effect=[red, red, blue, blue]) as fetch, \
         patch.object(service, "clean_cover_bytes", wraps=metadata.clean_cover_bytes) as clean, \
         patch.object(service, "ColorThief", wraps=ColorThief) as thief:
        result = albums.update_album(album, edit, OWNER, "")
        assert result["status"] == "success" and fetch.call_count == 4
        assert clean.call_count == thief.call_count == 2
        for track, data in zip("abc", [red, blue, blue]):
            assert extract_cover_bytes(str(tmp_path / f"{track}.mp3")) == metadata.clean_cover_bytes(data)
        assert db.get_track("a")["cover_color"] != db.get_track("b")["cover_color"] == db.get_track("c")["cover_color"]

    with patch.object(service, "fetch_cover_from_url_safe", side_effect=[red, red, b"invalid", ValueError("timeout")]):
        result = albums.update_album(album, edit, OWNER, "")
        assert result["status"] == "partial"
        assert [t["track_id"] for t in result["failed_tracks"]] == ["b", "c"]
        assert [db.get_track(t)["cover_version"] for t in "abc"] == [2, 1, 1]


def test_missing_file_precedes_url_request_and_fetch_error_precedes_journal(album, tmp_path):
    edit = AlbumEditPayload(cover_url="https://example.org/cover")
    (tmp_path / "a.mp3").unlink()
    red, blue = image("red"), image("blue")
    with patch("services.media_locations.locate_track_file_strict_candidates", return_value=None), \
         patch.object(service, "fetch_cover_from_url_safe", side_effect=[red, ValueError("timeout"), blue]) as fetch:
        result = albums.update_album(album, edit, OWNER, "")
    assert result["status"] == "partial" and fetch.call_count == 3
    failures = result["failed_tracks"]
    assert [row["track_id"] for row in failures] == ["a", "b"]
    assert "Audio file not found" in failures[0]["error"]
    assert "timeout" in failures[1]["error"]
    assert journal() == [("c", "committed")]
    assert extract_cover_bytes(str(tmp_path / "c.mp3")) == metadata.clean_cover_bytes(blue)


def test_access_before_preflight_and_again_for_each_track(album):
    with patch.object(service, "clean_cover_bytes", side_effect=AssertionError):
        with pytest.raises(HTTPException) as error:
            albums.update_album(album, payload(image("red")), {"id": 2, "role": "user"}, "")
        assert error.value.status_code == 403
    for data in (b"bad", bytes(metadata.MAX_COVER_SIZE_BYTES + 1)):
        with pytest.raises(HTTPException) as error:
            albums.update_album(album, payload(data), OWNER, "")
        assert error.value.status_code == 400
    assert journal() == []

    def ownership_changed(data):
        with closing(db.get_connection()) as conn, conn:
            conn.execute("UPDATE tracks SET added_by_user_id=NULL WHERE id='b'")
        return metadata.clean_cover_bytes(data)

    with patch.object(service, "clean_cover_bytes", ownership_changed):
        result = albums.update_album(album, payload(image("green")), OWNER, "")
    assert result["status"] == "partial" and result["failed_tracks"][0]["track_id"] == "b"
    assert journal() == [("a", "committed"), ("c", "committed")]


def test_color_failure_retried_and_disk_failure_is_per_track(album, tmp_path):
    def replace(path, change):
        if Path(path).stem == "b":
            raise OSError("disk full")
        return metadata.safe_replace_audio_file(path, change)

    data = image("purple")
    original = (tmp_path / "b.mp3").read_bytes()
    with patch.object(service, "safe_replace_audio_file", replace), \
         patch.object(service, "ColorThief", side_effect=[ValueError("color"), ColorThief(io.BytesIO(data))]) as color:
        result = albums.update_album(album, payload(data), OWNER, "")
    assert result["status"] == "partial" and "disk full" in result["failed_tracks"][0]["error"]
    assert color.call_count == 2
    assert not db.get_track("a")["cover_color"] and db.get_track("c")["cover_color"]
    assert (tmp_path / "b.mp3").read_bytes() == original
    assert journal() == [("a", "committed"), ("b", "failed"), ("c", "committed")]
    assert db.get_track("b")["cover_version"] == 0


def test_all_failed_writes_leave_original_tags_and_recoverable_journals(album, tmp_path):
    before = {path: path.read_bytes() for path in tmp_path.glob("*.mp3")}
    with patch.object(metadata, "verify_mutated_file", side_effect=OSError("verification failed")), \
         patch.object(service, "ColorThief") as color, pytest.raises(HTTPException) as error:
        albums.update_album(album, payload(image("green")), OWNER, "")
    assert error.value.status_code == 500 and "verification failed" in error.value.detail
    color.assert_not_called()
    assert journal() == [(track, "failed") for track in "abc"]
    assert all(path.read_bytes() == data for path, data in before.items())
    assert not list((tmp_path / ".tmp_mutations").iterdir())
    service.reconcile_uncommitted_mutations()
    assert journal() == [(track, "committed") for track in "abc"]
    assert all(db.get_track(track)["cover_version"] == 0 for track in "abc")
