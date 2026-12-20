import test_db_path  # noqa: F401

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier
import time
from unittest.mock import Mock, patch

import pytest

from repositories import delivery, schema
from services import content_version_service as hashes


@pytest.fixture
def now(tmp_path, monkeypatch):
    monkeypatch.setenv("PUUK_DB_PATH", str(tmp_path / "hash.db"))
    monkeypatch.setenv("MUSIC_DIR", str(tmp_path))
    schema.init_db()
    with patch.object(hashes, "time", wraps=time) as clock:
        clock.time.return_value = 100
        yield clock.time


def test_tick_keeps_queue_order_and_skips_blocked_versions(now):
    with delivery.transaction() as conn:
        conn.execute("""INSERT INTO delivery_versions
                        (track_id, state, changed_at, attempts, lease_until, next_attempt_at) VALUES
                        ('later',     'pending', 30, 0, NULL,   0),
                        ('prepared',  'pending', 10, 0, NULL,   0),
                        ('replaced',  'hashing', 10, 1,   99,   0),
                        ('failed',    'pending', 10, 0, NULL,   0),
                        ('deferred',  'pending', 10, 1, NULL, 101),
                        ('active',    'hashing', 10, 1,  101,   0),
                        ('spent',     'pending', 10, 2, NULL,   0),
                        ('z',         'pending', 20, 0, NULL, 100),
                        ('a',         'hashing', 20, 1,   99,   0)""")
        conn.execute("""INSERT INTO track_mutation_journal(track_id, status) VALUES
                        ('prepared','prepared'), ('replaced','replaced'),
                        ('failed','failed'), ('z','committed')""")

    owner = hashes.HashSupervisor()
    owner.run_child = Mock(side_effect=TimeoutError)
    for expected in ("z", "a", "later"):
        owner.tick()
        owner.run_child.assert_called_once()
        assert owner.run_child.call_args.args[1] == ["--hash-job", expected]
        owner.run_child.reset_mock()
    owner.tick()
    owner.run_child.assert_not_called()
    assert delivery.get_version("z")["next_attempt_at"] == 105
    assert delivery.get_version("a")["state"] == "failed"


def test_two_ticks_reserve_once_and_retry_only_when_due(now):
    assert delivery.enqueue("only")
    start = Barrier(2)

    def claim(owner):
        owner.run_child = Mock(side_effect=TimeoutError)
        start.wait(timeout=3)
        owner.tick()
        return owner.run_child.call_count

    owners = [hashes.HashSupervisor(), hashes.HashSupervisor()]
    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(claim, owners)) == [0, 1]
    assert delivery.get_version("only")["attempts"] == 1
    now.return_value = 105
    owners[0].tick()
    row = delivery.get_version("only")
    assert (row["attempts"], row["state"], row["reason"]) == (2, "failed", "hash_unavailable")


def test_expired_attempt_cannot_renew_or_overwrite_the_next_failure(now):
    assert delivery.enqueue("only")
    first, second = hashes.HashSupervisor(), hashes.HashSupervisor()
    claims, renewals = [], []

    def stalled(*args, renew, **kwargs):
        def reclaimed(*args, **kwargs):
            claims.append(delivery.get_version("only"))
            renewals.append(renew())
            raise TimeoutError

        second.run_child = reclaimed
        claims.append(delivery.get_version("only"))
        now.return_value = 160
        second.tick()
        now.return_value = 161
        second.tick()
        now.return_value = 162  # A stale failure would move the retry timestamp from 166 to 167.
        raise TimeoutError

    first.run_child = stalled
    first.tick()
    assert [(r["attempts"], r["lease_until"]) for r in claims] == [(1, 160), (2, 221)]
    assert all(r["state"] == "hashing" and r["fence"] for r in claims)
    assert claims[0]["fence"] != claims[1]["fence"]
    assert renewals == [False]
    assert delivery.get_version("only")["next_attempt_at"] == 166


def test_idle_tick_releases_capacity_only_after_last_lease_expires(now, monkeypatch):
    monkeypatch.setattr(delivery, "CAPACITY", 2)
    with delivery.transaction() as conn:
        conn.execute("""INSERT INTO delivery_versions(track_id, state, attempts, lease_until, fence)
                        VALUES ('done','ready',1,NULL,NULL), ('busy','hashing',2,100,'old')""")
        conn.execute("INSERT INTO track_mutation_journal(track_id, status) VALUES ('waiting','prepared')")
    assert delivery.enqueue("waiting")
    assert delivery.enqueue("busy")
    owner = hashes.HashSupervisor()
    owner.run_child = Mock(side_effect=TimeoutError)
    owner.tick()
    assert not delivery.enqueue("overflow")
    now.return_value = 101
    owner.tick()
    owner.run_child.assert_not_called()
    row = delivery.get_version("busy")
    assert (row["state"], row["reason"]) == ("failed", "hash_exhausted")
    assert row["fence"] is None and row["lease_until"] is None
    assert not delivery.enqueue("busy")
    assert delivery.enqueue("busy", retry_failed=True)
    row = delivery.get_version("busy")
    assert (row["state"], row["attempts"]) == ("pending", 0)
