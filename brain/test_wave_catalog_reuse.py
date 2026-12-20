import test_db_path  # noqa: F401
import asyncio
import gc
import sqlite3
import weakref
from types import SimpleNamespace
from unittest.mock import Mock, patch

import numpy as np
import pytest

from services import wave_starts as starts


def source(monkeypatch, size=3):
    ids = list(range(1000, 1000 + size))

    def connect():
        conn = sqlite3.connect(':memory:')
        conn.execute('CREATE TABLE tracks(id TEXT)')
        conn.executemany('INSERT INTO tracks VALUES (?)', [(i,) for i in reversed(ids)])
        return conn

    monkeypatch.setattr(starts, 'get_connection', connect)
    points = {i: SimpleNamespace(id=i, vector=[1.] + [0.] * 399, payload={}) for i in ids}

    def retrieve(*, ids, **kwargs):
        return [points[i] for i in reversed(ids) if i in points]

    return SimpleNamespace(retrieve=Mock(side_effect=retrieve)), points


def test_exact_normalized_match_skips_grouping_after_all_pages(monkeypatch):
    client, points = source(monkeypatch, 263)
    points[1001].payload = {'needs_embedding': True}
    points[1002].vector = None
    points[1003].vector = [0.] * 400
    points[1004].vector = [1.]
    points[1005].vector[0] = float('nan')
    del points[1006]
    previous = starts.build_catalog(client)
    assert previous.ids == ('1000', *(str(i) for i in range(1007, 1263)))
    points[1262].vector[0] = 2.  # The normalized float32 row stays identical.
    client.retrieve.reset_mock()
    with patch.object(starts, 'WaveCatalog', side_effect=AssertionError('regrouped')):
        assert starts.build_catalog(client, previous) is previous
    assert [call.kwargs for call in client.retrieve.call_args_list] == [
        dict(collection_name=starts.COLLECTION_NAME, ids=list(range(start, end)),
             with_vectors=True, with_payload=['needs_embedding'], timeout=5)
        for start, end in ((1000, 1256), (1256, 1263))
    ]


def test_small_float32_change_across_similarity_threshold_regroups(monkeypatch):
    client, points = source(monkeypatch)
    points[1002].vector[:2] = [.8, .6]
    previous = starts.build_catalog(client)
    assert [list(g) for g in previous.groups] == [[0, 1, 2]]
    points[1002].vector[0] = .79999983
    current = starts.build_catalog(client, previous)
    assert current is not previous and current.groups == []
    assert np.allclose(current.vectors, previous.vectors)
    assert not np.shares_memory(current.vectors, previous.vectors)
    assert current.vectors.tobytes() == starts.build_catalog(client).vectors.tobytes()
    assert [list(g) for g in previous.groups] == [[0, 1, 2]]


def test_last_page_change_copies_prefix_and_releases_each_response(monkeypatch):
    client, points = source(monkeypatch, 258)
    previous = starts.build_catalog(client)
    points[1257].vector[:2] = [0., 1.]
    fetch = client.retrieve.side_effect
    pages = []

    class Page(list):
        pass

    def retrieve(**kwargs):
        if pages:
            gc.collect()
            assert pages[-1]() is None
        page = Page(fetch(**kwargs))
        pages.append(weakref.ref(page))
        return page

    client.retrieve = retrieve
    current = starts.build_catalog(client, previous)
    assert len(pages) == 2
    assert previous.ids == current.ids
    assert not np.shares_memory(current.vectors, previous.vectors)
    assert previous.vectors[:-1].tobytes() == current.vectors[:-1].tobytes()
    assert previous.vectors[-1, :2].tolist() == [1., 0.]
    assert current.vectors[-1, :2].tolist() == [0., 1.]
    assert [list(g) for g in previous.groups] == [list(range(258))]
    assert [list(g) for g in current.groups] == [list(range(257))]


def test_order_and_membership_must_match_even_for_identical_vectors(monkeypatch):
    client, points = source(monkeypatch, 4)
    points[1003].payload['needs_embedding'] = True
    first = starts.build_catalog(client)
    reordered = starts.WaveCatalog(first.ids[::-1], first.vectors.copy())
    assert starts.build_catalog(client, reordered).ids == first.ids
    points[1002].payload['needs_embedding'] = True
    points[1003].payload.clear()
    replaced = starts.build_catalog(client, first)
    assert replaced.ids == ('1000', '1001', '1003')
    del points[1003]
    shorter = starts.build_catalog(client, replaced)
    assert shorter.ids == ('1000', '1001') and shorter.groups == []
    points[1002].payload.clear()
    assert starts.build_catalog(client, shorter).ids == first.ids
    points.clear()
    assert starts.build_catalog(client, first) is None


def test_refresh_rechecks_on_version_and_ttl_and_retries_failed_page(monkeypatch):
    client, points = source(monkeypatch, 257)
    monkeypatch.setattr(starts, 'catalog', None)
    # A version change at 120 resets the 600s deadline even on an exact match.
    ticks = iter([(0, 1), (60, 1), (120, 2), (660, 2), (720, 2), (780, 2), (840, 3)])
    now, version = next(ticks)
    monkeypatch.setattr(starts, 'time', SimpleNamespace(monotonic=lambda: now))
    monkeypatch.setattr(starts, 'get_catalog_version', lambda: version)
    retrieve = client.retrieve.side_effect
    reads, snapshots, in_flight = [], [], []

    def fetch(**kwargs):
        reads.append(now)
        if now in (720, 780) and kwargs['ids'] == [1256]:
            # Readers still see the original first page while the new one is in flight.
            in_flight.append((starts.catalog, starts.catalog.vectors[0, 0]))
            if now == 720:
                raise TimeoutError('last page')
        return retrieve(**kwargs)

    async def sleep(delay):
        nonlocal now, version
        assert delay == 60
        snapshots.append(starts.catalog)
        if now == 840:
            raise asyncio.CancelledError
        now, version = next(ticks)
        if now == 720:
            points[1000].vector[:2] = [0., 1.]
        if now == 840:
            points.clear()

    client.retrieve.side_effect = fetch
    monkeypatch.setattr(starts, 'asyncio', SimpleNamespace(to_thread=asyncio.to_thread, sleep=sleep))
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(starts.refresh_catalog(client))
    assert reads == [0, 0, 120, 120, 720, 720, 780, 780, 840, 840]
    assert all(index is snapshots[0] for index in snapshots[:5])
    assert in_flight == [(snapshots[0], 1)] * 2
    assert snapshots[0].vectors[0, 0] == 1 and snapshots[5].vectors[0, 0] == 0
    assert snapshots[6] is None
