import test_db_path  # noqa: F401

from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
import sqlite3
from threading import Barrier
from uuid import NAMESPACE_URL, uuid5

from fastapi.testclient import TestClient
import numpy as np
import pytest

from api import app
from auth import create_access_token
from repositories import interactions, schema, tracks, users, wave
from repositories.artist_credits import artist_id_for_name
from repositories.base import get_connection
from services import wave_starts


PAGE = '/api/wave/v2/page'
ARTIST = artist_id_for_name('Vacations')
# Projection onto the opening song. The other axes represent separate styles.
# The labels are kept by the test, not written to metadata or read from wave_trace.
STYLES = {'indie': 1., 'soul': .58, 'bass': .42, 'dream': .31, 'chip': .03, 'noise': 0.}


@pytest.fixture
def listener(tmp_path, monkeypatch):
    monkeypatch.setenv('PUUK_DB_PATH', str(tmp_path / 'vibes.db'))
    monkeypatch.setenv('MUSIC_DIR', str(tmp_path))
    schema.init_db()
    return users.create_user('listener')


def client_for(uid):
    # Do not enter the app lifespan (library scans and background workers).
    token = create_access_token(users.get_user_by_id(uid))
    return TestClient(app, headers={'Authorization': f'Bearer {token}'})


@contextmanager
def fork_database(path, monkeypatch):
    """Keep the profile, openings, session and cursor identical across branches."""
    with closing(get_connection()) as source, closing(sqlite3.connect(path)) as copy:
        source.backup(copy)
    with monkeypatch.context() as branch:
        branch.setenv('PUUK_DB_PATH', str(path))
        yield


def install_catalog(monkeypatch, rows):
    rng = np.random.default_rng(142)
    vectors = rng.normal(0., .006, (len(rows), 400)).astype(np.float32)
    with closing(get_connection()) as conn, conn:
        conn.execute('BEGIN')
        for i, (tid, (style, title, artist)) in enumerate(rows.items()):
            tracks.add_or_update_track(tid, f'{tid}.mp3', title, None, artist, duration=180, conn=conn)
            cosine = STYLES[style]
            vectors[i, 0] += cosine
            vectors[i, list(STYLES).index(style)] += np.sqrt(1 - cosine**2)
    vectors /= np.linalg.norm(vectors, axis=1, keepdims=True)
    monkeypatch.setattr(wave_starts, 'catalog', wave_starts.WaveCatalog(list(rows), vectors))


@pytest.fixture
def library(listener, monkeypatch):
    rows = {}
    groups = {}
    for style in STYLES:
        groups[style] = []
        for n in range(56):
            tid = str(uuid5(NAMESPACE_URL, f'vibe-test/{style}/{n}'))
            groups[style].append(tid)
            artist = 'Vacations' if style == 'indie' and n < 3 else f'Act {len(rows)}'
            title = 'Days' if not rows else f'Song {len(rows)}'
            rows[tid] = style, title, artist
    # Match the live index's ID order. Adjacent rows should not share a style by construction.
    install_catalog(monkeypatch, dict(sorted(rows.items())))
    return groups


def profile(uid, library):
    # Pin time of day so each pair of visits stays in the same UTC day.
    for tid in library['soul'][:8]:
        interactions.add_favorite(uid, tid)
    known = set()
    noon = datetime.now(timezone.utc).replace(hour=12, minute=0, second=0, microsecond=0)
    visits = [('dream', 8, 100), ('indie', 3, 10), ('chip', 6, 8), ('soul', 8, 5), ('bass', 24, 1)]
    for style, count, age in visits:
        for n, tid in enumerate(library[style][:count]):
            known.add(tid)
            for visit in range(2):
                key = f'{tid}-{visit}'
                at = (noon - timedelta(days=age, hours=visit * 3, minutes=n * 4)).isoformat()
                interactions.add_history(uid, tid, playback_id=key, occurred_at=at, context='manual')
                wave.record_listening_event(uid, tid, 'finish', 180000, 180000, playback_id=key,
                                            event_id=key, occurred_at=at, context='manual', client='ios')
    return known


def start(vibe, **kwargs):
    return dict(session_id='session-1', request_id='first', vibe=vibe, cursor=None,
                artist_id=ARTIST if vibe == 'artist' else None, limit=8, **kwargs)


