import test_db_path  # noqa: F401 — isolate SQLite before importing db

import hashlib
import json
import os
import sys
import threading
import time
from concurrent.futures import CancelledError, Future, ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import requests

import db
from repositories import base, delivery
from repositories.base import deadline_context
from services import lyrics_service as service
from services.word_lyrics_validator import compute_canonical_revision


TRACK = "lyrics-concurrency"
LRC = "[00:01.00]Line one\n[00:04.00]Line two"


def response(*rows):
    return SimpleNamespace(status_code=200, json=lambda: list(rows))


@pytest.fixture
def providers(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "lyrics.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    db.add_or_update_track(TRACK, "song.mp3", "Song", None, "Artist", file_size=123, file_mtime_ns=456)
    primary = Mock(return_value=response({"syncedLyrics": LRC}))
    fallback = Mock(return_value=None)
    monkeypatch.setattr(service.requests, "get", primary)
    monkeypatch.setitem(sys.modules, "syncedlyrics", SimpleNamespace(search=fallback))

    # Signal the actual join, without relying on scheduler timing or sleeps.
    joined = threading.Event()

    class ObservedFuture(Future):
        def exception(self, timeout=None):
            joined.set()
            return super().exception(timeout)

    monkeypatch.setattr(service, "Future", ObservedFuture)
    yield primary, fallback, joined
    assert not service._lookups


def wait_for(event):
    if not event.wait(5):
        pytest.fail("Timed out waiting for a concurrent lyrics request")


@pytest.mark.parametrize("force", [False, True])
def test_overlapping_searches_share_providers_but_keep_separate_responses(providers, force):
    primary, fallback, joined = providers

    def search(*args, **kwargs):
        wait_for(joined)
        return response({"plainLyrics": "plain"}) if force else response()

    primary.side_effect = search
    fallback.return_value = LRC
    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = pool.map(lambda _: service.get_track_lyrics_payload(TRACK, force), range(2))

    assert a == b and a is not b
    assert a["syncedLyrics"] == LRC
    primary.assert_called_once_with(
        "https://lrclib.net/api/search", params={"track_name": "Song", "artist_name": "Artist"}, timeout=5,
    )
    fallback.assert_called_once_with("Song Artist", synced_only=False)
    assert db.get_track(TRACK)["reference_search_status"] == "found"

    # A subsequent forced request must reach the provider even with unchanged input.
    primary.side_effect = None
    service.get_track_lyrics_payload(TRACK, force=True)
    assert primary.call_count == 2


def test_forced_and_ordinary_searches_do_not_share_a_result(providers):
    primary, fallback, _ = providers
    db.update_track_lyrics_data(TRACK, lyrics_language="ru")
    started, release = threading.Event(), threading.Event()

    def search(*args, **kwargs):
        if not started.is_set():
            started.set()
            wait_for(release)
        return response({"plainLyrics": "plain"})

    primary.side_effect = search
    fallback.return_value = LRC
    with ThreadPoolExecutor(max_workers=2) as pool:
        forced = pool.submit(service.get_track_lyrics_payload, TRACK, True)
        wait_for(started)
        try:
            normal = pool.submit(service.get_track_lyrics_payload, TRACK).result(timeout=3)
        finally:
            release.set()
        refreshed = forced.result(timeout=3)

    assert normal["lyrics"] == "plain" and normal["lyricsLanguage"] == "ru"
    assert refreshed["lyrics"] == LRC and refreshed["lyricsLanguage"] is None
    assert primary.call_count == 2
    fallback.assert_called_once()


@pytest.mark.parametrize("edit", [
    "UPDATE tracks SET file_mtime_ns = 789 WHERE id = ?",
    "UPDATE tracks SET artist = 'Another' WHERE id = ?",
    "UPDATE tracks SET lyrics = 'Manual lyrics' WHERE id = ?",
    "UPDATE delivery_versions SET content_version = 'next' WHERE track_id = ?",
])
def test_new_revision_searches_independently_and_stale_result_cannot_overwrite(providers, edit):
    primary, _, _ = providers
    started, release = threading.Event(), threading.Event()

    def search(*args, **kwargs):
        if not started.is_set():
            started.set()
            wait_for(release)
            return response({"syncedLyrics": LRC.replace("one", "stale")})
        return response({"syncedLyrics": LRC})

    primary.side_effect = search
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(service.get_track_lyrics_payload, TRACK, True)
        wait_for(started)
        try:
            with closing(db.get_connection()) as conn, conn:
                assert conn.execute(edit, (TRACK,)).rowcount == 1
            second = pool.submit(service.get_track_lyrics_payload, TRACK, True).result(timeout=3)
        finally:
            release.set()
        assert first.result(timeout=3) == second
    assert primary.call_count == 2
    assert second["lyrics"] == db.get_track(TRACK)["lyrics"] == LRC


def test_fallback_respects_intervening_manual_edit(providers):
    primary, fallback, _ = providers
    primary.return_value = response()

    def edit(*args, **kwargs):
        db.update_track_lyrics(TRACK, "Edited manually", "embedded_plain", "plain")
        return LRC

    fallback.side_effect = edit
    result = service.get_track_lyrics_payload(TRACK)
    assert result["lyrics"] == db.get_track(TRACK)["lyrics"] == "Edited manually"


def test_reimport_restoring_word_timings_during_lookup(providers, tmp_path):
    primary, _, _ = providers
    audio = tmp_path / "song.mp3"
    audio.write_bytes(b"fixture")
    stat = audio.stat()
    db.add_or_update_track(
        TRACK, str(audio), "Song", None, "Artist", file_size=stat.st_size, file_mtime_ns=stat.st_mtime_ns,
    )
    payload = json.loads((Path(__file__).parent / "fixtures" / "word_lyrics_synthetic.json").read_text())
    payload.update(trackId=TRACK, audioSha256=hashlib.sha256(audio.read_bytes()).hexdigest())
    payload["revision"] = compute_canonical_revision(payload)

    def save(mtime):
        db.upsert_track_word_lyrics(
            TRACK, json.dumps(payload), payload["revision"], payload["audioSha256"], str(audio), stat.st_size, mtime,
        )

    def reimport(*args, **kwargs):
        save(stat.st_mtime_ns)
        return response({"syncedLyrics": LRC})

    save(stat.st_mtime_ns - 1)
    primary.side_effect = reimport
    result = service.get_track_lyrics_payload(TRACK)
    assert result["wordLyrics"] == payload
    assert db.get_track(TRACK)["lyrics"] is None


def test_provider_failures_remain_cached_until_forced(providers):
    primary, fallback, _ = providers
    primary.side_effect = requests.Timeout()
    fallback.side_effect = requests.ConnectionError()
    for _ in range(2):
        assert service.get_track_lyrics_payload(TRACK)["lyricsStatus"] == "failed"
    primary.assert_called_once()
    fallback.assert_called_once()
    primary.side_effect = None
    assert service.get_track_lyrics_payload(TRACK, force=True)["lyrics"] == LRC
    assert primary.call_count == 2


def test_wait_timeout_tracks_monotonic_budget_and_cancel(monkeypatch):
    now = 100.0
    monkeypatch.setattr(base, "time", SimpleNamespace(monotonic=lambda: now))
    assert base.deadline_wait_timeout() is None
    with deadline_context(deadline=101.0):
        assert base.deadline_wait_timeout() == 1.0
        now = 101.0
        with pytest.raises(TimeoutError, match="delivery_busy"):
            base.deadline_wait_timeout()
    cancel = threading.Event()
    with deadline_context(deadline=101.005, cancel=cancel):
        assert base.deadline_wait_timeout() == pytest.approx(0.005)
        cancel.set()
        with pytest.raises(TimeoutError, match="delivery_busy"):
            base.deadline_wait_timeout()


def test_owner_write_error_is_shared_and_does_not_leak_to_later_searches(providers, monkeypatch):
    primary, _, joined = providers

    def search(*args, **kwargs):
        wait_for(joined)
        return response()

    primary.side_effect = search
    write = Mock(side_effect=RuntimeError("storage failure"))
    with monkeypatch.context() as patch, ThreadPoolExecutor(max_workers=2) as pool:
        patch.setattr(db, "update_track_lyrics_data", write)
        requests = [pool.submit(service.get_track_lyrics_payload, TRACK) for _ in range(2)]
        for request in requests:
            with pytest.raises(RuntimeError, match="storage failure"):
                request.result(timeout=3)
    write.assert_called_once()
    primary.side_effect = None
    assert service.get_track_lyrics_payload(TRACK)["syncedLyrics"] == LRC


@pytest.mark.parametrize("use_deadline", [False, True])
def test_waiter_cancellation_or_timeout_leaves_the_owner_running(providers, use_deadline):
    primary, _, joined = providers
    started, release, cancel = threading.Event(), threading.Event(), threading.Event()

    def search(*args, **kwargs):
        started.set()
        wait_for(release)
        return response({"syncedLyrics": LRC})

    def waiter():
        deadline = time.monotonic() + 0.3 if use_deadline else None
        with deadline_context(deadline, cancel):
            return service.get_track_lyrics_payload(TRACK)

    primary.side_effect = search
    with ThreadPoolExecutor(max_workers=2) as pool:
        owner = pool.submit(service.get_track_lyrics_payload, TRACK)
        wait_for(started)
        try:
            waiting = pool.submit(waiter)
            wait_for(joined)
            if not use_deadline:
                cancel.set()
            with pytest.raises(TimeoutError, match="delivery_busy"):
                waiting.result(timeout=3)
            assert not owner.done()
        finally:
            release.set()
        assert owner.result(timeout=3)["lyrics"] == LRC
    primary.assert_called_once()


@pytest.mark.parametrize("during_fallback", [False, True])
def test_cancelled_owner_releases_waiters(providers, during_fallback):
    primary, fallback, joined = providers
    started = threading.Event()

    def search(*args, **kwargs):
        if not started.is_set():
            started.set()
            wait_for(joined)
            if during_fallback:
                return response()
            raise CancelledError()
        return response({"syncedLyrics": LRC})

    primary.side_effect = search
    fallback.side_effect = CancelledError()
    with ThreadPoolExecutor(max_workers=2) as pool:
        owner = pool.submit(service.get_track_lyrics_payload, TRACK)
        wait_for(started)
        waiting = pool.submit(service.get_track_lyrics_payload, TRACK)
        with pytest.raises(CancelledError):
            owner.result(timeout=3)
        assert waiting.result(timeout=3)["lyrics"] == LRC
    assert primary.call_count == 2
    assert fallback.call_count == int(during_fallback)
    assert db.get_track(TRACK)["reference_search_status"] == "found"


@pytest.mark.parametrize("other_rows", [[], [{"plainLyrics": "plain"}]])
@pytest.mark.parametrize("synced_last", [False, True])
def test_concurrent_refresh_keeps_synced_lyrics_in_both_completion_orders(providers, other_rows, synced_last):
    primary, _, _ = providers
    started, release = threading.Event(), threading.Event()

    def search(*args, **kwargs):
        first = not started.is_set()
        if first:
            started.set()
            wait_for(release)
        return response({"syncedLyrics": LRC}) if first == synced_last else response(*other_rows)

    primary.side_effect = search
    with ThreadPoolExecutor(max_workers=2) as pool:
        forced = pool.submit(service.get_track_lyrics_payload, TRACK, True)
        wait_for(started)
        try:
            pool.submit(service.get_track_lyrics_payload, TRACK).result(timeout=3)
        finally:
            release.set()
        assert forced.result(timeout=3)["syncedLyrics"] == LRC
    assert db.get_track(TRACK)["lyrics"] == LRC
    assert primary.call_count == 2


@pytest.mark.parametrize("intervening", ["hash", "hash_and_search", "edit_after_search", "replace", "delete"])
def test_track_and_file_changes_while_refreshing(providers, tmp_path, intervening):
    primary, _, _ = providers
    audio = tmp_path / "song.mp3"
    audio.write_bytes(b"fixture")
    stat = audio.stat()
    db.add_or_update_track(
        TRACK, audio.name, "Song", None, "Artist", file_size=stat.st_size, file_mtime_ns=stat.st_mtime_ns,
    )

    def refresh(*args, **kwargs):
        if intervening == "delete":
            db.delete_track(TRACK)
            return response({"syncedLyrics": LRC})
        if intervening == "replace":
            replacement = tmp_path / "replacement.mp3"
            replacement.write_bytes(b"changed")
            os.utime(replacement, ns=(stat.st_atime_ns, stat.st_mtime_ns))
            replacement.replace(audio)
            return response({"syncedLyrics": LRC})

        version = hashlib.sha256(audio.read_bytes()).hexdigest()
        fingerprint = json.dumps(delivery.fingerprint(stat), separators=(",", ":"))
        with closing(db.get_connection()) as conn, conn:
            conn.execute(
                """UPDATE delivery_versions SET state='ready', content_version=?, fingerprint=?,
                       content_length=? WHERE track_id=?""",
                (version, fingerprint, stat.st_size, TRACK),
            )
        if intervening in ("hash_and_search", "edit_after_search"):
            primary.side_effect = None
            primary.return_value = response({"plainLyrics": "plain"})
            assert service.get_track_lyrics_payload(TRACK)["lyrics"] == "plain"
            if intervening == "edit_after_search":
                # Preserve a manual edit even if the previous source/status survive.
                db.update_track_lyrics(TRACK, "User correction")
        return response({"syncedLyrics": LRC})

    primary.side_effect = refresh
    result = service.get_track_lyrics_payload(TRACK, force=True)
    saved = db.get_track(TRACK)
    if intervening == "delete":
        assert result is saved is None
    elif intervening == "replace":
        assert result["lyrics"] is saved["lyrics"] is None
    elif intervening == "edit_after_search":
        assert result["lyrics"] == saved["lyrics"] == "User correction"
    else:
        assert result["syncedLyrics"] == saved["lyrics"] == LRC
        assert saved["lyrics_status"] == "line_synced"
