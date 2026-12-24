# Deployment — Puuk

Основной сервер доступен по SSH на **192.168.1.117:59348**. Публичный HTTPS обслуживает отдельный nginx. `heavy_worker.py` (векторизация, жанры, LUFS) запускается локально на машине разработки.

## Архитектура

| Компонент | Расположение | Описание |
|---|---|---|
| **FastAPI backend** | 192.168.1.117 `/home/fish/apps/puuk/puuk/brain/` | API на `127.0.0.1:8000` |
| **Telegram bot** | 192.168.1.117 `/home/fish/apps/puuk/puuk/tg_music_bot/` | aiogram, загрузка треков |
| **Qdrant** | 192.168.1.117 | Векторная БД, HTTP на `127.0.0.1:6333`, с API-ключом |
| **SQLite** | 192.168.1.117 `/home/fish/apps/puuk/puuk/brain/puuk.db` | Метаданные (WAL mode) |
| **Музыкальная библиотека** | 192.168.1.117 `/mnt/data/projects/puuk/music/` | Плоская структура, ~3.5GB MP3 |
| **Heavy worker** | Локально (эта машина) | `brain/heavy_worker.py` через SFTP |
| **Внешний nginx** | `web.puuk.fun`, `media.puuk.fun` | Общий upstream `puuk_home_origin` на `127.0.0.1:18443` внешнего узла |

### Канал между серверами

На основном сервере пользовательская служба `puuk-origin-tunnel.service` устанавливает SSH-соединение с внешним узлом. Через него внешний nginx обращается к HTTPS на `127.0.0.1:443` основного сервера. Для обоих доменов nginx проверяет сертификат `origin-media.puuk.fun`. Заголовок `Host` для сайта равен `web.puuk.fun`, для аудио — `origin-media.puuk.fun`.

Служба запускается при загрузке через systemd пользователя `fish` с `Linger=yes`. После завершения процесса systemd повторяет запуск через 5 секунд (`RestartSteps` намеренно не используется, так как счётчик перезапусков в systemd не сбрасывается сам после долгой работы и затормозил бы восстановление при обычных обрывах). Unit-файл `~/.config/systemd/user/puuk-origin-tunnel.service`, конфигурация SSH и закреплённый ключ узла в `~/.config/puuk/origin-tunnel/` хранятся только на основном сервере (вне git). Обычный `./deploy.sh` эту службу не меняет.

На внешнем узле правила для `puuk-origin` заданы в `/etc/ssh/sshd_config.d/00-puuk-origin.conf` (внутри `Match User puuk-origin ... Match all`). Порт доступен только на loopback. Общий hardening SSH задаётся в `/etc/ssh/sshd_config.d/99-puuk-hardening.conf` (`PermitRootLogin no`, `PasswordAuthentication no`, `KbdInteractiveAuthentication no`, `PubkeyAuthentication yes`, `PerSourcePenaltyExemptList 128.69.178.203`); конфликтующий `00-custom-root.conf` отключён 2026-12-24 (копия в `/var/backups/puuk-ssh-hardening-20261224T064515Z/`). В `/etc/fail2ban/jail.d/sshd.local` текущий IP основного сервера добавлен в `ignoreip` (`127.0.0.1/8 ::1 128.69.178.203`), чтобы случайный бан домашнего IP в `fail2ban` не разрывал продакшен-туннель (бэкап конфигов до правки: `/var/backups/puuk-fail2ban-exempt-20261224T080240Z/`).

При смене внешнего IP основного сервера обновите его в трёх местах на внешнем узле: ограничение `from=` в `/var/lib/puuk-origin/authorized_keys`, `ignoreip` в `/etc/fail2ban/jail.d/sshd.local` (с `sudo fail2ban-client reload`) и `PerSourcePenaltyExemptList` в `/etc/ssh/sshd_config.d/99-puuk-hardening.conf` (с `sudo sshd -t && sudo systemctl reload ssh`), затем проверьте `sudo fail2ban-client status sshd`. Реальный внешний IP проверяйте именно со стороны внешнего узла (например, по `journalctl -u ssh` или `ss`), а не через сторонние сервисы вроде `ifconfig.me`, так как при выборочной маршрутизации/VPN на роутере (split-routing) они могут показывать адрес VPN (`195.178.4.x`), а не прямой IP до edge (`128.69.178.203`). При смене ключа хоста сверяйте его отпечаток через доверенный административный доступ до обновления `known_hosts`.

