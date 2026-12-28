import test_db_path  # noqa: F401
from contextlib import closing
import json

import numpy as np
import pytest

from repositories import interactions, wave_openings
from repositories.artist_credits import CreditSource, artist_id_for_name
from repositories.base import get_connection
from repositories.schema import init_db
from repositories.tracks import add_or_update_track
from repositories.users import create_user
from services import vibe_flow, wave_starts


@pytest.fixture
def listener(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "listener.db"))
    init_db()
    return create_user("listener")


def install(monkeypatch, tracks):
    """Each item is (track id, direction, title, ordered credits)."""
    vectors = np.zeros((len(tracks), 400), dtype=np.float32)
    with closing(get_connection()) as conn, conn:
        conn.execute("BEGIN")
        for i, (tid, direction, title, artists) in enumerate(tracks):
            add_or_update_track(tid, tid + ".mp3", title, None, artists[0], conn=conn,
                                artist_source=CreditSource("tags", artists))
            if isinstance(direction, int):
                vectors[i, direction] = 1
            else:
                vectors[i, :len(direction)] = direction
    index = wave_starts.WaveCatalog([row[0] for row in tracks], vectors)
    monkeypatch.setattr(wave_starts, "catalog", index)
    return index


def scene(name, direction, size=40):
    return [(f"{name}-{i}", direction, f"Song {i}", [f"{name} band {i}"]) for i in range(size)]


def page(user, state, vibe, **kwargs):
    request = dict(vibe=vibe, session_id="session", **kwargs)
    tracks = vibe_flow.choose_page(user, request, state)
    assert json.loads(json.dumps(state, allow_nan=False)) == state
    for track in tracks:
        assert track["wave_trace"]["source"] == vibe
        assert track["wave_trace"]["anchor_id"]
    return [row["id"] for row in tracks]


def plays(user, *rows):
    with closing(get_connection()) as conn, conn:
        conn.executemany("""INSERT INTO user_history(user_id, track_id, played_at, context)
            VALUES (?, ?, datetime('now', ?), ?)""", [(user, *row) for row in rows])


def test_unavailable_and_missing_source_are_different(listener, monkeypatch):
    monkeypatch.setattr(wave_starts, "catalog", None)
    with pytest.raises(vibe_flow.VibeUnavailable):
        page(listener, {}, "wave")
    install(monkeypatch, scene("a", 0))
    for vibe in ("favorites", "recent", "vault", "artist"):
        assert not page(listener, {}, vibe, current_id="a-0", artist_id=artist_id_for_name("a band 0"))
    assert len(page(listener, {}, "wave", current_id="a-0")) == 8


@pytest.mark.parametrize("vibe, expected", [
    ("favorites", "like"), ("recent", "new"), ("vault", "old"), ("artist", "old"), ("other", "like")
])
def test_source_survives_four_pages_and_a_change_of_current(listener, monkeypatch, vibe, expected):
    install(monkeypatch, scene("like", 0) + scene("old", 1) + scene("new", 2))
    interactions.add_favorite(listener, "like-0")
    plays(listener, ("old-0", "-40 days", "manual"), ("new-0", "-1 hour", "manual"),
          ("like-1", "-1 second", "wave"))
    state, result = {}, []
    for i in range(4):
        result += page(listener, state, vibe, current_id="new-1" if i == 0 else "like-2",
                       artist_id=artist_id_for_name("old band 0") if vibe == "artist" else None)
    assert len(set(result)) == len(result) == 32
    assert all(tid.startswith(expected + "-") for tid in result)
    assert "new-1" not in result


