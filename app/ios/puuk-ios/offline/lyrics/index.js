import { getCurrentNetworkPolicy } from '../../utils/networkPolicy';
import { startMediaSync } from '../mediaSync';
import {
  authFetch, addSessionListener, getAuthSessionGeneration,
} from '../../shared/api/api';
import { boundedMediaOperation } from '../../shared/api/media';
import {
  getOfflineSession, isOfflineSessionCurrent, readMediaKey, readLyrics,
  saveLyricsResult, subscribeOfflineIndex,
} from '../index';
import { createLyricsProvider } from './provider';

const trackPath = trackId => `/api/tracks/${encodeURIComponent(trackId)}`;

function fetchJson(endpoint, signal, options) {
  return boundedMediaOperation(async requestSignal => {
    const response = await authFetch(endpoint, { ...options, signal: requestSignal });
    if (!response || response.ok === false ||
        (response.status != null && (response.status < 200 || response.status >= 300))) {
      throw new Error('Lyrics API request failed');
    }
    return response.json();
  }, { signal, timeout: options.timeout });
}

const provider = createLyricsProvider({
  readMediaKey, readLyrics, saveLyricsResult, isOfflineSessionCurrent,
  getAuthGeneration: getAuthSessionGeneration,
  isOnline: () => getCurrentNetworkPolicy()?.isConnected !== false,
  fetchLyrics: (trackId, signal) => fetchJson(`${trackPath(trackId)}/lyrics`, signal, {
    retry: 0, timeout: 10000,
  }),
  fetchContentVersion: async (trackId, signal) => {
    const track = await fetchJson(`${trackPath(trackId)}?credits_only=true`, signal, {
      retry: 0, timeout: 3000, cache: 'no-store',
    });
    return track?.content_version;
  },
});

export const { refreshLyrics, readSelectedLyrics } = provider;
export {
  getOfflineSession, isOfflineSessionCurrent, subscribeOfflineIndex,
  getAuthSessionGeneration, addSessionListener,
};

export const startLyricsSync = () => startMediaSync(refreshLyrics, { lyrics: true });
