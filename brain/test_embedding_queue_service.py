"""Tests for the server-side embedding queue service (SQLite -> Qdrant).

Uses a fake Qdrant client and an isolated temporary SQLite (test_db_path), so
the suite never reads or writes the live instance. Covers the recovery
contract: absent points are created with the same id, existing vectors and
processing state are preserved, and Qdrant errors are never mistaken for
"point absent".
"""
import os
import shutil
import sys
import tempfile
import unittest
import uuid
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(__file__))
import test_db_path  # noqa: F401 — isolates test DB, disables live queue delivery

import db
from repositories import tracks
from services import embedding_queue_service as svc


class FakeQdrant:
    """Minimal in-memory stand-in for the Qdrant client methods we use."""

    def __init__(self, existing=None, fail_retrieve=False, fail_upsert=False):
        self.points = {str(key): {"needs_embedding": False} for key in (existing or [])}
        self.fail_retrieve = fail_retrieve
        self.fail_upsert = fail_upsert
        self.retrieve_calls = []
        self.upsert_calls = []

    def retrieve(self, collection_name, ids, with_payload=False, with_vectors=False):
        self.retrieve_calls.append((ids, with_payload, with_vectors))
        if self.fail_retrieve:
            raise RuntimeError("qdrant down")
        return [
            SimpleNamespace(id=pid, payload=self.points[str(pid)])
            for pid in ids
            if str(pid) in self.points
        ]

    def upsert(self, collection_name, points, wait=False):
        if self.fail_upsert:
            raise RuntimeError("upsert down")
        self.upsert_calls.append(points)
        for point in points:
            self.points[str(point.id)] = point.payload


class EmbeddingQueueTestCase(unittest.TestCase):
    def setUp(self):
        self.music_dir = tempfile.mkdtemp(prefix="puuk_embed_queue_")
        self.addCleanup(shutil.rmtree, self.music_dir, ignore_errors=True)
        self._old_music_dir = os.environ.get("MUSIC_DIR")
        os.environ["MUSIC_DIR"] = self.music_dir

    def tearDown(self):
        if self._old_music_dir is None:
            os.environ.pop("MUSIC_DIR", None)
        else:
            os.environ["MUSIC_DIR"] = self._old_music_dir

    def make_file(self, rel_path: str, content: bytes = b"audio") -> str:
        path = os.path.join(self.music_dir, rel_path)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as handle:
            handle.write(content)
        return path

    def make_track(self, rel_path: str, **overrides) -> dict:
        track_id = str(uuid.uuid5(uuid.NAMESPACE_URL, rel_path))
        track = {
            "id": track_id,
            "file_path": rel_path,
            "title": "Song",
            "artist": "Artist",
            "duration": 120.0,
            "genre": "House",
        }
        track.update(overrides)
        return track


