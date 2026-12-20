"""Feedback is durable before the optional background taste-vector refresh."""
import test_db_path  # noqa: F401
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timezone, timedelta
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

import anyio
import numpy as np
import pytest
from fastapi import BackgroundTasks

import db
from repositories.wave import get_taste_revision, taste_snapshot
from routers import wave
from user_profile import embedding_needs_refresh


@pytest.fixture
def feedback(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "profile.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    monkeypatch.setattr(wave, "feedback_rate_limiter", wave.InMemoryRateLimiter())
    db.init_db()
    user = db.create_user("feedback")
    for key in ("first", "second"):
        db.add_or_update_track(key, key + ".mp3", key, None, "Artist")
    return user


def prepare(user, key="first", event="finish"):
    body = wave.WaveFeedbackRequest(track_id=key, event_type=event, event_id=key,
                                    listen_duration_ms=40000, track_duration_ms=40000)
    tasks = BackgroundTasks()
    request = SimpleNamespace(method="POST", client=None)
    assert wave.record_wave_feedback(request, body, tasks, {"id": user}) == {"status": "ok"}
    assert len(tasks.tasks) == 1
    return tasks


def schedule(user, key="first"):
    tasks = prepare(user, key)
    return lambda: asyncio.run(tasks())


def vector(key):
    values = np.zeros(400, dtype=np.float32)
    values[int(key == "second")] = 1.0
    return values


def records(**params):
    return [SimpleNamespace(id=key, vector=vector(key)) for key in params["ids"]]


@pytest.mark.parametrize("fail_first", [False, True])
def test_simultaneous_retries_share_one_success_or_retry_one_failure(feedback, monkeypatch, fail_first):
    entered, release = Event(), Event()

    def wait_for_duplicates(**params):
        if not entered.is_set():
            entered.set()
            assert release.wait(timeout=5)
            if fail_first:
                raise OSError("temporary Qdrant failure")
        return records(**params)

    client = Mock()
    client.retrieve.side_effect = wait_for_duplicates
    factory = Mock(return_value=client)
    monkeypatch.setattr(wave, "get_qdrant_client", factory)
    worker = schedule(feedback)
    assert len(taste_snapshot(feedback)["events"]) == 1
    factory.assert_not_called()
    with ThreadPoolExecutor(max_workers=5) as pool:
        first = pool.submit(worker)
        assert entered.wait(timeout=5)
        try:
            # Even identical redeliveries must be accepted while Qdrant is busy.
            duplicates = [pool.submit(schedule(feedback)) for _ in range(6)]
            for request in duplicates:
                request.result(timeout=3)
            assert client.retrieve.call_count == 1
            client.close.assert_not_called()
        finally:
            release.set()
        first.result(timeout=5)
    assert len(taste_snapshot(feedback)["events"]) == 1
    assert client.retrieve.call_count == client.close.call_count == factory.call_count == 1 + fail_first
    np.testing.assert_array_equal(db.get_user_embedding(feedback), vector("first"))
    assert db.get_user_embedding_metadata(feedback)["source_revision"] == get_taste_revision(feedback)


def test_new_revision_and_other_listener_do_not_wait_for_an_older_vector(feedback, monkeypatch):
    other = db.create_user("different")
    entered, release = Event(), Event()

    def wait_for_newer(**params):
        entered.set()
        assert release.wait(timeout=5)
        return records(**params)

    stale, fresh, unrelated = Mock(), Mock(), Mock()
    stale.retrieve.side_effect = wait_for_newer
    fresh.retrieve.side_effect = unrelated.retrieve.side_effect = records
    factory = Mock(side_effect=[stale, fresh, unrelated])
    monkeypatch.setattr(wave, "get_qdrant_client", factory)
    first = schedule(feedback)
    with ThreadPoolExecutor(max_workers=3) as pool:
        old = pool.submit(first)
        assert entered.wait(timeout=5)
        try:
            pool.submit(schedule(feedback, "second")).result(timeout=3)
            pool.submit(schedule(other, "second")).result(timeout=3)
            assert len(taste_snapshot(feedback)["events"]) == 2
            expected = db.get_user_embedding(feedback)
            assert expected[0] > 0 and expected[1] > 0
            np.testing.assert_array_equal(db.get_user_embedding(other), vector("second"))
        finally:
            release.set()
        old.result(timeout=5)
    for client in (stale, fresh, unrelated):
        client.close.assert_called_once()
    np.testing.assert_array_equal(db.get_user_embedding(feedback), expected)
    assert db.get_user_embedding_metadata(feedback)["source_revision"] == get_taste_revision(feedback)


def test_missing_result_is_not_cached_and_client_is_released_after_failure(feedback, monkeypatch):
    empty, working = Mock(), Mock()
    empty.retrieve.return_value = []
    empty.close.side_effect = RuntimeError("close failed")
    working.retrieve.side_effect = records
    factory = Mock(side_effect=[empty, working])
    monkeypatch.setattr(wave, "get_qdrant_client", factory)
    schedule(feedback)()
    empty.close.assert_called_once()
    assert db.get_user_embedding(feedback) is None
    schedule(feedback)()
    working.close.assert_called_once()
    np.testing.assert_array_equal(db.get_user_embedding(feedback), vector("first"))


def test_delayed_task_does_not_overwrite_ready_revision_with_partial_result(feedback, monkeypatch):
    old, new = schedule(feedback), schedule(feedback, "second")
    ready, partial = Mock(), Mock()
    ready.retrieve.side_effect = records
    partial.retrieve.return_value = records(ids=["first"])
    factory = Mock(side_effect=[ready, partial])
    monkeypatch.setattr(wave, "get_qdrant_client", factory)
    new()
    expected = db.get_user_embedding(feedback)
    assert expected[0] > 0 and expected[1] > 0
    old()
    factory.assert_called_once()
    np.testing.assert_array_equal(db.get_user_embedding(feedback), expected)


@pytest.mark.parametrize("retry_succeeds", [False, True])
def test_concurrent_duplicate_retries_failed_factory_once(feedback, monkeypatch, retry_succeeds):
    client = Mock()
    calls = []

    def factory():
        calls.append("create")
        # A redelivery arrives during each attempt, even the retry.
        if len(calls) <= 2:
            schedule(feedback)()
        if len(calls) == 1:
            raise RuntimeError("temporary failure")
        return client

    if retry_succeeds:
        client.retrieve.side_effect = records
    else:
        client.retrieve.return_value = []
    monkeypatch.setattr(wave, "get_qdrant_client", factory)
    schedule(feedback)()
    assert len(calls) == 2
    client.close.assert_called_once()
    if not retry_succeeds:
        assert db.get_user_embedding(feedback) is None
        client.retrieve.side_effect = records
        schedule(feedback)()
        assert len(calls) == 3
    np.testing.assert_array_equal(db.get_user_embedding(feedback), vector("first"))
    assert len(taste_snapshot(feedback)["events"]) == 1


def test_stale_or_incomplete_saved_revision_and_new_like_still_refresh(feedback, monkeypatch):
    client = Mock()
    client.retrieve.side_effect = records
    monkeypatch.setattr(wave, "get_qdrant_client", lambda: client)
    initial = schedule(feedback)
    delayed = schedule(feedback)
    initial()
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE user_embeddings SET embedding_vector=x'' WHERE user_id=?", (feedback,))
    delayed()
    np.testing.assert_array_equal(db.get_user_embedding(feedback), vector("first"))
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE user_embeddings SET updated_at=datetime('now', '-25 hours') WHERE user_id=?",
                     (feedback,))
    schedule(feedback)()
    asyncio.run(prepare(feedback, "second", "like")())
    assert client.retrieve.call_count == 4
    assert db.get_user_embedding_metadata(feedback)["source_revision"] == get_taste_revision(feedback)


