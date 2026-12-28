import { authFetch, getAuthSessionGeneration, SERVER_URL } from './api';
import { normalizeTrack } from '../domain/trackAdapter';

function invalidPage() {
  return Object.assign(new Error('Invalid wave page'), { status: 409 });
}

// A response for the wrong session, mode or predecessor must never move the
// playhead, even if every track in it happens to be valid.
export async function getVibePage(body, signal) {
  const generation = getAuthSessionGeneration();
  const response = await authFetch('/api/wave/v2/page', {
    method: 'POST',
    body,
    signal,
    timeout: 7500,
    retry: 0,
  });
  if (!response.ok) {
    throw Object.assign(new Error('Wave HTTP ' + response.status), {
      status: response.status,
    });
  }
  const page = await response.json();
  if (signal?.aborted || generation !== getAuthSessionGeneration()) {
    throw Object.assign(new Error('Wave session changed'), {
      name: 'AbortError',
    });
  }
  if (
    page?.session_id !== body.session_id ||
    page.request_id !== body.request_id ||
    page.vibe !== body.vibe ||
    page.artist_id !== (body.artist_id ?? null) ||
    page.cursor !== (body.cursor ?? null) ||
    !Array.isArray(page.tracks) ||
    page.tracks.length > body.limit
  )
    throw invalidPage();
  if (page.status === 'exhausted') {
    if (page.next_cursor !== null || page.tracks.length) throw invalidPage();
    return page;
  }
  if (
    page.status !== 'ready' ||
    !page.tracks.length ||
    typeof page.next_cursor !== 'string' ||
    !page.next_cursor.trim() ||
    page.next_cursor.length > 128 ||
    page.next_cursor === page.cursor
  )
    throw invalidPage();
  const seen = new Set([
    body.current_id,
    ...body.queued_ids,
    ...body.exclude_ids,
  ]);
  const tracks = page.tracks.map((row) => {
    const track = normalizeTrack(row, { serverUrl: SERVER_URL });
    if (
      !track ||
      typeof track.id !== 'string' ||
      seen.has(track.id) ||
      track.audio_unavailable ||
      track.wave_trace?.source !== body.vibe
    )
      throw invalidPage();
    seen.add(track.id);
    return track;
  });
  return { ...page, tracks };
}
