"""Yandex Music source shared by Telegram imports and the original bot."""
import math
import os
from pathlib import Path
import re
import shutil
import subprocess
from tempfile import NamedTemporaryFile, TemporaryDirectory
from threading import Lock
from urllib.parse import urlsplit

from audio_tags import read_audio_tags

HOST = 'music.yandex.ru'
_UUID = r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
_TRACK = re.compile(r'/(?:album/[0-9]+/)?track/([0-9]+)')
_COLLECTION = re.compile(
    rf'/(?:album/[0-9]+|artist/[0-9]+(?:/tracks)?|playlists/(?:(?:pl|lk|ch)\.)?{_UUID}'
    rf'|users/[\w.@%-]+/playlists/(?:[0-9]+|{_UUID}))')
_SESSION = 'Сессия Яндекс Музыки устарела или отсутствует. Обновите cookies с Session_id.'
_PLUGIN = 'Установите или обновите yt-dlp и плагин yt-dlp-yandex-music в окружении бота.'
_publish_lock = Lock()


class SessionError(ValueError):
    """A failure affecting the whole request, including all remaining tracks."""


def canonical(url):
    parsed = urlsplit(url.strip())
    path = parsed.path.rstrip('/')
    if (parsed.scheme not in ('https', 'http') or parsed.netloc.lower() != HOST or len(url) > 2048
            or not (_TRACK.fullmatch(path) or _COLLECTION.fullmatch(path))):
        raise ValueError('Пришлите ссылку Яндекс Музыки на трек, альбом, артиста или плейлист.')
    return f'https://{HOST}{path}'


class _PrivateLogger:
    # Plugin diagnostics may contain the signing key or a signed URL.
    preview = False

    def debug(self, message):
        pass

    def error(self, message):
        pass

    def warning(self, message):
        if 'server served a' in message and 'preview' in message:
            self.preview = True


def _error(message):
    message = message.lower()
    if re.search(r'\b403\b|not-allowed|signing key', message):
        return 'Яндекс Музыка отклонила подпись (403). Повторите позже или обновите плагин.'
    if re.search(r'\b401\b|smart_preview|cookie|session_id', message):
        return _SESSION
    if any(term in message for term in ('not available', 'unavailable', 'not found', 'license')):
        return 'Запись Яндекс Музыки недоступна или ограничена по лицензии.'
    return 'Не удалось получить запись Яндекс Музыки. Повторите позже.'


def _extract(url, directory=None, limit=None):
    try:
        import yt_dlp
    except ImportError:
        raise SessionError(_PLUGIN) from None
    for tool in ('ffmpeg', 'ffprobe'):
        if not shutil.which(tool):
            raise SessionError(f'Для Яндекс Музыки установите {tool} из комплекта FFmpeg.')

    logger = _PrivateLogger()
    options = dict(logger=logger, quiet=True, socket_timeout=20, retries=2,
                   extractor_args={'yandexmusicv2': {'quality': ['lossless']}})
    if directory is None:
        options.update(extract_flat=True, playlistend=limit + 1)
    else:
        options.update(noplaylist=True, outtmpl=str(directory / 'audio.%(ext)s'),
                       writethumbnail=True, postprocessors=[
                           {'key': 'FFmpegMetadata', 'add_metadata': True},
                           {'key': 'EmbedThumbnail', 'already_have_thumbnail': False}])

    with TemporaryDirectory() as tmp:
        if browser := os.getenv('YANDEX_MUSIC_COOKIES_FROM_BROWSER'):
            options['cookiesfrombrowser'] = (browser,)
        else:
            # yt-dlp writes its jar on close. Never overwrite the operator's export.
            cookies = Path(os.getenv('YANDEX_MUSIC_COOKIES', '~/.config/puuk/cookies.txt')).expanduser()
            try:
                options['cookiefile'] = shutil.copyfile(cookies, os.path.join(tmp, 'cookies.txt'))
            except OSError:
                raise SessionError(_SESSION) from None
        try:
            with yt_dlp.YoutubeDL(options) as client:
                extractor = client.get_info_extractor('YandexMusicTrack')
                if type(extractor).__module__ != 'yt_dlp_plugins.extractor.yandex_music_v2':
                    raise SessionError(_PLUGIN)
                if not any(c.name == 'Session_id' and c.domain.lstrip('.') == 'yandex.ru'
                           and c.value and not c.is_expired() for c in client.cookiejar):
                    raise SessionError(_SESSION)
                info = client.extract_info(url, download=directory is not None)
        except SessionError:
            raise
        except Exception as exc:
            message = _error(str(exc))
            if message == _SESSION or '403' in message:
                raise SessionError(message) from None
            raise ValueError(message) from None
    if not info:
        raise ValueError('Яндекс Музыка не вернула запись.')
    if logger.preview:
        info['preview_only'] = True
    return info


