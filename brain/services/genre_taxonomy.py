"""Puuk families shared by Discogs inference, catalog membership and Aurora."""
from collections import defaultdict
import json
import logging
from pathlib import Path

from services.genre_normalization import normalize_genre

DISCOGS_MODEL = "genre_discogs400-discogs-effnet-1"
FAMILIES = {
    "electronic": ("Электроника", "Electronic"),
    "hip-hop": ("Хип-хоп", "Hip-Hop"),
    "pop": ("Поп", "Pop"),
    "latin": ("Латина", "Latin"),
    "ambient": ("Эмбиент", "Ambient"),
    "rock": ("Рок", "Rock"),
    "folk-country": ("Фолк и кантри", "Folk & Country"),
    "funk-disco": ("Фанк и диско", "Funk & Disco"),
    "rnb-soul": ("R&B и соул", "R&B & Soul"),
    "jazz": ("Джаз", "Jazz"),
    "reggae": ("Регги", "Reggae"),
    "soundtracks": ("Саундтреки", "Soundtracks"),
    "blues": ("Блюз", "Blues"),
    "classical": ("Классика", "Classical"),
    "brass-military": ("Духовая музыка", "Brass & Military"),
    "children": ("Детская музыка", "Children's Music"),
}

_ROOTS = {
    "Electronic": "electronic", "Hip Hop": "hip-hop", "Rock": "rock",
    "Jazz": "jazz", "Reggae": "reggae", "Pop": "pop", "Latin": "latin",
    "Folk, World, & Country": "folk-country", "Funk / Soul": "rnb-soul",
    "Stage & Screen": "soundtracks", "Blues": "blues", "Classical": "classical",
    "Brass & Military": "brass-military", "Children's": "children",
    "Non-Music": None,
}

# Editorial choices take precedence over Discogs roots. Include file-only styles.
_OVERRIDES = {
    "electronic": (
        "Vaporwave", "Industrial", "Trip Hop", "Electro", "Synthwave", "Dance & EDM",
        "Dance", "EDM", "Hypertrance", "Sextrance", "Trancegaze", "UK Hardcore",
        "Nu-Disco", "EmoTrance", "Nightcore", "Tr5nce", "Trance5",
    ),
    "hip-hop": ("Rusrap", "Phonk"),
    "pop": ("Dance-pop", "Synth-pop", "Electropop"),
    "latin": ("Bossa Nova", "Baile Funk"),
    "ambient": ("Ambient", "Illbient", "New Age", "Dark Ambient", "Drone"),
    "funk-disco": ("Disco", "Funk", "Boogie", "P.Funk", "Free Funk",
                   "Euro-Disco", "Italo-Disco"),
    "rnb-soul": ("RnB/Swing", "R&B", "Rhythm & Blues"),
    "jazz": ("Acid Jazz", "Future Jazz"),
}


def _load_labels():
    path = Path(__file__).resolve().parents[1] / f"{DISCOGS_MODEL}.json"
    try:
        labels = json.loads(path.read_text(encoding="utf-8"))["classes"]
        if len(labels) == 400 and all(isinstance(s, str) and "---" in s for s in labels):
            return tuple(labels)
    except (OSError, ValueError, KeyError, TypeError):
        pass
    logging.getLogger(__name__).error("Discogs class list unavailable")
    return ()


DISCOGS_LABELS = _load_labels()


def _style_key(name):
    return (normalize_genre(name) or "").casefold()


def _build_families():
    candidates = defaultdict(set)
    for label in DISCOGS_LABELS:
        root, style = label.split("---", 1)
        candidates[_style_key(style)].add(_ROOTS.get(root))
    # A bare tag cannot distinguish Rock---Hardcore from Electronic---Hardcore.
    result = {key: next(iter(roots)) for key, roots in candidates.items() if len(roots) == 1}
    result.pop("instrumental", None)
    for family, (_, name) in FAMILIES.items():
        result[_style_key(name)] = family
    for family, styles in _OVERRIDES.items():
        result.update({_style_key(style): family for style in styles})
    return result


_STYLE_FAMILIES = _build_families()


def family_for_style(name):
    return _STYLE_FAMILIES.get(_style_key(name))


def family_for_label(label):
    """The original root is known for a vector coordinate, unlike a bare tag."""
    root, style = label.split("---", 1)
    return family_for_style(style) or _ROOTS.get(root)


# Each Discogs coordinate retains its root, but aliases such as Deep House and
# House count as just one style when looking for independent support.
_COORDINATES = tuple(
    (_style_key(label.split("---", 1)[1]), family_for_label(label))
    for label in DISCOGS_LABELS
)


def infer_family(scores):
    """Return one broad tag for a track without confident styles, or abstain.

    Qdrant's cosine collection discards absolute confidence. Use the share
    of squared magnitude in related styles, invariant under L2 normalization.
    The returned confidence is a ranking weight, not a model probability.
    """
    if not _COORDINATES or not isinstance(scores, (list, tuple)) or len(scores) != len(_COORDINATES):
        return None
    if not all(type(v) in (float, int) and 0 <= v <= 1 for v in scores):
        return None
    energy = sum(v * v for v in scores)
    peak = max(scores)
    if not energy or peak * peak < 0.08 * energy:
        return None

    # Limit both the global shortlist and each family's votes. Summing all
    # 106 Electronic classes would systematically favor large families.
    seen = set()
    support = defaultdict(list)
    for i in sorted(range(len(scores)), key=scores.__getitem__, reverse=True):
        score = scores[i]
        if len(seen) == 6 or score < peak / 3:
            break
        style, family = _COORDINATES[i]
        if style in seen:
            continue
        if not seen and family is None:
            return None  # The strongest class is Non-Music.
        seen.add(style)
        if len(support[family]) < 3:
            support[family].append(score * score)

    totals = {family: sum(votes) for family, votes in support.items()}
    winner = max(totals, key=totals.get)
    best = totals.pop(winner)
    if not winner or len(support[winner]) < 2 or best < 0.20 * energy:
        return None
    if best < 1.25 * max(totals.values(), default=0):
        return None
    return {"name": FAMILIES[winner][1], "confidence": round(min(1.0, best / energy), 4),
            "source": "family_consensus"}
