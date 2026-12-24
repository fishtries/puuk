import test_db_path  # noqa: F401

import inspect
import sys
from pathlib import Path
from unittest.mock import Mock, patch

import pytest
from qdrant_client import QdrantClient, models

import heavy_worker as worker


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(worker, "_QUEUE_PAGE_SIZE", 2)
    local = QdrantClient(":memory:")
    local.create_collection(
        collection_name=worker.COLLECTION_NAME,
        vectors_config=models.VectorParams(size=worker.VECTOR_SIZE, distance=models.Distance.DOT),
    )
    try:
        yield local
    finally:
        local.close()


def add(client, point_id, *, value=1.0, **fields):
    payload = {"needs_embedding": True, "file_path": f"{point_id}.mp3", **fields}
    point = models.PointStruct(id=point_id, vector=[value] * worker.VECTOR_SIZE, payload=payload)
    client.upsert(worker.COLLECTION_NAME, [point])


def read(client, point_id):
    return client.retrieve(worker.COLLECTION_NAME, [point_id], with_vectors=True)[0]


@pytest.mark.parametrize(
    "limit,expected,limits",
    [
        (1, [0], [1]),
        (2, [0, 3], [2]),
        (3, [0, 3, 4], [2, 1]),
        (None, [0, 3, 4, 5, 6], [2, 2, 2]),
        (0, [0, 3, 4, 5, 6], [2, 2, 2]),
        (-1, [0, 3, 4, 5], [2, 2, 2]),
        (-8, [], [2, 2, 2]),
    ],
)
def test_embedding_limit_applies_after_filtering(client, limit, expected, limits):
    for i in range(7):
        add(client, i, needs_embedding=i != 1, embedding_status="missing_file" if i == 2 else "pending")
    with patch.object(client, "scroll", wraps=client.scroll) as scroll:
        tracks = worker.get_unprocessed_tracks(client, limit)
    assert [call.kwargs["limit"] for call in scroll.call_args_list] == limits
    assert [call.kwargs["with_payload"] for call in scroll.call_args_list] == [True] + [False] * (len(limits) - 1)
    assert all(not call.kwargs["with_vectors"] for call in scroll.call_args_list)
    with patch.object(client, "retrieve", wraps=client.retrieve) as retrieve:
        loaded = list(worker.iter_unprocessed_tracks(client, tracks))
    assert [track.id for track in loaded] == expected
    assert [track.payload["file_path"] for track in loaded] == [f"{i}.mp3" for i in expected]
    assert retrieve.call_count == max(0, (len(expected) - 1) // 2)
    assert all(len(c.kwargs["ids"]) <= 2 and not c.kwargs["with_vectors"] for c in retrieve.call_args_list)


def test_embedding_scroll_uses_next_id_and_rechecks_deferred_tracks(client):
    for i in range(0, 17, 2):
        add(client, i)
    scroll = client.scroll

    def changing_queue(**kwargs):
        page = scroll(**kwargs)
        if kwargs["offset"] is None:
            client.delete(worker.COLLECTION_NAME, [4])
            add(client, 1)
        return page

    with patch.object(client, "scroll", side_effect=changing_queue):
        tracks = worker.get_unprocessed_tracks(client)
    assert [track.id for track in tracks] == [0, 2, 6, 8, 10, 12, 14, 16]

    retrieve = client.retrieve
    with patch.object(client, "retrieve", side_effect=lambda **kwargs: retrieve(**kwargs)[::-1]):
        records = worker.iter_unprocessed_tracks(client, tracks)
        assert next(records).id == 0
        client.delete(worker.COLLECTION_NAME, [6])
        add(client, 8, needs_embedding=False)
        add(client, 10, embedding_status="missing_file")
        add(client, 12, lyrics="new")
        add(client, 18)
        remaining = list(records)
    assert [r.id for r in remaining] == [2, 12, 14, 16]
    assert remaining[1].payload["lyrics"] == "new"
    assert [t.id for t in worker.get_unprocessed_tracks(client)] == [0, 1, 2, 12, 14, 16, 18]


def test_genre_selection_reads_only_completion_fields_and_limits_matches(client):
    add(client, 0, needs_embedding=False, auto_genre_status="classified", auto_genres=[])
    add(client, 1, needs_embedding=False, auto_genres=[{"name": "Old"}])
    add(client, 2, needs_embedding=False, auto_genre_status="failed", auto_genres=[{"name": "Old"}])
    add(client, 3, needs_embedding=False, auto_genres=[])
    add(client, 4)
    add(client, 5, needs_embedding=False)
    with patch.object(client, "scroll", wraps=client.scroll) as scroll:
        assert [t.id for t in worker.get_backfill_tracks(client, limit=1)] == [3]
    assert scroll.call_count == 2
    for call in scroll.call_args_list:
        assert set(call.kwargs["with_payload"]) == {"auto_genre_status", "auto_genres"}
        assert call.kwargs["with_vectors"] is False
    assert [t.id for t in worker.get_backfill_tracks(client, limit=-1, include_failed=True)] == [2]
    assert [t.id for t in worker.get_backfill_tracks(client, limit=0, include_failed=True)] == [2, 3, 5]


@pytest.fixture
def processing(monkeypatch, tmp_path):
    calls = Mock()
    calls.source.get.side_effect = lambda remote, local: Path(local).write_bytes(b"fixture")
    calls.analyze.return_value = ([2.0] * worker.VECTOR_SIZE, [], "model", "now")
    calls.ensure.return_value = True
    monkeypatch.setattr(worker, "TEMP_DIR", tmp_path)
    monkeypatch.setattr(worker, "setup_audio_source", lambda: (None, calls.source))
    monkeypatch.setattr(worker, "process_audio_file", calls.analyze)
    monkeypatch.setattr(worker, "ensure_track_in_sqlite", calls.ensure)
    monkeypatch.setattr(worker, "get_existing_track_ids", lambda ids: set())
    monkeypatch.setattr(worker.db, "mark_auto_genre_failed", calls.failed)
    monkeypatch.setattr(worker.db, "mark_auto_genre_sync_complete", calls.complete)
    monkeypatch.setattr(worker.db, "update_track_auto_genres", calls.persist)
    yield calls
    assert not list(tmp_path.iterdir())
    calls.source.close.assert_called()


@pytest.mark.parametrize(
    "mode,limit,expected",
    [
        ("--once", 1, ["0", "1", "2", "3", "4", "loudness"]),
        ("--embedding-backfill", 3, ["0", "1", "2", "loudness"]),
        ("--embedding-backfill", -1, ["0", "1", "2", "3", "loudness"]),
        ("--embedding-backfill", 0, ["0", "1", "2", "3", "4", "loudness"]),
        (None, 1, ["0", "1", "2", "3", "4", "loudness", "5"]),
    ],
)
def test_main_finishes_original_queue_before_new_work(client, processing, monkeypatch, mode, limit, expected):
    for i in range(5):
        add(client, i)
    events = []

    def analyze(path, *args):
        events.append(path.stem)
        if path.stem == "0":
            add(client, 5)
        return processing.analyze.return_value

    processing.analyze.side_effect = analyze
    monkeypatch.setattr(sys, "argv", ["worker.py", *([mode] if mode else []), "--limit", str(limit)])
    monkeypatch.setattr(worker, "AUTO_GENRE_BACKFILL", False)
    monkeypatch.setattr(worker, "QdrantClient", lambda **kwargs: client)
    monkeypatch.setattr(worker, "init_models", lambda: (object(), None))
    monkeypatch.setattr(worker, "sync_sqlite_tracks_to_qdrant", processing.sync)
    monkeypatch.setattr(worker, "get_loudness_tracks", Mock(side_effect=[[read(client, 0)], [], []]))
    monkeypatch.setattr(worker, "process_loudness_for_track", lambda *args: events.append("loudness"))
    monkeypatch.setattr(worker, "time", Mock())
    worker.time.sleep.side_effect = StopIteration
    if mode:
        worker.main()
        worker.time.sleep.assert_not_called()
    else:
        with pytest.raises(StopIteration):
            worker.main()
        worker.time.sleep.assert_called_once_with(30)
    assert events == expected
    if mode == "--embedding-backfill":
        processing.sync.assert_called_once_with(client, limit=limit, source=processing.source, submitted=set())
    else:
        processing.sync.assert_not_called()


def test_invalid_embedding_stamp_is_skipped_before_download(client, processing, monkeypatch):
    add(client, 1, file_size=[12])
    add(client, 2)
    monkeypatch.setattr(sys, "argv", ["worker.py", "--once"])
    monkeypatch.setattr(worker, "QdrantClient", lambda **kwargs: client)
    monkeypatch.setattr(worker, "init_models", lambda: (object(), None))
    monkeypatch.setattr(worker, "AUTO_GENRE_BACKFILL", False)
    worker.main()
    processing.analyze.assert_called_once()
    assert read(client, 1).payload["needs_embedding"] is True
    assert read(client, 2).payload["needs_embedding"] is False


@pytest.mark.parametrize("stage", ["before", "download", "analysis", "write"])
@pytest.mark.parametrize("new_path", ["new.mp3", "old.mp3"])
def test_replace_while_queued_only_publishes_the_new_recording(client, processing, monkeypatch, stage, new_path):
    if stage == "write" and not worker._CONDITIONAL_UPSERT:
        pytest.skip("This client cannot condition a vector update on the recording")
    add(client, 7, value=0.0, file_path="old.mp3", file_size=10, file_mtime_ns=101)
    monkeypatch.setattr(sys, "argv", ["worker.py", "--once"])
    monkeypatch.setattr(worker, "QdrantClient", lambda **kwargs: client)
    monkeypatch.setattr(worker, "init_models", lambda: (object(), None))
    monkeypatch.setattr(worker, "AUTO_GENRE_BACKFILL", False)

    replaced = False

    def replace():
        nonlocal replaced
        replaced = True
        client.set_payload(worker.COLLECTION_NAME, {
            "file_path": new_path, "file_size": 10, "file_mtime_ns": 102, "needs_embedding": True,
        }, [7])

    def download(remote, local):
        assert Path(remote).name == (new_path if replaced else "old.mp3")
        if not replaced and stage == "download":
            replace()
            raise FileNotFoundError(remote)
        Path(local).write_bytes(b"new" if replaced else b"old")

    def analyze(path, *_):
        if path.read_bytes() == b"old":
            if stage == "analysis":
                replace()
            return [1.0] * worker.VECTOR_SIZE, [], "old", "then"
        return processing.analyze.return_value

    processing.source.get.side_effect = download
    processing.analyze.side_effect = analyze
    if stage == "before":
        replace()
    if stage == "write":
        processing.persist.side_effect = lambda *args, **kwargs: replace()
    worker.main()
    processing.persist.side_effect = None
    point = read(client, 7)
    assert point.payload["file_path"] == new_path and not point.payload.get("embedding_status")
    if stage != "before":
        assert point.vector == [0.0] * worker.VECTOR_SIZE
        assert [r.id for r in worker.get_unprocessed_tracks(client)] == [7]
    if stage in ("analysis", "download"):
        processing.persist.assert_not_called()
    worker.main()
    point = read(client, 7)
    assert point.payload["file_path"] == new_path and point.payload["file_mtime_ns"] == 102
    assert point.vector == [2.0] * worker.VECTOR_SIZE
    assert not point.payload["needs_embedding"] and not worker.get_unprocessed_tracks(client)


def test_genre_write_preserves_concurrent_vector_and_metadata(client, processing):
    add(client, 0, needs_embedding=False, lyrics="original")

    def analyze(*args):
        add(client, 0, value=3.0, needs_embedding=False, lyrics="updated", energy=1)
        return processing.analyze.return_value

    def persist(*args, **kwargs):
        # Другая запись уже после последнего retrieve.
        add(client, 0, value=4.0, needs_embedding=False, lyrics="latest", energy=1, loudness_status="analyzed")

    processing.analyze.side_effect = analyze
    processing.persist.side_effect = persist
    with patch.object(client, "retrieve", wraps=client.retrieve) as retrieve:
        worker.run_backfill(client, None, None)
    assert [c.kwargs["with_vectors"] for c in retrieve.call_args_list] == [False, True]
    assert all(c.kwargs["with_payload"] is True for c in retrieve.call_args_list)
    assert [c.args[1]["lyrics"] for c in processing.ensure.call_args_list] == ["original", "updated"]
    processing.persist.assert_called_once_with("0", [], "model", "now", sync_pending=True)
    processing.complete.assert_called_once_with("0")
    record = read(client, 0)
    assert record.vector == [4.0] * worker.VECTOR_SIZE
    assert record.payload == {
        "file_path": "0.mp3", "needs_embedding": False, "lyrics": "latest",
        "loudness_status": "analyzed", "auto_genres": [], "auto_genre_model": "model",
        "auto_genre_status": "classified", "auto_genre_updated_at": "now",
    }


def test_existing_genre_track_loads_lyrics_only_on_final_read(client, processing, monkeypatch):
    add(client, 1, needs_embedding=False, lyrics="full text", file_size=10, file_mtime_ns=50)
    add(client, 2, needs_embedding=False, lyrics="needed for local import")
    monkeypatch.setattr(worker, "get_existing_track_ids", lambda ids: set(ids) & {"1"})
    with patch.object(client, "retrieve", wraps=client.retrieve) as retrieve:
        worker.run_backfill(client, None, None)
    calls = [call.kwargs for call in retrieve.call_args_list]
    assert [c["with_vectors"] for c in calls] == [False, True, False, True]
    assert set(calls[0]["with_payload"]) == {
        "file_path", "file_size", "file_mtime_ns", "needs_embedding", "auto_genre_status", "auto_genres",
    }
    assert all(c["with_payload"] is True for c in calls[1:])
    assert [(c.args[0], c.args[1]["lyrics"]) for c in processing.ensure.call_args_list] == [
        ("1", "full text"), ("2", "needed for local import"), ("2", "needed for local import"),
    ]


def test_genre_skips_superseded_work_before_and_after_inference(client, processing):
    for i in range(9):
        add(client, i, needs_embedding=False)

    def analyze(path, *args):
        if path.stem == "0":
            client.delete(worker.COLLECTION_NAME, [0, 1])
            add(client, 2, needs_embedding=False, auto_genre_status="classified")
        elif path.stem == "3":
            add(client, 3, needs_embedding=False, file_mtime_ns=2)
        elif path.stem == "4":
            add(client, 4, needs_embedding=True)
        elif path.stem == "5":
            add(client, 5, value=5.0, needs_embedding=False, auto_genre_status="classified", auto_genres=[])
        elif path.stem == "6":
            add(client, 6, needs_embedding=False, file_path="new.mp3")
        elif path.stem == "7":
            add(client, 7, needs_embedding=False, auto_genre_status="failed")
        return processing.analyze.return_value

    processing.analyze.side_effect = analyze
    worker.run_backfill(client, None, None)
    assert [c.args[0].stem for c in processing.analyze.call_args_list] == ["0", "3", "4", "5", "6", "7", "8"]
    processing.complete.assert_called_once_with("8")
    processing.failed.assert_not_called()
    assert not client.retrieve(worker.COLLECTION_NAME, [0, 1])
    assert read(client, 4).payload["needs_embedding"] is True
    assert read(client, 5).vector == [5.0] * worker.VECTOR_SIZE
    assert "auto_genre_model" not in read(client, 5).payload
    assert read(client, 6).payload["file_path"] == "new.mp3"
    assert read(client, 7).payload["auto_genre_status"] == "failed"


def test_genre_read_errors_do_not_write_or_abort_the_batch(client, processing):
    for i in range(3):
        add(client, i, needs_embedding=False)
    retrieve = client.retrieve

    def interrupted(**kwargs):
        if (kwargs["ids"][0], kwargs["with_vectors"]) in {(0, False), (1, True)}:
            raise ConnectionError("disconnected")
        return retrieve(**kwargs)

    with patch.object(client, "retrieve", side_effect=interrupted):
        worker.run_backfill(client, None, None)
    assert [c.args[0].stem for c in processing.analyze.call_args_list] == ["1", "2"]
    processing.complete.assert_called_once_with("2")
    processing.failed.assert_not_called()


def test_genre_retry_clears_failed_result_and_preserves_pending_on_write_error(client, processing):
    add(client, 0, needs_embedding=False, auto_genre_status="failed", auto_genres=["old"],
        auto_genre_model="old", auto_genre_updated_at="yesterday", vocal=1)
    add(client, 1, needs_embedding=False)
    add(client, 2, needs_embedding=False)
    processing.analyze.side_effect = [
        ([2.0] * worker.VECTOR_SIZE, None, None, None),
        processing.analyze.return_value, processing.analyze.return_value,
    ]
    set_payload = client.set_payload

    def write(**kwargs):
        if kwargs["points"] == [1]:
            raise ConnectionError("disconnected")
        return set_payload(**kwargs)

    with patch.object(client, "set_payload", side_effect=write):
        worker.run_backfill(client, None, None, retry_failed=True)
    processing.failed.assert_called_once_with("0")
    assert read(client, 0).payload == {
        "file_path": "0.mp3", "needs_embedding": False, "auto_genre_status": "failed",
    }
    assert [c.args[0] for c in processing.persist.call_args_list if c.kwargs["sync_pending"]] == ["1", "2"]
    processing.complete.assert_called_once_with("2")
    assert "auto_genre_status" not in read(client, 1).payload


@pytest.mark.skipif(
    "update_filter" not in inspect.signature(QdrantClient.update_vectors).parameters,
    reason="Старый клиент Qdrant не поддерживает условное обновление вектора",
)
def test_missing_vector_fallback_does_not_replace_concurrent_embedding(client, processing):
    add(client, 0, needs_embedding=False)
    add(client, 1, needs_embedding=False)
    client.delete_vectors(worker.COLLECTION_NAME, vectors=[""], points=[0, 1])
    retrieve = client.retrieve

    def vectorless(**kwargs):
        records = retrieve(**kwargs)
        if kwargs["with_vectors"]:
            # Qdrant local возвращает пустой словарь, а fallback срабатывает при None.
            records[0].vector = None
        return records

    def persist(track_id, *args, **kwargs):
        if track_id == "1":
            add(client, 1, value=3.0, needs_embedding=False)

    processing.persist.side_effect = persist
    with patch.object(client, "retrieve", side_effect=vectorless):
        worker.run_backfill(client, None, None)
    assert read(client, 0).vector == [2.0] * worker.VECTOR_SIZE
    assert read(client, 1).vector == [3.0] * worker.VECTOR_SIZE


def test_legacy_client_does_not_send_unconditional_vector_update(monkeypatch, caplog):
    class LegacyClient:
        def update_vectors(self, collection_name, points):
            pytest.fail("unconditional update")

    monkeypatch.setattr(worker, "QdrantClient", LegacyClient)
    worker._fill_missing_genre_vector(LegacyClient(), 0, [2.0] * worker.VECTOR_SIZE)
    assert "не поддерживает условную запись" in caplog.text


def test_pending_genres_only_update_genre_fields(client, monkeypatch):
    add(client, 0, needs_embedding=False, loudness_status="processing", title="initial")

    def concurrent_update(*args, **kwargs):
        add(client, 0, value=5.0, needs_embedding=True, loudness_status="analyzed", title="latest")
        return True

    pending = [{"id": "0", "auto_genres": "[]", "auto_genre_model": "model", "auto_genre_updated_at": "now"}]
    complete = Mock()
    monkeypatch.setattr(worker.db, "get_pending_auto_genre_syncs", lambda: pending)
    monkeypatch.setattr(worker.db, "mark_auto_genre_sync_complete", complete)
    monkeypatch.setattr(worker, "ensure_track_in_sqlite", concurrent_update)
    assert worker.resync_auto_genres_to_qdrant(client) == 1
    complete.assert_called_once_with("0")
    point = read(client, 0)
    assert point.vector == [5.0] * worker.VECTOR_SIZE
    assert point.payload == {
        "file_path": "0.mp3", "title": "latest", "needs_embedding": True, "loudness_status": "analyzed",
        "auto_genres": [], "auto_genre_model": "model", "auto_genre_status": "classified",
        "auto_genre_updated_at": "now",
    }


def test_pending_delivery_does_not_acknowledge_missing_points_vectors_or_failed_writes(monkeypatch):
    pending = [
        {"id": str(i), "auto_genres": "[]", "auto_genre_model": "model", "auto_genre_updated_at": "now"}
        for i in range(4)
    ]
    complete = Mock()
    monkeypatch.setattr(worker.db, "get_pending_auto_genre_syncs", lambda: pending)
    monkeypatch.setattr(worker.db, "mark_auto_genre_sync_complete", complete)
    monkeypatch.setattr(worker, "ensure_track_in_sqlite", lambda *args, **kwargs: True)
    client = Mock()
    client.retrieve.side_effect = [
        [], [models.Record(id=1, vector=None)],
        [models.Record(id=2, vector=[1.0] * worker.VECTOR_SIZE)], [models.Record(id=3, vector={})],
    ]
    client.set_payload.side_effect = [ConnectionError("disconnected"), None]
    assert worker.resync_auto_genres_to_qdrant(client) == 1
    assert [call.kwargs["points"] for call in client.set_payload.call_args_list] == [[2], [3]]
    complete.assert_called_once_with("3")
    client.upsert.assert_not_called()
