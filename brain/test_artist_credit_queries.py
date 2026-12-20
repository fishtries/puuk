import test_db_path  # noqa: F401
from contextlib import closing
import hashlib
import json
import sqlite3

import pytest

from repositories import artist_credits as credits, artists, interactions, schema, tracks
from repositories.base import get_catalog_version, get_connection
from services import artist_credit_bulk_service as bulk


ADMIN = {'id': 1, 'role': 'admin'}
ARTIST = credits.artist_id_for_name('Artist')


@pytest.fixture
def library(tmp_path, monkeypatch):
    monkeypatch.setenv('PUUK_DB_PATH', str(tmp_path / 'library.db'))
    monkeypatch.setenv('MUSIC_DIR', str(tmp_path))
    schema.init_db()
    with closing(get_connection()) as conn, conn:
        conn.execute("INSERT INTO users(id,username) VALUES(2,'guest')")
        conn.execute("INSERT INTO artists(id,normalized_name,name) VALUES(?,'Artist','Artist')", (ARTIST,))


def _trace(module, monkeypatch):
    queries = []

    def traced():
        conn = get_connection()
        conn.set_trace_callback(queries.append)
        return conn

    monkeypatch.setattr(module, 'get_connection', traced)
    return queries


def test_artist_counts_include_zeroes_and_resolve_title_ties_before_limiting(library, monkeypatch):
    ids = [f't{i:02}' for i in range(12)]
    with closing(get_connection()) as conn, conn:
        conn.executemany('INSERT INTO tracks(id,file_path,title) VALUES(?,?,?)',
                         [(key, key, 'Song' if i % 2 else 'song') for i, key in enumerate(ids + ['outside'])])
        conn.executemany('INSERT INTO track_artists VALUES(?,?,0)', [(key, ARTIST) for key in ids])
        conn.executemany('INSERT INTO artist_play_starts(user_id,track_id,played_on) VALUES(?,?,?)', [
            (1, 't11', '2020-01-01'), (2, 't11', '2020-01-01'), (1, 't10', '2020-01-01'),
            (1, 'outside', '2020-01-01'), (1, 'outside', '2020-01-02'), (1, 'outside', '2020-01-03'),
        ])
    queries = _trace(artists, monkeypatch)
    popular = artists.get_artist_detail(ARTIST, '')['popular_tracks']
    assert [(t['id'], t['play_count']) for t in popular] == [('t11', 2), ('t10', 1)] + [(k, 0) for k in ids[:8]]
    sql, = [q for q in queries if 'artist_play_starts' in q]
    with closing(get_connection()) as conn:
        plan = [row['detail'] for row in conn.execute('EXPLAIN QUERY PLAN ' + sql)]
    assert any('SEARCH' in line and 'idx_artist_play_starts_track_day' in line for line in plan)


def test_vault_uses_independent_time_and_id_maxima_once(library, monkeypatch):
    with closing(get_connection()) as conn, conn:
        ids = ['a', 'b', 'blocked', 'disliked', 'hidden', 'never', 'null', 'other']
        conn.executemany('INSERT INTO tracks(id,file_path,title) VALUES(?,?,?)', [(k, k, k) for k in ids])
        conn.execute("UPDATE tracks SET audio_review_blocked=1 WHERE id='blocked'")
        conn.execute("INSERT INTO user_dislikes(user_id,track_id) VALUES(1,'disliked')")
        conn.executemany('INSERT INTO user_favorites(user_id,track_id,added_at) VALUES(1,?,NULL)', [('never',), ('b',)])
        # The last inserted play for a is older. The lexical maximum for b is also older in UTC.
        conn.executemany('INSERT INTO user_history(user_id,track_id,played_at,hidden) VALUES(?,?,?,?)', [
            (1, 'a', '2020-02-02T00:00:00Z', 0), (1, 'b', '2020-02-02T00:00:00Z', 0),
            (1, 'b', '2020-02-02T01:00:00+02:00', 0), (1, 'a', '2020-01-01', 0),
            (1, 'blocked', '2020-02-04', 0), (1, 'disliked', '2020-02-03', 0),
            (1, 'hidden', '2020-02-05', 1), (2, 'other', '2020-02-06', 0),
            (1, 'null', None, 0),
        ])
    queries = _trace(interactions, monkeypatch)
    rows = interactions.get_user_vault_tracks(1, recent_exclude=3)
    assert [(t['id'], t['played_at'], t['play_count'], t['is_fav']) for t in rows] == [
        ('never', None, 0, 1), ('b', '2020-02-02T01:00:00+02:00', 2, 1), ('null', None, 1, 0)]
    assert all(t['is_stale'] == 1 and t['favorited_at'] is None and 'play_order' not in t for t in rows)
    assert sum(sql.count('user_history') for sql in queries) == 1
    assert interactions.get_user_vault_tracks(1, recent_exclude=-1) == interactions.get_user_vault_tracks(1, recent_exclude=0)
    assert interactions.get_user_vault_tracks(1, limit=0) == []


