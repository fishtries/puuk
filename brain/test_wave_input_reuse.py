import test_db_path  # noqa: F401
import random
import sqlite3
from contextlib import closing
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np
import pytest

import db
from repositories import wave
from routers import wave_recommendations as route
from services import recommendation_service as reco, wave_mix


def vector(i):
    return np.eye(1, 400, int(i), dtype=np.float32)[0]


def artist(i):
    return 'Artist ' + ('5' if int(i) in (16, 17) else str(i))


def point(i):
    return SimpleNamespace(id=str(i), vector=vector(i).tolist(), score=1.,
                           payload={'artist': artist(i)})


@pytest.fixture
def listener(tmp_path, monkeypatch):
    monkeypatch.setenv('PUUK_DB_PATH', str(tmp_path / 'wave.db'))
    db.init_db()
    uid = db.create_user('wave-inputs')
    for i in range(1, 18):
        db.add_or_update_track(str(i), f'{i}.mp3', str(i), None, artist(i))
    for key in ('2', '3'):
        db.add_favorite(uid, key)
    db.set_user_embedding(uid, vector(20), 2)
    monkeypatch.setattr(reco.client, 'retrieve', lambda **kw: [point(i) for i in kw['ids']])
    monkeypatch.setattr(reco.client, 'query_points', Mock(side_effect=lambda **kw: SimpleNamespace(
        points=[point(i) for i in range(1, 16)] + [point(4)])))
    return uid


def test_start_and_fallback_reuse_only_inputs_and_keep_rng(listener, monkeypatch):
    db.add_history(listener, '16')
    # Hold the clock-dependent SQL aggregate fixed between the two runs.
    exposure = Mock(return_value={'16': (1., True), '17': (1., True), '11': (2., False)})
    monkeypatch.setattr(route, 'recent_wave_exposure', exposure)
    monkeypatch.setattr(reco, 'recent_wave_exposure', exposure)
    monkeypatch.setattr(route.wave_starts, 'catalog', SimpleNamespace(shortlist=lambda *a: []))
    snapshot = Mock(wraps=wave.taste_snapshot)
    monkeypatch.setattr(route, 'taste_snapshot', snapshot)
    monkeypatch.setattr(wave_mix, 'taste_snapshot', snapshot)

    def run():
        rng = random.Random(42)
        traced = Mock(wraps=rng)
        monkeypatch.setattr(wave_mix, 'random', traced)
        monkeypatch.setattr(reco, 'random', traced)
        trace = {}
        points = route._start_queue(listener, '1', 9, {'7'}, {'9'}, {'10'},
                                    probes={'8'}, preview=True, trace=trace)
        assert len({p.id for p in points}) == len(points) == 9
        assert not {'1', '7', '8'} & {p.id for p in points}
        assert {row['source'] for row in trace.values()} == {'taste', 'alternate'}
        return [(p.id, p.score) for p in points], trace, traced.mock_calls, rng.getstate()

    with patch.object(reco, 'get_recent_artist_counts', wraps=wave.get_recent_artist_counts) as counts, \
         patch.object(reco, 'get_or_compute_user_embedding', wraps=reco.get_or_compute_user_embedding) as profile, \
         patch.object(reco, 'get_credit_states', wraps=reco.get_credit_states) as credits:
        actual = run()
        assert snapshot.call_count == exposure.call_count == profile.call_count == counts.call_count == 1
        assert sum('16' in call.args[1] for call in credits.call_args_list) == 1
        assert reco.client.query_points.call_count == 2

    # Replay the original per-neighbourhood reads with the same initial RNG state.
    recommendations = reco.get_smart_recommendations
    def independent(*args, **kwargs):
        return recommendations(*args, **dict(kwargs, inputs=None))
    monkeypatch.setattr(reco, 'get_smart_recommendations', independent)
    assert run() == actual
    assert exposure.call_count == 4


@pytest.mark.parametrize('failure', ['none', 'exception', 'stale'])
def test_profile_failure_is_retried_on_alternate(listener, monkeypatch, failure):
    if failure == 'stale':
        with closing(db.get_connection()) as conn, conn:
            conn.execute("UPDATE user_embeddings SET updated_at='2000-01-01' WHERE user_id=?", (listener,))
        retrieve = reco.client.retrieve
        def fail_first_profile(**kw):
            if not kw.get('with_payload') and not reco.client.query_points.called:
                raise OSError('temporary profile outage')
            return retrieve(**kw)
        monkeypatch.setattr(reco.client, 'retrieve', fail_first_profile)
    else:
        first = None if failure == 'none' else RuntimeError('temporary profile failure')
        monkeypatch.setattr(reco, 'get_or_compute_user_embedding', Mock(side_effect=[first, vector(2)]))

    wave_mix.mixed_queue(listener, point(1), False, 9, set(), set(), set())
    first, second = [call.kwargs for call in reco.client.query_points.call_args_list]
    if failure == 'stale':
        assert first['query'][20] > 0
    else:
        assert first['prefetch'] is None
    assert second['prefetch'] is not None and second['query'][20] == 0
    assert second['query'][2] > 0


