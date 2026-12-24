import os
import sys
import time
import logging
import asyncio
import uuid
import shutil
import secrets
from contextlib import closing
from urllib.parse import urlsplit
from datetime import datetime, timezone, timedelta
from dotenv import load_dotenv
from aiogram import Bot, Dispatcher, types, F
from aiogram.filters import CommandStart, Command
from aiogram.types import Message, InlineKeyboardMarkup, InlineKeyboardButton, FSInputFile
from aiogram.client.session.aiohttp import AiohttpSession
from aiogram.client.telegram import TelegramAPIServer
from aiogram.exceptions import TelegramAPIError, TelegramNetworkError, TelegramRetryAfter
from aiogram.methods import GetUpdates, TelegramMethod
from aiogram.methods.base import TelegramType

# Добавляем brain в sys.path для работы с базой данных
brain_dir = os.path.abspath(os.path.join(os.path.dirname(__file__), '../brain'))
if brain_dir not in sys.path:
    sys.path.insert(0, brain_dir)

import db
import yandex_music
from repositories.artist_credits import CreditSource
from services.media_locations import resolve_import_album
from downloader import download_audio, download_spotify, search_soundcloud
from download_queue import DownloadQueue

# Load environment variables
env_path = os.path.join(os.path.dirname(__file__), '.env')
if os.path.exists(env_path):
    load_dotenv(dotenv_path=env_path)
load_dotenv()

BOT_TOKEN = os.getenv('BOT_TOKEN')
ALLOWED_USERS_STR = os.getenv('ALLOWED_USERS', '')
OTP_LIFETIME = timedelta(minutes=5)
POLLING_TIMEOUT = int(os.getenv('TG_POLLING_TIMEOUT', '20'))
POLLING_NETWORK_GRACE = 10
IMPORTS_ENABLED = os.getenv('PUUK_TELEGRAM_IMPORTS') == '1'
LOCAL_BOT_API = os.getenv('PUUK_TELEGRAM_API_URL')

# Parse allowed users (comma separated IDs)
try:
    ALLOWED_USERS = [int(uid.strip()) for uid in ALLOWED_USERS_STR.split(',') if uid.strip()]
except ValueError:
    print("Warning: Error parsing ALLOWED_USERS. Make sure they are comma-separated integers.")
    ALLOWED_USERS = []


class PollingAiohttpSession(AiohttpSession):
    async def make_request(
        self,
        bot: Bot,
        method: TelegramMethod[TelegramType],
        timeout: int | None = None,
    ) -> TelegramType:
        if not isinstance(method, GetUpdates):
            return await super().make_request(bot, method, timeout)

        # Leave time for the connection and response after Telegram's long poll.
        request_timeout = (method.timeout or 0) + POLLING_NETWORK_GRACE
        while True:
            try:
                return await super().make_request(bot, method, request_timeout)
            except TelegramRetryAfter as exc:
                delay = max(1, exc.retry_after)
                logging.warning("Telegram getUpdates rate limited; retrying in %d s", delay)
                await asyncio.sleep(delay)


class ResilientAiohttpSession(PollingAiohttpSession):
    """
    Сессия с автоматическим прозрачным ретраем при сбросе TCP-сессии
    прозрачным прокси или DPI (ServerDisconnectedError / ClientConnectorError).
    """
    async def make_request(
        self,
        bot: Bot,
        method: TelegramMethod[TelegramType],
        timeout: int | None = None,
    ) -> TelegramType:
        if isinstance(method, GetUpdates):
            # aiogram's dispatcher already backs off on polling network failures.
            return await super().make_request(bot, method, timeout)
        for attempt in range(3):
            try:
                return await super().make_request(bot, method, timeout)
            except TelegramNetworkError as e:
                err_msg = str(e)
                if attempt < 2 and any(k in err_msg for k in ("ServerDisconnectedError", "ClientConnectorError", "ClientOSError", "ConnectionResetError")):
                    logging.debug("Transient Telegram network drop (%s), reconnecting (attempt %d/3)...", err_msg, attempt + 1)
                    self._should_reset_connector = True
                    await asyncio.sleep(0.5)
                    continue
                raise

