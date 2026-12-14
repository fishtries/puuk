"""Read-only color and subtitle hints, independent of genre membership and ranking."""
import logging
import math

import db
from config import COLLECTION_NAME
from services.genre_taxonomy import DISCOGS_LABELS, FAMILIES, family_for_label, family_for_style, infer_family
from services.media_locations import qdrant_point_id
from services.personalized_recommendation_service import get_effective_genres
from services.recommendation_service import client


def _hint(family, style):
    hint = {"aurora_family": family}
    if style and style.casefold() != FAMILIES[family][1].casefold():
        hint["aurora_style"] = style
    return hint


def _label_hint(label):
    _, _, style = label.partition("---")
    # Ambient, disco and other Puuk families can share a Discogs root.
    family = family_for_label(label)
    return _hint(family, style) if family else None


def tag_hint(track):
    primary = None
    for name, _ in get_effective_genres(track):
        family = family_for_style(name)
        if not family or (primary and primary["aurora_family"] != family):
            continue
        primary = _hint(family, name)
        if "aurora_style" in primary:
            break
    return primary


def point_hint(point):
    """Use the analysis already attached to a recommendation without querying Qdrant."""
    payload = getattr(point, "payload", None) or {}
    if payload.get("needs_embedding"):
        return None
    hint = tag_hint({"auto_genres": payload.get("auto_genres")})
    if hint:
        return hint

    # The worker stores the same mean Discogs scores before thresholding.
    # Cosine normalization preserves their order, but not their confidence.
    vector = getattr(point, "vector", None)
    if not isinstance(vector, list) or len(vector) != 400:
        return None
    if not all(isinstance(v, (int, float)) and math.isfinite(v) for v in vector):
        return None
    if inferred := infer_family(vector):
        return tag_hint({"auto_genres": [inferred]})
    best = max(range(len(vector)), key=vector.__getitem__)
    return _label_hint(DISCOGS_LABELS[best]) if DISCOGS_LABELS and vector[best] > 0 else None


def track_hint(track_id):
    """Resolve manual plays and already-issued queues missing the palette hint."""
    track = db.get_tracks_by_ids([track_id]).get(track_id)
    if not track or track.get("audio_review_blocked"):
        return None
    hint = tag_hint(track)
    point_id = qdrant_point_id(track_id)
    if hint or point_id is None:
        return hint
    try:
        points = client.retrieve(
            collection_name=COLLECTION_NAME, ids=[point_id], timeout=2,
            with_payload=["needs_embedding", "auto_genres"], with_vectors=True,
        )
    except Exception:
        logging.getLogger(__name__).warning("Aurora analysis unavailable", exc_info=True)
        return None
    return point_hint(points[0]) if points else None
