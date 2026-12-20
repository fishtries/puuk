"""Compression stays confined to catalog GETs, with the original request intact."""
import test_db_path  # noqa: F401

import gzip

import pytest
from fastapi import FastAPI, Request, Response
from fastapi.testclient import TestClient

from services.catalog_compression import CatalogCompressionMiddleware


@pytest.fixture(scope="module")
def client():
    app = FastAPI()
    app.add_middleware(CatalogCompressionMiddleware)

    @app.api_route("/{path:path}", methods=["GET", "POST", "PUT", "HEAD"])
    def response(request: Request, size: int = 4096, encoded: bool = False):
        body = b'"' + b'a' * (size - 2) + b'"'
        headers = {
            "Vary": "Origin",
            "Cache-Control": "private, no-store",
            "X-Received": "|".join(request.headers.getlist("accept-encoding")),
        }
        if encoded:
            headers["Content-Encoding"] = "gzip"
            body = gzip.compress(body, mtime=0)
        return Response(body, media_type="application/json", headers=headers)

    with TestClient(app) as client:
        yield client


@pytest.mark.parametrize("path", [
    "/api/history/plays", "/api/history/vault", "/api/bot-imports",
    "/api/search", "/api/search/tracks", "/api/library/search/tracks",
    "/api/genre-mixes/catalog", "/api/wave/queue", "/api/history",
])
def test_get_lists_preserve_json_and_caching(client, path):
    encoded = client.get(path, headers={"Accept-Encoding": "gzip"})
    raw = client.get(path, headers={"Accept-Encoding": "identity"})
    assert encoded.headers["Content-Encoding"] == "gzip"
    assert "Content-Encoding" not in raw.headers
    assert encoded.content == raw.content
    assert int(encoded.headers["Content-Length"]) < len(raw.content)
    for response in (encoded, raw):
        assert response.headers["Cache-Control"] == "private, no-store"
        assert set(response.headers["Vary"].split(", ")) == {"Origin", "Accept-Encoding"}


@pytest.mark.parametrize(("values", "gzip_expected"), [
    (["gzip;q=0, br"], False), (["br, gzip;q=0.000, *"], False),
    (["gzip;q=0.8, identity"], False), (["br", "GZip; Q=0.5"], True),
    (["gzip", "gzip;q=0"], False), (["*;q=0.6"], True),
    (["x-gzip"], True), (["*;q=0.5, x-gzip;q=0"], False),
    (["notgzip"], False), (["gzip;q=2"], False), (["gzip;q=bad"], False),
])
def test_negotiation_across_all_request_headers(client, values, gzip_expected):
    response = client.get("/api/search", headers=[("Accept-Encoding", value) for value in values])
    assert response.headers["X-Received"] == "|".join(values)
    assert ("Content-Encoding" in response.headers) == gzip_expected


def test_boundary_preencoded_and_excluded_responses(client):
    headers = {"Accept-Encoding": "gzip"}
    assert "Content-Encoding" not in client.get("/api/search?size=1023", headers=headers).headers
    assert client.get("/api/search?size=1024", headers=headers).headers["Content-Encoding"] == "gzip"
    encoded = client.get("/api/search?encoded=true", headers=headers)
    assert encoded.json() == "a" * 4094 and encoded.headers["Vary"] == "Origin"
    for path in ("/api/auth/me", "/api/media-ticket", "/api/stream/id", "/api/cover/id",
                 "/api/search/lyrics", "/api/genre-mixes/page", "/api/wave/queue/more"):
        assert "Content-Encoding" not in client.get(path, headers=headers).headers
    for method in ("POST", "PUT", "HEAD"):
        assert "Content-Encoding" not in client.request(method, "/api/history/plays", headers=headers).headers
