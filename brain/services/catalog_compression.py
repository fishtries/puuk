"""Compress read-only catalog JSON without buffering or recompressing audio."""
import re

from starlette.datastructures import Headers
from starlette.middleware.gzip import GZipMiddleware

_CATALOG = re.compile(r'/api/(?:tracks|albums|artists|playlists)(?:/[^/]+)?\Z')
_LISTS = {'/api/history', '/api/favorites', '/api/library/tracks',
          '/api/recommendations/youll-like-this'}
_FAST_LISTS = {
    '/api/history/plays', '/api/history/vault', '/api/bot-imports',
    '/api/search', '/api/search/tracks', '/api/library/search/tracks',
    '/api/genre-mixes/catalog', '/api/wave/queue',
}
_QUALITY = re.compile(r'q\s*=\s*(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)')


def _accepts_gzip(headers):
    """Honor explicit refusals, even across multiple Accept-Encoding fields."""
    weights = {}
    for value in headers.getlist('accept-encoding'):
        for item in value.lower().split(','):
            name, separator, params = item.partition(';')
            name = name.strip()
            if name == 'x-gzip':
                name = 'gzip'
            if name not in ('gzip', 'identity', '*'):
                continue
            weight = 1.0
            if separator:
                match = _QUALITY.fullmatch(params.strip())
                weight = float(match[1]) if match else 0.0
            weights[name] = min(weight, weights.get(name, 1.0))
    gzip = weights.get('gzip', weights.get('*', 0))
    return gzip > 0 and gzip >= weights.get('identity', 0)


class CatalogCompressionMiddleware:
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] != 'http' or scope.get('method') != 'GET':
            return await self.app(scope, receive, send)
        path = scope.get('path', '')
        if path in _FAST_LISTS:
            level = 3
        elif path in _LISTS or _CATALOG.fullmatch(path):
            level = 5
        else:
            return await self.app(scope, receive, send)

        # Starlette tests for the substring "gzip", including "gzip;q=0".
        # Give only the compressor our choice. Handlers see the original request.
        encoding = b'gzip' if _accepts_gzip(Headers(scope=scope)) else b'identity'

        async def dispatch(_, receive, send):
            await self.app(scope, receive, send)

        compressed = GZipMiddleware(dispatch, minimum_size=1024, compresslevel=level)
        await compressed({**scope, 'headers': [(b'accept-encoding', encoding)]}, receive, send)
