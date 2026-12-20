import test_db_path  # noqa: F401

import asyncio
import logging
import runpy
import sqlite3
from contextlib import nullcontext
from unittest.mock import patch

import pytest
from fastapi import FastAPI

import db
from repositories import tracks

with patch("qdrant_client.QdrantClient"):
    import api


PROBE = "SELECT 1 FROM tracks LIMIT 1"


@pytest.fixture
def events(tmp_path, monkeypatch, catalog):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "library.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()
    if catalog == "populated":
        db.add_or_update_track("a", "a.mp3", "Song", None, "Artist", lyrics="[00:01] Line")

    events = []

    def traced_connection():
        if catalog == "unavailable":
            raise sqlite3.OperationalError("catalog unavailable")
        conn = db.get_connection()
        conn.set_trace_callback(events.append)
        return conn

    monkeypatch.setattr(tracks, "get_connection", traced_connection)
    return events


@pytest.mark.parametrize("catalog, expected", [
    ("empty", [PROBE, "scan", "ready"]),
    ("populated", [PROBE, "ready", "sync"]),
    ("unavailable", ["ready"]),
])
def test_lifespan_checks_after_recovery(events, catalog, expected, capsys):
    async def run():
        async with api.lifespan(FastAPI()):
            events.append("ready")
            await asyncio.sleep(0)  # Let the background sync submit its work before shutdown.

    with (
        patch.object(logging.getLogger("uvicorn.access"), "disabled", True),
        patch.multiple(api, EMBEDDING_RECONCILE_ENABLED=False, LOUDNESS_SYNC_ENABLED=False, GENRE_SYNC_ENABLED=False),
        patch.object(api.config, "WAVE_GROUP_STARTS_ENABLED", False),
        patch("services.delivery_service.startup"),
        patch("services.delivery_service.shutdown"),
        patch("services.content_version_service.HashSupervisor"),
        patch("services.cdn_purge_service.PurgeSupervisor"),
        patch("services.track_deletion_service.reconcile_deletions", lambda: events.append("deletions")),
        patch("services.track_replacement_service.reconcile_replacements", lambda: events.append("replacements")),
        patch("services.track_metadata_service.reconcile_uncommitted_mutations", lambda: events.append("mutations")),
        patch.object(api, "scan_library", lambda: events.append("scan")),
        patch("services.library_service.sync_missing_tracks_to_db", lambda: events.append("sync")),
    ):
        asyncio.run(run())

    assert events == ["deletions", "replacements", "mutations", *expected]
    if catalog == "unavailable":
        assert "catalog unavailable" in capsys.readouterr().out


@pytest.mark.parametrize("catalog, expected", [
    ("empty", [PROBE, "scan", "serve"]),
    ("populated", [PROBE, "serve"]),
    ("unavailable", []),
])
def test_direct_launch_scans_only_empty_catalogs_before_serving(events, catalog, expected):
    result = (
        pytest.raises(sqlite3.OperationalError, match="catalog unavailable")
        if catalog == "unavailable" else nullcontext()
    )
    with (
        patch("services.library_service.scan_library", lambda: events.append("scan")),
        patch("uvicorn.run", side_effect=lambda *args, **kwargs: events.append("serve")),
        result,
    ):
        runpy.run_path(api.__file__, run_name="__main__")

    assert events == expected
