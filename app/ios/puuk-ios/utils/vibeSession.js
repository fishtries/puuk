import { createOfflineId } from '../offline/session';
import { getTrackId } from '../shared/domain/trackAdapter';

const vibes = new Set([
  'wave',
  'favorites',
  'discoveries',
  'artist',
  'other',
  'vault',
  'recent',
]);

function id(value) {
  const key = getTrackId(value);
  return key != null && String(key).length <= 128 ? String(key) : null;
}

export function createVibeSession({ vibe, artistId }) {
  if (!vibes.has(vibe) || (vibe === 'artist' && !id(artistId))) return null;
  return {
    session_id: createOfflineId(),
    vibe,
    artist_id: vibe === 'artist' ? id(artistId) : null,
    cursor: null,
    pending: null,
    events: [],
    exhausted: false,
  };
}

export function isVibeTrack(flow, track) {
  return (
    !!flow &&
    track?.queueOrigin !== 'manual' &&
    track?.vibeSessionId === flow.session_id
  );
}

export function recordVibeEvent(flow, track, kind) {
  if (!isVibeTrack(flow, track) || flow.exhausted) return;
  const trackId = id(track);
  if (!trackId) return;
  flow.events.push({ event_id: createOfflineId(), track_id: trackId, kind });
  // Bound offline churn even when a user repeatedly replays the same song.
  if (flow.events.length > 512) flow.events.shift();
}

export function vibeExclusions(
  flow,
  { history, dislikes, removed, favorites, known },
) {
  const ids = new Set([...removed, ...dislikes].map(id));
  for (const track of history.slice().reverse()) ids.add(id(track));
  for (const key of known) ids.add(id(key));
  if (flow.vibe === 'discoveries') {
    for (const key of favorites ?? []) ids.add(id(key));
  }
  ids.delete(null);
  return ids;
}

// Keep the exact body, including its original exclusions, until acknowledged.
// Reactions arriving while a page is in flight belong to the next request.
export function prepareVibeRequest(flow, current, queue, excluded) {
  if (!flow.pending) {
    flow.pending = {
      session_id: flow.session_id,
      request_id: createOfflineId(),
      vibe: flow.vibe,
      artist_id: flow.artist_id,
      cursor: flow.cursor,
      current_id: id(current),
      queued_ids: [...new Set(queue.map(id).filter(Boolean))].slice(0, 512),
      exclude_ids: [...excluded].slice(0, 512),
      events: flow.events.splice(0, 64),
      limit: 8,
    };
  }
  return flow.pending;
}

export function acceptVibePage(flow, page, current, queue, excluded) {
  const body = flow.pending;
  if (
    !body ||
    page.session_id !== flow.session_id ||
    page.request_id !== body.request_id ||
    page.vibe !== flow.vibe ||
    page.cursor !== flow.cursor
  ) {
    throw new Error('Mismatched Wave page');
  }
  const seen = new Set([id(current), ...queue.map(id)]);
  const accepted = [];
  for (const track of page.tracks) {
    const key = id(track);
    if (
      !key ||
      seen.has(key) ||
      excluded.has(key) ||
      track.is_disliked ||
      (flow.vibe === 'discoveries' && track.is_liked)
    )
      continue;
    seen.add(key);
    accepted.push({ ...track, vibeSessionId: flow.session_id });
  }
  flow.exhausted = page.status === 'exhausted';
  flow.cursor = page.next_cursor;
  flow.pending = null;
  return accepted;
}
