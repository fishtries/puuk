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
from repositories.recording_reviews import blocked_track_ids
from services.genre_normalization import normalize_genre
from services.personalized_recommendation_service import get_effective_genres, generate_genre_playlist
from services.recommendation_service import build_wave_track_payload

_FAMILY_STYLES = {
    "electronic": ("Электроника", "Electronic", "House|Drum & Bass|Jungle|Vaporwave|Breakbeat|Big Beat|Breakcore|Breaks|Techno|Downtempo|Electro House|Juke|Speedcore|Electronic|Industrial|Speed Garage|UK Garage|Trip Hop|Electro|Gabber|Synthwave|Chiptune|Dance & EDM|Euro House|Ghetto House|Happy Hardcore|Tropical House|Chillwave|Dance|Dubstep|Garage House|Hypertrance|Sextrance|Trance|Trancegaze|UK Hardcore|Nu-Disco|Bassline|Deep Techno|Dub Techno|EBM|EmoTrance|Eurodance|Halftime|Hands Up|Hard House|Hardstyle|Italo House|Italodance|Nightcore|Progressive Breaks|Rhythmic Noise|Tech Trance|Tr5nce|Trance5"),
    "hip-hop": ("Хип-хоп", "Hip-Hop", "Trap|Cloud Rap|Boom Bap|Rusrap|Gangsta|Horrorcore|Jazzy Hip-Hop|Hip-Hop|Hardcore Hip-Hop|Britcore|Crunk|G-Funk|Phonk|Pop Rap|Turntablism"),
    "pop": ("Поп", "Pop", "K-pop|Pop|Dance-pop|J-pop"),
    "latin": ("Латина", "Latin", "Rumba|Salsa|Son|Afro-Cuban|Boogaloo|Cubano|Latin|Samba|Baile Funk|Batucada|Bossa Nova|Cha-Cha|Guaguancó|Merengue|MPB|Reggaeton"),
    "ambient": ("Эмбиент", "Ambient", "Ambient|Illbient|New Age|Dark Ambient"),
    "rock": ("Рок", "Rock", "Alternative Rock|Indie Rock|Punk|Dream Pop|Hard Rock|Nu Metal|Pop Rock|Rock|Rock & Roll|Shoegaze|Twist"),
    "folk-country": ("Фолк и кантри", "Folk & Country", "Flamenco|Country"),
    "funk-disco": ("Фанк и диско", "Funk & Disco", "Disco|Funk|Boogie"),
    "rnb-soul": ("R&B и соул", "R&B & Soul", "New Jack Swing|RnB/Swing|Soul|Contemporary R&B"),
    "jazz": ("Джаз", "Jazz", "Jazz-Funk|Acid Jazz|Future Jazz"),
    "reggae": ("Регги", "Reggae", "Ragga"),
    "soundtracks": ("Саундтреки", "Soundtracks", "Soundtrack|Score"),
}
_RU_STYLE_NAMES = {"jungle": "Джангл"}
_ALIAS_CANONICAL = {
    "drum n bass": "Drum & Bass", "drum'n'bass": "Drum & Bass", "drum 'n' bass": "Drum & Bass",
    "boombap": "Boom Bap", "bossanova": "Bossa Nova", "джангл": "Jungle",
    "rusrap": "Rusrap", "hip hop": "Hip-Hop",
}
_SNAPSHOT_TTL = 20 * 60
_MAX_SNAPSHOTS = 128
_SNAPSHOTS = OrderedDict()  # opaque token -> immutable server-owned run snapshot
_RUNS = {}  # (user, run, kind, id, revision) -> token
_CACHE_LOCK = threading.RLock()


def _key(value):
    return " ".join(str(value).replace("\ufeff", "").casefold().split()).replace("’", "'")


def _canonical_name(value):
    key = _key(value)
    if key in _ALIAS_CANONICAL:
        return _ALIAS_CANONICAL[key]
    return normalize_genre(value) or ""


