import { fetchCatalogWithCache } from './apiCache';
import { SERVER_URL } from './api';
import { getTrackId, normalizeTrack } from '../domain/trackAdapter';
import { getPrimaryArtistKey } from '../../features/catalog/recentlyListenedSelection';

export const VAULT_CACHE_KEY = 'home-vault-v1-limit-12';
export const BOT_IMPORTS_CACHE_KEY = 'home-bot-imports-v1';
export const HOME_SECTION_TTL_MS = 30 * 60 * 1000; // 30 minutes

const MAX_VAULT_PER_ARTIST = 2;

function areCreditsEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.id !== b[i]?.id || a[i]?.name !== b[i]?.name) return false;
  }
  return true;
}

export function areTrackSnapshotsEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.id === b.id &&
    a.track_id === b.track_id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.artist_id === b.artist_id &&
    a.album === b.album &&
    a.album_id === b.album_id &&
    a.coverArt === b.coverArt &&
    a.genre === b.genre &&
    a.is_liked === b.is_liked &&
    a.share_id === b.share_id &&
    a.duration === b.duration &&
    a.artists_revision === b.artists_revision &&
    a.album_artists_revision === b.album_artists_revision &&
    a.artwork_version === b.artwork_version &&
    a.version === b.version &&
    a.playlist_entry_id === b.playlist_entry_id &&
    a.stream_url === b.stream_url &&
    areCreditsEqual(a.artists, b.artists)
  );
}

export function areTrackListsEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (!areTrackSnapshotsEqual(a[i], b[i])) return false;
  }
  return true;
}

export function normalizeTrackList(rawTracks, serverUrl) {
  if (!Array.isArray(rawTracks)) return [];
  const normalized = [];
  for (let i = 0; i < rawTracks.length; i++) {
    const item = normalizeTrack(rawTracks[i], { serverUrl });
    if (item) normalized.push(item);
  }
  return normalized;
}

/**
 * Fetches tracks the user hasn't played in a while from /api/history/vault.
 * Treats HTTP 404 (server not yet updated) as non-fatal `notAvailable: true`.
 */
export async function fetchVaultTracks(options = {}) {
  const serverUrl = options.serverUrl || SERVER_URL || '';
  const limit = Math.min(50, Math.max(1, Number(options.limit) || 12));
  const endpoint = `/api/history/vault?limit=${limit}`;

  let lastRaw;
  let lastMapped;
  const mapTracks = (data) => {
    if (data === lastRaw) return lastMapped;
    lastRaw = data;
    lastMapped = normalizeTrackList(data, serverUrl);
    return lastMapped;
  };

  try {
    const result = await fetchCatalogWithCache(endpoint, {
      key: VAULT_CACHE_KEY,
      serverUrl,
      userId: options.userId,
      ttlMs: HOME_SECTION_TTL_MS,
      signal: options.signal,
      forceRefresh: Boolean(options.forceRefresh),
      validate: (data) => Array.isArray(data),
      onCachedData: (data) => {
        if (typeof options.onCachedData === 'function') {
          options.onCachedData(mapTracks(data));
        }
      },
      onFreshData: (data) => {
        if (typeof options.onFreshData === 'function') {
          options.onFreshData(mapTracks(data));
        }
      },
    });

    if (result?.error?.status === 404) {
      return { data: null, fromCache: false, isStale: false, notAvailable: true };
    }

    return {
      ...result,
      data: result?.data ? mapTracks(result.data) : null,
      notAvailable: false,
    };
  } catch (error) {
    if (error?.status === 404) {
      return { data: null, fromCache: false, isStale: false, notAvailable: true };
    }
    throw error;
  }
}

/**
 * Fetches tracks imported via the Telegram bot from /api/bot-imports.
 * Treats HTTP 404 (server not yet updated) as non-fatal `notAvailable: true`.
 */
