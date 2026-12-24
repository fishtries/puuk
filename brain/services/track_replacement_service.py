"""Track audio replacement service: file upload and link download with safe atomic swap."""

import asyncio
from contextlib import closing
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import shutil
import signal
import socket
import stat
import sys
import tempfile
import time
from typing import Any, Dict, Literal, Optional, Tuple
from urllib.parse import parse_qs, urlencode, urljoin, urlsplit, urlunsplit
import uuid

from fastapi import HTTPException, UploadFile
import mutagen
from mutagen.aac import AAC
from mutagen.flac import FLAC
from mutagen.mp3 import MP3
from mutagen.mp4 import MP4
from mutagen.oggopus import OggOpus
from mutagen.oggvorbis import OggVorbis
from mutagen.wave import WAVE
import requests
from services.cover_colors import ColorThief

import db
from config import get_effective_music_dir
from metadata import (
    MetadataPatch,
    clean_cover_bytes,
    mutate_audio_file,
    read_audio_metadata,
    track_mutation_lock,
    validate_safe_path,
    verify_mutated_file,
)
from repositories import delivery
from repositories.artist_credits import hydrate_track_credits
from repositories.base import bump_catalog_version, get_connection
from repositories.share_entities import IdentityNotClaimed, normalize_rel_path, recovery_allowed, replacement_stem
from services.cover_extractor import extract_cover_bytes
from services.delivery_service import observe
from services.embedding_queue_service import publish_import_analysis
from services.track_metadata_service import (
    _is_ip_private,
    check_track_edit_permissions,
    get_music_dir,
    get_track_metadata_details,
    resolve_track_file_path,
)

logger = logging.getLogger("puuk.track_replacement")

MAX_AUDIO_UPLOAD_BYTES = 500 * 1024 * 1024  # 500 MB
LINK_DOWNLOAD_TIMEOUT_SEC = 180
DIRECT_DOWNLOAD_CONNECT_TIMEOUT_SEC = 10
DIRECT_DOWNLOAD_READ_TIMEOUT_SEC = 60
DIRECT_DOWNLOAD_MAX_REDIRECTS = 5

SUPPORTED_AUDIO_SUFFIXES = {".mp3", ".flac", ".m4a", ".mp4", ".ogg", ".opus", ".wav", ".aac"}
MUTABLE_TAG_SUFFIXES = {".mp3", ".flac", ".m4a", ".mp4", ".ogg", ".opus"}
COVER_EMBED_SUFFIXES = {".mp3", ".flac", ".m4a", ".mp4"}

PLATFORM_HOSTS = {
    "youtu.be",
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "open.spotify.com",
    "soundcloud.com",
    "www.soundcloud.com",
    "on.soundcloud.com",
    "vk.com",
    "m.vk.com",
    "vk.ru",
    "vk.cc",
    "music.vk.com",
    "vk.link",
}

MetadataMode = Literal["keep", "from_audio"]


def _http_error(status_code: int, code: str, message: str, headers: Optional[Dict[str, str]] = None) -> HTTPException:
    return HTTPException(status_code=status_code, detail={"code": code, "message": message}, headers=headers)


def _tg_music_bot_dir() -> Path:
    return Path(__file__).resolve().parents[2] / "tg_music_bot"


def _tg_python_executable(bot_dir: Path) -> str:
    venv_python = bot_dir / "venv" / "bin" / "python"
    if venv_python.is_file():
        return str(venv_python)
    return sys.executable


def _is_platform_host(hostname: str) -> bool:
    return hostname.lower() in PLATFORM_HOSTS


def _canonicalize_platform_link(url: str) -> str:
    """Validates and normalizes supported music service links (YouTube, Spotify, SoundCloud, VK)."""
    parsed = urlsplit(url.strip())
    host = (parsed.hostname or "").lower()
    if (
        parsed.scheme not in {"http", "https"}
        or parsed.username
        or parsed.password
        or parsed.port is not None
        or len(url) > 2048
    ):
        raise _http_error(400, "invalid_link", "Укажите корректную HTTP/HTTPS-ссылку.")

    query = parse_qs(parsed.query)
    path = parsed.path.rstrip("/")

    if host in {"youtu.be", "youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"}:
        video = path.lstrip("/") if host == "youtu.be" else query.get("v", [""])[0]
        if not video and path.startswith(("/shorts/", "/live/")):
            video = path.split("/")[-1]
        if re.fullmatch(r"[A-Za-z0-9_-]{11}", video):
            return "https://www.youtube.com/watch?" + urlencode({"v": video})
        if path == "/playlist" and re.fullmatch(r"[A-Za-z0-9_-]+", query.get("list", [""])[0]):
            raise _http_error(
                400,
                "link_not_single_track",
                "Для замены нужна ссылка на один трек, а не на плейлист.",
            )
        raise _http_error(400, "unsupported_link", "Не удалось распознать ссылку на трек YouTube.")

    if host == "open.spotify.com":
        match = re.fullmatch(r"/(?:intl-[a-z-]+/|embed/)?(track|album|playlist)/([A-Za-z0-9]{22})", path)
        if match:
            kind, ident = match.groups()
            if kind != "track":
                raise _http_error(
                    400,
                    "link_not_single_track",
                    "Для замены нужна ссылка на один трек Spotify, а не на альбом или плейлист.",
                )
            return f"https://open.spotify.com/track/{ident}"
        raise _http_error(400, "unsupported_link", "Не удалось распознать ссылку на трек Spotify.")

    if host in {"soundcloud.com", "www.soundcloud.com", "on.soundcloud.com"} and path:
        return urlunsplit(("https", host, path, "", ""))

    if host in {"vk.com", "m.vk.com", "vk.ru", "vk.cc", "music.vk.com", "vk.link"} and path:
        if re.fullmatch(r"/audio_playlist(-?\d+_\d+(?:_[0-9a-fA-F]+)?)", path) or "/playlist/" in path or "/album/" in path:
            raise _http_error(
                400,
                "link_not_single_track",
                "Для замены нужна ссылка на один трек VK Музыки, а не на альбом или плейлист.",
            )
        return urlunsplit(("https", host, path, parsed.query, ""))

    raise _http_error(
        400,
        "unsupported_link",
        "Пришлите ссылку на трек YouTube, SoundCloud, Spotify, VK Музыки или прямой аудиофайл.",
    )