def test_slow_background_client_keeps_sync_request_pool_available(feedback, monkeypatch):
    other = db.create_user("other")
    release = Event()

    async def run():
        loop = asyncio.get_running_loop()
        entered = asyncio.Event()

        def factory():
            loop.call_soon_threadsafe(entered.set)
            assert release.wait(timeout=5)
            client = Mock()
            client.retrieve.side_effect = records
            return client

        monkeypatch.setattr(wave, "get_qdrant_client", factory)
        # Model a saturated server with one remaining synchronous route slot.
        limiter = anyio.to_thread.current_default_thread_limiter()
        limiter.total_tokens = 1
        tasks = await anyio.to_thread.run_sync(prepare, feedback)
        refresh = asyncio.create_task(tasks())
        try:
            await asyncio.wait_for(entered.wait(), timeout=3)
            await asyncio.wait_for(anyio.to_thread.run_sync(prepare, other), timeout=3)
            assert len(taste_snapshot(other)["events"]) == 1
        finally:
            release.set()
            await refresh

    asyncio.run(run())


def test_written_vector_must_still_belong_to_the_requested_revision(feedback, monkeypatch):
    client = Mock()
    client.retrieve.side_effect = records
    monkeypatch.setattr(wave, "get_qdrant_client", lambda: client)
    save = db.set_user_embedding

    def replace_after_save(user_id, *args, **kwargs):
        save(user_id, *args, **kwargs)
        db.add_dislike(user_id, "first")

    monkeypatch.setattr(db, "set_user_embedding", replace_after_save)
    task = schedule(feedback)
    rev = get_taste_revision(feedback)
    refresh = Mock(wraps=wave.update_user_embedding_async)
    results = []

    def observe(*args, **kwargs):
        results.append(refresh(*args, **kwargs))
        return results[-1]

    monkeypatch.setattr(wave, "update_user_embedding_async", observe)
    task()
    assert results == [False]
    assert get_taste_revision(feedback) > rev
    assert db.get_user_embedding_metadata(feedback)["source_revision"] is None
    assert len(taste_snapshot(feedback)["events"]) == 1


def test_preloaded_freshness_preserves_revision_and_time_boundaries():
    metadata = dict(source_revision=1, updated_at=datetime.now(timezone.utc).isoformat())
    assert not embedding_needs_refresh(metadata, 10)
    assert embedding_needs_refresh(metadata, 11)
    assert embedding_needs_refresh(dict(metadata, source_revision=None), 1)
    assert embedding_needs_refresh(metadata, None)
    assert embedding_needs_refresh(None, 1)
    assert embedding_needs_refresh(dict(metadata, updated_at="invalid"), 1)
    old = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
    assert embedding_needs_refresh(dict(metadata, updated_at=old), 1)
