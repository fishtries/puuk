"""
Track Metadata Application Service
Coordinates authentication, authorization, SSRF-safe downloads,
two-tier locking, safe file replacement, and SQLite synchronization.
"""

import base64
import io
import ipaddress
import json
import os
import re
import socket
from contextlib import closing
from functools import lru_cache
from urllib.parse import urlparse
from typing import Optional, Dict, Any, Tuple
import requests
from fastapi import HTTPException, status
from services.cover_colors import ColorThief

import db
from repositories import share_entities
from repositories.base import read_connection
from metadata import (
    AudioMetadata,
    MetadataPatch,
    read_audio_metadata,
    clean_cover_bytes,
    validate_safe_path,
    track_mutation_lock,
    safe_replace_audio_file,
    MAX_COVER_SIZE_BYTES,
)

MUSIC_DIR = os.getenv("MUSIC_DIR", "/mnt/data/projects/puuk/music")


def get_music_dir() -> str:
    path = os.getenv("MUSIC_DIR", "/mnt/data/projects/puuk/music")
    if not os.path.exists(path):
        local_fallback = os.path.join(os.path.dirname(os.path.dirname(__file__)), "temp_audio")
        if os.path.exists(local_fallback):
            return os.path.realpath(local_fallback)
        os.makedirs(path, exist_ok=True)
    return os.path.realpath(path)


def resolve_track_file_path(db_track: Dict[str, Any]) -> Tuple[str, str]:
    """
    Returns (abs_path, effective_music_dir).
    Validates against Path Traversal using commonpath().
    """
    rel_path = db_track.get("file_path", "")
    if not rel_path:
        raise HTTPException(status_code=404, detail="Track has no file_path recorded")

    effective_dir = get_music_dir()
    
    # 1. Try direct relative or safe absolute path inside effective_dir
    try:
        candidate = validate_safe_path(rel_path, effective_dir)
        if os.path.exists(candidate):
            return candidate, effective_dir
    except (PermissionError, ValueError):
        pass

    # 2. Try stripping redundant "music/" prefix if path was saved as music/...
    if rel_path.startswith("music/") or rel_path.startswith("./music/"):
        stripped = rel_path.split("music/", 1)[1]
        try:
            cand_stripped = validate_safe_path(stripped, effective_dir)
            if os.path.exists(cand_stripped):
                return cand_stripped, effective_dir
        except (PermissionError, ValueError):
            pass

    # 3. Try basename inside effective_dir
    basename = os.path.basename(rel_path)
    try:
        candidate_base = validate_safe_path(basename, effective_dir)
        if os.path.exists(candidate_base):
            return candidate_base, effective_dir
    except (PermissionError, ValueError):
        pass

    # 4. Check strict candidates / Qdrant fallback
    from services.media_locations import locate_track_file_strict_candidates
    fb_path = locate_track_file_strict_candidates(rel_path, db_track.get("id", ""))
    if fb_path and os.path.exists(fb_path):
        try:
            cand_fb = validate_safe_path(fb_path, effective_dir)
            if os.path.exists(cand_fb):
                return cand_fb, effective_dir
        except (PermissionError, ValueError):
            pass

    # 5. Check local temp_audio fallback
    temp_audio_dir = os.path.realpath(os.path.join(os.path.dirname(os.path.dirname(__file__)), "temp_audio"))
    if os.path.exists(temp_audio_dir):
        try:
            candidate_temp = validate_safe_path(basename, temp_audio_dir)
            if os.path.exists(candidate_temp):
                return candidate_temp, temp_audio_dir
        except Exception:
            pass

    raise HTTPException(status_code=404, detail="Audio file not found on server storage")


def check_track_edit_permissions(db_track: Dict[str, Any], current_user: Dict[str, Any]):
    """
    RBAC:
    - If added_by_user_id IS NULL: only role == 'admin' can edit.
    - If added_by_user_id IS NOT NULL: role == 'admin' OR added_by == user.id.
    """
    user_role = current_user.get("role")
    user_id = current_user.get("id")
    added_by = db_track.get("added_by_user_id")

    if user_role == "admin":
        return

    if added_by is None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Недостаточно прав. Системные треки библиотеки может редактировать только администратор."
        )

    if added_by != user_id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Недостаточно прав. Вы можете редактировать метаданные только тех треков, которые добавили сами."
        )


