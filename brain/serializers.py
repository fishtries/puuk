import json
import os
from collections.abc import Iterator, Sequence
from typing import Literal

from repositories.base import check_deadline, read_connection, sqlite_batches
from repositories.delivery import get_content_versions
from repositories.interactions import get_favorite_ids_for_tracks
from repositories.recording_reviews import revision


def serialize_track(r: dict, base_url: str, fav_ids: set[str] | None = None,
                    include_lyrics: bool = True, *, user_id: int | None = None) -> dict:
    """Single-track responses include lyrics by default."""
    return next(_track_dtos([r], base_url, user_id, fav_ids=fav_ids, include_lyrics=include_lyrics))


def serialize_tracks(rows: Sequence[dict], base_url: str, *, user_id: int | None = None,
                     fav_ids: set[str] | None = None,
                     extra_field: Literal["history_id", "playlist_entry_id", "play_count"] | None = None) -> list[dict]:
    """Preserve each occurrence and its own playlist/history fields."""
    tracks = list(_track_dtos(rows, base_url, user_id, fav_ids=fav_ids))
    if extra_field is not None:
        for dto, row in zip(tracks, rows):
            dto[extra_field] = row[extra_field]
    return tracks


def _track_dtos(rows: Sequence[dict], base_url: str, user_id: int | None, *,
                fav_ids: set[str] | None = None, include_lyrics: bool = False, conn=None) -> Iterator[dict]:
    """Fetch metadata only for the response, before building any DTOs."""
    if not rows:
        return
    ids = [str(row.get("id") or row.get("track_id") or "") for row in rows]
    with read_connection(conn) as db:
        versions = get_content_versions(ids, conn=db)
        if fav_ids is None:
            fav_ids = get_favorite_ids_for_tracks(user_id, ids, conn=db) if user_id is not None else set()

    for row, track_id in zip(rows, ids):
        check_deadline()
        yield _track_dto(row, base_url, track_id, versions.get(track_id), track_id in fav_ids, include_lyrics)


def has_lyrics(value):
    """Full records and shared links use Python's Unicode whitespace rules."""
    return bool(value and str(value).strip())


def _track_dto(r, base_url, track_id, content_version, is_liked, include_lyrics):
    cover_ver = r.get("cover_version") or 0

    raw_auto_genres = r.get("auto_genres")
    auto_genres_val = None
    if isinstance(raw_auto_genres, list):
        auto_genres_val = raw_auto_genres
    elif isinstance(raw_auto_genres, str) and raw_auto_genres.strip():
        try:
            auto_genres_val = json.loads(raw_auto_genres)
        except Exception:
            auto_genres_val = None

    rel_sanitized = r.get("file_path", "")
    if os.path.isabs(rel_sanitized):
        rel_sanitized = os.path.basename(rel_sanitized)

    album_name = r.get("album") or r.get("album_title") or "Unknown Album"

    has_lyrics_val = bool(r["has_lyrics"]) if "has_lyrics" in r else has_lyrics(r.get("lyrics"))

    artist_id = r.get("artist_id")

    return {
        "share_id": track_id,
        "album_share_id": str(r['album_id']) if r.get('album_id') is not None else None,
        "content_version": content_version,
        "audio_revision": revision(r),
        "audio_unavailable": bool(r.get('audio_review_blocked')),
        "id": track_id,
        "title": r.get("title", ""),
        "artist": r.get("artist", ""),
        "artist_id": artist_id,
        "artists": artist_shares(r.get("artists", [])),
        "artists_revision": r.get("artists_revision", 0),
        "album_artists": artist_shares(r.get("album_artists", [])),
        "album_artists_revision": r.get("album_artists_revision", 0),
        "album": album_name,
        "album_id": r.get("album_id"),
        "album_artist": r.get("album_artist"),
        "year": r.get("year"),
        "genre": r.get("genre"),
        "track_number": r.get("track_number"),
        "disc_number": r.get("disc_number"),
        "album_track_position": r.get("album_track_position"),
        "comment": r.get("comment"),
        "lyrics": (r.get("lyrics") or "") if include_lyrics else "",
        "has_lyrics": has_lyrics_val,
        "duration": r.get("duration") or 0.0,
        "bitrate": r.get("bitrate"),
        "sample_rate": r.get("sample_rate"),
        "channels": r.get("channels"),
        "format": r.get("format") or os.path.splitext(rel_sanitized)[1].lstrip("."),
        "file_size": r.get("file_size"),
        "bpm": r.get("bpm", 0),
        "file_path": rel_sanitized,
        "stream_url": f"{base_url}/api/stream/{track_id}",
        "coverArt": f"{base_url}/api/cover/{track_id}?v={cover_ver}",
        "cover_version": cover_ver,
        "cover_color": r.get("cover_color"),
        "auto_genres": auto_genres_val,
        "auto_genre_model": r.get("auto_genre_model"),
        "auto_genre_updated_at": r.get("auto_genre_updated_at"),
        "is_liked": is_liked,
        "normalization_gain_db": r.get("normalization_gain_db"),
        "loudness_status": r.get("loudness_status") or "pending",
        "loudness_lufs": r.get("loudness_lufs"),
        "true_peak_db": r.get("true_peak_db"),
        "added_at": r.get("added_at"),
        "favorited_at": r.get("favorited_at"),
        "played_at": r.get("played_at")
    }


def artist_shares(artists):
    return [{**item, 'share_id':str(item['id'])} for item in artists]


_SHARE_TRACK_FIELDS = frozenset(('id','share_id','album_share_id','content_version','title','artist','artist_id','artists',
    'album_artists','album','album_id','album_artist','year','genre','track_number','disc_number','album_track_position',
    'has_lyrics','duration','bitrate','sample_rate','channels','format','coverArt','cover_version','cover_color','is_liked',
    'normalization_gain_db','loudness_status','loudness_lufs','true_peak_db'))


def share_track(dto):
    return {key:value for key,value in dto.items() if key in _SHARE_TRACK_FIELDS}


def serialize_share_tracks(rows, base_url, user_id, *, conn):
    """Keep only one batch of metadata while filtering up to 5,000 distinct tracks."""
    return [
        share_track(dto)
        for batch in sqlite_batches(rows)
        for dto in _track_dtos(batch, base_url, user_id, conn=conn)
    ]
