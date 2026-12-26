import test_db_path  # noqa: F401
from datetime import datetime, timedelta, timezone
import random
from types import SimpleNamespace
from unittest.mock import patch
import uuid

from fastapi import FastAPI
from fastapi.testclient import TestClient
import numpy as np
import pytest
from qdrant_client import QdrantClient, models

import db
from repositories import interactions
from repositories.wave import recent_wave_exposure, record_listening_event, taste_snapshot
from repositories.wave_openings import recent_openings
from routers import wave_recommendations as route
from routers import wave
from services import offline_wave, recommendation_service
from services import wave_starts as starts
from services.taste_profile import track_weights


def catalog(*sizes):
    ids = [f'{g}-{i}' for g, n in enumerate(sizes) for i in range(n)]
    return starts.WaveCatalog(ids, np.repeat(np.eye(len(sizes), dtype=np.float32), sizes, axis=0))


def event(track, minute=0, search='search', kind='finish', **extra):
    return dict(track_id=track, ts=datetime(2020, 1, 1, tzinfo=timezone.utc) + timedelta(minutes=minute),
                event_type=kind, wave_search_id=search, context='wave', **extra)


def snapshot(events=(), likes=()):
    return dict(events=list(events), likes=set(likes), dislikes=set())


def test_one_vote_per_search_even_with_a_long_album_and_out_of_order_uploads():
    index = catalog(80, 4, 3, 3)
    events = [event(f'0-{i}', i, 'background') for i in range(30)]
    for session in ('mon', 'wed', 'fri'):
        events.extend(event(f'1-{i}', i, session) for i in range(4))
    snap = snapshot(reversed(events))
    assert starts.evidence(snap)[1] == {'0-0': 1, '1-0': 3}
    assert index.weights(snap) == [1.25, 3.25, .025, .025]
    snap['events'].extend([event('2-0', 44, kind='skip'), event('2-0', 45, kind='skip')])
    assert index.weights(snap) == [1.25, 3.25, .025, .025]
    snap['likes'].add('2-0')
    assert index.weights(snap) == pytest.approx([1 + .5/3, 3 + .5/3, .5/3, .05])


def test_legacy_boundaries_and_real_launch_breaks():
    events = [event('a', i, None) for i in (0, 3, 90, 93)]
    events += [dict(event('manual', 94, None), context='manual'), event('b', 95, None)]
    events += [event('c', i) for i in (100, 102)]
    events += [event('d', 103, wave_opening=True), event('e', 104), event('f', 105, provenance='qa')]
    assert not starts.evidence(snapshot(events))[1]
    events += [event('f', 107), event('tail', 108), event('x', 109, kind='skip')]
    assert starts.evidence(snapshot(events))[1] == {'d': 1}


def test_group_draw_ignores_group_size_and_has_no_64_track_cutoff():
    index = catalog(90, 3, 3, 2)
    assert [len(group) for group in index.groups] == [90, 3, 3]
    assert len(set(index.weights(snapshot()))) == 1
    snap = snapshot([event('1-0', 2)], [f'0-{i}' for i in range(90)])
    assert index.weights(snap) == [.25, .25, .05]
    rng = random.Random(5)
    results = [index.shortlist(snap, set(), set(), set(), set(), rng=rng)[0][0] for _ in range(200)]
    assert 60 < results.count('1') < 105
    assert '2' in results and '3' not in results


def test_all_heard_starts_demote_neighbours_but_do_not_ban_a_misclassified_track():
    index = catalog(3, 3, 3)
    rng = random.Random(9)
    snap = snapshot()
    probes = {'0-0', '1-1'}
    results = [index.shortlist(snap, set(), set(), set(), probes, rng=rng)[0] for _ in range(100)]
    assert sum(t.startswith('2-') for t in results) > 90
    assert not set(results) & probes
    snap['dislikes'].update(['0-2', '1-0'])
    assert index.shortlist(snap, {'2-1', '2-2', '2-0', '1-2'}, set(), set(), probes) == ['0-1']