def _is_ip_private(ip_str: str) -> bool:
    try:
        ip = ipaddress.ip_address(ip_str)
        return (
            ip.is_private
            or ip.is_loopback
            or ip.is_link_local
            or ip.is_reserved
            or ip.is_multicast
            or str(ip) in ("0.0.0.0", "::")
        )
    except ValueError:
        return True


def fetch_cover_from_url_safe(url: str) -> bytes:
    """
    Downloads image from external URL with strict SSRF protection:
    - http/https only
    - forbids private/localhost/loopback IP resolutions
    - limits response size to MAX_COVER_SIZE_BYTES (10 MB)
    - timeouts: connect 5s, read 10s
    """
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise ValueError("Invalid URL scheme. Only HTTP and HTTPS are allowed.")

    hostname = parsed.hostname
    if not hostname:
        raise ValueError("Invalid URL: missing hostname.")

    try:
        addr_infos = socket.getaddrinfo(hostname, None)
    except socket.gaierror as e:
        raise ValueError(f"Could not resolve cover URL hostname: {e}")

    for addr in addr_infos:
        ip = addr[4][0]
        if _is_ip_private(ip):
            raise ValueError(f"Access to private/local network address is forbidden ({ip})")

    # Stream with size limit
    try:
        with requests.get(
            url,
            stream=True,
            timeout=(5, 10),
            headers={"User-Agent": "PuukMusic/1.0 (ArtworkFetcher)"},
            allow_redirects=True
        ) as resp:
            resp.raise_for_status()
            
            # Check Content-Length if reported
            cl = resp.headers.get("Content-Length")
            if cl and int(cl) > MAX_COVER_SIZE_BYTES:
                raise ValueError("Remote image exceeds maximum allowed size of 10MB")

            data = io.BytesIO()
            downloaded = 0
            for chunk in resp.iter_content(chunk_size=65536):
                downloaded += len(chunk)
                if downloaded > MAX_COVER_SIZE_BYTES:
                    raise ValueError("Remote image exceeded maximum allowed size during download")
                data.write(chunk)

            return data.getvalue()
    except Exception as e:
        raise ValueError(f"Failed to fetch cover from URL: {e}")


def _album_for_audio_metadata(db_track, meta):
    """Resolve source album identity without deriving album credits from track artists."""
    from repositories.albums import normalize_text
    existing = db.get_album(db_track.get("album_id")) if db_track.get("album_id") else None
    if not meta.album:
        return db_track.get("album_id")
    observed_artist = getattr(meta, "album_artist", None)
    if existing and normalize_text(meta.album) == normalize_text(existing['title']) and (
        not observed_artist or normalize_text(observed_artist) == normalize_text(existing.get('album_artist'))
    ):
        return existing['id']
    return db.resolve_album(meta.album, album_artist=observed_artist, year=meta.year)


def restore_replacement_title(meta: AudioMetadata, track, *, conn=None, title_cleared=False):
    """Keep the logical title even when a replacement file has no title tag."""
    if not track or not getattr(meta, "title_from_filename", False):
        return
    with read_connection(conn) as conn:
        if not conn.execute("""
            SELECT 1 FROM track_mutation_journal AS j
            WHERE j.track_id=? AND j.status='committed'
              AND EXISTS (SELECT 1 FROM retired_import_paths WHERE track_id=j.track_id)
            LIMIT 1
        """, (track["id"],)).fetchone():
            return
        path = track["file_path"]
        # A cleared tag and an old row containing the generated file stem
        # both need the logical filename, not a previously displayed title.
        if (title_cleared or not track.get("title")
                or track["title"] == os.path.splitext(os.path.basename(path))[0]):
            meta.title = os.path.basename(share_entities.replacement_stem(conn, track["id"], path))
        else:
            meta.title = track["title"]