def validate_and_identify_audio(file_path: str) -> Tuple[str, Any]:
    """Detects real audio container via mutagen and ensures non-zero duration."""
    try:
        audio = mutagen.File(file_path)
    except Exception:
        audio = None

    container_map = (
        (MP3, ".mp3"),
        (FLAC, ".flac"),
        (MP4, ".m4a"),
        (OggVorbis, ".ogg"),
        (OggOpus, ".opus"),
        (WAVE, ".wav"),
        (AAC, ".aac"),
    )
    detected_ext: Optional[str] = None
    for cls, ext in container_map:
        if isinstance(audio, cls):
            detected_ext = ext
            break

    length = float(getattr(getattr(audio, "info", None), "length", 0.0) or 0.0)
    if not detected_ext or length <= 0:
        raise _http_error(
            400,
            "invalid_audio",
            "Файл не является поддерживаемым аудиофайлом (MP3, FLAC, M4A, OGG, Opus, WAV, AAC).",
        )

    meta = read_audio_metadata(file_path)
    return detected_ext, meta


async def stage_uploaded_audio(upload_file: UploadFile, staging_dir: Path) -> Tuple[Path, str, str]:
    """Streams uploaded file to staging_dir, validates size & audio container, returns (path, sha256, ext)."""
    orig_suffix = Path(upload_file.filename or "audio").suffix.lower()
    if orig_suffix not in SUPPORTED_AUDIO_SUFFIXES:
        orig_suffix = ".bin"

    raw_path = staging_dir / f"upload{orig_suffix}"
    hasher = hashlib.sha256()
    total_bytes = 0

    try:
        with raw_path.open("wb") as out:
            while True:
                chunk = await upload_file.read(1024 * 1024)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > MAX_AUDIO_UPLOAD_BYTES:
                    raise _http_error(
                        413,
                        "entity_too_large",
                        f"Размер аудиофайла превышает лимит {MAX_AUDIO_UPLOAD_BYTES // (1024 * 1024)} МБ.",
                    )
                hasher.update(chunk)
                out.write(chunk)
    finally:
        await upload_file.close()

    if total_bytes == 0:
        raise _http_error(400, "empty_file", "Передан пустой аудиофайл.")

    detected_ext, _ = await asyncio.to_thread(validate_and_identify_audio, str(raw_path))
    if raw_path.suffix.lower() != detected_ext:
        final_path = raw_path.with_name(f"upload{detected_ext}")
        raw_path.replace(final_path)
    else:
        final_path = raw_path
    return final_path, hasher.hexdigest(), detected_ext


