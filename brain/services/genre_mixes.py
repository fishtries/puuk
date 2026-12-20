"""Genre mix catalog projection and bounded, retryable server-side pages."""
from collections import OrderedDict, defaultdict
import hashlib
import json
import re
import secrets
import threading
import time
from types import SimpleNamespace

import db
from repositories import interactions
from repositories.base import read_connection
from repositories.tracks import get_genre_catalog_rows as _catalog_rows, get_genre_mix_candidates
from services.genre_normalization import normalize_genre
from services.genre_taxonomy import FAMILIES, family_for_style
from services.personalized_recommendation_service import get_effective_genres, rank_genre_track_ids
from services.recommendation_service import build_wave_track_payload

_RU_STYLE_NAMES = {en.casefold(): ru for ru, en in FAMILIES.values()}
_RU_STYLE_NAMES["jungle"] = "Джангл"
_SNAPSHOT_TTL = 20 * 60
_MAX_SNAPSHOTS = 128
_SNAPSHOTS = OrderedDict()  # opaque token -> immutable server-owned run snapshot
_RUNS = {}  # (user, run, kind, id, revision) -> token
_CACHE_LOCK = threading.RLock()


def _key(value):
    return " ".join(str(value).replace("\ufeff", "").casefold().split()).replace("’", "'")


def _style_id(name):
    key = _key(normalize_genre(name) or "")
    slug = re.sub(r"[^a-z0-9]+", "-", key.replace("&", "and").replace("'", "")).strip("-")
    return slug or hashlib.sha256(key.encode()).hexdigest()[:16]


def _matches_projection(ids, indexed, loaded):
    """A later read must not serve a deleted, blocked or reclassified track."""
    for key in ids:
        row = loaded.get(key)
        original = indexed.get(key)
        if original is None or row is None or row.get("audio_review_blocked"):
            return False
        if row.get("genre") != original.get("genre") or row.get("auto_genres") != original.get("auto_genres"):
            return False
    return True


def _project_catalog(rows):
    family_defs = {}
    for family_id, (ru, en) in FAMILIES.items():
        family_defs[family_id] = {"kind": "family", "id": family_id, "name_ru": ru,
                                  "name_en": en, "aliases": [en, ru], "track_count": 0,
                                  "parent_id": None}

    style_names, style_track_ids, memberships = {}, defaultdict(set), {}
    ids_by_name = {}
    for track in rows:
        track_id = str(track["id"])
        style_ids = []
        for raw_name, _weight in get_effective_genres(track):
            style_id = ids_by_name.get(raw_name)
            if style_id is None:
                name = normalize_genre(raw_name)
                if not name:
                    continue
                style_id = ids_by_name[raw_name] = _style_id(name)
                style_names.setdefault(style_id, name)
            style_track_ids[style_id].add(track_id)
            if style_id not in style_ids:
                style_ids.append(style_id)
        if style_ids:
            memberships[track_id] = style_ids

    styles = []
    for style_id, name in style_names.items():
        normalized = _key(name)
        aliases = [name]
        if normalized == "drum & bass": aliases += ["Drum n Bass", "Drum'n'bass", "Drum & Bass"]
        if normalized == "boom bap": aliases.append("Boombap")
        if normalized == "bossa nova": aliases.append("Bossanova")
        if normalized == "jungle": aliases += ["Jungle", "джангл"]
        if normalized == "hip-hop": aliases += ["Hip hop", "Хип-хоп"]
        styles.append({"kind": "style", "id": style_id,
                       "name_ru": _RU_STYLE_NAMES.get(normalized, name), "name_en": name,
                       "aliases": list(dict.fromkeys(aliases)),
                       "track_count": len(style_track_ids[style_id]),
                       "parent_id": family_for_style(name)})

    for family_id, family in family_defs.items():
        track_ids = set()
        for style in styles:
            if style["parent_id"] == family_id:
                track_ids.update(style_track_ids[style["id"]])
        family["track_count"] = len(track_ids)
    families = sorted((item for item in family_defs.values() if item["track_count"]),
                      key=lambda item: (-item["track_count"], item["id"]))
    styles.sort(key=lambda item: (-item["track_count"], _key(item["name_en"]), item["id"]))
    version_source = [(str(row["id"]), row.get("genre"), row.get("auto_genres")) for row in rows]
    version = hashlib.sha256(json.dumps([version_source, memberships, styles], sort_keys=True, default=str).encode()).hexdigest()[:24]
    return {"version": version, "families": families, "styles": styles, "memberships": memberships}


def build_catalog():
    return _project_catalog(_catalog_rows())


def search_styles(catalog, query):
    q = _key(query)
    if not q:
        return []
    return [style for style in catalog["styles"]
            if any(q in _key(value) for value in
                   (style["name_ru"], style["name_en"], *style["aliases"]))]


def _purge_snapshots(now=None):
    with _CACHE_LOCK:
        now = time.monotonic() if now is None else now
        expired = [token for token, state in _SNAPSHOTS.items() if state["expires"] <= now]
        for token in expired:
            _drop_snapshot(token)
        while len(_SNAPSHOTS) > _MAX_SNAPSHOTS:
            _drop_snapshot(next(iter(_SNAPSHOTS)))


def _drop_snapshot(token):
    with _CACHE_LOCK:
        state = _SNAPSHOTS.pop(token, None)
        if state:
            run_key = state["run_key"]
            if _RUNS.get(run_key) == token:
                _RUNS.pop(run_key, None)


