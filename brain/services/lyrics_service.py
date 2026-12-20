"""Lyrics resolution: embedded/LRCLIB/syncedlyrics sources (line-level LRC)."""
import os
import re
from concurrent.futures import CancelledError, Future
from threading import Lock

import requests

import db
from config import get_effective_music_dir
from metadata import validate_safe_path
from repositories import delivery, tracks
from repositories.base import check_deadline, deadline_wait_timeout
from lyrics_normalizer import (
    is_synced_lrc,
    parse_reference_lrc,
    inspect_reference_anchors,
)

_lookup_lock = Lock()
_lookups = {}

_LIRC_META_PATTERN = re.compile(r'^\[(ar|ti|al|by|offset|length|re|ve):', re.IGNORECASE)
_LIRC_TIME_PATTERN = re.compile(r'\[\d{2}:\d{2}\.\d{2,3}\]')
_LEGACY_WORD_TIME_PATTERN = re.compile(r'<\d{2,}:\d{2}(?:[.:]\d{2,3})?>')


def _empty_lyrics_response(lyrics_source, lyrics_status, lyrics_language, word_lyrics=None):
    return {
        "lyrics": None,
        "syncedLyrics": None,
        "plainLyrics": None,
        "isSynced": False,
        "lyricsSource": lyrics_source,
        "lyricsStatus": lyrics_status or "empty",
        "lyricsLanguage": lyrics_language,
        "referenceSource": lyrics_source,
        "reference_source": lyrics_source,
        "hasLineAnchors": False,
        "has_line_anchors": False,
        "anchoredLinesCount": 0,
        "anchored_lines_count": 0,
        "totalLinesCount": 0,
        "total_lines_count": 0,
        "anchorCoverage": 0.0,
        "anchor_coverage": 0.0,
        "wordLyrics": word_lyrics,
    }


def _verified_words(track_id):
    try:
        return db.get_track_word_lyrics(track_id, verify_file_stat=True)
    except Exception as exc:
        print(f"[WordLyrics] Diagnostic error reading word lyrics for {track_id}: {exc}")
        return None


def get_track_lyrics_payload(track_id: str, force: bool = False):
    """Fetches lyrics from DB. If empty (or forced), queries LRCLIB/syncedlyrics."""
    track = tracks.get_lyrics_snapshot(track_id)
    if not track:
        from services.media_locations import ensure_track_in_db
        if ensure_track_in_db(track_id):
            track = tracks.get_lyrics_snapshot(track_id)
    if not track:
        return None

    word_lyrics = _verified_words(track_id)
    lookup = force or (
        not word_lyrics
        and track["reference_search_status"] is None
        and track["lyrics_status"] != "failed"
        and not (track["lyrics"] and is_synced_lrc(track["lyrics"]))
    )
    if lookup and (track["title"] or track["artist"]):
        result = _shared_lookup(track, force, word_lyrics)
        if result is not None:
            return _lyrics_payload(*result, None if force else track["lyrics_language"], word_lyrics)

        # An edit, replacement or deletion won the race. Serve the latest
        # snapshot without re-running a search for the previous revision.
        track = tracks.get_lyrics_snapshot(track_id)
        if not track:
            return None
        word_lyrics = _verified_words(track_id)
    elif force:
        return _empty_lyrics_response(None, None, None, word_lyrics)

    return _lyrics_payload(
        track["lyrics"], track["lyrics_source"], track["lyrics_status"],
        track["lyrics_language"], word_lyrics,
    )


def _audio_stat(track):
    try:
        return os.stat(validate_safe_path(track["file_path"], get_effective_music_dir()))
    except (OSError, ValueError):
        return None


class _Searches:
    """Overlapping forced and ordinary lookups of one track revision."""

    def __init__(self):
        self.pending = {}
        self.write_lock = Lock()
        self.saved = {}

    def save(self, track, stat, changes):
        # The two searches have independent provider results. Only allow one
        # to supersede a known write by the other, never a manual edit.
        with self.write_lock:
            check_deadline()
            quality = {"line_synced": 2, "plain": 1}
            if quality.get(self.saved.get("lyrics_status"), 0) > quality.get(changes.get("lyrics_status"), 0):
                return False
            if _fingerprint(_audio_stat(track)) != _fingerprint(stat):
                return False
            expected = {**track, **self.saved}
            if not db.update_track_lyrics_data(
                track["id"], expected_snapshot=expected, observed_stat=stat, **changes,
            ):
                return False
            self.saved.update(changes)
            return True


def _fingerprint(stat):
    return tuple(delivery.fingerprint(stat)) if stat else None


def _shared_lookup(track, force, word_lyrics):
    # Every caller verifies its own word timings and gets a separate response.
    stat = _audio_stat(track)
    # The first hash may become available between requests for the same file.
    # Coordinate their writes but keep different versions and force modes apart.
    version = (track["content_version"], track["fingerprint"])
    revision = tuple((k, v) for k, v in track.items() if k not in ("content_version", "fingerprint"))
    key = (revision, _fingerprint(stat) or version, word_lyrics and word_lyrics["revision"])
    request = (force, version)
    while True:
        check_deadline()
        with _lookup_lock:
            searches = _lookups.get(key)
            if searches is None:
                searches = _lookups[key] = _Searches()
            pending = searches.pending.get(request)
            if pending is None or pending.done():
                pending = searches.pending[request] = Future()
                break

        # A caller can stop waiting independently of the provider timeouts.
        while not pending.done():
            timeout = deadline_wait_timeout()
            try:
                pending.exception(timeout=timeout)
            except TimeoutError:
                continue
            except CancelledError:
                break
        if not pending.cancelled():
            check_deadline()
            return pending.result()

    try:
        result = _lookup(track, force, searches, stat)
        pending.set_result(result)
        return result
    except (CancelledError, TimeoutError):
        raise
    except Exception as exc:
        pending.set_exception(exc)
        raise
    finally:
        with _lookup_lock:
            if searches.pending.get(request) is pending:
                del searches.pending[request]
                if not searches.pending:
                    del _lookups[key]
        if not pending.done():
            pending.cancel()


