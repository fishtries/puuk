"""Track catalog endpoints: listing, details, metadata editing, resync."""
import hashlib
import uuid
from typing import Optional, Literal, Union, Any

from fastapi import APIRouter, Depends, HTTPException, Request, Response, Query, UploadFile
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, model_validator, StrictInt, Field
from typing import Annotated

import db
from auth import get_current_user
from config import get_base_url
from serializers import serialize_track, serialize_tracks
from services.lyrics_service import get_track_lyrics_payload

router = APIRouter(prefix="/api", tags=["tracks"])

_TRACKS_CACHE_CONTROL = "private, max-age=30"


def _build_tracks_etag(user_id: int, favorites_fp: str, catalog_version: int, limit: int, offset: int) -> str:
    """
    ETag страницы каталога: пользователь + отпечаток его лайков (is_liked
    персональный), версия данных каталога (bump_catalog_version при мутациях),
    окно limit/offset. Версия каталога — счётчик в catalog_meta, а не тяжёлый
    агрегирующий запрос COUNT/MAX на каждый HTTP-запрос.
    """
    payload = f"tracks:{user_id}:{favorites_fp}:{catalog_version}:{limit}:{offset}"
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
    return f'"tracks-{digest}"'


def _etag_matches(if_none_match: Optional[str], etag: str) -> bool:
    if not if_none_match:
        return False
    candidates = [candidate.strip() for candidate in if_none_match.split(",")]
    return etag in candidates or "*" in candidates


class TrackEditPayload(BaseModel):
    model_config = ConfigDict(extra='forbid')

    title: Optional[str] = None
    artist: Optional[str] = None
    album: Optional[str] = None
    album_artist: Optional[str] = None
    year: Optional[Union[str, int]] = None
    genre: Optional[str] = None
    track_number: Optional[str] = None
    disc_number: Optional[str] = None
    album_track_position: Optional[int] = None
    comment: Optional[str] = None
    lyrics: Optional[str] = None

    cover_action: Literal["keep", "replace", "remove"] = "keep"
    cover_base64: Optional[str] = None
    cover_url: Optional[str] = None
    cover_mime: Optional[str] = None

    @model_validator(mode="before")
    @classmethod
    def auto_infer_cover_action(cls, data: Any) -> Any:
        if isinstance(data, dict):
            has_cover = bool(data.get("cover_base64") or data.get("cover_url"))
            if has_cover and data.get("cover_action") in (None, "keep"):
                data["cover_action"] = "replace"
        return data

    @model_validator(mode="after")
    def validate_cover_semantics(self):
        if self.cover_action in ("keep", "remove"):
            if self.cover_base64 is not None or self.cover_url is not None:
                raise ValueError(f"cover_base64 and cover_url must be null when cover_action is '{self.cover_action}'")
        elif self.cover_action == "replace":
            if not self.cover_base64 and not self.cover_url:
                raise ValueError("Either cover_base64 or cover_url must be provided when cover_action is 'replace'")
            if self.cover_base64 and self.cover_url:
                raise ValueError("Provide either cover_base64 or cover_url, not both")
        return self


