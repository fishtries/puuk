import {
  SERVER_URL,
  addSessionListener,
  authFetch,
  getAuthSessionGeneration,
  getCachedUser,
} from './api';

const FAVORITES = '/api/favorites';
const COLLECTION_TAG = /^W\/"[a-f0-9]{64}"$/;

function activeProfile() {
  const generation = getAuthSessionGeneration?.();
  const userId = getCachedUser?.()?.id;
  if (generation == null || userId == null || !SERVER_URL) return null;
  return { origin: SERVER_URL, generation, userId: String(userId) };
}

function sameProfile(a, b) {
  return a.origin === b?.origin && a.generation === b.generation && a.userId === b.userId;
}

function assertCurrent(profile, signal) {
  if (signal?.aborted || (profile && !sameProfile(profile, activeProfile()))) {
    throw Object.assign(new Error('Collection request cancelled'), { name: 'AbortError' });
  }
}

// Each caller owns the representation. A validator alone can never supply data.
export async function fetchConditionalJson(endpoint, options, previous = null) {
  const profile = activeProfile();
  const plain = async () => ({
    response: await authFetch(endpoint, options), validator: null, notModified: false,
  });
  if (!profile) return plain();

  const url = endpoint.startsWith('/') ? SERVER_URL + endpoint : endpoint;
  const prior = previous?.url === url && sameProfile(profile, previous) &&
    COLLECTION_TAG.test(previous.etag) ? previous : null;
  const response = await authFetch(endpoint, {
    ...options,
    headers: {
      ...options?.headers,
      // whatwg-fetch rewrites the URL on cache: 'no-store', changing the tag.
      'Cache-Control': 'no-cache',
      'X-Puuk-Revalidate': '1',
      ...(prior && { 'If-None-Match': prior.etag }),
    },
  });
  const etag = response.headers?.get?.('ETag');
  if (response.status === 304) {
    assertCurrent(profile, options?.signal);
    // A proxy or an older server may return a 304 we cannot associate with a body.
    if (!prior || etag !== prior.etag) return plain();
    return { response, validator: prior, notModified: true };
  }
  const validator = response.status === 200 && COLLECTION_TAG.test(etag)
    ? { ...profile, url, etag } : null;
  return { response, validator, notModified: false };
}

// Keep at most one bounded wire snapshot. Parsing it afresh isolates consumers
// that normalize tracks, apply local ratings or mutate the catalog cache.
const MAX_FAVORITES_CHARS = 2 * 1024 * 1024;
let favorites;
let pendingRatings;
let sequence = 0;
let clearGeneration = 0;
// A new request owns the next ETag, but a failed background refresh must
// not discard a useful response from Home on an otherwise empty device.
let minimumPreview = 0;

export function clearFavoritesResponse({ serverUrl, userId } = {}) {
  // A targeted catalog clear may belong to a different server or account.
  const profile = activeProfile();
  if (profile && serverUrl && profile.origin !== serverUrl) return;
  if (profile && userId != null && profile.userId !== String(userId).trim()) return;
  minimumPreview = ++sequence;
  clearGeneration++;
  favorites = null;
  pendingRatings = null;
}

addSessionListener?.(() => clearFavoritesResponse());

async function readFavorites(endpoint, options, profile, request, share) {
  const previous = favorites;
  // A 304 without its matching body retries through the unconditional path.
  // Require revalidation for that GET and for requests without a profile.
  const { response, validator, notModified } = await fetchConditionalJson(
    endpoint, { ...options, headers: { ...options?.headers, 'Cache-Control': 'no-cache' } },
    previous?.validator,
  );
  if (notModified) {
    assertCurrent(validator, options?.signal);
    minimumPreview = Math.max(minimumPreview, request);
    // A playback receipt often needs only the identity of an already
    // validated array. Decode once, on demand, independently for each read.
    let tracks;
    return {
      key: previous.key,
      text: previous.text,
      get tracks() { return tracks ??= JSON.parse(previous.text); },
    };
  }
  if (request === sequence) favorites = null;
  if (!response.ok) {
    if (response.status === 401) minimumPreview = Math.max(minimumPreview, request);
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  }
  const text = validator || (share && typeof response.text === 'function') ? await response.text() : null;
  const tracks = text === null ? await response.json() : JSON.parse(text);
  assertCurrent(profile, options?.signal);
  if (Array.isArray(tracks)) {
    minimumPreview = Math.max(minimumPreview, request);
    if (validator && request === sequence && text.length <= MAX_FAVORITES_CHARS) {
      favorites = { validator, text, key: {} };
      return { key: favorites.key, tracks, text };
    }
  }
  return { tracks, text };
}