def get_track_metadata_details(track_id: str, current_user: Optional[Dict[str, Any]], base_url: str = "") -> Dict[str, Any]:
    """
    Reads track details. For the editor, reads live from audio file on disk
    and reconciles SQLite if desynchronization is detected.
    Never exposes absolute server filesystem path.
    """
    db_track = db.get_track(track_id)
    if not db_track:
        from services.media_locations import ensure_track_in_db
        db_track = ensure_track_in_db(track_id)
    if not db_track:
        raise HTTPException(status_code=404, detail="Track not found")

    abs_path, effective_dir = resolve_track_file_path(db_track)
    
    from services.delivery_service import observe
    with track_mutation_lock(track_id, effective_dir):
        if not share_entities.recovery_allowed(track_id):
            raise HTTPException(status_code=404, detail="Track not found")
        observe(track_id, abs_path)
        actual_meta = read_audio_metadata(abs_path)
        stat = os.stat(abs_path)

        if (not actual_meta.title or getattr(actual_meta, "title_from_filename", False)) and db_track.get("title"):
            actual_meta.title = db_track["title"]

        if stat.st_mtime_ns != db_track.get("file_mtime_ns") or stat.st_size != db_track.get("file_size"):
            # Keep the live read and auto-resync under the same file lock.
            album_id = _album_for_audio_metadata(db_track, actual_meta)
            if (not actual_meta.artist or actual_meta.artist == "Неизвестный исполнитель") and db_track.get("artist"):
                actual_meta.artist = db_track["artist"]
            db.update_track_metadata_from_audio(track_id, actual_meta, album_id=album_id, cover_version_inc=False)
            db_track = db.get_track(track_id)

    from services.telegram_import_service import CATALOG_FIELDS, has_catalog_metadata, track_cover
    if has_catalog_metadata(track_id):
        for field in CATALOG_FIELDS:
            setattr(actual_meta, field, db_track.get(field))
        actual_meta.album = ""
        actual_meta.has_cover = actual_meta.has_cover or track_cover(track_id)[0] is not None

    album_name = actual_meta.album or "Unknown Album"
    if not actual_meta.album and db_track.get("album_id"):
        with closing(db.get_connection()) as conn:
            c = conn.cursor()
            c.execute("SELECT title FROM albums WHERE id = ?", (db_track["album_id"],))
            alb = c.fetchone()
        if alb and alb["title"]:
            album_name = alb["title"]

    cover_ver = db_track.get("cover_version") or 0
    cover_art_url = f"{base_url}/api/cover/{track_id}?v={cover_ver}" if base_url else f"/api/cover/{track_id}?v={cover_ver}"

    # Sanitized relative path (strip any system prefixes)
    rel_sanitized = db_track.get("file_path", "")
    if os.path.isabs(rel_sanitized):
        rel_sanitized = os.path.basename(rel_sanitized)

    raw_auto_genres = db_track.get("auto_genres")
    auto_genres_val = None
    if isinstance(raw_auto_genres, list):
        auto_genres_val = raw_auto_genres
    elif isinstance(raw_auto_genres, str) and raw_auto_genres.strip():
        try:
            auto_genres_val = json.loads(raw_auto_genres)
        except Exception:
            auto_genres_val = None

    effective_artist = actual_meta.artist
    if (not effective_artist or effective_artist == "Неизвестный исполнитель") and db_track.get("artist"):
        effective_artist = db_track["artist"]

    from repositories.artist_credits import hydrate_track_credits
    credit_row = hydrate_track_credits([db_track])[0]
    from serializers import serialize_track, artist_shares
    return {
        **serialize_track(credit_row, base_url, user_id=current_user.get("id") if current_user else None),
        "artists": artist_shares(credit_row.get("artists", [])),
        "artists_revision": credit_row.get("artists_revision", 0),
        "artist_id": credit_row.get("artist_id"),
        "album_artists": artist_shares(credit_row.get("album_artists", [])),
        "album_artists_revision": credit_row.get("album_artists_revision", 0),
        "id": track_id,
        "title": actual_meta.title or db_track["title"],
        "artist": credit_row.get("artist", ""),
        "album": album_name,
        "album_artist": credit_row.get("album_artist", ""),
        "year": actual_meta.year or db_track.get("year"),
        "genre": actual_meta.genre or db_track.get("genre"),
        "auto_genres": auto_genres_val,
        "auto_genre_model": db_track.get("auto_genre_model"),
        "auto_genre_updated_at": db_track.get("auto_genre_updated_at"),
        "track_number": actual_meta.track_number or db_track.get("track_number"),
        "disc_number": actual_meta.disc_number or db_track.get("disc_number"),
        "comment": actual_meta.comment or db_track.get("comment"),
        "lyrics": actual_meta.lyrics or db_track.get("lyrics") or "",
        "duration": actual_meta.duration or db_track.get("duration") or 0.0,
        "bitrate": actual_meta.bitrate or db_track.get("bitrate"),
        "sample_rate": actual_meta.sample_rate or db_track.get("sample_rate"),
        "channels": actual_meta.channels or db_track.get("channels"),
        "format": actual_meta.format or db_track.get("format") or os.path.splitext(abs_path)[1].lstrip("."),
        "file_size": actual_meta.file_size or db_track.get("file_size"),
        "file_path": rel_sanitized,
        "has_cover": actual_meta.has_cover,
        "coverArt": cover_art_url,
        "cover_version": cover_ver,
        "cover_color": db_track.get("cover_color"),
        "normalization_gain_db": db_track.get("normalization_gain_db"),
        "loudness_status": db_track.get("loudness_status") or "pending",
        "loudness_lufs": db_track.get("loudness_lufs"),
        "true_peak_db": db_track.get("true_peak_db"),
        "added_by_user_id": db_track.get("added_by_user_id")
    }


