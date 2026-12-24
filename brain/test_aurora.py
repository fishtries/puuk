"""The visual genre hint is independent of playlist membership and ranking."""
from contextlib import closing
import json
from pathlib import Path
from types import SimpleNamespace
import uuid

import test_db_path  # noqa: F401
import pytest
from fastapi.testclient import TestClient

import db
from api import app
from auth import get_current_user
from routers import wave_recommendations
from services import aurora


def _point(label, **payload):
    labels = json.loads((Path(__file__).parent / "genre_discogs400-discogs-effnet-1.json").read_text())["classes"]
    vector = [0.0] * 400
    vector[labels.index(label)] = 0.12
    return SimpleNamespace(vector=vector, payload=payload)


@pytest.mark.parametrize("style,expected", [
    ("Hip Hop---Conscious", "hip-hop"),
    ("Rock---Pop Rock", "rock"),
    ("Electronic---Ambient", "ambient"),
    ("Electronic---Schranz", "electronic"),
])
def test_visual_family_below_tag_threshold(style, expected):
    hint = aurora.point_hint(_point(style, auto_genres=[]))
    assert hint["aurora_family"] == expected
    assert hint.get("aurora_style") == (None if expected == "ambient" else style.split("---")[1])


def test_subgenre_belongs_to_the_primary_family_and_does_not_repeat_it():
    tags = [{"name": name, "confidence": 0.8} for name in ("Rock", "Trap", "Punk")]
    assert aurora.tag_hint({"auto_genres": tags}) == {"aurora_family": "rock", "aurora_style": "Punk"}
    assert aurora.tag_hint({"auto_genres": tags[:2]}) == {"aurora_family": "rock"}


def test_placeholder_or_invalid_scores_never_pick_a_family():
    assert aurora.point_hint(_point("Rock---Pop Rock", needs_embedding=True)) is None
    for vector in [None, [1.0], [0.0] * 400, [float("nan")] * 400, {"other": []}]:
        assert aurora.point_hint(SimpleNamespace(payload={}, vector=vector)) is None


@pytest.fixture
def api_client(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "aurora.db"))
    db.init_db()
    user_id = db.get_user_by_username("admin")["id"]
    monkeypatch.setitem(app.dependency_overrides, get_current_user, lambda: {"id": user_id})
    return TestClient(app)


def test_lookup_requires_auth():
    assert TestClient(app).get(f"/api/genre-mixes/aurora/{uuid.uuid4()}").status_code == 401


def test_lookup_uses_audio_for_an_untagged_track_without_changing_metadata(api_client, monkeypatch):
    track_id = str(uuid.uuid4())
    db.add_or_update_track(track_id, "song.mp3", "Song", None, "Artist")
    before = db.get_track(track_id)
    calls = []

    def retrieve(**kwargs):
        calls.append(kwargs)
        return [_point("Hip Hop---Conscious")]

    monkeypatch.setattr(aurora.client, "retrieve", retrieve)
    path = "/api/genre-mixes/aurora/"
    assert api_client.get(path + track_id).json() == {"aurora_family": "hip-hop", "aurora_style": "Conscious"}
    assert calls[0]["ids"] == [track_id] and calls[0]["with_vectors"]
    assert db.get_track(track_id) == before
    assert api_client.get(path + str(uuid.uuid4())).json() == {"aurora_family": None}
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id=?", (track_id,))
    assert api_client.get(path + track_id).json() == {"aurora_family": None}
    assert len(calls) == 1


def test_queue_uses_existing_predictions_and_prefers_catalog_tags(api_client, monkeypatch):
    points = []
    for i, (tag, style) in enumerate([(None, "Cloud Rap"), (None, "Pop Rock"), ("Ambient", "Trap")]):
        track_id = str(uuid.uuid4())
        db.add_or_update_track(track_id, f"{i}.mp3", str(i), None, "Artist", genre=tag)
        points.append(SimpleNamespace(id=track_id, score=1, payload={
            "auto_genres": [{"name": style, "confidence": 0.9}],
        }))
    monkeypatch.setattr(wave_recommendations, "_start_queue", lambda *args, **kwargs: points)
    monkeypatch.setattr(aurora.client, "retrieve", lambda **kwargs: pytest.fail("unexpected network read"))
    response = api_client.get("/api/wave/queue?mode=start")
    assert response.status_code == 200
    assert [t["aurora_family"] for t in response.json()] == ["hip-hop", "rock", "ambient"]
    assert [t.get("aurora_style") for t in response.json()] == ["Cloud Rap", "Pop Rock", None]
    assert all("auto_genres" not in t and "vector" not in t for t in response.json())


def test_lookup_tolerates_unavailable_analysis(api_client, monkeypatch):
    track_id = str(uuid.uuid4())
    db.add_or_update_track(track_id, "offline.mp3", "Song", None, "Artist")

    def unavailable(**kwargs):
        raise TimeoutError

    monkeypatch.setattr(aurora.client, "retrieve", unavailable)
    assert api_client.get(f"/api/genre-mixes/aurora/{track_id}").json() == {"aurora_family": None}