async def _run_import_sources_child(
    action: str,
    directory: Path,
    payload: Dict[str, Any],
    timeout_sec: int = LINK_DOWNLOAD_TIMEOUT_SEC,
) -> Any:
    """Executes tg_music_bot/import_sources.py in a killable child process."""
    bot_dir = _tg_music_bot_dir()
    script_path = bot_dir / "import_sources.py"
    if not script_path.is_file():
        raise _http_error(
            501,
            "link_downloader_unavailable",
            "Загрузка по ссылке с музыкальных площадок недоступна на сервере.",
        )

    directory.mkdir(parents=True, exist_ok=True)
    request_path = directory / "request.json"
    result_path = directory / "result.json"
    log_path = directory / "worker.log"
    request_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")

    brain_dir = Path(__file__).resolve().parents[1]
    env = os.environ.copy()
    existing_pp = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = os.pathsep.join(p for p in (str(bot_dir), str(brain_dir), existing_pp) if p)

    cmd = [
        _tg_python_executable(bot_dir),
        str(script_path),
        action,
        str(directory),
        str(request_path),
        str(result_path),
    ]

    process: Optional[asyncio.subprocess.Process] = None
    try:
        with log_path.open("wb") as log_file:
            process = await asyncio.create_subprocess_exec(
                *cmd,
                cwd=str(bot_dir),
                env=env,
                stdout=log_file,
                stderr=asyncio.subprocess.STDOUT,
                start_new_session=True,
            )
            async with asyncio.timeout(timeout_sec):
                await process.wait()
    except TimeoutError:
        if process is not None and process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await process.wait()
        raise _http_error(504, "download_timeout", "Превышено время ожидания загрузки по ссылке.") from None
    except asyncio.CancelledError:
        if process is not None and process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            await process.wait()
        raise

    if process.returncode != 0 or not result_path.is_file():
        detail = ""
        if log_path.is_file():
            detail = log_path.read_text(encoding="utf-8", errors="replace")[-1000:]
        logger.warning("track replacement import_sources failed rc=%s detail=%s", process.returncode, detail)
        raise _http_error(502, "download_failed", "Не удалось загрузить трек по ссылке.")

    data = json.loads(result_path.read_text(encoding="utf-8"))
    if "error" in data:
        status_code = 502 if data.get("temporary") else 400
        code = "download_temporary_error" if data.get("temporary") else "download_rejected"
        raise _http_error(status_code, code, str(data["error"]))
    return data["data"]


def _validate_ssrf_url(url: str) -> str:
    parsed = urlsplit(url.strip())
    if parsed.scheme not in ("http", "https"):
        raise _http_error(400, "invalid_link", "Разрешены только HTTP и HTTPS ссылки.")
    if parsed.username or parsed.password or not parsed.hostname or len(url) > 2048:
        raise _http_error(400, "invalid_link", "Некорректный формат ссылки.")
    try:
        addr_infos = socket.getaddrinfo(parsed.hostname, None)
    except socket.gaierror as exc:
        raise _http_error(400, "invalid_link", f"Не удалось разрешить адрес ссылки: {exc}") from None
    if not addr_infos:
        raise _http_error(400, "invalid_link", "Не удалось определить IP-адрес ссылки.")
    for info in addr_infos:
        ip = info[4][0]
        if _is_ip_private(ip):
            raise _http_error(400, "forbidden_link", "Доступ к локальным и приватным сетевым адресам запрещён.")
    return url.strip()


def _download_direct_audio_url_safe(url: str, staging_dir: Path) -> Path:
    """Downloads a direct HTTP(S) audio file with SSRF protection on every redirect hop."""
    current_url = _validate_ssrf_url(url)
    response: Optional[requests.Response] = None

    for _ in range(DIRECT_DOWNLOAD_MAX_REDIRECTS + 1):
        resp = requests.get(
            current_url,
            stream=True,
            timeout=(DIRECT_DOWNLOAD_CONNECT_TIMEOUT_SEC, DIRECT_DOWNLOAD_READ_TIMEOUT_SEC),
            headers={"User-Agent": "PuukMusic/1.0 (AudioFetcher)"},
            allow_redirects=False,
        )
        if resp.is_redirect or resp.is_permanent_redirect or (300 <= resp.status_code < 400 and resp.headers.get("Location")):
            location = resp.headers.get("Location")
            resp.close()
            if not location:
                raise _http_error(400, "download_failed", "Некорректное перенаправление по ссылке.")
            current_url = _validate_ssrf_url(urljoin(current_url, location))
            continue
        response = resp
        break

    if response is None:
        raise _http_error(400, "download_failed", "Слишком много перенаправлений при загрузке файла.")

    try:
        response.raise_for_status()
        cl = response.headers.get("Content-Length")
        if cl:
            try:
                if int(cl) > MAX_AUDIO_UPLOAD_BYTES:
                    raise _http_error(413, "entity_too_large", "Файл по ссылке превышает максимально допустимый размер.")
            except ValueError:
                pass

        dest = staging_dir / "direct.bin"
        total = 0
        with dest.open("wb") as out:
            for chunk in response.iter_content(chunk_size=1024 * 1024):
                if not chunk:
                    continue
                total += len(chunk)
                if total > MAX_AUDIO_UPLOAD_BYTES:
                    raise _http_error(413, "entity_too_large", "Файл по ссылке превышает максимально допустимый размер.")
                out.write(chunk)
        if total == 0:
            raise _http_error(400, "empty_file", "По ссылке получен пустой файл.")
        return dest
    except HTTPException:
        raise
    except requests.RequestException as exc:
        raise _http_error(502, "download_failed", f"Не удалось скачать файл по ссылке: {exc}") from None
    finally:
        response.close()