def page(client, body):
    response = client.post(PAGE, json=body)
    assert response.status_code == 200, response.text
    data = response.json()
    for key in ('session_id', 'request_id', 'vibe', 'artist_id', 'cursor'):
        assert data[key] == body[key]
    if not data['tracks']:
        assert data['status'] == 'exhausted' and data['next_cursor'] is None
        return data
    assert data['status'] == 'ready' and len(data['tracks']) <= body['limit']
    assert data['next_cursor'] and data['next_cursor'] != body['cursor']
    for row in data['tracks']:
        assert row['title'] and row['artist'] and row['stream_url'].endswith('/' + row['id'])
        assert row['wave_trace']['source'] and row['wave_trace']['anchor_id']
    return data


def ids(data):
    return [row['id'] for row in data['tracks']]


def refill(data, kind='finish'):
    previous = ids(data)
    events = [dict(event_id=f'{kind}-{tid}', track_id=tid, kind=kind) for tid in previous]
    return dict(session_id=data['session_id'], request_id='after-' + previous[-1],
                vibe=data['vibe'], artist_id=data['artist_id'], cursor=data['next_cursor'],
                current_id=previous[-1], events=events, limit=8)


def stream(client, vibe, library):
    current = library['indie'][0]
    body = start(vibe, current_id=current)
    queued = [group[-1] for group in library.values()]
    excluded = [group[-2] for group in library.values()]
    result = []
    sizes = []
    while len(result) < 30:
        data = page(client, dict(body, queued_ids=queued, exclude_ids=excluded))
        batch = ids(data)
        assert batch, (vibe, len(result))
        sizes.append(len(batch))
        result.extend(batch)
        assert len(set(result)) == len(result), vibe
        assert set(result).isdisjoint([current, *queued, *excluded]), vibe
        body = refill(data)
    print(vibe, 'page sizes:', sizes)
    return result[:30]


def vectors(keys):
    catalog = wave_starts.catalog
    return catalog.vectors[[catalog.index[key] for key in keys]]


def test_seven_flows_keep_their_direction_through_refills(listener, library, tmp_path, monkeypatch):
    known = profile(listener, library)
    styles = {tid: style for style, group in library.items() for tid in group}
    targets = {'favorites': 'soul', 'artist': 'indie', 'vault': 'dream', 'recent': 'bass'}
    runs = {}
    with closing(client_for(listener)) as client:
        for vibe in ('wave', 'discoveries', 'other', *targets):
            with fork_database(tmp_path / f'{vibe}.db', monkeypatch):
                runs[vibe] = stream(client, vibe, library)
    tails = {}
    opening = vectors(library['indie'][:1])[0]
    similarity = {}
    for vibe, run in runs.items():
        labels = [styles[tid] for tid in run]
        tails[vibe] = Counter(labels[20:30])
        similarity[vibe] = float((vectors(run[20:]) @ opening).mean())
        familiar = [len(known.intersection(run[:n])) for n in (3, 8, 30)]
        overlap = len(set(run[20:]).intersection(runs['wave'][20:]))
        print(vibe, 'at 3,10,30:', labels[2], labels[9], labels[29],
              'tail:', dict(tails[vibe]), 'known (3,8,30,tail):', *familiar, len(known.intersection(run[20:])),
              'tail vs Days:', similarity[vibe], 'same IDs as wave tail:', overlap)
        if vibe != 'wave':
            assert overlap < 10, vibe
        assert tails[vibe]['noise'] < 5, vibe
    print('shared Favorites and Discoveries tail IDs:',
          len(set(runs['favorites'][20:]).intersection(runs['discoveries'][20:])))
    assert len(tails['wave']) >= 2
    assert known.isdisjoint(runs['discoveries'])
    # A majority in this deliberately well-separated fixture, not a product quota.
    for vibe, target in targets.items():
        assert tails[vibe][target] >= 6, (vibe, tails)
        assert set(runs[vibe][20:]) - known, vibe
    # Other should preserve the chosen contrast, not invert again after each page.
    contrast = styles[runs['other'][0]]
    assert contrast not in ('indie', 'noise')
    assert tails['other'][contrast] >= 6
    assert similarity['other'] < similarity['wave']
    # Each of these sources alone could fill an entire page with familiar songs.
    # There are also plenty of unseen recordings in the very same neighbourhood.
    for vibe in ('favorites', 'recent'):
        neighbours = set(runs[vibe][:3]).intersection(library[targets[vibe]])
        assert len(neighbours & known) >= 1, (vibe, 'missing personal source')
        assert len(neighbours - known) >= 1, (vibe, 'no nearby find in first three')


