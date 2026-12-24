import asyncio
from pathlib import Path
import subprocess
import sys
import uuid
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'brain'))
import test_db_path  # noqa: F401
import bot
import yandex_music as ym
from import_sources import canonical_link, resolve_link, download_source

ROOT = 'https://music.yandex.ru/'
UUID = '00000000-1111-2222-3333-444444444444'
TRACK = ROOT + 'album/123/track/456'
PLAYLIST = ROOT + 'playlists/' + UUID


@pytest.mark.parametrize('path', [
    'album/123/track/456', 'track/456', 'album/123', 'artist/123', 'artist/123/tracks',
    'users/user/playlists/12', *['playlists/' + prefix + UUID for prefix in ('', 'pl.', 'lk.', 'ch.')],
])
def test_links(path):
    assert canonical_link(ROOT + path + '/?utm_source=share#x') == ROOT + path


@pytest.mark.parametrize('url', [ROOT + 'track/abc', ROOT + 'playlists/lk.12',
                                 'https://music.yandex.ru@other.org/track/456', ROOT + 'artist/1/../2'])
def test_bad_links(url):
    with pytest.raises(ValueError):
        canonical_link(url)


@pytest.mark.parametrize('error, reason', [('403 not-allowed', '403'), ('track is not available', 'лицензии'),
                                           ('smart_preview', 'Сессия'), ('unknown', 'Повторите')])
def test_error(error, reason):
    message = ym._error(error + ' hmac_key=PRIVATE')
    assert reason in message and 'PRIVATE' not in message


def test_limit(monkeypatch):
    monkeypatch.setattr(ym, '_extract', lambda *a, **k: {'entries': [{}] * 3})
    with pytest.raises(ValueError, match='Лимит'):
        ym.resolve(PLAYLIST, 2)


@pytest.mark.parametrize('length', [13, 20, 30])
def test_preview(monkeypatch, length):
    monkeypatch.setattr(subprocess, 'run', lambda *a, **kw: SimpleNamespace(stdout=str(length)))
    with pytest.raises(ValueError, match='Сессия'):
        ym._duration('file', 180)
    assert ym._duration('file', length) == length


@pytest.fixture
def local_media(tmp_path, monkeypatch):
    import yt_dlp

    cookies = tmp_path / 'test.txt'
    cookies.write_text('# Netscape HTTP Cookie File\n.yandex.ru\tTRUE\t/\tTRUE\t0\tSession_id\tFAKE\n')
    monkeypatch.setenv('YANDEX_MUSIC_COOKIES', str(cookies))
    monkeypatch.delenv('YANDEX_MUSIC_COOKIES_FROM_BROWSER', raising=False)
    for ext in ('mp3', 'flac'):
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=15',
                        str(tmp_path / ('sample.' + ext))], check=True)
    cover = tmp_path / 'cover.jpg'
    Image.new('RGB', (80, 80), 'blue').save(cover)
    requests = []

    # Mock yt-dlp extraction. Exercise its actual metadata and thumbnail processors offline.
    original = yt_dlp.YoutubeDL
    class LocalYDL(original):
        def __init__(self, options):
            super().__init__({**options, 'enable_file_urls': True})

        def urlopen(self, req):
            # Local file responses stay open at EOF, unlike HTTP responses.
            response = super().urlopen(req)
            self.add_close_hook(response.close)
            return response

        def get_info_extractor(self, key):
            if key == 'YandexMusicTrack':
                return type('FakeIE', (), {'__module__': 'yt_dlp_plugins.extractor.yandex_music_v2'})()
            return super().get_info_extractor(key)

        def extract_info(self, url, download=True, **kwargs):
            requests.append(url)
            assert self.params['extractor_args']['yandexmusicv2']['quality'] == ['lossless']
            if not download:
                return {'title': 'Mix', 'entries': [{'url': TRACK}, {'url': ROOT + 'track/789'}]}
            ident = url.split('/')[-1]
            ext = 'flac' if ident == '456' else 'mp3'
            return self.process_ie_result(dict(
                id=ident, title='Song ' + ident, artist='Singer', album='Album',
                duration=150 if ident == '999' else 15, ext=ext, vcodec='none',
                url=(tmp_path / ('sample.' + ext)).as_uri(), thumbnail=cover.as_uri(),
                extractor='mock', extractor_key='Mock', webpage_url=url), download=True)

    monkeypatch.setattr(yt_dlp, 'YoutubeDL', LocalYDL)
    return requests