async def stage_audio_from_link(url: str, staging_dir: Path) -> Tuple[Path, str, str]:
    """Downloads audio from a supported music service link or direct audio URL."""
    cleaned = (url or "").strip()
    if not cleaned:
        raise _http_error(400, "invalid_link", "Укажите ссылку на трек.")

    parsed = urlsplit(cleaned)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise _http_error(400, "invalid_link", "Укажите корректную HTTP или HTTPS ссылку.")

    if _is_platform_host(parsed.hostname):
        canonical = _canonicalize_platform_link(cleaned)
        _, kind, sources = await _run_import_sources_child("link", staging_dir / "resolve", {"url": canonical})
        if kind != "track" or len(sources) != 1:
            raise _http_error(
                400,
                "link_not_single_track",
                "Для замены нужна ссылка на один трек, а не на альбом или плейлист.",
            )
        source = sources[0]
        if source.get("type") == "unavailable":
            raise _http_error(400, "download_rejected", "Площадка пометила эту запись недоступной.")
        artifact = await _run_import_sources_child("audio", staging_dir / "download", source)
        downloaded_path = Path(artifact["path"])
        if not downloaded_path.is_file():
            raise _http_error(502, "download_failed", "Не удалось сохранить скачанный аудиофайл.")
    else:
        downloaded_path = await asyncio.to_thread(_download_direct_audio_url_safe, cleaned, staging_dir)

    detected_ext, _ = await asyncio.to_thread(validate_and_identify_audio, str(downloaded_path))
    if downloaded_path.suffix.lower() != detected_ext:
        normalized_path = downloaded_path.with_name(f"staged{detected_ext}")
        downloaded_path.replace(normalized_path)
    else:
        normalized_path = downloaded_path

    digest = await asyncio.to_thread(_sha256_file, normalized_path)
    return normalized_path, digest, detected_ext


def _sha256_file(path, expected_stat=None) -> Optional[str]:
    """Do not certify a file that was swapped or edited while we read it."""
    h = hashlib.sha256()
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as handle:
        before = os.fstat(handle.fileno())
        if not stat.S_ISREG(before.st_mode):
            return None
        expected = delivery.fingerprint(expected_stat or before)
        if delivery.fingerprint(before) != expected:
            return None
        while chunk := handle.read(1024 * 1024):
            h.update(chunk)
        if delivery.fingerprint(os.fstat(handle.fileno())) != expected:
            return None
    if delivery.fingerprint(os.lstat(path)) != expected:
        return None
    return h.hexdigest()


def _dominant_hex_from_bytes(image_bytes: bytes) -> Optional[str]:
    try:
        with tempfile.NamedTemporaryFile(suffix=".img", delete=True) as tmp:
            tmp.write(image_bytes)
            tmp.flush()
            thief = ColorThief(tmp.name)
            dom = thief.get_color(quality=1)
            return "#%02x%02x%02x" % dom
    except Exception:
        return None


def _prepare_preserved_file(
    staged_path: Path,
    detected_ext: str,
    db_track: Dict[str, Any],
    hydrated: Dict[str, Any],
    old_abs_path: Optional[str],
    staging_dir: Path,
) -> Tuple[Path, Optional[Tuple[bytes, str]]]:
    """
    Copies existing Puuk tags/cover onto staged_path when metadata_mode == 'keep'.
    Returns (prepared_path, fallback_import_cover) where fallback_import_cover is used
    if the target container cannot embed artwork directly (e.g. .ogg/.opus/.wav).
    """
    existing_cover: Optional[Tuple[bytes, str]] = None
    with closing(get_connection()) as conn:
        row = conn.execute("SELECT image, mime FROM telegram_track_covers WHERE track_id=?", (db_track["id"],)).fetchone()
        has_import_cover = row is not None
    if not has_import_cover and old_abs_path and os.path.isfile(old_abs_path):
        try:
            raw_cover, raw_mime = extract_cover_bytes(old_abs_path)
            if raw_cover:
                existing_cover = clean_cover_bytes(raw_cover)
        except Exception:
            existing_cover = None

    if detected_ext not in MUTABLE_TAG_SUFFIXES:
        return staged_path, existing_cover

    album_title = ""
    if db_track.get("album_id"):
        alb = db.get_album(db_track["album_id"])
        if alb and alb.get("title"):
            album_title = alb["title"]

    fields_set = {
        "title",
        "artist",
        "album",
        "album_artist",
        "year",
        "genre",
        "track_number",
        "disc_number",
        "comment",
        "lyrics",
    }
    cover_action = "keep"
    cover_bytes = None
    cover_mime = None
    fallback_cover = None
    if existing_cover:
        if detected_ext in COVER_EMBED_SUFFIXES:
            cover_action = "replace"
            cover_bytes, cover_mime = existing_cover
        else:
            fallback_cover = existing_cover

    patch = MetadataPatch(
        fields_set=fields_set,
        title=db_track.get("title") or hydrated.get("title") or "",
        artist=hydrated.get("artist") or db_track.get("artist") or "",
        album=album_title,
        album_artist=hydrated.get("album_artist") or db_track.get("album_artist"),
        year=str(db_track["year"]).strip() if db_track.get("year") else None,
        genre=db_track.get("genre"),
        track_number=db_track.get("track_number"),
        disc_number=db_track.get("disc_number"),
        comment=db_track.get("comment"),
        lyrics=db_track.get("lyrics"),
        cover_action=cover_action,
        cover_bytes=cover_bytes,
        cover_mime=cover_mime,
    )

    prepared = staging_dir / f"prepared{detected_ext}"
    shutil.copy2(staged_path, prepared)
    try:
        mutate_audio_file(str(prepared), patch)
        verify_mutated_file(str(prepared), patch)
        return prepared, fallback_cover
    except Exception as exc:
        logger.warning("Could not embed preserved tags into %s (%s); keeping SQLite metadata", detected_ext, exc)
        prepared.unlink(missing_ok=True)
        return staged_path, existing_cover