def _source(url):
    url = canonical(url)
    match = _TRACK.fullmatch(urlsplit(url).path)
    if not match:
        raise ValueError('В подборке Яндекс Музыки нет ссылки на трек.')
    ident = match[1]
    return dict(type='yandex', key=f'yandex:track:{ident}', provider_id=ident,
                url=url, title=f'Яндекс Музыка · трек {ident}')


def resolve(url, limit):
    url = canonical(url)
    path = urlsplit(url).path
    if _TRACK.fullmatch(path):
        source = _source(url)
        return source['title'], 'track', [source]
    info = _extract(url, limit=limit)
    entries = info.get('entries') or []
    if len(entries) > limit or (info.get('playlist_count') or 0) > limit:
        raise ValueError(f'Слишком большая подборка Яндекс Музыки. Лимит — {limit} треков.')
    if not entries:
        raise ValueError('Подборка Яндекс Музыки пуста или недоступна.')
    kind = 'album' if path.startswith('/album/') else 'playlist'
    return info.get('title') or 'Яндекс Музыка', kind, [_source(entry['url']) for entry in entries]


def _duration(path, expected):
    try:
        result = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a:0',
                                 '-show_entries', 'stream=duration', '-of', 'csv=p=0', str(path)],
                                capture_output=True, timeout=15, check=True)
        actual = float(result.stdout)
        if not math.isfinite(actual) or actual <= 0:
            raise ValueError
    except (OSError, subprocess.SubprocessError, ValueError):
        raise ValueError('ffprobe не смог проверить длительность аудио Яндекс Музыки.') from None
    if 12 <= actual <= 31 and expected and expected > actual + 1:
        raise SessionError(_SESSION)
    if expected and actual < expected - 3:
        raise ValueError('Яндекс Музыка вернула неполную запись.')
    return actual


def download(source, directory):
    with TemporaryDirectory() as tmp:
        info = _extract(canonical(source['url']), Path(tmp))
        if info.get('id') != source['provider_id'] or info.get('ext') not in ('flac', 'mp3'):
            raise ValueError('Яндекс Музыка вернула другую запись или неизвестный формат.')
        audio = Path(tmp) / ('audio.' + info['ext'])
        duration = _duration(audio, info.get('duration'))
        if info.get('preview_only'):
            raise SessionError(_SESSION)
        path = directory / audio.name
        shutil.move(audio, path)
        return dict(path=str(path), duration=duration, title=info.get('title'),
                    artist=info.get('artist'), album=info.get('album'))


def _save(source, output):
    # Publish only validated files, atomically, even if /tmp is on a different device.
    stem = 'yandex-' + source['provider_id']

    def existing():
        return next((p for ext in ('.flac', '.mp3') if (p := output / (stem + ext)).is_file()), None)

    path = existing()
    reused = bool(path)
    if not path:
        with TemporaryDirectory() as tmp:
            audio = Path(download(source, Path(tmp))['path'])
            with _publish_lock:
                path = existing()
                reused = bool(path)
                if not path:
                    path = output / (stem + audio.suffix)
                    with NamedTemporaryFile(dir=output, suffix='.part') as staged:
                        shutil.copyfile(audio, staged.name)
                        os.link(staged.name, path)
    tags = read_audio_tags(str(path))
    return dict(tags.as_metadata(), filepath=str(path), duration=tags.duration), reused


def download_batch(url, output_dir, progress):
    from import_sources import MAX_POSITIONS
    title, kind, sources = resolve(url, MAX_POSITIONS)
    output = Path(output_dir)
    output.mkdir(parents=True, exist_ok=True)
    tracks, failures, reused = [], [], 0
    for index, source in enumerate(sources, 1):
        progress(f'Яндекс Музыка · {index} из {len(sources)}')
        try:
            track, found = _save(source, output)
        except ValueError as exc:
            if kind == 'track':
                raise
            failures.append({'title': f"№ {index} · {exc}"})
            if isinstance(exc, SessionError):
                break
        else:
            tracks.append(track)
            reused += found
    if not tracks:
        raise ValueError(failures[0]['title'])
    if kind == 'track':
        return tracks[0]
    return dict(is_yandex=True, source_type=title, tracks=tracks, total_tracks=len(tracks),
                expected_tracks=len(sources), failed_tracks=len(sources) - len(tracks),
                reused_tracks=reused, failures=failures)
