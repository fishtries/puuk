"""Unified search: tracks/albums/artists, lyrics providers, metadata providers."""
from fastapi import APIRouter, Depends, Query, Request

import db
from auth import get_current_user
from config import get_base_url
from repositories.artists import public_artist
from repositories.tracks import fold_search_text
from serializers import serialize_tracks
from services.album_service import serialize_album
from services.external_catalogs import search_lyrics_providers, search_metadata_providers

router = APIRouter(prefix="/api", tags=["search"])


def _best_match(data, query):
    term = fold_search_text(query)
    exact, prefixes = [], []
    for group, kind, field in (("tracks", "track", "title"), ("albums", "album", "title"), ("artists", "artist", "name")):
        for item in data[group]:
            title = fold_search_text(item[field])
            candidate = {"type": kind, "id": item["id"]}
            if title == term:
                exact.append(candidate)
            elif len(term) >= 2 and title.startswith(term):
                prefixes.append(candidate)
    matches = exact or prefixes
    return matches[0] if len(matches) == 1 else None


@router.get("/search")
def search_library(
    request: Request,
    q: str = Query(..., description="Поисковый запрос"),
    limit: int = Query(default=30, ge=1, le=100),
    current_user: dict = Depends(get_current_user)
):
    """Полнотекстовый поиск по трекам, альбомам и артистам с учетом лайков пользователя."""
    if not q.strip():
        return {"tracks": [], "albums": [], "artists": []}

    base_url = get_base_url(request)
    # With a one-item preview, still inspect the runner-up to detect a tie.
    data = db.search_all(q.strip(), limit=max(2, limit))
    tracks = serialize_tracks(data["tracks"][:limit], base_url, user_id=current_user["id"])

    albums = [serialize_album(a, base_url) for a in data["albums"][:limit]]

    artists = []
    seen_artist_ids = set()
    for art in data["artists"][:limit]:
        cover_track_id = art.get("cover_track_id")
        artist_id = art.get("id")
        if not artist_id or artist_id in seen_artist_ids:
            continue
        seen_artist_ids.add(artist_id)
        artists.append({
            **public_artist(art, base_url),
            "artist_id": artist_id,
            "coverArt": f"{base_url}/api/cover/{cover_track_id}" if cover_track_id else None
        })

    return {
        "tracks": tracks,
        "albums": albums,
        "artists": artists,
        "best_match": _best_match(data, q),
    }


@router.get("/search/tracks")
def search_track_page(
    request: Request, q: str, limit: int = Query(30, ge=1, le=100),
    offset: int = Query(0, ge=0), current_user: dict = Depends(get_current_user),
):
    if not q.strip():
        return {"tracks": [], "next_offset": None}
    rows = db.search_tracks(q.strip(), limit + 1, offset)
    base_url = get_base_url(request)
    return {
        "tracks": serialize_tracks(rows[:limit], base_url, user_id=current_user["id"]),
        "next_offset": offset + limit if len(rows) > limit else None,
    }


@router.get("/search/lyrics")
@router.get("/lyrics/search")
def search_lyrics(q: str, current_user: dict = Depends(get_current_user)):
    """Proxy to LRCLIB search with normalized fields and syncedlyrics fallback."""
    return search_lyrics_providers(q)


@router.get("/search/metadata")
@router.get("/metadata/search")
def search_metadata(q: str, current_user: dict = Depends(get_current_user)):
    """Search track metadata (title, artist, album, year, artwork) from iTunes and Deezer."""
    return search_metadata_providers(q)