# Initialize bot and dispatcher
effective_token = BOT_TOKEN if (BOT_TOKEN and BOT_TOKEN != 'your_bot_token_here') else "1234567890:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
session = (PollingAiohttpSession(api=TelegramAPIServer.from_base(LOCAL_BOT_API, is_local=True))
           if IMPORTS_ENABLED and LOCAL_BOT_API else
           PollingAiohttpSession() if IMPORTS_ENABLED else ResilientAiohttpSession())
bot = Bot(token=effective_token, session=session)
dp = Dispatcher()

logging.basicConfig(level=logging.INFO)

user_modes = {} # user_id -> 'server' or 'chat'
MUSIC_DIR = os.getenv('MUSIC_DIR', '/mnt/data/projects/puuk/music')
download_jobs = None
imports = None
otp_cleanup_tasks: set[asyncio.Task] = set()

def get_puuk_user(tg_id: int) -> dict | None:
    """Ищет пользователя Puuk по Telegram ID или fallback в ALLOWED_USERS."""
    user = db.get_user_by_telegram_id(tg_id)
    if user:
        return dict(user)
    if not IMPORTS_ENABLED and tg_id in ALLOWED_USERS:
        admin_user = db.get_user_by_id(1)
        if admin_user:
            return dict(admin_user)
    return None

def is_user_allowed(user_id: int) -> bool:
    return get_puuk_user(user_id) is not None

def generate_otp_code(user_id: int) -> str:
    """Генерирует 6-значный одноразовый код со сроком жизни 5 минут."""
    code = str(100000 + secrets.randbelow(900000))
    expires_at = (datetime.now(timezone.utc) + OTP_LIFETIME).isoformat()
    db.create_auth_code(user_id, code, expires_at)
    return code

@dp.message(CommandStart())
async def cmd_start(message: Message):
    if not is_user_allowed(message.from_user.id):
        await message.answer(
            f"❌ <b>Доступ ограничен.</b>\n\nВаш Telegram ID: <code>{message.from_user.id}</code> не привязан к аккаунту Puuk.\n"
            f"Администратор может привязать ваш ID командой:\n"
            f"<code>brain/venv/bin/python3 brain/manage_users.py link-tg --username ВАШ_ЛОГИН --tg-id {message.from_user.id}</code>",
            parse_mode='HTML'
        )
        return
        
    puuk_user = get_puuk_user(message.from_user.id)
    import html
    username = html.escape(puuk_user.get("username", "пользователь"))
    server_label = "В Puuk" if imports else "💾 1. Сохранять на сервер"
    chat_label = "В Telegram" if imports else "💬 2. Отправлять в чат"
    
    keyboard = InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text=server_label, callback_data="mode_server")],
        [InlineKeyboardButton(text=chat_label, callback_data="mode_chat")],
        [InlineKeyboardButton(text="Получить код входа", callback_data="get_otp")]
    ])
    await message.answer(
        f"Привет, <b>{username}</b>! Выбери действие или режим работы бота:", 
        reply_markup=keyboard,
        parse_mode='HTML'
    )

async def delete_otp_message(message: Message, deadline: float):
    await asyncio.sleep(max(0, deadline - asyncio.get_running_loop().time()))
    try:
        await message.delete()
    except TelegramAPIError as exc:
        logging.warning("Could not delete expired login code message: %s", exc)


async def send_otp_message(message: Message, user_id: int):
    deadline = asyncio.get_running_loop().time() + OTP_LIFETIME.total_seconds()
    code = generate_otp_code(user_id)
    sent = await message.answer(
        f"<b>Код входа в Puuk</b>\n<code>{code}</code>",
        parse_mode='HTML',
        disable_notification=True,
    )
    task = asyncio.create_task(delete_otp_message(sent, deadline))
    otp_cleanup_tasks.add(task)
    task.add_done_callback(otp_cleanup_tasks.discard)


