# Telegram Bot — Agent Instructions

aiogram-бот для загрузки треков, импорта плейлистов/альбомов, повторной проверки версий и генерации кодов авторизации. Работает как системная служба `puuk-telegram-bot` на **192.168.1.117:59348**.

## Деплой и проверки

Из корня проекта:

```bash
./deploy.sh  # синхронизация brain + tg_music_bot и перезапуск обеих служб
```

Локальные тесты и read-only проверки на сервере:

```bash
# Тесты локально
cd tg_music_bot/
pytest -xvs

# Статус службы и логи на сервере
ssh -p 59348 fish@192.168.1.117 'systemctl show puuk-telegram-bot -p MainPID -p ActiveState -p ExecMainStartTimestamp'
ssh -p 59348 fish@192.168.1.117 'journalctl -u puuk-telegram-bot -n 50 --no-pager'
```

Настройка Яндекс Музыки (yt-dlp плагин) — [docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md). Продуктовые сценарии импорта и повторной проверки — [docs/plans/telegram-bot.md](../docs/plans/telegram-bot.md).

## Структура

- **`bot.py`** — entrypoint, aiogram dispatcher и handlers.
- **`downloader.py`**, **`download_queue.py`**, **`import_jobs.py`**, **`import_progress.py`**, **`import_sources.py`** — очередь загрузок, импорты и прогресс.
- **Источники и метаданные:** `spotify_metadata.py`, `spotify_playlist.py`, `yandex_music.py`, `vk_music.py`, `soundcloud_source.py`, `release_metadata.py`.
- **Сопоставление и восстановление:** `audio_match.py`, `audio_tags.py`, `source_selection.py`, `recovery_review.py`, `recovery_candidates.py`.
- **`test_*.py`** — изолированные pytest-тесты.

## Ключевые правила

- **Не запускать второй экземпляр `bot.py` вручную** на сервере — он будет конкурировать за блокировку очереди.
- **Специфика aiogram** (filters, handlers, FSM) важнее абстрактных паттернов — сверяться с официальной документацией aiogram.
- Загруженные треки сохраняются в `/mnt/data/projects/puuk/music/` на сервере; коды авторизации генерируются для iOS и web клиентов.