def score(uid, inputs):
    result = reco.get_smart_recommendations('1', 1, point(1), user_id=uid, inputs=inputs)
    assert result[0].id == '5'
    return result[0].score


@pytest.mark.parametrize('failure, expected', [
    ('credits', [1., .84]),
    ('counts', [.94, .84]),
    ('second_credits', [.84, 1.]),
])
def test_artist_failures_are_local_to_one_neighbourhood(listener, monkeypatch, failure, expected):
    for key in ('16', '17'):
        wave.record_listening_event(listener, key, 'skip', 1000, 300000, context='wave')
    reco.client.query_points.side_effect = lambda **kw: SimpleNamespace(points=[point(5)])
    target = 'get_recent_artist_counts' if failure == 'counts' else 'get_credit_states'
    lookup = getattr(reco, target)
    def sometimes_unavailable(*args, **kwargs):
        if reco.client.query_points.call_count == (2 if failure == 'second_credits' else 1):
            raise RuntimeError('credit lookup failed')
        return lookup(*args, **kwargs)
    monkeypatch.setattr(reco, target, sometimes_unavailable)
    inputs = reco.WaveInputs(listener, wave.get_taste_revision(listener))
    assert [score(listener, inputs) for _ in range(2)] == pytest.approx(expected)


@pytest.mark.parametrize('verification_error', [False, True])
def test_revalidate_profile_before_query_and_history_after_query(listener, monkeypatch, verification_error):
    if verification_error:
        monkeypatch.setattr(reco, 'wave_profile_metadata', Mock(side_effect=sqlite3.OperationalError('busy')))
    inputs = reco.WaveInputs(listener, wave.get_taste_revision(listener))
    def query(**kw):
        if reco.client.query_points.call_count == 1:
            # A background refresh can replace a vector at the same taste revision.
            db.set_user_embedding(listener, vector(21), 2)
        else:
            db.add_history(listener, '5')
        return SimpleNamespace(points=[point(5)])
    reco.client.query_points.side_effect = query
    assert score(listener, inputs) == 1.
    assert score(listener, inputs) == pytest.approx(.86)
    first, second = [call.kwargs['query'] for call in reco.client.query_points.call_args_list]
    assert first[20] > 0 and second[20] == 0 and second[21] > 0


@pytest.mark.parametrize('revision', [0, None])
def test_first_history_entry_invalidates_empty_or_unversioned_inputs(listener, revision):
    uid = db.create_user('first-play')
    assert wave.wave_input_versions(uid)[0] == 0
    reco.client.query_points.side_effect = lambda **kw: SimpleNamespace(points=[point(5)])
    inputs = reco.WaveInputs(uid, revision)
    assert score(uid, inputs) == 1.
    db.add_history(uid, '5')
    assert score(uid, inputs) == pytest.approx(.86)


@pytest.mark.parametrize('check', ['changed', 'unavailable', 'missing'])
def test_start_fallback_sees_feedback_during_shortlist(listener, monkeypatch, check):
    if check == 'unavailable':
        unavailable = Mock(side_effect=sqlite3.OperationalError('busy'))
        monkeypatch.setattr(reco, 'wave_input_versions', unavailable)
    elif check == 'missing':
        snapshot = wave.taste_snapshot(listener)
        del snapshot['revision']
        monkeypatch.setattr(route, 'taste_snapshot', lambda _: snapshot)

    def shortlist(*args):
        db.add_history(listener, '5')
        return []

    monkeypatch.setattr(route.wave_starts, 'catalog', SimpleNamespace(shortlist=shortlist))
    weights = Mock(wraps=wave_mix.track_weights)
    monkeypatch.setattr(wave_mix, 'track_weights', weights)
    reco.client.query_points.side_effect = lambda **kw: SimpleNamespace(points=[point(5)])
    result = route._start_queue(listener, '1', 1, set(), set(), set(), preview=True)
    assert weights.call_args.args[0]['events'][0]['track_id'] == '5'
    assert result[0].score == pytest.approx(.86)


def test_new_catalog_invalidates_artist_counts_and_users_are_isolated(listener, monkeypatch):
    other = db.create_user('other-wave')
    reco.client.query_points.side_effect = lambda **kw: SimpleNamespace(points=[point(5)])
    inputs = reco.WaveInputs(listener, wave.get_taste_revision(listener))
    counts = Mock(side_effect=[{}, {reco.artist_id_for_name(artist(5)): 2}, {}])
    monkeypatch.setattr(reco, 'get_recent_artist_counts', counts)
    assert score(listener, inputs) == 1.
    with closing(db.get_connection()) as conn, conn:
        db.bump_catalog_version(conn)
    assert score(listener, inputs) == pytest.approx(.9)
    assert score(other, inputs) == 1.
    assert reco.client.query_points.call_args.kwargs['prefetch'] is None
    assert [call.args[0] for call in counts.call_args_list] == [listener, listener, other]
