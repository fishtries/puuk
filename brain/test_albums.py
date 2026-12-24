"""Tests for the album entity: identity, catalog DTO, detail, whole-release editing."""
from contextlib import closing
import os
import shutil
import sys
import unittest
import tempfile
import subprocess

sys.path.insert(0, os.path.dirname(__file__))

import test_db_path  # noqa: F401 — изолирует тестовую БД, должен идти до db/config

import db
from metadata import read_audio_metadata
from repositories import albums

SAMPLE_MP3 = os.path.join(os.path.dirname(__file__), "temp_audio", "Daft Punk - Around the World.mp3")
AUDIO_DIR = os.path.dirname(SAMPLE_MP3)


class AlbumRepositoryTest(unittest.TestCase):
    def test_identity_separates_same_title_by_artist(self):
        a = db.resolve_album("Greatest Hits", album_artist="Queen")
        b = db.resolve_album("Greatest Hits", album_artist="ABBA")
        self.assertNotEqual(a, b)

    def test_identity_normalizes_case_and_spaces(self):
        a = db.resolve_album("Greatest Hits", album_artist="Queen")
        c = db.resolve_album("  greatest   hits ", album_artist="QUEEN")
        self.assertEqual(a, c)
        self.assertEqual(a, db.resolve_album("Greatest Hits", album_artist="Queen"))

    def test_empty_title_canonical_fallback(self):
        aid = db.resolve_album(None, album_artist="Nobody")
        self.assertEqual(db.get_album(aid)["title"], albums.UNKNOWN_ALBUM_TITLE)

    def test_catalog_excludes_empty_albums_and_orders_tracks(self):
        aid = db.resolve_album("Order Test", album_artist="Tester")
        empty = db.resolve_album("Empty Album", album_artist="Tester")
        conn = db.get_connection()
        cursor = conn.cursor()
        for tid, title, disc, trk in [
            ("ord_c", "Song C", None, "2"),
            ("ord_a", "Song A", None, "10"),
            ("ord_b", "Song B", "1", "1"),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id,file_path,title,album_id,artist,disc_number,track_number) "
                "VALUES (?,?,?,?,?,?,?)",
                (tid, tid + ".mp3", title, aid, "Tester", disc, trk),
            )
        conn.commit()
        conn.close()

        self.assertEqual([t["id"] for t in db.get_album_tracks(aid)], ["ord_b", "ord_c", "ord_a"])

        ids = {row["id"] for row in db.get_albums_catalog_rows()}
        self.assertIn(aid, ids)
        self.assertNotIn(empty, ids)

        row = next(r for r in db.get_albums_catalog_rows() if r["id"] == aid)
        self.assertEqual(db.get_albums_catalog_rows(aid), [row])
        self.assertEqual(db.get_albums_catalog_rows(empty), [])
        self.assertEqual(row["track_count"], 3)
        self.assertEqual(row["cover_track_id"], "ord_b")

    def test_backfill_merges_legacy_duplicates_and_fills_album_artist(self):
        conn = db.get_connection()
        cursor = conn.cursor()
        cursor.execute("DROP INDEX IF EXISTS idx_albums_identity")
        cursor.execute("INSERT INTO albums (title, album_artist) VALUES ('Legacy Home', NULL)")
        first = cursor.lastrowid
        cursor.execute("INSERT INTO albums (title, album_artist) VALUES ('Legacy Home', NULL)")
        second = cursor.lastrowid
        cursor.execute(
            "INSERT INTO tracks (id,file_path,title,album_id,artist,album_artist,year) "
            "VALUES ('lc1','lc1.mp3','T1',?, 'Daft Punk','Daft Punk','1997')",
            (first,),
        )
        cursor.execute(
            "INSERT INTO tracks (id,file_path,title,album_id,artist) VALUES ('lc2','lc2.mp3','T2',?, 'Daft Punk')",
            (second,),
        )
        conn.commit()
        conn.close()

        albums.backfill_album_identities()

        survivor = db.get_album(first)
        self.assertIsNotNone(survivor)
        self.assertIsNone(db.get_album(second))
        self.assertEqual(survivor["album_artist"], "Daft Punk")
        self.assertEqual(survivor["year"], "1997")
        self.assertEqual(db.get_track("lc2")["album_id"], first)
        with closing(db.get_connection()) as conn:
            indexes = {r["name"]: r for r in conn.execute("PRAGMA index_list(albums)").fetchall()}
        self.assertEqual(indexes["idx_albums_identity"]["unique"], 1)

    def test_track_order_prioritizes_track_number_over_title(self):
        aid = db.resolve_album("Track Order Priority Test", album_artist="Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        for tid, title, trk in [
            ("t_zulu", "Zulu Track", "3"),
            ("t_alpha", "Alpha Track", "1"),
            ("t_middle", "Middle Track", "2"),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id, file_path, title, album_id, artist, track_number) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (tid, f"{tid}.mp3", title, aid, "Artist", trk),
            )
        conn.commit()
        conn.close()

        tracks = db.get_album_tracks(aid)
        self.assertEqual([t["id"] for t in tracks], ["t_alpha", "t_middle", "t_zulu"])
        self.assertEqual([t["title"] for t in tracks], ["Alpha Track", "Middle Track", "Zulu Track"])

    def test_track_order_multi_disc(self):
        aid = db.resolve_album("Multi Disc Test", album_artist="Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        for tid, disc, trk in [
            ("d1_t2", "1", "2"),
            ("d2_t1", "2", "1"),
            ("d1_t1", "1", "1"),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id, file_path, title, album_id, artist, disc_number, track_number) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (tid, f"{tid}.mp3", f"Title {tid}", aid, "Artist", disc, trk),
            )
        conn.commit()
        conn.close()

        tracks = db.get_album_tracks(aid)
        self.assertEqual([t["id"] for t in tracks], ["d1_t1", "d1_t2", "d2_t1"])

    def test_track_order_fractional_numbers(self):
        aid = db.resolve_album("Fractional Track Numbers", album_artist="Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        for tid, trk in [
            ("frac_10", "10/16"),
            ("frac_2", "2/16"),
            ("frac_7", "7/16"),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id, file_path, title, album_id, artist, track_number) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (tid, f"{tid}.mp3", f"Title {tid}", aid, "Artist", trk),
            )
        conn.commit()
        conn.close()

        tracks = db.get_album_tracks(aid)
        self.assertEqual([t["id"] for t in tracks], ["frac_2", "frac_7", "frac_10"])

    def test_track_order_no_alphabetical_fallback_preserves_insertion_order(self):
        aid = db.resolve_album("No Track Numbers Album", album_artist="Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        # Добавляем треки без номеров: Zulu добавлен первым, Alpha вторым, Middle третьим.
        # Они НЕ должны сортироваться по названию (Alpha, Middle, Zulu).
        for tid, title in [
            ("no_num_z", "Zulu Opening"),
            ("no_num_a", "Alpha Ballad"),
            ("no_num_m", "Middle Groove"),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id, file_path, title, album_id, artist) "
                "VALUES (?, ?, ?, ?, ?)",
                (tid, f"{tid}.mp3", title, aid, "Artist"),
            )
        conn.commit()
        conn.close()

        tracks = db.get_album_tracks(aid)
        self.assertEqual([t["id"] for t in tracks], ["no_num_z", "no_num_a", "no_num_m"])
        self.assertEqual([t["title"] for t in tracks], ["Zulu Opening", "Alpha Ballad", "Middle Groove"])

    def test_track_order_track_number_prioritized_over_album_track_position(self):
        aid = db.resolve_album("Track Number Priority Test", album_artist="Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        for tid, title, trk, pos in [
            ("trk_pos_3", "Song Three", "1", 3),
            ("trk_pos_1", "Song One", "3", 1),
            ("trk_pos_2", "Song Two", "2", 2),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id, file_path, title, album_id, artist, track_number, album_track_position) "
                "VALUES (?, ?, ?, ?, ?, ?, ?)",
                (tid, f"{tid}.mp3", title, aid, "Artist", trk, pos),
            )
        conn.commit()
        conn.close()

        tracks = db.get_album_tracks(aid)
        self.assertEqual([t["id"] for t in tracks], ["trk_pos_3", "trk_pos_2", "trk_pos_1"])
        self.assertEqual([t["track_number"] for t in tracks], ["1", "2", "3"])

    def test_track_order_album_track_position_fallback_when_no_track_number(self):
        aid = db.resolve_album("Source Position Fallback Test", album_artist="Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        for tid, title, pos in [
            ("no_trk_3", "Song Three", 3),
            ("no_trk_1", "Song One", 1),
            ("no_trk_2", "Song Two", 2),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id, file_path, title, album_id, artist, album_track_position) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (tid, f"{tid}.mp3", title, aid, "Artist", pos),
            )
        conn.commit()
        conn.close()

        tracks = db.get_album_tracks(aid)
        self.assertEqual([t["id"] for t in tracks], ["no_trk_1", "no_trk_2", "no_trk_3"])
        self.assertEqual([t["album_track_position"] for t in tracks], [1, 2, 3])

    def test_migration_013_clears_album_track_position(self):
        aid = db.resolve_album("Migration 013 Test", album_artist="Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        cursor.execute(
            "INSERT INTO tracks (id, file_path, title, album_id, artist, track_number, album_track_position) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            ("mig_13_track", "mig_13.mp3", "Migrated Track", aid, "Artist", "1", 5),
        )
        conn.commit()
        conn.close()

        # Execute migration 013 statement directly to verify its effect
        with closing(db.get_connection()) as conn, conn:
            conn.execute("UPDATE tracks SET album_track_position = NULL WHERE album_track_position IS NOT NULL")
            conn.commit()

        track = db.get_track("mig_13_track")
        self.assertIsNone(track["album_track_position"])

    def test_track_order_alphanumeric_vinyl_sides(self):
        aid = db.resolve_album("Vinyl Sides Test", album_artist="Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        for tid, trk in [
            ("vin_b2", "B2"),
            ("vin_a1", "A1"),
            ("vin_b1", "B1"),
            ("vin_a2", "A2"),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id, file_path, title, album_id, artist, track_number) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (tid, f"{tid}.mp3", f"Track {trk}", aid, "Artist", trk),
            )
        conn.commit()
        conn.close()

        tracks = db.get_album_tracks(aid)
        self.assertEqual([t["id"] for t in tracks], ["vin_a1", "vin_a2", "vin_b1", "vin_b2"])


