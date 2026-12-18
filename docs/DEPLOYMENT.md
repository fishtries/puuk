# Deployment — Puuk

Все сервисы работают на **192.168.1.117:59348**, только `heavy_worker.py` (векторизация, жанры, LUFS) запускается локально на машине разработки.

## Архитектура

| Компонент | Расположение | Описание |
|---|---|---|
| **FastAPI backend** | 192.168.1.117 `/home/fish/apps/puuk/puuk/brain/` | API на `127.0.0.1:8000` |
| **Telegram bot** | 192.168.1.117 `/home/fish/apps/puuk/puuk/tg_music_bot/` | aiogram, загрузка треков |
| **Qdrant** | 192.168.1.117 | Векторная БД, HTTP на `127.0.0.1:6333`, с API-ключом |
| **SQLite** | 192.168.1.117 `/home/fish/apps/puuk/puuk/brain/puuk.db` | Метаданные (WAL mode) |
| **Музыкальная библиотека** | 192.168.1.117 `/mnt/data/projects/puuk/music/` | Плоская структура, ~3.5GB MP3 |
| **Heavy worker** | Локально (эта машина) | `brain/heavy_worker.py` через SFTP |

## Деплой изменений

Из корня проекта:

```bash
./deploy.sh                # синхронизация brain + tg_music_bot, перезапуск сервисов
./deploy.sh --install      # + обновление зависимостей на сервере
./deploy.sh --dry-run      # проверка без реальной передачи
```

Скрипт использует `rsync` через SSH (порт 59348), исключает `venv/`, `__pycache__/`, `*.db*`.

После деплоя автоматически перезапускаются:
- Backend: `systemctl restart puuk-brain` (fallback: `pkill -9 -f uvicorn`)
- Bot: `systemctl restart puuk-telegram-bot` (fallback: `pkill -9 -f bot.py`)

**Известная проблема:** systemd-юниты не созданы, перезапуск идёт через `pkill`. Требуется создать юниты и перейти на управление через systemd.

### Яндекс Музыка в Telegram

Оба режима обработчика принимают ссылки на трек, альбом, артиста, плейлист, «Мне нравится» и чарт на `music.yandex.ru`. Лимит одной подборки — 1000 треков. В режиме Puuk бот сохраняет проверенные файлы в `MUSIC_DIR`.