На внешнем nginx в `/etc/nginx/sites-available/puuk-web-edge` добавлен rewrite `location = /vite.svg { rewrite ^ /favicon.svg last; }` для совместимости со старой опубликованной сборкой веб-клиента (в исходнике ссылка уже заменена на `/favicon.svg`). Резервные копии конфигов до переключения канала и добавления rewrite сохранены на внешнем узле в `/var/backups/puuk-origin-link/20261222T171532Z/`.

После перезагрузки или при ошибках 502/504 проверьте службу на основном сервере и доступность HTTPS через канал на внешнем. Запрос профиля без авторизации должен вернуть 401 и JSON. Скрипты и стили могут загружаться из кеша и при обрыве канала.

```bash
# Основной сервер, пользователь fish
systemctl --user is-enabled puuk-origin-tunnel
systemctl --user show puuk-origin-tunnel -p ActiveState -p SubState -p NRestarts
journalctl --user -u puuk-origin-tunnel -n 20 --no-pager

# Внешний узел
ss -Hltn 'sport = :18443'
curl -sS --max-time 10 --http1.1 --connect-to origin-media.puuk.fun:443:127.0.0.1:18443 \
  -H 'Host: web.puuk.fun' -o /dev/null -w '%{http_code} %{content_type}\n' \
  https://origin-media.puuk.fun/api/auth/me
```

## Деплой изменений

Из корня проекта:

```bash
./deploy.sh                # синхронизация brain + tg_music_bot, перезапуск сервисов
./deploy.sh --install      # + обновление зависимостей на сервере
./deploy.sh --dry-run      # проверка без реальной передачи
```

Скрипт использует `rsync` через SSH (порт 59348), исключает `venv/`, `__pycache__/`, `*.db*`.

Backend и бот работают как системные службы `puuk-brain` и `puuk-telegram-bot`. Скрипт пытается перезапустить их через `systemctl`, при отказе использует `pkill` и скрывает ошибку. После деплоя проверьте время запуска процессов и ответы API.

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

### Backend и Telegram-бот

Проверьте состояние нужной службы. Для запуска остановленной службы нужны права оператора. Второй экземпляр бота будет конкурировать за блокировку очереди.

```bash
systemctl status puuk-brain puuk-telegram-bot --no-pager
sudo systemctl start puuk-brain
sudo systemctl start puuk-telegram-bot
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
# Статус процессов и время запуска
ssh -p 59348 fish@192.168.1.117 'systemctl show puuk-brain puuk-telegram-bot -p MainPID -p ActiveState -p ExecMainStartTimestamp'

# Тесты (изолированная БД через PUUK_DB_PATH)
ssh -p 59348 192.168.1.117 'cd /home/fish/apps/puuk/puuk/brain && source venv/bin/activate && pytest -xvs'

# Ожидаются 200 для главной страницы и 401 для обоих запросов без авторизации
curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' https://web.puuk.fun/
curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' https://web.puuk.fun/api/auth/me
ssh -p 59348 fish@192.168.1.117 'curl -sS --max-time 10 -o /dev/null -w "%{http_code}\n" http://127.0.0.1:8000/api/auth/me'
```

## Логи

- Для API и бота на основном сервере используйте `sudo journalctl -u puuk-brain -u puuk-telegram-bot -n 50 --no-pager` (пользователь `fish` не состоит в группах `adm`/`systemd-journal`).
- Для внешнего nginx проверяйте `/var/log/nginx/puuk-web-edge.error.log` и `/var/log/nginx/puuk-media-edge.access.log` (в `puuk-media-edge` задано `error_log /dev/null;`). Перед передачей записей удаляйте параметры URL и персональные данные.
- **Heavy worker:** stdout локального терминала

## TODO (технический долг)

- [ ] Настроить адресный перезапуск двух системных служб при деплое с проверкой готовности и убрать fallback `pkill -9`.

## Пословные тексты

Отдельная доставка `scripts/lyrics/` и локальных снимков, проверка аудио, импорт
с dry-run, отключение и восстановление: [WORD_LYRICS.md](WORD_LYRICS.md).
Обычный `./deploy.sh` эти каталоги не доставляет.
