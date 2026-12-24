import test_db_path  # Must precede config/app imports.
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import uuid
from unittest import mock

import pytest
from mutagen.id3 import ID3, TIT2, TPE1, TALB, APIC
from PIL import Image
from starlette.testclient import TestClient

with mock.patch("qdrant_client.QdrantClient"):
    import config
    import db
    from api import app
    from auth import create_access_token
    from repositories import delivery
    from repositories.base import get_connection
    from security import hash_password

@pytest.fixture(scope="module")
def sample_audio_files():
    with tempfile.TemporaryDirectory(prefix="puuk_replace_samples_") as tmp_dir:
        tmp = Path(tmp_dir)
        orig_mp3 = tmp / "orig.mp3"
        repl_mp3 = tmp / "repl.mp3"
        repl_flac = tmp / "repl.flac"
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-y", str(orig_mp3)],
            check=True,
        )
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=880:duration=1.5", "-y", str(repl_mp3)],
            check=True,
        )
        subprocess.run(
            ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=660:duration=1.2", "-y", str(repl_flac)],
            check=True,
        )
        yield {"orig_mp3": orig_mp3, "repl_mp3": repl_mp3, "repl_flac": repl_flac}


def _make_cover_bytes(color=(220, 60, 40)) -> bytes:
    img = Image.new("RGB", (64, 64), color)
    buf = io.BytesIO()
    img.save(buf, format="JPEG")
    return buf.getvalue()


def _tag_mp3(path: Path, *, title: str, artist: str, album: str, cover: bytes | None = None) -> bytes:
    try:
        tags = ID3(str(path))
    except Exception:
        tags = ID3()
    tags.delall("TIT2")
    tags.delall("TPE1")
    tags.delall("TALB")
    tags.delall("APIC")
    tags.add(TIT2(encoding=3, text=title))
    tags.add(TPE1(encoding=3, text=artist))
    tags.add(TALB(encoding=3, text=album))
    if cover is not None:
        tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="Cover", data=cover))
    tags.save(str(path))
    return path.read_bytes()


@pytest.fixture
def replace_env(tmp_path, monkeypatch, sample_audio_files):
    db_path = tmp_path / "replace_test.db"
    music_dir = tmp_path / "music"
    music_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setenv("PUUK_DB_PATH", str(db_path))
    monkeypatch.setenv("MUSIC_DIR", str(music_dir))
    monkeypatch.setattr(config, "DELIVERY_LOCK_DIR", str(tmp_path / "locks"))
    monkeypatch.setattr(config, "CDN_DELIVERY_ENABLED", False)
    os.makedirs(tmp_path / "locks", mode=0o700, exist_ok=True)
    db.init_db()

    admin_id = db.create_user("rep_admin", hash_password("pass"), role="admin")
    owner_id = db.create_user("rep_owner", hash_password("pass"), role="user")
    other_id = db.create_user("rep_other", hash_password("pass"), role="user")

    admin_headers = {"Authorization": f"Bearer {create_access_token(db.get_user_by_id(admin_id))}"}
    owner_headers = {"Authorization": f"Bearer {create_access_token(db.get_user_by_id(owner_id))}"}
    other_headers = {"Authorization": f"Bearer {create_access_token(db.get_user_by_id(other_id))}"}

    track_id = str(uuid.uuid4())
    rel_path = "Artists/TestArtist/original.mp3"
    orig_abs = music_dir / rel_path
    orig_abs.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(sample_audio_files["orig_mp3"], orig_abs)
    orig_cover = _make_cover_bytes((10, 120, 220))
    orig_bytes = _tag_mp3(orig_abs, title="Original Title", artist="Original Artist", album="Original Album", cover=orig_cover)

    album_id = db.resolve_album("Original Album", album_artist="Original Artist", year="2022")
    db.add_or_update_track(
        track_id,
        rel_path,
        "Original Title",
        album_id,
        "Original Artist",
        lyrics="[00:01.00]Original line",
        added_by_user_id=owner_id,
        duration=1.0,
        genre="Electronic",
        file_size=len(orig_bytes),
        file_mtime_ns=orig_abs.stat().st_mtime_ns,
    )

    st = orig_abs.stat()
    orig_digest = hashlib.sha256(orig_bytes).hexdigest()
    with delivery.transaction() as conn:
        conn.execute(
            """INSERT INTO delivery_versions(track_id,state,content_version,fingerprint,content_length)
            VALUES (?,'ready',?,?,?) ON CONFLICT(track_id) DO UPDATE SET state='ready',
            content_version=excluded.content_version,fingerprint=excluded.fingerprint,content_length=excluded.content_length""",
            (track_id, orig_digest, json.dumps(delivery.fingerprint(st), separators=(",", ":")), st.st_size),
        )
        conn.execute(
            "UPDATE tracks SET loudness_status='analyzed', loudness_lufs=-14.0, normalization_gain_db=0.0, audio_review_blocked=1 WHERE id=?",
            (track_id,),
        )
        conn.execute(
            "INSERT INTO track_word_lyrics(track_id,revision,payload_json,audio_sha256,file_path,file_size,file_mtime_ns) VALUES (?,?,?,?,?,?,?)",
            (track_id, "rev1", "{}", orig_digest, rel_path, st.st_size, st.st_mtime_ns),
        )

    client = TestClient(app)
    with mock.patch("qdrant_client.QdrantClient") as q, \
         mock.patch("services.media_locations.client.retrieve", return_value=[]), \
         mock.patch("services.track_replacement_service.publish_import_analysis"):
        q.return_value.retrieve.return_value = []
        yield {
            "client": client,
            "music_dir": music_dir,
            "track_id": track_id,
            "orig_abs": orig_abs,
            "orig_digest": orig_digest,
            "owner_id": owner_id,
            "admin_headers": admin_headers,
            "owner_headers": owner_headers,
            "other_headers": other_headers,
            "samples": sample_audio_files,
        }
    client.close()


