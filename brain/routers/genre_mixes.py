"""Authorized genre-mix catalog and page API."""
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field
from auth import get_current_user
from config import get_base_url
from services.aurora import track_hint
from services.genre_mixes import build_catalog, genre_page

router = APIRouter(prefix="/api/genre-mixes", tags=["genre-mixes"])

class PageRequest(BaseModel):
    kind: str
    id: str
    limit: int = Field(default=20, ge=1, le=100)
    run_id: str
    cursor: str | None = None
    exclude_ids: list[str] = Field(default_factory=list)

@router.get("/catalog")
def catalog(current_user: dict = Depends(get_current_user)):
    return build_catalog()


@router.get("/aurora/{track_id}")
def aurora(track_id: str, current_user: dict = Depends(get_current_user)):
    return track_hint(track_id) or {"aurora_family": None}


@router.post("/page")
def page(payload: PageRequest, request: Request, current_user: dict = Depends(get_current_user)):
    result, status = genre_page(current_user["id"], payload.model_dump(), get_base_url(request))
    if status != 200:
        from fastapi import HTTPException
        raise HTTPException(status_code=status, detail="invalid or stale genre mix cursor or scope")
    return result