def _lookup(track, force, searches, stat):
    """Resolve both sources before publishing the result or marking a miss."""
    check_deadline()
    title, artist = track["title"] or "", track["artist"] or ""
    content = None if force else track["lyrics"]
    source = None if force else track["lyrics_source"]
    status = None if force else track["lyrics_status"]
    synced = False
    changes = {}

    def accept(lyrics, is_synced):
        nonlocal content, source, status, synced
        content, synced = lyrics, is_synced
        source = "lrclib_synced_lrc" if synced else "lrclib_plain"
        status = "line_synced" if synced else "plain"
        changes.update(lyrics=content, lyrics_source=source, lyrics_status=status, reference_search_status="found")

    try:
        res = requests.get(
            "https://lrclib.net/api/search",
            params={"track_name": title, "artist_name": artist},
            timeout=5,
        )
        if res.status_code == 200:
            results = res.json()
            rows = results if isinstance(results, list) else []
            found = next((
                text for row in rows if (text := row.get("syncedLyrics")) and is_synced_lrc(text)
            ), None)
            if found:
                accept(found, True)
            elif not content and rows and (plain := rows[0].get("plainLyrics")):
                accept(plain, False)
            else:
                changes["reference_search_status"] = "not_found"
    except CancelledError:
        raise
    except Exception as exc:
        print("LRCLIB fetch error:", exc)

    check_deadline()
    if not synced and (not content or force):
        try:
            import syncedlyrics
            found = syncedlyrics.search(f"{title} {artist}".strip(), synced_only=False)
            if found:
                is_synced = is_synced_lrc(found)
                if is_synced or not content:
                    accept(found, is_synced)
        except CancelledError:
            raise
        except Exception as exc:
            print("syncedlyrics fallback error:", exc)

    if not content:
        status = "failed"
        changes.update(lyrics_status=status, reference_search_status="not_found")

    check_deadline()
    try:
        if changes and not searches.save(track, stat, changes):
            return None
    except (CancelledError, TimeoutError):
        raise
    except Exception as exc:
        if not content:
            raise
        print("Lyrics update error:", exc)
    return content, source, status


def _lyrics_payload(lyrics_content, lyrics_source, lyrics_status, lyrics_language, word_lyrics):
    if not lyrics_source and lyrics_content:
        lyrics_source = "embedded_synced_lrc" if is_synced_lrc(lyrics_content) else "embedded_plain"

    if not lyrics_content:
        return _empty_lyrics_response(lyrics_source, lyrics_status, lyrics_language, word_lyrics=word_lyrics)

    is_synced = is_synced_lrc(lyrics_content)
    ref_lines = parse_reference_lrc(lyrics_content)
    anchors_info = inspect_reference_anchors(ref_lines)

    if is_synced and anchors_info["has_line_anchors"]:
        clean_lines = []
        for line in lyrics_content.split('\n'):
            stripped = line.strip()
            if _LIRC_META_PATTERN.match(stripped):
                continue
            cleaned = _LEGACY_WORD_TIME_PATTERN.sub('', _LIRC_TIME_PATTERN.sub('', stripped))
            cleaned = re.sub(r'\s+', ' ', cleaned).strip()
            clean_lines.append(cleaned)
        plain_lyrics = '\n'.join(clean_lines).strip()

        status_val = lyrics_status or "line_synced"
        if anchors_info["coverage"] < 0.80 and status_val != "partial_anchor":
            status_val = "partial_anchor"

        return {
            "lyrics": lyrics_content,
            "syncedLyrics": lyrics_content,
            "plainLyrics": plain_lyrics,
            "isSynced": True,
            "lyricsSource": lyrics_source,
            "lyricsStatus": status_val,
            "lyricsLanguage": lyrics_language,
            "referenceSource": lyrics_source,
            "reference_source": lyrics_source,
            "hasLineAnchors": anchors_info["has_line_anchors"],
            "has_line_anchors": anchors_info["has_line_anchors"],
            "anchoredLinesCount": anchors_info["anchored_lines"],
            "anchored_lines_count": anchors_info["anchored_lines"],
            "totalLinesCount": anchors_info["total_lines"],
            "total_lines_count": anchors_info["total_lines"],
            "anchorCoverage": anchors_info["coverage"],
            "anchor_coverage": anchors_info["coverage"],
            "wordLyrics": word_lyrics,
        }
    else:
        # Strictly plain lyrics. hasLineAnchors: False
        plain_text_lines = [l for l in lyrics_content.splitlines() if l.strip()]
        total_plain_lines = len(plain_text_lines)
        return {
            "lyrics": lyrics_content,
            "syncedLyrics": None,
            "plainLyrics": lyrics_content,
            "isSynced": False,
            "lyricsSource": lyrics_source or "embedded_plain",
            "lyricsStatus": "plain",
            "lyricsLanguage": lyrics_language,
            "referenceSource": lyrics_source or "embedded_plain",
            "reference_source": lyrics_source or "embedded_plain",
            "hasLineAnchors": False,
            "has_line_anchors": False,
            "anchoredLinesCount": 0,
            "anchored_lines_count": 0,
            "totalLinesCount": total_plain_lines,
            "total_lines_count": total_plain_lines,
            "anchorCoverage": 0.0,
            "anchor_coverage": 0.0,
            "wordLyrics": word_lyrics,
        }