_STYLE_FAMILIES = {
    _key(_canonical_name(name)): family_id
    for family_id, (_, _, styles) in _FAMILY_STYLES.items()
    for name in styles.split("|")
}


def family_for_style(name):
    return _STYLE_FAMILIES.get(_key(_canonical_name(name)))


def _style_id(name):
    key = _key(_canonical_name(name))
    slug = re.sub(r"[^a-z0-9]+", "-", key.replace("&", "and").replace("'", "")).strip("-")
    return slug


def _catalog_rows():
    blocked = {str(value) for value in blocked_track_ids()}
    return [track for track in db.get_catalog_tracks()
            if str(track.get("id")) not in blocked and not track.get("audio_review_blocked")]


def _project_catalog(rows):
    family_defs = {}
    for family_id, (ru, en, _) in _FAMILY_STYLES.items():
        family_defs[family_id] = {"kind": "family", "id": family_id, "name_ru": ru,
                                  "name_en": en, "aliases": [en, ru], "track_count": 0,
                                  "parent_id": None}

    style_names, style_track_ids, memberships = {}, defaultdict(set), {}
    for track in rows:
        track_id = str(track["id"])
        style_ids = []
        for raw_name, _weight in get_effective_genres(track):
            name = _canonical_name(raw_name)
            if not name:
                continue
            style_id = _style_id(name)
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
                       "parent_id": _STYLE_FAMILIES.get(normalized)})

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
    version = hashlib.sha256(json.dumps([version_source, memberships], sort_keys=True, default=str).encode()).hexdigest()[:24]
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


def genre_page(user_id, request, base_url=""):
    rows = _catalog_rows()
    catalog = _project_catalog(rows)
    kind, ident = request.get("kind"), str(request.get("id", ""))
    limit = int(request.get("limit", 20))
    run_id = str(request.get("run_id") or "")
    if not run_id or limit < 1 or limit > 100:
        return None, 422
    styles_by_id = {style["id"]: style for style in catalog["styles"]}
    families_by_id = {family["id"]: family for family in catalog["families"]}
    if kind not in {"style", "family"}:
        return None, 422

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
        excluded = set(state["exclude"])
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
            if kind == "style":
                style = styles_by_id.get(ident)
                if not style:
                    return None, 404
                chosen = [style]
            else:
                if ident not in families_by_id:
                    return None, 404
                chosen = [style for style in catalog["styles"] if style["parent_id"] == ident]
            chosen_ids = {style["id"] for style in chosen}
            excluded_ids = excluded
            rows_by_id = {str(row["id"]): row for row in rows}
            candidate_ids = {track_id for track_id, style_ids in catalog["memberships"].items()
                             if chosen_ids.intersection(style_ids)}
            candidates = [rows_by_id[track_id] for track_id in candidate_ids
                          if track_id not in excluded_ids and track_id in rows_by_id]
            target_genres = {style["name_en"] for style in chosen}
            ordered = generate_genre_playlist(
                user_id, genre="", target_genres=target_genres,
                limit=len(candidates), exclude_ids=excluded_ids,
                base_url=base_url, catalog=candidates, preserve_full_coverage=True,
            )
            ordered_ids = [str(track["id"]) for track in ordered]
            token, state, status = _insert_or_get_snapshot(
                user_id, run_id, kind, ident, catalog, excluded, limit, ordered_ids)
            if status != 200:
                return None, status
            ordered_ids = state["ids"]
            offset = 0

    page_ids = ordered_ids[offset:offset + limit]
    row_by_id = {str(row["id"]): row for row in rows}
    favorites = db.get_favorite_track_ids(user_id)
    tracks = [build_wave_track_payload(SimpleNamespace(id=track_id, payload={}, score=0),
                                       base_url, favorites, db_track=row_by_id[track_id])
              for track_id in page_ids if track_id in row_by_id]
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