def test_replace_track_by_file_preserves_metadata_and_invalidates_state(replace_env, tmp_path):
    client = replace_env["client"]
    tid = replace_env["track_id"]

    new_file = tmp_path / "replacement.mp3"
    shutil.copy2(replace_env["samples"]["repl_mp3"], new_file)
    new_bytes = _tag_mp3(new_file, title="Wrong Uploaded Title", artist="Wrong Artist", album="Wrong Album")

    resp = client.post(
        f"/api/tracks/{tid}/replace",
        headers=replace_env["owner_headers"],
        files={"file": ("better.mp3", new_bytes, "audio/mpeg")},
        data={"metadata_mode": "keep"},
    )
    assert resp.status_code == 200, resp.text
    payload = resp.json()
    assert payload["status"] == "success"
    track = payload["track"]
    assert track["id"] == tid
    assert track["title"] == "Original Title"
    assert track["artist"] == "Original Artist"
    assert track["album"] == "Original Album"
    assert track["lyrics"] == "[00:01.00]Original line"
    assert track["loudness_status"] == "pending"
    assert track["normalization_gain_db"] is None
    assert track["has_cover"] is True

    # Old If-Match precondition is rejected after replacement
    old_stream = client.get(
        f"/api/stream/{tid}",
        headers={**replace_env["owner_headers"], "If-Match": f'"sha256-{replace_env["orig_digest"]}"'},
    )
    assert old_stream.status_code == 412

    # Word lyrics invalidated & analysis queued
    conn = get_connection()
    try:
        assert conn.execute("SELECT 1 FROM track_word_lyrics WHERE track_id=?", (tid,)).fetchone() is None
        analysis = conn.execute("SELECT refresh FROM telegram_import_analysis WHERE track_id=?", (tid,)).fetchone()
        assert analysis is not None and analysis["refresh"] == 1
        row = conn.execute("SELECT audio_review_blocked FROM tracks WHERE id=?", (tid,)).fetchone()
        assert row["audio_review_blocked"] == 0
    finally:
        conn.close()


