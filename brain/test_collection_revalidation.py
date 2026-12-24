import test_db_path  # noqa: F401 — isolate SQLite before importing the app

from contextlib import closing
import re
from unittest.mock import patch

from fastapi.testclient import TestClient
import pytest

import db
from auth import create_access_token
from routers.playlists import get_playlist_details
from routers.user_content import get_favorites

with patch("qdrant_client.QdrantClient"):
    from api import app


OPT_IN = {"X-Puuk-Revalidate": "1"}
FAVORITES = "/api/favorites"


def _conditional(response):
    return {**OPT_IN, "If-None-Match": response.headers["etag"]}


def _auth(user_id):
    return {"Authorization": f"Bearer {create_access_token(db.get_user_by_id(user_id))}"}


@pytest.fixture
def collections(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "collections.db"))
    monkeypatch.setenv("BASE_URL", "https://music.example")
    db.init_db()
    user = db.create_user("listener")
    owner = db.create_user("importer")
    playlist = db.create_playlist("Повторы", owner, is_public=True)
    db.add_or_update_track("a", "a.mp3", "Песня", None, "Artist", lyrics="line")
    db.add_favorite(user, "a")
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO telegram_playlist_imports VALUES (?,?,?)", (owner, "source", playlist))
        conn.executemany("INSERT INTO playlist_tracks(id, playlist_id, track_id, position) VALUES (?,?,?,?)",
                         [(11, playlist, "a", 0), (12, playlist, "a", 1)])
    # Do not start the app lifespan (library scan and background workers).
    with closing(TestClient(app, headers=_auth(user))) as client:
        yield client, user, playlist


def test_plain_requests_and_direct_calls_keep_existing_contract(collections):
    client, user, playlist = collections
    paths = {
        FAVORITES: get_favorites(None, {"id": user}),
        f"/api/playlists/{playlist}": get_playlist_details(playlist, None, {"id": user}),
    }
    for path, payload in paths.items():
        plain = client.get(path)
        assert plain.status_code == 200 and plain.json() == payload
        assert "etag" not in plain.headers and "cache-control" not in plain.headers
        for headers in ({"If-None-Match": "*"}, {"X-Puuk-Revalidate": "0"}):
            response = client.get(path, headers=headers)
            assert (response.status_code, response.headers, response.content) == (200, plain.headers, plain.content)
    for path in ("/api/playlists", "/api/history"):
        assert "etag" not in client.get(path, headers=OPT_IN).headers


def test_only_single_exact_opt_in_and_validator_reuse_the_body(collections):
    client, _, playlist = collections
    for path in (FAVORITES, f"/api/playlists/{playlist}"):
        plain = client.get(path, headers={"Accept-Encoding": "gzip"})
        first = client.get(path, headers={**OPT_IN, "Accept-Encoding": "gzip"})
        assert first.status_code == 200 and first.content == plain.content
        assert first.headers["content-encoding"] == "gzip"
        assert first.headers["cache-control"] == "private, no-store"
        tag = first.headers["etag"]
        assert re.fullmatch(r'W/"[0-9a-f]{64}"', tag)
        for encoding in ("identity", "gzip"):
            unchanged = client.get(path, headers={**_conditional(first), "Accept-Encoding": encoding})
            assert unchanged.status_code == 304 and unchanged.content == b""
            assert unchanged.headers["etag"] == tag
            assert unchanged.headers["cache-control"] == "private, no-store"
            assert "accept-encoding" in unchanged.headers["vary"].lower()
            assert "content-encoding" not in unchanged.headers and "content-length" not in unchanged.headers

        condition = ("If-None-Match", tag)
        for headers in ([condition], [*OPT_IN.items(), *OPT_IN.items(), condition]):
            ordinary = client.get(path, headers=headers)
            assert (ordinary.status_code, ordinary.headers, ordinary.content) == (200, plain.headers, plain.content)
        for values in (["*"], [tag[2:]], [f'{tag}, "other"'], [tag, tag]):
            conditions = [("If-None-Match", value) for value in values]
            miss = client.get(path, headers=[*OPT_IN.items(), *conditions])
            assert miss.status_code == 200 and miss.content == plain.content
            assert miss.headers["etag"] == tag


