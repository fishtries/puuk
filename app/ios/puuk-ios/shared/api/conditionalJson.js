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
let sequence = 0;

export function clearFavoritesResponse({ serverUrl, userId } = {}) {
  // A targeted catalog clear may belong to a different server or account.
  const profile = activeProfile();
  if (profile && serverUrl && profile.origin !== serverUrl) return;
  if (profile && userId != null && profile.userId !== String(userId).trim()) return;
  sequence++;
  favorites = null;
}

addSessionListener?.(() => clearFavoritesResponse());

export async function fetchFavorites(owner, options, endpoint = FAVORITES) {
  const profile = activeProfile();
  if (profile && (owner.origin !== profile.origin || String(owner.userId) !== profile.userId)) {
    throw Object.assign(new Error('Favorites owner changed'), { name: 'AbortError' });
  }
  const previous = favorites;
  const request = ++sequence;
  const { response, validator, notModified } = await fetchConditionalJson(
    endpoint, options, previous?.validator,
  );
  if (notModified) {
    assertCurrent(validator, options?.signal);
    return JSON.parse(previous.text);
  }
  if (request === sequence) favorites = null;
  if (!response.ok) {
    throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
  }
  const text = validator ? await response.text() : null;
  const tracks = validator ? JSON.parse(text) : await response.json();
  assertCurrent(profile, options?.signal);
  if (validator && request === sequence && Array.isArray(tracks) && text.length <= MAX_FAVORITES_CHARS) {
    favorites = { validator, text };
  }
  return tracks;
}
