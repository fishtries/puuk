import { useTranslation } from '../shared/localization/useLanguage';
import { saveRatingWithFeedback, showRatingError } from '../features/downloads/ratingFeedback';
import { nativeEQ } from '../features/equalizer/equalizer';
import { normalizeStreamUrl } from '../utils/streamUrl';
import { AppState, DeviceEventEmitter } from 'react-native';
import defaultAudioCache from '../utils/audioCache';
import defaultPreloadScheduler from '../utils/preloadScheduler';
import { boundedMediaOperation, mediaDelivery } from '../shared/api/media';
import {
  LOCAL_WAVE_BATCH_SIZE,
  readVibeExclusions,
  readWaveQueue,
  saveWaveQueue,
  selectLocalWaveTracks,
  setWavePlaybackMode,
  waveTrackDuration,
} from '../offline/wave';
import { readMediaKey, readPlayableIds } from '../offline';
import { DEFAULT_WAVE_RESERVE_MINUTES } from '../offline/policy';
import { getCurrentNetworkPolicy, getNetworkPolicy, subscribeNetworkPolicy } from '../utils/networkPolicy';
import { useState, useCallback, useRef, useEffect, useMemo } from 'react';
import {
  useAudioPlayer,
  setAudioModeAsync,
} from 'expo-audio';
import { usePlaybackState, getPlaybackSnapshot } from './playbackStatus';
import {
  authFetch,
  addSessionListener,
  SERVER_URL,
  getAuthHeaders,
  getCachedAuthHeaders,
  getCachedUser,
  addAuthListener,
  getSavedUser,
} from '../shared/api/api';
import {
  getOfflineSession,
  isOfflineSessionCurrent,
  subscribeOfflineIndex,
} from '../offline/session';
import {
  getRatingOverlay,
  getLocalDislikeIds,
  overlayDislikeIds,
  overlayFavoriteIds,
  startOutboxSync,
} from '../offline/outbox/runtime';
import {
  completePlayback,
  createPlaybackEpisode,
  observePlayback,
} from '../offline/outbox/playbackEpisode';
import { recordPlayStart } from '../shared/api/artists';
import { WaveSearch } from '../shared/domain/waveSearch';
import {
  queueKey,
  carryQueueIdentity,
  shuffledTracks,
} from '../utils/queueIdentity';
import { subscribeArtistCreditsUpdated } from '../shared/domain/artistCreditEvents';
import defaultPlaybackCoordinator from '../utils/playbackCoordinator';
import { getGenrePage } from '../shared/api/genreMixes';
import { getVibePage } from '../shared/api/vibePage';
import {
  acceptVibePage,
  createVibeSession,
  isVibeTrack,
  prepareVibeRequest,
  recordVibeEvent,
  vibeExclusions,
} from '../utils/vibeSession';
import { createGenrePass, readGenreBatch } from '../utils/genreMixPass';
import { normalizeReverbMix } from '../utils/reverb';
import useReverbSettings from './useReverbSettings';
import { normalizePlaybackRate } from '../utils/playbackSpeed';
import {
  clearSavedLastTrack,
  getSettings,
  addSettingsListener,
} from '../shared/storage/settings';
import {
  applyTrackNormalization,
  computeEffectivePlayerVolume,
  computeTrackNormalizationGainDb,
} from '../utils/loudnessNormalization';
import {
  getTrackId,
  areTrackIdsEqual,
  normalizeTrack,
} from '../shared/domain/trackAdapter';

/**
 * Единое DTO трека для плеера: сохраняет все дополнительные поля,
 * нормализует канонический id и алиас track_id, задаёт дефолты плеера.
 */
export function normalizeTrackDto(source) {
  const normalized = normalizeTrack(source, { serverUrl: SERVER_URL });
  if (!normalized) return null;
  return {
    bpm: 0,
    duration: 0,
    normalization_gain_db: null,
    loudness_status: 'pending',
    loudness_lufs: null,
    true_peak_db: null,
    ...normalized,
    stream_url: normalizeStreamUrl(normalized),
    artist: source?.artist || 'My Wave',
    is_liked: !!source?.is_liked,
  };
}

// Паритет с backend MAX_EXCLUDE_IDS: длиннее список клиент не передает.
const MAX_EXCLUDE_IDS = 100;
// Ограничение будущего буфера волны и истории сессии.
const MAX_QUEUE_BUFFER = 400;
const PLAYBACK_ERROR_CODES = new Set([
  'abort',
  'auth',
  'auth_error',
  'invalid_ticket',
  'invalid_url',
  'local_cache_error',
  'network',
  'network_timeout',
  'not_found',
  'play_error',
  'remote_replace_error',
  'ticket_error',
  'timeout',
]);
const WAVE_RETRY_DELAY = 30_000;
const WAVE_REQUEST = { retry: 0, timeout: 3500 };
const WAVE_RESERVE_DELAY_MS = 120;
const WAVE_MEDIA_DELAY_MS = 650;
const MAX_HISTORY = 50;
let selectionSequence = 0;

const requestWave = (url, signal) => boundedMediaOperation(async requestSignal => {
  const response = await authFetch(url, { ...WAVE_REQUEST, signal: requestSignal });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}, { signal, timeout: WAVE_REQUEST.timeout });

async function readyReserveBeforeResponse(response, session, history, probes) {
  if (!session) return null;
  // Start ranking on disk in parallel with the request. On a healthy link,
  // give a fast server start a short window to supply a new opening.
  let timer;
  const grace = new Promise(resolve => { timer = setTimeout(resolve, WAVE_RESERVE_DELAY_MS); });
  const local = selectLocalWaveTracks(session, { history, ...(probes.length && { probes }) })
    .then(ready => ready?.tracks.length ? ready : null, () => null);
  const remote = response.then(data => data?.length ? null : local);
  try {
    return await Promise.race([remote, Promise.all([local, grace]).then(([ready]) => ready ?? remote)]);
  } finally {
    clearTimeout(timer);
  }
}

function sameTrackOrder(previous, next) {
  return previous === next || (previous.length === next.length && next.every(
    (track, index) => track === previous[index] || getTrackId(track) === getTrackId(previous[index]),
  ));
}

// Keep the prepared list (and its consumers) untouched if no tracks changed.
function mapChangedTracks(tracks, update) {
  let result = tracks;
  tracks.forEach((track, index) => {
    const updated = update(track);
    if (updated === track) return;
    if (result === tracks) result = tracks.slice();
    result[index] = updated;
  });
  return result;
}

// Keep manual edits in place. A run of newly available playlist positions
// belongs immediately before its next surviving entry, or at the very end.
function insertPlaylistPositions(tracks, before, tail) {
  const pending = new Map(before);
  const result = [];
  for (const track of tracks) {
    const id = track.playlist_entry_id;
    const group = pending.get(id);
    if (group) {
      for (const item of group) result.push(item);
      pending.delete(id);
    }
    result.push(track);
  }
  for (const item of tail) result.push(item);
  return result.length === tracks.length ? tracks : result;
}

function capIds(ids, limit = MAX_EXCLUDE_IDS) {
  const valid = (ids || []).map(getTrackId).filter((id) => id !== null);
  const unique = [...new Set(valid.map((id) => String(id).trim()))];
  return unique.length > limit ? unique.slice(unique.length - limit) : unique;
}

async function playableOfflineEntries(tracks, session) {
  if (!session || !tracks?.length) return [];
  try {
    const ids = tracks.map(getTrackId);
    const ready = await readPlayableIds(session, ids, undefined, { queue: true });
    return tracks.filter((_, i) => ids[i] !== null && ready.has(String(ids[i])));
  } catch {
    // A single unreadable file must not discard the rest of the queue.
    const rows = await Promise.all(tracks.map(async track => {
      try {
        return await readMediaKey(session, getTrackId(track)) ? track : null;
      } catch {
        return null;
      }
    }));
    return rows.filter(Boolean);
  }
}

/** URL /api/wave/queue с повторяющимися query-параметрами исключений. */
function buildWaveQueueUrl(trackId, { excludeIds = [], queuedIds = [], limit = 50, mode, previousTrackId,
  probes = [], preview = false } = {}) {
  const params = new URLSearchParams({ limit: String(limit) });
  params.set('explain', 'true');
  if (mode) params.append('mode', mode);
  if (preview) params.append('preview', 'true');
  for (const id of probes) params.append('probe_track_ids', id);
  if (previousTrackId != null) params.append('previous_track_id', String(previousTrackId));
  const canonicalId = getTrackId(trackId);
  if (canonicalId !== null) {
    params.append('current_track_id', String(canonicalId));
  }
  const heard = new Set(probes);
  const recent = capIds(excludeIds).filter(id => !heard.has(id));
  for (const id of recent.slice(Math.max(0, recent.length + heard.size - MAX_EXCLUDE_IDS)))
    params.append('exclude_track_ids', id);
  for (const id of capIds(queuedIds))
    if (!heard.has(id)) params.append('queued_track_ids', id);
  return `/api/wave/queue?${params.toString()}`;
}

/** Слияние пачки рекомендаций с буфером без дублей. */
function mergeUniqueQueue(existing, incoming, maxBuffer = MAX_QUEUE_BUFFER) {
  const seen = new Set();
  for (const t of existing || []) {
    const id = getTrackId(t);
    if (id !== null) {
      seen.add(String(id).trim());
    }
  }
  const merged = [...(existing || [])];
  for (const track of incoming || []) {
    const trackId = getTrackId(track);
    if (trackId === null) continue;
    const key = String(trackId).trim();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(track);
  }
  return merged.slice(0, Math.max(maxBuffer, (existing || []).length));
}

function readTrackLike(track, fallback) {
  return fallback ?? !!track.is_liked;
}

function sameRatingIds(previous, incoming) {
  if (previous?.size !== incoming.size) return false;
  for (const id of incoming) if (!previous.has(id)) return false;
  return true;
}

function trackIsLiked(track, favorites, overlay, fallback) {
  const id = String(getTrackId(track));
  const entry = overlay.get(id);
  if (entry?.state === 'missing') return false;
  if (entry && entry.state !== 'failed') return entry.rating === 'like';
  return favorites ? favorites.has(id) : readTrackLike(track, fallback);
}