def test_replace_track_from_audio_updates_metadata(replace_env, tmp_path):
    client = replace_env["client"]
    tid = replace_env["track_id"]

    new_file = tmp_path / "fresh.mp3"
    shutil.copy2(replace_env["samples"]["repl_mp3"], new_file)
    new_cover = _make_cover_bytes((20, 200, 90))
    new_bytes = _tag_mp3(new_file, title="Fresh Title", artist="Fresh Artist", album="Fresh Album", cover=new_cover)

    resp = client.post(
        f"/api/tracks/{tid}/replace",
        headers=replace_env["owner_headers"],
        files={"file": ("fresh.mp3", new_bytes, "audio/mpeg")},
        data={"metadata_mode": "from_audio"},
    )
    assert resp.status_code == 200, resp.text
    track = resp.json()["track"]
    assert track["title"] == "Fresh Title"
    assert track["artist"] == "Fresh Artist"
    assert track["album"] == "Fresh Album"
    assert track["has_cover"] is True


def test_replace_telegram_imported_track_retires_old_path(replace_env, tmp_path):
    client = replace_env["client"]
    music_dir = replace_env["music_dir"]

    tid = str(uuid.uuid4())
    old_bytes = replace_env["samples"]["orig_mp3"].read_bytes()
    old_sha = hashlib.sha256(old_bytes).hexdigest()
    old_rel = f"telegram/{old_sha[:2]}/{old_sha}.mp3"
    old_abs = music_dir / old_rel
    old_abs.parent.mkdir(parents=True, exist_ok=True)
    old_abs.write_bytes(old_bytes)

    db.add_or_update_track(tid, old_rel, "TG Track", None, "TG Artist", added_by_user_id=replace_env["owner_id"])

    new_bytes = replace_env["samples"]["repl_mp3"].read_bytes()
    resp = client.post(
        f"/api/tracks/{tid}/replace",
        headers=replace_env["owner_headers"],
        files={"file": ("new.mp3", new_bytes, "audio/mpeg")},
    )
    assert resp.status_code == 200, resp.text
    updated = resp.json()["track"]
    assert updated["file_path"] != old_rel
    assert updated["file_path"].startswith("telegram/")
    assert not old_abs.exists()
    assert (music_dir / updated["file_path"]).is_file()

    conn = get_connection()
    try:
        retired = conn.execute("SELECT track_id FROM retired_import_paths WHERE rel_path=?", (old_rel,)).fetchone()
        assert retired is not None and retired["track_id"] == tid
        claim = conn.execute("SELECT rel_path FROM track_path_claims WHERE track_id=?", (tid,)).fetchone()
        assert claim is not None and claim["rel_path"] == updated["file_path"]
    finally:
        conn.close()


def test_replace_track_by_platform_link(replace_env, tmp_path):
    client = replace_env["client"]
    tid = replace_env["track_id"]

    downloaded = tmp_path / "yt_dl.mp3"
    shutil.copy2(replace_env["samples"]["repl_mp3"], downloaded)

    async def fake_child(action, directory, payload, timeout_sec=180):
        if action == "link":
            assert payload["url"] == "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
            return ["Track", "track", [{"type": "direct", "url": payload["url"], "provider_id": "dQw4w9WgXcQ"}]]
        if action == "audio":
            directory.mkdir(parents=True, exist_ok=True)
            out = directory / "audio.mp3"
            shutil.copy2(downloaded, out)
            return {"path": str(out), "sha256": "abc"}
        raise AssertionError(f"Unexpected action {action}")

    with mock.patch("services.track_replacement_service._run_import_sources_child", side_effect=fake_child):
        resp = client.post(
            f"/api/tracks/{tid}/replace",
            headers=replace_env["owner_headers"],
            json={"url": "https://youtu.be/dQw4w9WgXcQ", "metadata_mode": "keep"},
        )
    assert resp.status_code == 200, resp.text
    assert resp.json()["track"]["title"] == "Original Title"


