"""Compare the end of the playing track to the start of a possible continuation.

The worker stores two short power distributions alongside the unchanged Discogs
vector. Queue requests only compare those numbers. Missing data is neutral.
"""
import math
import random

import numpy as np


FIELD = 'wave_edges_v1'
RATE = 16000
SECONDS = 15
WINDOW = RATE * SECONDS
SHORTLIST = 8
_FFT = 1024
_WINDOW_FN = np.hanning(_FFT).astype(np.float32)
_BINS = np.searchsorted(np.fft.rfftfreq(_FFT, 1 / RATE), [100, 180, 1800, 3500])


def band_power(audio):
    """Fraction of signal power per band, independent of constant playback gain."""
    if len(audio) < RATE * 2 or not np.isfinite(audio).all():
        return None
    frames = np.lib.stride_tricks.sliding_window_view(audio, _FFT)[::256]
    spectrum = np.fft.rfft(frames * _WINDOW_FN, axis=1)
    power = np.mean(np.abs(spectrum) ** 2, axis=0, dtype=np.float64)
    power[0] = 0  # DC
    total = power.sum()
    if not math.isfinite(total) or total <= 1e-3:  # near silence
        return None
    return [round(float(part.sum() / total), 6) for part in np.split(power, _BINS)]


def measure(intro, outro):
    return [band_power(intro[:WINDOW]), band_power(outro[-WINDOW:])]


def _edge(payload, position):
    edges = (payload or {}).get(FIELD)
    if not isinstance(edges, list) or len(edges) != 2:
        return None
    values = edges[position]
    if (isinstance(values, list) and len(values) == 5
            and all(type(v) in (float, int) and 0 <= v <= 1 for v in values)
            and abs(sum(values) - 1) < .001):
        return values
    return None


def _distance(end, start):
    # Hellinger distance ranges from zero (same balance) to one (no overlap).
    return math.sqrt(.5 * sum((math.sqrt(x) - math.sqrt(y)) ** 2 for x, y in zip(end, start)))


def prefer_continuation(seed, selected, seed_artists, resolver, *, score_margin):
    """Only reconsider a pronounced jump among the leading fresh candidates."""
    if len(selected) < 2:
        return
    end = _edge(seed, 1)
    first = selected[0]
    start = _edge(first.payload, 0)
    if end is None or start is None:
        return
    gap = _distance(end, start)
    if gap < .30:
        return

    # Preserve the artist switch, exclusions and most of the personal ranking.
    # Only promote a measured alternative with a substantially smaller jump.
    options = []
    for index, point in enumerate(selected[1:SHORTLIST], 1):
        if point.score < first.score - score_margin:
            continue
        if seed_artists and not resolver.keys(point.payload, point.id).isdisjoint(seed_artists):
            continue
        intro = _edge(point.payload, 0)
        if intro is not None and _distance(end, intro) <= min(.30, gap - .15):
            options.append(index)
    if options:
        # Don't funnel every abrupt start into the same first smooth candidate.
        index = random.choice(options) if len(options) > 1 else options[0]
        selected[0], selected[index] = selected[index], selected[0]