Установите системный пакет FFmpeg с командами `ffmpeg` и `ffprobe`. Из `tg_music_bot` установите зависимости в окружение бота, включая yt-dlp и [плагин Яндекс Музыки](https://github.com/fgsfds1/yt-dlp-yandex-music-plugin).

```bash
./venv/bin/python -m pip install -r requirements.txt
ffmpeg -version
ffprobe -version
```

Экспортируйте `.yandex.ru` с cookie `Session_id` в формате Netscape с разделителями табуляции. По умолчанию бот читает `~/.config/puuk/cookies.txt` от имени пользователя сервиса. Держите файл вне репозитория и каталога музыки, ограничьте доступ командой `chmod 600 ~/.config/puuk/cookies.txt`. Другой путь задаётся через `YANDEX_MUSIC_COOKIES=/путь/к/cookies.txt`. Для чтения из локального Chromium задайте `YANDEX_MUSIC_COOKIES_FROM_BROWSER=chromium`. Этот вариант имеет приоритет и требует доступа к профилю и связке ключей браузера. Переменные можно задать в окружении процесса или в `tg_music_bot/.env`. Запуск описан ниже.

Бот использует Python API yt-dlp с параметрами, эквивалентными `--extractor-args "yandexmusicv2:quality=lossless" --embed-metadata --embed-thumbnail` и `--cookies` либо `--cookies-from-browser`. Плагин сам переходит к nq (MP3) и обновляет ключ подписи. При повторяющемся 403 проверьте обновления плагина. Если бот обнаружил короткий фрагмент вместо полной записи, обновите сессию и повторите импорт.

### Приёмка нового бота

Для тестового запуска нужны отдельный токен бота и аккаунты Puuk с привязанными Telegram ID в тестовой базе. На хосте загрузчика нужны Chromium и соответствующий `chromedriver` для VK, FFmpeg для декодирования и Node.js для YouTube. Для вложений больше 20 МБ запустите Telegram Bot API в локальном режиме и задайте его адрес. Если Bot API работает в контейнере, файловые пути из `getFile` должны быть видны процессу бота по тем же абсолютным путям. [Локальный Telegram Bot API](https://core.telegram.org/bots/api#using-a-local-bot-api-server)

Задайте токен тестового бота в `BOT_TOKEN` через окружение процесса. Запустите команду из каталога `tg_music_bot`.

```bash
PUUK_TELEGRAM_IMPORTS=1 \
PUUK_DB_PATH=/путь/к/тестовой/puuk.db \
MUSIC_DIR=/путь/к/тестовой/music \
PUUK_DOWNLOAD_QUEUE_PATH=/путь/к/тестовой/downloads.sqlite3 \
PUUK_TELEGRAM_API_URL=http://127.0.0.1:8081 \
EMBEDDING_QUEUE_ENABLED=false \
./venv/bin/python bot.py
```

Для проверки приоритета одиночной загрузки задайте `PUUK_TELEGRAM_IMPORT_WORKERS=1`. В тесте анализа используйте отдельную коллекцию Qdrant или подставьте тестовый клиент. Для переключения рабочего бота дождитесь завершения старых активных заданий и пройдите контрольные импорты. Включение выполняется переменной `PUUK_TELEGRAM_IMPORTS=1`. Удаление переменной и перезапуск возвращают прежний обработчик. [Контрольные прогоны](plans/telegram-bot.md#порядок-реализации-и-приёмки)

## Запуск на сервере (если сервисы упали)

SSH-доступ:

```bash
ssh -p 59348 192.168.1.117
```

### Backend

```bash
cd /home/fish/apps/puuk/puuk/brain/
source venv/bin/activate
python api.py  # uvicorn на 127.0.0.1:8000
```

### Telegram bot

```bash
cd /home/fish/apps/puuk/puuk/tg_music_bot/
source venv/bin/activate
python bot.py
```

### Сканер музыки (однократно)

```bash
cd /home/fish/apps/puuk/puuk/brain/
source venv/bin/activate
python scan.py
```

### Heavy worker (локально)

```bash
cd /home/fish/projects/puuk/brain/
source venv/bin/activate
python heavy_worker.py  # постоянная обработка очереди
```

Heavy worker скачивает аудио через SFTP во временный каталог и пишет результаты в локальную SQLite воркера и общий Qdrant. У API своя SQLite на сервере.

Для разового прохода используйте `--once`. Для анализа ранее добавленных записей есть отдельные режимы `--genre-backfill` и `--loudness-backfill`. Команда `--resync-sqlite` обновляет базу на машине запуска.

### Синхронизация автоматических жанров

При запуске API и затем раз в пять минут один процесс запрашивает из Qdrant результаты для треков без `auto_genres`. Он сверяет путь, размер и время изменения с записью в каталоге и файлом на диске. Ручной музыкальный тег сохраняет приоритет. Значение `[]` означает, что анализ завершён без назначения жанра.

Для проверки без записи жанров запустите в каталоге `brain/` на сервере

```bash
venv/bin/python -c 'from services.genre_sync_service import run_genre_sync; print(run_genre_sync(dry_run=True))'
```

`would_sync` показывает число готовых результатов, `inferred` — сколько семейств удалось определить по вектору на сервере, `stale` — несовпадения версий, `unavailable` — отсутствие готового анализа, `invalid` — некорректные данные. Для изменённых файлов нужен анализ текущей версии. При недоступности Qdrant API повторит попытку в следующем цикле.

Для ранее обработанных записей с `auto_genres = []` есть отдельный проход `run_genre_sync(backfill=True, dry_run=True)`. После проверки счётчиков вызовите `run_genre_sync(backfill=True)` для записи. Он использует только векторы Discogs-400 для той же версии файла и времени анализа. Хранящиеся в Qdrant данные и исходные теги файлов не меняются.

Интервал задаёт `GENRE_SYNC_INTERVAL_SEC` (по умолчанию 300, минимум 10), путь блокировки — `GENRE_SYNC_LOCK`. Для отключения установите `GENRE_SYNC_ENABLED=false` и перезапустите API.

### Доступ к Qdrant

Backend и бот используют `http://127.0.0.1:6333` на сервере. Compose в
`~/apps/puuk/qdrant/` публикует HTTP только на loopback и передаёт Qdrant
`QDRANT__SERVICE__API_KEY` из закрытого файла `qdrant-auth.env`.
gRPC остаётся внутри Docker.

На машине worker тот же локальный адрес ведёт через SSH. Проверить туннель
можно через `systemctl --user status puuk-qdrant-tunnel`. Если нужен ручной запуск:

```bash
ssh -NT -o StrictHostKeyChecking=yes -o ExitOnForwardFailure=yes \
  -L 127.0.0.1:6333:127.0.0.1:6333 -p 59348 fish@192.168.1.117
```

Python-клиенты читают ключ из `~/.config/puuk/qdrant.key` с правами `0600`.
Для другого окружения можно задать `QDRANT_URL` и `QDRANT_API_KEY`. Ключ
передаётся по HTTPS или по HTTP только на локальный адрес из примера.

## Проверки на сервере

Агент может выполнять без подтверждения:

```bash
# Статус процессов
ssh -p 59348 192.168.1.117 'ps aux | grep -E "uvicorn|bot.py|qdrant" | grep -v grep'

# Тесты (изолированная БД через PUUK_DB_PATH)
ssh -p 59348 192.168.1.117 'cd /home/fish/apps/puuk/puuk/brain && source venv/bin/activate && pytest -xvs'

# Логи backend (если настроены systemd-юниты)
ssh -p 59348 192.168.1.117 'journalctl --user -u puuk-brain -n 50'

# API health-check
curl http://192.168.1.117:8000/api/health
```

## Логи

- **Backend:** пока в stdout процесса (требуется настроить systemd + journald)
- **Bot:** пока в stdout процесса
- **Heavy worker:** stdout локального терминала

## TODO (технический долг)

- [ ] Создать systemd user units для `puuk-brain` и `puuk-telegram-bot`
- [ ] Настроить journald для централизованных логов
- [ ] Перейти на управление через `systemctl --user start/stop/restart`
- [ ] Убрать fallback `pkill -9` из `deploy.sh` после настройки systemd

## Пословные тексты

Отдельная доставка `scripts/lyrics/` и локальных снимков, проверка аудио, импорт
с dry-run, отключение и восстановление: [WORD_LYRICS.md](WORD_LYRICS.md).
Обычный `./deploy.sh` эти каталоги не доставляет.