// Home can leave without cancelling a rating refresh. If the refresh itself
// stops, the still-visible shelf can retry with its own signal and policy.
async function waitForRatings(pending, signal) {
  let cancel;
  const aborted = new Promise(resolve => { cancel = () => resolve(null); });
  signal?.addEventListener('abort', cancel, { once: true });
  pending.signal?.addEventListener('abort', cancel, { once: true });
  try {
    const result = await Promise.race([pending.promise, aborted]);
    return result?.text ?? null;
  } catch (error) {
    if (error?.status === 401) throw error;
    return null;
  } finally {
    signal?.removeEventListener('abort', cancel);
    pending.signal?.removeEventListener('abort', cancel);
  }
}

function assertPreviewCurrent(profile, signal, request) {
  assertCurrent(profile, signal);
  if (request < minimumPreview) {
    throw Object.assign(new Error('Favorites refresh superseded'), { name: 'AbortError' });
  }
}

function checkedProfile(owner) {
  const profile = activeProfile();
  if (profile && (owner.origin !== profile.origin || String(owner.userId) !== profile.userId)) {
    throw Object.assign(new Error('Favorites owner changed'), { name: 'AbortError' });
  }
  return profile;
}

// The preview can be superseded after the GET, while its catalog file is
// being written. Keep the same revision guard through the final publication.
export async function fetchFavoritesPreview(owner, options) {
  const profile = checkedProfile(owner);
  const signal = options?.signal;
  assertCurrent(profile, signal);
  const pending = pendingRatings;
  let request;
  let tracks;
  if (pending && !pending.signal?.aborted &&
      pending.request === sequence && sameProfile(pending.profile, profile)) {
    const text = await waitForRatings(pending, signal);
    assertPreviewCurrent(profile, signal, pending.request);
    if (text !== null) {
      request = pending.request;
      tracks = JSON.parse(text);
    }
  }
  if (request == null) {
    request = ++sequence;
    tracks = (await readFavorites(FAVORITES, options, profile, request, false)).tracks;
    assertPreviewCurrent(profile, signal, request);
  }
  return {
    tracks,
    isCurrent: () => request >= minimumPreview && !signal?.aborted &&
      (!profile || sameProfile(profile, activeProfile())),
  };
}

async function requestFavorites(owner, options, endpoint, purpose) {
  const profile = checkedProfile(owner);
  const signal = options?.signal;
  assertCurrent(profile, signal);
  // Only the outbox can provide a shared read. It always starts a fresh GET
  // after draining mutations, even if an earlier preview is still loading.
  const share = purpose === 'outbox' && profile && endpoint === profile.origin + FAVORITES;
  const request = ++sequence;
  const promise = readFavorites(endpoint, options, profile, request, share);
  if (share) pendingRatings = { request, profile, signal, promise };
  try {
    return await promise;
  } finally {
    if (pendingRatings?.request === request) pendingRatings = null;
  }
}

export async function fetchFavorites(owner, options, endpoint = FAVORITES, purpose) {
  return (await requestFavorites(owner, options, endpoint, purpose)).tracks;
}

// The key identifies one retained body, never an ETag or an account. A new
// 200 always has a new identity, even if its validator was reused.
export async function fetchOutboxFavorites(owner, options) {
  const generation = clearGeneration;
  const isCurrent = () => generation === clearGeneration;
  const body = await requestFavorites(owner, options, owner.origin + FAVORITES, 'outbox');
  // A preview can share the pending wire data. Keep unbounded text out of
  // the receipt returned to the collection and its listeners.
  return body.key
    ? { key: body.key, isCurrent, get tracks() { return body.tracks; } }
    : { isCurrent, tracks: body.tracks };
}
