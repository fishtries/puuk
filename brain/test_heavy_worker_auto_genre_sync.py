"""Focused tests for empty classifications and durable Qdrant delivery."""
import json
import os
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, os.path.dirname(__file__))
import test_db_path  # noqa: F401

import db
import heavy_worker


class TestHeavyWorkerAutoGenreSync(unittest.TestCase):
    def setUp(self):
        self.track_id = "sync-test-track"
        db.add_or_update_track(
            self.track_id,
            "sync-test-track.mp3",
            "Sync test",
            None,
            "Artist",
        )

    def test_empty_classification_is_marked_completed(self):
        client = Mock()
        heavy_worker.update_database_records(
            client,
            self.track_id,
            [0.1] * 400,
            {"file_path": "sync-test-track.mp3"},
            [],
            "genre-model",
            "2026-01-01T00:00:00+00:00",
        )

        track = db.get_track(self.track_id)
        self.assertEqual(json.loads(track["auto_genres"]), [])
        self.assertEqual(track["auto_genre_status"], "classified")
        self.assertEqual(track["auto_genre_sync_pending"], 0)
        self.assertEqual(client.upsert.call_count, 1)

    def test_qdrant_failure_leaves_durable_pending_record(self):
        client = Mock()
        client.upsert.side_effect = RuntimeError("qdrant unavailable")

        with self.assertRaises(RuntimeError):
            heavy_worker.update_database_records(
                client,
                self.track_id,
                [0.1] * 400,
                {"file_path": "sync-test-track.mp3"},
                [],
                "genre-model",
                "2026-01-01T00:00:00+00:00",
            )

        track = db.get_track(self.track_id)
        self.assertEqual(track["auto_genre_status"], "classified")
        self.assertEqual(track["auto_genre_sync_pending"], 1)

    def test_resync_retries_from_sqlite_without_overwriting_it_from_qdrant(self):
        db.update_track_auto_genres(
            self.track_id,
            [],
            "genre-model",
            "2026-01-01T00:00:00+00:00",
            sync_pending=True,
        )
        point = Mock()
        point.id = self.track_id
        point.vector = [0.1] * 400
        point.payload = {"file_path": "sync-test-track.mp3", "old": True}
        client = Mock()
        client.retrieve.return_value = [point]

        self.assertEqual(heavy_worker.resync_auto_genres_to_qdrant(client), 1)
        client.upsert.assert_not_called()
        client.set_payload.assert_called_once_with(
            collection_name=heavy_worker.COLLECTION_NAME,
            points=[self.track_id],
            payload={
                "auto_genres": [],
                "auto_genre_model": "genre-model",
                "auto_genre_status": "classified",
                "auto_genre_updated_at": "2026-01-01T00:00:00+00:00",
            },
        )
        self.assertFalse(db.get_pending_auto_genre_syncs())

    def test_backfill_skips_completed_empty_classification(self):
        completed_empty = Mock(id="completed-empty", payload={
            "needs_embedding": False,
            "auto_genre_status": "classified",
            "auto_genres": [],
        })
        not_yet_classified = Mock(id="not-classified", payload={
            "needs_embedding": False,
        })
        failed = Mock(id="failed", payload={
            "needs_embedding": False,
            "auto_genre_status": "failed",
        })
        client = Mock()
        client.scroll.return_value = ([completed_empty, failed, not_yet_classified], None)

        tracks = heavy_worker.get_backfill_tracks(client)

        self.assertEqual([track.id for track in tracks], ["not-classified"])

    def test_backfill_skips_legacy_qdrant_payload_with_auto_genres(self):
        legacy = Mock(id="legacy", payload={
            "needs_embedding": False,
            "auto_genres": [{"name": "House", "confidence": 0.8}],
        })
        client = Mock()
        client.scroll.return_value = ([legacy], None)

        self.assertEqual(heavy_worker.get_backfill_tracks(client), [])

    def test_retry_failed_backfill_includes_stale_qdrant_genres(self):
        failed_with_stale_genres = Mock(id="failed-stale", payload={
            "needs_embedding": False,
            "auto_genre_status": "failed",
            "auto_genres": [{"name": "Stale", "confidence": 0.9}],
        })
        client = Mock()
        client.scroll.return_value = ([failed_with_stale_genres], None)

        tracks = heavy_worker.get_backfill_tracks(client, include_failed=True)

        self.assertEqual([track.id for track in tracks], ["failed-stale"])

    def test_failed_classification_clears_stale_qdrant_and_sqlite_genres(self):
        db.update_track_auto_genres(
            self.track_id,
            [{"name": "Stale", "confidence": 0.9}],
            "old-model",
        )
        payload = {
            "needs_embedding": False,
            "auto_genres": [{"name": "Stale", "confidence": 0.9}],
            "auto_genre_model": "old-model",
        }
        client = Mock()
        heavy_worker.update_database_records(
            client,
            self.track_id,
            [0.1] * 400,
            payload,
            None,
            None,
        )

        stored = db.get_track(self.track_id)
        self.assertIsNone(stored["auto_genres"])
        self.assertEqual(stored["auto_genre_status"], "failed")
        sent_payload = client.upsert.call_args.kwargs["points"][0].payload
        self.assertNotIn("auto_genres", sent_payload)
        self.assertEqual(sent_payload["auto_genre_status"], "failed")

    def test_qdrant_pull_does_not_overwrite_sqlite_pending_values(self):
        db.update_track_auto_genres(
            self.track_id,
            [{"name": "Local", "confidence": 0.9}],
            "local-model",
            "2026-01-01T00:00:00+00:00",
            sync_pending=True,
        )
        record = Mock(id=self.track_id, payload={
            "auto_genre_status": "classified",
            "auto_genres": [{"name": "Stale", "confidence": 0.3}],
            "auto_genre_model": "stale-model",
        })
        client = Mock()
        client.scroll.return_value = ([record], None)

        heavy_worker.resync_auto_genres_from_qdrant_to_sqlite(client)

        stored = db.get_track(self.track_id)
        self.assertEqual(json.loads(stored["auto_genres"])[0]["name"], "Local")
        self.assertEqual(stored["auto_genre_sync_pending"], 1)

    def test_qdrant_only_track_is_created_before_auto_genre_update(self):
        track_id = "qdrant-only-track"
        payload = {
            "file_path": "Artist - New Song.mp3",
            "title": "New Song",
            "artist": "Artist",
        }
        client = Mock()

        heavy_worker.update_database_records(
            client,
            track_id,
            [0.1] * 400,
            payload,
            [{"name": "House", "confidence": 0.8}],
            "genre-model",
            "2026-01-01T00:00:00+00:00",
        )

        track = db.get_track(track_id)
        self.assertIsNotNone(track)
        self.assertEqual(track["title"], "New Song")
        self.assertEqual(track["artist"], "Artist")
        self.assertEqual(json.loads(track["auto_genres"])[0]["name"], "House")

    def test_sqlite_only_track_is_added_to_embedding_queue(self):
        client = Mock()
        client.scroll.return_value = ([], None)
        client.retrieve.return_value = []

        track_id = "9c200bc4-99d6-55a5-b95d-69ba3b788f29"
        track = {"id": track_id, "file_path": "sync-test-track.mp3", "file_size": 1, "file_mtime_ns": 2}
        candidates = [{"id": "test_api_track_123", "file_path": "test.mp3"}, track]
        with patch.object(db, "get_worker_track_files", return_value=candidates), \
                patch.object(db, "get_tracks_for_embedding_reconcile", return_value=[track]) as load:
            added = heavy_worker.sync_sqlite_tracks_to_qdrant(client, limit=1, source=Mock())

        load.assert_called_once_with([track_id], include_lyrics=True)
        self.assertEqual(added, 1)
        points = client.upsert.call_args.kwargs["points"]
        self.assertEqual(len(points), 1)
        point = points[0]
        self.assertEqual(point.id, track_id)
        self.assertEqual(len(point.vector), 400)
        self.assertEqual(point.payload["needs_embedding"], True)
        self.assertEqual(point.payload["file_path"], "sync-test-track.mp3")

    def test_deleted_audio_is_not_recreated_from_stale_sqlite(self):
        client = Mock()
        client.scroll.return_value = ([], None)
        source = Mock()
        source.stat.side_effect = FileNotFoundError("deleted")
        with patch.object(db, "get_worker_track_files", return_value=[{
            "id": "9c200bc4-99d6-55a5-b95d-69ba3b788f29",
            "file_path": "deleted.mp3",
        }]):
            self.assertEqual(heavy_worker.sync_sqlite_tracks_to_qdrant(client, source=source), 0)
        client.retrieve.assert_not_called()
        client.upsert.assert_not_called()

    def test_local_audio_source_resolves_only_inside_root(self):
        from tempfile import TemporaryDirectory
        from pathlib import Path

        with TemporaryDirectory() as root:
            audio = Path(root) / "Artist - Song.mp3"
            audio.write_bytes(b"audio")
            source = heavy_worker.LocalAudioSource(root)
            target = Path(root) / "copy.mp3"
            source.get("Artist - Song.mp3", str(target))
            self.assertEqual(target.read_bytes(), b"audio")
            with self.assertRaises(ValueError):
                source.stat("../outside.mp3")

    def test_get_loudness_tracks_reconciles_stale_local_claim_absent_from_qdrant(self):
        import uuid

        rel_path = "telegram/bf/reimported-loudness.mp3"
        old_id = str(uuid.uuid5(uuid.NAMESPACE_URL, rel_path))
        new_id = str(uuid.uuid4())
        db.add_or_update_track(old_id, rel_path, "Old Track", None, "Old Artist")

        client = Mock()
        client.retrieve.return_value = []
        record = Mock(
            id=new_id,
            payload={
                "file_path": rel_path,
                "title": "New Track",
                "artist": "New Artist",
                "loudness_status": "pending",
            },
        )
        client.scroll.return_value = ([record], None)

        tracks = heavy_worker.get_loudness_tracks(client, limit=10)

        self.assertEqual([str(t.id) for t in tracks], [new_id])
        self.assertIsNone(db.get_track(old_id))
        new_row = db.get_track(new_id)
        self.assertIsNotNone(new_row)
        self.assertEqual(new_row["file_path"], rel_path)
        client.retrieve.assert_called_once()

    def test_update_database_records_reconciles_stale_local_claim_absent_from_qdrant(self):
        import uuid

        rel_path = "telegram/7d/reimported-embed.mp3"
        old_id = str(uuid.uuid5(uuid.NAMESPACE_URL, rel_path))
        new_id = str(uuid.uuid4())
        db.add_or_update_track(old_id, rel_path, "Old Track", None, "Old Artist")

        client = Mock()
        payload = {
            "file_path": rel_path,
            "title": "Reimported Track",
            "artist": "Artist",
            "needs_embedding": True,
        }
        # Only the new job exists. The stale local owner must be checked separately.
        current = Mock(id=new_id, payload=payload.copy())
        client.retrieve.side_effect = lambda ids, **kw: [current] if ids == [new_id] else []

        heavy_worker.update_database_records(
            client,
            new_id,
            [0.2] * 400,
            payload,
            [{"name": "Electronic", "confidence": 0.9}],
            "genre-model",
            "2026-12-05T12:00:00+00:00",
        )

        self.assertIsNone(db.get_track(old_id))
        new_row = db.get_track(new_id)
        self.assertIsNotNone(new_row)
        self.assertEqual(new_row["auto_genre_status"], "classified")
        self.assertEqual(new_row["auto_genre_sync_pending"], 0)
        client.upsert.assert_called_once()

    def test_reconcile_releases_claim_without_tombstoning_if_old_track_moved_in_qdrant(self):
        import uuid

        old_rel = "telegram/moved-old.mp3"
        new_rel = "telegram/moved-new.mp3"
        old_id = str(uuid.uuid4())
        new_id = str(uuid.uuid4())
        db.add_or_update_track(old_id, old_rel, "Moved Track", None, "Artist")

        client = Mock()
        client.retrieve.return_value = [Mock(id=old_id, payload={"file_path": new_rel})]

        synced = heavy_worker.ensure_track_in_sqlite(
            new_id,
            {"file_path": old_rel, "title": "Replacement", "artist": "Artist"},
            qdrant_client=client,
        )

        self.assertTrue(synced)
        self.assertIsNotNone(db.get_track(old_id))
        self.assertIsNotNone(db.get_track(new_id))
        from repositories.share_entities import recovery_allowed
        self.assertTrue(recovery_allowed(old_id))

    def test_live_qdrant_path_conflict_skips_record_without_deleting_or_crashing(self):
        import uuid

        rel_path = "telegram/duplicate-live.mp3"
        old_id = str(uuid.uuid4())
        new_id = str(uuid.uuid4())
        valid_id = str(uuid.uuid4())
        db.add_or_update_track(old_id, rel_path, "Live Owner", None, "Artist")

        client = Mock()
        client.retrieve.return_value = [Mock(id=old_id, payload={"file_path": rel_path})]
        conflict_rec = Mock(
            id=new_id,
            payload={"file_path": rel_path, "title": "Dup", "loudness_status": "pending"},
        )
        valid_rec = Mock(
            id=valid_id,
            payload={"file_path": "telegram/valid-after-dup.mp3", "title": "Valid", "loudness_status": "pending"},
        )
        client.scroll.return_value = ([conflict_rec, valid_rec], None)

        tracks = heavy_worker.get_loudness_tracks(client, limit=10)

        self.assertEqual([str(t.id) for t in tracks], [valid_id])
        self.assertIsNotNone(db.get_track(old_id))
        self.assertIsNone(db.get_track(new_id))

        from repositories.share_entities import IdentityNotClaimed
        with self.assertRaises(IdentityNotClaimed):
            heavy_worker.update_database_records(
                client,
                new_id,
                [0.1] * 400,
                {"file_path": rel_path, "title": "Dup"},
                [],
                "genre-model",
            )
        client.upsert.assert_not_called()

    def test_tombstoned_and_invalid_paths_are_skipped_without_orphan_albums(self):
        import uuid

        tomb_id = str(uuid.uuid4())
        db.add_or_update_track(tomb_id, "telegram/tomb.mp3", "Tomb", None, "Artist")
        db.delete_track(tomb_id)

        valid_id = str(uuid.uuid4())
        tomb_rec = Mock(
            id=tomb_id,
            payload={"file_path": "telegram/tomb.mp3", "album": "Should Not Be Created", "loudness_status": "pending"},
        )
        bad_path_rec = Mock(
            id=str(uuid.uuid4()),
            payload={"file_path": "../escape.mp3", "album": "Orphan Escape Album", "loudness_status": "pending"},
        )
        valid_rec = Mock(
            id=valid_id,
            payload={"file_path": "telegram/healthy.mp3", "title": "Healthy", "loudness_status": "pending"},
        )
        client = Mock()
        client.scroll.return_value = ([tomb_rec, bad_path_rec, valid_rec], None)

        albums_before = {a["title"] for a in db.get_all_albums()}
        tracks = heavy_worker.get_loudness_tracks(client, limit=10)
        albums_after = {a["title"] for a in db.get_all_albums()}

        self.assertEqual([str(t.id) for t in tracks], [valid_id])
        self.assertIsNone(db.get_track(tomb_id))
        self.assertEqual(albums_before, albums_after)

    def test_get_loudness_tracks_still_raises_on_qdrant_scroll_error(self):
        client = Mock()
        client.scroll.side_effect = RuntimeError("connection reset by peer")

        with self.assertRaises(RuntimeError):
            heavy_worker.get_loudness_tracks(client, limit=10)

    def test_process_loudness_and_resync_skip_unclaimable_tracks(self):
        import uuid

        tomb_id = str(uuid.uuid4())
        db.add_or_update_track(tomb_id, "telegram/tomb-proc.mp3", "Tomb", None, "Artist")
        db.delete_track(tomb_id)

        valid_id = str(uuid.uuid4())
        client = Mock()
        tomb_record = Mock(id=tomb_id, payload={"file_path": "telegram/tomb-proc.mp3"})
        self.assertFalse(heavy_worker.process_loudness_for_track(client, tomb_record, Mock()))

        valid_record = Mock(
            id=valid_id,
            payload={
                "file_path": "telegram/resync-valid.mp3",
                "auto_genre_status": "classified",
                "auto_genres": [{"name": "Techno", "confidence": 0.9}],
                "auto_genre_model": "genre-model",
                "auto_genre_updated_at": "2026-12-05T12:00:00+00:00",
            },
        )
        tomb_genre_record = Mock(
            id=tomb_id,
            payload={
                "file_path": "telegram/tomb-proc.mp3",
                "auto_genre_status": "classified",
                "auto_genres": [{"name": "House", "confidence": 0.8}],
            },
        )
        client.scroll.return_value = ([tomb_genre_record, valid_record], None)

        synced = heavy_worker.resync_auto_genres_from_qdrant_to_sqlite(client)
        self.assertEqual(synced, 1)
        self.assertIsNone(db.get_track(tomb_id))
        self.assertIsNotNone(db.get_track(valid_id))


if __name__ == "__main__":
    unittest.main()