@pytest.mark.parametrize('vibe', ['wave', 'discoveries'])
def test_reactions_branch_from_the_same_opening(listener, library, tmp_path, monkeypatch, vibe):
    profile(listener, library)
    with closing(client_for(listener)) as client:
        opening = page(client, start(vibe, current_id=library['indie'][0]))
        positive = refill(opening)
        positive['events'].append(dict(event_id='like', track_id=ids(opening)[-1], kind='like'))
        negative = refill(opening)
        negative['events'][-2:] = refill(opening, 'skip')['events'][-2:]
        with fork_database(tmp_path / 'skips.db', monkeypatch):
            skipped = ids(page(client, negative))
        accepted = ids(page(client, positive))
    anchor = vectors(ids(opening)[-2:]).mean(axis=0)
    affinity = [float((vectors(batch) @ anchor).mean()) for batch in (accepted, skipped)]
    print(vibe, 'affinity to last two (like, skip):', affinity)
    assert set(accepted) != set(skipped)
    assert affinity[0] - affinity[1] > .2


def test_one_like_per_account_and_same_session_keys(listener, library):
    second = users.create_user('second')
    body = start('favorites')
    interactions.add_favorite(listener, library['soul'][0])
    interactions.add_favorite(second, library['chip'][0])
    with closing(TestClient(app)) as anonymous:
        assert anonymous.post(PAGE, json=body).status_code == 401
    with closing(client_for(listener)) as a, closing(client_for(second)) as b:
        first = page(a, body)
        assert b.post(PAGE, json=refill(first)).status_code == 410
        other = page(b, body)
        assert page(a, body) == first
        for client, data, style in [(a, first, 'soul'), (b, other, 'chip')]:
            result = ids(data) + ids(page(client, refill(data)))
            assert len(set(result).intersection(library[style])) > 8


def test_unissued_manual_track_cannot_steer_the_next_page(listener, library, tmp_path, monkeypatch):
    profile(listener, library)
    with closing(client_for(listener)) as client:
        first = page(client, start('discoveries'))
        manual = library['chip'][0]
        body = dict(refill(first), exclude_ids=[manual])
        with fork_database(tmp_path / 'manual.db', monkeypatch):
            events = [*body['events'], dict(event_id='manual', track_id=manual, kind='like')]
            inserted = page(client, dict(body, current_id=manual, events=events))
        baseline = page(client, body)
        assert ids(baseline) and ids(inserted) == ids(baseline)


def test_empty_source_is_terminal_until_a_new_start(listener, library):
    with closing(client_for(listener)) as client:
        body = start('favorites', current_id=library['indie'][0])
        empty = page(client, body)
        assert not ids(empty)
        interactions.add_favorite(listener, library['soul'][0])
        assert page(client, body) == empty
        assert ids(page(client, dict(body, session_id='new-start')))


def test_request_limits_before_start(listener, monkeypatch):
    install_catalog(monkeypatch, {'seed': ('bass', 'Song', 'Act')})
    event = dict(event_id='1', track_id='seed', kind='skip')
    with closing(client_for(listener)) as client:
        body = start('wave')
        for changes in [dict(queued_ids=['x'] * 513), dict(exclude_ids=['x'] * 513),
                        dict(events=[event] * 65), dict(vibe='artist'), dict(request_id='a' * 129),
                        dict(session_id='')]:
            assert client.post(PAGE, json=dict(body, **changes)).status_code == 422, changes.keys()
        assert ids(page(client, dict(body, queued_ids=['x'] * 512, exclude_ids=['y'] * 512))) == ['seed']


def test_discoveries_recheck_new_history_and_exclusions_on_refill(listener, monkeypatch):
    install_catalog(monkeypatch, {str(i): ('indie', f'Song {i}', f'Act {i}') for i in range(16)})
    interactions.add_favorite(listener, '0')
    with closing(client_for(listener)) as client:
        first = page(client, start('discoveries'))
        assert len(ids(first)) == 8 and '0' not in ids(first)
        played, saved, disliked, blocked, manual, local, fresh = sorted(
            set(wave_starts.catalog.ids) - set(ids(first)) - {'0'})
        interactions.add_history(listener, played)
        interactions.add_favorite(listener, saved)
        interactions.add_dislike(listener, disliked)
        with closing(get_connection()) as conn, conn:
            conn.execute('UPDATE tracks SET audio_review_blocked=1 WHERE id=?', (blocked,))
        next_page = page(client, dict(refill(first), queued_ids=[manual], exclude_ids=[local]))
        assert ids(next_page) == [fresh]