export default function usePlayerController({ setTracks }) {
  const translate = useTranslation();
  const ratingOverlayRef = useRef(new Map());
  const favoriteIdsRef = useRef(null);
  const [favoriteIds, setFavoriteIds] = useState(null);
  const [getRowLike, setRowLikeReader] = useState(() => readTrackLike);
  const serverDislikeIdsRef = useRef(new Set());
  const projectRating = useCallback((track) => {
    if (!track) return track;
    const liked = trackIsLiked(track, favoriteIdsRef.current, ratingOverlayRef.current);
    return liked === !!track.is_liked ? track : carryQueueIdentity(track, { ...track, is_liked: liked });
  }, []);
  const projectTrackRatings = useCallback(
    (tracks) => mapChangedTracks(tracks, projectRating),
    [projectRating],
  );
  const [currentTrack, commitCurrentTrack] = useState(null);
  const currentTrackRef = useRef(null);
  const setCurrentTrack = useCallback((update) => {
    const previous = currentTrackRef.current;
    const next = projectRating(
      typeof update === 'function' ? update(currentTrackRef.current) : update,
    );
    if (previous && next && previous !== next && areTrackIdsEqual(previous, next)) {
      carryQueueIdentity(previous, next);
      cycleTracksRef.current = mapChangedTracks(cycleTracksRef.current, (track) =>
        track === previous ? next : track,
      );
    }
    currentTrackRef.current = next;
    commitCurrentTrack(next);
  }, [projectRating]);
  const [dislikeIds, setDislikeIds] = useState(new Set());
  const dislikeIdsRef = useRef(new Set());
  const ratingWritesRef = useRef(new Map());
  const [optimisticLikes, setOptimisticLikes] = useState(new Map());
  const [dislikePending, setDislikePending] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [isPlayerVisible, setIsPlayerVisible] = useState(false);
  const [playerExpandToken, setPlayerExpandToken] = useState(0);
  const [upNextQueue, commitQueue] = useState([]);
  const queueRef = useRef([]);
  const cycleTracksRef = useRef([]);
  const unshuffledRef = useRef(null);
  const [repeatMode, setRepeatMode] = useState('off');
  const repeatModeRef = useRef('off');
  const [shuffleEnabled, setShuffleEnabled] = useState(false);
  const [autoplayEnabled, setAutoplayEnabled] = useState(false);
  const [queueUndo, setQueueUndo] = useState(null);
  const undoRef = useRef(null);
  const commitPreparedQueue = useCallback((tracks) => {
    queueRef.current = tracks;
    commitQueue(tracks);
  }, []);
  const setUpNextQueue = useCallback((update) => {
    const incoming = typeof update === 'function' ? update(queueRef.current) : update;
    const next = projectTrackRatings(incoming);
    if (next === queueRef.current) return;
    // Preserve occurrence identity when metadata refresh replaces DTO objects.
    const replacements = new Map();
    const upcoming = new Set(next);
    const previousEntries = new Set(queueRef.current);
    const unmatched = new Map();
    for (const track of queueRef.current) {
      if (upcoming.has(track)) continue;
      const id = String(getTrackId(track));
      const occurrences = unmatched.get(id) || [];
      occurrences.push(track);
      unmatched.set(id, occurrences);
    }
    for (const track of next) {
      if (previousEntries.has(track)) continue;
      const previous = unmatched.get(String(getTrackId(track)))?.shift();
      if (!previous) continue;
      carryQueueIdentity(previous, track);
      replacements.set(previous, track);
    }
    if (replacements.size) {
      const replace = (track) => replacements.get(track) || track;
      cycleTracksRef.current = cycleTracksRef.current.map(replace);
      if (unshuffledRef.current)
        unshuffledRef.current = unshuffledRef.current.map(replace);
    }
    next.forEach(queueKey);
    commitPreparedQueue(next);
  }, [commitPreparedQueue, projectTrackRatings]);
  const patchQueuedTracks = useCallback((merge) => {
    const next = mapChangedTracks(queueRef.current, merge);
    if (next !== queueRef.current) setUpNextQueue(next);
  }, [setUpNextQueue]);
  const [history, commitHistory] = useState([]);
  const historyRef = useRef([]);
  const setHistory = useCallback((update) => {
    const incoming = typeof update === 'function' ? update(historyRef.current) : update;
    const next = projectTrackRatings(incoming);
    historyRef.current = next;
    commitHistory(next);
  }, [projectTrackRatings]);

  // Состояние сети и предзагрузки для Network UX
  const [networkUX, setNetworkUX] = useState(
    defaultPlaybackCoordinator.getState(),
  );

  // Сессия волны: prefetch рекомендаций подмешивает в буфер только в wave-сессии
  const isWaveSessionRef = useRef(false);
  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener('PUUK_PLAYLIST_POSITIONS_READY', ({ refreshed, added }) => {
      const current = currentTrackRef.current?.playlist_entry_id;
      if (current == null || shuffleEnabled || isWaveSessionRef.current) return;
      const position = refreshed.findIndex((track) => track.playlist_entry_id === current);
      if (position < 0) return;
      const ready = new Set(added.map((track) => track.playlist_entry_id));
      for (const track of queueRef.current) ready.delete(track.playlist_entry_id);
      if (!ready.size) return;
      const before = new Map();
      let group = [];
      for (let index = position + 1; index < refreshed.length; index++) {
        const item = refreshed[index];
        const id = item.playlist_entry_id;
        if (ready.delete(id)) {
          group.push(projectRating(item));
        } else if (group.length) {
          before.set(id, group);
          group = [];
        }
      }
      if (!before.size && !group.length) return;
      cycleTracksRef.current = insertPlaylistPositions(cycleTracksRef.current, before, group);
      const queue = insertPlaylistPositions(queueRef.current, before, group);
      if (queue !== queueRef.current) commitPreparedQueue(queue);
    });
    return () => subscription.remove();
  }, [commitPreparedQueue, projectRating, shuffleEnabled]);
  const durableWaveRef = useRef(false);
  const vibeRef = useRef(null);
  const reconnectPendingRef = useRef(false);
  const waveRetryAtRef = useRef(0);
  const [retryAt, setRetryAt] = useState(0);
  const preparedQueueRef = useRef(null);
  const deferWave = useCallback(() => {
    waveRetryAtRef.current = Date.now() + WAVE_RETRY_DELAY;
    setRetryAt(waveRetryAtRef.current);
  }, []);
  const awaitingRecommendationsRef = useRef(false);
  const waveErrorRef = useRef(null);
  const waveModeRef = useRef('idle');
  const pendingWaveSelectionRef = useRef(null);
  const setWaveMode = useCallback((mode) => {
    if (waveModeRef.current === mode) return;
    waveModeRef.current = mode;
    setWavePlaybackMode(getOfflineSession(), mode);
  }, []);
  const canRequestWave = useCallback(({ ignoreBackoff = false } = {}) =>
    getCurrentNetworkPolicy()?.isConnected !== false &&
    !reconnectPendingRef.current && (ignoreBackoff || Date.now() >= waveRetryAtRef.current), []);
  const autoplayAfterQueueRef = useRef(false);
  // Genre mixes have a cursor-backed source independent of the general wave.
  // The queue contains the already fetched page plus any manual occurrences.
  const genrePassRef = useRef(null);
  const pendingGenrePassRef = useRef(null);
  const genreRequestInFlightRef = useRef(null);
  const [genreContinuation, setGenreContinuationState] = useState(null);
  const genreContinuationRef = useRef(null);
  const setGenreContinuation = useCallback((value) => {
    genreContinuationRef.current = value;
    setGenreContinuationState(value);
  }, []);
  const [genreError, setGenreError] = useState(null);
  const pendingGenreStartRef = useRef(null);
  useEffect(() => addSettingsListener((settings) => {
    if (settings?.genreMixEndMode !== 'suggest') setGenreContinuation(null);
  }), [setGenreContinuation]);
  const collectionTracksRef = useRef([]);
  const removedQueueIdsRef = useRef(new Set());
  const queueRequestRef = useRef(null);
  const recommendationsRef = useRef(new Set());
  const refreshWaveAfterAdvanceRef = useRef(false);
  // Эпоха очереди: инвалидирует in-flight ответы fetchQueue
  const queueEpochRef = useRef(0);
  // Защита от двойного перехода
  const isAdvancingRef = useRef(false);

  // Edits cancel selection-dependent lookups. A v2 start owns its own request
  // and reads the live manual queue again when its first source is installed.
  const invalidateQueueRequest = useCallback(() => {
    queueEpochRef.current += 1;
    isAdvancingRef.current = false;
    setIsLoading(false);
    undoRef.current = null;
    setQueueUndo(null);
  }, []);

  const editQueue = useCallback(
    (next, messageKey) => {
      const before = queueRef.current;
      const cycle = cycleTracksRef.current;
      if (queueRequestRef.current?.opening && !queueRequestRef.current.controller.signal.aborted) {
        undoRef.current = null;
        setQueueUndo(null);
      } else invalidateQueueRequest();
      if (genreContinuationRef.current) setGenreContinuation(null);
      setUpNextQueue(next);
      const upcoming = new Set(next);
      const previous = new Set(before);
      cycleTracksRef.current = cycle.filter(
        (track) =>
          track === currentTrackRef.current ||
          upcoming.has(track) ||
          !previous.has(track),
      );
      if (messageKey) {
        const undo = {
          before,
          after: next,
          cycle,
          removedIds: new Set(removedQueueIdsRef.current),
          current: currentTrackRef.current,
          messageKey,
        };
        undoRef.current = undo;
        setQueueUndo(undo);
      }
    },
    [invalidateQueueRequest, setUpNextQueue, setGenreContinuation],
  );

  useEffect(() => {
    if (!queueUndo) return;
    if (
      queueRef.current !== queueUndo.after ||
      currentTrack !== queueUndo.current
    ) {
      undoRef.current = null;
      setQueueUndo(null);
      return;
    }
    const timer = setTimeout(() => {
      undoRef.current = null;
      setQueueUndo(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [queueUndo, currentTrack, upNextQueue]);

  const undoQueueEdit = useCallback(() => {
    const undo = undoRef.current;
    if (
      !undo ||
      queueRef.current !== undo.after ||
      currentTrackRef.current !== undo.current
    )
      return;
    invalidateQueueRequest();
    cycleTracksRef.current = undo.cycle;
    removedQueueIdsRef.current = undo.removedIds;
    setUpNextQueue(undo.before);
  }, [invalidateQueueRequest, setUpNextQueue]);

  const removeQueueTrack = useCallback(
    (key) => {
      const removed = queueRef.current.find((track) => queueKey(track) === key);
      const next = queueRef.current.filter((track) => queueKey(track) !== key);
      if (next.length !== queueRef.current.length)
        editQueue(next, 'queueTrackRemoved');
      if (removed) removedQueueIdsRef.current.add(String(getTrackId(removed)));
    },
    [editQueue],
  );

  const clearQueue = useCallback(() => {
    if (vibeRef.current || queueRequestRef.current?.opening) queueRequestRef.current?.controller.abort();
    const clearingGenre = Boolean(genrePassRef.current);
    genrePassRef.current = null;
    pendingGenrePassRef.current = null;
    pendingGenreStartRef.current = null;
    genreRequestInFlightRef.current = null;
    setGenreContinuation(null);
    setGenreError(null);
    if (clearingGenre) {
      autoplayAfterQueueRef.current = false;
      setAutoplayEnabled(false);
    }
    if (queueRef.current.length) {
      const removed = queueRef.current;
      editQueue([], 'queueCleared');
      for (const track of removed)
        removedQueueIdsRef.current.add(String(getTrackId(track)));
      cycleTracksRef.current = currentTrackRef.current
        ? [currentTrackRef.current]
        : [];
    } else invalidateQueueRequest();
  }, [editQueue, invalidateQueueRequest, setGenreContinuation, setGenreError]);

  const moveQueueTrack = useCallback(
    (key, targetKey) => {
      const next = [...queueRef.current];
      const from = next.findIndex((track) => queueKey(track) === key);
      const to = next.findIndex((track) => queueKey(track) === targetKey);
      if (from < 0 || to < 0 || from === to) return;
      next.splice(to, 0, next.splice(from, 1)[0]);
      editQueue(next);
      const cycle = cycleTracksRef.current;
      const current = currentTrackRef.current;
      const upcoming = new Set(next);
      cycleTracksRef.current = [
        ...cycle.filter((track) => track !== current && !upcoming.has(track)),
        current,
        ...next,
      ].filter(Boolean);
      unshuffledRef.current = null;
      setShuffleEnabled(false);
    },
    [editQueue],
  );

  const enqueueTrack = useCallback(
    (track, placement = 'last') => {
      const entry = normalizeTrackDto(track);
      if (!entry || (!currentTrackRef.current && !queueRequestRef.current?.opening)) return false;
      entry.queueOrigin = 'manual';
      delete entry.wave_trace;
      delete entry.vibeSessionId;
      const next =
        placement === 'next'
          ? [entry, ...queueRef.current]
          : [...queueRef.current, entry];
      editQueue(next);
      const cycle = cycleTracksRef.current;
      const current = currentTrackRef.current;
      const upcoming = new Set(next);
      cycleTracksRef.current = [
        ...cycle.filter((track) => track !== current && !upcoming.has(track)),
        ...(current ? [current] : []),
        ...next,
      ];
      return queueKey(entry);
    },
    [editQueue],
  );

  const undoEnqueue = useCallback((key) => {
    const before = queueRef.current;
    const next = before.filter(entry => queueKey(entry) !== key);
    if (next.length !== before.length) editQueue(next);
  }, [editQueue]);

  const toggleShuffle = useCallback(() => {
    const original = unshuffledRef.current;
    const before = [...queueRef.current];
    let next;
    if (original) {
      const upcoming = new Set(before);
      const originalSet = new Set(original);
      next = [...original.filter(track => upcoming.has(track)), ...before.filter(track => !originalSet.has(track))];
    } else {
      next = shuffledTracks(before);
    }
    editQueue(next);
    unshuffledRef.current = original ? null : before;
    setShuffleEnabled(!original);
  }, [editQueue]);

  const cycleRepeatMode = useCallback(() => {
    const next = { off: 'all', all: 'one', one: 'off' }[repeatModeRef.current];
    repeatModeRef.current = next;
    setRepeatMode(next);
    if (next === 'all') {
      const cycle = cycleTracksRef.current;
      const members = new Set(cycle);
      cycleTracksRef.current = [
        ...cycle,
        ...queueRef.current.filter((track) => !members.has(track)),
      ];
    }
    if (!genrePassRef.current && !genreRequestInFlightRef.current) invalidateQueueRequest();
  }, [invalidateQueueRequest]);

  const toggleAutoplay = useCallback(() => {
    autoplayAfterQueueRef.current = !autoplayAfterQueueRef.current;
    setAutoplayEnabled(autoplayAfterQueueRef.current);
    if (!autoplayAfterQueueRef.current && queueRequestRef.current?.flow)
      queueRequestRef.current.controller.abort();
    if (!autoplayAfterQueueRef.current) setGenreContinuation(null);
    if (!genrePassRef.current && !genreRequestInFlightRef.current) invalidateQueueRequest();
  }, [invalidateQueueRequest, setGenreContinuation]);

  const playbackEpisodeRef = useRef(null);
  const [waveSearch] = useState(() => new WaveSearch());
  const legacyStartsRef = useRef(null);
  const confirmedRequestIdRef = useRef(null);
  const playbackRequestRef = useRef(0);
  const currentRequestIdRef = useRef(null);
  const mountedRef = useRef(false);
  const retryPreloadRef = useRef(null);
  const automaticRecoveryRef = useRef(null);
  const offlineOnlyRef = useRef(false);
  const intentRef = useRef('pause');
  const transitionEpochRef = useRef(0);
  const [loadedPlayback, setLoadedPlayback] = useState(null);
  const initialUser =
    typeof getCachedUser === 'function' ? getCachedUser() : null;
  const currentUserIdRef = useRef(
    initialUser
      ? String(
          initialUser.id ||
            initialUser.user_id ||
            initialUser.username ||
            'user',
        )
      : 'anonymous',
  );
  const initialSessionId = 'sess_' + Math.random().toString(36).slice(2, 9);
  const sessionIdRef = useRef(initialSessionId);
  const [playbackSessionId, setPlaybackSessionId] = useState(initialSessionId);
  const authEpochRef = useRef(0);
  const authReadyRef = useRef(Boolean(initialUser));

  const player = useAudioPlayer(null, {
    // Exact positions are observed locally by lyrics/progress, not by App.
    updateInterval: 100,
    keepAudioSessionActive: true,
  });

  useEffect(() => {
    const unsubscribe = typeof addSessionListener === 'function' ? addSessionListener(() => {
      waveSearch.reset();
      playbackEpisodeRef.current = null;
      // Synchronous native revocation precedes SecureStore writes/auth rendering.
      defaultPlaybackCoordinator.cancelCurrent('logout', player);
      defaultAudioCache.revoke();
      currentRequestIdRef.current = null;
      playbackRequestRef.current += 1;
      authEpochRef.current += 1;
      queueEpochRef.current += 1;
      isAdvancingRef.current = false;
      genrePassRef.current = null;
      pendingGenrePassRef.current = null;
      pendingGenreStartRef.current = null;
      genreRequestInFlightRef.current = null;
      setGenreContinuation(null);
      setGenreError(null);
      intentRef.current = 'pause';
      durableWaveRef.current = false;
      vibeRef.current = null;
      queueRequestRef.current?.controller.abort();
      isWaveSessionRef.current = false;
      waveRetryAtRef.current = 0;
      reconnectPendingRef.current = false;
      waveModeRef.current = 'idle';
      preparedQueueRef.current = null;
      awaitingRecommendationsRef.current = false;
      setCurrentTrack(null);
      setUpNextQueue([]);
      setHistory([]);
      setLoadedPlayback(null);
      setIsLoading(false);
    }) : () => {};
    const handleAppState = state => {
      const active = state === 'active';
      if (active === defaultAudioCache.foreground) return;
      if (active) {
        defaultPlaybackCoordinator.foreground();
        void getNetworkPolicy();
      } else {
        defaultAudioCache.setForeground(false);
        defaultPreloadScheduler.cancelAll();
        mediaDelivery.clearForAppStateChange();
      }
    };
    const appState = AppState.addEventListener('change', handleAppState);
    // The shared cache can outlive this hook, including a remount after unlock.
    if (AppState.currentState) handleAppState(AppState.currentState);
    const onNetwork = policy => {
      const online = policy?.isConnected !== false;
      defaultAudioCache.setOnline(online);
      if (!online) {
        if (!queueRequestRef.current?.installing) queueRequestRef.current?.controller.abort();
        reconnectPendingRef.current = true;
        awaitingRecommendationsRef.current = true;
        if (durableWaveRef.current && waveModeRef.current === 'online')
          setWaveMode('reserve');
      }
    };
    onNetwork(getCurrentNetworkPolicy());
    const network = subscribeNetworkPolicy(onNetwork);
    return () => { unsubscribe(); appState.remove(); network?.(); };
  }, [player, setCurrentTrack, setUpNextQueue, setWaveMode]);
  const [reverbMix, setReverbMix] = useState(0);
  const { settings: reverbSettings, onSettingsChange } = useReverbSettings();
  const [reverbUnavailable, setReverbUnavailable] = useState(false);
  const reverbMixRef = useRef(0);
  const changeReverbMix = useCallback((value, { commit = true } = {}) => {
    const percent = normalizeReverbMix(value);
    if (percent === null || !nativeEQ?.setReverb) return;
    if (percent !== reverbMixRef.current) {
      reverbMixRef.current = percent;
      nativeEQ.setReverb(percent);
    }
    if (commit) setReverbMix(percent);
  }, []);
  const reverbControl = useMemo(() => nativeEQ?.setReverb ? {
    mix: reverbMix,
    unavailable: reverbUnavailable,
    onChange: changeReverbMix,
    settings: reverbSettings,
    onSettingsChange,
  } : null, [reverbMix, reverbUnavailable, changeReverbMix, reverbSettings, onSettingsChange]);

  useEffect(() => {
    if (!nativeEQ) return;
    nativeEQ.bind(player);
    nativeEQ.setReverb?.(reverbMixRef.current);
    const availability = nativeEQ.setReverb && nativeEQ.addListener('availability', event => {
      setReverbUnavailable(event.unavailable);
    });
    const reset = player.addListener('playbackStatusUpdate', event => {
      if (event.mediaServicesDidReset) nativeEQ.bind(player);
    });
    return () => {
      reset.remove();
      availability?.remove();
      nativeEQ.unbind();
    };
  }, [player]);

  const status = usePlaybackState(player);
  const [playbackRate, setPlaybackRate] = useState(1);
  const actualPlaybackRateRef = useRef(1);

  // Native currentRate survives pause/resume and source replacement.
  useEffect(() => {
    player.shouldCorrectPitch = false;
  }, [player]);

  const appliedPlaybackRateRef = useRef(null);
  const changePlaybackRate = useCallback((value, { commit = true } = {}) => {
    const rate = normalizePlaybackRate(value);
    if (rate === null) return;
    actualPlaybackRateRef.current = rate;
    const applied = appliedPlaybackRateRef.current;
    if (applied?.player !== player || applied.rate !== rate) {
      player.setPlaybackRate(rate);
      appliedPlaybackRateRef.current = { player, rate };
    }
    // Slider previews reach audio immediately without rerendering App/navigation.
    if (commit) setPlaybackRate(rate);
  }, [player]);

  const [soundCheck, setSoundCheck] = useState(() => {
    try {
      const s = getSettings();
      return s?.soundCheck !== undefined ? Boolean(s.soundCheck) : true;
    } catch {
      return true;
    }
  });
  const soundCheckRef = useRef(soundCheck);
  useEffect(() => {
    soundCheckRef.current = soundCheck;
  }, [soundCheck]);

  useEffect(() => {
    const unsubscribe = addSettingsListener((newSettings) => {
      if (newSettings && newSettings.soundCheck !== undefined) {
        const next = Boolean(newSettings.soundCheck);
        setSoundCheck(next);
        soundCheckRef.current = next;
        if (player && currentTrackRef.current) {
          applyTrackNormalization(player, currentTrackRef.current, next);
        }
      }
    });
    return unsubscribe;
  }, [player]);

  const isPlaying = status.playing && !networkUX.current?.error;
  const holdPosition = networkUX.current?.requestId &&
    (networkUX.current.error || networkUX.current.status === 'recovering');
  const matchesSource = status.sourceIdentityVersion !== 1 ||
    status.sourceAttemptId === networkUX.current?.sourceAttemptId;
  const currentTime = holdPosition
    ? networkUX.current.positionSeconds
    : (matchesSource ? status.currentTime || 0 : 0);
  const duration = (matchesSource && status.duration) || Number(currentTrack?.duration) || 0;

  useEffect(() => {
    // Legacy presentation remains available without attributing v1 events.
    if (
      defaultPlaybackCoordinator.getState().identityAvailable ||
      !isPlaying ||
      !currentTrack
    )
      return;
    const trackId = getTrackId(currentTrack);
    if (trackId === null) return;
    if (
      !loadedPlayback ||
      loadedPlayback.request !== playbackRequestRef.current ||
      String(loadedPlayback.trackId) !== String(trackId) ||
      loadedPlayback.authEpoch !== authEpochRef.current
    )
      return;
    const key = `${currentUserIdRef.current}:${sessionIdRef.current}:${trackId}`;
    const starts = legacyStartsRef.current ??= new Set();
    if (starts.has(key)) return;
    starts.add(key);
    recordPlayStart(trackId, { retry: 1 }).catch(() => {});
  }, [isPlaying, currentTrack, playbackSessionId, loadedPlayback, player]);

  const currentTimeRef = useRef(currentTime);
  const readCurrentTime = useCallback(() =>
    defaultPlaybackCoordinator.getState().identityAvailable === true
      ? currentTimeRef.current
      : getPlaybackSnapshot(player).currentTime ?? currentTimeRef.current,
  [player]);

  useEffect(() => {
    currentTimeRef.current = currentTime;
  }, [currentTime]);

  // Отслеживание смены пользователя: сброс дедупликации и таймеров повтора
  useEffect(() => {
    let isMounted = true;
    const resetAuthScopedState = (user) => {
      const newUserId = user
        ? String(user.id || user.user_id || user.username || 'user')
        : 'anonymous';
      if (currentUserIdRef.current === newUserId && authReadyRef.current)
        return;

      const hadOwner = authReadyRef.current;
      if (hadOwner) {
        waveSearch.reset();
        playbackEpisodeRef.current = null;
        currentRequestIdRef.current = null;
        playbackRequestRef.current += 1;
        queueEpochRef.current += 1;
        retryPreloadRef.current = null;
        intentRef.current = 'pause';
        defaultPlaybackCoordinator.cancelCurrent(
          user ? 'auth-change' : 'logout',
          player,
        );
        if (!user) setCurrentTrack(null);
        setUpNextQueue([]);
        setHistory([]);
        setLoadedPlayback(null);
        setIsLoading(false);
        isAdvancingRef.current = false;
        vibeRef.current = null;
        durableWaveRef.current = false;
        queueRequestRef.current?.controller.abort();
        isWaveSessionRef.current = false;
        autoplayAfterQueueRef.current = false;
        collectionTracksRef.current = [];
        removedQueueIdsRef.current.clear();
        cycleTracksRef.current = [];
        unshuffledRef.current = null;
        setShuffleEnabled(false);
        repeatModeRef.current = 'off';
        setRepeatMode('off');
        setAutoplayEnabled(false);
        undoRef.current = null;
        setQueueUndo(null);
      }
      currentUserIdRef.current = newUserId;
      authReadyRef.current = true;
      authEpochRef.current += 1;
      legacyStartsRef.current = null;
      confirmedRequestIdRef.current = null;
    };

    const savedUserEpoch = authEpochRef.current;
    if (typeof getSavedUser === 'function') {
      try {
        const res = getSavedUser();
        if (res && typeof res.then === 'function') {
          res
            .then((user) => {
              if (isMounted && savedUserEpoch === authEpochRef.current) {
                resetAuthScopedState(user);
              }
            })
            .catch(() => {});
        } else if (isMounted) {
          authReadyRef.current = true;
        }
      } catch {
        authReadyRef.current = true;
      }
    } else {
      authReadyRef.current = true;
    }

    const unsubscribe =
      typeof addAuthListener === 'function'
        ? addAuthListener((user) => {
            resetAuthScopedState(user);
          })
        : () => {};

    return () => {
      isMounted = false;
      if (typeof unsubscribe === 'function') {
        unsubscribe();
      }
    };
  }, [player, setCurrentTrack, setUpNextQueue, setHistory]);

  // Конфигурация фонового воспроизведения и системной аудиосессии iOS
  useEffect(() => {
    setAudioModeAsync({
      playsInSilentMode: true,
      shouldPlayInBackground: true,
      interruptionMode: 'doNotMix',
    }).catch((err) => {
      console.warn('Failed to configure audio mode:', err);
    });
  }, []);

  // Подписка на состояние координатора (сеть, предзагрузка)
  useEffect(() => {
    const unsubscribe = defaultPlaybackCoordinator.subscribe((state) => {
      setNetworkUX(state);
    });
    return unsubscribe;
  }, []);

  // Отслеживание медленной буферизации
  useEffect(() => {
    defaultPlaybackCoordinator.handleBufferingStatus(
      Boolean(status?.isBuffering),
    );
  }, [status?.isBuffering]);

  // Синхронизация очереди с координатором и планировщиком предзагрузки
  useEffect(() => {
    let active = true;
    const epoch = authEpochRef.current;
    const request = currentRequestIdRef.current;
    const queueEpoch = queueEpochRef.current;
    const sync = (headers) => {
      if (
        active &&
        mountedRef.current &&
        epoch === authEpochRef.current &&
        request === currentRequestIdRef.current &&
        queueEpoch === queueEpochRef.current
      ) {
        defaultPlaybackCoordinator.updateQueue(
          currentTrackRef.current,
          queueRef.current,
          { headers },
        );
      }
    };
    getAuthHeaders()
      .then(sync)
      .catch(() => sync(undefined));
    return () => {
      active = false;
    };
  }, [currentTrack, upNextQueue]);

  const creditSetTracksRef = useRef(setTracks);
  creditSetTracksRef.current = setTracks;
  const creditContextRef = useRef(null);
  const currentTrackId = getTrackId(currentTrack);
  const previousContext = creditContextRef.current;
  const sameSelection = previousContext && previousContext.currentTrackId === currentTrackId &&
    sameTrackOrder(previousContext.upNextQueue, upNextQueue) && sameTrackOrder(previousContext.history, history);
  const creditContextEpoch = (previousContext?.epoch || 0) + (sameSelection ? 0 : 1);
  creditContextRef.current = {
    currentTrackId,
    epoch: creditContextEpoch,
    currentTrack,
    upNextQueue,
    history,
  };

  // Credit edits patch metadata only; playback and position remain owned by the audio engine.
  useEffect(() => {
    let active = true;
    const versions = new Map();
    const pending = new Map();
    let running = 0;
    const patchTracks = (updates) => {
      if (!active || !updates.length) return;
      const byId = new Map(
        updates
          .filter((track) => getTrackId(track) !== null)
          .map((track) => [String(getTrackId(track)), track]),
      );
      const merge = (track) => {
        const incoming = track && byId.get(String(getTrackId(track)));
        if (!incoming) return track;
        const patch = {};
        for (const key of [
          'artist',
          'artist_id',
          'artists',
          'artists_revision',
          'album_artist',
          'album_artists',
          'album_artists_revision',
        ]) {
          if (Object.prototype.hasOwnProperty.call(incoming, key))
            patch[key] = incoming[key];
        }
        return { ...track, ...patch };
      };
      setCurrentTrack((previous) => {
        const updated = merge(previous);
        if (updated !== previous) currentTrackRef.current = updated;
        return updated;
      });
      patchQueuedTracks(merge);
      setHistory((previous) => mapChangedTracks(previous, merge));
      creditSetTracksRef.current?.((previous) => mapChangedTracks(previous, merge));
    };
    const pump = () => {
      while (active && running < 4 && pending.size) {
        const [id, task] = pending.entries().next().value;
        pending.delete(id);
        if (
          versions.get(id) !== task.version ||
          authEpochRef.current !== task.authEpoch ||
          SERVER_URL !== task.server ||
          creditContextRef.current.epoch !== task.context
        )
          continue;
        running += 1;
        (async () => {
          try {
            const response = await authFetch(
              `/api/tracks/${encodeURIComponent(id)}?credits_only=true`,
            );
            const track = response.ok ? await response.json() : null;
            if (
              active &&
              versions.get(id) === task.version &&
              authEpochRef.current === task.authEpoch &&
              SERVER_URL === task.server &&
              creditContextRef.current.epoch === task.context &&
              track &&
              String(getTrackId(track)) === id
            )
              patchTracks([track]);
          } catch {
            /* Preserve existing metadata for a later refresh. */
          }
        })().finally(() => {
          running -= 1;
          pump();
        });
      }
    };
    const unsubscribe = subscribeArtistCreditsUpdated((event) => {
      const updates =
        event.scope === 'track'
          ? [event.track]
          : event.scope === 'album'
            ? event.tracks || []
            : [];
      const ids =
        event.scope === 'bulk'
          ? event.affected?.track_ids || []
          : updates.map(getTrackId);
      const uniqueIds = [
        ...new Set(
          ids
            .map(getTrackId)
            .filter((id) => id !== null)
            .map(String),
        ),
      ];
      for (const id of uniqueIds) {
        versions.set(id, (versions.get(id) || 0) + 1);
        pending.delete(id);
      }
      if (event.scope !== 'bulk') {
        patchTracks(updates);
        return;
      }
      const context = creditContextRef.current;
      const relevant = new Set(
        [context.currentTrack, ...context.upNextQueue, ...context.history]
          .map(getTrackId)
          .filter((id) => id !== null)
          .map(String),
      );
      for (const id of uniqueIds) {
        if (relevant.has(id))
          pending.set(id, {
            version: versions.get(id),
            authEpoch: authEpochRef.current,
            server: SERVER_URL,
            context: context.epoch,
          });
      }
      pump();
    });
    return () => {
      active = false;
      pending.clear();
      unsubscribe();
    };
  }, [patchQueuedTracks, setCurrentTrack, setHistory]);

  const requestExpandPlayer = useCallback(() => {
    setIsPlayerVisible(true);
    setPlayerExpandToken((prev) => prev + 1);
  }, []);

  /** Фоновое обновление метаданных громкости (EBU R128), если трек еще pending */
  const refreshTrackLoudness = useCallback(
    async (trackId) => {
      if (trackId === undefined || trackId === null || trackId === '') return;
      const authEpoch = authEpochRef.current;
      try {
        const res = await authFetch(
          `/api/tracks/${encodeURIComponent(trackId)}`,
        );
        if (!res.ok) return;
        const fresh = await res.json();
        if (!mountedRef.current || authEpoch !== authEpochRef.current) return;
        if (
          !fresh ||
          fresh.loudness_status !== 'analyzed' ||
          fresh.normalization_gain_db == null
        )
          return;

        const patch = {
          loudness_status: fresh.loudness_status,
          normalization_gain_db: fresh.normalization_gain_db,
          loudness_lufs: fresh.loudness_lufs ?? null,
          true_peak_db: fresh.true_peak_db ?? null,
        };

        const activeTrack = currentTrackRef.current;
        if (areTrackIdsEqual(activeTrack, trackId)) {
          const updated = { ...activeTrack, ...patch };
          currentTrackRef.current = updated;
          if (player) {
            applyTrackNormalization(player, updated, soundCheckRef.current);
          }
          setCurrentTrack(updated);
        }

        patchQueuedTracks((track) =>
          areTrackIdsEqual(track, trackId) ? { ...track, ...patch } : track,
        );
      } catch {
        // Метаданные громкости не критичны для непрерывности воспроизведения
      }
    },
    [player, patchQueuedTracks, setCurrentTrack],
  );

  const lastPlayedTrackIdRef = useRef(null);

  /** Делегируем воспроизведение координатору */
  const loadAndPlay = useCallback(
    (track, context, { offlineOnly = false, startingRequest, opening = false } = {}) => {
      if (!mountedRef.current) return Promise.resolve({ superseded: true });
      if (context === undefined) {
        // A genre mix can contain manual entries, even for the same track.
        const fromGenre = genrePassRef.current && track?.queueOrigin === 'genre';
        context = vibeRef.current && !isVibeTrack(vibeRef.current, track) ? 'manual'
          : isWaveSessionRef.current ? 'wave' : fromGenre ? 'genre' : 'manual';
      }
      track = projectRating(track);
      const trackId = getTrackId(track);
      if (lastPlayedTrackIdRef.current !== null && trackId !== null &&
          !areTrackIdsEqual(lastPlayedTrackIdRef.current, trackId)) {
        changePlaybackRate(1);
        changeReverbMix(0);
      }
      lastPlayedTrackIdRef.current = trackId;
      const request = ++playbackRequestRef.current;
      const requestId = `selection_${++selectionSequence}`;
      const authEpoch = authEpochRef.current;
      const inFlight = queueRequestRef.current;
      // A v2 page follows the session across normal track changes.
      if (inFlight !== startingRequest && (!inFlight?.flow || inFlight.flow !== vibeRef.current))
        inFlight?.controller.abort();
      const episode = createPlaybackEpisode(
        requestId, trackId, context,
        () => actualPlaybackRateRef.current, track?.duration,
      );
      episode.recommended = opening || (context === 'wave' && recommendationsRef.current.has(queueKey(track)));
      waveSearch.select(playbackEpisodeRef.current, episode, opening);
      completePlayback(playbackEpisodeRef.current, 'skip');
      playbackEpisodeRef.current = episode;
      currentRequestIdRef.current = null;
      const selectionRevision = defaultPlaybackCoordinator.cancelCurrent('superseded', player);
      currentRequestIdRef.current = requestId;
      offlineOnlyRef.current = offlineOnly;
      currentTimeRef.current = 0;
      intentRef.current = 'play';
      setLoadedPlayback(null);
      const isCurrent = () =>
        mountedRef.current &&
        request === playbackRequestRef.current &&
        authEpoch === authEpochRef.current;
      const reportPlaybackError = (error, phase) => {
        if (!isCurrent()) return;
        const code = [error?.code, error?.type].find((value) =>
          PLAYBACK_ERROR_CODES.has(value),
        );
        const status = error?.status ?? error?.statusCode ?? error?.response?.status;
        const playback = defaultPlaybackCoordinator.getState();
        console.error('[usePlayerController] Playback command failed', {
          requestId,
          phase,
          code: code ?? 'unknown',
          httpStatus:
            Number.isInteger(status) && status >= 100 && status <= 599
              ? status
              : null,
          source:
            playback.current?.requestId === requestId
              ? playback.current.source
              : null,
          nativeIdentity: playback.identityAvailable === true,
          offlineOnly,
        });
      };

      let playbackPromise;
      try {
        const cached =
          typeof getCachedAuthHeaders === 'function'
            ? getCachedAuthHeaders()
            : null;
        playbackPromise = defaultPlaybackCoordinator.play(player, track, {
          headers: cached || undefined,
          getHeadersAsync: getAuthHeaders,
          soundCheck: soundCheckRef.current,
          requestId,
          selectionRevision,
          authEpoch,
          getHeaders: getAuthHeaders,
          ...(offlineOnly ? { offlineOnly: true } : {}),
        });
      } catch (e) {
        reportPlaybackError(e, 'dispatch');
        return Promise.resolve({ isLocal: false, uri: null, error: e });
      }

      return Promise.resolve(playbackPromise)
        .then((result) => {
          if (
            isCurrent() &&
            result?.uri &&
            !result.error &&
            !result.superseded
          ) {
            if (!result.isLocal && trackId !== null && track?.loudness_status !== 'analyzed') {
              refreshTrackLoudness(trackId);
            }
            setLoadedPlayback({
              request,
              authEpoch,
              trackId: getTrackId(track),
            });
          }
          return result;
        })
        .catch((error) => {
          reportPlaybackError(error, 'start');
          return { isLocal: false, uri: null, error };
        });
    },
    [player, refreshTrackLoudness, changePlaybackRate, changeReverbMix, projectRating],
  );

  const saveCurrentWave = useCallback((opening = false) => {
    const session = getOfflineSession();
    if (!durableWaveRef.current || !session || !currentTrackRef.current || pendingWaveSelectionRef.current) return;
    const flow = vibeRef.current;
    return saveWaveQueue(session, {
      current: currentTrackRef.current, future: queueRef.current, history: historyRef.current,
      ...(flow && { vibe: { ...flow, removedIds: [...removedQueueIdsRef.current].slice(-512) } }),
    }, {
      ...(opening ? { opening: true } : {}),
      updateReserve: !!flow || (canRequestWave() && !awaitingRecommendationsRef.current),
    }).catch(error => {
      if (flow && isOfflineSessionCurrent(session))
        console.warn('Failed to save Wave session:', error.message);
      return false;
    });
  }, [canRequestWave]);

  const requestVibeTracks = useCallback(async (flow, session, signal, valid, opening = false) => {
    const known = await readVibeExclusions(session, flow.vibe === 'discoveries');
    const exclusions = () => vibeExclusions(flow, {
      history: historyRef.current, removed: removedQueueIdsRef.current,
      dislikes: dislikeIdsRef.current, favorites: favoriteIdsRef.current, known,
    });
    const future = () => opening
      ? queueRef.current.filter(track => track.queueOrigin === 'manual')
      : queueRef.current;
    if (!valid()) return null;
    const body = prepareVibeRequest(flow, currentTrackRef.current, future(), exclusions());
    // The previous cursor is useless after a lost reply unless we can replay
    // precisely the body that moved it. A fresh start has no queue to resume.
    if (!opening && session && !await saveCurrentWave())
      throw new Error('Wave request could not be checkpointed');
    if (!valid()) return null;
    const page = await boundedMediaOperation(
      requestSignal => getVibePage(body, requestSignal), { signal, timeout: 8000 },
    );
    if (!valid()) return null;
    return acceptVibePage(flow, page, currentTrackRef.current, future(), exclusions())
      .map(normalizeTrackDto).filter(Boolean);
  }, [saveCurrentWave]);

  const refillVibe = useCallback((flow) => {
    const pending = queueRequestRef.current;
    if (pending?.flow === flow && !pending.controller.signal.aborted) return pending.promise;
    if (flow.exhausted || !canRequestWave() || !autoplayAfterQueueRef.current ||
        repeatModeRef.current !== 'off' || pending?.opening) return Promise.resolve([]);
    const session = getOfflineSession();
    const request = { flow, controller: new AbortController() };
    const { signal } = request.controller;
    const valid = () => mountedRef.current && !signal.aborted && vibeRef.current === flow &&
      queueRequestRef.current === request && (!session || isOfflineSessionCurrent(session));
    queueRequestRef.current = request;
    request.promise = (async () => {
      try {
        const tracks = await requestVibeTracks(flow, session, signal, valid);
        if (!valid() || !tracks) return [];
        waveRetryAtRef.current = 0;
        awaitingRecommendationsRef.current = false;
        if (tracks.length) {
          const next = mergeUniqueQueue(queueRef.current, tracks);
          setUpNextQueue(next);
          recommendationsRef.current = new Set(queueRef.current.filter(t => isVibeTrack(flow, t)).map(queueKey));
          setWaveMode('online');
        } else if (!flow.exhausted) {
          // Local edits may rule out an entire page. Rate-limit the next try.
          awaitingRecommendationsRef.current = true;
          deferWave();
        }
        saveCurrentWave();
        return queueRef.current;
      } catch (error) {
        if (!valid()) return [];
        if ([404, 405, 409, 410, 422].includes(error.status)) {
          flow.exhausted = true;
          flow.pending = null;
          saveCurrentWave();
        } else {
          awaitingRecommendationsRef.current = true;
          deferWave();
        }
        console.warn('Wave page unavailable:', error.status ?? error.message);
        return [];
      } finally {
        if (queueRequestRef.current === request) queueRequestRef.current = null;
      }
    })();
    return request.promise;
  }, [canRequestWave, deferWave, requestVibeTracks, saveCurrentWave, setUpNextQueue, setWaveMode]);

  const pendingQueueResponse = useCallback(() => {
    const request = queueRequestRef.current;
    if (request?.epoch === queueEpochRef.current &&
        request.selection === currentRequestIdRef.current && !request.controller.signal.aborted)
      return request.promise;
  }, []);

  const fetchQueue = useCallback((trackId, exclusions = {}, { startingRequest, action = 'append' } = {}) => {
    if (queueRequestRef.current?.opening) return Promise.resolve([]);
    if (vibeRef.current) return refillVibe(vibeRef.current);
    const epoch = queueEpochRef.current;
    const selection = currentRequestIdRef.current;
    const session = getOfflineSession();
    const durable = durableWaveRef.current;
    const isCurrent = () => mountedRef.current && epoch === queueEpochRef.current &&
      selection === currentRequestIdRef.current && (!session || isOfflineSessionCurrent(session));
    if (!isCurrent() || (durable && !canRequestWave())) return Promise.resolve([]);
    const pending = pendingQueueResponse();
    if (pending) return pending;
    if (queueRequestRef.current !== startingRequest) queueRequestRef.current?.controller.abort();
    const hardExclusions = [
      ...collectionTracksRef.current.map(getTrackId),
      ...removedQueueIdsRef.current,
      ...dislikeIdsRef.current,
    ];
    const excludeIds = [...(exclusions.excludeIds || []), ...hardExclusions];
    const probes = durable ? waveSearch.dismissed.filter(id => id !== String(trackId)) : [];
    const excluded = new Set(
      [trackId, ...probes, ...excludeIds, ...(exclusions.queuedIds || [])]
        .filter((id) => id !== null && id !== undefined)
        .map(String),
    );
    const controller = startingRequest?.controller ?? new AbortController();
    const { signal } = controller;
    const request = { epoch, selection, controller };
    queueRequestRef.current = request;
    request.promise = (async () => {
      try {
        let data;
        if (startingRequest) {
          data = await startingRequest.response;
          if (!isCurrent() || signal.aborted || !canRequestWave()) return [];
        }
        // A downloaded opening can win while the server is picking a different
        // song. Keep playing locally and get neighbours of the actual selection.
        if (!startingRequest || (data?.length && !areTrackIdsEqual(data[0], trackId))) {
          data = await requestWave(buildWaveQueueUrl(trackId, {
            ...exclusions, excludeIds, probes, mode: durable ? 'mix' : undefined,
          }), signal);
        }
        if (!isCurrent() || signal.aborted) return [];
        if (durable && !canRequestWave()) return [];
        if (!Array.isArray(data)) throw new Error('Invalid Wave queue');
        const normalizedQueue = mergeUniqueQueue(
          [],
          data.map(track => normalizeTrackDto({
            ...track, wave_trace: { ...track?.wave_trace, action },
          }))
            .filter(
              (track) => track && !excluded.has(String(getTrackId(track))) && !dislikeIdsRef.current.has(String(getTrackId(track))),
            ),
        );
        if (!normalizedQueue.length) {
          if (durable && awaitingRecommendationsRef.current) deferWave();
          return [];
        }
        // Only an explicit Wave start selects a new plan. Keep the live order
        // and occurrence identities, including edits and duplicate manual adds.
        const existing = queueRef.current;
        const next = mergeUniqueQueue(existing, normalizedQueue);
        const previousRecommendations = recommendationsRef.current;
        recommendationsRef.current = new Set(next.filter(
          (track, index) => index >= existing.length || previousRecommendations.has(queueKey(track)),
        ).map(queueKey));
        setUpNextQueue(next);
        if (startingRequest) cycleTracksRef.current = [currentTrackRef.current, ...queueRef.current];
        if (durable) {
          waveRetryAtRef.current = 0;
          awaitingRecommendationsRef.current = false;
          saveCurrentWave();
        }
        return normalizedQueue;
      } catch (error) {
        if (isCurrent() && !signal.aborted && error.name !== 'AbortError') {
          if (durable && isOfflineSessionCurrent(session)) {
            deferWave();
            awaitingRecommendationsRef.current = true;
            if (waveModeRef.current === 'online') setWaveMode('reserve');
          }
          console.warn('Failed to load queue:', error.message);
        }
        return [];
      } finally {
        if (queueRequestRef.current === request)
          queueRequestRef.current = null;
      }
    })();
    return request.promise;
  }, [setUpNextQueue, setWaveMode, canRequestWave, saveCurrentWave, deferWave, waveSearch, pendingQueueResponse, refillVibe]);

  const refreshFutureWave = useCallback((action = 'resume') => {
    const trackId = getTrackId(currentTrackRef.current);
    if (!isWaveSessionRef.current || trackId === null ||
        (!awaitingRecommendationsRef.current && queueRef.current.length)) {
      refreshWaveAfterAdvanceRef.current = false;
      return;
    }
    if (isAdvancingRef.current) {
      refreshWaveAfterAdvanceRef.current = action;
      return;
    }
    refreshWaveAfterAdvanceRef.current = false;
    void fetchQueue(trackId, {
      excludeIds: historyRef.current.map(getTrackId),
      queuedIds: queueRef.current.map(getTrackId),
    }, { action });
  }, [fetchQueue]);

  // A reachable Wi-Fi interface can outlive a server outage. Refill while
  // the local selection is playing, even if iOS emits no network transition.
  useEffect(() => {
    if (!retryAt) return;
    const timer = setTimeout(() => {
      if (waveRetryAtRef.current === retryAt && durableWaveRef.current && canRequestWave() &&
          intentRef.current === 'play' && currentRequestIdRef.current && getOfflineSession()) refreshFutureWave();
    }, Math.max(0, retryAt - Date.now()));
    return () => clearTimeout(timer);
  }, [retryAt, canRequestWave, refreshFutureWave]);

  useEffect(() => { saveCurrentWave(); }, [saveCurrentWave, creditContextEpoch]);

  useEffect(() => {
    const flow = vibeRef.current;
    if (flow && currentRequestIdRef.current && !pendingWaveSelectionRef.current && !undoRef.current &&
        (flow.pending || queueRef.current.length < 3)) void refillVibe(flow);
  }, [creditContextEpoch, refillVibe, autoplayEnabled, repeatMode, queueUndo, loadedPlayback]);

  useEffect(() => {
    const trackId = getTrackId(currentTrackRef.current);
    if (vibeRef.current || !durableWaveRef.current || pendingWaveSelectionRef.current ||
        !currentRequestIdRef.current || trackId === null ||
        !canRequestWave() || awaitingRecommendationsRef.current || !queueRef.current.length) return;
    const target = (getSettings()?.waveReserveMinutes ?? DEFAULT_WAVE_RESERVE_MINUTES) * 60;
    if (queueRef.current.reduce((seconds, track) => seconds + waveTrackDuration(track), 0) >= target) return;
    void fetchQueue(trackId, {
      excludeIds: historyRef.current.map(getTrackId),
      queuedIds: queueRef.current.map(getTrackId),
    });
  }, [creditContextEpoch, canRequestWave, fetchQueue]);

  const applyWaveSnapshot = useCallback((snapshot) => {
    const projected = [snapshot.current, ...snapshot.future, ...snapshot.history].map(normalizeTrackDto);
    const current = projected[0];
    if (!current) return null;
    const future = projected.slice(1, snapshot.future.length + 1).filter(Boolean);
    const previous = projected.slice(snapshot.future.length + 1).filter(Boolean);
    vibeRef.current = snapshot.vibe ?? null;
    if (snapshot.vibe) {
      sessionIdRef.current = snapshot.vibe.session_id;
      setPlaybackSessionId(snapshot.vibe.session_id);
      removedQueueIdsRef.current = new Set(snapshot.vibe.removedIds);
    }
    durableWaveRef.current = true;
    isWaveSessionRef.current = true;
    autoplayAfterQueueRef.current = true;
    setAutoplayEnabled(true);
    setCurrentTrack(current);
    setUpNextQueue(future);
    setHistory(previous);
    recommendationsRef.current = new Set(queueRef.current.filter(track => track.queueOrigin !== 'manual').map(queueKey));
    cycleTracksRef.current = [current, ...future];
    return current;
  }, [setCurrentTrack, setUpNextQueue, setHistory]);

  const restoreSavedWave = useCallback(async (session, track) => {
    const epoch = queueEpochRef.current;
    let snapshot = await readWaveQueue(session);
    const valid = () => mountedRef.current && isOfflineSessionCurrent(session) &&
      queueEpochRef.current === epoch && !currentTrackRef.current;
    if (!valid() || !track || !areTrackIdsEqual(snapshot?.current, track)) return false;
    if (snapshot.vibe) {
      const known = await readVibeExclusions(session, snapshot.vibe.vibe === 'discoveries');
      if (!valid()) return false;
      const future = snapshot.future.filter(t => t.queueOrigin === 'manual' ||
        (isVibeTrack(snapshot.vibe, t) && !known.has(String(getTrackId(t))) &&
          !dislikeIdsRef.current.has(String(getTrackId(t)))));
      snapshot = { ...snapshot, future };
    }
    const current = applyWaveSnapshot(snapshot);
    if (current) {
      if (snapshot.localFuture) awaitingRecommendationsRef.current = true;
      setWaveMode(canRequestWave() && !awaitingRecommendationsRef.current ? 'online' : 'reserve');
    }
    return Boolean(current);
  }, [applyWaveSnapshot, canRequestWave, setWaveMode]);

  const seekTo = useCallback(
    (positionSeconds) => {
      if (
        !mountedRef.current ||
        !currentRequestIdRef.current ||
        !Number.isFinite(positionSeconds)
      )
        return;
      transitionEpochRef.current += 1;
      currentTimeRef.current = Math.max(0, positionSeconds);
      return defaultPlaybackCoordinator.setIntent(player, {
        type: 'seek',
        positionSeconds: currentTimeRef.current,
        requestId: currentRequestIdRef.current,
      });
    },
    [player],
  );

  const playPreviousTrack = useCallback(
    async (options = {}) => {
      if (!mountedRef.current || !currentRequestIdRef.current) return;
      const currentTrack = currentTrackRef.current;
      const history = historyRef.current;
      const upNextQueue = queueRef.current;
      const force = typeof options === 'boolean' ? options : !!options?.force;
      if (!force && (readCurrentTime() || 0) > 3) {
        seekTo(0);
        return;
      }

      if (history.length > 0) {
        const newHistory = [...history];
        let prevTrack = newHistory.pop();
        const offlineOnly = durableWaveRef.current && (vibeRef.current
          ? getCurrentNetworkPolicy()?.isConnected === false
          : !canRequestWave() || awaitingRecommendationsRef.current);
        if (offlineOnly) {
          const session = getOfflineSession();
          const request = currentRequestIdRef.current;
          const epoch = queueEpochRef.current;
          const disliked = await getLocalDislikeIds(session);
          while (prevTrack && (disliked.has(String(getTrackId(prevTrack))) ||
              !await readMediaKey(session, getTrackId(prevTrack)))) prevTrack = newHistory.pop();
          if (!isOfflineSessionCurrent(session) || request !== currentRequestIdRef.current ||
              epoch !== queueEpochRef.current) return;
          if (!prevTrack) return seekTo(0);
        }

        if (currentTrack) {
          setUpNextQueue([currentTrack, ...upNextQueue]);
        }

        currentTrackRef.current = prevTrack;
        setHistory(newHistory);
        setCurrentTrack(prevTrack);
        loadAndPlay(prevTrack, undefined, { offlineOnly });
      } else {
        seekTo(0);
      }
    },
    [
      history,
      currentTrack,
      upNextQueue,
      player,
      loadAndPlay,
      seekTo,
      readCurrentTime,
      canRequestWave,
    ],
  );

  const beginWaveSession = useCallback((session, flow = null) => {
    vibeRef.current = flow;
    const newSession = flow?.session_id ?? ('wave_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6));
    sessionIdRef.current = newSession;
    setPlaybackSessionId(newSession);
    durableWaveRef.current = Boolean(session);
    isWaveSessionRef.current = true;
    autoplayAfterQueueRef.current = true;
    setAutoplayEnabled(true);
    removedQueueIdsRef.current.clear();
    unshuffledRef.current = null;
    setShuffleEnabled(false);
    undoRef.current = null;
    setQueueUndo(null);
    collectionTracksRef.current = [];
  }, []);

  // Pause and seek can cancel an advance while we still await a page. Once
  // selected, the new item owns those commands. Commit its queue even if it
  // installed paused, but never continue a superseded or paused failed start.
  const queueTransition = useCallback((session) => {
    const epoch = queueEpochRef.current;
    let command = transitionEpochRef.current;
    let requestId = currentRequestIdRef.current;
    let result;
    const valid = () => {
      if (!mountedRef.current || epoch !== queueEpochRef.current || requestId !== currentRequestIdRef.current ||
          (session && !isOfflineSessionCurrent(session)) || result?.superseded) return false;
      if (!result) return command === transitionEpochRef.current;
      if (!result.error) return true;
      return command === transitionEpochRef.current && defaultPlaybackCoordinator.canAdvanceAfterFailure(requestId);
    };
    const select = async (track, context, options) => {
      const playback = loadAndPlay(track, context, options);
      requestId = currentRequestIdRef.current;
      result = await playback;
      if (result?.error) command = transitionEpochRef.current;
      return result;
    };
    return { valid, select };
  }, [loadAndPlay]);

  const tryWaveTrack = useCallback(async (transition, track, options) => {
    const selection = { history: options.openingHistory };
    pendingWaveSelectionRef.current = selection;
    try {
      setCurrentTrack(track);
      return await transition.select(track, track.queueOrigin === 'manual' ? 'manual' : 'wave', options);
    } finally {
      if (pendingWaveSelectionRef.current === selection) pendingWaveSelectionRef.current = null;
    }
  }, [setCurrentTrack]);

  const requestGenreBatch = useCallback(async (pass, valid) => {
    const result = await readGenreBatch(
      pass,
      getGenrePage,
      {},
      valid,
      () => Boolean(getOfflineSession() && getCurrentNetworkPolicy()?.isConnected === false),
    );
    if (!result || !valid()) return null;
    return { pass: result.pass, tracks: result.tracks.flatMap(track => {
      const normalized = normalizeTrackDto(track);
      return normalized ? [{ ...normalized, queueOrigin: 'genre' }] : [];
    }) };
  }, []);

  const startGenreMix = useCallback(async (scope, { retry = false } = {}) => {
    if (!mountedRef.current || !scope?.kind || !scope?.id) return false;
    const epoch = ++queueEpochRef.current;
    queueRequestRef.current?.controller.abort();
    const previous = currentTrackRef.current;
    const session = getOfflineSession();
    const { valid, select } = queueTransition(session);
    const pass = createGenrePass(scope, []);
    const previousContext = playbackEpisodeRef.current?.context || 'manual';
    if (!retry) pendingGenreStartRef.current = null;
    const manualQueue = retry && pendingGenreStartRef.current?.scope === scope
      ? pendingGenreStartRef.current.manualQueue
      : queueRef.current.filter(track => track.queueOrigin === 'manual');
    setGenreError(null);
    setGenreContinuation(null);
    const requestToken = {};
    genreRequestInFlightRef.current = requestToken;
    isAdvancingRef.current = true;
    setIsLoading(true);
    try {
      let batch = await requestGenreBatch(pass, valid);
      if (!valid() || !batch) return false;
      if (session && getCurrentNetworkPolicy()?.isConnected === false && !batch.pass.offline) {
        batch = await requestGenreBatch(createGenrePass(scope, []), valid);
        if (!valid() || !batch) return false;
      }
      let tracks = batch.tracks;
      let manual = manualQueue;
      const offlineOnly = Boolean(session && getCurrentNetworkPolicy()?.isConnected === false);
      if (offlineOnly) {
        [tracks, manual] = await Promise.all([
          playableOfflineEntries(tracks, session),
          playableOfflineEntries(manual, session),
        ]);
        if (!valid()) return false;
      }
      const first = tracks.shift();
      if (!first) {
        setGenreError({ code: 'empty', retryable: false });
        return false;
      }
      const newSession = `genre_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const currentSessionId = sessionIdRef.current;
      sessionIdRef.current = newSession;
      setPlaybackSessionId(newSession);
      const upcoming = [...manual, ...tracks];
      setCurrentTrack(first);
      const result = await select(first, 'genre', { offlineOnly });
      if (!valid()) return false;
      if (result?.error) {
        setCurrentTrack(previous);
        sessionIdRef.current = currentSessionId;
        setPlaybackSessionId(currentSessionId);
        if (previous) void loadAndPlay(previous, previousContext);
        pendingGenreStartRef.current = { scope, manualQueue };
        setGenreError({ code: 'playback', retryable: true });
        return false;
      }
      durableWaveRef.current = false;
      vibeRef.current = null;
      setWaveMode('idle');
      awaitingRecommendationsRef.current = false;
      isWaveSessionRef.current = false;
      collectionTracksRef.current = [];
      removedQueueIdsRef.current.clear();
      cycleTracksRef.current = [first, ...upcoming];
      recommendationsRef.current = new Set(tracks.map(queueKey));
      unshuffledRef.current = null;
      setShuffleEnabled(false);
      genrePassRef.current = batch.pass;
      pendingGenrePassRef.current = null;
      pendingGenreStartRef.current = null;
      setHistory(previous ? [...historyRef.current, previous].slice(-MAX_HISTORY) : historyRef.current);
      setUpNextQueue(upcoming);
      setGenreError(null);
      return true;
    } catch (error) {
      if (valid()) {
        pendingGenreStartRef.current = { scope, manualQueue };
        setGenreError({ code: 'transport', retryable: true });
      }
      return false;
    } finally {
      if (genreRequestInFlightRef.current === requestToken) genreRequestInFlightRef.current = null;
      if (epoch === queueEpochRef.current) {
        isAdvancingRef.current = false;
        setIsLoading(false);
      }
    }
  }, [requestGenreBatch, queueTransition, loadAndPlay, setCurrentTrack, setHistory, setUpNextQueue, setWaveMode, setGenreContinuation]);

  const continueGenreMix = useCallback(async (offerId) => {
    const continuation = genreContinuationRef.current;
    if (!continuation || !mountedRef.current) return false;
    if (offerId !== continuation.offerId) return false;
    if (!autoplayAfterQueueRef.current || getSettings()?.genreMixEndMode !== 'suggest') {
      setGenreContinuation(null);
      return false;
    }
    setGenreContinuation(null);
    setGenreError(null);
    const session = getOfflineSession();
    const offlineOnly = Boolean(session && getCurrentNetworkPolicy()?.isConnected === false);
    const parentPass = offlineOnly
      ? createGenrePass(continuation.parent, [...(genrePassRef.current?.accepted ?? [])])
      : continuation.pass;
    const epoch = ++queueEpochRef.current;
    const { valid, select } = queueTransition(session);
    isAdvancingRef.current = true;
    setIsLoading(true);
    try {
      let tracks = offlineOnly
        ? (await requestGenreBatch(parentPass, valid))?.tracks
        : continuation.tracks || (await requestGenreBatch(parentPass, valid))?.tracks;
      if (offlineOnly) tracks = await playableOfflineEntries(tracks, session);
      if (!valid() || !tracks?.length || !autoplayAfterQueueRef.current ||
          getSettings()?.genreMixEndMode !== 'suggest') return false;
      const [first, ...future] = tracks;
      const previousTrack = currentTrackRef.current;
      setCurrentTrack(first);
      const result = await select(first, 'genre', { offlineOnly });
      if (!valid()) return false;
      if (result?.error) {
        setCurrentTrack(previousTrack);
        if (previousTrack) void loadAndPlay(previousTrack);
        setGenreError({ code: 'playback', retryable: true });
        return false;
      }
      genrePassRef.current = parentPass;
      pendingGenrePassRef.current = null;
      setHistory(previousTrack
        ? [...historyRef.current, previousTrack].slice(-MAX_HISTORY)
        : historyRef.current);
      setUpNextQueue(future);
      cycleTracksRef.current = [...cycleTracksRef.current, first, ...future];
      recommendationsRef.current = new Set(future.map(queueKey));
      setGenreError(null);
      return true;
    } catch (error) {
      if (valid()) setGenreError({ code: 'transport', retryable: true });
      return false;
    } finally {
      if (epoch === queueEpochRef.current) {
        isAdvancingRef.current = false;
        setIsLoading(false);
      }
    }
  }, [requestGenreBatch, queueTransition, loadAndPlay, setCurrentTrack, setHistory, setUpNextQueue, setGenreContinuation, setGenreError]);

  const commitLocalQueue = useCallback((session, tracks, reserveIds) => {
    const queue = tracks.filter(track => !dislikeIdsRef.current.has(String(getTrackId(track))))
      .map(normalizeTrackDto).filter(Boolean);
    setUpNextQueue(queue);
    preparedQueueRef.current = { session, tracks: queueRef.current, reserveIds };
    recommendationsRef.current = new Set(queueRef.current.filter(track => track.queueOrigin !== 'manual').map(queueKey));
  }, [setUpNextQueue]);

  // While the current audio continues, replace unreachable recommendations
  // with verified downloads. Never overwrite edits or a newer server queue.
  useEffect(() => {
    const prepare = async () => {
      const session = getOfflineSession();
      const current = currentTrackRef.current;
      const future = queueRef.current;
      if (vibeRef.current || !session || !current || !currentRequestIdRef.current || !durableWaveRef.current || isAdvancingRef.current ||
          preparedQueueRef.current?.tracks === future || !awaitingRecommendationsRef.current) return;
      const epoch = queueEpochRef.current;
      const ready = await selectLocalWaveTracks(session, {
        current, future, history: historyRef.current, removedIds: removedQueueIdsRef.current,
      }).catch(() => null);
      if (!ready?.tracks.length || !mountedRef.current || !isOfflineSessionCurrent(session) ||
          !awaitingRecommendationsRef.current || isAdvancingRef.current || epoch !== queueEpochRef.current ||
          current !== currentTrackRef.current || future !== queueRef.current) return;
      const available = new Set(ready.tracks.map(track => String(getTrackId(track))));
      if (future.some(track => track.queueOrigin === 'manual' && !available.has(String(getTrackId(track))))) return;
      commitLocalQueue(session, ready.tracks, ready.reserveIds);
      saveCurrentWave();
    };
    if (retryAt && retryAt === waveRetryAtRef.current) void prepare();
    return subscribeNetworkPolicy(policy => {
      if (policy?.isConnected === false) void prepare();
    });
  }, [retryAt, commitLocalQueue, saveCurrentWave]);

  const advanceLocalWave = useCallback(async ({
    session, transition, current, future = [], previous, exclude = [], restart = false, readyReserve, startingRequest,
  }) => {
    const { valid } = transition;
    if (!restart && vibeRef.current) {
      // Only the active flow's playable occurrences qualify. Keep missing files
      // in the queue so a reconnect can still deliver them, including manual adds.
      const flow = vibeRef.current;
      const ready = await playableOfflineEntries(future, session);
      const dislikes = await getLocalDislikeIds(session);
      for (const track of ready) {
        if (!valid() || vibeRef.current !== flow) return false;
        if (track.queueOrigin !== 'manual' && (!isVibeTrack(flow, track) ||
            dislikes.has(String(getTrackId(track))) || dislikeIdsRef.current.has(String(getTrackId(track))))) continue;
        const result = await tryWaveTrack(transition, track, { offlineOnly: true });
        if (!valid() || vibeRef.current !== flow) return false;
        if (result?.error) continue;
        setUpNextQueue(queue => queue.filter(item => queueKey(item) !== queueKey(track)));
        setHistory(current ? [...previous, current].slice(-MAX_HISTORY) : previous);
        setWaveMode('reserve');
        saveCurrentWave();
        return true;
      }
      if (valid()) {
        setCurrentTrack(current);
        setWaveMode('empty');
      }
      return false;
    }
    // A queue built from verified downloads can advance without ranking the
    // library again on each skip. Refill before the last two tracks run out.
    const prepared = preparedQueueRef.current;
    const reuse = !restart && !exclude.length && future.length > 2 && prepared?.tracks === future &&
      prepared.session === session;
    const { tracks, reserveIds } = readyReserve ?? (reuse ? prepared : await selectLocalWaveTracks(session, {
      current: restart ? null : current,
      probes: restart ? waveSearch.restartProbes(playbackEpisodeRef.current) : [],
      future, history: previous, exclude, removedIds: restart ? [] : removedQueueIdsRef.current,
    }));
    for (const [index, track] of tracks.entries()) {
      if (!valid()) return false;
      const trackId = String(getTrackId(track));
      if (dislikeIdsRef.current.has(trackId) || (restart && waveSearch.probes.includes(trackId))) continue;
      // Rebuild the canonical cover path even for a formerly online queue.
      const next = normalizeTrackDto({ ...track, coverArt: null });
      if (!next) continue;
      const result = await tryWaveTrack(transition, next, { offlineOnly: true, startingRequest, opening: restart });
      if (!valid()) return false;
      if (result?.error) continue;
      if (restart) beginWaveSession(session);
      awaitingRecommendationsRef.current = true;
      const mode = reserveIds.has(trackId) ? 'reserve' : 'library';
      setWaveMode(mode);
      commitLocalQueue(session, tracks.slice(index + 1), reserveIds);
      if (restart) cycleTracksRef.current = [next, ...queueRef.current];
      setHistory(!restart && current ? [...previous, current].slice(-MAX_HISTORY) : previous);
      saveCurrentWave(restart);
      return true;
    }
    if (!readyReserve && valid()) {
      if (currentTrackRef.current !== current) setCurrentTrack(current);
      setWaveMode('empty');
    }
    return false;
  }, [beginWaveSession, tryWaveTrack, saveCurrentWave, setCurrentTrack, setUpNextQueue, commitLocalQueue, setHistory, setWaveMode]);

  // play() can resolve before AVPlayer receives any audio. Guard both a
  // stalled ticket and initial buffering, but never switch a heard track.
  const startingWaveId = networkUX.identityAvailable && networkUX.current?.source === 'remote' &&
    networkUX.current.status === 'starting' && networkUX.current.intent === 'play'
    ? networkUX.current.requestId : null;
  useEffect(() => {
    const episode = playbackEpisodeRef.current;
    if (vibeRef.current || queueRequestRef.current?.opening || !startingWaveId ||
        episode?.requestId !== startingWaveId || episode.context !== 'wave' ||
        !episode.session || !episode.recommended || confirmedRequestIdRef.current === startingWaveId) return;
    const session = episode.session;
    const command = transitionEpochRef.current;
    const timer = setTimeout(async () => {
      const pending = () => {
        defaultPlaybackCoordinator.syncPendingIntent?.();
        const state = defaultPlaybackCoordinator.getState().current;
        return mountedRef.current && isOfflineSessionCurrent(session) &&
          currentRequestIdRef.current === startingWaveId && transitionEpochRef.current === command &&
          confirmedRequestIdRef.current !== startingWaveId && state?.intent === 'play' &&
          state?.requestId === startingWaveId && state.source === 'remote' && state.status === 'starting';
      };
      if (vibeRef.current || queueRequestRef.current?.opening || !pending() ||
          (!episode.waveOpening && !durableWaveRef.current)) return;
      const epoch = queueEpochRef.current;
      const opening = episode.waveOpening;
      const current = currentTrackRef.current;
      const previous = pendingWaveSelectionRef.current?.history ?? historyRef.current;
      const future = pendingWaveSelectionRef.current ? [] : queueRef.current;
      const ready = await selectLocalWaveTracks(session, {
        current: opening ? null : current, future, history: previous,
        probes: opening ? waveSearch.probes : [],
        exclude: [current], removedIds: removedQueueIdsRef.current,
      }).catch(() => null);
      if (!ready?.tracks.length || !pending() || epoch !== queueEpochRef.current) return;
      // Supersede the stalled selection just as a manual skip would.
      const nextEpoch = ++queueEpochRef.current;
      const transition = queueTransition(session);
      isAdvancingRef.current = true;
      deferWave();
      try {
        await advanceLocalWave({ session, transition, current, previous, future, restart: opening, readyReserve: ready });
      } finally {
        if (nextEpoch === queueEpochRef.current) {
          isAdvancingRef.current = false;
          setIsLoading(false);
          if (refreshWaveAfterAdvanceRef.current) refreshFutureWave(refreshWaveAfterAdvanceRef.current);
        }
      }
    }, WAVE_MEDIA_DELAY_MS);
    return () => clearTimeout(timer);
  }, [startingWaveId, advanceLocalWave, queueTransition, deferWave, refreshFutureWave, waveSearch]);

  const fetchNextTrack = useCallback(
    async ({ finished = false, forceLocal = false, retryGenre = false, afterDislike = false } = {}) => {
      const currentTrack = currentTrackRef.current;
      let upNextQueue = queueRef.current;
      const history = historyRef.current;
      if (!mountedRef.current || !currentTrack || !currentRequestIdRef.current)
        return;
      if (isAdvancingRef.current) {
        if (finished || forceLocal || !upNextQueue.length) return;
        // A manual skip can supersede an unfinished selection with a known next track.
        queueEpochRef.current += 1;
        queueRequestRef.current?.controller.abort();
      }
      isAdvancingRef.current = true;
      const epoch = queueEpochRef.current;
      const session = getOfflineSession();
      const transition = queueTransition(session);
      const { valid } = transition;
      const flow = vibeRef.current;
      const episode = playbackEpisodeRef.current;
      if (flow && !forceLocal && !afterDislike && isVibeTrack(flow, currentTrack) &&
          (finished || (!episode?.finished && !defaultPlaybackCoordinator.getState().current?.error)) &&
          episode && !episode.vibeOutcome && episode.requestId === currentRequestIdRef.current) {
        episode.vibeOutcome = true;
        recordVibeEvent(flow, currentTrack, finished ? 'finish' : 'skip');
        saveCurrentWave();
      }
      if (!flow && durableWaveRef.current && !finished && !forceLocal)
        waveSearch.skip(playbackEpisodeRef.current);
      const advanceLocal = (exclude = []) => advanceLocalWave({
        session, transition, current: currentTrack, future: queueRef.current, previous: history, exclude,
      });

      try {
        setIsLoading(true);
        // The last download can finish just before its refill arrives. Join
        // that bounded request without interrupting an available local track.
        if (!flow && durableWaveRef.current && !forceLocal && !upNextQueue.length &&
            awaitingRecommendationsRef.current && canRequestWave()) {
          const pending = pendingQueueResponse();
          if (pending) {
            await pending;
            if (!valid() || (finished && intentRef.current !== 'play')) return;
            upNextQueue = queueRef.current;
          }
        }
        const localOnly = flow ? getCurrentNetworkPolicy()?.isConnected === false
          : !canRequestWave() || awaitingRecommendationsRef.current;
        if (durableWaveRef.current && (forceLocal || localOnly)) {
          if (canRequestWave()) refreshWaveAfterAdvanceRef.current ||= 'resume';
          if (await advanceLocal(forceLocal ? [currentTrack] : [])) return;
          if (!valid()) return;
          intentRef.current = 'pause';
          defaultPlaybackCoordinator.setIntent(player, { type: 'pause', requestId: currentRequestIdRef.current });
          return;
        }
        if (finished && !retryGenre && repeatModeRef.current === 'one' &&
          (!isWaveSessionRef.current || !dislikeIdsRef.current.has(String(getTrackId(currentTrack))))) {
          await loadAndPlay(currentTrack, playbackEpisodeRef.current?.context);
          return;
        }
        let candidates = upNextQueue;
        let genrePassToCommit = null;

        // A network to offline transition can leave an online page in the
        // queue. Keep only occurrences whose files still belong to this user.
        if (genrePassRef.current && session && getCurrentNetworkPolicy()?.isConnected === false && upNextQueue.length) {
          candidates = await playableOfflineEntries(upNextQueue, session);
          if (!valid()) return;
          if (candidates.length !== upNextQueue.length) {
            const before = new Set(upNextQueue.map(queueKey));
            const after = new Set(candidates.map(queueKey));
            cycleTracksRef.current = cycleTracksRef.current.filter(track =>
              !before.has(queueKey(track)) || after.has(queueKey(track)) || track === currentTrack,
            );
            setUpNextQueue(candidates);
          }
        }

        if (genrePassRef.current)
          genrePassRef.current.accepted.add(String(getTrackId(currentTrack)));

        if (candidates.length === 0 && repeatModeRef.current === 'all' && !genrePassRef.current) {
          const cycle = cycleTracksRef.current.length
            ? cycleTracksRef.current
            : [currentTrack];
          candidates = unshuffledRef.current ? shuffledTracks(cycle) : cycle;
          if (isWaveSessionRef.current)
            candidates = candidates.filter((track) => !dislikeIdsRef.current.has(String(getTrackId(track))));
        }

        // A genre source owns its continuation. Page boundaries are invisible
        // to repeat and never fall through to the global similar-track queue.
        if (candidates.length === 0 && genrePassRef.current) {
          const pass = genrePassRef.current;
          if (!pass.exhausted) {
            try {
              const batch = await requestGenreBatch(pass, valid);
              if (!batch) return;
              if (finished && !retryGenre && repeatModeRef.current === 'one') {
                await loadAndPlay(currentTrack, playbackEpisodeRef.current?.context);
                return;
              }
              candidates = batch.tracks;
              genrePassToCommit = batch.pass;
            } catch (error) {
              if (!valid()) return;
              console.warn('Failed to continue genre mix:', error.message);
              setGenreError({ code: 'transport', retryable: true });
              intentRef.current = 'pause';
              defaultPlaybackCoordinator.setIntent(player, { type: 'pause', requestId: currentRequestIdRef.current });
              return;
            }
            if (!valid()) return;
            if (candidates?.length) {
              cycleTracksRef.current = [...cycleTracksRef.current, ...candidates];
            } else if (genrePassToCommit) {
              genrePassRef.current = genrePassToCommit;
              genrePassToCommit = null;
            }
          }
          if (!candidates?.length && genrePassRef.current?.exhausted) {
            const setting = getSettings()?.genreMixEndMode;
            const parent = pass.scope?.kind === 'style' && pass.scope?.parent_id
              ? {
                ...(pass.scope.parent || {}),
                kind: 'family', id: pass.scope.parent_id,
                name_ru: pass.scope.parent?.name_ru || pass.scope.parent_name_ru,
                name_en: pass.scope.parent?.name_en || pass.scope.parent_name_en,
              } : pass.scope?.parent;
            const mayContinue = parent?.kind === 'family' && parent.id;
            if (genrePassToCommit) {
              genrePassRef.current = genrePassToCommit;
              genrePassToCommit = null;
            }
            if (repeatModeRef.current === 'all' && cycleTracksRef.current.length) {
              candidates = unshuffledRef.current ? shuffledTracks(cycleTracksRef.current) : [...cycleTracksRef.current];
            } else if (autoplayAfterQueueRef.current && mayContinue && setting === 'parent') {
              const parentPass = createGenrePass(parent, [...genrePassRef.current.accepted]);
              try {
                const batch = await requestGenreBatch(parentPass, valid);
                if (!valid()) return;
                if (finished && !retryGenre && repeatModeRef.current === 'one') {
                  await loadAndPlay(currentTrack, playbackEpisodeRef.current?.context);
                  return;
                }
                const currentMode = getSettings()?.genreMixEndMode;
                if (!autoplayAfterQueueRef.current || currentMode !== 'parent') {
                  if (autoplayAfterQueueRef.current && currentMode === 'suggest' && batch?.tracks.length) {
                    setGenreContinuation({ offerId: batch.pass.runId, parent, pass: batch.pass, tracks: batch.tracks });
                  }
                  intentRef.current = 'pause';
                  defaultPlaybackCoordinator.setIntent(player, { type: 'pause', requestId: currentRequestIdRef.current });
                  return;
                }
                candidates = batch?.tracks ?? [];
                if (candidates.length) {
                  genrePassToCommit = batch.pass;
                  cycleTracksRef.current = [...cycleTracksRef.current, ...candidates];
                }
                else if (batch?.pass) genrePassRef.current = batch.pass;
              } catch (error) {
                if (!valid()) return;
                console.warn('Failed to continue parent genre mix:', error.message);
                intentRef.current = 'pause';
                defaultPlaybackCoordinator.setIntent(player, { type: 'pause', requestId: currentRequestIdRef.current });
                return;
              }
            } else if (autoplayAfterQueueRef.current && mayContinue && setting !== 'stop') {
              const parentPass = createGenrePass(parent, [...genrePassRef.current.accepted]);
              try {
                const batch = await requestGenreBatch(parentPass, valid);
                if (!valid()) return;
                if (finished && !retryGenre && repeatModeRef.current === 'one') {
                  await loadAndPlay(currentTrack, playbackEpisodeRef.current?.context);
                  return;
                }
                if (autoplayAfterQueueRef.current && getSettings()?.genreMixEndMode === 'suggest' && batch?.tracks.length) {
                  setGenreContinuation({ offerId: batch.pass.runId, parent, pass: batch.pass, tracks: batch.tracks });
                }
              } catch (error) {
                if (valid()) setGenreError({ code: 'transport', retryable: true });
              }
              intentRef.current = 'pause';
              defaultPlaybackCoordinator.setIntent(player, { type: 'pause', requestId: currentRequestIdRef.current });
              return;
            }
          }
        }

        // A collection remains ordered until its final track has finished.
        if (
          candidates.length === 0 &&
          !genrePassRef.current &&
          autoplayAfterQueueRef.current &&
          repeatModeRef.current === 'off'
        ) {
          if (!flow && durableWaveRef.current && await advanceLocal()) {
            refreshWaveAfterAdvanceRef.current ||= 'resume';
            return;
          }
          if (!valid()) return;
          candidates = await fetchQueue(getTrackId(currentTrack), {
            excludeIds: history.map(getTrackId).filter((id) => id !== null),
            queuedIds: [],
          });
          if (!valid()) return;
          isWaveSessionRef.current = true;
          if (flow) candidates = queueRef.current;
        }

        const nextTrack = candidates[0];
        if (nextTrack) {
          if (genrePassToCommit) pendingGenrePassRef.current = genrePassToCommit;
          const newQueue = candidates.slice(1);
          // Slicing the active queue preserves every remaining occurrence and rating.
          if (candidates === queueRef.current) commitPreparedQueue(newQueue);
          else setUpNextQueue(newQueue);
          setHistory((prev) => [...prev, currentTrack].slice(-MAX_HISTORY));
          const nextTrackId = getTrackId(nextTrack);
          const currentTrackId = getTrackId(currentTrack);

          currentTrackRef.current = nextTrack;
          setCurrentTrack(nextTrack);
          if (durableWaveRef.current) setWaveMode('online');
          const genreOfflineOnly = Boolean(genrePassRef.current && session &&
            getCurrentNetworkPolicy()?.isConnected === false);
          const playPromise = transition.select(nextTrack, undefined, { offlineOnly: genreOfflineOnly });

          if (
            isWaveSessionRef.current &&
            autoplayAfterQueueRef.current &&
            repeatModeRef.current === 'off' &&
            newQueue.length < 3
          ) {
            fetchQueue(nextTrackId, {
              excludeIds: [
                ...history.map(getTrackId).filter((id) => id !== null),
                currentTrackId,
              ],
              queuedIds: newQueue.map(getTrackId).filter((id) => id !== null),
            });
          }

          const result = await playPromise;
          if (!valid()) return;
          if (result?.error && genrePassRef.current) {
            setGenreError({ code: 'playback', retryable: true });
          } else if (pendingGenrePassRef.current) {
            genrePassRef.current = pendingGenrePassRef.current;
            pendingGenrePassRef.current = null;
            setGenreError(null);
          }
          if (durableWaveRef.current && result?.error) {
            deferWave();
            awaitingRecommendationsRef.current = true;
            await advanceLocal([nextTrack]);
          }
        } else {
          intentRef.current = 'pause';
          defaultPlaybackCoordinator.setIntent(player, {
            type: 'pause',
            requestId: currentRequestIdRef.current,
          });
        }
      } finally {
        if (epoch === queueEpochRef.current) {
          setIsLoading(false);
          isAdvancingRef.current = false;
          if (refreshWaveAfterAdvanceRef.current) refreshFutureWave(refreshWaveAfterAdvanceRef.current);
        }
      }
    },
    [player, loadAndPlay, queueTransition, fetchQueue, pendingQueueResponse, refreshFutureWave, setHistory, setCurrentTrack, setUpNextQueue, commitPreparedQueue, advanceLocalWave, canRequestWave, setWaveMode, deferWave, waveSearch, saveCurrentWave],
  );

  const fetchNextTrackRef = useRef(fetchNextTrack);
  const playPreviousTrackRef = useRef(playPreviousTrack);

  useEffect(() => {
    fetchNextTrackRef.current = fetchNextTrack;
  }, [fetchNextTrack]);

  useEffect(() => {
    playPreviousTrackRef.current = playPreviousTrack;
  }, [playPreviousTrack]);

  const retryCurrent = useCallback((automatic = false) => {
    if (!mountedRef.current || !currentRequestIdRef.current) return Promise.resolve();
    const requestId = currentRequestIdRef.current;
    const queueEpoch = queueEpochRef.current;
    const retryPromise = defaultPlaybackCoordinator.retryCurrent(player, {
      requestId: currentRequestIdRef.current,
      authEpoch: authEpochRef.current,
      getHeaders: getAuthHeaders,
      automatic,
    });
    void retryPromise.then((result) => {
      if (requestId === currentRequestIdRef.current && queueEpoch === queueEpochRef.current &&
          !result?.error && pendingGenrePassRef.current) {
        genrePassRef.current = pendingGenrePassRef.current;
        pendingGenrePassRef.current = null;
        setGenreError(null);
      }
    }).catch(() => {});
    return retryPromise;
  }, [player]);

  const retryGenreMix = useCallback(() => {
    const pendingStart = pendingGenreStartRef.current;
    if (pendingStart)
      return startGenreMix(pendingStart.scope, { retry: true });
    if (genreError?.code === 'playback') return retryCurrent();
    if (!genrePassRef.current || queueRef.current.length || !currentTrackRef.current) return false;
    return fetchNextTrackRef.current({ finished: true, retryGenre: true });
  }, [genreError, retryCurrent, startGenreMix]);

  useEffect(() => {
    const state = networkUX.current;
    if (!mountedRef.current || !state?.requestId ||
        state.requestId !== currentRequestIdRef.current || !state.error) return;
    if (state.intent === 'play' && state.error.retryable && !offlineOnlyRef.current &&
        automaticRecoveryRef.current !== state.requestId &&
        (state.error.holdTrack || state.error.kind === 'transient')) {
      automaticRecoveryRef.current = state.requestId;
      void retryCurrent(true);
      return;
    }
    if (state.intent !== 'play' || !durableWaveRef.current || waveModeRef.current === 'empty' || state.status !== 'error' ||
        state.error.holdTrack || waveErrorRef.current === state.requestId ||
        isAdvancingRef.current || pendingWaveSelectionRef.current) return;
    waveErrorRef.current = state.requestId;
    // A terminal source failure ends this episode without a listening outcome.
    playbackEpisodeRef.current = null;
    deferWave();
    awaitingRecommendationsRef.current = true;
    void fetchNextTrackRef.current?.({ forceLocal: true });
  }, [networkUX.current, retryCurrent, deferWave]);

  // Direct transport: React status snapshots can skip a one-event error/finish.
  useEffect(() => {
    mountedRef.current = true;
    const capable = () =>
      defaultPlaybackCoordinator.getState().identityAvailable === true;
    const validSelection = () =>
      mountedRef.current && currentRequestIdRef.current;
    const onStatus = (event) => {
      if (!validSelection()) return;
      const requestId = currentRequestIdRef.current;
      const result = defaultPlaybackCoordinator.handleNativeStatus(
        player,
        event,
      );
      if (!result.accepted || requestId !== currentRequestIdRef.current) return;
      if (
        result.intent === 'pause' ||
        (event.nativeEvent === 'seekIntent' && event.seekOrigin === 'user')
      ) {
        transitionEpochRef.current += 1;
      }
      intentRef.current = result.intent || intentRef.current;
      if (Number.isFinite(event.currentTime))
        currentTimeRef.current = event.currentTime;
      // Each selection has a fresh ID. Retries reuse it, and only the active
      // selection can pass both the coordinator and the post-callback check.
      if (result.didStart && result.requestId === requestId && confirmedRequestIdRef.current !== requestId) {
        confirmedRequestIdRef.current = requestId;
        const trackId = getTrackId(currentTrackRef.current);
        if (trackId !== null)
          recordPlayStart(trackId, { retry: 1 }).catch(() => {});
      }
      const episode = playbackEpisodeRef.current;
      if (episode?.requestId === requestId && result.requestId === requestId) {
        observePlayback(episode, event, result.intent);
        if (episode.waveOpening && !episode.heard && (result.didStart || episode.play)) {
          const trace = currentTrackRef.current?.wave_trace;
          const prepare = !currentTrackRef.current?.vibeSessionId &&
            canRequestWave() && trace?.source === 'group' && trace.allow_preview !== false;
          waveSearch.heard(episode, prepare ? (probes, signal) => requestWave(buildWaveQueueUrl(null, {
            mode: 'start', preview: true, probes, limit: 8, previousTrackId: episode.trackId,
            excludeIds: [...dislikeIdsRef.current, ...historyRef.current.map(getTrackId), episode.trackId],
          }), signal) : null);
        }
        if (result.didFinish) {
          episode.finishRevision = event.intentRevision;
          if (episode.listenSeconds > 0) waveSearch.finish(episode);
          completePlayback(episode, 'finish');
        } else if (episode.finished === 'finish' && event.nativeEvent === 'intent' &&
          event.nativeIntent === 'play' && event.intentRevision > episode.finishRevision) {
          transitionEpochRef.current += 1;
          invalidateQueueRequest();
          loadAndPlay(currentTrackRef.current, episode.context);
        }
      }
      if (result.didFinish) fetchNextTrackRef.current?.({ finished: true });
    };
    const onSkip = (callback, event) => {
      if (!validSelection()) return;
      if (
        capable() &&
        !defaultPlaybackCoordinator.handleNativeStatus(player, event).accepted
      )
        return;
      callback.current?.();
    };
    const statusSub = player?.addListener?.('playbackStatusUpdate', onStatus);
    const nextSub = player?.addListener?.('nextTrack', (event) =>
      onSkip(fetchNextTrackRef, event),
    );
    const prevSub = player?.addListener?.('previousTrack', (event) =>
      onSkip(playPreviousTrackRef, event),
    );
    return () => {
      mountedRef.current = false;
      waveSearch.reset();
      queueRequestRef.current?.controller.abort();
      playbackEpisodeRef.current = null;
      currentRequestIdRef.current = null;
      playbackRequestRef.current += 1;
      queueEpochRef.current += 1;
      intentRef.current = 'pause';
      statusSub?.remove?.();
      nextSub?.remove?.();
      prevSub?.remove?.();
      defaultPlaybackCoordinator.cancelCurrent('unmount', player);
    };
  }, [player, invalidateQueueRequest, loadAndPlay, waveSearch, canRequestWave]);

  // Old binaries retain completion presentation, without v1 recovery attribution.
  useEffect(() => {
    if (
      !defaultPlaybackCoordinator.getState().identityAvailable &&
      status?.didJustFinish &&
      currentRequestIdRef.current
    ) {
      fetchNextTrackRef.current?.({ finished: true });
    }
  }, [player, status?.didJustFinish]);

  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener('PUUK_TRACK_UPDATED', (updated) => {
      if (getTrackId(updated) === null) return;
      // Each occurrence keeps its playlist position, rating and queue identity.
      const patch = {};
      for (const field of [
        'title', 'artist', 'artist_id', 'artists', 'artists_revision',
        'album', 'album_id', 'album_artist', 'album_artists', 'album_artists_revision',
        'track_number', 'album_track_position', 'disc_number', 'year', 'genre',
        'lyrics', 'has_lyrics', 'coverArt', 'cover_version', 'cover_color',
        'has_cover', 'content_version', 'duration', 'format', 'bitrate',
        'sample_rate', 'channels', 'file_size', 'normalization_gain_db',
        'loudness_status', 'loudness_lufs', 'true_peak_db',
      ]) {
        if (updated[field] !== undefined) patch[field] = updated[field];
      }
      const replacements = new Map();
      const merge = (track) => {
        if (!track || !areTrackIdsEqual(track, updated)) return track;
        if (!replacements.has(track))
          replacements.set(track, carryQueueIdentity(track, { ...track, ...patch }));
        return replacements.get(track);
      };
      cycleTracksRef.current = mapChangedTracks(cycleTracksRef.current, merge);
      if (unshuffledRef.current)
        unshuffledRef.current = mapChangedTracks(unshuffledRef.current, merge);
      setCurrentTrack(merge);
      patchQueuedTracks(merge);
      setHistory((previous) => mapChangedTracks(previous, merge));
    });
    return () => subscription.remove();
  }, [setCurrentTrack, patchQueuedTracks, setHistory]);

  useEffect(() => {
    const subscription = DeviceEventEmitter.addListener('PUUK_TRACK_REPLACED', (updated) => {
      const id = getTrackId(updated);
      if (id === null) return;
      defaultAudioCache.remove(String(id)).catch(() => {});
      mediaDelivery.invalidateTrack(id);
      if (areTrackIdsEqual(currentTrackRef.current, updated)) {
        const merged = projectRating({ ...currentTrackRef.current, ...updated });
        currentTrackRef.current = merged;
        setCurrentTrack(merged);
        if (getPlaybackSnapshot(player)?.playing) {
          loadAndPlay(merged);
        } else {
          currentRequestIdRef.current = null;
          try {
            player?.pause?.();
          } catch {}
        }
      }
    });
    return () => subscription.remove();
  }, [loadAndPlay, player, projectRating, setCurrentTrack]);

  const togglePlayPause = useCallback(() => {
    if (!mountedRef.current) return;
    if (!currentRequestIdRef.current) {
      const restoredTrack = currentTrackRef.current;
      const session = getOfflineSession();
      if (getTrackId(restoredTrack) !== null && session) {
        if (durableWaveRef.current && (vibeRef.current
          ? getCurrentNetworkPolicy()?.isConnected === false
          : !canRequestWave() || awaitingRecommendationsRef.current)) {
          const transition = queueTransition(session);
          return readMediaKey(session, getTrackId(restoredTrack)).then((key) => {
            if (!transition.valid()) return;
            if (key) return loadAndPlay(restoredTrack, undefined, { offlineOnly: true });
            return advanceLocalWave({
              session, transition, current: restoredTrack, future: queueRef.current, previous: historyRef.current,
            });
          });
        }
        return loadAndPlay(restoredTrack, durableWaveRef.current ? undefined : 'manual');
      }
      return;
    }
    const current = defaultPlaybackCoordinator.getState().current;
    if (current?.error) {
      if (!current.error.retryable) return;
      if (!offlineOnlyRef.current) return retryCurrent();
      return loadAndPlay(currentTrackRef.current, playbackEpisodeRef.current?.context, {
        offlineOnly: offlineOnlyRef.current,
      });
    }
    const type =
      (current?.intent || intentRef.current) === 'play' ? 'pause' : 'play';
    if (type === 'play' && playbackEpisodeRef.current?.finished === 'finish') {
      const { context } = playbackEpisodeRef.current;
      invalidateQueueRequest();
      return loadAndPlay(currentTrackRef.current, context);
    }
    transitionEpochRef.current += 1;
    intentRef.current = type;
    return defaultPlaybackCoordinator.setIntent(player, {
      type,
      requestId: currentRequestIdRef.current,
    });
  }, [player, invalidateQueueRequest, loadAndPlay, queueTransition, advanceLocalWave, canRequestWave, retryCurrent]);

  const retryPreload = useCallback(() => {
    if (retryPreloadRef.current) return retryPreloadRef.current;
    const request = currentRequestIdRef.current;
    const authEpoch = authEpochRef.current;
    const queueEpoch = queueEpochRef.current;
    if (!mountedRef.current || !request) return Promise.resolve();
    const pending = getAuthHeaders()
      .then((headers) => {
        if (
          mountedRef.current &&
          request === currentRequestIdRef.current &&
          authEpoch === authEpochRef.current &&
          queueEpoch === queueEpochRef.current
        ) {
          defaultPlaybackCoordinator.updateQueue(
            currentTrackRef.current,
            queueRef.current,
            { headers, force: true },
          );
        }
      })
      .catch(() => {})
      .finally(() => {
        if (retryPreloadRef.current === pending) retryPreloadRef.current = null;
      });
    retryPreloadRef.current = pending;
    return pending;
  }, []);

  const playTrack = useCallback(
    (track, { source = 'single', queueIndex } = {}) => {
      if (!mountedRef.current || !track) return;
      const trackId = getTrackId(track);
      if (trackId === null) return;
      const activeTrack = currentTrackRef.current;
      const currentId = getTrackId(activeTrack);
      const previousHistory = historyRef.current;

      if (activeTrack && !areTrackIdsEqual(activeTrack, trackId)) {
        setHistory((prev) => [...prev, activeTrack].slice(-MAX_HISTORY));
      }
      if ((!activeTrack || !areTrackIdsEqual(activeTrack, trackId)) && !(source === 'queue' && vibeRef.current)) {
        const newSession =
          'track_' +
          Date.now().toString(36) +
          '_' +
          Math.random().toString(36).slice(2, 6);
        sessionIdRef.current = newSession;
        setPlaybackSessionId(newSession);
      }
      currentTrackRef.current = track;
      if (source !== 'queue') {
        vibeRef.current = null;
        genrePassRef.current = null;
        pendingGenrePassRef.current = null;
        pendingGenreStartRef.current = null;
        genreRequestInFlightRef.current = null;
        setGenreError(null);
        setGenreContinuation(null);
        durableWaveRef.current = false;
        setWaveMode('idle');
        awaitingRecommendationsRef.current = false;
        isWaveSessionRef.current = source === 'search';
        autoplayAfterQueueRef.current = source === 'search';
        collectionTracksRef.current = [];
        removedQueueIdsRef.current.clear();
        cycleTracksRef.current = [track];
        unshuffledRef.current = null;
        setShuffleEnabled(false);
        setAutoplayEnabled(autoplayAfterQueueRef.current);
        undoRef.current = null;
        setQueueUndo(null);
      }
      setCurrentTrack(track);
      loadAndPlay(track, source === 'queue' ? undefined : 'manual');
      // Инвалидируем ответы старой очереди до запуска нового запроса.
      // Иначе fetchQueue захватит уже устаревшую эпоху и сможет примешать
      // старый ответ к новой сессии воспроизведения.
      queueEpochRef.current += 1;
      isAdvancingRef.current = false;
      setIsLoading(false);
      commitPreparedQueue(
        source === 'queue' ? queueRef.current.slice(queueIndex + 1) : [],
      );
      if (source === 'search')
        fetchQueue(trackId, {
          excludeIds: [
            ...previousHistory.map(getTrackId).filter((id) => id !== null),
            currentId,
          ],
          queuedIds: [],
        });
    },
    [
      setCurrentTrack,
      setHistory,
      commitPreparedQueue,
      fetchQueue,
      loadAndPlay,
      setWaveMode,
    ],
  );

  const playTrackList = useCallback(
    (trackList, startIndex = 0, { shuffle = false } = {}) => {
      if (!mountedRef.current || !trackList || trackList.length === 0) return;
      const shouldShuffle = shuffle && trackList.length > 1;
      const selectedIndex = shouldShuffle
        ? Math.floor(Math.random() * trackList.length)
        : startIndex;
      const track = trackList[selectedIndex];
      if (!track) return;
      const trackId = getTrackId(track);
      if (trackId === null) return;
      const newSession =
        'list_' +
        Date.now().toString(36) +
        '_' +
        Math.random().toString(36).slice(2, 6);
      sessionIdRef.current = newSession;
      setPlaybackSessionId(newSession);
      currentTrackRef.current = track;
      vibeRef.current = null;
      durableWaveRef.current = false;
      genrePassRef.current = null;
      pendingGenrePassRef.current = null;
      pendingGenreStartRef.current = null;
      genreRequestInFlightRef.current = null;
      setGenreError(null);
      setGenreContinuation(null);
      setWaveMode('idle');
      awaitingRecommendationsRef.current = false;
      isWaveSessionRef.current = false;
      autoplayAfterQueueRef.current = true;
      setAutoplayEnabled(true);
      cycleTracksRef.current = [];
      recommendationsRef.current.clear();
      removedQueueIdsRef.current.clear();
      undoRef.current = null;
      setQueueUndo(null);
      queueEpochRef.current += 1;
      isAdvancingRef.current = false;
      setIsLoading(false);
      setCurrentTrack(track);
      loadAndPlay(currentTrackRef.current, 'manual');

      // Keep stable DTOs for ordinary rows. Only repeated references need a
      // distinct occurrence for move, remove and undo in this new queue.
      const seen = new Set();
      const occurrences = trackList.map((item, index) => {
        if (index === selectedIndex) return currentTrackRef.current;
        if (item === track || seen.has(item)) return { ...item };
        seen.add(item);
        return item;
      });
      const ordered = shouldShuffle ? projectTrackRatings(occurrences) : occurrences;
      const upcoming = shouldShuffle
        ? ordered.filter((_, index) => index !== selectedIndex)
        : projectTrackRatings(ordered.slice(selectedIndex + 1));
      cycleTracksRef.current = ordered;
      collectionTracksRef.current = occurrences;
      unshuffledRef.current = shouldShuffle ? upcoming : null;
      setShuffleEnabled(shouldShuffle);
      setHistory(shouldShuffle ? [] : ordered.slice(Math.max(0, selectedIndex - MAX_HISTORY), selectedIndex));
      commitPreparedQueue(shouldShuffle ? shuffledTracks(upcoming) : upcoming);
    },
    [commitPreparedQueue, loadAndPlay, projectTrackRatings, setCurrentTrack, setHistory, setWaveMode],
  );

  const applyRatingProjection = useCallback(() => {
    const favorites = favoriteIdsRef.current;
    const overlay = new Map(ratingOverlayRef.current);
    setRowLikeReader(() => (track, fallback) => trackIsLiked(track, favorites, overlay, fallback));
    setFavoriteIds(overlayFavoriteIds(favorites, overlay.values()));
    const dislikes = overlayDislikeIds(
      serverDislikeIdsRef.current, ratingOverlayRef.current.values(),
    );
    dislikeIdsRef.current = dislikes;
    setDislikeIds(dislikes);
    setCurrentTrack((track) => track);
    setTracks(projectTrackRatings);
    setHistory((tracks) => tracks);
    setUpNextQueue((tracks) => {
      if (!recommendationsRef.current.size || (!dislikes.size && vibeRef.current?.vibe !== 'discoveries')) return tracks;
      const candidates = tracks.filter((track) =>
        !recommendationsRef.current.has(queueKey(track)) ||
        (!dislikes.has(String(getTrackId(track))) &&
          !(vibeRef.current?.vibe === 'discoveries' && projectRating(track).is_liked)),
      );
      return candidates.length === tracks.length ? tracks : candidates;
    });
  }, [projectRating, projectTrackRatings, setTracks, setCurrentTrack, setHistory, setUpNextQueue]);

  const syncProjectionRef = useRef(null);
  syncProjectionRef.current = (event) => {
    const { type, session } = event;
    if (type === 'closed' || type === 'opened') {
      ratingOverlayRef.current.clear();
      favoriteIdsRef.current = null;
      setFavoriteIds(null);
      setRowLikeReader(() => readTrackLike);
      serverDislikeIdsRef.current = new Set();
      ratingWritesRef.current.clear();
      setOptimisticLikes(new Map());
      setDislikePending(false);
      setDislikeIds(new Set());
      dislikeIdsRef.current = new Set();
      return;
    }
    if (!isOfflineSessionCurrent(session)) return;
    if (type === 'ratings-refreshed') {
      const favorites = new Set(event.favoriteIds);
      const dislikes = new Set(event.dislikes.map(String));
      // Feedback for a completed track need not walk every queue entry. A
      // remounted player can still need the snapshot even if SQLite matches.
      if (event.unchangedPlayback && !event.overlay.length && !ratingOverlayRef.current.size &&
          sameRatingIds(favoriteIdsRef.current, favorites) &&
          sameRatingIds(serverDislikeIdsRef.current, dislikes)) return;
      favoriteIdsRef.current = favorites;
      serverDislikeIdsRef.current = dislikes;
      const incoming = new Map(event.overlay.map((entry) => [entry.trackId, entry]));
      // Keep commits observed after this refresh started its final SQLite read.
      for (const [id, entry] of ratingOverlayRef.current) {
        if (event.reconciled?.has(entry.operationId)) continue;
        if (entry.revision > (incoming.get(id)?.revision ?? 0)) incoming.set(id, entry);
      }
      ratingOverlayRef.current = incoming;
    } else if (type === 'rating' || type === 'rating-overlay') {
      if (event.snapshot && !favoriteIdsRef.current) {
        favoriteIdsRef.current = new Set(event.snapshot.favoriteIds);
        serverDislikeIdsRef.current = new Set(event.snapshot.dislikes.map(String));
      }
      for (const entry of event.overlay || [event.entry]) {
        const existing = ratingOverlayRef.current.get(entry.trackId);
        if (!existing || existing.revision <= entry.revision)
          ratingOverlayRef.current.set(entry.trackId, entry);
      }
    } else if (type === 'interactions-drained') {
      reconnectPendingRef.current = false;
      // Feedback affects the next refill. A drain can also signal that the
      // connection is usable again after playing from the local reserve.
      if (!awaitingRecommendationsRef.current &&
          (queueRef.current.length || !autoplayAfterQueueRef.current || undoRef.current)) return;
      waveRetryAtRef.current = 0;
      refreshFutureWave('sync');
      return;
    } else return;
    applyRatingProjection();
  };

  useEffect(() => {
    const unsubscribe = subscribeOfflineIndex((event) => syncProjectionRef.current(event));
    const stop = startOutboxSync();
    return () => {
      unsubscribe();
      stop();
    };
  }, []);

  const toggleRating = useCallback(async (track, target, displayedLike) => {
    const session = getOfflineSession();
    const id = getTrackId(track);
    if (!session || id === null || !mountedRef.current) return;
    const key = String(id);
    const writes = ratingWritesRef.current;
    if (writes.has(key)) return;
    const active = areTrackIdsEqual(currentTrackRef.current, id);
    const flow = vibeRef.current;
    const ratedTrack = active && track?.queueOrigin !== 'manual' ? currentTrackRef.current : track;
    const selection = currentRequestIdRef.current;
    const write = { target };
    writes.set(key, write);
    // App hearts send the state the user tapped. The lock-screen command
    // provides only a selection, so it still resolves the persisted rating.
    const nextLike = target === 'like' && typeof displayedLike === 'boolean'
      ? !displayedLike
      : undefined;
    if (nextLike !== undefined) {
      setOptimisticLikes(previous => new Map(previous).set(key, nextLike));
    }
    if (target === 'dislike') setDislikePending(true);
    if (active) {
      if (player?.setFavoritePending) player.setFavoritePending(selection || '', true);
      else player?.setFavoriteState?.(selection || '', !!currentTrackRef.current.is_liked, false);
    }
    try {
      let nextRating = nextLike ? 'like' : 'neutral';
      if (nextLike === undefined) {
        const rating = (await getRatingOverlay(session, key)).find((entry) =>
          entry.trackId === key && ['pending', 'synced'].includes(entry.state),
        );
        if (!mountedRef.current || !isOfflineSessionCurrent(session)) return;
        const latestTrack = areTrackIdsEqual(currentTrackRef.current, id) ? currentTrackRef.current : track;
        const alreadyRated = rating ? rating.rating === target : target === 'like'
          ? !!projectRating(latestTrack)?.is_liked
          : dislikeIdsRef.current.has(key);
        nextRating = alreadyRated ? 'neutral' : target;
      }
      await saveRatingWithFeedback(session, track, nextRating);
      if (nextRating === 'like' && flow && flow === vibeRef.current &&
          isOfflineSessionCurrent(session) && isVibeTrack(flow, ratedTrack)) {
        recordVibeEvent(flow, ratedTrack, 'like');
        saveCurrentWave();
      }
      if (
        nextRating === 'dislike' && isOfflineSessionCurrent(session) &&
        isWaveSessionRef.current && selection === currentRequestIdRef.current &&
        areTrackIdsEqual(currentTrackRef.current, id)
      ) {
        void fetchNextTrack({ afterDislike: true }).catch((error) => {
          if (isOfflineSessionCurrent(session))
            console.warn('[Outbox] Could not advance the wave:', error.message);
        });
      }
      return isOfflineSessionCurrent(session);
    } catch (error) {
      if (isOfflineSessionCurrent(session)) {
        console.warn('[Outbox] Could not save rating:', error.message);
        showRatingError();
      }
    } finally {
      if (mountedRef.current && isOfflineSessionCurrent(session) && writes.get(key) === write) {
        writes.delete(key);
        if (nextLike !== undefined) {
          setOptimisticLikes(previous => {
            const remaining = new Map(previous);
            remaining.delete(key);
            return remaining;
          });
        }
        if (target === 'dislike') {
          setDislikePending([...writes.values()].some(pending => pending.target === 'dislike'));
        }
        if (areTrackIdsEqual(currentTrackRef.current, id)) {
          const currentSelection = currentRequestIdRef.current || '';
          player?.setFavoritePending?.(currentSelection, false);
          player?.setFavoriteState?.(currentSelection, !!currentTrackRef.current.is_liked, true);
        }
      }
    }
  }, [player, projectRating, fetchNextTrack, saveCurrentWave]);

  const handleToggleLike = useCallback((track, displayedLike) => toggleRating(track, 'like', displayedLike), [toggleRating]);
  const handleToggleDislike = useCallback((track) => toggleRating(track, 'dislike'), [toggleRating]);

  // The selection token belongs to the track shown when the remote command fired.
  // Never apply a delayed command to a newer selection.
  const toggleLikeRef = useRef(handleToggleLike);
  toggleLikeRef.current = handleToggleLike;
  useEffect(() => {
    const subscription = player?.addListener?.('toggleFavorite', (event) => {
      if (
        !mountedRef.current ||
        !event?.favoriteSelectionId ||
        event.favoriteSelectionId !== currentRequestIdRef.current
      )
        return;
      toggleLikeRef.current(currentTrackRef.current);
    });
    return () => subscription?.remove?.();
  }, [player]);

  useEffect(() => {
    player?.setFavoriteTitles?.(
      translate('addToFavorites'),
      translate('removeFromFavorites'),
    );
  }, [player, translate]);

  const favoriteSelectionId = currentRequestIdRef.current || '';
  useEffect(() => {
    player?.setFavoriteState?.(
      favoriteSelectionId,
      !!currentTrack?.is_liked,
      !!currentTrack && !!getOfflineSession() && (
        typeof player?.setFavoritePending === 'function' ||
        !ratingWritesRef.current.has(String(getTrackId(currentTrack)))
      ),
    );
    player?.setFavoritePending?.(
      favoriteSelectionId,
      ratingWritesRef.current.has(String(getTrackId(currentTrack))),
    );
  }, [player, currentTrack, favoriteSelectionId, dislikeIds]);

  const startLegacyWave = useCallback(async () => {
    if (!mountedRef.current) return;
    genrePassRef.current = null;
    pendingGenrePassRef.current = null;
    pendingGenreStartRef.current = null;
    genreRequestInFlightRef.current = null;
    setGenreError(null);
    setGenreContinuation(null);
    const epoch = ++queueEpochRef.current;
    queueRequestRef.current?.controller.abort();
    const session = getOfflineSession();
    const previous = historyRef.current;
    const formerTrack = currentTrackRef.current;
    const transition = queueTransition(session);
    const { valid } = transition;
    isAdvancingRef.current = true;
    setIsLoading(true);
    try {
      const [snapshot, dislikes] = session
        ? await Promise.all([readWaveQueue(session), getLocalDislikeIds(session)])
        : [null, dislikeIdsRef.current];
      if (!valid()) return;

      const recent = new Map();
      for (const track of [...(snapshot?.history || []), snapshot?.current, ...previous, formerTrack]) {
        const trackId = getTrackId(track);
        if (trackId === null) continue;
        const key = String(trackId);
        recent.delete(key);
        recent.set(key, track);
      }
      const played = [...recent.values()].slice(-MAX_HISTORY);
      let failedTrack;
      const preferLocal = session && (
        !canRequestWave() || getCurrentNetworkPolicy()?.type === 'unknown' ||
        defaultPlaybackCoordinator.getState().networkStatus !== 'good'
      );
      if (preferLocal) {
        const started = await advanceLocalWave({
          session, transition, current: formerTrack, previous: played, restart: true,
        });
        if (started && canRequestWave()) refreshWaveAfterAdvanceRef.current ||= 'resume';
        if (started || !valid() || !canRequestWave({ ignoreBackoff: true })) return started;
      }
      if (canRequestWave({ ignoreBackoff: true })) {
        const controller = new AbortController();
        const openings = snapshot?.openingIds ?? [];
        const lastPlayed = new Map(played.map((track, index) => [String(getTrackId(track)), index]));
        const probes = waveSearch.restartProbes(playbackEpisodeRef.current);
        const prepared = waveSearch.takePreview(getTrackId(formerTrack));
        const usePrepared = prepared?.length && !dislikes.has(String(getTrackId(prepared[0]))) &&
          !dislikeIdsRef.current.has(String(getTrackId(prepared[0])));
        const response = (usePrepared ? Promise.resolve(prepared) : requestWave(buildWaveQueueUrl(null, {
          limit: 8, mode: 'start', previousTrackId: getTrackId(formerTrack),
          probes,
          excludeIds: [...dislikes, ...openings, ...played.map(getTrackId)],
        }), controller.signal)).then(data => {
          if (!Array.isArray(data)) return [];
          const grouped = data[0]?.wave_trace?.source === 'group';
          // The server can return recent tracks after exhausting other candidates.
          return data.filter(track => getTrackId(track) !== null && !dislikes.has(String(getTrackId(track))) &&
            !probes.includes(String(getTrackId(track)))).sort((a, b) => grouped ? 0 :
            openings.indexOf(String(getTrackId(a))) - openings.indexOf(String(getTrackId(b))) ||
            (lastPlayed.get(String(getTrackId(a))) ?? -1) - (lastPlayed.get(String(getTrackId(b))) ?? -1))
            .map((track, i) => ({ ...track, wave_trace: { ...track.wave_trace, action: 'start', start_position: i + 1 } }));
        }).catch(() => null);
        const request = { epoch, controller, response };
        queueRequestRef.current = request;
        let data;
        try {
          const readyReserve = await readyReserveBeforeResponse(response, usePrepared ? null : session, played, probes);
          if (!valid()) return;
          if (readyReserve) {
            const started = await advanceLocalWave({
              session, transition, current: formerTrack, previous: played, restart: true, readyReserve, startingRequest: request,
            });
            if (started && valid()) {
              waveRetryAtRef.current = 0;
              void fetchQueue(getTrackId(currentTrackRef.current), {
                excludeIds: played.map(getTrackId),
                queuedIds: queueRef.current.map(getTrackId),
              }, { startingRequest: request, action: 'after_reserve' });
              return true;
            }
            if (!valid()) return;
          }
          data = await response;
        } finally {
          if (queueRequestRef.current === request) {
            controller.abort();
            queueRequestRef.current = null;
          }
        }
        if (!valid()) return;
        if (Array.isArray(data) && canRequestWave({ ignoreBackoff: true })) {
          const candidates = mergeUniqueQueue([], data.map(normalizeTrackDto).filter(track =>
            track && !dislikeIdsRef.current.has(String(getTrackId(track)))));
          const [first, ...future] = candidates;
          if (first) {
            const result = await tryWaveTrack(transition, first, { opening: true, openingHistory: played });
            if (!valid()) return;
            if (!result?.error) {
              beginWaveSession(session);
              waveRetryAtRef.current = 0;
              awaitingRecommendationsRef.current = false;
              setWaveMode(canRequestWave() ? 'online' : 'reserve');
              setHistory(played);
              setUpNextQueue(future);
              recommendationsRef.current = new Set(queueRef.current.map(queueKey));
              cycleTracksRef.current = [first, ...future];
              saveCurrentWave(true);
              return true;
            }
            failedTrack = first;
          }
        }
        deferWave();
      }
      if (session) {
        const started = await advanceLocalWave({
          session, transition, current: formerTrack, previous: played, restart: true,
          exclude: failedTrack ? [failedTrack] : [],
        });
        if (started && canRequestWave()) refreshWaveAfterAdvanceRef.current ||= 'resume';
        return started;
      } else if (failedTrack) {
        setCurrentTrack(formerTrack);
      }
    } catch (error) {
      if (valid()) console.warn('Failed to start wave:', error.message);
    } finally {
      if (epoch === queueEpochRef.current) {
        isAdvancingRef.current = false;
        setIsLoading(false);
        if (refreshWaveAfterAdvanceRef.current) refreshFutureWave(refreshWaveAfterAdvanceRef.current);
      }
    }
  }, [advanceLocalWave, queueTransition, beginWaveSession, canRequestWave, deferWave, fetchQueue, tryWaveTrack, refreshFutureWave, saveCurrentWave, setCurrentTrack, setHistory, setUpNextQueue, setWaveMode]);

  const startWave = useCallback(async (options) => {
    if (options === undefined) return startLegacyWave();
    if (!mountedRef.current) return false;
    const flow = createVibeSession(options ?? {});
    if (!flow) return { error: 'unavailable' };
    const session = getOfflineSession();
    const epoch = ++queueEpochRef.current;
    queueRequestRef.current?.controller.abort();
    const request = { opening: true, controller: new AbortController() };
    queueRequestRef.current = request;
    const transition = queueTransition(session);
    const { signal } = request.controller;
    const valid = () => transition.valid() && queueRequestRef.current === request && !signal.aborted;
    const previous = currentTrackRef.current;
    const fallback = async (error) => {
      if (!transition.valid() || queueRequestRef.current !== request) return false;
      if (flow.vibe !== 'wave') return { error };
      queueRequestRef.current = null;
      return await startLegacyWave() || { error };
    };
    isAdvancingRef.current = true;
    setIsLoading(true);
    try {
      if (getCurrentNetworkPolicy()?.isConnected === false) return fallback('offline');
      const tracks = await requestVibeTracks(flow, session, signal, valid, true);
      if (!valid() || !tracks) return false;
      let [first, ...future] = tracks;
      if (!first) return { error: 'exhausted' };
      request.installing = true;
      waveSearch.reset();
      const opening = { opening: true, startingRequest: request };
      let result = await tryWaveTrack(transition, first, opening);
      if (!valid()) return false;
      if (result?.error && session) {
        // A failed ticket may still leave a playable opening on this page.
        // Never use the previous vibe's reserve for a new explicit choice.
        const local = await playableOfflineEntries(future, session);
        if (!valid()) return false;
        for (const candidate of local) {
          if (dislikeIdsRef.current.has(String(getTrackId(candidate))) ||
              queueRef.current.some(t => t.queueOrigin === 'manual' && areTrackIdsEqual(t, candidate))) continue;
          result = await tryWaveTrack(transition, candidate, { ...opening, offlineOnly: true });
          if (!valid()) return false;
          future = future.filter(t => t !== candidate);
          if (!result?.error) {
            first = candidate;
            break;
          }
        }
      }
      if (result?.error) {
        // The coordinator has unloaded the old source. Leave it resumable
        // without binding Play or a retry to the rejected new selection.
        currentRequestIdRef.current = null;
        playbackEpisodeRef.current = null;
        intentRef.current = 'pause';
        defaultPlaybackCoordinator.cancelCurrent('failed-opening', player);
        setCurrentTrack(previous);
        return { error: 'unavailable' };
      }
      genrePassRef.current = null;
      pendingGenrePassRef.current = null;
      pendingGenreStartRef.current = null;
      genreRequestInFlightRef.current = null;
      setGenreError(null);
      setGenreContinuation(null);
      beginWaveSession(session, flow);
      preparedQueueRef.current = null;
      waveRetryAtRef.current = 0;
      awaitingRecommendationsRef.current = !canRequestWave();
      setWaveMode(awaitingRecommendationsRef.current ? 'reserve' : 'online');
      if (previous) setHistory(items => [...items, previous].slice(-MAX_HISTORY));
      const manual = queueRef.current.filter(track => track.queueOrigin === 'manual');
      const eligible = future.filter(track => !dislikeIdsRef.current.has(String(getTrackId(track))));
      setUpNextQueue(mergeUniqueQueue(manual, eligible));
      recommendationsRef.current = new Set(queueRef.current.filter(t => isVibeTrack(flow, t)).map(queueKey));
      cycleTracksRef.current = [first, ...queueRef.current];
      saveCurrentWave(true);
      return true;
    } catch (error) {
      if (!transition.valid() || queueRequestRef.current !== request) return false;
      if (getCurrentNetworkPolicy()?.isConnected === false) return fallback('offline');
      if (signal.aborted || error.name === 'AbortError') return false;
      if (error.status === 404 || error.status === 405) return fallback('unsupported');
      return { error: 'unavailable' };
    } finally {
      if (queueRequestRef.current === request) queueRequestRef.current = null;
      if (epoch === queueEpochRef.current) {
        isAdvancingRef.current = false;
        setIsLoading(false);
      }
    }
  }, [beginWaveSession, queueTransition, requestVibeTracks, saveCurrentWave, setCurrentTrack, setGenreContinuation,
    canRequestWave, player, setHistory, setUpNextQueue, setWaveMode, startLegacyWave, tryWaveTrack, waveSearch]);

  const dismissPlayer = useCallback(async () => {
    waveSearch.reset();
    vibeRef.current = null;
    queueRequestRef.current?.controller.abort();
    preparedQueueRef.current = null;
    completePlayback(playbackEpisodeRef.current, 'skip');
    playbackEpisodeRef.current = null;
    currentRequestIdRef.current = null;
    intentRef.current = 'pause';
    playbackRequestRef.current += 1;
    retryPreloadRef.current = null;
    setLoadedPlayback(null);
    defaultPlaybackCoordinator.cancelCurrent('dismiss', player);
    try {
      if (typeof player.setActiveForLockScreen === 'function') {
        player.setActiveForLockScreen(false);
      }
    } catch (e) {
      console.warn('[usePlayerController] Could not clear lock screen');
    }
    try {
      applyTrackNormalization(player, null, false);
    } catch (e) {}
    durableWaveRef.current = false;
    genrePassRef.current = null;
    pendingGenrePassRef.current = null;
    pendingGenreStartRef.current = null;
    genreRequestInFlightRef.current = null;
    setGenreError(null);
    setGenreContinuation(null);
    setWaveMode('idle');
    isWaveSessionRef.current = false;
    autoplayAfterQueueRef.current = false;
    collectionTracksRef.current = [];
    cycleTracksRef.current = [];
    removedQueueIdsRef.current.clear();
    unshuffledRef.current = null;
    setShuffleEnabled(false);
    repeatModeRef.current = 'off';
    setRepeatMode('off');
    setAutoplayEnabled(false);
    undoRef.current = null;
    setQueueUndo(null);
    queueEpochRef.current += 1;
    isAdvancingRef.current = false;
    setIsLoading(false);
    currentTrackRef.current = null;
    setCurrentTrack(null);
    setUpNextQueue([]);
    setIsPlayerVisible(false);
    defaultPlaybackCoordinator.updateQueue(null, []);
    try {
      await clearSavedLastTrack();
    } catch (e) {
      console.warn(
        '[usePlayerController] dismissPlayer clear storage error:',
        e,
      );
    }
  }, [player, setWaveMode]);

  const queueControls = useMemo(() => ({
    repeatMode,
    shuffleEnabled,
    autoplayEnabled,
    undoMessage: queueUndo?.messageKey ? translate(queueUndo.messageKey) : undefined,
    remove: removeQueueTrack,
    move: moveQueueTrack,
    clear: clearQueue,
    undo: undoQueueEdit,
    enqueue: enqueueTrack,
    undoEnqueue,
    toggleShuffle,
    cycleRepeatMode,
    toggleAutoplay,
  }), [repeatMode, shuffleEnabled, autoplayEnabled, queueUndo?.messageKey, translate,
    removeQueueTrack, moveQueueTrack, clearQueue, undoQueueEdit, enqueueTrack, undoEnqueue,
    toggleShuffle, cycleRepeatMode, toggleAutoplay]);

  return {
    player,
    status,
    playbackRate,
    changePlaybackRate,
    reverbControl,
    currentTrack,
    setCurrentTrack,
    isPlaying,
    currentTime,
    duration,
    isLoading,
    isBufferingTrack: Boolean(
      networkUX.current?.requestId && networkUX.current.intent === 'play' &&
      !networkUX.current.error &&
      (networkUX.current.status === 'recovering' || (matchesSource && status.isBuffering)),
    ),
    // Legacy binaries cannot confirm coordinator startup through source-tagged events.
    // Once this selection is installed, use Expo's loaded status for presentation.
    isStartingPlayback:
      networkUX.current?.status === 'starting' &&
      (networkUX.identityAvailable === true ||
        !(
          loadedPlayback?.request === playbackRequestRef.current &&
          loadedPlayback?.authEpoch === authEpochRef.current &&
          status.isLoaded === true
        )),
    isPlayerVisible,
    setIsPlayerVisible,
    playerExpandToken,
    requestExpandPlayer,
    upNextQueue,
    queueControls,
    history,
    previousTrack: history.length > 0 ? history[history.length - 1] : null,
    nextTrack: upNextQueue.length > 0 ? upNextQueue[0] : null,
    playPreviousTrack,
    fetchNextTrack,
    togglePlayPause,
    playTrack,
    playTrackList,
    handleToggleLike,
    playerIsLiked: optimisticLikes.get(String(getTrackId(currentTrack))) ?? !!currentTrack?.is_liked,
    getRowLike,
    favoriteIds,
    handleToggleDislike,
    dislikeIds,
    dislikePending,
    startWave,
    activeGenreScope: playbackEpisodeRef.current?.finished === 'finish' ? null : genrePassRef.current?.scope,
    startGenreMix,
    continueGenreMix,
    retryGenreMix,
    genreContinuation,
    genreError,
    restoreSavedWave,
    dismissPlayer,
    soundCheck,
    isSoundCheckEnabled: soundCheck,
    // Network UX & Cache state (Agent 5 & 6)
    networkStatus: networkUX.networkStatus,
    nextTrackStatus: networkUX.nextTrackStatus,
    networkError: networkUX.networkError,
    isBufferingSlow: networkUX.isBufferingSlow,
    currentPlayback: networkUX.current,
    nextPlayback: networkUX.next,
    identityAvailable: networkUX.identityAvailable,
    seekTo,
    retryCurrent,
    retryPreload,
    skipToNext: fetchNextTrack,
  };
}
