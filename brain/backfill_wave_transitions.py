"""Measure existing recordings next to the music library. No SQLite writes."""
import argparse
from collections import Counter
import os
import subprocess

import numpy as np
from qdrant_client import QdrantClient, models

from config import COLLECTION_NAME, QDRANT_CONNECTION
from repositories.delivery import fingerprint
from services.content_version_service import open_safe
from services.embedding_queue_service import recording_filter
from services.wave_transition import FIELD, RATE, SECONDS, measure


def _decode(fd, *, tail=False):
    seek = ['-sseof', f'-{SECONDS}'] if tail else []
    pcm = subprocess.check_output([
        'ffmpeg', '-nostdin', '-v', 'error', '-threads', '1', '-protocol_whitelist', 'file',
        *seek, '-i', f'/proc/self/fd/{fd}', '-t', str(SECONDS),
        '-vn', '-ac', '1', '-ar', str(RATE), '-f', 'f32le', 'pipe:1',
    ], pass_fds=(fd,), timeout=15, stderr=subprocess.DEVNULL)
    return np.frombuffer(pcm, dtype='<f4')


def read_edges(payload):
    """Skip stale points, including a file replaced during either decode."""
    fd, stat, path = open_safe(payload['file_path'])
    try:
        if stat.st_size != payload.get('file_size') or stat.st_mtime_ns != payload.get('file_mtime_ns'):
            return None
        edges = measure(_decode(fd), _decode(fd, tail=True))
        if fingerprint(os.stat(path)) != fingerprint(stat):
            return None
        return edges
    finally:
        os.close(fd)


def backfill(client, *, apply=False, limit=None):
    missing = models.Filter(must=[
        models.FieldCondition(key='needs_embedding', match=models.MatchValue(value=False)),
        models.IsEmptyCondition(is_empty=models.PayloadField(key=FIELD)),
    ])
    counts = Counter()
    offset = None
    while True:
        points, offset = client.scroll(
            collection_name=COLLECTION_NAME, scroll_filter=missing, offset=offset, limit=64,
            with_vectors=False, with_payload=['file_path', 'file_size', 'file_mtime_ns'],
        )
        for point in points:
            payload = point.payload or {}
            if not payload.get('file_path'):
                counts['stale'] += 1
                continue
            selector = recording_filter(point.id, payload, needs_embedding=False)
            if selector is None:
                counts['stale'] += 1
                continue
            try:
                edges = read_edges(payload)
            except (OSError, ValueError, subprocess.SubprocessError):
                counts['failed'] += 1
                continue
            if edges is None:
                counts['stale'] += 1
                continue
            counts['measured'] += 1
            if apply:
                selector.must.extend(missing.must[1:])
                client.set_payload(collection_name=COLLECTION_NAME, points=selector,
                                   payload={FIELD: edges}, wait=True)
                counts['submitted'] += 1
            if limit is not None and counts['measured'] >= limit:
                return counts
        if offset is None:
            return counts


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Save only the new Qdrant field')
    parser.add_argument('--limit', type=int, help='Maximum recordings to measure')
    args = parser.parse_args()
    if args.limit is not None and args.limit < 1:
        parser.error('--limit must be positive')
    client = QdrantClient(**QDRANT_CONNECTION, timeout=10)
    try:
        report = backfill(client, apply=args.apply, limit=args.limit)
        print('apply' if args.apply else 'dry-run', dict(report))
        raise SystemExit(1 if report['failed'] else 0)
    finally:
        client.close()
