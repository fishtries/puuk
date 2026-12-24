# Brain (Backend) — Agent Instructions

FastAPI backend на Python. Работает как системная служба `puuk-brain` на **192.168.1.117:59348**. Локально нет музыкальной библиотеки и рабочей БД, но весь тестовый набор запускается изолированно.

## Проверки перед деплоем

Локально (без сервера):

```bash
cd brain/
source ../venv/bin/activate  # или локальное окружение
python -m pip install -r requirements-test.txt
pytest -xvs                  # все тесты используют изолированную БД
```

**Все тесты безопасны:** импортируют `test_db_path.py`, который перенаправляет `PUUK_DB_PATH` во временный файл. Рабочая `puuk.db` не затрагивается.

## Деплой и проверки на сервере

Из корня проекта:

```bash
./deploy.sh           # синхронизация brain + tg_music_bot и перезапуск служб
```

Read-only проверки на сервере (можно выполнять без подтверждения):

```bash
# Тесты на сервере (изолированная БД)
ssh -p 59348 fish@192.168.1.117 'cd /home/fish/apps/puuk/puuk/brain && source venv/bin/activate && pytest -xvs'

# Статус служб и время запуска
ssh -p 59348 fish@192.168.1.117 'systemctl show puuk-brain puuk-telegram-bot -p MainPID -p ActiveState -p ExecMainStartTimestamp'

# Проверка API (ожидается 401 без авторизации)
curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' https://web.puuk.fun/api/auth/me
ssh -p 59348 fish@192.168.1.117 'curl -sS --max-time 10 -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8000/api/auth/me'

# Логи backend
ssh -p 59348 fish@192.168.1.117 'journalctl -u puuk-brain -n 50 --no-pager'

# Количество треков в базе
ssh -p 59348 fish@192.168.1.117 'sqlite3 /home/fish/apps/puuk/puuk/brain/puuk.db "SELECT COUNT(*) FROM tracks;"'
```

Подробности по инфраструктуре, внешнему nginx и туннелю: [docs/DEPLOYMENT.md](../docs/DEPLOYMENT.md).

## Структура слоёв

- **`api.py`** — FastAPI entrypoint, composition root, фоновые задачи.
- **`config.py`** — централизованная конфигурация (`env → константы`).
- **`db.py`** — фасад над репозиториями и точками входа БД.
- **`repositories/`** — работа с SQLite по доменам (`tracks`, `albums`, `artists`, `artist_credits`, `playlists`, `wave`, `delivery`, `users` и др.) и миграции схемы (`repositories/schema.py`).
- **`routers/`** — тонкий HTTP-слой FastAPI (каталог, поиск, стриминг, авторизация, рекомендации/Волна, share, ETag/revalidation в `collection_response.py`).
- **`services/`** — бизнес-логика (метаданные, обложки и `cover_colors`, стриминг/CDN/delivery, `loudness_sync_service`, `genre_mixes`, `genre_sync_service`, `embedding_queue_service`, `wave_mix`, `wave_starts`, `word_lyrics_validator`, `telegram_import_service` и др.).
- **`scan.py`** — CLI-сканер музыкальной библиотеки (ID3, LRC, обложки, `--resync-loudness`).
- **`heavy_worker.py`** — векторизация / жанры / LUFS. **Запускается локально через SFTP**, не на сервере.

## Heavy Worker (локально)

Работает на машине разработки, обращается к серверу по SFTP (порт 59348):

```bash
cd brain/
source ../venv/bin/activate
python heavy_worker.py --mode essentia  # векторизация pending треков → Qdrant
python heavy_worker.py --mode loudness  # LUFS нормализация
python heavy_worker.py --mode genre     # автоматическая классификация жанров
```

Worker скачивает аудио в `./temp_audio/`, обрабатывает локально и пишет результаты в удалённую SQLite и Qdrant. Готовые loudness-метрики синхронизируются в серверную SQLite автоматически (`LOUDNESS_SYNC_ENABLED`, `LOUDNESS_SYNC_INTERVAL_SEC`, `services/loudness_sync_service.py`) или вручную через `python scan.py --resync-loudness`.

## Ключевые правила

- **Изоляция тестов:** каждый `test_*.py` импортирует `test_db_path` первой строкой.
- **Изменения схемы:** добавлять миграцию в `repositories/schema.py` (`apply_migrations`), проверять идемпотентность через `PRAGMA table_info`.
- **Qdrant:** коллекция `tracks`, размер вектора 400. Не ломать обратную совместимость структуры.
- **Конфигурация:** все env-переменные объявлять в `config.py` и читать оттуда, не вызывать `os.getenv` в глубине модулей.
- **Потоковое аудио:** `/api/stream/{id}` — SQLite-first, поддерживает HTTP Range и отдаёт поток напрямую; для авторизации без JWT в URL используются media-tickets.