def test_vault_excludes_recent_only_after_actual_candidate_cap(library, monkeypatch):
    ids = [f'f{i:02}' for i in range(70)]
    with closing(get_connection()) as conn, conn:
        conn.executemany('INSERT INTO tracks(id,file_path,title) VALUES(?,?,?)', [(k, k, k) for k in ids])
        conn.executemany('INSERT INTO user_favorites(user_id,track_id,added_at) VALUES(1,?,NULL)', [(k,) for k in ids])
        conn.execute("INSERT INTO user_history(user_id,track_id,played_at) VALUES(1,'f00',NULL)")
        conn.execute("INSERT INTO user_history(user_id,track_id,played_at) VALUES(1,'f69','2020-01-01')")
    monkeypatch.setattr(interactions, '_diversify_vault_tracks', lambda rows, limit: rows)
    # Two distinct recent tracks expand the pool to 62. Only f00 is inside that pool.
    pool = interactions.get_user_vault_tracks(1, limit=4, recent_exclude=100)
    assert [t['id'] for t in pool] == ids[1:62]


@pytest.mark.parametrize(('kind', 'key'), [('track', 'song'), ('album', '1')])
def test_display_skips_source_json_but_editing_and_recovery_keep_validation(library, kind, key, monkeypatch):
    with closing(get_connection()) as conn, conn:
        conn.execute("INSERT INTO albums(id,title,album_artist) VALUES(1,'Release','Source')")
        conn.execute("INSERT INTO tracks(id,file_path,title,album_id,artist) VALUES('song','x','Song',1,'Source')")
        for entity, ident in [('track', 'song'), ('album', '1')]:
            credits.ingest_artist_credits(conn, entity, ident, credits.CreditSource('tags', ['Source']))
            credits.replace_artist_credits(conn, entity, ident, [{'name': 'Artist'}], expected_revision=1)
        state = credits.get_credit_states(kind, [key], conn=conn)[key]
        assert set(state) == credits.CreditState.__required_keys__
        assert state == {'artists': [{'id': ARTIST, 'name': 'Artist'}], 'revision': 2,
                         'manual': True, 'source_kind': 'tags', 'source_names': ['Source']}
        row = {'id': 'song', 'artist': 'Source', 'album_id': 1}
        expected = credits.hydrate_track_credits([row], conn=conn)[0]
        conn.execute("UPDATE artist_credit_state SET source_names_json='{' WHERE entity_type=?", (kind,))

    with closing(get_connection()) as conn:
        queries = []
        conn.set_trace_callback(queries.append)
        first, second = credits.hydrate_track_credits([row, row], conn=conn, read_only=True)
        assert first == second == expected
        first['artist'] = 'Local'
        assert row['artist'] == 'Source' and second['artist'] == 'Artist'
        assert tracks.get_tracks_by_ids(['song', 'song', 'missing'], conn=conn)['song']['album_artist'] == 'Artist'
        assert not any('names_json' in q for q in queries)
        with pytest.raises(json.JSONDecodeError):
            credits.hydrate_track_credits([row], conn=conn)
        with pytest.raises(json.JSONDecodeError):
            credits.get_credit_states(kind, [key], conn=conn)
        with pytest.raises(json.JSONDecodeError):
            credits.replace_artist_credits(conn, kind, key, [], expected_revision=2)
        with pytest.raises(json.JSONDecodeError):
            credits.ingest_artist_credits(conn, kind, key, None)
    assert tracks.get_tracks_page()[0]['artists_revision'] == 2
    # The local worker exports the full catalog when recovering missing queue points.
    with monkeypatch.context() as patch:
        worker_conn = get_connection()
        patch.setattr(tracks, 'get_connection', lambda: worker_conn)
        with pytest.raises(json.JSONDecodeError):
            tracks.get_all_tracks()
        with pytest.raises(sqlite3.ProgrammingError, match='closed'):
            worker_conn.execute('SELECT 1')
    with pytest.raises(json.JSONDecodeError):
        bulk.preview_artist_replacement(ARTIST, kind + 's', [], ADMIN)
    with closing(get_connection()) as conn:
        assert conn.execute('SELECT COUNT(*) FROM artist_credit_operations').fetchone()[0] == 0