def test_discoveries_rechecks_full_history_library_and_versions(listener, monkeypatch):
    install(monkeypatch, scene("d", 0) + [
        ("take", 0, "Day Tripper (Takes 2 And 3 - Instrumental Backing Track)", ["The Beatles"]),
        ("mix", 0, "Day Tripper (2023 Mix)", ["The Beatles"]),
        ("different", 0, "Day Tripper", ["Another Band"]),
    ])
    interactions.add_favorite(listener, "d-0")
    with closing(get_connection()) as conn, conn:
        conn.execute("INSERT INTO user_history(user_id, track_id) VALUES (?, 'take')", (listener,))
        conn.executemany("INSERT INTO user_history(user_id, track_id) VALUES (?, 'd-1')", [(listener,)] * 2002)
        playlist = conn.execute("INSERT INTO playlists(user_id, name) VALUES (?, 'mine')", (listener,)).lastrowid
        conn.execute("INSERT INTO playlist_tracks(playlist_id, track_id) VALUES (?, 'd-2')", (playlist,))
    state = {}
    result = page(listener, state, "discoveries", current_id="d-3", queued_ids=["d-4"], exclude_ids=["d-5"])
    assert not set(result) & {"d-3", "d-4", "d-5"}
    fresh = next(f"d-{i}" for i in range(6, 40) if f"d-{i}" not in result)
    interactions.add_history(listener, fresh)
    for _ in range(6):
        result += page(listener, state, "discoveries")
    assert len(result) == len(set(result))
    assert not set(result) & {"d-0", "d-1", "d-2", "d-3", "take", "mix", fresh}
    assert "different" in result


def test_other_does_not_turn_back_when_neighbourhoods_overlap(listener, monkeypatch):
    install(monkeypatch, scene("start", 0, 1) + scene("overlap", (.96, .28), 50)
            + scene("contrast", (.6, .8), 36))
    interactions.add_favorite(listener, "contrast-0")
    state = {}
    current = "start-0"
    result = []
    for _ in range(6):
        picks = page(listener, state, "other", current_id=current)
        result.extend(picks)
        if picks:
            current = picks[-1]
    assert len(result) == 36
    assert all(tid.startswith("contrast") for tid in result)


def test_like_survives_a_finish_and_one_skip_weakly_steers(listener, monkeypatch):
    install(monkeypatch, scene("centre", 0, 1) + scene("left", (.8, .6), 20)
            + scene("right", (.8, -.6), 20))
    interactions.add_favorite(listener, "centre-0")
    state = {}
    page(listener, state, "favorites", limit=1, current_id="centre-0",
         exclude_ids=[f"right-{i}" for i in range(20)])
    page(listener, state, "favorites", limit=1, exclude_ids=[f"left-{i}" for i in range(20)])
    left, right = state["issued"]

    def next_pick(*events):
        return page(listener, json.loads(json.dumps(state)), "favorites", limit=1,
                    events=[dict(track_id=tid, kind=kind) for tid, kind in events])[0]

    assert next_pick((left, "like"), (right, "finish")).startswith("left")
    assert next_pick((left, "skip")).startswith("right")
    assert next_pick((right, "skip")).startswith("left")
    assert next_pick(("right-unknown", "like")) == next_pick()


def test_rotation_is_speculative_and_artist_accounts_for_duets(listener, monkeypatch):
    install(monkeypatch, scene("similar", 0) + [
        ("duet", 0, "Duet", ["Other", "Chosen"]), ("solo", 0, "Solo", ["Chosen"])])
    artist = artist_id_for_name("Chosen")
    interactions.add_favorite(listener, "duet")
    assert not page(listener, {}, "artist", artist_id=artist_id_for_name("similar band 0"))
    picks = page(listener, {}, "artist", artist_id=artist, current_id="duet")
    assert picks[0] == "solo"
    assert not wave_openings.recent_openings(listener)
    wave_openings.reserve_opening(listener, ["solo"], set(), set())
    assert page(listener, {}, "artist", artist_id=artist, current_id="duet")[0] != "solo"
    assert wave_openings.recent_openings(listener) == ["solo"]