def test_restart_leaves_a_past_winner_even_if_one_track_in_it_sounds_different():
    # Both edges are close to the group centre but far from one another.
    # One such outlier used to make the entire winning group look novel.
    ids = ['middle', 'heard', 'similar', 'edge', 'a', 'b', 'c']
    vectors = np.array([[.8, .6, 0], [1, 0, 0], [1, 0, 0], [.28, .96, 0],
                        [0, 0, 1], [0, 0, 1], [0, 0, 1]], dtype=np.float32)
    index = starts.WaveCatalog(ids, vectors)
    snap = snapshot([event(tid, i, search=str(n)) for n in range(10)
                     for i, tid in enumerate(ids[:3])], likes=['a'])
    assert [len(g) for g in index.groups] == [4, 3]
    rng = random.Random(5)
    def changes(probes):
        return sum(index.shortlist(snap, set(), set(), set(), probes, rng=rng)[0] in ids[4:]
                   for _ in range(200))
    assert changes(set()) < 15
    assert changes({'heard'}) > 165
    # Only the heard ID is forbidden, even if the whole collection is one style.
    assert set(index.shortlist(snap, set(ids[4:]), set(), set(), {'heard'})) == {'middle', 'similar', 'edge'}
    assert changes(set()) < 15


def test_restart_limits_total_history_when_one_style_spans_multiple_groups():
    ids = ['a', 'b', 'c', 'd', 'e', 'f', 'indie1', 'indie2', 'indie3']
    vectors = np.repeat(np.array([[1., 0, 0], [.6, .8, 0], [0, 0, 1]], dtype=np.float32), 3, axis=0)
    index = starts.WaveCatalog(ids, vectors)
    snap = snapshot([event(ids[3 * (n % 2) + i], i, search=str(n)) for n in range(60)
                     for i in range(3)], likes=['indie1'])
    first, retry = zip(*index.weight_pairs(snap))
    assert sum(first) == pytest.approx(60 + starts.KNOWN_PRIOR)
    assert sum(retry) == pytest.approx(2 * starts.KNOWN_PRIOR)
    rng = random.Random(37)
    def samples(probes):
        return sum(index.shortlist(snap, set(), set(), set(), probes, rng=rng)[0].startswith('indie')
                   for _ in range(200))
    assert samples(set()) < 5
    assert samples({'b'}) > 150


@pytest.fixture
def listener():
    db.init_db()
    user = db.create_user('wavegroup_' + uuid.uuid4().hex)
    ids = [str(uuid.uuid4()) for _ in range(6)]
    for tid in ids:
        db.add_or_update_track(tid, tid + '.mp3', 'track', None, 'artist')
    api = FastAPI()
    api.include_router(route.router)
    api.include_router(wave.router)
    api.dependency_overrides[route.get_current_user] = lambda: {'id': user}
    try:
        yield user, ids, TestClient(api)
    finally:
        db.delete_user(user)
        for tid in ids:
            db.delete_track(tid)


def test_restart_is_idempotent_but_not_a_taste_or_artist_penalty(listener, monkeypatch):
    user, ids, api = listener
    monkeypatch.setattr(wave, 'should_recompute_embedding', lambda *a, **kw: False)
    tid = ids[0]
    body = dict(track_id=tid, event_type='skip', event_id='open', playback_id='open',
                context='wave', client='ios', occurred_at=datetime.now(timezone.utc).isoformat(),
                wave_search_id='test', wave_opening=True, wave_restarted=True,
                listen_duration_ms=1000, track_duration_ms=300000)
    for _ in range(2):
        assert api.put('/api/wave/feedback', json=body).status_code == 200
    assert api.put('/api/wave/feedback', json=dict(body, wave_search_id='other')).status_code == 409
    assert api.put('/api/wave/feedback', json=dict(body, context='manual')).status_code == 422
    snap = taste_snapshot(user)
    assert len(snap['events']) == 1 and snap['events'][0]['wave_opening']
    assert not track_weights(snap)
    assert tid not in recent_wave_exposure(user)
    for i in range(1, 5):
        record_listening_event(user, ids[i], 'finish', context='wave', wave_search_id='test',
                               wave_opening=i == 1, client='ios', event_id=str(i))
    assert starts.evidence(taste_snapshot(user))[1] == {ids[1]: 1}


