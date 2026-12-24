"""Authenticated contract tests for the genre mix catalog and paging API."""
from contextlib import closing
import os
import random
import sys
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))
import test_db_path  # noqa: F401
import db
from security import hash_password
from fastapi.testclient import TestClient
from api import app
from repositories import interactions
from services import personalized_recommendation_service as recommendation
from services import genre_mixes
from services.genre_normalization import extract_genres, normalize_genre


def _track(genre, title=None, artist=None):
    track_id = "genre_mix_" + uuid.uuid4().hex[:12]
    db.add_or_update_track(track_id, f"{track_id}.mp3", title or track_id, None,
                           artist or "Artist " + track_id, genre=genre)
    return track_id


class GenreMixHttpTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        db.init_db()
        cls.client = TestClient(app)
        username = "genre_mix_" + uuid.uuid4().hex[:8]
        cls.user_id = db.create_user(username, hash_password("genre-pass"), role="admin")
        response = cls.client.post("/api/auth/login", json={"username": username, "password": "genre-pass"})
        cls.headers = {"Authorization": "Bearer " + response.json()["access_token"]}

    def setUp(self):
        self.a = _track("Jungle; Drum & Bass")
        self.b = _track("Jungle")
        self.c = _track("House")
        self.d = _track("Trap")
        self.e = _track("Hardcore")
        self.f = _track(None)
        self.g = _track("Jungle")
        self.track_ids = [self.a, self.b, self.c, self.d, self.e, self.f, self.g]
        self._current_run = None
        with closing(db.get_connection()) as conn, conn:
            conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id=?", (self.g,))
        genre_mixes._SNAPSHOTS.clear()
        genre_mixes._RUNS.clear()

    def tearDown(self):
        for track_id in self.track_ids:
            db.delete_track(track_id)

    def catalog(self):
        response = self.client.get("/api/genre-mixes/catalog", headers=self.headers)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def page(self, kind, ident, **extra):
        run_id = extra.pop("run_id", uuid.uuid4().hex)
        self._current_run = run_id
        body = {"kind": kind, "id": ident, "limit": 1, "run_id": run_id, **extra}
        return self.client.post("/api/genre-mixes/page", headers=self.headers, json=body)

    def test_auth_projection_search_names_and_g0_union(self):
        self.assertEqual(self.client.get("/api/genre-mixes/catalog").status_code, 401)
        catalog = self.catalog()
        styles = {s["id"]: s for s in catalog["styles"]}
        families = {f["id"]: f for f in catalog["families"]}
        self.assertEqual(styles["jungle"]["name_ru"], "Джангл")
        self.assertIn("джангл", [a.casefold() for a in styles["jungle"]["aliases"]])
        self.assertEqual(styles["jungle"]["track_count"], 2)
        self.assertEqual(styles["drum-and-bass"]["track_count"], 1)
        electronic_styles = {style["id"] for style in catalog["styles"]
                             if style["parent_id"] == "electronic"}
        expected_family_ids = {track_id for track_id, memberships in catalog["memberships"].items()
                               if electronic_styles.intersection(memberships)}
        self.assertEqual(families["electronic"]["track_count"], len(expected_family_ids))
        self.assertTrue({self.a, self.b, self.c}.issubset(expected_family_ids))
        self.assertEqual(styles["hardcore"]["parent_id"], None)
        self.assertNotIn(self.f, catalog["memberships"])
        self.assertNotIn(self.g, catalog["memberships"])
        self.assertEqual(genre_mixes.search_styles(catalog, "джангл")[0]["id"], "jungle")
        self.assertEqual(genre_mixes.search_styles(catalog, "Drum n Bass")[0]["id"], "drum-and-bass")

    def test_parent_exclusions_and_full_unique_ordered_coverage(self):
        catalog = self.catalog()
        electronic_styles = {style["id"] for style in catalog["styles"]
                             if style["parent_id"] == "electronic"}
        all_electronic = {track_id for track_id, memberships in catalog["memberships"].items()
                          if electronic_styles.intersection(memberships)}
        response = self.page("family", "electronic", exclude_ids=sorted(all_electronic - {self.c}))
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual([row["id"] for row in response.json()["tracks"]], [self.c])
        self.assertTrue(response.json()["exhausted"])
        mix = self.page("family", "electronic")
        seen = []
        while True:
            data = mix.json()
            seen.extend(row["id"] for row in data["tracks"])
            if data["exhausted"]: break
            mix = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
                "kind":"family", "id":"electronic", "limit":1,
                "run_id":self._current_run, "cursor":data["next_cursor"]})
        self.assertEqual(set(seen), all_electronic)
        self.assertEqual(len(seen), len(set(seen)))

    def test_new_runs_vary_but_retries_and_pages_keep_complete_order(self):
        eligible = [_track("Jungle") for _ in range(7)]
        self.track_ids.extend(eligible)
        db.add_dislike(self.user_id, self.a)
        db.add_history(self.user_id, eligible[-1])
        with patch.object(recommendation, "get_or_compute_user_embedding_fresh", return_value=None), \
             patch.object(recommendation, "random", random.Random(42)), \
             patch.object(genre_mixes, "rank_genre_track_ids", wraps=recommendation.rank_genre_track_ids) as rank:
            openings = set()
            for run in range(5):
                request = dict(run_id=f"cold-{run}", limit=3, exclude_ids=[self.b])
                seen = []
                while True:
                    response = self.page("style", "jungle", **request)
                    self.assertEqual(response.status_code, 200, response.text)
                    data = response.json()
                    self.assertEqual(self.page("style", "jungle", **request).json(), data)
                    seen.extend(track["id"] for track in data["tracks"])
                    if data["exhausted"]:
                        break
                    request["cursor"] = data["next_cursor"]
                self.assertCountEqual(seen, eligible)
                self.assertEqual(seen[-1], eligible[-1])
                openings.add(tuple(seen[:3]))
            self.assertEqual(rank.call_count, 5)
            self.assertGreater(len({opening[0] for opening in openings}), 1)

    def test_ranked_family_varies_among_strong_matches_and_spaces_artists(self):
        leaders = [_track("Jungle", artist="Jungle Duo") for _ in range(4)]
        self.track_ids.extend(leaders)
        scores = {track_id: 0.9 for track_id in leaders}
        scores.update({self.a: 0.3, self.b: 0.2, self.c: 1.0})
        db.add_history(self.user_id, self.c)

        def points(_vec):
            return [SimpleNamespace(id=tid, score=score, payload={}) for tid, score in scores.items()]

        # Other suites can leave unrelated electronic styles in the shared test DB.
        rows = list(db.get_tracks_by_ids(list(scores)).values())
        openings = set()
        with patch.object(genre_mixes, "_catalog_rows", return_value=rows), \
             patch.object(recommendation, "get_or_compute_user_embedding_fresh", return_value=[0.0]), \
             patch.object(recommendation, "_query_genre_points", side_effect=points), \
             patch.object(recommendation, "random", random.Random(7)):
            for run in range(6):
                response = self.page("family", "electronic", run_id=f"ranked-{run}", limit=20)
                self.assertEqual(response.status_code, 200, response.text)
                ids = [row["id"] for row in response.json()["tracks"]]
                self.assertCountEqual(ids, scores.keys())
                self.assertIn(ids[0], leaders)
                self.assertEqual(set(ids[1:3]), {self.a, self.b})
                self.assertEqual(ids[-1], self.c)
                openings.add(ids[0])
        self.assertGreater(len(openings), 1)

    def test_static_playlist_default_and_explicit_opt_out_are_deterministic(self):
        catalog = [db.get_track(tid) for tid in (self.a, self.b)]
        with patch.object(recommendation, "get_or_compute_user_embedding_fresh", return_value=None):
            first = recommendation.generate_genre_playlist(self.user_id, "Jungle", catalog=catalog)
            again = recommendation.generate_genre_playlist(
                self.user_id, "Jungle", catalog=catalog[::-1], randomize=False)
        self.assertCountEqual([row["id"] for row in first], [self.a, self.b])
        self.assertEqual(first, again)

    def test_retry_cold_profile_and_ranked_track_payload(self):
        run_id = uuid.uuid4().hex
        body = {"kind":"style", "id":"jungle", "limit":1, "run_id":run_id}
        with patch.object(recommendation, "get_or_compute_user_embedding_fresh", return_value=None):
            first = self.client.post("/api/genre-mixes/page", headers=self.headers, json=body)
            retry = self.client.post("/api/genre-mixes/page", headers=self.headers, json=body)
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json(), retry.json())
        self.assertEqual(len(first.json()["tracks"]), 1)
        self.assertIn("stream_url", first.json()["tracks"][0])

    def test_retry_refreshes_likes_for_only_the_visible_tracks(self):
        run_id = uuid.uuid4().hex
        with patch.object(recommendation, "get_or_compute_user_embedding_fresh", return_value=None), \
             patch.object(db, "get_favorite_track_ids", wraps=db.get_favorite_track_ids) as profile, \
             patch.object(interactions, "get_favorite_ids_for_tracks", wraps=interactions.get_favorite_ids_for_tracks) as likes:
            first = self.page("style", "jungle", run_id=run_id).json()
            track, = first["tracks"]
            self.assertFalse(track["is_liked"])
            db.add_favorite(self.user_id, track["id"])
            retry = self.page("style", "jungle", run_id=run_id).json()

        self.assertEqual(retry, {**first, "tracks": [{**track, "is_liked": True}]})
        profile.assert_called_once_with(self.user_id, for_taste=True)
        self.assertEqual([list(call.args[1]) for call in likes.call_args_list], [[track["id"]]] * 2)

    def test_stale_cursor_catalog_mutation_offset_eviction_and_scope(self):
        run = uuid.uuid4().hex
        first = self.page("family", "electronic", run_id=run)
        self.assertEqual(first.status_code, 200)
        cursor = first.json()["next_cursor"]
        self.assertTrue(cursor)
        extra = _track("House")
        self.track_ids.append(extra)
        stale = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
            "kind":"family", "id":"electronic", "limit":1,
            "run_id":run, "cursor":cursor})
        self.assertEqual(stale.status_code, 409)

    def test_evicted_cursor_returns_conflict(self):
        first = self.page("family", "electronic")
        self.assertEqual(first.status_code, 200)
        cursor = first.json()["next_cursor"]
        self.assertTrue(cursor)
        token, _offset = cursor.rsplit(".", 1)
        genre_mixes._drop_snapshot(token)
        stale = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
            "kind":"family", "id":"electronic", "limit":1,
            "run_id":self._current_run, "cursor":cursor})
        self.assertEqual(stale.status_code, 409)

    def test_expired_first_page_retry_creates_live_snapshot(self):
        run = uuid.uuid4().hex
        body = {"kind":"family", "id":"electronic", "limit":1, "run_id":run}
        first = self.client.post("/api/genre-mixes/page", headers=self.headers, json=body)
        old_cursor = first.json()["next_cursor"]
        old_token, _offset = old_cursor.rsplit(".", 1)
        genre_mixes._SNAPSHOTS[old_token]["expires"] = 0
        retry = self.client.post("/api/genre-mixes/page", headers=self.headers, json=body)
        self.assertEqual(retry.status_code, 200, retry.text)
        new_token, _offset = retry.json()["next_cursor"].rsplit(".", 1)
        self.assertNotEqual(new_token, old_token)
        continuation = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
            "kind":"family", "id":"electronic", "limit":1,
            "run_id":run, "cursor":retry.json()["next_cursor"]})
        self.assertEqual(continuation.status_code, 200, continuation.text)

    def test_cursor_to_removed_last_style_returns_409(self):
        style_name = "Temporary " + uuid.uuid4().hex[:8]
        first_id = _track(style_name)
        second_id = _track(style_name)
        self.track_ids.extend([first_id, second_id])
        style_id = genre_mixes._style_id(style_name)
        first = self.page("style", style_id)
        self.assertEqual(first.status_code, 200, first.text)
        cursor = first.json()["next_cursor"]
        self.assertTrue(cursor)
        db.delete_track(first_id)
        db.delete_track(second_id)
        response = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
            "kind":"style", "id":style_id, "limit":1,
            "run_id":self._current_run, "cursor":cursor})
        self.assertEqual(response.status_code, 409)

    def test_concurrent_first_pages_share_one_snapshot(self):
        barrier = Barrier(2)

        def rank(_user_id, **kwargs):
            reverse = bool(barrier.wait(timeout=5))
            return sorted((str(track["id"]) for track in kwargs["catalog"]), reverse=reverse)

        run = uuid.uuid4().hex
        body = {"kind":"style", "id":"jungle", "limit":1, "run_id":run}
        with patch.object(genre_mixes, "rank_genre_track_ids", side_effect=rank):
            with ThreadPoolExecutor(max_workers=2) as pool:
                responses = list(pool.map(lambda _idx: self.client.post(
                    "/api/genre-mixes/page", headers=self.headers, json=body), range(2)))
        self.assertEqual([response.status_code for response in responses], [200, 200])
        self.assertEqual(responses[0].json(), responses[1].json())
        self.assertEqual(len(genre_mixes._RUNS), 1)

    def test_cursor_run_binding_and_invalid_offsets(self):
        run = uuid.uuid4().hex
        first = self.page("family", "electronic", run_id=run)
        cursor = first.json()["next_cursor"]
        changed_run = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
            "kind":"family", "id":"electronic", "limit":1, "run_id":"other", "cursor":cursor})
        self.assertEqual(changed_run.status_code, 409)
        token, _offset = cursor.rsplit(".", 1)
        bad_offset = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
            "kind":"family", "id":"electronic", "limit":1, "run_id":run, "cursor":token + ".999"})
        self.assertEqual(bad_offset.status_code, 409)

    def test_composite_style_and_bom_alias_normalize_canonically(self):
        self.assertEqual(extract_genres("RnB/Swing"), ["RnB/Swing"])
        self.assertEqual(normalize_genre("\ufeffRusrap"), "Rusrap")
        self.assertEqual(genre_mixes._style_id("RnB/Swing"), "rnb-swing")

    def test_qdrant_ranking_is_applied_inside_scope(self):
        run = uuid.uuid4().hex
        points = [type("P", (), {"id": self.b, "score": 0.1, "payload": {}})(),
                  type("P", (), {"id": self.a, "score": 0.9, "payload": {}})()]
        result = type("R", (), {"points": points})()
        with patch.object(recommendation, "get_or_compute_user_embedding_fresh", return_value=[0.0]), \
             patch.object(recommendation, "_query_genre_points", return_value=points):
            response = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
                "kind":"style", "id":"jungle", "limit":1, "run_id":run})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["tracks"][0]["id"], self.a)

    def test_pages_keep_recent_tracks_for_complete_scope_coverage(self):
        recent = [_track("Jungle", f"Recent {i}") for i in range(6)]
        self.track_ids.extend(recent)
        for track_id in recent:
            db.add_history(self.user_id, track_id)
        run = uuid.uuid4().hex
        first = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
            "kind":"style", "id":"jungle", "limit":2, "run_id":run,
            "exclude_ids":[self.a, self.b]})
        self.assertEqual(first.status_code, 200, first.text)
        seen = [item["id"] for item in first.json()["tracks"]]
        page = first.json()
        while not page["exhausted"]:
            response = self.client.post("/api/genre-mixes/page", headers=self.headers, json={
                "kind":"style", "id":"jungle", "limit":2, "run_id":run,
                "cursor":page["next_cursor"]})
            self.assertEqual(response.status_code, 200, response.text)
            page = response.json()
            seen.extend(item["id"] for item in page["tracks"])
        self.assertEqual(set(seen), set(recent))
        self.assertEqual(len(seen), len(set(seen)))


if __name__ == "__main__":
    unittest.main()