def _clean_cover_source(cover_base64: Optional[str], raw_cover: Optional[bytes]) -> Tuple[bytes, str]:
    if cover_base64:
        raw_b64 = cover_base64
        if "," in raw_b64:
            raw_b64 = raw_b64.split(",", 1)[1]
        try:
            raw_cover = base64.b64decode(raw_b64)
        except Exception as e:
            raise HTTPException(status_code=400, detail=f"Invalid base64 cover encoding: {e}")

    if not raw_cover:
        raise HTTPException(status_code=400, detail="cover_action is 'replace' but no valid image data received")

    try:
        return clean_cover_bytes(raw_cover)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=f"Invalid image: {ve}")


def _cover_color_from_bytes(cover_bytes: bytes) -> str:
    """Compute the same dominant cover color used by track mutation."""
    with io.BytesIO(cover_bytes) as bio:
        thief = ColorThief(bio)
        dominant = thief.get_color(quality=1)
    return "#%02x%02x%02x" % dominant


class AlbumCoverCache:
    """One edit only. Keep the latest successful input and color, retry errors."""

    def __init__(self):
        self.clean = lru_cache(maxsize=1)(_clean_cover_source)
        self.color = lru_cache(maxsize=1)(_cover_color_from_bytes)


def prepare_cover_bytes(cover_action: str, cover_base64: Optional[str], cover_url: Optional[str],
                        *, cover_cache: Optional[AlbumCoverCache] = None) -> Tuple[Optional[bytes], Optional[str]]:
    if cover_action != "replace":
        return None, None
    # A URL can change between files. Fetch and check each response before
    # comparing its bytes. Base64 input is already an immutable source string.
    raw_cover = None
    if not cover_base64 and cover_url:
        try:
            raw_cover = fetch_cover_from_url_safe(cover_url)
        except ValueError as ve:
            raise HTTPException(status_code=400, detail=str(ve))
    clean = cover_cache.clean if cover_cache else _clean_cover_source
    return clean(cover_base64, raw_cover)