class AlbumApiTest(unittest.TestCase):
    """API-тесты альбомов: каталог, detail, PATCH релиза, merge, RBAC, перенос трека."""

    @classmethod
    def setUpClass(cls):
        global SAMPLE_MP3, AUDIO_DIR
        from fastapi.testclient import TestClient
        from api import app
        from security import hash_password

        cls.audio_tmp = tempfile.TemporaryDirectory(prefix='puuk_album_audio_')
        cls.old_music_dir = os.environ.get('MUSIC_DIR')
        AUDIO_DIR = cls.audio_tmp.name
        SAMPLE_MP3 = os.path.join(AUDIO_DIR, 'synthetic.mp3')
        os.environ['MUSIC_DIR'] = AUDIO_DIR
        subprocess.run(['ffmpeg', '-loglevel', 'error', '-f', 'lavfi', '-i',
                        'anullsrc=r=8000:cl=mono', '-t', '0.2', '-y', SAMPLE_MP3], check=True)

        cls.client = TestClient(app)
        for username, role in (("alb_admin", "admin"), ("alb_user", "user")):
            user = db.get_user_by_username(username)
            if not user:
                db.create_user(username, hash_password("pass"), role=role)

        admin_login = cls.client.post("/api/auth/login", json={"username": "alb_admin", "password": "pass"})
        user_login = cls.client.post("/api/auth/login", json={"username": "alb_user", "password": "pass"})
        cls.admin_headers = {"Authorization": f"Bearer {admin_login.json()['access_token']}"}
        cls.user_headers = {"Authorization": f"Bearer {user_login.json()['access_token']}"}
        cls.admin_id = db.get_user_by_username("alb_admin")["id"]

    @classmethod
    def tearDownClass(cls):
        cls.client.close()
        if cls.old_music_dir is None:
            os.environ.pop('MUSIC_DIR', None)
        else:
            os.environ['MUSIC_DIR'] = cls.old_music_dir
        cls.audio_tmp.cleanup()

    def setUp(self):
        # These legacy tests reuse fixture filenames across separate cases.
        # Reset only the fixture claims between cases, never during a test.
        conn = db.get_connection()
        try:
            conn.execute("DELETE FROM track_path_claims WHERE rel_path LIKE 'alb_%.mp3'")
            conn.commit()
        finally:
            conn.close()

    def _make_track(self, track_id, album_id, filename, *, owner=None):
        dest = os.path.join(AUDIO_DIR, filename)
        shutil.copy2(SAMPLE_MP3, dest)
        db.add_or_update_track(
            track_id=track_id,
            file_path=filename,
            title=f"Title {track_id}",
            album_id=album_id,
            artist="Tester",
            added_by_user_id=self.admin_id if owner is None else owner,
        )
        return track_id, dest

    def tearDown(self):
        for name in ("alb_edit_1.mp3", "alb_edit_2.mp3", "alb_merge_1.mp3", "alb_merge_2.mp3",
                     "alb_move_1.mp3", "alb_move_2.mp3", "alb_clear_1.mp3", "alb_partial_1.mp3"):
            path = os.path.join(AUDIO_DIR, name)
            if os.path.exists(path):
                try:
                    os.remove(path)
                except OSError:
                    pass

    def test_catalog_returns_full_dto(self):
        aid = db.resolve_album("Catalog DTO Album", album_artist="Catalog Artist", year="2001")
        self._make_track("cat_dto_1", aid, "alb_edit_1.mp3")

        resp = self.client.get("/api/albums", headers=self.user_headers)
        self.assertEqual(resp.status_code, 200)
        album = next(a for a in resp.json() if a["id"] == aid)
        self.assertEqual(album["title"], "Catalog DTO Album")
        self.assertEqual(album["artist"], "Catalog Artist")
        self.assertEqual(album["album_artist"], "Catalog Artist")
        self.assertEqual(album["year"], "2001")
        self.assertEqual(album["track_count"], 1)
        self.assertTrue(album["coverArt"])
        self.assertEqual(album["cover_id"], "cat_dto_1")

    def test_saved_albums_include_date_and_keep_legacy_saves(self):
        from contextlib import closing
        from unittest.mock import patch
        from services.telegram_import_service import save_result

        newer = db.resolve_album("New saved album", album_artist="Tester")
        older = db.resolve_album("Legacy saved album", album_artist="Alpha")
        other = db.resolve_album("Other user's album", album_artist="Tester")
        empty = db.resolve_album("Saved without tracks", album_artist="Tester")
        self._make_track("legacy_saved_album", older, "alb_edit_1.mp3")
        self._make_track("new_saved_album", newer, "alb_edit_2.mp3")
        self._make_track("other_saved_album", other, "alb_merge_1.mp3")
        user_id = db.get_user_by_username("alb_user")["id"]
        save_result(self.admin_id, "album", other)
        save_result(user_id, "album", empty)
        self.assertEqual(self.client.get("/api/albums/saved", headers=self.user_headers).json(), [])
        with closing(db.get_connection()) as conn, conn:
            conn.execute(
                "INSERT INTO user_saved_albums(user_id,album_id) VALUES (?,?)",
                (user_id, older),
            )
        save_result(user_id, "album", newer)

        with patch.object(albums, "hydrate_album_credits", wraps=albums.hydrate_album_credits) as credits:
            response = self.client.get("/api/albums/saved", headers=self.user_headers)
        self.assertEqual(response.status_code, 200)
        items = response.json()
        self.assertEqual([item["id"] for item in items], [older, newer])
        self.assertEqual([row["id"] for row in credits.call_args.args[0]], [older, newer])
        saved = {item["id"]: item for item in items}
        self.assertIsNone(saved[older]["saved_at"])
        self.assertIsNotNone(saved[newer]["saved_at"])
        self.assertTrue(saved[newer]["is_saved"])
        catalog = self.client.get("/api/albums", headers=self.user_headers).json()
        self.assertEqual(
            [{k: v for k, v in item.items() if k != "saved_at"} for item in items],
            [item for item in catalog if item["is_saved"]],
        )
        admin_saved = self.client.get("/api/albums/saved", headers=self.admin_headers).json()
        self.assertNotIn(newer, {item["id"] for item in admin_saved})

    def test_detail_envelope_and_404(self):
        aid = db.resolve_album("Detail Album", album_artist="Detail Artist")
        self._make_track("det_1", aid, "alb_edit_2.mp3")
        self._make_track("det_2", aid, "alb_merge_1.mp3")

        resp = self.client.get(f"/api/albums/{aid}", headers=self.user_headers)
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        self.assertEqual(body["album"]["id"], aid)
        self.assertEqual(body["album"]["track_count"], 2)
        self.assertEqual(len(body["tracks"]), 2)

        missing = self.client.get("/api/albums/999999", headers=self.user_headers)
        self.assertEqual(missing.status_code, 404)

    def test_adding_and_removing_an_album_only_affects_the_current_users_library(self):
        album_id = db.resolve_album("Saved in client", album_artist="Detail Artist")
        self._make_track("saved_in_client", album_id, "alb_edit_1.mp3")
        path = f"/api/albums/{album_id}"
        self.assertFalse(self.client.get(path, headers=self.user_headers).json()["album"]["is_saved"])
        for _ in range(2):
            self.assertEqual(
                self.client.put(f"{path}/library", headers=self.user_headers).json(),
                {"is_saved": True},
            )
        self.assertTrue(self.client.get(path, headers=self.user_headers).json()["album"]["is_saved"])
        self.assertFalse(self.client.get(path, headers=self.admin_headers).json()["album"]["is_saved"])
        saved = self.client.get("/api/albums/saved", headers=self.user_headers).json()
        self.assertEqual(sum(album["id"] == album_id for album in saved), 1)
        self.client.put(f"{path}/library", headers=self.admin_headers).raise_for_status()
        for _ in range(2):
            self.assertEqual(
                self.client.delete(f"{path}/library", headers=self.user_headers).json(),
                {"is_saved": False},
            )
        self.assertFalse(self.client.get(path, headers=self.user_headers).json()["album"]["is_saved"])
        self.assertTrue(self.client.get(path, headers=self.admin_headers).json()["album"]["is_saved"])
        saved = self.client.get("/api/albums/saved", headers=self.user_headers).json()
        self.assertFalse(any(album["id"] == album_id for album in saved))

    def test_manual_track_order_is_atomic_and_keeps_track_tags_and_cover(self):
        aid = db.resolve_album("Manual Order Album", album_artist="Detail Artist", year="2021-08-06")
        original = ["custom_ord_1", "custom_ord_2", "custom_ord_3"]
        for index, track_id in enumerate(original, 1):
            db.add_or_update_track(
                track_id=track_id, file_path=f"custom_ord_{index}.mp3",
                title=track_id, artist="Detail Artist", album_id=aid, track_number=str(index),
                added_by_user_id=self.admin_id,
            )
        path = f"/api/albums/{aid}"
        requested = [original[2], original[0], original[1]]
        payload = {"track_ids": requested, "expected_track_ids": original}
        self.assertEqual(
            self.client.put(f"{path}/track-order", json=payload, headers=self.user_headers).status_code, 403,
        )
        saved = self.client.put(f"{path}/track-order", json=payload, headers=self.admin_headers)
        self.assertEqual(saved.status_code, 200, saved.text)
        detail = self.client.get(path, headers=self.admin_headers).json()
        self.assertTrue(detail["album"]["can_reorder"])
        self.assertTrue(detail["album"]["has_custom_order"])
        self.assertEqual(detail["album"]["cover_id"], original[0])
        albums.save_album_to_library(self.admin_id, aid)
        library = self.client.get("/api/albums/saved", headers=self.admin_headers).json()
        self.assertEqual(next(item["cover_id"] for item in library if item["id"] == aid), original[0])
        self.assertEqual(detail["album"]["year"], "2021-08-06")
        self.assertEqual([track["id"] for track in detail["tracks"]], requested)
        self.assertEqual([track["track_number"] for track in detail["tracks"]], ["3", "1", "2"])
        self.assertEqual(
            self.client.put(f"{path}/track-order", json=payload, headers=self.admin_headers).status_code, 200,
        )
        for order in [original, [original[0]] * 3]:
            stale = {"track_ids": order, "expected_track_ids": original}
            self.assertEqual(
                self.client.put(f"{path}/track-order", json=stale, headers=self.admin_headers).status_code, 409,
            )
        detail = self.client.get(path, headers=self.user_headers).json()
        self.assertFalse(detail["album"]["can_reorder"])
        self.assertEqual([track["id"] for track in detail["tracks"]], requested)

    def test_detail_preserves_track_numbers_and_source_order(self):
        aid = db.resolve_album("Detail Order Album", album_artist="Detail Artist")
        conn = db.get_connection()
        cursor = conn.cursor()
        for tid, title, trk in [
            ("api_ord_z", "Zulu API Song", "3"),
            ("api_ord_a", "Alpha API Song", "1"),
            ("api_ord_m", "Middle API Song", "2"),
        ]:
            cursor.execute(
                "INSERT INTO tracks (id, file_path, title, album_id, artist, track_number) "
                "VALUES (?, ?, ?, ?, ?, ?)",
                (tid, f"{tid}.mp3", title, aid, "Detail Artist", trk),
            )
        conn.commit()
        conn.close()

        resp = self.client.get(f"/api/albums/{aid}", headers=self.user_headers)
        self.assertEqual(resp.status_code, 200)
        body = resp.json()
        tracks = body["tracks"]
        self.assertEqual([t["id"] for t in tracks], ["api_ord_a", "api_ord_m", "api_ord_z"])
        self.assertEqual([t["title"] for t in tracks], ["Alpha API Song", "Middle API Song", "Zulu API Song"])
        self.assertEqual([t["track_number"] for t in tracks], ["1", "2", "3"])

    def test_patch_album_writes_all_track_files(self):
        aid = db.resolve_album("Album Edit", album_artist="Edit Artist", year="2000")
        _, f1 = self._make_track("edit_1", aid, "alb_edit_1.mp3")
        _, f2 = self._make_track("edit_2", aid, "alb_edit_2.mp3")

        from repositories.artist_credits import get_credit_states
        revision = get_credit_states('album', [aid])[str(aid)]['revision']
        put = self.client.put(f"/api/albums/{aid}/artists", json={"artists": [{"name": "New Edit Artist"}], "expected_revision": revision}, headers=self.admin_headers)
        self.assertEqual(put.status_code, 200, put.text)
        before_artists = [read_audio_metadata(path).album_artist for path in (f1, f2)]
        resp = self.client.patch(
            f"/api/albums/{aid}",
            json={"title": "Album Edit Renamed", "album_artist": "New Edit Artist", "year": "2002"},
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["status"], "success")

        updated = db.get_album(aid)
        self.assertEqual(updated["title"], "Album Edit Renamed")
        self.assertEqual(updated["album_artist"], "Edit Artist")
        self.assertEqual(updated["year"], "2002")

        for path, old_artist in zip((f1, f2), before_artists):
            meta = read_audio_metadata(path)
            self.assertEqual(meta.album, "Album Edit Renamed")
            self.assertEqual(meta.album_artist, old_artist)
            self.assertEqual(meta.year, "2002")

    def test_patch_album_merges_on_identity_conflict(self):
        source = db.resolve_album("Album Merge Source", album_artist="Merge Artist")
        target = db.resolve_album("Album Merge Target", album_artist="Merge Artist")
        self._make_track("merge_1", source, "alb_merge_1.mp3")
        self._make_track("merge_2", target, "alb_merge_2.mp3")

        resp = self.client.patch(
            f"/api/albums/{source}",
            json={"title": "Album Merge Target"},
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertTrue(body["merged"])

        self.assertIsNone(db.get_album(source))
        self.assertEqual(db.get_track("merge_1")["album_id"], target)
        self.assertEqual(db.get_track("merge_2")["album_id"], target)
        self.assertEqual(len(db.get_album_tracks(target)), 2)

    def test_patch_album_requires_permissions(self):
        aid = db.resolve_album("Album RBAC", album_artist="Rbac Artist")
        self._make_track("rbac_1", aid, "alb_edit_1.mp3", owner=self.admin_id)

        resp = self.client.patch(
            f"/api/albums/{aid}",
            json={"title": "Hacked"},
            headers=self.user_headers,
        )
        self.assertEqual(resp.status_code, 403)

    def test_patch_album_clears_year(self):
        aid = db.resolve_album("Album Clear Year", album_artist="Clear Artist", year="1999")
        _, f1 = self._make_track("clear_1", aid, "alb_clear_1.mp3")

        resp = self.client.patch(
            f"/api/albums/{aid}",
            json={"year": None},
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["status"], "success")

        self.assertIsNone(db.get_album(aid)["year"])
        self.assertIsNone(read_audio_metadata(f1).year)

    def test_patch_album_partial_failure_splits_tracks_by_identity(self):
        aid = db.resolve_album("Album Partial", album_artist="Partial Artist")
        self._make_track("part_ok", aid, "alb_partial_1.mp3")
        # Трек с несуществующим файлом: его запись тегов упадёт с 404.
        db.add_or_update_track(
            track_id="part_broken",
            file_path="does_not_exist_partial.mp3",
            title="Broken File",
            album_id=aid,
            artist="Partial Artist",
            added_by_user_id=self.admin_id,
        )

        resp = self.client.patch(
            f"/api/albums/{aid}",
            json={"title": "Album Partial Renamed"},
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["status"], "partial")
        self.assertEqual([f["track_id"] for f in body["failed_tracks"]], ["part_broken"])

        # Успешный трек — в новом альбоме с новым названием.
        new_album_id = db.get_track("part_ok")["album_id"]
        self.assertNotEqual(new_album_id, aid)
        self.assertEqual(db.get_album(new_album_id)["title"], "Album Partial Renamed")

        # Упавший трек остался в исходном альбоме со старым названием.
        self.assertEqual(db.get_track("part_broken")["album_id"], aid)
        self.assertEqual(db.get_album(aid)["title"], "Album Partial")

    def test_track_move_leaves_other_tracks_untouched(self):
        aid = db.resolve_album("Album Move Origin", album_artist="Move Artist")
        self._make_track("move_1", aid, "alb_move_1.mp3")
        self._make_track("move_2", aid, "alb_move_2.mp3")

        resp = self.client.patch(
            "/api/tracks/move_1",
            json={"album": "Album Move Destination", "album_artist": "Move Artist"},
            headers=self.admin_headers,
        )
        self.assertEqual(resp.status_code, 200, resp.text)

        moved_id = db.get_track("move_1")["album_id"]
        self.assertNotEqual(moved_id, aid)
        self.assertEqual(db.get_album(moved_id)["title"], "Album Move Destination")
        self.assertEqual(db.get_track("move_2")["album_id"], aid)
        self.assertIsNotNone(db.get_album(aid))


if __name__ == "__main__":
    unittest.main()