def _insert_or_get_snapshot(user_id, run_id, kind, ident, catalog, excluded, limit, ids):
    run_key = (str(user_id), run_id, kind, ident, catalog["version"])
    with _CACHE_LOCK:
        _purge_snapshots()
        # Another request may have finished ranking this run while this one
        # was outside the lock. Reuse its snapshot to make first-page retries
        # idempotent and avoid divergent cursors.
        existing_token = _RUNS.get(run_key)
        existing = _SNAPSHOTS.get(existing_token) if existing_token else None
        if existing:
            if existing["exclude"] != frozenset(excluded) or existing["limit"] != limit:
                return None, None, 409
            existing["expires"] = time.monotonic() + _SNAPSHOT_TTL
            return existing_token, existing, 200
        token = secrets.token_urlsafe(24)
        state = {"user": str(user_id), "run_id": run_id, "kind": kind, "id": ident,
                 "revision": catalog["version"], "exclude": frozenset(excluded),
                 "limit": limit, "ids": tuple(ids), "allowed_offsets": {0},
                 "run_key": run_key, "expires": time.monotonic() + _SNAPSHOT_TTL}
        _SNAPSHOTS[token] = state
        _RUNS[run_key] = token
        _purge_snapshots()
        return token, state, 200


def _rank_mix(user_id, kind, ident, catalog, indexed, excluded):
    if kind == "style":
        chosen = [style for style in catalog["styles"] if style["id"] == ident]
    else:
        if not any(family["id"] == ident for family in catalog["families"]):
            return None, 404
        chosen = [style for style in catalog["styles"] if style["parent_id"] == ident]
    if not chosen:
        return None, 404
    chosen_ids = {style["id"] for style in chosen}
    candidate_ids = {key for key, styles in catalog["memberships"].items() if chosen_ids.intersection(styles)}
    # Keep the original iteration order for the random draw associated with each ID.
    eligible = [key for key in candidate_ids if key not in excluded]
    candidates = get_genre_mix_candidates(eligible)
    if not _matches_projection(eligible, indexed, candidates):
        return None, 409
    ordered_ids = rank_genre_track_ids(
        user_id, genre="", target_genres={style["name_en"] for style in chosen},
        limit=len(eligible), exclude_ids=excluded, catalog=[candidates[key] for key in eligible],
        preserve_full_coverage=True, randomize=True,
    )
    return ordered_ids, 200


def _page_tracks(user_id, page_ids, indexed, base_url):
    if not page_ids:
        return []
    # Page metadata, credits and visible likes belong to one short snapshot.
    # Ranking (including Qdrant I/O) has already finished.
    with read_connection() as conn:
        rows = db.get_tracks_by_ids(page_ids, conn=conn)
        if not _matches_projection(page_ids, indexed, rows):
            return None
        favorites = interactions.get_favorite_ids_for_tracks(user_id, page_ids, conn=conn)
    return [build_wave_track_payload(SimpleNamespace(id=key, payload={}, score=0),
                                     base_url, favorites, db_track=rows[key]) for key in page_ids]


def genre_page(user_id, request, base_url=""):
    kind, ident = request.get("kind"), str(request.get("id", ""))
    limit = int(request.get("limit", 20))
    run_id = str(request.get("run_id") or "")
    if not run_id or limit < 1 or limit > 100 or kind not in {"style", "family"}:
        return None, 422

    rows = _catalog_rows()
    catalog = _project_catalog(rows)
    indexed = {str(row["id"]): row for row in rows}
    cursor = request.get("cursor")
    excluded = set(map(str, request.get("exclude_ids") or []))
    run_key = (str(user_id), run_id, kind, ident, catalog["version"])
    if cursor:
        try:
            token, offset = cursor.rsplit(".", 1)
            offset = int(offset)
        except (ValueError, AttributeError):
            return None, 409
        with _CACHE_LOCK:
            _purge_snapshots()
            state = _SNAPSHOTS.get(token)
            if (not state or state["user"] != str(user_id) or state["run_id"] != run_id or
                    state["kind"] != kind or state["id"] != ident or
                    state["revision"] != catalog["version"] or state["limit"] != limit or
                    offset not in state["allowed_offsets"]):
                return None, 409
            state["expires"] = time.monotonic() + _SNAPSHOT_TTL
        # Exclusions are frozen on page one and must not be changed later.
        if excluded and frozenset(excluded) != state["exclude"]:
            return None, 409
        ordered_ids = state["ids"]
    else:
        with _CACHE_LOCK:
            _purge_snapshots()
            existing_token = _RUNS.get(run_key)
            state = _SNAPSHOTS.get(existing_token) if existing_token else None
            if state:
                state["expires"] = time.monotonic() + _SNAPSHOT_TTL
        if state:
            if state["exclude"] != frozenset(excluded) or state["limit"] != limit:
                return None, 409
            token, ordered_ids, offset = existing_token, state["ids"], 0
        else:
            ordered_ids, status = _rank_mix(user_id, kind, ident, catalog, indexed, excluded)
            if status != 200:
                return None, status
            token, state, status = _insert_or_get_snapshot(
                user_id, run_id, kind, ident, catalog, excluded, limit, ordered_ids)
            if status != 200:
                return None, status
            ordered_ids = state["ids"]
            offset = 0

    page_ids = ordered_ids[offset:offset + limit]
    tracks = _page_tracks(user_id, page_ids, indexed, base_url)
    if tracks is None:
        return None, 409
    next_offset = offset + len(page_ids)
    exhausted = next_offset >= len(ordered_ids)
    if not exhausted:
        with _CACHE_LOCK:
            _purge_snapshots()
            current_state = _SNAPSHOTS.get(token)
            if current_state is None:
                return None, 409
            current_state["allowed_offsets"].add(next_offset)
            current_state["expires"] = time.monotonic() + _SNAPSHOT_TTL
    return {"tracks": tracks, "exhausted": exhausted,
            "next_cursor": None if exhausted else f"{token}.{next_offset}"}, 200
