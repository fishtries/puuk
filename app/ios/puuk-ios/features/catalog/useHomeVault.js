import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AppState, DeviceEventEmitter } from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { SERVER_URL, addAuthListener, getCachedUser } from '../../shared/api/api';
import { areTrackIdsEqual, getTrackId } from '../../shared/domain/trackAdapter';
import {
  areTrackListsEqual,
  fetchVaultTracks,
  selectFallbackVaultTracks,
} from '../../shared/api/homeSections';

const VAULT_LIMIT = 12;
const EMPTY_TRACKS = [];
const extractUserId = (user) => (user ? (user.id ?? user.user_id ?? user) : null);

function areSameTrackRefs(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Loads "from the vault" tracks from /api/history/vault with SWR caching,
 * falling back cleanly to older favorites + history when the endpoint is
 * unavailable or empty.
 */
export function useHomeVault({
  currentUser: propUser,
  serverUrl: propServerUrl,
  recentlyListenedTracks = EMPTY_TRACKS,
  history = EMPTY_TRACKS,
  favorites = EMPTY_TRACKS,
  dislikes = null,
  isFocused: propFocused,
} = {}) {
  const serverUrl = propServerUrl || SERVER_URL || '';

  let navFocused = true;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    navFocused = useIsFocused();
  } catch {
    navFocused = true;
  }
  const isFocused =
    propFocused !== undefined ? Boolean(propFocused) : Boolean(navFocused);

  const [userId, setUserId] = useState(() =>
    extractUserId(propUser !== undefined ? propUser : getCachedUser()),
  );
  useEffect(() => {
    if (propUser !== undefined) setUserId(extractUserId(propUser));
  }, [propUser]);

  useEffect(() => addAuthListener((user) => setUserId(extractUserId(user))), []);

  const [serverTracks, setServerTracks] = useState(null);
  const updateServerTracks = useCallback((next) => {
    setServerTracks((prev) => {
      if (next === null) return prev === null ? prev : null;
      return areTrackListsEqual(prev, next) ? prev : next;
    });
  }, []);
  const [isLoading, setIsLoading] = useState(false);

  const abortRef = useRef(null);
  const prevNamespaceRef = useRef(null);
  const prevFocusedRef = useRef(isFocused);
  const hasServerTracksRef = useRef(false);
  hasServerTracksRef.current = Array.isArray(serverTracks) && serverTracks.length > 0;

  const loadData = useCallback(
    async (forceRefresh = false) => {
      if (!userId) {
        updateServerTracks(null);
        setIsLoading(false);
        return;
      }

      if (abortRef.current) abortRef.current.abort();
      const controller = new AbortController();
      abortRef.current = controller;

      if (!hasServerTracksRef.current) setIsLoading(true);

      try {
        const res = await fetchVaultTracks({
          userId,
          serverUrl,
          limit: VAULT_LIMIT,
          signal: controller.signal,
          forceRefresh,
          onCachedData: (list) => {
            if (controller.signal.aborted) return;
            if (Array.isArray(list) && list.length > 0) {
              updateServerTracks(list);
              setIsLoading(false);
            }
          },
          onFreshData: (list) => {
            if (controller.signal.aborted) return;
            updateServerTracks(list);
            setIsLoading(false);
          },
        });
        if (controller.signal.aborted) return;
        if (res.notAvailable) {
          updateServerTracks(null);
        } else if (Array.isArray(res.data)) {
          updateServerTracks(res.data);
        }
      } catch (err) {
        if (err?.name === 'AbortError') return;
      } finally {
        if (!controller.signal.aborted) setIsLoading(false);
      }
    },
    [userId, serverUrl, updateServerTracks],
  );

  useEffect(() => {
    const namespace = userId ? `${serverUrl}__${userId}` : null;
    if (prevNamespaceRef.current !== namespace) {
      if (abortRef.current) abortRef.current.abort();
      updateServerTracks(null);
      prevNamespaceRef.current = namespace;
      if (!userId) {
        setIsLoading(false);
        return;
      }
      if (isFocused) loadData();
    }
  }, [userId, serverUrl, isFocused, loadData, updateServerTracks]);

  useEffect(() => {
    const wasFocused = prevFocusedRef.current;
    prevFocusedRef.current = isFocused;
    if (isFocused && !wasFocused && userId) loadData();
  }, [isFocused, userId, loadData]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && isFocused && userId) loadData();
    });
    return () => sub?.remove?.();
  }, [isFocused, userId, loadData]);

  useEffect(() => {
    const subUpdated = DeviceEventEmitter.addListener('PUUK_TRACK_UPDATED', (updated) => {
      if (getTrackId(updated) === null) return;
      setServerTracks((prev) => {
        if (!Array.isArray(prev) || !prev.some((t) => areTrackIdsEqual(t, updated))) {
          return prev;
        }
        return prev.map((t) => (areTrackIdsEqual(t, updated) ? { ...t, ...updated } : t));
      });
    });
    const subDeleted = DeviceEventEmitter.addListener('PUUK_TRACK_DELETED', (payload) => {
      const deletedId = getTrackId(payload);
      if (deletedId === null) return;
      setServerTracks((prev) => {
        if (!Array.isArray(prev) || !prev.some((t) => areTrackIdsEqual(t, deletedId))) {
          return prev;
        }
        return prev.filter((t) => !areTrackIdsEqual(t, deletedId));
      });
    });
    return () => {
      subUpdated.remove();
      subDeleted.remove();
    };
  }, []);

  useEffect(() => () => abortRef.current?.abort(), []);

  const prevTracksRef = useRef(EMPTY_TRACKS);
  const tracks = useMemo(() => {
    let next;
    if (Array.isArray(serverTracks) && serverTracks.length > 0) {
      const excluded = new Set();
      for (let i = 0; i < recentlyListenedTracks.length; i++) {
        const id = getTrackId(recentlyListenedTracks[i]);
        if (id !== null) excluded.add(String(id));
      }
      if (dislikes && typeof dislikes[Symbol.iterator] === 'function') {
        for (const id of dislikes) {
          if (id != null) excluded.add(String(id));
        }
      }

      const filtered = [];
      for (let i = 0; i < serverTracks.length && filtered.length < VAULT_LIMIT; i++) {
        const track = serverTracks[i];
        const id = getTrackId(track);
        if (id !== null && !excluded.has(String(id))) {
          filtered.push(track);
        }
      }
      if (filtered.length > 0) {
        next = filtered;
      }
    }

    if (!next) {
      next = selectFallbackVaultTracks({
        favorites,
        history,
        recentTracks: recentlyListenedTracks,
        dislikes,
        limit: VAULT_LIMIT,
      });
    }

    if (areSameTrackRefs(prevTracksRef.current, next)) {
      return prevTracksRef.current;
    }
    prevTracksRef.current = next;
    return next;
  }, [serverTracks, recentlyListenedTracks, history, favorites, dislikes]);

  const refresh = useCallback(() => loadData(true), [loadData]);

  return {
    tracks,
    isLoading: isLoading && tracks.length === 0,
    refresh,
  };
}