def test_identical_json_is_scoped_to_user_address_and_path(collections, monkeypatch):
    client, user, playlist = collections
    db.remove_favorite(user, "a")
    other = _auth(db.create_user("other"))
    for path, alias in ((FAVORITES, FAVORITES + "?scope=other"),
                        (f"/api/playlists/{playlist}", f"/api/playlists/0{playlist}")):
        first = client.get(path, headers=OPT_IN)
        headers = _conditional(first)
        for changed in (client.get(path, headers={**headers, **other}),
                        client.get(f"https://elsewhere.example{path}", headers=headers),
                        client.get(alias, headers=headers)):
            assert changed.status_code == 200 and changed.content == first.content
            assert changed.headers["etag"] != first.headers["etag"]
    empty = client.get(FAVORITES, headers=OPT_IN)
    assert client.get(FAVORITES, headers=_conditional(empty)).status_code == 304
    monkeypatch.setenv("BASE_URL", "https://changed.example")
    assert client.get(FAVORITES, headers=_conditional(empty)).status_code == 200


def test_revalidation_cannot_bypass_authorization_or_hide_errors(collections):
    client, _, playlist = collections
    path = f"/api/playlists/{playlist}"
    headers = _conditional(client.get(path, headers=OPT_IN))
    db.update_playlist(playlist, "Private", is_public=False)
    denied = client.get(path, headers=headers)
    assert denied.status_code == 403 and "etag" not in denied.headers
    db.delete_playlist(playlist)
    missing = client.get(path, headers=headers)
    assert missing.status_code == 404 and "etag" not in missing.headers
    headers = _conditional(client.get(FAVORITES, headers=OPT_IN))
    with patch("db.get_user_favorites", side_effect=RuntimeError("storage unavailable")):
        with pytest.raises(RuntimeError, match="storage unavailable"):
            client.get(FAVORITES, headers=headers)
    assert client.post("/api/auth/logout").status_code == 204
    revoked = client.get(FAVORITES, headers=headers)
    assert revoked.status_code == 401 and "etag" not in revoked.headers


def test_revalidation_observes_enrichment_without_catalog_version_changes(collections):
    client, user, playlist = collections
    paths = (FAVORITES, f"/api/playlists/{playlist}")
    previous = {path: client.get(path, headers=OPT_IN) for path in paths}
    version = db.get_catalog_version()
    for statement, params in [
        ("UPDATE delivery_versions SET state='ready', content_version=?", ("a" * 64,)),
        ("UPDATE artists SET name='Новое имя'", ()),
        ("UPDATE tracks SET lyrics=''", ()),
        ("UPDATE tracks SET audio_review_blocked=1", ()),
        ("UPDATE tracks SET file_size=700, file_mtime_ns=101", ()),
        ("UPDATE tracks SET normalization_gain_db=-1.5", ()),
        ("DELETE FROM user_favorites WHERE user_id=?", (user,)),
    ]:
        with closing(db.get_connection()) as conn, conn:
            conn.execute(statement, params)
        for path in paths:
            changed = client.get(path, headers=_conditional(previous[path]))
            assert changed.status_code == 200 and changed.content != previous[path].content, statement
            assert changed.headers["etag"] != previous[path].headers["etag"]
            assert changed.content == client.get(path).content
            previous[path] = changed
    assert db.get_catalog_version() == version
    assert previous[FAVORITES].json() == []
    assert all(not row["is_liked"] for row in previous[paths[1]].json()["tracks"])


def test_saved_state_and_order_of_repeated_entries_invalidate_playlist(collections):
    client, _, playlist = collections
    path = f"/api/playlists/{playlist}"
    first = client.get(path, headers=OPT_IN)
    assert client.put(f"{path}/library").status_code == 200
    saved = client.get(path, headers=_conditional(first))
    assert saved.status_code == 200 and saved.json()["playlist"]["is_saved"]
    assert db.reorder_playlist_tracks(playlist, [12, 11], by_entry=True)
    reordered = client.get(path, headers=_conditional(saved))
    assert reordered.status_code == 200
    assert [row["playlist_entry_id"] for row in reordered.json()["tracks"]] == [12, 11]
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE playlist_tracks SET id=13 WHERE id=11")
    replaced = client.get(path, headers=_conditional(reordered))
    assert replaced.status_code == 200
    assert [row["playlist_entry_id"] for row in replaced.json()["tracks"]] == [12, 13]