class TestEnqueueMissingTracks(EmbeddingQueueTestCase):
    def test_absent_track_is_enqueued_with_matching_id(self):
        self.make_file("Artist - Song.mp3")
        track = self.make_track("Artist - Song.mp3")
        client = FakeQdrant()

        counters = svc.enqueue_missing_tracks(client, [track], self.music_dir)

        self.assertEqual(counters["examined"], 1)
        self.assertEqual(counters["existing"], 0)
        self.assertEqual(counters["enqueued"], 1)
        self.assertEqual(counters["failed"], 0)

        point = client.upsert_calls[0][0]
        self.assertEqual(point.id, track["id"])
        self.assertEqual(len(point.vector), 400)
        self.assertTrue(all(v == 0.0 for v in point.vector))
        self.assertTrue(point.payload["needs_embedding"])
        self.assertEqual(point.payload["file_path"], "Artist - Song.mp3")
        self.assertEqual(point.payload["title"], "Song")
        self.assertEqual(point.payload["artist"], "Artist")
        self.assertEqual(point.payload["loudness_status"], "pending")
        self.assertIsNone(point.payload["normalization_gain_db"])

    def test_existing_processed_point_is_untouched(self):
        self.make_file("Artist - Song.mp3")
        track = self.make_track("Artist - Song.mp3")
        client = FakeQdrant(existing=[track["id"]])

        counters = svc.enqueue_missing_tracks(client, [track], self.music_dir)

        self.assertEqual(counters["existing"], 1)
        self.assertEqual(counters["enqueued"], 0)
        self.assertEqual(client.upsert_calls, [])

    def test_repeat_reconcile_creates_no_new_points(self):
        self.make_file("Artist - Song.mp3")
        track = self.make_track("Artist - Song.mp3")
        client = FakeQdrant()

        svc.enqueue_missing_tracks(client, [track], self.music_dir)
        second = svc.enqueue_missing_tracks(client, [track], self.music_dir)

        self.assertEqual(second["existing"], 1)
        self.assertEqual(second["enqueued"], 0)
        self.assertEqual(len(client.upsert_calls), 1)

    def test_existing_pending_point_is_not_reset(self):
        self.make_file("Artist - Song.mp3")
        track = self.make_track("Artist - Song.mp3")
        client = FakeQdrant(existing=[track["id"]])
        client.points[str(track["id"])] = {"needs_embedding": True, "marker": "keep"}

        svc.enqueue_missing_tracks(client, [track], self.music_dir)

        self.assertEqual(client.points[str(track["id"])], {"needs_embedding": True, "marker": "keep"})
        self.assertEqual(client.upsert_calls, [])

    def test_missing_file_is_skipped(self):
        track = self.make_track("not-on-disk.mp3")
        client = FakeQdrant()

        counters = svc.enqueue_missing_tracks(client, [track], self.music_dir)

        self.assertEqual(counters["missing_file"], 1)
        self.assertEqual(counters["enqueued"], 0)
        self.assertEqual(client.upsert_calls, [])

    def test_path_outside_music_root_is_skipped(self):
        outside_dir = tempfile.mkdtemp(prefix="puuk_outside_")
        self.addCleanup(shutil.rmtree, outside_dir, ignore_errors=True)
        with open(os.path.join(outside_dir, "evil.mp3"), "wb") as handle:
            handle.write(b"x")

        client = FakeQdrant()
        tracks = [
            self.make_track("../evil.mp3"),
            self.make_track(os.path.join(outside_dir, "evil.mp3")),
            self.make_track("/etc/passwd"),
        ]
        counters = svc.enqueue_missing_tracks(client, tracks, self.music_dir)

        self.assertEqual(counters["missing_file"], 3)
        self.assertEqual(client.upsert_calls, [])

    def test_invalid_id_is_skipped(self):
        self.make_file("weird.mp3")
        track = self.make_track("weird.mp3", id="test_api_track_123")
        client = FakeQdrant()

        counters = svc.enqueue_missing_tracks(client, [track], self.music_dir)

        self.assertEqual(counters["invalid_id"], 1)
        self.assertEqual(counters["enqueued"], 0)

    def test_integer_id_is_supported(self):
        self.make_file("numeric.mp3")
        track = self.make_track("numeric.mp3", id="12345")
        client = FakeQdrant()

        counters = svc.enqueue_missing_tracks(client, [track], self.music_dir)

        self.assertEqual(counters["enqueued"], 1)
        self.assertEqual(client.upsert_calls[0][0].id, 12345)

    def test_qdrant_read_error_is_not_treated_as_absent(self):
        self.make_file("Artist - Song.mp3")
        track = self.make_track("Artist - Song.mp3")
        client = FakeQdrant(fail_retrieve=True)

        with self.assertRaises(svc.EmbeddingQueueError):
            svc.enqueue_missing_tracks(client, [track], self.music_dir)
        self.assertEqual(client.upsert_calls, [])

    def test_failure_in_later_lookup_does_not_publish_the_earlier_page(self):
        for name in ("a", "b"):
            self.make_file(name)
        client = FakeQdrant()
        with patch.object(svc, "RETRIEVE_BATCH_SIZE", 1), \
             patch.object(client, "retrieve", side_effect=[[], RuntimeError("down")]):
            with self.assertRaises(svc.EmbeddingQueueError):
                svc.enqueue_missing_tracks(client, (self.make_track(name) for name in ("a", "b")))
        self.assertEqual(client.upsert_calls, [])

    def test_qdrant_upsert_error_is_counted(self):
        self.make_file("Artist - Song.mp3")
        track = self.make_track("Artist - Song.mp3")
        client = FakeQdrant(fail_upsert=True)

        counters = svc.enqueue_missing_tracks(client, [track], self.music_dir)

        self.assertEqual(counters["enqueued"], 0)
        self.assertEqual(counters["failed"], 1)

    def test_limit_caps_created_points(self):
        tracks = []
        for name in ("a.mp3", "b.mp3", "c.mp3"):
            self.make_file(name)
            tracks.append(self.make_track(name))
        client = FakeQdrant()

        counters = svc.enqueue_missing_tracks(client, tracks, self.music_dir, limit=1)

        self.assertEqual(counters["would_enqueue"], 1)
        self.assertEqual(counters["enqueued"], 1)
        self.assertEqual(len(client.upsert_calls[0]), 1)

    def test_dry_run_writes_nothing(self):
        self.make_file("Artist - Song.mp3")
        track = self.make_track("Artist - Song.mp3")
        client = FakeQdrant()

        counters = svc.enqueue_missing_tracks(client, [track], self.music_dir, dry_run=True)

        self.assertEqual(counters["would_enqueue"], 1)
        self.assertEqual(counters["enqueued"], 0)
        self.assertEqual(client.upsert_calls, [])

    def test_analyzed_loudness_matching_file_is_preserved(self):
        path = self.make_file("Artist - Song.mp3")
        stat = os.stat(path)
        track = self.make_track(
            "Artist - Song.mp3",
            loudness_status="analyzed",
            loudness_lufs=-9.5,
            normalization_gain_db=1.5,
            loudness_file_size=stat.st_size,
            loudness_file_mtime_ns=stat.st_mtime_ns,
        )
        client = FakeQdrant()

        svc.enqueue_missing_tracks(client, [track], self.music_dir)

        payload = client.upsert_calls[0][0].payload
        self.assertEqual(payload["loudness_status"], "analyzed")
        self.assertEqual(payload["normalization_gain_db"], 1.5)
        self.assertEqual(payload["loudness_lufs"], -9.5)

    def test_stale_loudness_is_reset_to_pending(self):
        self.make_file("Artist - Song.mp3")
        track = self.make_track(
            "Artist - Song.mp3",
            loudness_status="analyzed",
            loudness_lufs=-9.5,
            normalization_gain_db=1.5,
            loudness_file_size=1,
            loudness_file_mtime_ns=1,
        )
        client = FakeQdrant()

        svc.enqueue_missing_tracks(client, [track], self.music_dir)

        payload = client.upsert_calls[0][0].payload
        self.assertEqual(payload["loudness_status"], "pending")
        self.assertIsNone(payload["normalization_gain_db"])
        self.assertIsNone(payload["loudness_lufs"])


