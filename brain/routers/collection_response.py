"""Opt-in HTTP revalidation of fully assembled, user-specific collections."""
import hashlib
import json

from fastapi import Request, Response
from fastapi.encoders import jsonable_encoder
from fastapi.responses import JSONResponse


def collection_response(request: Request, user_id: int, base_url: str, payload: list | dict):
    if not isinstance(request, Request) or request.headers.getlist("X-Puuk-Revalidate") != ["1"]:
        return payload

    # Match FastAPI's default encoding for these untyped endpoints. Reuse the
    # rendered bytes on a miss. Gzip runs later, so the shared tag is weak.
    response = JSONResponse(jsonable_encoder(payload))
    scope = json.dumps([user_id, base_url, str(request.url)]).encode()
    digest = hashlib.sha256(scope)
    digest.update(response.body)
    etag = f'W/"{digest.hexdigest()}"'
    headers = {"ETag": etag, "Cache-Control": "private, no-store"}

    # Only the exact tag for a retained body can justify reusing local data.
    if request.headers.getlist("If-None-Match") == [etag]:
        return Response(status_code=304, headers={**headers, "Vary": "Accept-Encoding"})
    response.headers.update(headers)
    return response