def _path_in_use(conn, rel_path: str, root: str) -> bool:
    return bool(conn.execute(
        """SELECT 1 FROM track_path_claims WHERE rel_path=?
           UNION ALL SELECT 1 FROM tracks WHERE file_path IN (?,?) LIMIT 1""",
        (rel_path, rel_path, os.path.join(root, rel_path)),
    ).fetchone())


def _choose_target_rel_path(conn, track_id, old_rel_path, root, checksum, new_ext):
    """Never overwrite the live file, even for an upgrade in the same format."""
    def available(rel_path):
        path = os.path.join(root, rel_path)
        return (
            len(os.fsencode(os.path.basename(path))) <= 255
            and os.path.realpath(path) == path
            and not os.path.lexists(path)
            and not _path_in_use(conn, rel_path, root)
            and not conn.execute(
                "SELECT 1 FROM retired_import_paths WHERE rel_path=? AND track_id<>?",
                (rel_path, track_id),
            ).fetchone()
            and not conn.execute(
                "SELECT 1 FROM track_replacement_cleanup WHERE rel_path=?", (rel_path,)
            ).fetchone()
        )

    stem = None
    if not old_rel_path.startswith("telegram/"):
        stem = replacement_stem(conn, track_id, old_rel_path)
        for candidate in (stem + new_ext, f"{stem}.puuk-{checksum[:12]}{new_ext}"):
            if available(candidate):
                return candidate, os.path.basename(stem)

    base = f"telegram/{checksum[:2]}/{checksum}"
    for candidate in (base + new_ext, f"{base}-{uuid.uuid4().hex[:8]}{new_ext}"):
        if available(candidate):
            return candidate, os.path.basename(stem) if stem else None
    raise _http_error(409, "replacement_path_busy", "Путь к новому файлу уже занят.")


def _sync_directory(directory):
    fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _reserve_cleanup(conn, track_id, rel_path, st, checksum, *, staged=False):
    # The staging link changes ctime twice. A retired original has no such
    # exception. Both require a byte-for-byte match after detaching the name.
    identity = delivery.fingerprint(st)
    reservation = json.dumps({
        "token": uuid.uuid4().hex,
        "identity": identity[:4] if staged else identity,
        "sha256": checksum,
    }, separators=(",", ":"))
    conn.execute(
        "INSERT INTO track_replacement_cleanup(rel_path, track_id, fingerprint) VALUES (?,?,?)",
        (rel_path, track_id, reservation),
    )


def _install_replacement(source_path, root, track_id, rel_path, checksum):
    """Reserve the exact inode before making it visible to other processes."""
    target = validate_safe_path(rel_path, root)
    if target != os.path.join(root, rel_path):
        raise _http_error(409, "replacement_path_busy", "Путь к новому файлу изменился.")
    parent = os.path.dirname(target)
    os.makedirs(parent, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=parent, prefix=".replace-", suffix=".tmp") as staged:
        shutil.copy2(source_path, staged.name)
        os.fsync(staged.fileno())
        staged_stat = os.fstat(staged.fileno())
        with delivery.transaction(time.monotonic() + 0.5) as conn:
            if _path_in_use(conn, rel_path, root):
                raise _http_error(409, "replacement_path_busy", "Путь к новому файлу уже занят.")
            _reserve_cleanup(conn, track_id, rel_path, staged_stat, checksum, staged=True)
        # link is atomic and cannot replace a file created since path selection.
        os.link(staged.name, target)
    installed = os.lstat(target)
    if delivery.fingerprint(installed)[:4] != delivery.fingerprint(staged_stat)[:4]:
        raise _http_error(409, "replacement_conflict", "Файл изменился во время замены.")
    _sync_directory(parent)
    return target, installed


