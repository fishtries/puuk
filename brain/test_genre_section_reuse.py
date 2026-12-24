import test_db_path  # noqa: F401

from contextlib import closing
from collections import Counter
import random
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest

import db
from repositories import interactions, wave
from services import personalized_recommendation_service as genres
from services import recommendation_service as recommendations


GENRES = ("Jazz", "Pop", "Rock")


@pytest.fixture
def library(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "test.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    user = db.create_user("genre-sections", "hash")
    for genre in GENRES:
        for n in range(8):
            tid = f"{genre}-{n}"
            db.add_or_update_track(tid, f"{tid}.mp3", tid, None, f"Artist {tid}", genre=genre)
        db.add_favorite(user, f"{genre}-1")
        db.add_favorite(user, f"{genre}-2")
        db.add_dislike(user, f"{genre}-5")
        db.add_history(user, f"{genre}-6")
    db.add_or_update_track("both", "both.mp3", "Both", None, "Duo", genre="Jazz/Rock")
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE user_favorites SET before_taste_reset=1 WHERE track_id LIKE '%-2'")
        conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id LIKE '%-7'")
    catalog = db.get_catalog_tracks()
    points = [SimpleNamespace(id=row["id"], payload={"bpm": 120},
                              score=0.9 if row["id"] == "both" else 0.5) for row in catalog]
    query = Mock(return_value=SimpleNamespace(points=points))
    monkeypatch.setattr(genres.client, "query_points", query)
    monkeypatch.setattr(genres, "get_or_compute_user_embedding_fresh",
                        lambda *_: np.ones(400, dtype=np.float32))
    return user, catalog, query


def _spy(monkeypatch, module, name):
    wrapped = Mock(wraps=getattr(module, name))
    monkeypatch.setattr(module, name, wrapped)
    return wrapped


def test_three_sections_match_independent_playlists_and_share_successes(library, monkeypatch):
    user, catalog, query = library
    visible = [row for row in catalog if not row["audio_review_blocked"]]
    expected, used = [], set()
    for genre in GENRES:
        playlist = genres.generate_genre_playlist(user, genre, catalog=visible, exclude_ids=used)
        expected.append(playlist)
        used.update(track["id"] for track in playlist)

    query.reset_mock()
    history = _spy(monkeypatch, db, "get_user_listening_history")
    dislikes = _spy(monkeypatch, db, "get_user_dislike_ids")
    taste = _spy(monkeypatch, db, "get_favorite_track_ids")
    likes = _spy(monkeypatch, interactions, "get_favorite_ids_for_tracks")
    recent = _spy(monkeypatch, recommendations, "get_recent_artist_counts")
    effective = _spy(monkeypatch, genres, "get_effective_genres")
    sections = genres.get_personalized_genre_sections(user, catalog=catalog)

    assert [section["genre"] for section in sections] == list(GENRES)
    assert [section["tracks"] for section in sections] == expected
    assert {row["id"] for rows in expected for row in rows} == {
        f"{genre}-{n}" for genre in GENRES for n in range(5)
    } | {"both"}
    assert sum(len(rows) for rows in expected) == len(used)
    for rows in expected:
        liked = {track["id"][-1]: track["score"] for track in rows if track["is_liked"]}
        assert liked == {"1": 0.65, "2": 0.5}
    assert all(point.score == 0.5 for point in query.return_value.points if point.id != "both")
    calls = Counter(id(arg.args[0]) for arg in effective.call_args_list)
    assert all(calls[id(row)] == 1 for row in visible)
    history.assert_called_once_with(user)
    dislikes.assert_called_once_with(user)
    taste.assert_called_once_with(user, for_taste=True)
    likes.assert_called_once_with(user, used)
    recent.assert_called_once_with(user, limit=5)
    query.assert_called_once()
    assert query.call_args.kwargs["query_filter"].must[0].match.value is False
    assert genres.get_personalized_genre_sections(user, catalog=catalog) == sections
    assert query.call_count == 2


@pytest.mark.parametrize("failure", ["query", "embedding", "no_embedding", "empty"])
def test_only_successful_queries_are_reused(library, monkeypatch, failure):
    user, catalog, query = library
    vector = np.ones(400, dtype=np.float32)
    if failure == "query":
        query.side_effect = [RuntimeError("offline"), query.return_value]
    elif failure == "empty":
        query.return_value = SimpleNamespace(points=[])
    else:
        first = None if failure == "no_embedding" else RuntimeError("unavailable")
        monkeypatch.setattr(genres, "get_or_compute_user_embedding_fresh",
                            Mock(side_effect=[first, vector, vector]))
    sections = genres.get_personalized_genre_sections(user, catalog=catalog)
    assert query.call_count == (2 if failure == "query" else 1)
    assert len(sections) == 3
    assert sections[0]["tracks"][0]["score"] == 0.15
    expected = 0.15 if failure == "empty" else 0.65
    assert [section["tracks"][0]["score"] for section in sections[1:]] == [expected] * 2


def test_artist_history_failure_does_not_disable_later_sections(library, monkeypatch):
    user, catalog, _ = library
    artist = next(row["artist_id"] for row in catalog if row["id"] == "Pop-1")
    counts = Mock(side_effect=[RuntimeError("unavailable"), {artist: 2}])
    monkeypatch.setattr(recommendations, "get_recent_artist_counts", counts)
    sections = genres.get_personalized_genre_sections(user, catalog=catalog)
    assert counts.call_count == 2
    assert sections[1]["tracks"][0]["score"] == 0.55


def test_updated_vector_is_queried_again_even_if_mutated_in_place(library, monkeypatch):
    user, catalog, query = library
    vector = np.ones(400, dtype=np.float32)

    def refresh(*_):
        if query.call_count == 1:
            vector[0] = 0.75
        return vector

    monkeypatch.setattr(genres, "get_or_compute_user_embedding_fresh", refresh)
    genres.get_personalized_genre_sections(user, catalog=catalog)
    assert [args.kwargs["query"][0] for args in query.call_args_list] == [1.0, 0.75]


def test_dislike_arriving_during_first_query_refreshes_later_sections(library):
    user, catalog, query = library

    def change_taste(**_):
        if query.call_count == 1:
            db.add_dislike(user, "Pop-1")
        return query.return_value

    query.side_effect = change_taste
    sections = genres.get_personalized_genre_sections(user, catalog=catalog)
    assert query.call_count == 2
    assert sections[1]["genre"] == "Pop"
    assert all(track["id"] != "Pop-1" for track in sections[1]["tracks"])


def test_dislike_during_catalog_scan_excludes_track_after_section_threshold(library, monkeypatch):
    user, catalog, _ = library
    candidates = [row for row in catalog if row["id"].startswith("Jazz-")][:5]
    effective = genres.get_effective_genres

    def dislike_during_scan(track):
        if track is candidates[0]:
            db.add_dislike(user, candidates[-1]["id"])
        return effective(track)

    monkeypatch.setattr(genres, "get_effective_genres", dislike_during_scan)
    sections = genres.get_personalized_genre_sections(user, catalog=candidates)
    assert [section["genre"] for section in sections] == ["Jazz"]
    assert {t["id"] for t in sections[0]["tracks"]} == {t["id"] for t in candidates[:-1]}


def test_catalog_edit_invalidates_recent_artist_counts(library):
    user, catalog, query = library

    def change_artist(**_):
        if query.call_count == 1:
            db.update_track_metadata("Jazz-6", "Jazz-6", "Artist Pop-1", None, None)
        return query.return_value

    query.side_effect = change_artist
    sections = genres.get_personalized_genre_sections(user, catalog=catalog)
    assert query.call_count == 2
    assert sections[1]["tracks"][0]["score"] == 0.6


def test_revision_change_during_embedding_prevents_stale_query_hit(library, monkeypatch):
    user, catalog, query = library

    def refresh(*_):
        if query.call_count == 1:
            db.add_dislike(user, "Rock-1")
        return np.ones(400, dtype=np.float32)

    monkeypatch.setattr(genres, "get_or_compute_user_embedding_fresh", refresh)
    sections = genres.get_personalized_genre_sections(user, catalog=catalog)
    assert query.call_count == 3
    assert all(track["id"] != "Rock-1" for track in sections[2]["tracks"])


def test_revision_error_disables_reuse(library, monkeypatch):
    user, catalog, query = library
    monkeypatch.setattr(wave, "wave_input_versions", Mock(side_effect=RuntimeError("busy")))
    assert len(genres.get_personalized_genre_sections(user, catalog=catalog)) == 3
    assert query.call_count == 3


@pytest.mark.parametrize("randomize", [False, True])
def test_id_ranking_keeps_order_and_rng_without_payloads(library, monkeypatch, randomize):
    user, catalog, _ = library
    rng = random.Random(42)
    monkeypatch.setattr(genres, "random", rng)
    options = dict(genre="", limit=len(catalog), target_genres=set(GENRES), exclude_ids={"Jazz-4"},
                   randomize=randomize, preserve_full_coverage=True)
    expected = genres.generate_genre_playlist(user, catalog=catalog, **options)
    expected_state = rng.getstate()
    rng.seed(42)
    credits = _spy(monkeypatch, recommendations, "get_credit_states")
    hydration = _spy(monkeypatch, db, "get_tracks_by_ids")
    likes = _spy(monkeypatch, interactions, "get_favorite_ids_for_tracks")
    payload = _spy(monkeypatch, genres, "build_wave_track_payload")
    if randomize:
        fields = ("id", "genre", "auto_genres", "album", "artists")
        catalog = [{field: row[field] for field in fields} for row in catalog]
    ordered = genres.rank_genre_track_ids(user, catalog=catalog, **options)
    assert ordered == [track["id"] for track in expected]
    assert rng.getstate() == expected_state
    credits.assert_called_once()
    hydration.assert_not_called()
    likes.assert_not_called()
    payload.assert_not_called()