@dp.message(Command("code", ignore_case=True))
async def cmd_login(message: Message):
    puuk_user = get_puuk_user(message.from_user.id)
    if not puuk_user:
        await message.answer(
            f"❌ <b>Доступ ограничен.</b>\n\n"
            f"Ваш Telegram ID: <code>{message.from_user.id}</code> не привязан к аккаунту Puuk.\n"
            f"Администратор может привязать ваш ID командой:\n"
            f"<code>python3 brain/manage_users.py link-tg --username ВАШ_ЛОГИН --tg-id {message.from_user.id}</code>",
            parse_mode='HTML'
        )
        return
        
    await send_otp_message(message, puuk_user["id"])

@dp.message(Command("help", "помощь", ignore_case=True))
async def cmd_help(message: Message):
    if imports:
        await message.answer(
            'Пришлите ссылку на трек, альбом или плейлист. Выберите режим ссылок в /start.\n\n'
            '/tg ссылка — разово отправить записи в чат\n'
            '/puuk ссылка — разово импортировать в Puuk\n'
            '/downloads — незавершённые загрузки\n'
            '/album — собрать альбом из отдельных файлов\n'
            '/code — код входа\n\n'
            'MP3, FLAC, M4A и ZIP с альбомом можно прислать для импорта в Puuk.'
        )
        return
    await message.answer(
        "👋 <b>Puuk Music Bot — Справка</b>\n\n"
        "🔑 <b>Вход в приложение (iOS / Web):</b>\n"
        "• Отправьте <code>/code</code>, чтобы получить одноразовый код входа.\n\n"
        "🎵 <b>Поиск и скачивание музыки:</b>\n"
        "• Отправьте ссылку на трек или плейлист (YouTube, Spotify, Яндекс Музыка, VK, SoundCloud)\n"
        "• Или отправьте название песни текстом для поиска по SoundCloud\n\n"
        "⚙️ <b>Режим работы:</b>\n"
        "• Команда <code>/start</code> открывает главное меню:\n"
        "  1. <i>Сохранять на сервер</i> (трек добавляется в медиатеку Puuk и в ваши Лайки)\n"
        "  2. <i>Отправлять в чат</i> (mp3 файл отправляется прямо в чат Telegram)\n"
        "  3. <i>Получить код для входа (OTP)</i>",
        parse_mode='HTML'
    )

@dp.callback_query(F.data == 'get_otp')
async def process_get_otp(callback: types.CallbackQuery):
    puuk_user = get_puuk_user(callback.from_user.id)
    if not puuk_user:
        await callback.answer("У вас нет доступа.", show_alert=True)
        return
        
    await send_otp_message(callback.message, puuk_user["id"])
    await callback.answer()

@dp.callback_query(F.data.startswith('mode_'))
async def process_mode_selection(callback: types.CallbackQuery):
    if not is_user_allowed(callback.from_user.id):
        await callback.answer("У вас нет доступа.", show_alert=True)
        return
        
    mode = callback.data.split('_')[1]
    if imports:
        if mode not in {'server', 'chat'}:
            await callback.answer('Неизвестный режим.', show_alert=True)
            return
        imports.mode(callback.from_user.id, mode)
        await callback.message.edit_text('Режим ссылок · ' + ('В Puuk' if mode == 'server' else 'В Telegram'))
        await callback.answer()
        return
    user_modes[callback.from_user.id] = mode
    mode_text = f"Сохранять на сервер ({MUSIC_DIR})" if mode == 'server' else "Отправлять в чат"
    await callback.message.edit_text(
        f"✅ Установлен режим: <b>{mode_text}</b>\n\n"
        f"Теперь отправь мне ссылку на трек (VK, Яндекс, Spotify, YouTube, SoundCloud) или напиши название песни для поиска.", 
        parse_mode='HTML'
    )
    await callback.answer()

