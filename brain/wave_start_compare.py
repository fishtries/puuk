"""Repeatable selector comparison. Run with brain/venv/bin/python brain/wave_start_compare.py.

Synthetic 400-D neighbours, no user data or network. The old selector gets ideal
continuations in its seed's direction. The hidden target is evaluated only after
the draw. A hit assumes the next two songs also fit. This tests search order,
not the sound of transitions, abandonment or real elapsed listening time.
"""
from datetime import datetime, timedelta, timezone
import random
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

import test_db_path  # noqa: F401

# Import the production ranking functions without connecting a Qdrant client.
with patch('qdrant_client.QdrantClient'):
    from services.taste_profile import track_weights
    from services.wave_mix import _anchor
    from services.wave_starts import WaveCatalog


SEED = 1901
SEARCHES = 1000
ATTEMPTS = 6
RARE_GROUPS = 10


def scenario(first, second, rare_plays):
    sizes = [first, second] + [3] * RARE_GROUPS
    labels = np.repeat(np.arange(len(sizes)), sizes)
    ids = [str(i) for i in range(len(labels))]
    noise = np.random.default_rng(SEED).normal(0, .007, (len(ids), 400))
    vectors = (np.eye(400)[labels] + noise).astype(np.float32)
    vectors /= np.linalg.norm(vectors, axis=1)[:, None]
    index = WaveCatalog(ids, vectors)
    assert len(index.groups) == len(sizes)

    # One long session, three independent shorter successes, isolated manual
    # plays of rare tracks. A second manual play is of the same recording.
    events = []
    day = datetime(2020, 1, 1, tzinfo=timezone.utc)
    sessions = [0, 1, 1, 1] + [i for i in range(2, len(sizes)) for _ in range(rare_plays)]
    for search, group in enumerate(sessions):
        members = np.flatnonzero(labels == group)
        for i in range(30 if group == 0 else 4 if group == 1 else 1):
            ts = day + timedelta(minutes=len(events))
            events.append(dict(track_id=ids[members[i % sizes[group]]], event_type='finish',
                               context='wave' if group < 2 else 'manual', wave_search_id=str(search),
                               ts=ts, received_at=ts))
    likes = set(ids[:first + second])
    snapshot = dict(likes=likes, dislikes=set(), events=events)
    weights = track_weights(snapshot, now=day + timedelta(days=1))
    supported = [key for key in ids if key in likes or weights.get(key, 0) > 1]
    top = sorted(supported, key=weights.get, reverse=True)[:64]
    anchors = [SimpleNamespace(id=key, vector=vectors[int(key)]) for key in top]

    def baseline():
        previous = None
        for _ in range(ATTEMPTS):
            previous = _anchor(anchors, previous, weights)
            yield labels[int(previous.id)]

    def grouped():
        probes = set()
        for _ in range(ATTEMPTS):
            track = index.shortlist(snapshot, set(), set(), set(), probes)[0]
            probes.add(track)
            yield labels[int(track)]

    print(f'Liked tracks {first}+{second}, manual plays per rare group {rare_plays}')
    print('selector  target       hit@1    hit@3    hit@6   mean attempts (capped at 6)')
    for selector in (baseline, grouped):
        random.seed(SEED)
        orders = [list(selector()) for _ in range(SEARCHES)]
        # Average over all ten possible rare goals, including complete misses.
        for name, targets in [('long', [0]), ('frequent', [1]), ('rare', range(2, len(sizes)))]:
            hits = np.array([order.index(t) + 1 if t in order else ATTEMPTS + 1
                             for order in orders for t in targets])
            rates = [np.mean(hits <= k) for k in (1, 3, ATTEMPTS)]
            print(f'{selector.__name__:9} {name:9}', *(f'{rate:8.2%}' for rate in rates),
                  f' {np.minimum(hits, ATTEMPTS).mean():6.3f}')


if __name__ == '__main__':
    scenario(40, 24, 2)
    scenario(20, 14, 2)
    scenario(40, 24, 0)
