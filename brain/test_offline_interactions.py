import test_db_path  # noqa: F401
from contextlib import closing
from datetime import datetime, timedelta, timezone
from uuid import uuid4
from unittest.mock import Mock, patch

import numpy as np
import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

import db
from repositories import interactions
from repositories.wave import get_taste_revision, recent_wave_exposure, taste_snapshot
from routers import user_content, wave
from services.taste_profile import track_weights
from user_profile import should_recompute_embedding


@pytest.fixture
def subject(monkeypatch):
    user = db.create_user('offline_' + uuid4().hex)
    other_user = db.create_user('offline_' + uuid4().hex)
    track, other_track = str(uuid4()), str(uuid4())
    for track_id in (track, other_track):
        db.add_or_update_track(track_id, track_id + '.mp3', 'Track', None, 'Artist')
    app = FastAPI()
    app.include_router(user_content.router, prefix='/api')
    app.include_router(wave.router)
    app.dependency_overrides[user_content.get_current_user] = lambda: {'id': user}
    monkeypatch.setattr(wave, 'should_recompute_embedding', lambda *args, **kwargs: False)
    monkeypatch.setattr(wave, 'feedback_rate_limiter', wave.InMemoryRateLimiter())
    try:
        with TestClient(app) as client:
            yield app, client, user, other_user, track, other_track
    finally:
        db.delete_user(user)
        db.delete_user(other_user)
        db.delete_track(track)
        db.delete_track(other_track)


def test_rating_late_exact_retry_keeps_later_server_change(subject):
    _, client, user, _, track, _ = subject
    url = f'/api/tracks/{track}/rating'
    like = {'operation_id': 'first', 'rating': 'like'}
    dislike = {'operation_id': 'other-device', 'rating': 'dislike'}
    db.set_user_embedding(user, np.ones(400, dtype=np.float32), 1)
    before = get_taste_revision(user)
    assert client.put(url, json=like).json() == {
        'status': 'ok', 'track_id': track, **like, 'applied': True,
    }
    assert track in track_weights(taste_snapshot(user))
    assert should_recompute_embedding(user)
    assert client.put(url, json=dislike).json()['applied']
    after_dislike = get_taste_revision(user)
    assert after_dislike > before
    assert not client.put(url, json=like).json()['applied']
    assert get_taste_revision(user) == after_dislike
    snap = taste_snapshot(user)
    assert snap['likes'] == set() and snap['dislikes'] == {track}
    assert not track_weights(snap)
    assert client.put(url, json={**like, 'rating': 'neutral'}).status_code == 409
    assert client.put(url, json={'operation_id': 'last', 'rating': 'neutral'}).json()['applied']
    assert taste_snapshot(user)['dislikes'] == set()
    assert client.post(f'/api/tracks/{track}/like').json()['is_liked']
    assert client.post(f'/api/tracks/{track}/dislike').json()['status'] == 'disliked'
    assert not db.is_favorite(user, track)
    assert client.delete(f'/api/tracks/{track}/dislike').status_code == 200


@pytest.mark.parametrize('history_first', [True, False])
@pytest.mark.parametrize('outcome', ['finish', 'skip'])
@pytest.mark.parametrize('context', ['wave', 'genre'])
def test_playback_identity_pairs_exactly_and_keeps_distinct_play(subject, history_first, outcome, context):
    _, client, user, _, track, other_track = subject
    occurred = datetime.now(timezone.utc) - timedelta(days=45)
    history = {'playback_id': 'play-1', 'occurred_at': occurred.isoformat(), 'context': context}
    feedback = {**history, 'event_id': 'play-1', 'track_id': track, 'event_type': outcome,
                'listen_duration_ms': 99500 if outcome == 'finish' else 500, 'track_duration_ms': 100000}
    history_url = f'/api/tracks/{track}/history'
    calls = [(history_url, history), ('/api/wave/feedback', feedback)]
    if not history_first:
        calls.reverse()
    for url, payload in calls:
        first = client.put(url, json=payload)
        assert first.status_code == 200
        assert first.json()['playback_id'] == history['playback_id']
        after_first = get_taste_revision(user)
        assert client.put(url, json=payload).json() == first.json()
        assert get_taste_revision(user) == after_first
    events = taste_snapshot(user)['events']
    assert [e['event_type'] for e in events] == [outcome]
    assert events[0]['ts'] == occurred.isoformat()
    assert events[0]['context'] == context
    assert [item['id'] for item in client.get('/api/history/plays').json()['items']] == [track]
    assert list(track_weights(taste_snapshot(user))) == ([track] if outcome == 'finish' else [])
    assert db.get_user_listening_history(user) == ([track] if outcome == 'finish' else [])
    assert client.put(history_url, json={**history, 'playback_id': 'play-2'}).status_code == 200
    assert {e['event_type'] for e in taste_snapshot(user)['events']} == {outcome, 'start'}
    assert client.put(f'/api/tracks/{other_track}/history', json=history).status_code == 409
    assert client.put('/api/wave/feedback', json={**feedback, 'listen_duration_ms': 250}).status_code == 409


