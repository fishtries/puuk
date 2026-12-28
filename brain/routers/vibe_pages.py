"""Versioned wave sessions. The legacy /queue array remains independent."""
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from auth import get_current_user
from config import get_base_url
from repositories import interactions, tracks, vibe_sessions
from serializers import serialize_tracks
from services import vibe_flow
from services.aurora import tag_hint

router = APIRouter()
Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=128)]


class Reaction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    event_id: Identifier
    track_id: Identifier
    kind: Literal["finish", "skip", "like"]


class VibeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    session_id: Identifier
    request_id: Identifier
    vibe: Literal["wave", "favorites", "discoveries", "artist", "other", "vault", "recent"]
    artist_id: Identifier | None = None
    cursor: Identifier | None = None
    current_id: Identifier | None = None
    queued_ids: list[Identifier] = Field(default_factory=list, max_length=512)
    exclude_ids: list[Identifier] = Field(default_factory=list, max_length=512)
    events: list[Reaction] = Field(default_factory=list, max_length=64)
    limit: int = Field(default=8, ge=1, le=32)

    @model_validator(mode="after")
    def check_scope(self):
        if (self.vibe == "artist") != (self.artist_id is not None):
            raise ValueError("Only artist sessions require an artist_id")
        return self


@router.post("/v2/page")
def page(payload: VibeRequest, request: Request, current_user: dict = Depends(get_current_user)):
    user_id = current_user["id"]
    try:
        batch = vibe_sessions.advance(user_id, payload.model_dump(), vibe_flow.choose_page)
    except vibe_sessions.Conflict:
        raise HTTPException(409, "Conflicting wave request or cursor") from None
    except vibe_sessions.Expired:
        raise HTTPException(410, "Wave session expired") from None
    except vibe_flow.VibeUnavailable:
        raise HTTPException(503, "Wave catalog temporarily unavailable") from None

    # Hydrate even a replay from the current catalog. Never resurrect a withdrawn
    # recording, or persist host-specific URLs and stale likes in a session.
    trace = {pick["id"]: pick["wave_trace"] for pick in batch.picks}
    live = tracks.get_tracks_by_ids([*trace, *(reason["anchor_id"] for reason in trace.values())])
    denied = interactions.get_user_dislike_ids(user_id)
    if batch.replayed and payload.vibe == "discoveries" and trace:
        denied.update(vibe_flow.known_on_replay(user_id, trace))
    rows = [live[tid] for tid in trace if tid in live and tid not in denied
            and not live[tid].get("audio_review_blocked")]
    result = serialize_tracks(rows, get_base_url(request), user_id=user_id)
    for position, (item, row) in enumerate(zip(result, rows), 1):
        reason = trace[item["id"]]
        anchor = live.get(reason["anchor_id"], {})
        item["wave_trace"] = dict(reason, anchor_title=anchor.get("title"), server_position=position,
                                  action="append" if payload.cursor else "vibe_start")
        item.update(tag_hint(row) or {})
    if batch.picks and not result:
        # A fully withdrawn pending page cannot be acknowledged by a new body.
        raise HTTPException(409, "Wave page no longer available")
    return dict(session_id=payload.session_id, request_id=payload.request_id,
                vibe=payload.vibe, artist_id=payload.artist_id, cursor=payload.cursor,
                next_cursor=batch.cursor, tracks=result, status="ready" if result else "exhausted")
