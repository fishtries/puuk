import os
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))

import test_db_path  # noqa: F401

from fastapi.testclient import TestClient

import auth
import db
from api import app


class TestHomeSectionsEndpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmpdir = tempfile.TemporaryDirectory(prefix="puuk_home_sections_")
        cls.env_patch = patch.dict(
            os.environ, {"PUUK_DB_PATH": os.path.join(cls.tmpdir.name, "test.db")}
        )
        cls.env_patch.start()
        db.init_db()
        cls.client = TestClient(app)

        cls.admin = db.get_user_by_id(1)
        cls.admin_headers = {
            "Authorization": f"Bearer {auth.create_access_token(cls.admin)}"
        }
        cls.user_id = db.create_user("home_user", role="user", telegram_id=5550001)
        cls.user = db.get_user_by_id(cls.user_id)
        cls.user_headers = {
            "Authorization": f"Bearer {auth.create_access_token(cls.user)}"
        }

    @classmethod
    def tearDownClass(cls):
        cls.env_patch.stop()
        cls.tmpdir.cleanup()

    def _add_track(self, track_id, title, artist, *, added_by=1, mtime=1000, blocked=False):
        db.add_or_update_track(
            track_id=track_id,
            file_path=f"music/{track_id}.mp3",
            title=title,
            album_id=None,
            artist=artist,
            added_by_user_id=added_by,
            duration=180.0,
            file_mtime_ns=mtime,
        )
        if blocked:
            conn = db.get_connection()
            with conn:
                conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id=?", (track_id,))
            conn.close()

    def test_01_bot_imports_filters_scanned_admin_tracks_and_includes_real_imports(self):
        # Scanned library track owned by admin (not a bot import)
        self._add_track("scan-1", "Scanned Song", "Library Artist", added_by=1, mtime=100)
        # New pipeline bot import by admin
        self._add_track("imp-admin-1", "Admin Import", "Aphex Twin", added_by=1, mtime=200)
        # Legacy favorite provenance='import' for admin
        self._add_track("imp-admin-2", "Legacy Import", "Kiasmos", added_by=1, mtime=150)
        # Playlist bot import by admin
        self._add_track("imp-admin-3", "Playlist Import", "Wilkinson", added_by=1, mtime=250)
        # Blocked import should be hidden
        self._add_track("imp-admin-blocked", "Blocked", "Bad", added_by=1, mtime=300, blocked=True)
        # Regular user's bot import
        self._add_track("imp-user-1", "User Bot Song", "Burial", added_by=self.user_id, mtime=400)

        pl_id = db.create_playlist("Bot Imported List", user_id=1)
        conn = db.get_connection()
        with conn:
            conn.execute(
                "INSERT INTO telegram_track_imports(source, track_id, sha256, evidence) VALUES (?,?,?,?)",
                ("sp:track:1", "imp-admin-1", "sha1", "{}"),
            )
            conn.execute(
                "INSERT INTO telegram_track_imports(source, track_id, sha256, evidence) VALUES (?,?,?,?)",
                ("sp:track:blocked", "imp-admin-blocked", "sha2", "{}"),
            )
            conn.execute(
                "INSERT INTO telegram_playlist_imports(user_id, source, playlist_id) VALUES (?,?,?)",
                (1, "sp:playlist:1", pl_id),
            )
            conn.execute(
                "INSERT INTO playlist_tracks(playlist_id, track_id, position) VALUES (?,?,?)",
                (pl_id, "imp-admin-3", 0),
            )
        conn.close()
        db.add_favorite(1, "imp-admin-2", provenance="import")

        resp = self.client.get("/api/bot-imports", headers=self.admin_headers)
        self.assertEqual(resp.status_code, 200)
        payload = resp.json()
        admin_ids = [t["id"] for t in payload["tracks"]]
        self.assertEqual(payload["total"], 3)
        self.assertNotIn("scan-1", admin_ids)
        self.assertNotIn("imp-admin-blocked", admin_ids)
        self.assertNotIn("imp-user-1", admin_ids)
        self.assertEqual(set(admin_ids), {"imp-admin-1", "imp-admin-2", "imp-admin-3"})
        self.assertEqual([t["id"] for t in payload["tracks"] if t["is_liked"]], ["imp-admin-2"])

        # Regular user sees their own bot-added track
        resp_user = self.client.get("/api/bot-imports", headers=self.user_headers)
        self.assertEqual(resp_user.status_code, 200)
        user_payload = resp_user.json()
        self.assertEqual(user_payload["total"], 1)
        self.assertEqual([t["id"] for t in user_payload["tracks"]], ["imp-user-1"])

        # Limit trims tracks list while preserving total count
        resp_limited = self.client.get("/api/bot-imports?limit=1", headers=self.admin_headers)
        self.assertEqual(resp_limited.status_code, 200)
        self.assertEqual(resp_limited.json()["total"], 3)
        self.assertEqual(len(resp_limited.json()["tracks"]), 1)

    def test_02_vault_returns_stale_favorites_and_old_history_excluding_recent_and_dislikes(self):
        now = datetime.now(timezone.utc)
        old_30d = (now - timedelta(days=30)).isoformat()
        old_20d = (now - timedelta(days=20)).isoformat()
        recent_1h = (now - timedelta(hours=1)).isoformat()

        self._add_track("v-recent", "Recent Spin", "Artist R", added_by=1)
        self._add_track("v-old-fav-1", "Selected Ambient Works", "Aphex Twin", added_by=1)
        self._add_track("v-old-fav-2", "Xtal", "Aphex Twin", added_by=1)
        self._add_track("v-old-fav-3", "Infinity", "Wilkinson", added_by=1)
        self._add_track("v-old-play", "Forgotten Gem", "Four Tet", added_by=1)
        self._add_track("v-disliked", "Skip Me", "Bad Artist", added_by=1)
        self._add_track("v-unplayed-fav", "Never Spun Fav", "Jon Hopkins", added_by=1)

        db.add_history(self.user_id, "v-recent", playback_id="pb-rec", occurred_at=recent_1h, context="manual")
        db.add_history(self.user_id, "v-old-fav-1", playback_id="pb-old1", occurred_at=old_30d, context="manual")
        db.add_history(self.user_id, "v-old-fav-2", playback_id="pb-old2", occurred_at=old_30d, context="manual")
        db.add_history(self.user_id, "v-old-fav-3", playback_id="pb-old3", occurred_at=old_20d, context="manual")
        db.add_history(self.user_id, "v-old-play", playback_id="pb-old4", occurred_at=old_30d, context="manual")
        db.add_history(self.user_id, "v-disliked", playback_id="pb-dis", occurred_at=old_30d, context="manual")

        db.add_favorite(self.user_id, "v-old-fav-1")
        db.add_favorite(self.user_id, "v-old-fav-2")
        db.add_favorite(self.user_id, "v-old-fav-3")
        db.add_favorite(self.user_id, "v-unplayed-fav")
        db.add_dislike(self.user_id, "v-disliked")

        resp = self.client.get(
            "/api/history/vault?limit=6&recent_exclude=1&stale_days=14",
            headers=self.user_headers,
        )
        self.assertEqual(resp.status_code, 200)
        tracks = resp.json()
        ids = [t["id"] for t in tracks]

        self.assertNotIn("v-recent", ids)
        self.assertNotIn("v-disliked", ids)
        self.assertIn("v-old-fav-1", ids)
        self.assertIn("v-old-fav-3", ids)
        self.assertIn("v-unplayed-fav", ids)
        self.assertIn("v-old-play", ids)
        self.assertEqual([t["id"] for t in tracks if not t["is_liked"]], ["v-old-play"])
        # Adjacent slots should not repeat Aphex Twin back-to-back when another artist is available
        artists = [t["artist"] for t in tracks]
        for idx in range(len(artists) - 1):
            if artists[idx] == "Aphex Twin":
                self.assertNotEqual(artists[idx + 1], "Aphex Twin")

    def test_03_endpoints_require_auth(self):
        self.assertEqual(self.client.get("/api/bot-imports").status_code, 401)
        self.assertEqual(self.client.get("/api/history/vault").status_code, 401)


if __name__ == "__main__":
    unittest.main()