@pytest.mark.parametrize('context,penalize', [('genre', False), ('manual', False), ('wave', True), ('unknown', True)])
def test_early_skips_in_a_genre_mix_are_not_wave_rejections(subject, context, penalize):
    _, client, user, _, track, _ = subject
    feedback = {'playback_id': 'play', 'event_id': 'play', 'track_id': track, 'event_type': 'skip',
                'occurred_at': (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(),
                'context': context, 'listen_duration_ms': 500, 'track_duration_ms': 100000}
    if context != 'wave':
        assert client.put('/api/wave/feedback', json={**feedback, 'wave_search_id': 'search'}).status_code == 422
    assert client.put('/api/wave/feedback', json=feedback).status_code == 200
    exposure, skipped = recent_wave_exposure(user)[track]
    assert exposure == pytest.approx(1, abs=.001)
    assert skipped is penalize


def test_history_order_and_legacy_clients(subject):
    _, client, user, _, track, other_track = subject
    url = f'/api/tracks/{track}/history'
    assert client.post(url).json() == {'status': 'logged', 'track_id': track}
    assert client.put(url).status_code == 422
    assert client.put('/api/wave/feedback', json={'track_id': track, 'event_type': 'finish'}).status_code == 422
    assert client.post('/api/wave/feedback', json={'track_id': track, 'event_type': 'finish'}).json() == {'status': 'ok'}
    assert [e['event_type'] for e in taste_snapshot(user)['events']] == ['finish']
    old = datetime.now(timezone.utc) - timedelta(days=2)
    assert client.put(url, json={'playback_id': 'late', 'occurred_at': old.isoformat()}).status_code == 200
    assert len(taste_snapshot(user)['events']) == 2
    assert db.get_user_history(user)[0]['played_at'] != old.isoformat()
    assert client.put(f'/api/tracks/{other_track}/history', json={
        'playback_id': 'future', 'occurred_at': (datetime.now(timezone.utc) + timedelta(hours=2)).isoformat(),
    }).status_code == 422


def test_history_pages_keep_replays_and_continue_from_tied_timestamps(subject):
    _, client, user, other_user, track, other_track = subject
    url = '/api/history/plays'
    assert client.get(url).json() == {'items': [], 'next_cursor': None}
    for owner, track_id, play in [(user, track, '1'), (other_user, track, '2'),
                                  (user, other_track, '3'), (user, track, '4')]:
        db.add_history(owner, track_id, playback_id=play, occurred_at='2025-01-02T03:04:05+00:00')
    page = client.get(url, params={'limit': 2}).json()
    assert [item['id'] for item in page['items']] == [track, other_track]
    db.add_history(user, other_track)
    last = client.get(url, params={'limit': 2, **page['next_cursor']}).json()
    assert [item['id'] for item in last['items']] == [track]
    assert last['next_cursor'] is None
    assert page['items'][0]['history_id'] != last['items'][0]['history_id']
    assert client.get(url, params={'before_id': 1}).status_code == 422
    assert len(client.get('/api/history').json()) == 2


def test_history_cursor_keeps_visible_utc_ties_and_late_offline_plays(subject):
    _, client, user, other_user, track, other_track = subject
    url = '/api/history/plays'
    # All three timestamps denote the same instant. Their IDs decide the order.
    tied = '2025-01-02T03:00:00+03:00'
    hidden = '2025-01-02 00:00:00'
    boundary = '2025-01-01T19:00:00-05:00'
    for played_at in (tied, hidden, boundary):
        db.add_history(user, track, playback_id=played_at, occurred_at=played_at)
    first = client.get(url, params={'limit': 1}).json()
    cursor = first['next_cursor']
    assert cursor == {'before_time': boundary, 'before_id': first['items'][0]['history_id']}
    hidden_id = client.get(url, params=cursor).json()['items'][0]['history_id']
    assert client.put(f'{url}/{hidden_id}', json={'visible': False}).status_code == 200

    # Higher IDs can precede or follow the cursor when a device reconnects.
    earlier = '2025-01-01T23:59:59.999Z'
    db.add_history(user, other_track, playback_id='late', occurred_at=earlier)
    db.add_history(user, track, playback_id='same-time', occurred_at=tied)
    db.add_history(other_user, track, playback_id='foreign', occurred_at=earlier)
    last = client.get(url, params=cursor).json()
    assert [(row['id'], row['played_at']) for row in last['items']] == [(track, tied), (other_track, earlier)]
    assert last['items'][1]['history_id'] > cursor['before_id']
    assert last['next_cursor'] is None


def test_history_cursor_skips_newer_plays_without_scanning_them(subject):
    _, _, user, _, track, _ = subject
    insert = 'INSERT INTO user_history(user_id, track_id, played_at) VALUES (?, ?, ?)'
    boundary = '2025-01-01 00:00:00'
    with closing(db.get_connection()) as conn, conn:
        ids = [conn.execute(insert, (user, track, boundary)).lastrowid for _ in range(7)]

    def page_cost():
        # Count SQLite VM steps in batches, independent of wall time and EXPLAIN formatting.
        progress = Mock(return_value=0)
        conn = db.get_connection()
        conn.set_progress_handler(progress, 100)
        with patch.object(interactions, 'get_connection', return_value=conn):
            rows = interactions.get_history_plays(user, 6, boundary, ids[-1])
        assert [row['history_id'] for row in rows] == list(reversed(ids[:-1]))
        return progress.call_count

    shallow = page_cost()
    with closing(db.get_connection()) as conn, conn:
        conn.executemany(insert, [(user, track, '2025-01-02 00:00:00')] * 2048)
    assert page_cost() < 2 * shallow


def test_history_hide_and_restore_only_the_selected_play(subject):
    app, client, user, other_user, track, other_track = subject
    for played in (track, other_track, track):
        db.add_history(user, played)
    plays = '/api/history/plays'
    original = client.get(plays).json()['items']
    newest, middle, oldest = [row['history_id'] for row in original]
    target = f'{plays}/{newest}'
    for _ in range(2):
        assert client.put(target, json={'visible': False}).status_code == 200
    assert [row['history_id'] for row in client.get(plays).json()['items']] == [middle, oldest]
    assert [row['history_id'] for row in client.get('/api/history').json()] == [middle, oldest]
    app.dependency_overrides[user_content.get_current_user] = lambda: {'id': other_user}
    assert client.put(target, json={'visible': True}).status_code == 404
    app.dependency_overrides[user_content.get_current_user] = lambda: {'id': user}
    assert client.put(target, json={'visible': True}).status_code == 200
    assert client.get(plays).json()['items'] == original
    assert [row['history_id'] for row in client.get('/api/history').json()] == [newest, middle]


def test_feedback_exact_retry_reschedules_after_committed_response_loss(subject, monkeypatch):
    _, client, user, _, track, _ = subject
    payload = {'track_id': track, 'event_type': 'finish', 'event_id': 'play',
               'playback_id': 'play', 'occurred_at': datetime.now(timezone.utc).isoformat(),
               'listen_duration_ms': 1000, 'track_duration_ms': 1000}
    monkeypatch.setattr(wave, 'should_recompute_embedding', lambda *a, **k: True)
    monkeypatch.setattr(wave, 'get_qdrant_client', Mock(side_effect=[RuntimeError('factory failed'), object()]))
    recompute = Mock()
    monkeypatch.setattr(wave, 'update_user_embedding_async', recompute)
    with pytest.raises(RuntimeError, match='factory failed'):
        client.put('/api/wave/feedback', json=payload)
    committed = get_taste_revision(user)
    assert client.put('/api/wave/feedback', json=payload).json()['playback_id'] == 'play'
    assert get_taste_revision(user) == committed
    recompute.assert_called_once()
    assert len(taste_snapshot(user)['events']) == 1


def test_http_boundaries_and_account_scoped_identity(subject, monkeypatch):
    app, client, user, other_user, track, _ = subject
    def unauthorized():
        raise HTTPException(401)
    app.dependency_overrides[user_content.get_current_user] = unauthorized
    url = f'/api/tracks/{track}/rating'
    like = {'operation_id': 'first', 'rating': 'like'}
    assert client.put(url, json=like).status_code == 401
    app.dependency_overrides[user_content.get_current_user] = lambda: {'id': user}
    assert client.put(url, json=like).json()['applied']
    app.dependency_overrides[user_content.get_current_user] = lambda: {'id': other_user}
    assert client.put(url, json={**like, 'rating': 'dislike'}).json()['applied']
    assert taste_snapshot(user)['likes'] == {track}
    assert taste_snapshot(other_user)['dislikes'] == {track}

    payload = {'track_id': track, 'event_type': 'finish', 'event_id': 'play',
               'playback_id': 'play', 'occurred_at': datetime.now(timezone.utc).isoformat()}
    monkeypatch.setattr(wave, 'feedback_rate_limiter', wave.InMemoryRateLimiter(max_requests=1))
    assert client.put('/api/wave/feedback', json=payload).status_code == 200
    limited = client.put('/api/wave/feedback', json=payload)
    assert limited.status_code == 429
    assert limited.headers['Retry-After'] == '60'
    monkeypatch.setattr(wave, 'feedback_rate_limiter', wave.InMemoryRateLimiter())
    db.delete_track(track)
    assert client.put('/api/wave/feedback', json=payload).status_code == 404
    assert client.post(f'/api/tracks/{track}/history').status_code == 404
    assert client.put(url, json={**like, 'operation_id': 'fresh'}).status_code == 404
    assert not client.put(url, json={**like, 'rating': 'dislike'}).json()['applied']


def test_migration_reapplication(subject):
    with closing(db.get_connection()) as conn, conn:
        conn.execute('DELETE FROM schema_migrations WHERE version=17')
        conn.commit()
        db.apply_migrations(conn)
        assert conn.execute('SELECT count(*) FROM schema_migrations WHERE version=17').fetchone()[0] == 1
    conn.close()
