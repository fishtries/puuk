"""Characterize genre-mix versions, ranking inputs and page-only hydration."""
import test_db_path  # noqa: F401
from contextlib import closing
import json
import random
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import db
from repositories import artist_credits, tracks
from services import genre_mixes as mixes, personalized_recommendation_service as ranking


@pytest.fixture
def library(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "genres.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    user = db.create_user("mix_projection")
    monkeypatch.setattr(mixes, "_SNAPSHOTS", mixes._SNAPSHOTS.copy())
    monkeypatch.setattr(mixes, "_RUNS", {})
    mixes._SNAPSHOTS.clear()
    monkeypatch.setattr(ranking, "random", random.Random(334))
    monkeypatch.setattr(ranking, "get_or_compute_user_embedding_fresh", lambda *args: None)
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO albums(id,title) VALUES(42, 'Same album')")
        artist_credits.ingest_artist_credits(
            conn, "album", 42, artist_credits.CreditSource("tags", ["A", "B"]))
        for i, tag in enumerate(["Jungle", "Drum n Bass", "House", "Instrumental", "House", "Unknown",
                                 "Jungle", "Hip hop", "Джангл", "House", None, "House", "Jazz", "House"]):
            key = f"mix-{i}"
            db.add_or_update_track(
                key, key + ".mp3", f"T{i % 3}", 42 if i % 2 else None, "Raw",
                genre=tag, conn=conn,
                artist_source=artist_credits.CreditSource("tags", [f"Artist {i % 4}", "Second"]),
            )
        conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id='mix-0'")
        conn.execute("UPDATE tracks SET auto_genres=? WHERE id='mix-5'",
                     (json.dumps([{"name": "Jungle", "confidence": .9}]),))
        conn.execute("UPDATE tracks SET auto_genres='bad json' WHERE id='mix-10'")
        for key, names in [("mix-1", ["Manual", "Second"]), ("mix-2", [])]:
            before = artist_credits.get_credit_states("track", [key], conn=conn)[key]
            artist_credits.replace_artist_credits(
                conn, "track", key, [{"name": name} for name in names], expected_revision=before["revision"])
    return user, dict(kind="family", id="electronic", run_id="run", limit=3)


def test_narrow_catalog_keeps_original_version_memberships_and_title_ties(library, monkeypatch):
    wide = [r for r in db.get_catalog_tracks() if not r["audio_review_blocked"]]
    expected = mixes._project_catalog(wide)
    with_credits = Mock(wraps=tracks.hydrate_track_credits)
    monkeypatch.setattr(tracks, "hydrate_track_credits", with_credits)
    assert mixes.build_catalog() == expected
    assert list(mixes.build_catalog()["memberships"]) == list(expected["memberships"])
    assert "mix-0" not in expected["memberships"] and "mix-5" in expected["memberships"]
    with_credits.assert_not_called()


def test_only_visible_tracks_are_hydrated_and_serialized_including_retries(library, monkeypatch):
    user, params = library
    db.add_dislike(user, "mix-1")
    params["exclude_ids"] = ["mix-2"]
    db.add_favorite(user, "mix-6")
    db.add_history(user, "mix-8")
    wide = {t["id"]: t for t in db.get_catalog_tracks()}
    monkeypatch.setattr(ranking, "get_or_compute_user_embedding_fresh", lambda *args: [1.0])
    monkeypatch.setattr(ranking, "_query_genre_points", lambda vec: [
        SimpleNamespace(id=key, payload={"bpm": 121}, score=.9) for key in wide])
    serialize = Mock(wraps=mixes.build_wave_track_payload)
    monkeypatch.setattr(mixes, "build_wave_track_payload", serialize)
    discarded = Mock(wraps=ranking.build_wave_track_payload)
    monkeypatch.setattr(ranking, "build_wave_track_payload", discarded)
    hydrated = []
    hydrate = tracks.hydrate_track_credits

    def traced(rows, **kwargs):
        result = hydrate(rows, **kwargs)
        hydrated.append({row["id"] for row in result})
        return result

    monkeypatch.setattr(tracks, "hydrate_track_credits", traced)
    seen = []
    while True:
        page, status = mixes.genre_page(user, params, "https://host")
        assert status == 200
        retry = mixes.genre_page(user, params, "https://host")
        assert retry == (page, 200)
        keys = [item["id"] for item in page["tracks"]]
        assert hydrated == [set(keys), set(keys)]
        assert serialize.call_count == len(keys) * 2
        discarded.assert_not_called()
        hydrated.clear()
        serialize.reset_mock()
        for item in page["tracks"]:
            key = item["id"]
            assert item["artists"] == wide[key]["artists"]
            assert item["album_artists"] == wide[key]["album_artists"]
            assert item["is_liked"] is (key == "mix-6")
            assert item["score"] == 0 and item["bpm"] is None
        seen.extend(keys)
        if page["exhausted"]:
            break
        params["cursor"] = page["next_cursor"]
    assert sorted(seen) == sorted(f"mix-{i}" for i in [4, 5, 6, 8, 9, 11, 13])
    assert seen[-1] == "mix-8"


@pytest.mark.parametrize("change", [
    "UPDATE tracks SET audio_review_blocked=0 WHERE id='mix-0'",
    "UPDATE tracks SET audio_review_blocked=1 WHERE id='mix-9'",
    "UPDATE tracks SET title='Z' WHERE id='mix-9'",
    "UPDATE tracks SET auto_genres='[]' WHERE id='mix-5'",
    "UPDATE tracks SET genre='Jazz' WHERE id='mix-1'",
])
def test_cursor_checks_full_projection_without_relying_on_global_counter(library, change):
    user, params = library
    page, status = mixes.genre_page(user, params)
    assert status == 200 and page["next_cursor"]
    before = db.get_catalog_version()
    with closing(db.get_connection()) as conn, conn:
        conn.execute(change)
    assert db.get_catalog_version() == before
    assert mixes.genre_page(user, dict(params, cursor=page["next_cursor"])) == (None, 409)


def test_continuation_rereads_current_credits_likes_colors_and_revision(library):
    user, params = library
    page, status = mixes.genre_page(user, params)
    assert status == 200
    params["cursor"] = page["next_cursor"]
    before, status = mixes.genre_page(user, params)
    assert status == 200
    key = before["tracks"][0]["id"]
    db.add_favorite(user, key)
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE tracks SET cover_color='new',file_size=9,file_mtime_ns=11 WHERE id=?", (key,))
        current = artist_credits.get_credit_states("track", [key], conn=conn)[key]
        artist_credits.replace_artist_credits(
            conn, "track", key, [{"name": "Updated"}], expected_revision=current["revision"])
    updated, status = mixes.genre_page(user, params)
    assert status == 200
    assert updated["next_cursor"] == before["next_cursor"]
    assert [t["id"] for t in updated["tracks"]] == [t["id"] for t in before["tracks"]]
    first = updated["tracks"][0]
    assert first["artist"] == "Updated" and first["is_liked"] and first["cover_color"] == "new"
    assert first["audio_revision"] == "9:11"


def test_change_between_page_read_and_like_lookup_appears_together_on_retry(library, monkeypatch):
    user, params = library
    load = db.get_tracks_by_ids
    changed = []

    def edit_after_read(keys, **kwargs):
        rows = load(keys, **kwargs)
        if not changed:
            key = keys[0]
            with closing(db.get_connection()) as conn, conn:
                conn.execute("UPDATE tracks SET cover_color='updated' WHERE id=?", (key,))
                conn.execute("INSERT INTO user_favorites(user_id, track_id) VALUES(?, ?)", (user, key))
            changed.append(key)
        return rows

    monkeypatch.setattr(db, "get_tracks_by_ids", edit_after_read)
    first, status = mixes.genre_page(user, params)
    assert status == 200
    retry, status = mixes.genre_page(user, params)
    assert status == 200
    before, after = first["tracks"][0], retry["tracks"][0]
    assert before["id"] == after["id"] == changed[0]
    assert before["cover_color"] != "updated" and not before["is_liked"]
    assert after["cover_color"] == "updated" and after["is_liked"]
    assert first["next_cursor"] == retry["next_cursor"]


def test_paging_rejects_wrong_listener_and_changed_inputs_without_reranking(library, monkeypatch):
    user, params = library
    other = db.create_user("mix_other")
    params["exclude_ids"] = ["mix-1"]
    page, status = mixes.genre_page(user, params)
    assert status == 200 and page["next_cursor"]
    rank = Mock(side_effect=AssertionError("already ranked"))
    monkeypatch.setattr(mixes, "rank_genre_track_ids", rank)
    next_page = dict(params, cursor=page["next_cursor"])
    assert mixes.genre_page(other, next_page) == (None, 409)
    for query in (params, next_page):
        assert mixes.genre_page(user, dict(query, limit=2)) == (None, 409)
        assert mixes.genre_page(user, dict(query, exclude_ids=["mix-2"])) == (None, 409)
    del next_page["exclude_ids"]
    assert mixes.genre_page(user, next_page)[1] == 200
    rank.assert_not_called()


def test_empty_mix_and_unknown_scope_do_not_load_page_rows(library, monkeypatch):
    user, params = library
    load = Mock(side_effect=AssertionError("nothing to show"))
    monkeypatch.setattr(db, "get_tracks_by_ids", load)
    assert mixes.genre_page(user, dict(params, id="absent")) == (None, 404)
    assert mixes.genre_page(user, dict(params, kind="style", id="absent")) == (None, 404)
    params["exclude_ids"] = list(mixes.build_catalog()["memberships"])
    result = ({"tracks": [], "exhausted": True, "next_cursor": None}, 200)
    assert mixes.genre_page(user, params) == result
    assert mixes.genre_page(user, params) == result
    load.assert_not_called()


def test_artist_edit_during_recent_history_is_seen_by_ranking(library, monkeypatch):
    from services import recommendation_service as reco

    user, params = library
    points = []
    for key, name, score in [("g1", "A", 1.), ("g2", "B", .6), ("g3", "C", .2)]:
        db.add_or_update_track(key, key + ".mp3", key, None, name, genre="Trance")
        points.append(SimpleNamespace(id=key, payload={}, score=score))

    def edit(*args, **kwargs):
        with closing(db.get_connection()) as conn, conn:
            current = artist_credits.get_credit_states("track", ["g2"], conn=conn)["g2"]
            artist_credits.replace_artist_credits(
                conn, "track", "g2", [{"name": "A"}], expected_revision=current["revision"])
        return {}

    monkeypatch.setattr(reco, "get_recent_artist_counts", edit)
    monkeypatch.setattr(ranking, "get_or_compute_user_embedding_fresh", lambda *args: [1.0])
    monkeypatch.setattr(ranking, "_query_genre_points", lambda vec: points)
    page, status = mixes.genre_page(user, dict(params, kind="style", id="trance"))
    assert status == 200
    assert [t["id"] for t in page["tracks"]] == ["g1", "g3", "g2"]
    assert [t["artist"] for t in page["tracks"]] == ["A", "C", "A"]


@pytest.mark.parametrize("stage", ["ranking", "page"])
@pytest.mark.parametrize("change", ["audio_review_blocked=1", "genre='Other'", "auto_genres='[]'"])
def test_mixed_versions_are_rejected_before_publication(library, monkeypatch, stage, change):
    user, params = library
    owner, method = (mixes, "get_genre_mix_candidates") if stage == "ranking" else (db, "get_tracks_by_ids")
    original = getattr(owner, method)

    def mutate(keys, **kwargs):
        with closing(db.get_connection()) as conn, conn:
            conn.execute(f"UPDATE tracks SET {change} WHERE id=?", (keys[0],))
        return original(keys, **kwargs)

    monkeypatch.setattr(owner, method, mutate)
    render = Mock(wraps=mixes.build_wave_track_payload)
    monkeypatch.setattr(mixes, "build_wave_track_payload", render)
    assert mixes.genre_page(user, params) == (None, 409)
    render.assert_not_called()


def test_ranking_inputs_match_loaded_artists_and_albums_including_empty_credits(library):
    expected = {row["id"]: row for row in db.get_catalog_tracks() if not row["audio_review_blocked"]}
    inputs = tracks.get_genre_mix_candidates(list(reversed(expected)) + ["missing", "mix-0"])
    assert inputs == {key: {field: row[field] for field in ("id", "album", "genre", "auto_genres", "artists")}
                      for key, row in expected.items()}
    assert inputs["mix-2"]["artists"] == []