def enqueue_embedding_tasks(track_records: list[dict], music_dir: str = MUSIC_DIR) -> dict | None:
    """Best-effort: ставит скачанные треки в ML-очередь Qdrant.

    Сюда попадают только подтверждённые файлы внутри MUSIC_DIR (см.
    index_downloaded_tracks): fallback-имя несуществующего файла задание не
    создаёт. Сбой Qdrant логируется и не должен превращать успешную загрузку в
    неуспешную — повторную доставку выполнит периодическая сверка.
    """
    if not track_records:
        return None
    try:
        from services.embedding_queue_service import (
            enqueue_missing_tracks,
            get_qdrant_client,
            is_queue_delivery_enabled,
        )
        if not is_queue_delivery_enabled():
            return None
        hydrated = db.get_tracks_by_ids([record["id"] for record in track_records])
        counters = enqueue_missing_tracks(get_qdrant_client(), list(hydrated.values()), music_dir)
        logging.info(f"Embedding queue (bot): {counters}")
        return counters
    except Exception as ex:
        logging.error(f"Не удалось поставить задания ML для скачанных треков: {ex}")
        return None


def index_downloaded_tracks(track_info: dict, puuk_user: dict | None, music_dir: str = MUSIC_DIR) -> int:
    """Индексирует скачанные треки в SQLite и добавляет их в Лайки пользователя.

    Для подборок обрабатывает каждый трек из track_info['tracks'] с реальными
    метаданными (title/artist/album), для остальных — сам track_info.
    Плейлисты индексируются, но в Лайки не добавляются — только
    одиночные треки.
    """
    if not puuk_user:
        return 0

    is_playlist = track_info.get('is_yandex') or (track_info.get('is_spotify') and track_info.get('total_tracks', 0) > 1)
    candidates = track_info.get('tracks', []) if track_info.get('is_spotify') or is_playlist else [track_info]
    indexed = 0
    real_files: list[dict] = []
    for meta in candidates:
        try:
            verified = meta.get('verified_metadata')
            if isinstance(verified, dict):
                meta = {**meta, **verified, 'filepath': meta.get('filepath')}
            title = meta.get('title') or 'Unknown Title'
            artist = meta.get('artist') or 'Unknown Artist'
            album = meta.get('album') or ''
            filepath = meta.get('filepath')
            has_real_file = False
            if filepath and os.path.exists(filepath):
                real_music_dir = os.path.realpath(music_dir)
                real_file = os.path.realpath(filepath)
                if real_file != real_music_dir and not real_file.startswith(real_music_dir + os.sep):
                    logging.warning(f"Skipping index for path outside MUSIC_DIR: {filepath}")
                    continue
                rel_path = os.path.relpath(real_file, real_music_dir)
                has_real_file = True
            else:
                rel_path = f"{title} - {artist}.mp3"

            def credit_source(key):
                names, kind = meta.get(key), meta.get(key + '_kind')
                return CreditSource(kind, names) if kind and isinstance(names, list) else None

            track_uuid = str(uuid.uuid5(uuid.NAMESPACE_URL, rel_path))
            album_id = None
            if album:
                try:
                    album_id = resolve_import_album(
                        track_uuid, album,
                        album_artist=meta.get('album_artist') or '',
                        artist_source=credit_source('album_artists'),
                    )
                except Exception as ex:
                    logging.warning(f"Error resolving album for {rel_path}: {ex}")

            track_num = meta.get('track_number')
            disc_num = meta.get('disc_number')
            pos = meta.get('album_track_position')

            db.add_or_update_track(
                track_id=track_uuid,
                file_path=rel_path,
                title=title,
                album_id=album_id,
                artist=artist,
                added_by_user_id=puuk_user['id'],
                duration=meta.get('duration'),
                track_number=track_num,
                disc_number=disc_num,
                album_track_position=pos,
                artist_source=credit_source('artists'),
            )
            if not is_playlist:
                db.add_favorite(puuk_user['id'], track_uuid, provenance='import')
            if has_real_file:
                real_files.append({
                    'id': track_uuid,
                    'file_path': rel_path,
                    'title': title,
                    'artist': artist,
                    'duration': meta.get('duration'),
                })
            indexed += 1
        except Exception as ex:
            logging.error(f"Error indexing track {meta.get('filepath')}: {ex}")
    enqueue_embedding_tasks(real_files, music_dir)
    return indexed


