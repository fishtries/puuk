"""One mapping and one below-threshold decision across worker, API and mixes."""
from collections import defaultdict
import math
from types import SimpleNamespace

import test_db_path  # noqa: F401
import pytest

from services import aurora, genre_mixes
from services.audio_genre_classifier import AudioGenreClassifier
from services.genre_normalization import extract_genres, normalize_genre
from services.genre_taxonomy import (
    DISCOGS_LABELS, FAMILIES, family_for_label, family_for_style, infer_family,
)
from services.personalized_recommendation_service import get_effective_genres


def vector(**signals):
    values = [0.0] * 400
    for label, score in signals.items():
        values[DISCOGS_LABELS.index(label)] = score
    return values


def test_all_discogs_coordinates_have_a_known_policy():
    assert len(set(DISCOGS_LABELS)) == 400
    roots = defaultdict(set)
    for label in DISCOGS_LABELS:
        root, style = label.split("---")
        roots[normalize_genre(style)].add(root)
        if root == "Non-Music":
            assert family_for_label(label) is None
        else:
            assert family_for_label(label) in FAMILIES
    for name, sources in roots.items():
        if len(sources) == 1 and sources != {"Non-Music"} and name != "Instrumental":
            assert family_for_style(name) in FAMILIES, name
    for family, (_, name) in FAMILIES.items():
        assert family_for_style(name) == family


@pytest.mark.parametrize("name, expected", [
    ("Psychedelic Rock", "rock"), ("Europop", "pop"), ("City Pop", "pop"),
    ("Neo Soul", "rnb-soul"), ("Dance-pop", "pop"), ("Disco", "funk-disco"),
    ("Ambient", "ambient"), ("Drum n Bass", "electronic"), ("Conscious", "hip-hop"),
    ("Хип-хоп", "hip-hop"), ("Bossa Nova", "latin"), ("Nu-Disco", "electronic"),
    ("Baroque", "classical"), ("Delta Blues", "blues"), ("Marches", "brass-military"),
    ("Nursery Rhymes", "children"), ("Hardcore", None), ("Instrumental", None),
    ("Experimental", None), ("Comedy", None), ("Underdotnet", None),
])
def test_family_for_file_or_model_style(name, expected):
    assert family_for_style(name) == expected
    catalog = genre_mixes._project_catalog([{"id": 1, "genre": name}])
    assert catalog["styles"][0]["parent_id"] == expected


def test_source_categories_never_mask_music_tags():
    predictions = [{"name": "City Pop", "confidence": 0.6}]
    for tag in ("Music", " people & BLOGS ", "Entertainment", "Film & Animation", "✧", "Subgenre"):
        assert get_effective_genres({"genre": tag, "auto_genres": predictions}) == [("City Pop", 0.6)]
    assert get_effective_genres({"genre": "Music; Folk", "auto_genres": predictions}) == [("Folk", 1.0)]
    assert extract_genres("Music; Cut-up/DJ / RnB/Swing; People & Blogs") == ["Cut-up/DJ", "RnB/Swing"]
    assert extract_genres("Хип-хоп/рэп") == ["Hip-Hop"]
    assert extract_genres("Music Hall") == ["Music Hall"]


def test_consensus_is_a_family_without_a_fabricated_style():
    values = vector(**{"Rock---Indie Rock": 0.18, "Rock---Alternative Rock": 0.16,
                       "Rock---Pop Rock": 0.14, "Electronic---Techno": 0.19})
    classifier = AudioGenreClassifier()
    classifier.labels = list(DISCOGS_LABELS)
    result = classifier.predict(values)
    assert len(result) == 1 and result[0]["name"] == "Rock"
    assert result[0]["source"] == "family_consensus"
    assert 0 < result[0]["confidence"] <= 1
    normalized = [score / math.hypot(*values) for score in values]
    assert infer_family(normalized) == result[0]
    assert aurora.point_hint(SimpleNamespace(vector=normalized, payload={"auto_genres": []})) == {
        "aurora_family": "rock",
    }
    cat = genre_mixes._project_catalog([{"id": "a", "auto_genres": result}])
    assert cat["memberships"]["a"] == ["rock"]
    assert cat["families"][0]["id"] == "rock"
    values[DISCOGS_LABELS.index("Electronic---Techno")] = 0.3
    assert classifier.predict(values) == [{"name": "Techno", "confidence": 0.3}]


def test_consensus_rejects_noise_duplicates_and_ties():
    for values in [
        [], [0.01] * 400, [0.0] * 400, [float("nan")] * 400,
        vector(**{"Electronic---House": .17, "Electronic---Deep House": .16}),
        vector(**{"Rock---Indie Rock": .18}),
        vector(**{"Rock---Indie Rock": .18, "Rock---Pop Rock": .16,
                  "Electronic---Techno": .17, "Electronic---House": .16}),
        vector(**{"Non-Music---Interview": .19,
                  "Rock---Indie Rock": .18, "Rock---Pop Rock": .16}),
    ]:
        assert infer_family(values) is None


def test_many_weak_electronic_labels_cannot_outvote_strong_related_rock_styles():
    values = [0.019 if label.startswith("Electronic---") else 0.0 for label in DISCOGS_LABELS]
    values[DISCOGS_LABELS.index("Rock---Indie Rock")] = 0.18
    values[DISCOGS_LABELS.index("Rock---Pop Rock")] = 0.15
    assert infer_family(values)["name"] == "Rock"