class ArtistSelector(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: Optional[str] = None
    name: Optional[str] = None

    @model_validator(mode="after")
    def one_selector(self):
        if len(self.model_fields_set) != 1 or (self.id is None and self.name is None):
            raise ValueError("Provide exactly one of id or name")
        return self


class ArtistCreditsPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    artists: list[ArtistSelector] = Field(max_length=100)
    expected_revision: Annotated[StrictInt, Field(ge=0)]


@router.put("/tracks/{track_id}/artists")
def put_track_artists(track_id: str, payload: ArtistCreditsPayload, request: Request, current_user: dict = Depends(get_current_user)):
    from services.artist_credit_service import set_track_artists
    return set_track_artists(track_id, [a.model_dump(exclude_unset=True) for a in payload.artists], payload.expected_revision, current_user, get_base_url(request))


def _validate_uuid(track_id: str):
    try:
        uuid.UUID(track_id)
    except ValueError:
        raise HTTPException(status_code=400, detail="Невалидный track_id")


@router.get("/tracks")
def get_all_tracks(
    request: Request,
    limit: int = Query(50, ge=0),
    offset: int = Query(0, ge=0),
    current_user: dict = Depends(get_current_user),
):
    """Возвращает страницу треков из базы данных SQLite (без lyrics) с персональными лайками.

    HTTP-кэш: ETag из (пользователь, отпечаток лайков, версия каталога, limit, offset),
    Cache-Control: private, max-age=30. При совпадении If-None-Match — 304 без
    чтения страницы и сериализации; мутации каталога инкрементируют версию
    (bump_catalog_version), лайки меняют персональный отпечаток.
    """
    try:
        favorites_fp = db.get_favorites_fingerprint(current_user["id"])
        etag = _build_tracks_etag(
            current_user["id"],
            favorites_fp,
            db.get_catalog_version(),
            limit,
            offset,
        )
        cache_headers = {"ETag": etag, "Cache-Control": _TRACKS_CACHE_CONTROL}

        if _etag_matches(request.headers.get("if-none-match"), etag):
            return Response(status_code=304, headers=cache_headers)

        records = db.get_tracks_page(limit=limit, offset=offset)
        payload = serialize_tracks(records, get_base_url(request), user_id=current_user["id"])
        return JSONResponse(content=payload, headers=cache_headers)
    except HTTPException:
        raise
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/tracks/{track_id}")
def get_track_info(track_id: str, request: Request, current_user: dict = Depends(get_current_user), credits_only: bool = False):
    """Retrieve track details including full ID3 metadata and tech specs."""
    base_url = get_base_url(request)
    if credits_only:
        row = db.get_tracks_by_ids([track_id]).get(track_id)
        if not row:
            raise HTTPException(status_code=404, detail="Track not found")
        return serialize_track(row, base_url, user_id=current_user["id"], include_lyrics=False)
    from services.track_metadata_service import get_track_metadata_details
    return get_track_metadata_details(track_id, current_user, base_url)


@router.patch("/tracks/{track_id}")
def update_track_metadata(track_id: str, payload: TrackEditPayload, request: Request, current_user: dict = Depends(get_current_user)):
    """Safe-Write Protocol for File Mutation using mutagen with RBAC."""
    from services.track_metadata_service import mutate_track_metadata
    base_url = get_base_url(request)
    updated_track = mutate_track_metadata(track_id, payload, current_user, base_url)
    return {"status": "success", "message": "File and database updated successfully", "track": updated_track}


class RecordingReviewPayload(BaseModel):
    revision: str = Field(max_length=100)


@router.post("/tracks/{track_id}/recording-review")
def review_recording(track_id: str, payload: RecordingReviewPayload,
                     current_user: dict = Depends(get_current_user)):
    from repositories.recording_reviews import request

    return {"status": request(track_id, current_user['id'], payload.revision)}


@router.post("/tracks/{track_id}/resync")
def resync_track(track_id: str, request: Request, current_user: dict = Depends(get_current_user)):
    """Idempotent reconciliation of track metadata from disk to SQLite."""
    from services.track_metadata_service import resync_track_from_disk
    base_url = get_base_url(request)
    return resync_track_from_disk(track_id, current_user, base_url)


@router.post("/tracks/{track_id}/replace")
async def replace_track(track_id: str, request: Request, current_user: dict = Depends(get_current_user)):
    """Replace an existing track's audio file via uploaded file or link (YouTube/Spotify/SoundCloud/VK/direct URL)."""
    from services.track_replacement_service import replace_track_audio

    content_type = (request.headers.get("content-type") or "").lower()
    upload_file = None
    url = None
    metadata_mode = "keep"

    try:
        if content_type.startswith("multipart/form-data") or content_type.startswith("application/x-www-form-urlencoded"):
            form = await request.form()
            raw_file = form.get("file")
            if raw_file is not None and hasattr(raw_file, "read") and (getattr(raw_file, "filename", None) or getattr(raw_file, "size", 0)):
                upload_file = raw_file
            raw_url = form.get("url")
            if isinstance(raw_url, str) and raw_url.strip():
                url = raw_url.strip()
            raw_mode = form.get("metadata_mode")
            if isinstance(raw_mode, str) and raw_mode.strip():
                metadata_mode = raw_mode.strip()
        else:
            try:
                body = await request.json()
            except Exception:
                raise HTTPException(
                    status_code=400,
                    detail={"code": "invalid_payload", "message": "Передайте файл или JSON со ссылкой."},
                )
            if not isinstance(body, dict):
                raise HTTPException(
                    status_code=400,
                    detail={"code": "invalid_payload", "message": "Ожидался JSON-объект."},
                )
            raw_url = body.get("url")
            if isinstance(raw_url, str) and raw_url.strip():
                url = raw_url.strip()
            raw_mode = body.get("metadata_mode")
            if isinstance(raw_mode, str) and raw_mode.strip():
                metadata_mode = raw_mode.strip()

        base_url = get_base_url(request)
        updated_track = await replace_track_audio(
            track_id,
            current_user,
            base_url,
            upload_file=upload_file,
            url=url,
            metadata_mode=metadata_mode,
        )
        return {"status": "success", "message": "Track audio replaced successfully", "track": updated_track}
    finally:
        await request.close()


@router.delete("/tracks/{track_id}")
def delete_track(track_id: str, current_user: dict = Depends(get_current_user)):
    """Removes the track everywhere: Qdrant vector, audio file, SQLite row, empty albums."""
    from services.track_deletion_service import delete_track_everywhere
    _validate_uuid(track_id)
    return delete_track_everywhere(track_id, current_user)


@router.get("/tracks/{track_id}/lyrics")
def get_track_lyrics(
    track_id: str,
    force: bool = Query(False, description="Принудительно повторить поиск в LRCLIB"),
    current_user: dict = Depends(get_current_user)
):
    """Fetches lyrics from DB. If empty (or forced), queries LRCLIB/syncedlyrics."""
    payload = get_track_lyrics_payload(track_id, force)
    if payload is None:
        raise HTTPException(status_code=404, detail="Track not found")
    return payload


@router.post("/tracks/{track_id}/word-lyrics/import-lrclib")
def import_track_word_lyrics_from_lrclib(
    track_id: str,
    body: dict,
    current_user: dict = Depends(get_current_user),
):
    """Imports word-level karaoke lyrics from LRCLIB into track_word_lyrics."""
    _validate_uuid(track_id)
    lrclib_id = body.get("lrclib_id")
    lyricsfile = body.get("lyricsfile")
    has_lyricsfile = isinstance(lyricsfile, str) and bool(lyricsfile.strip())
    has_valid_id = isinstance(lrclib_id, int) and lrclib_id > 0
    if not has_lyricsfile and not has_valid_id:
        raise HTTPException(status_code=400, detail="Valid lrclib_id or lyricsfile is required")
    from import_lrclib_word_lyrics import import_from_lrclib_id, import_from_lrclib_payload
    try:
        if has_lyricsfile:
            return import_from_lrclib_payload(
                track_id,
                {"lyricsfile": lyricsfile},
                lrclib_id=lrclib_id if has_valid_id else None,
            )
        return import_from_lrclib_id(track_id, lrclib_id)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"LRCLIB import failed: {e}")