def _remove_reserved_file(root, rel_path, reservation):
    """Detach a reserved name, then verify the actual contents outside SQLite."""
    path = validate_safe_path(rel_path, root)
    if path != os.path.join(root, rel_path):
        return False
    try:
        record = json.loads(reservation)
        token, expected, checksum = record["token"], record["identity"], record["sha256"]
        if (not re.fullmatch("[0-9a-f]{32}", token) or len(expected) not in (4, 5)
                or not re.fullmatch("[0-9a-f]{64}", checksum)):
            return False
    except (ValueError, KeyError, TypeError):
        # Pre-upgrade rows lack a content identity. Never delete by inode alone.
        return not os.path.lexists(path)

    parent = os.path.dirname(path)
    detached = os.path.join(parent, ".puuk-retired-" + token)
    with delivery.transaction(time.monotonic() + .5) as conn:
        if _path_in_use(conn, rel_path, root):
            return False
        if not os.path.lexists(detached):
            try:
                current = os.lstat(path)
            except FileNotFoundError:
                return True
            if delivery.fingerprint(current)[:len(expected)] != expected:
                return False
            os.rename(path, detached)
            _sync_directory(parent)

    # Rename changes ctime. The original path may have been swapped just
    # before rename, or an interrupted cleanup may have left a changed file.
    moved = os.lstat(detached)
    if (delivery.fingerprint(moved)[:4] != expected[:4]
            or _sha256_file(detached, moved) != checksum):
        try:
            os.link(detached, path, follow_symlinks=False)
        except FileExistsError:
            return False
        _sync_directory(parent)
        if os.path.samestat(os.lstat(path), os.lstat(detached)):
            os.unlink(detached)
            _sync_directory(parent)
        return False
    os.remove(detached)
    _sync_directory(parent)
    return not os.path.lexists(path)


def _cleanup_replacements(track_id, root):
    """Caller owns the track lock. A reservation excludes scans until cleanup."""
    try:
        with closing(get_connection()) as conn:
            pending = conn.execute(
                "SELECT rel_path, fingerprint FROM track_replacement_cleanup WHERE track_id=?",
                (track_id,),
            ).fetchall()
        for rel_path, expected in pending:
            if not _remove_reserved_file(root, rel_path, expected):
                logger.warning("Replacement cleanup blocked for track %s", track_id)
                continue
            with delivery.transaction(time.monotonic() + .5) as conn:
                conn.execute(
                    "DELETE FROM track_replacement_cleanup WHERE rel_path=? AND track_id=? AND fingerprint=?",
                    (rel_path, track_id, expected),
                )
    except Exception:
        # The durable reservation still blocks scans. A restart can retry safely.
        logger.exception("Deferred audio replacement cleanup for %s", track_id)


def reconcile_replacements():
    """Retry interrupted file cleanup without touching committed metadata."""
    root = get_music_dir()
    with closing(get_connection()) as conn:
        pending = conn.execute("SELECT DISTINCT track_id FROM track_replacement_cleanup").fetchall()
    for (track_id,) in pending:
        try:
            with track_mutation_lock(track_id, root, time.monotonic() + 0.5):
                _cleanup_replacements(track_id, root)
        except TimeoutError:
            logger.warning("Audio replacement still busy for %s", track_id)


def _switch_replacement_path(conn, db_track, root, old_rel, old_stat, old_checksum, new_rel, staged_stat):
    """Transfer ownership and the cleanup reservation in the same transaction."""
    track_id = db_track["id"]
    current = db.get_track(track_id, conn=conn)
    if (not current or not recovery_allowed(track_id, conn=conn)
            or any(current.get(field) != db_track.get(field)
                           for field in ("file_path", "file_size", "file_mtime_ns", "added_by_user_id"))
            or _path_in_use(conn, new_rel, root)
            or delivery.fingerprint(os.lstat(os.path.join(root, new_rel))) != delivery.fingerprint(staged_stat)):
        raise _http_error(409, "replacement_conflict", "Трек изменился во время замены.")
    delivery.reserve_retirement(conn, track_id)
    changed = conn.execute(
        "UPDATE track_path_claims SET rel_path=? WHERE track_id=? AND rel_path=?",
        (new_rel, track_id, old_rel),
    )
    if changed.rowcount != 1:
        # Legacy rows may predate path claims. Create the claim only after the
        # conflict check above, keeping the same permanent track identity.
        if conn.execute(
            "SELECT 1 FROM track_path_claims WHERE track_id=?", (track_id,)
        ).fetchone() is not None:
            raise _http_error(409, "replacement_conflict", "Путь трека изменился во время замены.")
        conn.execute(
            "INSERT INTO track_path_claims(rel_path,track_id) VALUES (?,?)",
            (new_rel, track_id),
        )
    conn.execute("UPDATE tracks SET file_path=? WHERE id=?", (new_rel, track_id))
    conn.execute("DELETE FROM retired_import_paths WHERE rel_path=? AND track_id=?", (new_rel, track_id))
    conn.execute("DELETE FROM track_replacement_cleanup WHERE rel_path=? AND track_id=?", (new_rel, track_id))
    if not _path_in_use(conn, old_rel, root):
        conn.execute("INSERT INTO retired_import_paths VALUES (?,?)", (old_rel, track_id))
        if old_stat:
            _reserve_cleanup(conn, track_id, old_rel, old_stat, old_checksum)
    conn.execute(
        "INSERT INTO track_mutation_journal(track_id,status,old_size,old_mtime_ns) VALUES (?,'committed',?,?)",
        (track_id, old_stat.st_size if old_stat else None, old_stat.st_mtime_ns if old_stat else None),
    )
    delivery.enqueue(track_id, conn=conn, retry_failed=True)


