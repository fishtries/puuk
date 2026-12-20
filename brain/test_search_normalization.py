import test_db_path  # noqa: F401 -- isolate SQLite before loading db/config

from collections import Counter
from contextlib import closing

import pytest

import db
from repositories import tracks
from repositories.artist_credits import CreditSource


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "search.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    db.init_db()


def add(key, title, album=None, *guests):
    db.add_or_update_track(
        key, f"{key}.mp3", title, album, "Band",
        artist_source=CreditSource("tags", ["Band", *guests]),
    )


def ids(rows):
    return [row["id"] for row in rows]


def test_search_ranks_normalized_titles_before_album_and_guest_matches(catalog):
    exact = db.resolve_album("Straße Mix", "Band")
    prefix = db.resolve_album("STRASSE MIX!", "Band")
    contains = db.resolve_album("Das Straße Mix", "Band")
    via_artist = db.resolve_album("Elsewhere", "Straße Mix")
    add("b", "Straße Mix")
    add("a", "ＳＴＲＡＳＳＥ\t  Mix")
    add("c", "Straße Mix %_")
    add("d", "? Straße Mix")
    add("g", "A", exact, "Straße Mix")
    add("e", "A", exact)
    add("f", "B", None, "Straße Mix!", "Straße Mix")
    add("h", "C", via_artist)

    term = "strasse\u00a0 mix"
    result = tracks.search_all(term)
    expected = ["a", "b", "c", "d", "e", "g", "f"]
    assert ids(result["tracks"]) == expected
    assert ids(result["albums"]) == [exact, prefix, contains, via_artist]
    assert [row["name"] for row in result["artists"]] == ["Straße Mix", "Straße Mix!"]
    assert [row["name"] for row in result["tracks"][-1]["artists"]] == ["Band", "Straße Mix!", "Straße Mix"]
    pages = [tracks.search_tracks(term, limit=2, offset=i) for i in range(0, 10, 2)]
    assert [row for page in pages for row in page] == result["tracks"]
    assert ids(tracks.search_tracks("%")) == ["c"]
    assert ids(tracks.search_tracks("_")) == ["c"]


def test_collections_only_casefold_and_do_not_match_album_titles(catalog):
    saved = db.resolve_album("Hidden title", "Band")
    add("ascii", "Straße Mix", saved)
    add("wide", "ＳＴＲＡＳＳＥ Mix", saved)
    add("spaces", "Straße   Mix", saved)
    user = db.get_user_by_username("admin")["id"]
    with closing(db.get_connection()) as conn, conn:
        conn.execute("INSERT INTO user_saved_albums(user_id, album_id) VALUES (?, ?)", (user, saved))

    assert ids(tracks.search_tracks("strasse mix")) == ["ascii", "spaces", "wide"]
    assert ids(tracks.search_collection_tracks(user, "strasse mix", 20, 0)) == ["ascii"]
    assert ids(tracks.search_collection_tracks(user, "straße   mix", 20, 0)) == ["spaces"]
    assert tracks.search_collection_tracks(user, "hidden", 20, 0) == []


def test_renames_are_visible_without_a_catalog_version_change(catalog):
    album = db.resolve_album("Old album", "Band")
    add("track", "Old title", album, "Old guest")
    assert ids(tracks.search_tracks("old")) == ["track"]
    with closing(db.get_connection()) as conn, conn:
        conn.execute("UPDATE tracks SET title='New title' WHERE id='track'")
        conn.execute("UPDATE albums SET title='New album' WHERE id=?", (album,))
        conn.execute("UPDATE artists SET name='New guest', normalized_name='Alias' WHERE name='Old guest'")

    assert tracks.search_all("old") == {"tracks": [], "albums": [], "artists": []}
    for term in ("new title", "new album", "new guest"):
        assert ids(tracks.search_tracks(term)) == ["track"]
    assert ids(tracks.search_all("new album")["albums"]) == [album]
    assert [row["name"] for row in tracks.search_all("alias")["artists"]] == ["New guest"]
    assert tracks.search_all("new guest")["artists"] == []


def test_track_page_folds_each_title_and_shared_credit_once(catalog, monkeypatch):
    album = db.resolve_album("Release", "Band")
    titles = [f"Song {i}" for i in range(12)]
    for i, title in enumerate(titles):
        add(str(i), title, album, "Guest")

    counts = Counter()
    original = tracks.fold_search_text

    def counted(value):
        counts[value] += 1
        return original(value)

    monkeypatch.setattr(tracks, "fold_search_text", counted)
    assert len(tracks.search_tracks("song", limit=2, offset=9)) == 2
    assert all(counts[title] == 1 for title in titles)
    counts.clear()
    assert tracks.search_tracks("missing") == []
    assert counts == Counter([*titles, "Band", "Guest", "Release", "missing"])