def test_bulk_preview_fetches_exact_manual_values_in_the_same_batches(library, monkeypatch):
    ids = [f't{i:04}' for i in range(5000)]
    manual = {key: '[ "Artist" ]' if i % 2 else None for i, key in enumerate(ids)}
    with closing(get_connection()) as conn, conn:
        conn.executemany('INSERT INTO tracks(id,file_path,title) VALUES(?,?,?)', [(k, k, k) for k in reversed(ids)])
        conn.executemany('INSERT INTO track_artists VALUES(?,?,0)', [(key, ARTIST) for key in ids])
        conn.executemany("""INSERT INTO artist_credit_state(entity_type,entity_id,revision,manual_names_json)
                            VALUES('track',?,7,?)""", [(key, manual[key]) for key in ids[1:]])
    queries = _trace(bulk, monkeypatch)
    preview = bulk.preview_artist_replacement(ARTIST, 'tracks', [], ADMIN)
    assert [e['entity_id'] for e in preview['entries']] == ids
    assert all('before_manual' not in e and 'manual_names_json' not in e for e in preview['entries'])
    assert preview['entries'][0]['expected_revision'] == 0
    reads = [q for q in queries if q.startswith('SELECT') and 'artist_credit_state' in q]
    assert len(reads) == 13
    assert all('manual_names_json' in q and 'revision' in q for q in reads)
    with closing(get_connection()) as conn:
        plan = json.loads(conn.execute('SELECT plan_json FROM artist_credit_operations').fetchone()[0])
    assert [e['before_manual'] for e in plan['entries']] == list(manual.values())


def test_report_and_undo_distinguish_empty_from_null_and_rollback_on_error(library, monkeypatch):
    ids = ['empty', 'automatic', 'manual']
    with closing(get_connection()) as conn, conn:
        for key in ids:
            tracks.add_or_update_track(key, key, key, None, 'Artist', conn=conn)
        credits.replace_artist_credits(conn, 'track', 'empty', [], expected_revision=1)
        conn.execute("""UPDATE artist_credit_state SET manual_names_json='[ "Artist" ]' WHERE entity_id='manual'""")
    original = credits.get_credit_states('track', ids)
    proposals = []
    for key in ids:
        p = {'entity_type': 'track', 'entity_id': key, 'before': original[key]['artists'],
             'expected_revision': original[key]['revision'], 'ambiguity': 'confirmed', 'evidence': 'Reviewed',
             'after': [{'name': 'New', 'id': credits.artist_id_for_name('New')}]}
        p['id'] = hashlib.sha256(bulk._json(p).encode()).hexdigest()
        proposals.append(p)
    queries = _trace(bulk, monkeypatch)
    preview = bulk.preview_artist_report({'version': 1, 'proposals': proposals}, [p['id'] for p in proposals], ADMIN)
    operation = preview['operation_id']
    with closing(get_connection()) as conn, conn:
        conn.execute("""CREATE TRIGGER fail_second BEFORE UPDATE OF manual_names_json ON artist_credit_state
                        WHEN NEW.entity_id='automatic' BEGIN SELECT RAISE(ABORT,'second entry'); END""")
    version = get_catalog_version()
    with pytest.raises(sqlite3.IntegrityError, match='second entry'):
        bulk.apply_artist_replacement(None, operation, ADMIN)
    assert credits.get_credit_states('track', ids) == original
    assert get_catalog_version() == version
    with closing(get_connection()) as conn, conn:
        assert conn.execute('SELECT state FROM artist_credit_operations').fetchone()[0] == 'preview'
        conn.execute('DROP TRIGGER fail_second')
    bulk.apply_artist_replacement(None, operation, ADMIN)
    bulk.undo_artist_replacement(None, operation, ADMIN)
    with closing(get_connection()) as conn:
        states = credits.get_bulk_credit_states('track', ids, conn=conn)
    assert [states[k]['manual_names_json'] for k in ids] == ['[]', None, '[ "Artist" ]']
    assert [states[k]['artists'] for k in ids] == [original[k]['artists'] for k in ids]
    assert not any(q.startswith('SELECT manual_names_json FROM') for q in queries)