def _resolve_album_for_replace(db_track: Dict[str, Any], meta, conn) -> Optional[int]:
    from repositories.albums import normalize_text

    if not meta.album:
        return db_track.get("album_id")
    existing = db.get_album(db_track.get("album_id")) if db_track.get("album_id") else None
    observed_artist = getattr(meta, "album_artist", None)
    if (
        existing
        and normalize_text(meta.album) == normalize_text(existing["title"])
        and (not observed_artist or normalize_text(observed_artist) == normalize_text(existing.get("album_artist")))
    ):
        return existing["id"]
    return db.resolve_album(meta.album, album_artist=observed_artist, year=meta.year, conn=conn)


def _commit_track_replacement(
    track_id: str,
    db_track: Dict[str, Any],
    staged_path: Path,
    detected_ext: str,
    metadata_mode: MetadataMode,
    current_user: Dict[str, Any],
    base_url: str,
    staging_dir: Path,
) -> Dict[str, Any]:
    """Commits the staged replacement audio file atomically under track_mutation_lock."""
    effective_dir = get_music_dir()
    old_abs_path: Optional[str] = None
    try:
        old_abs_path, _ = resolve_track_file_path(db_track)
    except HTTPException:
        old_abs_path = None

    hydrated = hydrate_track_credits([db_track])[0]
    fallback_import_cover: Optional[Tuple[bytes, str]] = None
    prepared_path = staged_path
    had_old_cover = False
    if metadata_mode == "keep":
        with closing(get_connection()) as conn:
            has_import_cover = conn.execute(
                "SELECT 1 FROM telegram_track_covers WHERE track_id=?", (track_id,)
            ).fetchone() is not None
        if has_import_cover:
            had_old_cover = True
        elif old_abs_path and os.path.isfile(old_abs_path):
            try:
                had_old_cover = bool(extract_cover_bytes(old_abs_path)[0])
            except Exception:
                had_old_cover = False
        prepared_path, fallback_import_cover = _prepare_preserved_file(
            staged_path, detected_ext, db_track, hydrated, old_abs_path, staging_dir
        )

    final_checksum = _sha256_file(prepared_path)
    if not final_checksum:
        raise _http_error(409, "replacement_conflict", "Файл изменился во время замены.")
    try:
        old_rel_path = normalize_rel_path(db_track.get("file_path"))
    except IdentityNotClaimed:
        raise _http_error(409, "replacement_conflict", "Не удалось подтвердить путь трека.") from None

    with track_mutation_lock(track_id, effective_dir):
        # A basename or Qdrant fallback is not proof of ownership of the old file.
        old_stat = old_checksum = None
        if old_abs_path == os.path.join(effective_dir, old_rel_path) and os.path.isfile(old_abs_path):
            old_stat = os.lstat(old_abs_path)
            version = delivery.ready_version(track_id, old_stat)
            old_checksum = version and version["content_version"] or _sha256_file(old_abs_path, old_stat)
            if not old_checksum:
                raise _http_error(409, "replacement_conflict", "Файл изменился во время замены.")
        try:
            with closing(get_connection()) as conn:
                new_rel_path, fallback_title = _choose_target_rel_path(
                    conn, track_id, old_rel_path, effective_dir, final_checksum, detected_ext
                )
            new_abs_path, staged_stat = _install_replacement(
                prepared_path, effective_dir, track_id, new_rel_path, final_checksum
            )
            actual_meta = read_audio_metadata(new_abs_path)
            if getattr(actual_meta, "title_from_filename", False):
                actual_meta.title = fallback_title or db_track.get("title") or actual_meta.title
            actual_meta.file_size = staged_stat.st_size
            actual_meta.file_mtime_ns = staged_stat.st_mtime_ns

            with delivery.transaction() as conn:
                _switch_replacement_path(
                    conn, db_track, effective_dir, old_rel_path, old_stat, old_checksum, new_rel_path, staged_stat
                )

                if metadata_mode == "from_audio":
                    album_id = _resolve_album_for_replace(db_track, actual_meta, conn)
                    db.update_track_metadata_from_audio(
                        track_id=track_id,
                        meta=actual_meta,
                        album_id=album_id,
                        lyrics=actual_meta.lyrics,
                        cover_version_inc=True,
                        clear_import_cover=True,
                        conn=conn,
                    )
                    new_cover, _ = extract_cover_bytes(new_abs_path)
                    cover_color = _dominant_hex_from_bytes(new_cover) if new_cover else None
                    conn.execute("UPDATE tracks SET cover_color=? WHERE id=?", (cover_color, track_id))
                else:
                    conn.execute(
                        """UPDATE tracks
                        SET duration = COALESCE(?, duration),
                            bitrate = ?,
                            sample_rate = ?,
                            channels = ?,
                            format = ?,
                            file_size = ?,
                            file_mtime_ns = ?
                        WHERE id = ?""",
                        (
                            actual_meta.duration if actual_meta.duration > 0 else None,
                            actual_meta.bitrate,
                            actual_meta.sample_rate,
                            actual_meta.channels,
                            actual_meta.format or detected_ext.lstrip("."),
                            actual_meta.file_size,
                            actual_meta.file_mtime_ns,
                            track_id,
                        ),
                    )
                    if fallback_import_cover:
                        img_bytes, img_mime = fallback_import_cover
                        conn.execute(
                            """INSERT INTO telegram_track_covers(track_id, image, mime) VALUES (?,?,?)
                            ON CONFLICT(track_id) DO UPDATE SET image=excluded.image, mime=excluded.mime""",
                            (track_id, img_bytes, img_mime),
                        )
                    elif not had_old_cover:
                        new_cover, _ = extract_cover_bytes(new_abs_path)
                        if new_cover:
                            cover_color = _dominant_hex_from_bytes(new_cover)
                            conn.execute(
                                "UPDATE tracks SET cover_version=COALESCE(cover_version,0)+1, cover_color=COALESCE(?, cover_color) WHERE id=?",
                                (cover_color, track_id),
                            )

                conn.execute(
                    """UPDATE tracks
                    SET loudness_status='pending',
                        loudness_lufs=NULL,
                        true_peak_db=NULL,
                        normalization_gain_db=NULL,
                        loudness_analysis_version=NULL,
                        loudness_file_size=NULL,
                        loudness_file_mtime_ns=NULL,
                        loudness_error=NULL,
                        loudness_retry_count=0,
                        auto_genres=NULL,
                        auto_genre_status=NULL,
                        auto_genre_updated_at=NULL,
                        auto_genre_sync_pending=0,
                        audio_review_blocked=0
                    WHERE id=?""",
                    (track_id,),
                )
                conn.execute("DELETE FROM track_word_lyrics WHERE track_id=?", (track_id,))

                revision = f"{actual_meta.file_size}:{actual_meta.file_mtime_ns}"
                conn.execute(
                    """INSERT INTO telegram_import_analysis(track_id, revision, refresh) VALUES (?,?,1)
                    ON CONFLICT(track_id) DO UPDATE SET revision=excluded.revision,
                    refresh=MAX(telegram_import_analysis.refresh, excluded.refresh)""",
                    (track_id, revision),
                )
                bump_catalog_version(conn)

        except HTTPException:
            raise
        except TimeoutError:
            raise _http_error(503, "delivery_busy", "Delivery busy", headers={"Retry-After": "1"}) from None
        except FileExistsError:
            raise _http_error(409, "replacement_path_busy", "Путь к новому файлу уже занят.") from None
        except Exception as exc:
            raise _http_error(500, "replace_failed", f"Не удалось заменить аудиофайл трека: {exc}") from None
        finally:
            _cleanup_replacements(track_id, effective_dir)

        # Version preparation was already queued in the catalog transaction.
        try:
            observe(track_id, new_abs_path, retry_failed=True)
        except Exception:
            logger.exception("Deferred delivery observation after replacing %s", track_id)

    try:
        publish_import_analysis(get_effective_music_dir())
    except Exception as exc:
        logger.debug("Deferred Qdrant analysis refresh for %s: %s", track_id, exc)

    return get_track_metadata_details(track_id, current_user, base_url)