def test_replay_concurrent_requests_and_conflicts(listener, library):
    interactions.add_favorite(listener, library['soul'][0])
    body = start('favorites')
    barrier = Barrier(2, timeout=5)

    def deliver(_):
        with closing(client_for(listener)) as client:
            barrier.wait()
            return page(client, body)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first, duplicate = pool.map(deliver, range(2))
    assert duplicate == first
    with closing(client_for(listener)) as client:
        followup = refill(first)
        second = page(client, followup)
        assert ids(second) and set(ids(first)).isdisjoint(ids(second))
        assert client.post(PAGE, json=dict(followup, events=[])).status_code == 409
        assert client.post(PAGE, json=dict(followup, request_id='stale')).status_code == 409
        assert page(client, followup) == second


def test_expiry_and_scope_do_not_reset_the_stream(listener, library):
    interactions.add_favorite(listener, library['indie'][1])
    with closing(client_for(listener)) as client:
        first = page(client, start('artist'))
        body = refill(first)
        for changes in [dict(vibe='wave', artist_id=None), dict(artist_id=artist_id_for_name('Act 20'))]:
            assert client.post(PAGE, json=dict(body, **changes)).status_code == 409
        with closing(get_connection()) as conn, conn:
            conn.execute('UPDATE wave_sessions SET updated_at=0 WHERE user_id=?', (listener,))
        assert client.post(PAGE, json=body).status_code == 410


def test_index_failure_does_not_consume_the_request(listener, library, monkeypatch):
    interactions.add_favorite(listener, library['indie'][0])
    with closing(client_for(listener)) as client:
        first = page(client, start('favorites'))
        body = refill(first)
        with monkeypatch.context() as missing:
            missing.setattr(wave_starts, 'catalog', None)
            assert client.post(PAGE, json=body).status_code == 503
            assert page(client, start('favorites')) == first
        recovered = page(client, body)
        assert ids(recovered) and set(ids(first)).isdisjoint(ids(recovered))
        assert page(client, body) == recovered


def test_versions_across_pages_keep_unrelated_namesake(listener, monkeypatch):
    install_catalog(monkeypatch, {
        'take': ('indie', 'Day Tripper (Takes 2 And 3 - Instrumental Backing Track)', 'The Beatles'),
        'mix': ('indie', 'Day Tripper (2023 Mix)', 'The Beatles'),
        'other': ('indie', 'Day Tripper', 'Another Band'),
        'seed': ('indie', 'Days', 'Vacations'),
    })
    interactions.add_favorite(listener, 'seed')
    with closing(client_for(listener)) as client:
        body = start('favorites', current_id='seed')
        first = page(client, dict(body, limit=1, queued_ids=['other']))
        assert ids(first) in (['mix'], ['take'])
        second = page(client, dict(refill(first), exclude_ids=['seed']))
        result = ids(first) + ids(second)
        assert len(result) == 2 and 'other' in result
        assert len(set(result) & {'take', 'mix'}) == 1
        end = page(client, dict(refill(second), exclude_ids=['seed']))
        assert not ids(end)


def test_discovery_replay_filters_newly_heard_versions_without_moving_cursor(listener, monkeypatch):
    rows = {str(i): ('indie', f'Song {i}', f'Act {i}') for i in range(24)}
    install_catalog(monkeypatch, rows)
    interactions.add_favorite(listener, '0')
    with closing(client_for(listener)) as client:
        first = page(client, start('discoveries'))
        request = refill(first)
        lost = page(client, request)
        seen, saved, original = ids(lost)[:3]
        interactions.add_history(listener, seen)
        interactions.add_favorite(listener, saved)
        # A different device heard another edition after the server committed.
        _, title, artist = rows[original]
        tracks.add_or_update_track('mix', 'mix.mp3', f'{title} (2023 Mix)', None, artist, duration=180)
        interactions.add_history(listener, 'mix')
        replay = page(client, request)
        assert replay['next_cursor'] == lost['next_cursor']
        assert ids(replay) == ids(lost)[3:]
        assert page(client, request) == replay
        following = page(client, refill(replay))
        assert ids(following) and set(ids(following)).isdisjoint(ids(lost))