export async function fetchBotImports(options = {}) {
  const serverUrl = options.serverUrl || SERVER_URL || '';
  const endpoint = '/api/bot-imports';

  let lastRaw;
  let lastMapped;
  const mapPayload = (payload) => {
    if (payload === lastRaw) return lastMapped;
    lastRaw = payload;
    if (!payload || typeof payload !== 'object') {
      lastMapped = { total: 0, tracks: [] };
      return lastMapped;
    }
    const tracks = normalizeTrackList(payload.tracks, serverUrl);
    const total =
      typeof payload.total === 'number' && Number.isFinite(payload.total)
        ? Math.max(payload.total, tracks.length)
        : tracks.length;
    lastMapped = { total, tracks };
    return lastMapped;
  };

  try {
    const result = await fetchCatalogWithCache(endpoint, {
      key: BOT_IMPORTS_CACHE_KEY,
      serverUrl,
      userId: options.userId,
      ttlMs: HOME_SECTION_TTL_MS,
      signal: options.signal,
      forceRefresh: Boolean(options.forceRefresh),
      validate: (data) =>
        Boolean(
          data &&
            typeof data === 'object' &&
            Array.isArray(data.tracks) &&
            typeof data.total === 'number',
        ),
      onCachedData: (data) => {
        if (typeof options.onCachedData === 'function') {
          options.onCachedData(mapPayload(data));
        }
      },
      onFreshData: (data) => {
        if (typeof options.onFreshData === 'function') {
          options.onFreshData(mapPayload(data));
        }
      },
    });

    if (result?.error?.status === 404) {
      return { data: null, fromCache: false, isStale: false, notAvailable: true };
    }

    return {
      ...result,
      data: result?.data ? mapPayload(result.data) : null,
      notAvailable: false,
    };
  } catch (error) {
    if (error?.status === 404) {
      return { data: null, fromCache: false, isStale: false, notAvailable: true };
    }
    throw error;
  }
}

/**
 * Pure client-side fallback for "from the vault" when /api/history/vault
 * is not yet available or offline without a cached response.
 * Picks older favorites and older history tracks that are not in recentTracks
 * or dislikes, with basic adjacent-artist diversity.
 */
export function selectFallbackVaultTracks({
  favorites = [],
  history = [],
  recentTracks = [],
  dislikes = null,
  limit = 12,
} = {}) {
  if (limit <= 0) return [];

  const excluded = new Set();
  if (Array.isArray(recentTracks)) {
    for (let i = 0; i < recentTracks.length; i++) {
      const id = getTrackId(recentTracks[i]);
      if (id !== null) excluded.add(String(id));
    }
  }
  if (dislikes && typeof dislikes[Symbol.iterator] === 'function') {
    for (const id of dislikes) {
      if (id != null) excluded.add(String(id));
    }
  }

  // Prefer older favorites first (favorites API returns newest first, so scan backwards),
  // followed by the oldest entries in listening history.
  const seen = new Set();
  const candidates = [];
  const collectReversed = (list) => {
    if (!Array.isArray(list)) return;
    for (let i = list.length - 1; i >= 0; i--) {
      const track = list[i];
      const id = getTrackId(track);
      if (id === null) continue;
      const key = String(id);
      if (excluded.has(key) || seen.has(key)) continue;
      seen.add(key);
      candidates.push({
        track,
        artistKey: getPrimaryArtistKey(track),
      });
    }
  };
  collectReversed(favorites);
  collectReversed(history);

  const count = candidates.length;
  if (count === 0) return [];

  const targetCount = Math.min(limit, count);
  const picked = new Uint8Array(count);
  const selected = [];
  const artistCounts = Object.create(null);
  let prevArtist = null;

  while (selected.length < targetCount) {
    let bestIdx = -1;
    let bestPriority = -1;

    for (let i = 0; i < count; i++) {
      if (picked[i]) continue;
      const item = candidates[i];
      const underCap =
        !item.artistKey ||
        (artistCounts[item.artistKey] || 0) < MAX_VAULT_PER_ARTIST;
      const diffArtist =
        !prevArtist || !item.artistKey || item.artistKey !== prevArtist;
      const priority = (underCap ? 2 : 0) + (diffArtist ? 1 : 0);

      if (priority > bestPriority) {
        bestPriority = priority;
        bestIdx = i;
        if (priority === 3) break;
      }
    }

    if (bestIdx === -1) break;
    picked[bestIdx] = 1;
    const chosen = candidates[bestIdx];
    selected.push(chosen.track);
    prevArtist = chosen.artistKey;
    if (chosen.artistKey) {
      artistCounts[chosen.artistKey] =
        (artistCounts[chosen.artistKey] || 0) + 1;
    }
  }

  return selected;
}
