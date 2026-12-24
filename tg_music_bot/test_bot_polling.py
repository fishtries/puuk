import asyncio
import sys
from contextlib import closing
from pathlib import Path
from unittest.mock import AsyncMock, patch

import pytest
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.exceptions import TelegramNetworkError, TelegramRetryAfter
from aiogram.methods import GetUpdates, SendMessage

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "brain"))
import test_db_path  # noqa: F401

import bot
from bot import PollingAiohttpSession, ResilientAiohttpSession
from download_queue import DownloadQueue


@pytest.fixture
def queue_path(tmp_path, monkeypatch):
    path = tmp_path / "queue.sqlite"
    monkeypatch.setenv("PUUK_DOWNLOAD_QUEUE_PATH", str(path))
    monkeypatch.setattr(bot, "dp", bot.Dispatcher())
    monkeypatch.setattr(bot, "IMPORTS_ENABLED", False)
    monkeypatch.setattr(bot, "BOT_TOKEN", "test")
    monkeypatch.setattr(bot, "download_jobs", None)
    monkeypatch.setattr(bot.bot, "set_my_commands", AsyncMock())
    monkeypatch.setattr(bot.bot.session, "close", AsyncMock())
    return path


def test_queue_start_failure_closes_bot_session(queue_path):
    with closing(DownloadQueue(queue_path)) as owner:
        owner.start_worker()
        with pytest.raises(RuntimeError, match="другим процессом"):
            asyncio.run(bot.main())
        bot.bot.set_my_commands.assert_awaited_once()
        bot.bot.session.close.assert_awaited_once()
        assert owner.claim() is None


@pytest.mark.parametrize("when", ["polling", "shutdown"])
def test_worker_failure_stops_polling_and_releases_queue_lock(queue_path, monkeypatch, when):
    started = asyncio.Event()

    async def worker():
        await started.wait()
        if when == "polling":
            raise RuntimeError("worker failed")
        try:
            await asyncio.Future()
        except asyncio.CancelledError:
            raise RuntimeError("worker failed") from None

    async def poll(**kwargs):
        started.set()
        if when == "polling":
            await asyncio.Future()

    # Keep the dispatcher and its stop signal real. Replace only Telegram I/O.
    monkeypatch.setattr(bot.dp, "_polling", poll)
    monkeypatch.setattr(bot, "run_download_queue", worker)

    async def run():
        async with asyncio.timeout(2):
            with pytest.RaisesGroup(pytest.RaisesExc(RuntimeError, match="worker failed")):
                await bot.main()
        bot.bot.session.close.assert_awaited_once()
        assert asyncio.all_tasks() == {asyncio.current_task()}

    asyncio.run(run())
    with closing(DownloadQueue(queue_path)) as replacement:
        replacement.start_worker()


@pytest.mark.parametrize("use_imports", [False, True])
def test_cancel_bot_drains_tasks_and_releases_queue(queue_path, monkeypatch, use_imports):
    import telegram_imports

    monkeypatch.setattr(bot, "IMPORTS_ENABLED", use_imports)
    monkeypatch.setattr(bot, "imports", None)
    monkeypatch.setattr(telegram_imports.recording_reviews, "recover", lambda: None)
    monkeypatch.setattr(telegram_imports.recording_reviews, "claim", lambda: None)
    monkeypatch.setattr(telegram_imports, "publish_import_analysis", lambda directory: None)
    started = asyncio.Event()

    async def poll(**kwargs):
        started.set()
        await asyncio.Future()

    monkeypatch.setattr(bot.dp, "_polling", poll)

    async def run():
        async with asyncio.timeout(3):
            task = asyncio.create_task(bot.main())
            await started.wait()
            with closing(DownloadQueue(queue_path)) as other:
                with pytest.raises(RuntimeError, match="другим процессом"):
                    other.start_worker()
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
                other.start_worker()
        assert asyncio.all_tasks() == {asyncio.current_task()}
        bot.bot.session.close.assert_awaited_once()

    asyncio.run(run())


def test_polling_waits_for_each_retry_after_and_preserves_offset():
    session = PollingAiohttpSession()
    request = GetUpdates(timeout=20, offset=42)
    waits = []

    async def sleep(delay):
        waits.append(delay)

    async def make_request(bot, method, timeout):
        assert method is request
        assert method.offset == 42
        assert timeout == 30
        if len(waits) < 2:
            raise TelegramRetryAfter(method, "Too Many Requests", [5, 9][len(waits)])
        return []

    with patch.object(AiohttpSession, "make_request", side_effect=make_request), patch(
        "bot.asyncio.sleep", side_effect=sleep
    ):
        assert asyncio.run(session.make_request(None, request, timeout=80)) == []

    assert waits == [5, 9]


def test_polling_leaves_network_failures_to_dispatcher():
    session = ResilientAiohttpSession()
    request = GetUpdates(timeout=20)
    error = TelegramNetworkError(request, "ClientConnectorError")

    with patch.object(AiohttpSession, "make_request", new=AsyncMock(side_effect=error)) as request_mock:
        with pytest.raises(TelegramNetworkError):
            asyncio.run(session.make_request(None, request))
        request_mock.assert_awaited_once_with(None, request, 30)


def test_outgoing_message_keeps_its_timeout_and_rate_limit_error():
    session = PollingAiohttpSession()
    request = SendMessage(chat_id=42, text="status")
    error = TelegramRetryAfter(request, "Too Many Requests", 5)

    with patch.object(AiohttpSession, "make_request", new=AsyncMock(side_effect=error)) as request_mock:
        with pytest.raises(TelegramRetryAfter):
            asyncio.run(session.make_request(None, request, timeout=45))
        request_mock.assert_awaited_once_with(None, request, 45)
