"""Server delivery of completed genre predictions from the separate ML worker."""
from contextlib import closing
import asyncio
import json
from types import SimpleNamespace
from unittest.mock import Mock
import uuid

import test_db_path  # noqa: F401
import pytest

import db
from services import genre_sync_service as sync
from services.genre_mixes import build_catalog


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "catalog.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    points = {}

    def add(genre=None, genres=None):
        track_id = str(uuid.uuid4())
        path = tmp_path / (track_id + ".mp3")
        path.write_bytes(b"song")
        stat = path.stat()
        db.add_or_update_track(track_id, path.name, "Track", None, "Artist", genre=genre,
                               file_size=stat.st_size, file_mtime_ns=stat.st_mtime_ns)
        points[track_id] = dict(
            file_path=path.name, file_size=stat.st_size, file_mtime_ns=stat.st_mtime_ns,
            needs_embedding=False, auto_genre_status="classified", auto_genre_model="discogs",
            auto_genre_updated_at="2026-12-01T10:00:00+00:00",
            auto_genres=[{"name": "Indie Rock", "confidence": 0.71}] if genres is None else genres,
        )
        return track_id

    def retrieve(**kwargs):
        assert kwargs["with_vectors"] is False
        return [SimpleNamespace(id=key, payload=points[key])
                for key in reversed(kwargs["ids"]) if key in points]

    client = Mock()
    client.retrieve.side_effect = retrieve
    return add, points, client


def test_delivery_fills_only_missing_genres_and_refreshes_the_mix_catalog(catalog, monkeypatch):
    add, points, client = catalog
    ids = [add(), add(genre="Trap"), add(genres=[]), add(), add()]
    monkeypatch.setattr(sync, "_BATCH_SIZE", 2)
    version = db.get_catalog_version()
    assert sync.sync_missing_genres(client, dry_run=True)["would_sync"] == 5
    assert db.get_catalog_version() == version
    assert db.get_track(ids[0])["auto_genres"] is None
    client.reset_mock()
    assert sync.sync_missing_genres(client)["synced"] == 5
    assert client.retrieve.call_count == 3
    assert db.get_catalog_version() == version + 3
    manual = db.get_track(ids[1])
    assert manual["genre"] == "Trap"
    assert json.loads(manual["auto_genres"]) == points[ids[1]]["auto_genres"]
    assert manual["auto_genre_model"] == "discogs"
    assert manual["auto_genre_updated_at"] == points[ids[1]]["auto_genre_updated_at"]
    assert db.get_track(ids[2])["auto_genres"] == "[]"
    assert db.get_track(ids[2])["auto_genre_status"] == "classified"
    mixes = build_catalog()
    assert mixes["memberships"][ids[0]] == ["indie-rock"]
    assert mixes["memberships"][ids[1]] == ["trap"]
    assert ids[2] not in mixes["memberships"]
    assert {f["id"]: f["track_count"] for f in mixes["families"]} == {"rock": 3, "hip-hop": 1}
    client.reset_mock()
    assert sync.sync_missing_genres(client)["synced"] == 0
    client.retrieve.assert_not_called()
    assert db.get_catalog_version() == version + 3


def test_bad_unfinished_or_unrelated_results_cannot_fill_gaps(catalog, tmp_path):
    add, points, client = catalog
    for changes in [
        {"needs_embedding": True}, {"auto_genre_status": "failed"}, {"auto_genres": None},
        {"auto_genres": [None]}, {"auto_genres": [{"name": "House", "confidence": True}]},
        {"auto_genres": [{"name": "Rock", "confidence": float("nan")}]},
        {"auto_genres": [{"name": "", "confidence": 1}]}, {"auto_genre_updated_at": "bad"},
        {"file_size": 5}, {"file_path": "different.mp3"}, {"file_mtime_ns": None},
    ]:
        points[add()].update(changes)
    del points[add()]
    gone, changed = add(), add()
    (tmp_path / points[gone]["file_path"]).unlink()
    (tmp_path / points[changed]["file_path"]).write_bytes(b"another song")
    valid = add()
    assert sync.sync_missing_genres(client)["synced"] == 1
    assert list(build_catalog()["memberships"]) == [valid]


def test_symlink_outside_music_root_is_never_used(catalog, tmp_path):
    add, points, client = catalog
    root = tmp_path / "music"
    root.mkdir()
    key = add()
    name = points[key]["file_path"]
    (root / name).symlink_to(tmp_path / name)
    assert sync.sync_missing_genres(client, music_root=root)["stale"] == 1
    assert db.get_track(key)["auto_genres"] is None


def test_pending_blocked_or_completed_rows_are_not_requested(catalog):
    add, _, client = catalog
    pending, blocked, completed = add(), add(), add()
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE tracks SET auto_genre_sync_pending=1 WHERE id=?", (pending,))
        conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id=?", (blocked,))
    db.update_track_auto_genres(completed, [], "new")
    assert sync.sync_missing_genres(client)["examined"] == 0
    client.retrieve.assert_not_called()