async def replace_track_audio(
    track_id: str,
    current_user: Dict[str, Any],
    base_url: str = "",
    *,
    upload_file: Optional[UploadFile] = None,
    url: Optional[str] = None,
    metadata_mode: MetadataMode = "keep",
) -> Dict[str, Any]:
    """Replaces the audio file for an existing track using either an uploaded file or a URL."""
    has_file = upload_file is not None
    has_url = bool(url and url.strip())
    if has_file == has_url:
        raise _http_error(
            400,
            "invalid_replace_source",
            "Укажите ровно один источник замены: аудиофайл или ссылку.",
        )
    if metadata_mode not in ("keep", "from_audio"):
        raise _http_error(400, "invalid_metadata_mode", "Неверный режим метаданных.")

    db_track = db.get_track(track_id)
    if not db_track:
        from services.media_locations import ensure_track_in_db

        db_track = ensure_track_in_db(track_id)
    if not db_track:
        raise _http_error(404, "track_not_found", "Трек не найден.")

    check_track_edit_permissions(db_track, current_user)
    if not recovery_allowed(track_id):
        raise _http_error(409, "replacement_conflict", "Не удалось подтвердить путь трека.")

    effective_dir = get_music_dir()
    temp_root = os.path.join(effective_dir, ".tmp_mutations")
    os.makedirs(temp_root, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="replace-", dir=temp_root) as tmp_dir:
        staging_dir = Path(tmp_dir)
        if upload_file is not None:
            staged_path, _, detected_ext = await stage_uploaded_audio(upload_file, staging_dir)
        else:
            staged_path, _, detected_ext = await stage_audio_from_link(url or "", staging_dir)

        return await asyncio.to_thread(
            _commit_track_replacement,
            track_id,
            db_track,
            staged_path,
            detected_ext,
            metadata_mode,
            current_user,
            base_url,
            staging_dir,
        )