def test_replace_track_rejects_playlist_link(replace_env):
    client = replace_env["client"]
    tid = replace_env["track_id"]

    resp = client.post(
        f"/api/tracks/{tid}/replace",
        headers=replace_env["owner_headers"],
        json={"url": "https://open.spotify.com/album/1234567890123456789012"},
    )
    assert resp.status_code == 400
    assert resp.json()["detail"]["code"] == "link_not_single_track"


def test_replace_track_by_direct_url_and_ssrf_guard(replace_env):
    client = replace_env["client"]
    tid = replace_env["track_id"]

    # SSRF private IP must be blocked
    with mock.patch("services.track_replacement_service.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("127.0.0.1", 0))]):
        ssrf_resp = client.post(
            f"/api/tracks/{tid}/replace",
            headers=replace_env["owner_headers"],
            json={"url": "https://internal.example/song.mp3"},
        )
    assert ssrf_resp.status_code == 400
    assert ssrf_resp.json()["detail"]["code"] == "forbidden_link"

    # Public direct audio URL succeeds
    repl_bytes = replace_env["samples"]["repl_mp3"].read_bytes()
    fake_resp = mock.MagicMock()
    fake_resp.is_redirect = False
    fake_resp.is_permanent_redirect = False
    fake_resp.status_code = 200
    fake_resp.headers = {"Content-Length": str(len(repl_bytes))}
    fake_resp.iter_content.return_value = [repl_bytes]

    with mock.patch("services.track_replacement_service.socket.getaddrinfo", return_value=[(2, 1, 6, "", ("93.184.216.34", 0))]), \
         mock.patch("services.track_replacement_service.requests.get", return_value=fake_resp):
        ok_resp = client.post(
            f"/api/tracks/{tid}/replace",
            headers=replace_env["owner_headers"],
            json={"url": "https://cdn.example.com/audio/song.mp3"},
        )
    assert ok_resp.status_code == 200, ok_resp.text


def test_replace_track_rbac_and_validation(replace_env):
    client = replace_env["client"]
    tid = replace_env["track_id"]

    # Other non-admin user forbidden
    repl_bytes = replace_env["samples"]["repl_mp3"].read_bytes()
    forbidden = client.post(
        f"/api/tracks/{tid}/replace",
        headers=replace_env["other_headers"],
        files={"file": ("song.mp3", repl_bytes, "audio/mpeg")},
    )
    assert forbidden.status_code == 403

    # Invalid audio rejected
    bad_audio = client.post(
        f"/api/tracks/{tid}/replace",
        headers=replace_env["owner_headers"],
        files={"file": ("not_audio.mp3", b"<html>not an mp3</html>", "audio/mpeg")},
    )
    assert bad_audio.status_code == 400
    assert bad_audio.json()["detail"]["code"] == "invalid_audio"

    # Empty source rejected
    missing_source = client.post(
        f"/api/tracks/{tid}/replace",
        headers=replace_env["owner_headers"],
        json={},
    )
    assert missing_source.status_code == 400

    # Admin allowed (and cross-format MP3 -> FLAC upgrades file_path & format)
    flac_bytes = replace_env["samples"]["repl_flac"].read_bytes()
    admin_ok = client.post(
        f"/api/tracks/{tid}/replace",
        headers=replace_env["admin_headers"],
        files={"file": ("upgrade.flac", flac_bytes, "audio/flac")},
    )
    assert admin_ok.status_code == 200, admin_ok.text
    updated = admin_ok.json()["track"]
    assert updated["format"] == "flac"
    assert updated["file_path"] == "Artists/TestArtist/original.flac"
    assert updated["title"] == "Original Title"
    assert not replace_env["orig_abs"].exists()
    assert (replace_env["music_dir"] / "Artists/TestArtist/original.flac").is_file()


@pytest.mark.parametrize("status_code", [200, 400, 403, 500])
def test_replace_track_closes_all_multipart_files(monkeypatch, status_code):
    from fastapi import FastAPI, HTTPException
    from auth import get_current_user
    from routers.tracks import router

    temporary_files = []

    def create_temporary_file(*args, **kwargs):
        temporary_file = tempfile.SpooledTemporaryFile(*args, **kwargs)
        temporary_files.append(temporary_file)
        return temporary_file

    async def replace_audio(track_id, current_user, base_url, **kwargs):
        upload = kwargs["upload_file"]
        assert not upload.file.closed
        assert await upload.read() == b"selected"
        if status_code != 200:
            raise HTTPException(status_code=status_code, detail="Replacement failed")
        return {"id": track_id}

    monkeypatch.setattr("starlette.formparsers.SpooledTemporaryFile", create_temporary_file)
    monkeypatch.setattr("services.track_replacement_service.replace_track_audio", replace_audio)
    test_app = FastAPI()
    test_app.include_router(router)
    test_app.dependency_overrides[get_current_user] = lambda: {"id": 1}

    try:
        with TestClient(test_app) as client:
            response = client.post(
                "/api/tracks/test-track/replace",
                files=[
                    ("file", ("first.mp3", b"first", "audio/mpeg")),
                    ("extra", ("extra.mp3", b"extra", "audio/mpeg")),
                    ("file", ("selected.mp3", b"selected", "audio/mpeg")),
                ],
            )
        assert response.status_code == status_code, response.text
        assert len(temporary_files) == 3
        assert all(temporary_file.closed for temporary_file in temporary_files)
    finally:
        for temporary_file in temporary_files:
            temporary_file.close()


def _replace_sample(env, audio, suffix="mp3", mode="from_audio"):
    response = env["client"].post(
        f"/api/tracks/{env['track_id']}/replace",
        headers=env["owner_headers"],
        files={"file": (f"upload.{suffix}", audio, f"audio/{suffix}")},
        data={"metadata_mode": mode},
    )
    assert response.status_code == 200, response.text
    return response.json()["track"]


def test_untagged_replacement_uses_the_logical_name_across_scans_and_edits(replace_env):
    from services.media_locations import ingest_music_file

    env = replace_env
    tid = env["track_id"]
    track = _replace_sample(env, env["samples"]["repl_mp3"].read_bytes())
    path = env["music_dir"] / track["file_path"]
    assert path.name.startswith("original.puuk-")
    assert track["title"] == "original"
    assert db.get_track(tid)["title"] == "original"
    with delivery.transaction() as conn:
        # Simulate a catalog that was already scanned by the old implementation.
        conn.execute("UPDATE tracks SET title=? WHERE id=?", (path.stem, tid))
    assert ingest_music_file(str(path), source="import")["title"] == "original"
    url = f"/api/tracks/{tid}"
    resync = env["client"].post(url + "/resync", headers=env["owner_headers"])
    assert resync.status_code == 200 and db.get_track(tid)["title"] == "original"
    edit = env["client"].patch(url, json={"year": "2022"}, headers=env["owner_headers"])
    assert edit.status_code == 200 and db.get_track(tid)["title"] == "original"

    # Real tags, including an exact match for the physical stem, take precedence.
    _tag_mp3(path, title=path.stem, artist="Artist", album="Album")
    assert env["client"].get(url, headers=env["owner_headers"]).json()["title"] == path.stem
    assert ingest_music_file(str(path), source="import")["title"] == path.stem
    cleared = env["client"].patch(url, json={"title": None}, headers=env["owner_headers"])
    assert cleared.status_code == 200 and cleared.json()["track"]["title"] == "original"


def test_a_user_filename_with_a_similar_suffix_is_not_shortened(replace_env):
    from services.media_locations import ingest_music_file

    env = replace_env
    name = "Song.puuk-abcdef123456"
    original = env["orig_abs"]
    path = original.rename(original.with_name(name + ".mp3"))
    rel = str(path.relative_to(env["music_dir"]))
    with delivery.transaction() as conn:
        conn.execute("UPDATE tracks SET file_path=? WHERE id=?", (rel, env["track_id"]))
        conn.execute("UPDATE track_path_claims SET rel_path=? WHERE track_id=?", (rel, env["track_id"]))
    for sample in ("repl_mp3", "orig_mp3"):
        track = _replace_sample(env, env["samples"][sample].read_bytes())
        assert track["title"] == name
        assert Path(track["file_path"]).name.startswith(name + ".")
        result = ingest_music_file(track["file_path"], source="import")
        assert result["title"] == name


def test_wav_without_tag_keeps_catalog_title_after_scans(replace_env):
    import wave
    from services.media_locations import ingest_music_file

    audio = io.BytesIO()
    with wave.open(audio, "wb") as out:
        out.setparams((1, 2, 8000, 0, "NONE", "not compressed"))
        out.writeframes(b"\x01\x02" * 8000)
    for _ in range(2):
        track = _replace_sample(replace_env, audio.getvalue(), suffix="wav", mode="keep")
        assert track["title"] == "Original Title"
        assert ingest_music_file(track["file_path"], source="import")["title"] == "Original Title"


@pytest.mark.parametrize("timing", ["before_cleanup", "during_rename", "swapped_inode", "after_rename", "unchanged"])
def test_resumed_cleanup_checks_the_actual_file_after_rename(replace_env, timing):
    from services import track_replacement_service as replacement

    env, path = replace_env, replace_env["orig_abs"]
    new = env["samples"]["repl_flac"].read_bytes()
    st = path.stat()
    other = b"x" * st.st_size
    with mock.patch.object(replacement, "_cleanup_replacements"):
        track = _replace_sample(env, new, suffix="flac")
    with delivery.transaction() as conn:
        row = conn.execute("SELECT fingerprint FROM track_replacement_cleanup WHERE track_id=?",
                           (env["track_id"],)).fetchone()
    detached = path.with_name(".puuk-retired-" + json.loads(row[0])["token"])

    def rewrite(p):
        p.write_bytes(other)
        os.utime(p, ns=(st.st_atime_ns, st.st_mtime_ns))
        assert delivery.fingerprint(p.stat())[:4] == delivery.fingerprint(st)[:4]

    original_rename = os.rename

    def race(source, target):
        assert Path(source) == path
        if timing == "during_rename":
            rewrite(path)
        elif timing == "swapped_inode":
            sibling = path.with_suffix(".other")
            sibling.write_bytes(other)
            os.replace(sibling, path)
        original_rename(source, target)

    if timing == "before_cleanup":
        rewrite(path)
    elif timing in ("after_rename", "unchanged"):
        original_rename(path, detached)
        if timing == "after_rename":
            rewrite(detached)
    with mock.patch("os.rename", side_effect=race):
        replacement.reconcile_replacements()
    replacement.reconcile_replacements()
    assert (env["music_dir"] / track["file_path"]).read_bytes() == new
    assert not detached.exists()
    with delivery.transaction() as conn:
        remaining = conn.execute("SELECT count(*) FROM track_replacement_cleanup").fetchone()[0]
    if timing == "unchanged":
        assert not path.exists() and remaining == 0
    else:
        assert path.read_bytes() == other and remaining == 1


def test_interrupted_staging_accepts_the_link_ctime_change_but_not_new_bytes(replace_env):
    from services import track_replacement_service as replacement

    env = replace_env
    staged = env["samples"]["repl_mp3"]
    checksum = hashlib.sha256(staged.read_bytes()).hexdigest()
    for name in ("aborted.mp3", "changed.mp3"):
        replacement._install_replacement(staged, str(env["music_dir"]), env["track_id"], name, checksum)
    changed = env["music_dir"] / "changed.mp3"
    st = changed.stat()
    other = b"z" * st.st_size
    changed.write_bytes(other)
    os.utime(changed, ns=(st.st_atime_ns, st.st_mtime_ns))
    replacement.reconcile_replacements()
    replacement.reconcile_replacements()
    assert not (env["music_dir"] / "aborted.mp3").exists()
    assert changed.read_bytes() == other
    with delivery.transaction() as conn:
        assert [row[0] for row in conn.execute("SELECT rel_path FROM track_replacement_cleanup")] == ["changed.mp3"]