def mutate_track_metadata(track_id: str, payload, current_user: Dict[str, Any], base_url: str = "",
                          target_album_id: Optional[int] = None, *,
                          cover_cache: Optional[AlbumCoverCache] = None) -> Dict[str, Any]:
    """
    Executes full safe mutation workflow:
    1. RBAC verification
    2. Sidecar locking
    3. Cover processing & SSRF protection
    4. Safe file replacement & verification
    5. Re-reading verified tags
    6. SQLite commit & journal logging
    7. Dominant color recalculation

    target_album_id — канонический album_id, когда мутацию инициировал
    альбомный сервис (весь релиз редактируется единым идентификатором).
    """
    db_track = db.get_track(track_id)
    if not db_track:
        raise HTTPException(status_code=404, detail="Track not found")

    check_track_edit_permissions(db_track, current_user)

    from repositories.artist_credits import hydrate_track_credits, normalize_artist_name, artist_id_for_name
    from services.artist_credit_service import set_track_artists
    hydrated = hydrate_track_credits([db_track])[0]
    fs = set(getattr(payload, "model_fields_set", set()))
    # A position-only edit must also change the tag used for album ordering.
    # Preserve an explicitly supplied track number, including its total ("1/12").
    if "album_track_position" in fs and "track_number" not in fs:
        position = getattr(payload, "album_track_position", None)
        payload = payload.model_copy(update={
            "track_number": str(position) if position is not None else None,
        })
        fs.add("track_number")
    changed = set()
    for field in fs - {"artist", "album_artist", "cover_action", "cover_base64", "cover_url", "cover_mime"}:
        old = db_track.get(field)
        if field == "album" and db_track.get("album_id"):
            old = (db.get_album(db_track["album_id"]) or {}).get("title")
        new = getattr(payload, field, None)
        old = "" if old is None else str(old)
        new = "" if new is None else str(new)
        if field in {"title", "year"}:
            old, new = old.strip(), new.strip()
        if old != new:
            changed.add(field)
    if getattr(payload, "cover_action", "keep") != "keep" or getattr(payload, "cover_base64", None) or getattr(payload, "cover_url", None) or getattr(payload, "cover_mime", None):
        changed.add("cover_action")
    if "album_artist" in fs:
        value = normalize_artist_name(getattr(payload, "album_artist", None))
        if value not in {normalize_artist_name(hydrated.get("album_artist")), normalize_artist_name(db_track.get("album_artist"))}:
            raise HTTPException(409, detail={"code": "album_artists_edit_separately", "message": "Измените состав альбома отдельно"})
    artist_changed = False
    if "artist" in fs:
        value = normalize_artist_name(getattr(payload, "artist", None))
        artist_changed = value not in {normalize_artist_name(hydrated.get("artist")), normalize_artist_name(db_track.get("artist"))}
        if artist_changed and len(hydrated.get("artists", [])) > 1:
            raise HTTPException(409, detail={"code": "structured_artists_required", "message": "Используйте редактор состава"})
        if artist_changed and changed:
            raise HTTPException(409, detail={"code": "artists_edit_separately", "message": "Измените состав отдельно"})
        if artist_changed:
            selectors = [{"name": value}] if artist_id_for_name(value) else []
            return set_track_artists(track_id, selectors, hydrated["artists_revision"], current_user, base_url)
    if target_album_id is not None:
        changed.update(fs - {"artist", "album_artist"})
    if not changed:
        from serializers import serialize_track
        return serialize_track(hydrated, base_url, user_id=current_user["id"])
    # Echoed attribution must never be written into audio tags.
    fs -= {"artist", "album_artist"}

    abs_path, effective_dir = resolve_track_file_path(db_track)

    # Process cover if requested
    cover_action = getattr(payload, "cover_action", "keep")
    cover_bytes, cover_mime = prepare_cover_bytes(
        cover_action,
        getattr(payload, "cover_base64", None),
        getattr(payload, "cover_url", None),
        cover_cache=cover_cache,
    )

    # Build MetadataPatch with explicit model_fields_set
    raw_year = getattr(payload, "year", None)
    normalized_year = str(raw_year).strip() if raw_year is not None else None
    if normalized_year == "":
        normalized_year = None
    patch = MetadataPatch(
        fields_set=fs,
        title=getattr(payload, "title", None),
        artist=getattr(payload, "artist", None),
        album=getattr(payload, "album", None),
        album_artist=getattr(payload, "album_artist", None),
        year=normalized_year,
        genre=getattr(payload, "genre", None),
        track_number=getattr(payload, "track_number", None),
        disc_number=getattr(payload, "disc_number", None),
        comment=getattr(payload, "comment", None),
        lyrics=getattr(payload, "lyrics", None),
        cover_action=cover_action,
        cover_bytes=cover_bytes,
        cover_mime=cover_mime
    )

    # Two-tier lock (Process + Sidecar file lock)
    with track_mutation_lock(track_id, effective_dir):
        stat = os.stat(abs_path)
        from repositories import delivery
        from services.delivery_service import observe
        import time
        try:
            with delivery.transaction(time.monotonic()+.1) as conn:
                if not share_entities.recovery_allowed(track_id, conn=conn):
                    raise HTTPException(409, detail="Конфликт при восстановлении аудиофайла")
                delivery.reserve_retirement(conn, track_id)
                journal_id = conn.execute("INSERT INTO track_mutation_journal(track_id,status,old_size,old_mtime_ns) VALUES (?,'prepared',?,?)", (track_id,stat.st_size,stat.st_mtime_ns)).lastrowid
        except (TimeoutError,):
            raise HTTPException(503, detail={'code':'delivery_busy','message':'Delivery busy'}, headers={'Retry-After':'1'}) from None

        try:
            actual_meta = safe_replace_audio_file(abs_path, patch)
            db.update_mutation_journal(journal_id, "replaced")
            restore_replacement_title(actual_meta, db_track, title_cleared="title" in fs)

            # Sync SQLite with actual metadata
            album_id = None
            if "album" in fs:
                if target_album_id is not None:
                    album_id = target_album_id
                else:
                    # Preserve the stored source identity, never the effective display.
                    source_album = db.get_album(db_track.get("album_id")) if db_track.get("album_id") else None
                    source_artist = (source_album or {}).get("album_artist") or db_track.get("album_artist")
                    album_id = db.resolve_album(
                        actual_meta.album or db.UNKNOWN_ALBUM_TITLE,
                        album_artist=source_artist, year=actual_meta.year,
                    )

            cover_inc = (cover_action in ("replace", "remove"))
            if "album_track_position" in fs:
                album_track_pos = getattr(payload, "album_track_position", None)
            elif "track_number" in fs:
                raw_tn = getattr(payload, "track_number", None)
                m = re.match(r'^\s*(\d+)', str(raw_tn or ''))
                album_track_pos = int(m.group(1)) if m else None
            else:
                album_track_pos = db.UNCHANGED
            db.update_track_metadata_from_audio(
                track_id=track_id,
                meta=actual_meta,
                album_id=album_id,
                lyrics=actual_meta.lyrics,
                cover_version_inc=cover_inc,
                clear_import_cover=cover_inc,
                album_track_position=album_track_pos
            )

            # Update cover color
            if cover_action == "remove":
                db.update_track_cover_color(track_id, None)
            elif cover_action == "replace" and cover_bytes:
                try:
                    color = cover_cache.color if cover_cache else _cover_color_from_bytes
                    db.update_track_cover_color(track_id, color(cover_bytes))
                except Exception as e:
                    print(f"[metadata] Warning calculating cover color: {e}")

            db.update_mutation_journal(journal_id, "committed")
            observe(track_id, abs_path)

        except Exception as e:
            db.update_mutation_journal(journal_id, "failed")
            observe(track_id, abs_path)
            raise HTTPException(status_code=500, detail=f"Failed to update audio file tags: {e}")

    # Return updated track
    return get_track_metadata_details(track_id, current_user, base_url)