class TestReconcileEmbeddingQueue(EmbeddingQueueTestCase):
    def setUp(self):
        super().setUp()
        env = patch.dict(os.environ, PUUK_DB_PATH=os.path.join(self.music_dir, "queue.db"))
        env.start()
        self.addCleanup(env.stop)
        db.init_db()

    def add_track(self, name, *, track_id=None, album_id=None):
        track_id = track_id or self.make_track(name)["id"]
        db.add_or_update_track(track_id, name, "Song", album_id, "Artist", duration=120.0, genre="House")
        return track_id

    def test_reconcile_recovers_track_already_present_in_sqlite(self):
        stat = os.stat(self.make_file("Artist - Song.mp3"))
        album_id = db.add_or_get_album("Album", album_artist="Album Artist")
        track_id = self.add_track("Artist - Song.mp3", album_id=album_id)
        db.update_track_loudness(track_id, -9.5, -1.0, 1.5, analysis_version="r128-v1",
                                 file_size=stat.st_size, file_mtime_ns=stat.st_mtime_ns)
        client = FakeQdrant()

        counters = svc.reconcile_embedding_queue(client)

        self.assertEqual(counters["examined"], 1)
        self.assertEqual(counters["enqueued"], 1)
        point = client.upsert_calls[0][0]
        self.assertEqual(point.id, track_id)
        self.assertEqual(point.payload["artists"][0]["name"], "Artist")
        self.assertEqual(point.payload["album_artists"][0]["name"], "Album Artist")
        self.assertEqual(point.payload["loudness_status"], "analyzed")
        self.assertEqual(point.payload["loudness_analysis_version"], "r128-v1")
        self.assertEqual(point.payload["loudness_lufs"], -9.5)

    def test_reconcile_skips_unrecoverable_tracks(self):
        # Tracks without a present file must not be recreated (deleted audio).
        client = FakeQdrant(existing=[self.add_track("gone.mp3")])
        counters = svc.reconcile_embedding_queue(client)

        self.assertEqual(counters["missing_file"], 1)
        self.assertEqual(counters["existing"], 0)
        self.assertEqual(client.retrieve_calls, [])
        self.assertEqual(counters["enqueued"], 0)

    def test_next_pass_recovers_after_qdrant_outage(self):
        self.make_file("Artist - Song.mp3")
        self.add_track("Artist - Song.mp3")
        with self.assertRaises(svc.EmbeddingQueueError):
            svc.reconcile_embedding_queue(FakeQdrant(fail_retrieve=True))

        counters = svc.reconcile_embedding_queue(FakeQdrant())
        self.assertEqual(counters["enqueued"], 1)

    def test_only_limited_gaps_load_credits_in_original_order_after_all_id_reads(self):
        raw_uuid = "9C200BC4-99D6-55A5-B95D-69BA3B788F29"
        for index, track_id in enumerate(("12", raw_uuid, "0007", "7", "2", "invalid", "1")):
            name = f"{index}.mp3"
            self.make_file(name)
            self.add_track(name, track_id=track_id)
        client = FakeQdrant(existing=[12, 1])

        with patch.object(svc, "RETRIEVE_BATCH_SIZE", 2), \
             patch.object(tracks, "hydrate_track_credits", wraps=tracks.hydrate_track_credits) as hydrate, \
             patch.object(svc, "_build_payload", wraps=svc._build_payload) as payload:
            counters = svc.reconcile_embedding_queue(client, limit=2)

        self.assertEqual(counters, dict(examined=7, invalid_id=1, existing=2, missing_file=0,
                                        would_enqueue=2, enqueued=2, failed=0, dry_run=False))
        self.assertEqual(client.retrieve_calls, [
            ([12, raw_uuid.lower()], ["needs_embedding", "embedding_status"], False),
            ([7, 2], ["needs_embedding", "embedding_status"], False),
            ([1], ["needs_embedding", "embedding_status"], False),
            ([raw_uuid.lower(), 7], False, False),
        ])
        self.assertEqual([p.payload["file_path"] for p in client.upsert_calls[0]], ["1.mp3", "2.mp3"])
        hydrate.assert_called_once()
        self.assertEqual({row["id"] for row in hydrate.call_args.args[0]}, {raw_uuid, "0007"})
        self.assertEqual(payload.call_count, 2)

    def test_ready_dry_run_and_zero_limit_skip_all_details_and_writes(self):
        self.make_file("song.mp3")
        track_id = self.add_track("song.mp3")
        for existing, dry_run, limit, count in (([track_id], False, None, 0), ([], True, 1, 1), ([], False, 0, 0)):
            client = FakeQdrant(existing=existing)
            with patch.object(db, "get_tracks_for_embedding_reconcile") as details, \
                 patch.object(svc, "_build_payload") as payload:
                counters = svc.reconcile_embedding_queue(client, dry_run=dry_run, limit=limit)
            details.assert_not_called()
            payload.assert_not_called()
            self.assertEqual(counters["would_enqueue"], count)
            self.assertEqual(counters["existing"], len(existing))
            self.assertEqual(client.upsert_calls, [])

    def test_large_backlog_rechecks_every_batch_and_counts_partial_write_failure(self):
        rows = [(str(i), f"{i}.mp3") for i in range(403)]
        for _, path in rows:
            self.make_file(path)
        with closing(db.get_connection()) as conn, conn:
            conn.executemany("INSERT INTO tracks(id, file_path, title) VALUES (?, ?, 'Song')", rows)
        client = FakeQdrant()
        original = client.upsert

        def partial(**kwargs):
            if kwargs["points"][0].id == 100:
                raise RuntimeError("down")
            return original(**kwargs)

        with patch.object(client, "upsert", side_effect=partial), \
             patch.object(db, "get_tracks_for_embedding_reconcile", wraps=db.get_tracks_for_embedding_reconcile) as load:
            counters = svc.reconcile_embedding_queue(client, limit=-1)
        self.assertEqual(counters["would_enqueue"], 402)
        self.assertEqual(counters["failed"], 100)
        self.assertEqual(counters["enqueued"], 302)
        self.assertEqual([len(call.args[0]) for call in load.call_args_list], [400, 2])
        self.assertEqual([len(ids) for ids, _, _ in client.retrieve_calls], [250, 153, 100, 100, 100, 100, 2])
        self.assertEqual([int(key) for key in client.points], [*range(100), *range(200, 402)])

    def test_catalog_and_file_replacements_during_first_read_wait_for_next_pass(self):
        for name in ("deleted", "moved", "revised", "gone", "replaced", "stable"):
            self.make_file(name)
            self.add_track(name)
        self.make_file("renamed")
        self.make_file("other", b"other")
        client = FakeQdrant()
        original = client.retrieve

        def mutate(**kwargs):
            if not client.retrieve_calls:
                with closing(db.get_connection()) as conn, conn:
                    conn.execute("DELETE FROM tracks WHERE file_path='deleted'")
                    conn.execute("UPDATE tracks SET file_path='renamed' WHERE file_path='moved'")
                    conn.execute("UPDATE tracks SET file_size=500 WHERE file_path='revised'")
                    conn.execute("UPDATE tracks SET title='Changed' WHERE file_path='stable'")
                os.remove(os.path.join(self.music_dir, "gone"))
                target = os.path.join(self.music_dir, "replaced")
                mtime = os.stat(target).st_mtime_ns
                os.replace(os.path.join(self.music_dir, "other"), target)
                os.utime(target, ns=(mtime, mtime))  # same size and mtime, different file
            return original(**kwargs)

        with patch.object(client, "retrieve", side_effect=mutate):
            counters = svc.reconcile_embedding_queue(client)

        self.assertEqual(counters["would_enqueue"], 6)
        self.assertEqual(counters["enqueued"], 1)
        self.assertEqual(client.upsert_calls[0][0].payload["title"], "Changed")

    def test_recheck_preserves_newly_ready_point_and_stops_on_error(self):
        self.make_file("song.mp3")
        track_id = self.add_track("song.mp3")
        client = FakeQdrant()
        ready = SimpleNamespace(id=track_id.upper())
        with patch.object(client, "retrieve", side_effect=[[], [ready]]):
            counters = svc.reconcile_embedding_queue(client)
        self.assertEqual(counters["would_enqueue"], 1)
        self.assertEqual(counters["enqueued"], 0)
        with patch.object(client, "retrieve", side_effect=[[], RuntimeError("down")]):
            with self.assertRaises(svc.EmbeddingQueueError):
                svc.reconcile_embedding_queue(client)
        with patch.object(client, "retrieve", side_effect=[[], [SimpleNamespace(id=42)]]):
            with self.assertRaises(svc.EmbeddingQueueError):
                svc.reconcile_embedding_queue(client)
        self.assertEqual(client.upsert_calls, [])

    def test_recheck_drops_changes_during_final_network_read(self):
        for name in ("deleted", "revised", "gone", "escaped", "stable"):
            self.make_file(name)
            self.add_track(name)
        client = FakeQdrant()
        original = client.retrieve

        def mutate(**kwargs):
            if len(client.retrieve_calls) == 1:
                with closing(db.get_connection()) as conn, conn:
                    conn.execute("DELETE FROM tracks WHERE file_path='deleted'")
                    conn.execute("UPDATE tracks SET file_mtime_ns=100 WHERE file_path='revised'")
                os.remove(os.path.join(self.music_dir, "gone"))
                path = os.path.join(self.music_dir, "escaped")
                os.unlink(path)
                outside = tempfile.NamedTemporaryFile()
                self.addCleanup(outside.close)
                os.symlink(outside.name, path)
            return original(**kwargs)

        with patch.object(client, "retrieve", side_effect=mutate):
            counters = svc.reconcile_embedding_queue(client)
        self.assertEqual(counters["would_enqueue"], 5)
        self.assertEqual(counters["enqueued"], 1)
        self.assertEqual(client.upsert_calls[0][0].payload["file_path"], "stable")


class TestCoercePointId(unittest.TestCase):
    def test_uuid_is_canonicalized(self):
        value = "9C200BC4-99D6-55A5-B95D-69BA3B788F29"
        self.assertEqual(svc.coerce_point_id(value), str(uuid.UUID(value)))

    def test_unsigned_integer(self):
        self.assertEqual(svc.coerce_point_id("42"), 42)

    def test_non_numeric_string_is_invalid(self):
        self.assertIsNone(svc.coerce_point_id("test_api_track_123"))

    def test_none_is_invalid(self):
        self.assertIsNone(svc.coerce_point_id(None))


if __name__ == "__main__":
    unittest.main()