def test_prepared_start_does_not_change_rotation_or_history_and_seed_really_plays(listener, monkeypatch):
    user, ids, api = listener
    vectors = np.repeat(np.eye(2, dtype=np.float32), 3, axis=0)
    index = starts.WaveCatalog(ids, vectors)
    monkeypatch.setattr(starts, 'catalog', index)
    retrieved = []
    def retrieve(**kw):
        retrieved.append(kw['ids'])
        return [SimpleNamespace(id=key, vector=vectors[ids.index(key)], payload={}) for key in kw['ids']]
    monkeypatch.setattr(route.client, 'retrieve', retrieve)
    params = dict(limit=2, mode='start', explain=True, previous_track_id=ids[3],
                  probe_track_ids=ids[:2], queued_track_ids=[ids[2]])
    db.add_dislike(user, ids[4])
    monkeypatch.setattr(route, 'blocked_track_ids', lambda: {ids[2]})
    def checked_neighbours(tid, limit, seed, **kw):
        assert seed.id == tid == ids[5]
        assert set(ids[:5]).issubset(kw['dislike_ids'])
        return []
    monkeypatch.setattr(route, 'get_smart_recommendations', checked_neighbours)
    for preview in (True, False):
        result = api.get('/api/wave/queue', params=dict(params, preview=preview))
        assert result.status_code == 200, result.text
        first = result.json()[0]
        assert first['id'] == first['wave_trace']['anchor_id'] == ids[5]
        assert first['wave_trace']['source'] == 'group'
        assert recent_openings(user) == ([] if preview else [ids[5]])
    assert retrieved == [[ids[5]], [ids[5]]]
    assert not taste_snapshot(user)['events']


def test_refresh_keeps_the_new_direction_ahead_of_dismissed_music_only_during_search(listener, monkeypatch):
    user, ids, api = listener
    heard, related, other, current, neighbour, followup = ids
    # Catalog-wide review blocks outlive a search and are independent of this listener.
    blocked = str(uuid.uuid4())
    monkeypatch.setattr(route, 'blocked_track_ids', lambda: {blocked})
    vectors = np.repeat(np.eye(2, dtype=np.float32), 3, axis=0)
    monkeypatch.setattr(starts, 'catalog', starts.WaveCatalog(ids, vectors))
    monkeypatch.setattr(route, 'retrieve_track_point', lambda tid: [SimpleNamespace(id=tid)])
    def mix(uid, seed, restart, limit, hard, recent, queued, *, trace):
        assert seed.id == current and not restart
        assert hard == {blocked}
        order = [key for key in [heard, related, neighbour, other, followup] if key not in hard][:limit]
        for i, key in enumerate(order, 1):
            trace[key] = dict(anchor_id=current, source='current', mix_position=i)
        return [SimpleNamespace(id=tid, payload={}, score=.9) for tid in order]
    monkeypatch.setattr(route.wave_mix, 'mixed_queue', mix)
    def nearby(**kwargs):
        assert kwargs['current_track_id'] == current and kwargs['personal_mix']
        assert kwargs['dislike_ids'] == {blocked, heard}
        return [SimpleNamespace(id=tid, payload={}, score=.9) for tid in (related, neighbour, other, followup)]
    monkeypatch.setattr(route, 'get_smart_recommendations', nearby)
    params = dict(mode='mix', current_track_id=current, explain=True)
    result = api.get('/api/wave/queue', params=dict(params, probe_track_ids=[heard])).json()
    assert [row['id'] for row in result] == [neighbour, followup, related, other]
    assert result[0]['wave_trace']['mix_position'] == 2
    assert result[0]['wave_trace']['server_position'] == 1
    assert api.get('/api/wave/queue', params=params).json()[0]['id'] == heard
    assert not db.get_user_dislike_ids(user)


def test_refresh_can_still_escape_when_the_current_song_matches_the_skips(listener, monkeypatch):
    _, ids, api = listener
    heard, related, current, different, _, _ = ids
    blocked = str(uuid.uuid4())
    monkeypatch.setattr(route, 'blocked_track_ids', lambda: {blocked})
    vectors = np.repeat(np.eye(2, dtype=np.float32), 3, axis=0)
    monkeypatch.setattr(starts, 'catalog', starts.WaveCatalog(ids, vectors))
    monkeypatch.setattr(route, 'retrieve_track_point', lambda tid: [SimpleNamespace(id=tid)])
    def mix(uid, seed, restart, limit, hard, recent, queued, *, trace):
        assert seed.id == current and hard == {blocked, heard}
        return [SimpleNamespace(id=tid, score=.9, payload={}) for tid in (related, different)]
    monkeypatch.setattr(route.wave_mix, 'mixed_queue', mix)
    params = dict(mode='mix', current_track_id=current, probe_track_ids=[heard])
    assert [row['id'] for row in api.get('/api/wave/queue', params=params).json()] == [different, related]


def test_tiny_or_stale_catalog_keeps_exclusions_on_fallback(listener, monkeypatch):
    user, ids, api = listener
    calls = []
    def fallback(uid, previous, restart, limit, hard, *args, **kwargs):
        calls.append(hard)
        return [SimpleNamespace(id=ids[-1], payload={}, score=.5)]
    monkeypatch.setattr(route.wave_mix, 'mixed_queue', fallback)
    db.add_dislike(user, ids[0])
    for index in [catalog(2), catalog(3)]:
        # First no group is large enough, then the selected rows are all stale.
        monkeypatch.setattr(starts, 'catalog', index)
        result = api.get('/api/wave/queue', params=dict(mode='start', probe_track_ids=ids[1:4]))
        assert [row['id'] for row in result.json()] == [ids[-1]]
        assert set(ids[:4]) <= calls[-1]
    assert len(calls) == 2