def test_catalog_wins_if_track_changes_in_flight(catalog):
    add, points, client = catalog
    updated, replaced, pending, blocked, deleted = [add() for _ in range(5)]
    retrieve = client.retrieve.side_effect

    def race(**kwargs):
        records = retrieve(**kwargs)
        db.update_track_auto_genres(updated, [], "new")
        with closing(db.get_connection()) as conn, conn:
            conn.execute("UPDATE tracks SET file_size=file_size+1 WHERE id=?", (replaced,))
            conn.execute("UPDATE tracks SET auto_genre_sync_pending=1 WHERE id=?", (pending,))
            conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id=?", (blocked,))
        db.delete_track(deleted)
        return records

    client.retrieve.side_effect = race
    assert sync.sync_missing_genres(client)["synced"] == 0
    assert db.get_track(updated)["auto_genre_model"] == "new"
    for key in (replaced, pending, blocked):
        assert db.get_track(key)["auto_genres"] is None
    assert db.get_track(deleted) is None


def test_outage_closes_client_and_retries_only_the_remaining_batch(catalog, monkeypatch):
    add, points, client = catalog
    ids = sorted([add(), add()])
    retrieve = client.retrieve.side_effect
    monkeypatch.setattr(sync, "_BATCH_SIZE", 1)
    factory = Mock(return_value=client)
    monkeypatch.setattr(sync, "get_qdrant_client", factory)
    client.retrieve.side_effect = [retrieve(ids=ids[:1], with_vectors=False), TimeoutError()]
    with pytest.raises(TimeoutError):
        sync.run_genre_sync()
    factory.assert_called_once_with(timeout=10)
    client.close.assert_called_once()
    client.retrieve.side_effect = retrieve
    assert sync.run_genre_sync()["synced"] == 1
    assert client.retrieve.call_args.kwargs["ids"] == ids[1:]


def test_periodic_sync_survives_qdrant_failure(monkeypatch):
    import api

    run = Mock(side_effect=[TimeoutError(), dict(synced=1)])
    monkeypatch.setattr(sync, "run_genre_sync", run)

    async def exercise():
        waits = []

        async def sleep(delay):
            waits.append(delay)
            if len(waits) == 2:
                raise asyncio.CancelledError

        monkeypatch.setattr(api.asyncio, "sleep", sleep)
        with pytest.raises(asyncio.CancelledError):
            await api._genre_sync_loop()
        assert waits == [api.GENRE_SYNC_INTERVAL_SEC] * 2

    asyncio.run(exercise())
    assert run.call_count == 2


def test_old_worker_and_backfill_infer_only_verified_empty_discogs_results(catalog):
    from services.genre_taxonomy import DISCOGS_LABELS, DISCOGS_MODEL

    add, points, client = catalog
    new, old, stale, wrong_time, strong, weak = [add(genres=[]) for _ in range(6)]
    values = [0.0] * 400
    for label in ("Pop---City Pop", "Pop---Europop"):
        values[DISCOGS_LABELS.index(label)] = 0.16
    for key, payload in points.items():
        payload["auto_genre_model"] = DISCOGS_MODEL
        if key != new:
            db.update_track_auto_genres(key, [], DISCOGS_MODEL, payload["auto_genre_updated_at"])
    points[stale]["file_size"] += 1
    points[wrong_time]["auto_genre_updated_at"] = "2026-11-01T10:00:00+00:00"
    db.update_track_auto_genres(strong, [{"name": "Punk", "confidence": .55}], DISCOGS_MODEL)

    def retrieve(ids, with_vectors, **kwargs):
        return [SimpleNamespace(id=key, payload=points[key],
                                vector=([0.05] * 400 if key == weak else values) if with_vectors else None)
                for key in ids]

    client.retrieve.side_effect = retrieve
    assert sync.sync_missing_genres(client)["inferred"] == 1
    assert client.retrieve.call_args.kwargs["ids"] == [new]
    assert sync.sync_missing_genres(client, backfill=True, dry_run=True)["would_sync"] == 1
    assert db.get_track(old)["auto_genres"] == "[]"
    counts = sync.sync_missing_genres(client, backfill=True)
    assert counts["synced"] == 1 and counts["stale"] == 2
    for key in (new, old):
        genre, = json.loads(db.get_track(key)["auto_genres"])
        assert genre["name"] == "Pop" and genre["source"] == "family_consensus"
    for key in (stale, wrong_time, weak):
        assert db.get_track(key)["auto_genres"] == "[]"
    assert json.loads(db.get_track(strong)["auto_genres"])[0]["name"] == "Punk"
    version = db.get_catalog_version()
    assert sync.sync_missing_genres(client, backfill=True)["synced"] == 0
    assert db.get_catalog_version() == version