@pytest.mark.parametrize("vibe", ["favorites", "recent"])
def test_dense_personal_source_mixes_in_neighbours_from_the_first_page(listener, monkeypatch, vibe):
    install(monkeypatch, scene("known", 0, 52) + scene("neighbour", 0, 52) + scene("distant", 1))
    known = {f"known-{i}" for i in range(52)}
    if vibe == "favorites":
        with closing(get_connection()) as conn, conn:
            conn.executemany("INSERT INTO user_favorites(user_id, track_id) VALUES (?, ?)",
                             [(listener, tid) for tid in known])
    else:
        plays(listener, *((tid, "-1 day", "manual") for tid in known))
    state = {}
    first = page(listener, state, vibe)
    assert first[0] in known
    assert set(first) - known
    result = first + [tid for _ in range(3) for tid in page(listener, state, vibe)]
    assert len(set(result)) == 32
    assert known.intersection(result[20:30]) and set(result[20:30]) - known
    assert not any(tid.startswith("distant") for tid in result)


def test_discoveries_direct_imports_belong_to_the_listener_not_the_catalog_admin(listener, monkeypatch):
    install(monkeypatch, scene("songs", 0, 4))
    with closing(get_connection()) as conn, conn:
        conn.execute("UPDATE tracks SET added_by_user_id=? WHERE id='songs-1'", (listener,))
        admin = conn.execute("SELECT id FROM users WHERE role='admin' LIMIT 1").fetchone()[0]
    for uid in (admin, listener):
        interactions.add_favorite(uid, "songs-0")
    assert set(page(listener, {}, "discoveries")) == {"songs-2", "songs-3"}
    assert set(page(admin, {}, "discoveries")) == {"songs-1", "songs-2", "songs-3"}


def test_discoveries_can_start_from_a_rare_taste_without_known_replays(listener, monkeypatch):
    install(monkeypatch, scene("many", 0, 150) + scene("rare", 1) + scene("unrelated", 2))
    with closing(get_connection()) as conn, conn:
        conn.executemany("INSERT INTO user_favorites(user_id, track_id) VALUES (?, ?)",
                         [(listener, f"many-{i}") for i in range(130)] + [(listener, "rare-0")])
    starts = set()
    for sample in range(8):
        request = dict(session_id=f"start-{sample}", vibe="discoveries", limit=1)
        track = vibe_flow.choose_page(listener, request, {})[0]
        scene_name, n = track["id"].split("-")
        starts.add(scene_name)
        assert int(n) >= (130 if scene_name == "many" else 1)
    assert starts == {"many", "rare"}


def test_live_dislike_replaces_the_anchor_with_another_personal_example(listener, monkeypatch):
    install(monkeypatch, scene("matched", 0) + scene("distant", 1))
    for tid in ["matched-0", "matched-1"]:
        interactions.add_favorite(listener, tid)
    state = {}
    page(listener, state, "favorites")
    interactions.add_dislike(listener, state["anchors"][0])
    picks = page(listener, state, "favorites")
    assert len(picks) == 8
    assert all(tid.startswith("matched") for tid in picks)


def test_coartist_penalty_crosses_the_page_boundary_and_relaxes_in_tiny_pool(listener, monkeypatch):
    install(monkeypatch, [("a", 0, "First", ["One", "Guest"]), ("b", 0, "Second", ["Guest"]),
                          ("c", 0, "Third", ["Third artist"])])
    interactions.add_favorite(listener, "a")
    state = {}
    assert page(listener, state, "favorites", limit=1) == ["a"]
    assert page(listener, state, "favorites") == ["c", "b"]
    assert not page(listener, state, "favorites")


def test_one_artist_neighbourhood_reads_credits_in_batches(listener, monkeypatch):
    install(monkeypatch, [(f"song-{i}", 0, f"Song {i}", ["Solo"]) for i in range(500)])
    interactions.add_favorite(listener, "song-0")
    original = vibe_flow._metadata
    lookups = []

    def counted(conn, ids):
        lookups.append(len(ids))
        return original(conn, ids)

    monkeypatch.setattr(vibe_flow, "_metadata", counted)
    assert len(page(listener, {}, "favorites")) == 8
    assert sum(lookups) < 150