def test_wave_likes_follow_the_final_picks_without_trace_anchors(listener, monkeypatch):
    user, ids, api = listener
    anchor, first, second = ids[:3]
    db.add_favorite(user, anchor)
    db.add_favorite(user, second)
    points = [SimpleNamespace(id=tid, score=.5, payload={}) for tid in (first, second)]
    monkeypatch.setattr(route, '_start_queue', lambda *a: points[:1])
    monkeypatch.setattr(route, 'retrieve_track_point', lambda *a, **kw: [object()])
    monkeypatch.setattr(route, 'get_smart_recommendations', lambda **kw: points)
    monkeypatch.setattr(route, 'random', SimpleNamespace(choice=lambda candidates: candidates[-1]))
    with patch.object(interactions, 'get_favorite_ids_for_tracks', wraps=interactions.get_favorite_ids_for_tracks) as likes:
        queue = api.get('/api/wave/queue', params=dict(current_track_id=anchor, explain=True)).json()
        pick = api.get('/api/wave/next', params=dict(current_track_id=anchor)).json()
        start = api.get('/api/wave/next', params=dict(current_track_id='random')).json()

    assert [(t['id'], t['is_liked']) for t in queue] == [(first, False), (second, True)]
    assert all(t['wave_trace']['anchor_id'] == anchor for t in queue)
    assert pick['id'] == second and pick['is_liked']
    assert start['id'] == first and not start['is_liked']
    assert [list(call.args[1]) for call in likes.call_args_list] == [[first, second], [second], [first]]


def test_local_qdrant_index_queue_and_download_plan_share_playable_directions(listener, monkeypatch):
    user, ids, api = listener
    monkeypatch.setattr(offline_wave, 'WAVE_GROUP_STARTS_ENABLED', True)
    client = QdrantClient(':memory:')
    for module in (route, recommendation_service):
        monkeypatch.setattr(module, 'client', client)
    for module in (recommendation_service, offline_wave):
        monkeypatch.setattr(module, 'get_or_compute_user_embedding', lambda *_: None)
    try:
        client.create_collection(starts.COLLECTION_NAME, vectors_config=models.VectorParams(
            size=400, distance=models.Distance.COSINE))
        vectors = np.eye(2, 400, dtype=np.float32)
        client.upsert(starts.COLLECTION_NAME, [
            models.PointStruct(id=tid, vector=vectors[i // 3].tolist(),
                               payload={'needs_embedding': i == 5})
            for i, tid in enumerate(ids)
        ])
        index = starts.build_catalog(client)
        monkeypatch.setattr(starts, 'catalog', index)
        assert set(index.ids) == set(ids[:5])
        assert len(index.groups) == 1
        response = api.get('/api/wave/queue', params=dict(mode='start', explain=True, limit=3))
        assert response.status_code == 200, response.text
        tracks = response.json()
        assert {track['id'] for track in tracks} == set(ids[:3])
        assert all(track['wave_trace']['anchor_id'] == tracks[0]['id'] for track in tracks)
        assert recent_openings(user) == [tracks[0]['id']]
        plan = api.post('/api/wave/offline-plan', json={'track_ids': ids}).json()
        assert len(plan['groups']) == 1 and set(plan['groups'][0][0]) == set(ids[:3])
        assert plan['groups'][0][1:] == [starts.UNEXPLORED_PRIOR, starts.UNEXPLORED_PRIOR]
        assert ids[5] not in plan['next']
        assert not taste_snapshot(user)['events']

        # The same ordering can be evaluated with prefetch disabled. A failed
        # continuation lookup should still leave a playable opening.
        monkeypatch.setattr(route, 'WAVE_START_PREFETCH_ENABLED', False)
        def outage(**kwargs):
            raise TimeoutError('simulated Qdrant outage')
        monkeypatch.setattr(client, 'query_points', outage)
        result = api.get('/api/wave/queue', params=dict(mode='start', explain=True,
                         probe_track_ids=[tracks[0]['id']], limit=3))
        head, = result.json()
        assert head['id'] != tracks[0]['id'] and not head['wave_trace']['allow_preview']
    finally:
        client.close()
