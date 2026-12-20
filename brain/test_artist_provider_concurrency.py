import test_db_path  # noqa: F401 — isolate SQLite before importing the router

from concurrent.futures import ThreadPoolExecutor
import inspect
import threading

import pytest
import requests

from routers import artists
from services import artist_metadata


PROVIDERS = (
    "_search_theaudiodb", "_search_deezer", "_search_wikipedia",
    "_search_commons", "_search_apple", "_search_linked_artists",
)


def test_parallel_search_uses_request_worker_and_keeps_provider_order(monkeypatch):
    assert not inspect.iscoroutinefunction(artists.search_artist_metadata)
    queries = ("First", "Second")
    ready = threading.Barrier(len(queries) * len(PROVIDERS), timeout=5)
    workers = {query: {} for query in queries}

    def provider(name):
        def search(query):
            workers[query][name] = threading.get_ident()
            ready.wait()
            return [{"provider": name, "title": query, "cover_url": None}]
        return search

    for name in PROVIDERS:
        monkeypatch.setattr(artist_metadata, name, provider(name))

    def request(query):
        rows = artists.search_artist_metadata(query, admin={"role": "admin"})
        assert [row["provider"] for row in rows] == list(PROVIDERS)
        assert {row["title"] for row in rows} == {query}
        assert threading.get_ident() in workers[query].values()
        assert len(set(workers[query].values())) == len(PROVIDERS)

    with ThreadPoolExecutor(max_workers=len(queries)) as pool:
        list(pool.map(request, queries))


def test_provider_failure_precedence_and_partial_results(monkeypatch):
    def unavailable(query):
        raise requests.Timeout("unavailable")

    def broken(query):
        raise ValueError("first provider")

    for name in PROVIDERS:
        monkeypatch.setattr(artist_metadata, name, unavailable)
    monkeypatch.setattr(artist_metadata, PROVIDERS[0], broken)
    with pytest.raises(ValueError, match="first provider"):
        artist_metadata.search("Artist")

    row = {"provider": "deezer", "title": "Artist", "cover_url": None}
    monkeypatch.setattr(artist_metadata, "_search_deezer", lambda query: [row])
    assert artist_metadata.search("Artist") == [row]
