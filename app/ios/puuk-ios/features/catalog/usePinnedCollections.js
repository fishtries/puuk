import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { SERVER_URL, addAuthListener, getCachedUser } from '../../shared/api/api';
import { fetchCatalogWithCache, DEFAULT_TTL_MS } from '../../shared/api/apiCache';
import {
  FAVORITES_COLLECTION,
  getOfflineSession,
  isOfflineSessionCurrent,
  readCollection,
} from '../../offline';
import { overlayFavorites } from '../../offline/collections/runtime';
import { getRatingOverlay } from '../../offline/outbox/runtime';
import useDownloaded from '../downloads/useDownloaded';
import { useLibraryListening } from '../library/LibraryListeningContext';
import {
  areTrackListsEqual,
  fetchBotImports,
  normalizeTrackList,
} from '../../shared/api/homeSections';

const EMPTY_TRACKS = [];
const EMPTY_BOT_IMPORTS = { total: 0, tracks: EMPTY_TRACKS };
const extractUserId = (user) => (user ? (user.id ?? user.user_id ?? user) : null);

/**
 * Provides live counts and track lists for the Home "pinned" shelf:
 * favorites, offline downloads, and Telegram bot imports.
 */
export function usePinnedCollections({
  currentUser: propUser,
  moodRatings = null,
  isVisible = true,
  serverUrl: propServerUrl,
} = {}) {
  const serverUrl = propServerUrl || SERVER_URL || '';
  const libraryContext = useLibraryListening();
  const libraryFavorites = libraryContext?.favorites;

  let navFocused = true;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    navFocused = useIsFocused();
  } catch {
    navFocused = true;
  }

  const [userId, setUserId] = useState(() =>
    extractUserId(propUser !== undefined ? propUser : getCachedUser()),
  );
  useEffect(() => {
    if (propUser !== undefined) setUserId(extractUserId(propUser));
  }, [propUser]);
  useEffect(() => addAuthListener((user) => setUserId(extractUserId(user))), []);

  // 1. Offline ready track count (same unique-ready calculation as LibraryScreen)
  const downloads = useDownloaded(Boolean(isVisible && userId), {
    includeStorageStatus: false,
  });
  const offlineCount = useMemo(() => {
    if (!downloads?.collections) return 0;
    const ready = new Set();
    for (const { progress } of downloads.collections) {
      for (const entry of progress?.tracks || []) {
        if (entry?.state === 'ready' && entry.trackId != null) {
          ready.add(String(entry.trackId));
        }
      }
    }
    return ready.size;
  }, [downloads]);

  // 2. Favorite tracks (used for vault fallback + count when moodRatings.favorites isn't ready yet)
  const [loadedFavorites, setLoadedFavorites] = useState(EMPTY_TRACKS);
  const updateLoadedFavorites = useCallback((next) => {
    setLoadedFavorites((prev) => (areTrackListsEqual(prev, next) ? prev : next));
  }, []);
  const favAbortRef = useRef(null);

  useEffect(() => {
    if (!userId) {
      updateLoadedFavorites(EMPTY_TRACKS);
      return;
    }
    let alive = true;
    if (favAbortRef.current) favAbortRef.current.abort();
    const controller = new AbortController();
    favAbortRef.current = controller;

    (async () => {
      const session = getOfflineSession();
      if (session && isOfflineSessionCurrent(session)) {
        try {
          const snapshot = await readCollection(session, FAVORITES_COLLECTION);
          if (alive && !controller.signal.aborted && snapshot?.tracks) {
            const overlaid = overlayFavorites(
              snapshot.tracks,
              await getRatingOverlay(session),
            );
            if (alive && !controller.signal.aborted) {
              updateLoadedFavorites(normalizeTrackList(overlaid, serverUrl));
            }
          }
        } catch {}
      }

      try {
        await fetchCatalogWithCache('/api/favorites', {
          key: 'favorites',
          userId,
          serverUrl,
          ttlMs: DEFAULT_TTL_MS.favorites,
          signal: controller.signal,
          validate: (data) => Array.isArray(data),
          onData: (data) => {
            if (!alive || controller.signal.aborted) return;
            updateLoadedFavorites(normalizeTrackList(data, serverUrl));
          },
        });
      } catch {}
    })();

    return () => {
      alive = false;
      controller.abort();
    };
  }, [userId, serverUrl, updateLoadedFavorites]);

  const favoriteTracks = useMemo(() => {
    if (Array.isArray(libraryFavorites) && libraryFavorites.length > 0) {
      return libraryFavorites;
    }
    return loadedFavorites;
  }, [libraryFavorites, loadedFavorites]);

  const favoritesCount = useMemo(() => {
    if (moodRatings?.favorites instanceof Set) {
      return moodRatings.favorites.size;
    }
    return favoriteTracks.length;
  }, [moodRatings?.favorites, favoriteTracks]);

  // 3. Bot imports (server endpoint /api/bot-imports with graceful 404 fallback)
  const [botImports, setBotImports] = useState(EMPTY_BOT_IMPORTS);
  const updateBotImports = useCallback((next) => {
    setBotImports((prev) =>
      prev.total === next.total && areTrackListsEqual(prev.tracks, next.tracks)
        ? prev
        : next,
    );
  }, []);
  const importsAbortRef = useRef(null);
  const prevFocusedRef = useRef(navFocused);
  const prevNamespaceRef = useRef(null);

  const loadBotImports = useCallback(
    async (forceRefresh = false) => {
      if (!userId) {
        updateBotImports(EMPTY_BOT_IMPORTS);
        return;
      }
      if (importsAbortRef.current) importsAbortRef.current.abort();
      const controller = new AbortController();
      importsAbortRef.current = controller;

      try {
        const res = await fetchBotImports({
          userId,
          serverUrl,
          signal: controller.signal,
          forceRefresh,
          onCachedData: (payload) => {
            if (!controller.signal.aborted && payload) updateBotImports(payload);
          },
          onFreshData: (payload) => {
            if (!controller.signal.aborted && payload) updateBotImports(payload);
          },
        });
        if (controller.signal.aborted) return;
        if (res.data) {
          updateBotImports(res.data);
        }
      } catch {}
    },
    [userId, serverUrl, updateBotImports],
  );

  useEffect(() => {
    const namespace = userId ? `${serverUrl}__${userId}` : null;
    if (prevNamespaceRef.current !== namespace) {
      if (importsAbortRef.current) importsAbortRef.current.abort();
      updateBotImports(EMPTY_BOT_IMPORTS);
      prevNamespaceRef.current = namespace;
      if (userId && navFocused) loadBotImports();
    }
  }, [userId, serverUrl, navFocused, loadBotImports, updateBotImports]);

  useEffect(() => {
    const wasFocused = prevFocusedRef.current;
    prevFocusedRef.current = navFocused;
    if (navFocused && !wasFocused && userId) loadBotImports();
  }, [navFocused, userId, loadBotImports]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && navFocused && userId) loadBotImports();
    });
    return () => sub?.remove?.();
  }, [navFocused, userId, loadBotImports]);

  useEffect(() => () => importsAbortRef.current?.abort(), []);

  const refreshBotImports = useCallback(
    () => loadBotImports(true),
    [loadBotImports],
  );

  return {
    favoritesCount,
    favoriteTracks,
    offlineCount,
    botImportsCount: botImports.total,
    botImportTracks: botImports.tracks,
    refreshBotImports,
  };
}