def test_bot_track_playlist_and_preview(tmp_path, monkeypatch, local_media):
    music = tmp_path / 'music'
    monkeypatch.setattr(bot, 'MUSIC_DIR', str(music))
    bot.db.init_db()
    user = bot.db.create_user('yandex_test', role='user', telegram_id=42424242)
    monkeypatch.setattr(bot, 'get_puuk_user', lambda _: {'id': user})
    enqueue = Mock()
    monkeypatch.setattr(bot, 'enqueue_embedding_tasks', enqueue)
    status = AsyncMock()

    async def send(url):
        return await bot.process_download(42, 42, url, status)

    track = asyncio.run(send(TRACK))
    assert track, status.edit_text.call_args
    assert Path(track['filepath']) == music / 'yandex-456.flac'
    batch = asyncio.run(send(PLAYLIST))
    assert batch['reused_tracks'] == 1 and batch['total_tracks'] == 2
    assert local_media.count(TRACK) == 1
    assert sorted(p.name for p in music.iterdir()) == ['yandex-456.flac', 'yandex-789.mp3']
    for item in batch['tracks']:
        assert item['has_cover'] and item['artist'] == 'Singer' and item['album'] == 'Album'
        assert item['title'].startswith('Song ')
        assert ym._duration(item['filepath'], 15) == pytest.approx(15, abs=.1)
    assert asyncio.run(send(ROOT + 'track/999')) is None
    assert 'Сессия' in status.edit_text.call_args.args[0]
    assert enqueue.call_count == 2 and len(list(music.iterdir())) == 2
    for path in music.iterdir():
        track_id = str(uuid.uuid5(uuid.NAMESPACE_URL, path.name))
        assert bot.db.get_track(track_id)['file_path'] == path.name
        assert bool(bot.db.is_favorite(user, track_id)) == (path.suffix == '.flac')


def test_queue_source(tmp_path, local_media):
    _, kind, sources = resolve_link(PLAYLIST)
    assert kind == 'playlist' and sources[0]['slot'] == 'yandex:track:456:1'
    assert resolve_link(ROOT + 'track/456')[2][0]['key'] == sources[0]['key']
    artifact = download_source(sources[1], tmp_path / 'job')
    assert len(artifact['sha256']) == 64 and artifact['artist'] == 'Singer'
    assert Path(artifact['path']).exists()


def test_browser_and_private_errors(monkeypatch, caplog):
    import yt_dlp

    monkeypatch.setenv('YANDEX_MUSIC_COOKIES_FROM_BROWSER', 'chromium')
    client = Mock()
    client.get_info_extractor.return_value = type(
        'FakeIE', (), {'__module__': 'yt_dlp_plugins.extractor.yandex_music_v2'})()
    client.cookiejar = [SimpleNamespace(name='Session_id', domain='.yandex.ru',
                                      value='FAKE', is_expired=lambda: False)]
    client.extract_info.side_effect = RuntimeError('403 not-allowed: PRIVATE')
    from contextlib import nullcontext
    factory = Mock(return_value=nullcontext(client))
    monkeypatch.setattr(yt_dlp, 'YoutubeDL', factory)
    with pytest.raises(ValueError, match='403') as error:
        ym.resolve(PLAYLIST, 10)
    options = factory.call_args.args[0]
    assert options['cookiesfrombrowser'] == ('chromium',) and 'cookiefile' not in options
    options['logger'].warning('signing key PRIVATE')
    assert 'PRIVATE' not in str(error.value) + caplog.text
    client.cookiejar = []
    with pytest.raises(ValueError, match='Session_id'):
        ym.resolve(PLAYLIST, 10)
    client.get_info_extractor.return_value = object()
    with pytest.raises(ValueError, match='yt-dlp-yandex-music'):
        ym.resolve(PLAYLIST, 10)


def test_missing_ffprobe(monkeypatch):
    monkeypatch.setattr(ym.shutil, 'which', lambda tool: tool == 'ffmpeg')
    with pytest.raises(ValueError, match='ffprobe'):
        ym.resolve(PLAYLIST, 10)


def test_plugin_lossless_fallback(tmp_path, monkeypatch):
    import yt_dlp
    from yt_dlp.utils import ExtractorError

    # Let yt-dlp discover plugins before patching the module it actually uses.
    with yt_dlp.YoutubeDL():
        pass
    plugin = pytest.importorskip('yt_dlp_plugins.extractor.yandex_music_v2')
    cookies = tmp_path / 'cookies.txt'
    cookies.write_text('# Netscape HTTP Cookie File\n.yandex.ru\tTRUE\t/\tTRUE\t0\tSession_id\tFAKE\n')
    monkeypatch.setenv('YANDEX_MUSIC_COOKIES', str(cookies))
    monkeypatch.delenv('YANDEX_MUSIC_COOKIES_FROM_BROWSER', raising=False)
    monkeypatch.setattr(yt_dlp.YoutubeDL, 'urlopen', lambda *_: pytest.fail('Unexpected network access'))
    monkeypatch.setattr(yt_dlp.YoutubeDL, 'process_info', lambda *_: None)
    monkeypatch.setattr(plugin, '_get_track_meta', lambda *_: {'title': 'Mock', 'durationMs': 15000})
    streams = Mock(side_effect=[ExtractorError('lossless unavailable'),
                                {'url': 'https://example.invalid/mock.mp3', 'codec': 'mp3'}])
    monkeypatch.setattr(plugin, '_get_download_info', streams)
    assert ym._extract(TRACK, tmp_path)['ext'] == 'mp3'
    assert [call.args[-1] for call in streams.call_args_list] == ['lossless', 'nq']