def resync_track_from_disk(track_id: str, current_user: Optional[Dict[str, Any]] = None, base_url: str = "") -> Dict[str, Any]:
    """
    Idempotent recovery: re-reads actual audio file and updates SQLite.
    """
    db_track = db.get_track(track_id)
    if not db_track:
        from services.media_locations import ensure_track_in_db
        db_track = ensure_track_in_db(track_id)
    if not db_track:
        raise HTTPException(status_code=404, detail="Track not found")

    if current_user:
        check_track_edit_permissions(db_track, current_user)

    abs_path, effective_dir = resolve_track_file_path(db_track)

    with track_mutation_lock(track_id, effective_dir):
        if not share_entities.recovery_allowed(track_id):
            raise HTTPException(409, detail="Конфликт при восстановлении аудиофайла")
        actual_meta = read_audio_metadata(abs_path)
        restore_replacement_title(actual_meta, db_track)
        from services.delivery_service import observe
        observe(track_id, abs_path, retry_failed=True)
        album_id = _album_for_audio_metadata(db_track, actual_meta)

        db.update_track_metadata_from_audio(
            track_id=track_id,
            meta=actual_meta,
            album_id=album_id,
            cover_version_inc=False
        )

    conn=db.get_connection()
    try:
        conn.execute("UPDATE track_mutation_journal SET status='committed' WHERE track_id=? AND status IN ('prepared','replaced','failed')",(track_id,))
        conn.commit()
    finally:
        conn.close()

    updated = get_track_metadata_details(track_id, current_user or {"role": "admin"}, base_url)
    return {
        "status": "success",
        "changed": True,
        "track": updated
    }


def reconcile_uncommitted_mutations():
    """Recovers any operations that succeeded on disk but were left uncommitted in SQLite."""
    try:
        uncommitted = db.get_uncommitted_mutations()
        for rec in uncommitted:
            tid = rec["track_id"]
            print(f"[recovery] Found uncommitted mutation for track {tid}, resyncing from disk...")
            try:
                resync_track_from_disk(tid)
                db.update_mutation_journal(rec["id"], "committed")
            except Exception as e:
                print(f"[recovery] Could not resync track {tid}: {e}")
    except Exception as e:
        print(f"[recovery] Warning during reconciliation: {e}")
