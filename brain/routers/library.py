"""Library maintenance: scanning and basic track listings."""
import db
from auth import get_current_admin_user, get_current_user
from config import get_base_url
from fastapi import APIRouter, Depends, HTTPException, Query, Request
from serializers import serialize_tracks
from services.library_service import scan_library as scan_library_impl

router = APIRouter(prefix="/api/library", tags=["library"])


@router.get("/search/tracks")
def search_collection_tracks(
    request: Request,
    q: str,
    limit: int = Query(30, ge=1, le=100),
    offset: int = Query(0, ge=0),
    current_user: dict = Depends(get_current_user),
):
    if not q.strip():
        return {"tracks": [], "next_offset": None}
    user_id = current_user["id"]
    records = db.search_collection_tracks(user_id, q.strip(), limit + 1, offset)
    base_url = get_base_url(request)
    return {
        "tracks": serialize_tracks(records[:limit], base_url, user_id=user_id),
        "next_offset": offset + limit if len(records) > limit else None,
    }


@router.post("/scan")
def scan_library(current_user: dict = Depends(get_current_admin_user)):
    """Сканирует MUSIC_DIR, извлекает теги и заполняет базу SQLite. Только для администраторов."""
    try:
        return scan_library_impl()
    except FileNotFoundError:
        raise HTTPException(status_code=404, detail="Music directory not found")


@router.get("/tracks")
def get_all_tracks(
    request: Request,
    limit: int = Query(50, ge=0),
    offset: int = Query(0, ge=0),
    current_user: dict = Depends(get_current_user),
):
    """Возвращает страницу треков из базы данных SQLite (без lyrics) с персональными лайками."""
    try:
        records = db.get_tracks_page(limit=limit, offset=offset)
        return serialize_tracks(records, get_base_url(request), user_id=current_user["id"])
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))