async def process_download(user_id: int, chat_id: int, url: str, status_msg: Message, *, queued=False, checkpoint_dir=None):
    loop = asyncio.get_running_loop()
    last_edit_time = 0

    async def update_progress_async(text: str):
        nonlocal last_edit_time
        now = time.time()
        if now - last_edit_time > 2.0:
            try:
                import html
                await status_msg.edit_text(f"⏳ {html.escape(text)}", parse_mode='HTML')
                last_edit_time = now
            except Exception:
                pass

    def update_progress_sync(text: str):
        asyncio.run_coroutine_threadsafe(update_progress_async(text), loop)

    mode = 'server' if queued else user_modes.get(user_id, 'server')
    try:
        is_yandex = urlsplit(url).hostname == yandex_music.HOST
    except ValueError:
        await status_msg.edit_text('Некорректная ссылка.')
        return
    if not is_yandex and not queued and mode == 'server' and 'open.spotify.com/' in url and download_jobs is not None:
        job_id = download_jobs.enqueue(user_id, chat_id, status_msg.message_id, url)
        await status_msg.edit_text(f'⏳ Загрузка №{job_id} добавлена в очередь. Статус: /downloads')
        return
    output_dir = MUSIC_DIR if mode == 'server' else f'/tmp/music_req_{uuid.uuid4()}'

    try:
        if is_yandex:
            track_info = await asyncio.to_thread(yandex_music.download_batch, url, output_dir, update_progress_sync)
        elif 'spotify.com' in url:
            track_info = await download_spotify(url, output_dir=output_dir, progress_cb=update_progress_async, checkpoint_dir=checkpoint_dir)
        else:
            track_info = await loop.run_in_executor(None, download_audio, url, output_dir, update_progress_sync)
        
        if mode == 'chat':
            await status_msg.edit_text("📤 Отправка файлов в чат...")
            
            files = []
            if os.path.exists(output_dir):
                files = [os.path.join(output_dir, f) for f in os.listdir(output_dir) if os.path.isfile(os.path.join(output_dir, f))]
            
            if files:
                for file_path in files:
                    try:
                        audio = FSInputFile(file_path)
                        await bot.send_audio(chat_id, audio)
                    except Exception as e:
                        logging.error(f"Error sending audio {file_path}: {e}")
                if track_info.get('is_yandex') and track_info.get('failures'):
                    await status_msg.edit_text(track_info['failures'][0]['title'])
                else:
                    await status_msg.delete()
            else:
                await status_msg.edit_text("❌ Не удалось найти скачанные файлы.")
                
            if os.path.exists(output_dir):
                shutil.rmtree(output_dir, ignore_errors=True)
                
        else:
            import html
            puuk_user = get_puuk_user(user_id)
            liked_note = ""
            
            # Автоматическая индексация; в Лайки попадают только одиночные треки (7.1)
            indexed_count = index_downloaded_tracks(track_info, puuk_user, MUSIC_DIR)
            is_playlist = track_info.get('is_yandex') or (track_info.get('is_spotify') and track_info.get('total_tracks', 0) > 1)
            if indexed_count and not is_playlist:
                liked_note = f"\n❤️ <b>Добавлено в ваши Лайки в Puuk: {indexed_count}</b>"
            elif indexed_count and is_playlist:
                liked_note = f"\n📚 <b>Проиндексировано треков: {indexed_count}</b>"

            if track_info.get('is_spotify') or track_info.get('is_yandex'):
                provider = 'Яндекс Музыка' if is_yandex else 'Spotify'
                total_dl = track_info.get('total_tracks', 0)
                expected = track_info.get('expected_tracks', total_dl)
                failed = track_info.get('failed_tracks', 0)
                reused = track_info.get('reused_tracks', 0)
                source_type = track_info.get('source_type', 'Spotify')
                heading = "⚠️ Загрузка завершена с пропусками" if failed else "✅ Загрузка завершена"
                response_text = (
                    f"<b>{heading}</b>\n{provider}: {html.escape(str(source_type)[:200])}\n"
                    f"Обработано треков: {total_dl} из {expected}"
                    + (f"\nУже в библиотеке: {reused}" if reused else "")
                    + (f"\nНе удалось загрузить: {failed}" if failed else "")
                    + f"\n\n📁 Сохранено в: <code>{MUSIC_DIR}</code>{liked_note}"
                )
                failures = track_info.get('failures') or []
                if failures:
                    details = '\n'.join(
                        f"• {html.escape(str(item['title'])[:100])}"
                        for item in failures[:6]
                    )
                    response_text += f"\n\nПропуски:\n{details}"
                    if len(failures) > 6:
                        response_text += f"\n… ещё {len(failures) - 6}"
                    response_text += "\nПришли ссылку на нужную версию в YouTube или SoundCloud."
            else:
                duration_val = track_info.get('duration') or 0
                minutes = int(duration_val // 60)
                seconds = int(duration_val % 60)
                duration_str = f"{minutes}:{seconds:02d}"

                response_text = (
                    f"✅ <b>Трек успешно скачан!</b>\n\n"
                    f"🎵 <b>Название:</b> {html.escape(str(track_info['title']))}\n"
                    f"👤 <b>Исполнитель:</b> {html.escape(str(track_info['artist']))}\n"
                    f"⏱ <b>Длительность:</b> {duration_str}\n\n"
                    f"📁 Сохранен в: <code>{MUSIC_DIR}</code>"
                    f"{liked_note}"
                )
                
            await status_msg.edit_text(response_text, parse_mode='HTML')
        return track_info
        
    except Exception as e:
        import html
        logging.error(f"Download failed: {e}")
        try:
            await status_msg.edit_text(f"❌ Ошибка при скачивании:\n<code>{html.escape(str(e))}</code>", parse_mode='HTML')
        except Exception:
            pass
        if 'output_dir' in locals() and mode == 'chat' and os.path.exists(output_dir):
            shutil.rmtree(output_dir, ignore_errors=True)
        if queued:
            raise


# Bound callback storage; old buttons ask the user to repeat the search.
_soundcloud_selections = {}


@dp.callback_query(F.data.startswith('dl_sc_'))
async def process_sc_selection(callback: types.CallbackQuery):
    if not is_user_allowed(callback.from_user.id):
        await callback.answer("У вас нет доступа.", show_alert=True)
        return
    selection = _soundcloud_selections.get(callback.data[6:])
    if not selection or selection[0] != callback.from_user.id:
        await callback.answer("Поиск устарел. Отправьте название трека ещё раз.", show_alert=True)
        return
    if imports:
        await imports.search_selection(callback, selection[1])
        return
    await callback.message.edit_text("⏳ Начинаю обработку...", reply_markup=None)
    await callback.answer()
    await process_download(callback.from_user.id, callback.message.chat.id, selection[1], callback.message)


@dp.callback_query(F.data.startswith('dl_yt_'))
async def process_yt_selection(callback: types.CallbackQuery):
    if not is_user_allowed(callback.from_user.id):
        await callback.answer("У вас нет доступа.", show_alert=True)
        return
        
    video_id = callback.data[6:]
    url = f"https://www.youtube.com/watch?v={video_id}"
    if imports:
        await imports.search_selection(callback, url)
        return
    
    await callback.message.edit_text("⏳ Начинаю обработку...", reply_markup=None)
    await callback.answer()
    
    await process_download(callback.from_user.id, callback.message.chat.id, url, callback.message)


class QueuedStatus:
    def __init__(self, job):
        self.job = job

    async def edit_text(self, text, **kwargs):
        try:
            await bot.edit_message_text(text, chat_id=self.job['chat_id'],
                                        message_id=self.job['message_id'], **kwargs)
        except Exception as exc:
            # Telegram delivery must not repeat already completed imports.
            logging.warning('Queue status delivery: %s', type(exc).__name__)


@dp.message(Command('downloads'))
async def downloads_status(message: Message):
    if imports:
        await imports.downloads(message)
        return
    if not is_user_allowed(message.from_user.id):
        return
    rows = download_jobs.list_user(message.from_user.id) if download_jobs else []
    labels = {'queued': 'ожидает', 'running': 'загружается', 'done': 'готово',
              'partial': 'есть пропуски', 'failed': 'ошибка'}
    text = '\n'.join(f"№{r['id']}: {labels[r['status']]}" for r in rows)
    await message.answer((text or 'Загрузок пока нет.') + '\nПовторить пропуски: /retry номер')


@dp.message(Command('retry'))
async def retry_download(message: Message):
    if imports:
        await imports.downloads(message)
        return
    if not is_user_allowed(message.from_user.id):
        return
    parts = message.text.split()
    ok = (len(parts) == 2 and parts[1].isdigit() and download_jobs is not None
          and download_jobs.retry(int(parts[1]), message.from_user.id))
    await message.answer('⏳ Загрузка возвращена в очередь.' if ok else 'Укажи номер своей незавершённой загрузки: /retry номер')


async def run_download_queue():
    while True:
        job = download_jobs.claim()
        if job is None:
            await asyncio.sleep(1)
            continue
        try:
            if not is_user_allowed(job['user_id']):
                raise ValueError('Доступ к загрузке отозван')
            result = await process_download(job['user_id'], job['chat_id'], job['url'],
                QueuedStatus(job), queued=True,
                checkpoint_dir=str(download_jobs.path.parent / 'imports' / str(job['id'])))
            download_jobs.finish(job, result=result)
        except asyncio.CancelledError:
            raise  # exclusive worker recovery requeues this on the next start
        except Exception as exc:
            logging.exception('Queued download %s failed', job['id'])
            download_jobs.finish(job, error=exc, transient=isinstance(exc, (TimeoutError, RuntimeError, OSError)))


@dp.message(F.text.func(lambda text: text and text.strip() and not (IMPORTS_ENABLED and
            (text.lstrip().startswith(('http://', 'https://')) or
             text.strip().casefold() == 'готово' or
             text.split(maxsplit=1)[0].split('@')[0] in {'/tg', '/puuk', '/album'}))))
async def handle_message(message: Message):
    if not is_user_allowed(message.from_user.id):
        await message.answer(
            f"❌ <b>У вас нет доступа.</b>\nВаш ID: <code>{message.from_user.id}</code>", 
            parse_mode='HTML'
        )
        return

    query_or_url = message.text.strip()
    
    # Защита: если пользователь ввел неизвестную слэш-команду, не ищем ее как песню!
    if query_or_url.startswith('/'):
        import html
        await message.answer(
            f"❓ Неизвестная команда: <code>{html.escape(query_or_url)}</code>\n\n"
            f"<b>Доступные команды:</b>\n"
            f"🔑 <code>/code</code> — получить код входа\n"
            f"🏠 <code>/start</code> — главное меню и выбор режима\n"
            f"ℹ️ <code>/help</code> — справка по боту\n\n"
            f"<i>Для поиска музыки отправьте название трека или ссылку без знака «/».</i>",
            parse_mode='HTML'
        )
        return
    
    if query_or_url.startswith('http'):
        status_msg = await message.answer("⏳ Начинаю обработку...")
        await process_download(message.from_user.id, message.chat.id, query_or_url, status_msg)
    else:
        status_msg = await message.answer("Ищу трек", disable_notification=True)
        
        loop = asyncio.get_running_loop()
        try:
            results = await loop.run_in_executor(None, search_soundcloud, query_or_url, 5)
        except Exception as e:
            logging.warning('Track search failed: %s', type(e).__name__)
            await status_msg.edit_text('Поиск временно недоступен. Попробуйте ещё раз.')
            return
            
        if not results:
            await status_msg.edit_text("Трек не найден. Попробуйте указать исполнителя и название.")
            return
            
        builder = []
        for res in results:
            title = res.get('title') or 'Без названия'
            artist = res.get('uploader')
            label = f'{artist} — {title}' if artist else title
            if dur := res.get('duration'):
                label = f'{label[:55]} · {int(dur // 60)}:{int(dur % 60):02d}'
            label = label if len(label) <= 64 else label[:63] + '…'
            token = uuid.uuid4().hex
            if len(_soundcloud_selections) >= 1000:
                del _soundcloud_selections[next(iter(_soundcloud_selections))]
            _soundcloud_selections[token] = (message.from_user.id, res['url'])
            builder.append([InlineKeyboardButton(text=label, callback_data=f"dl_sc_{token}")])
        
        keyboard = InlineKeyboardMarkup(inline_keyboard=builder)
        await status_msg.edit_text("Выберите трек", reply_markup=keyboard)

async def _poll_with_worker(run_worker):
    async with asyncio.TaskGroup() as tasks:
        worker = tasks.create_task(run_worker())
        polling = asyncio.create_task(
            dp.start_polling(bot, polling_timeout=POLLING_TIMEOUT, close_bot_session=False)
        )
        try:
            # aiogram only drains its own polling tasks on a cooperative stop.
            await asyncio.shield(polling)
        finally:
            worker.cancel()
            if not polling.done():
                await dp.stop_polling()
                await polling


async def main():
    if not BOT_TOKEN or BOT_TOKEN == 'your_bot_token_here':
        logging.error("BOT_TOKEN is not set correctly in .env file!")
        return

    # Command registration opens the session before either queue can start.
    async with bot:
        await _run_bot()


async def _run_bot():
    global download_jobs, imports
    logging.info("Starting bot...")
    try:
        commands = [
            types.BotCommand(command="code", description="Получить код входа"),
            types.BotCommand(command="start", description="🏠 Главное меню и режимы"),
            types.BotCommand(command="help", description="ℹ️ Справка и команды"),
            types.BotCommand(command="downloads", description="Статус загрузок"),
        ]
        if IMPORTS_ENABLED:
            commands.extend([types.BotCommand(command="tg", description="Отправить ссылку в Telegram"),
                             types.BotCommand(command="puuk", description="Импортировать ссылку в Puuk"),
                             types.BotCommand(command="album", description="Собрать альбом из файлов")])
        else:
            commands.append(types.BotCommand(command="retry", description="Повторить загрузку: /retry номер"))
        await bot.set_my_commands(commands)
    except Exception as e:
        logging.warning(f"Failed to set bot commands: {e}")
        
    logging.info(f"Starting polling (polling_timeout={POLLING_TIMEOUT}s)...")
    queue_path = os.getenv('PUUK_DOWNLOAD_QUEUE_PATH', os.path.join(os.path.dirname(__file__), 'state', 'downloads.sqlite3'))
    if IMPORTS_ENABLED:
        from telegram_imports import TelegramImports
        workers = max(1, min(8, int(os.getenv('PUUK_TELEGRAM_IMPORT_WORKERS', '3'))))
        imports = TelegramImports(bot, get_puuk_user, queue_path, MUSIC_DIR, workers=workers)
        dp.include_router(imports.router)
        await _poll_with_worker(imports.run)
        return
    with closing(DownloadQueue(queue_path)) as download_jobs:
        download_jobs.start_worker()
        await _poll_with_worker(run_download_queue)

if __name__ == "__main__":
    asyncio.run(main())
