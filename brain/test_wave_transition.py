import test_db_path  # noqa: F401

import shutil
import wave
from types import SimpleNamespace
from unittest.mock import Mock

import numpy as np
import pytest
from qdrant_client import QdrantClient, models

import backfill_wave_transitions as backfill
from services import recommendation_service as reco, wave_mix, wave_transition as edges


def tone(hz):
    return np.sin(np.arange(edges.WINDOW) * (2 * np.pi * hz / edges.RATE)).astype(np.float32)


def test_measure_only_the_ends_and_ignore_constant_gain():
    audio = np.concatenate([tone(440), tone(4000), tone(62.5) * .1])
    start, end = edges.measure(audio, audio)
    assert start[2] > .99 and end[0] > .99
    np.testing.assert_allclose(edges.measure(audio * .5, audio * .5), [start, end], atol=1e-5)
    assert edges.measure(np.zeros(edges.WINDOW), tone(200)[:1000]) == [None, None]
    assert edges.band_power(np.full(edges.WINDOW, np.nan)) is None


# The same two songs can have a very different transition in reverse order.
BASS = [.87, .03, .07, .02, .01]
MIDS = [.12, .10, .62, .07, .09]
NEAR = [.78, .04, .14, .01, .03]


def song(name, score, intro, *, end=MIDS, artist=None):
    return SimpleNamespace(id=name, score=score, vector=[1., 0.], payload={
        'artist': artist or name, edges.FIELD: [intro, end],
    })


@pytest.fixture
def candidates(monkeypatch):
    items = [song('jump', .78, MIDS), song('smooth', .75, NEAR)]
    monkeypatch.setattr(reco, 'get_credit_states', lambda *_: {})
    monkeypatch.setattr(reco.client, 'query_points', lambda **_: SimpleNamespace(points=items))
    monkeypatch.setattr(reco.random, 'shuffle', lambda _: None)
    monkeypatch.setattr(wave_mix, 'taste_snapshot', lambda _: dict(likes=set(), dislikes=set(), events=[]))
    return items


def test_sync_prefers_a_compatible_intro_without_changing_similar_or_taste_starts(candidates, monkeypatch):
    current = song('current', 1., MIDS, end=BASS)
    trace = {}
    queue = wave_mix.mixed_queue(None, current, False, 2, set(), set(), set(), trace=trace)
    assert [p.id for p in queue] == ['smooth', 'jump']
    assert trace['smooth'] == dict(anchor_id='current', source='current', mix_position=1)
    assert reco.get_smart_recommendations(current.id, 1, current)[0].id == 'jump'
    monkeypatch.setattr(wave_mix, '_anchor', lambda *_: current)
    assert wave_mix.mixed_queue(None, None, True, 1, set(), set(), set())[0].id == 'jump'


def test_only_fresh_close_continuations_by_other_artists_can_move_up(candidates):
    current = song('current', 1., MIDS, end=BASS)

    def pick(**kwargs):
        queue = reco.get_smart_recommendations(current.id, 1, current, continuation=True, **kwargs)
        assert len(queue) == 1
        return queue[0].id

    assert pick() == 'smooth'
    assert pick(dislike_ids={'smooth'}) == 'jump'
    assert pick(exclude_ids={'smooth'}) == 'jump'
    assert pick(queued_ids={'smooth'}) == 'jump'
    candidates[1].score = .6
    assert pick() == 'jump'
    candidates[1] = song('same', .75, NEAR, artist='current')
    assert pick() == 'jump'


def test_can_rotate_similarly_ranked_alternatives_without_repeating_or_dropping_tracks(candidates, monkeypatch):
    current = song('current', 1., MIDS, end=BASS)
    candidates.extend([song('also-smooth', .745, NEAR), song('too-far', .6, BASS)])
    choose = Mock(return_value=2)
    monkeypatch.setattr(edges.random, 'choice', choose)
    queue = reco.get_smart_recommendations(current.id, 4, current, continuation=True)
    choose.assert_called_once_with([1, 2])
    assert [p.id for p in queue] == ['also-smooth', 'smooth', 'jump', 'too-far']


def test_worker_records_measures_without_mutating_embeddings_or_carrying_over_old_edges(monkeypatch, tmp_path):
    import heavy_worker as worker

    pcm = np.concatenate([tone(440), tone(62.5)])
    monkeypatch.setattr(worker.es, 'MonoLoader', lambda **_: lambda: pcm)
    frames = np.arange(800, dtype=np.float32).reshape(2, 400)
    output = {}
    vector, *_ = worker.process_audio_file(tmp_path / 'tone.wav', lambda _: frames, None, output)
    assert vector == frames.mean(axis=0).tolist()
    measured = output[edges.FIELD]
    assert measured[0][2] > .99 and measured[1][0] > .99

    monkeypatch.setattr(worker, 'ensure_track_in_sqlite', lambda *args, **kwargs: True)
    monkeypatch.setattr(worker.db, 'mark_auto_genre_failed', lambda *_: None)
    client = Mock()
    for value in (measured, None):
        old = {edges.FIELD: [MIDS, NEAR]}
        assert worker.update_database_records(client, 1, vector, old, None, None, wave_edges=value)
        point = client.upsert.call_args.kwargs['points'][0]
        assert point.payload.get(edges.FIELD) == value
        assert point.vector == vector


@pytest.mark.parametrize('intro', [None, NEAR, [], [1.] * 5, [0, 0, 0, '1', 0], [0, 1, 0, np.nan, 0]])
def test_preserve_a_good_first_choice_or_missing_or_bad_data(candidates, intro):
    current = song('current', 1., MIDS, end=BASS)
    candidates[0].payload[edges.FIELD][0] = intro
    candidates[1].payload[edges.FIELD][0] = BASS
    assert reco.get_smart_recommendations(current.id, 1, current, continuation=True)[0].id == 'jump'
    del current.payload[edges.FIELD]
    candidates[0].payload[edges.FIELD] = [MIDS, MIDS]
    assert reco.get_smart_recommendations(current.id, 1, current, continuation=True)[0].id == 'jump'


@pytest.fixture
def library(monkeypatch, tmp_path):
    monkeypatch.setenv('MUSIC_DIR', str(tmp_path))
    path = tmp_path / 'test.wav'
    with wave.open(str(path), 'wb') as out:
        out.setparams((1, 2, edges.RATE, 0, 'NONE', ''))
        out.writeframes((np.concatenate([tone(440), tone(62.5)]) * 8192).astype('<i2').tobytes())
    stamp = path.stat()
    payload = dict(file_path=path.name, file_size=stamp.st_size, file_mtime_ns=stamp.st_mtime_ns,
                   needs_embedding=False, title='keep')
    client = QdrantClient(':memory:')
    client.create_collection(backfill.COLLECTION_NAME, vectors_config=models.VectorParams(
        size=2, distance=models.Distance.DOT))
    client.upsert(backfill.COLLECTION_NAME, [
        models.PointStruct(id=i, vector=[.25, .5], payload={**payload, **changes})
        for i, changes in enumerate([{}, {'needs_embedding': True}, {'file_size': 5},
                                     {edges.FIELD: [MIDS, NEAR]}])
    ])
    try:
        yield client
    finally:
        client.close()


@pytest.mark.skipif(not shutil.which('ffmpeg'), reason='requires ffmpeg')
def test_backfill_is_opt_in_stamped_idempotent_and_preserves_the_vector(library):
    def fetch():
        return library.retrieve(backfill.COLLECTION_NAME, [0], with_vectors=True)[0]

    assert backfill.backfill(library) == {'measured': 1, 'stale': 1}
    assert edges.FIELD not in fetch().payload
    assert backfill.backfill(library, apply=True) == {'measured': 1, 'submitted': 1, 'stale': 1}
    point = fetch()
    intro, end = point.payload[edges.FIELD]
    assert intro[2] > .99 and end[0] > .99
    assert point.payload['title'] == 'keep' and point.vector == [.25, .5]
    assert backfill.backfill(library, apply=True) == {'stale': 1}


def test_backfill_does_not_publish_over_a_replacement(library, monkeypatch):
    def replace(_):
        library.set_payload(backfill.COLLECTION_NAME, {'file_mtime_ns': 1}, [0])
        return [NEAR, MIDS]

    monkeypatch.setattr(backfill, 'read_edges', replace)
    backfill.backfill(library, apply=True, limit=1)
    assert edges.FIELD not in library.retrieve(backfill.COLLECTION_NAME, [0])[0].payload
