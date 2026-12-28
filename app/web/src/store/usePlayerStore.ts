import { queryClient } from '../api/queryClient';
import { restoreOrder, shuffledTracks } from './queueOrder';
import { trackRowKey } from '../utils/trackRowKey';
import { create } from 'zustand';
import type { PlayerStoreState, RepeatMode, ActiveView, RightPanelTab, PlaybackStatus } from '../types/player';
import type { Track } from '../types/track';
import { audioEngine } from '../engine/AudioEngine';
import { resolveAudioDelivery, invalidateAudioTicket, isAudioDeliveryUsable, deliveryNow, MediaDeliveryError, type AudioDelivery, type DeliveryMode } from '../api/media';
import { captureApiSession, isApiSessionCurrent, onApiSessionChange } from '../api/client';
import { toast } from 'sonner';
import { parseLRC } from '../engine/lrcParser';
import { parseLyricsPayload, isDemoTrack, hasLyricsContent } from './playerStoreHelpers';
import {
  fetchLyrics as apiFetchLyrics,
  fetchHistory,
  fetchTrack,
  fetchTracks,
  recordTrackHistory,
  toggleLikeTrack,
} from '../api/tracks';
import { fetchWaveQueue, sendWaveFeedback } from '../api/wave';
import { WaveSearch } from './waveSearch';
import {
  WAVE_BATCH_SIZE,
  WAVE_PREFETCH_THRESHOLD,
  type WaveExclusionSets,
  buildWaveExclusions,
  compactWaveQueue,
  mergeWaveTracks,
  trimPlayedIds,
} from './waveQueue';

const pendingLikes = new Map<string, number>();
const HISTORY_LIMIT = 50;
const INITIAL_VOLUME = 0.85;
const LOUDNESS_STORAGE_KEY = 'puuk:loudness-normalization:v1';
export const DEFAULT_LOUDNESS_NORMALIZATION = true;

export function getInitialLoudnessSetting(): boolean {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_LOUDNESS_NORMALIZATION;
    const val = localStorage.getItem(LOUDNESS_STORAGE_KEY);
    if (val === null) return DEFAULT_LOUDNESS_NORMALIZATION;
    if (val === 'true') return true;
    if (val === 'false') return false;
    return DEFAULT_LOUDNESS_NORMALIZATION;
  } catch {
    return DEFAULT_LOUDNESS_NORMALIZATION;
  }
}

export function computeTrackNormalizationGainDb(track: Track | null | undefined, isEnabled: boolean): number {
  if (!isEnabled || !track) return 0;
  if (track.loudness_status === 'analyzed' && track.normalization_gain_db != null) {
    return track.normalization_gain_db;
  }
  return 0;
}

/**
 * Single in-flight wave request. Concurrent Next presses share one HTTP call
 * instead of stacking duplicate batches on the queue.
 */
let waveFetchController: AbortController | null = null;
let waveFetchPromise: Promise<Track[]> | null = null;

/**
 * In-flight wave transition (see advanceWaveOnce). Guarantees a concurrent
 * Next press cannot walk the fetch path in parallel and replay the batch head.
 */
let waveAdvanceInFlight: Promise<void> | null = null;

/**
 * Поколение загрузки аудио. Каждый playTrack наращивает счётчик; ответ
 * (media-тикет или ошибка) устаревшего поколения игнорируется — быстрые
 * переключения не дают позднему ответу запустить чужой трек или статус 'error'.
 */
let audioLoadGeneration = 0;
let queueGeneration = 0;
let collectionRequest = 0;

/** A slow catalog response must never replace a newer playback request. */
export function reserveCollectionPlayback() {
  const id = ++collectionRequest;
  const audio = audioLoadGeneration;
  const queue = queueGeneration;
  return () => id === collectionRequest && audio === audioLoadGeneration && queue === queueGeneration;
}

function currentQueueIndex(queue: Track[], index: number, current: Track | null) {
  if (!current || queue[index]?.id === current.id) return index;
  const found = queue.findIndex(track => trackRowKey(track) === trackRowKey(current));
  return found < 0 ? index : found;
}

function invalidateWaveRequests() {
  queueGeneration += 1;
  waveFetchController?.abort();
  waveFetchController = null;
  waveFetchPromise = null;
  waveAdvanceInFlight = null;
}

function requestWaveBatch(
  currentTrackId: string | undefined,
  exclusions: WaveExclusionSets,
  mode?: 'start' | 'mix',
  probes?: string[],
): Promise<Track[]> {
  if (waveFetchPromise) return waveFetchPromise;

  const controller = new AbortController();
  waveFetchController = controller;
  const timeout = setTimeout(() => controller.abort(), 5000);
  const request = fetchWaveQueue({
    signal: controller.signal,
    currentTrackId: mode === 'start' ? undefined : currentTrackId,
    previousTrackId: mode === 'start' ? currentTrackId : undefined,
    mode,
    probes,
    limit: WAVE_BATCH_SIZE,
    excludeTrackIds: exclusions.excludeTrackIds,
    queuedTrackIds: exclusions.queuedTrackIds,
  }).finally(() => {
    clearTimeout(timeout);
    if (waveFetchPromise === request) {
      waveFetchPromise = null;
      waveFetchController = null;
    }
  });
  waveFetchPromise = request;
  return request;
}

export const usePlayerStore = create<PlayerStoreState>((set, get) => {
  let source: AudioDelivery | null = null;
  let personalWave = false;
  const waveSearch = new WaveSearch();
  let originalOrder: string[] = [];
  let lyricsRequest = 0;
  let openingTrack: Track | undefined;
  let desiredPlaying = false;
  let exhausted = false;
  let episode: { controller: AbortController; generation: number } | null = null;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  function clearStall() { if (stallTimer) clearTimeout(stallTimer); stallTimer = null; }
  function cancelAudio() {
    clearStall();
    episode?.controller.abort();
    episode = null;
    source = null;
    audioEngine.stop();
  }
  function terminalAudio(error: unknown) {
    clearStall();
    exhausted = true;
    source = null;
    audioEngine.stop();
    set({ status: 'error' });
    toast.error(error instanceof MediaDeliveryError ? error.message : 'Не удалось воспроизвести трек. Нажмите Play для повтора');
  }
  /** The single recovery owner. No helper or engine layer retries a source. */
  async function runAudio(track: Track, position: number, recovery = false): Promise<void> {
    const previous = source;
    const session = captureApiSession();
    const generation = audioLoadGeneration;
    const controller = new AbortController();
    episode?.controller.abort();
    const currentEpisode = { controller, generation };
    episode = currentEpisode;
    clearStall();
    const deadline = deliveryNow() + 30_000;
    let refreshUsed = recovery;
    let directUsed = recovery && previous?.delivery === 'direct';
    let mode: DeliveryMode | undefined;
    let legacy = false;
    let calls = 0;
    let attempts = 0;
    let currentPosition = position;
    const current = () => generation === audioLoadGeneration && episode === currentEpisode && !controller.signal.aborted && isApiSessionCurrent(session) && get().currentTrack?.id === track.id;
    const remaining = (cap: number) => {
      const budget = Math.min(cap, deadline - deliveryNow());
      if (budget <= 0) throw new MediaDeliveryError('timeout');
      return budget;
    };
    source = null;
    audioEngine.stop();
    set({ status: 'loading' });
    try {
      // Start within the tap, while the browser grants user activation.
      const contextReady = audioEngine.activateAudioContext();
      while (current() && calls < 3 && attempts < 3) {
        let resolved: AudioDelivery;
        try {
          calls += 1;
          resolved = await resolveAudioDelivery(track.id, { mode, legacy, force: recovery || calls > 1, signal: controller.signal, timeoutMs: remaining(3000), contentVersion: track.content_version });
        } catch (error) {
          if (!current()) return;
          if (error instanceof MediaDeliveryError && error.canNegotiate && !refreshUsed && calls < 3) {
            refreshUsed = true;
            legacy = true;
            continue;
          }
          // Auth/track/DTO and ticket transport failures never bypass authorization.
          throw error;
        }
        if (!current()) return;
        source = resolved;
        if (resolved.delivery === 'direct') directUsed = true;
        attempts += 1;
        try {
          // The whole source phase includes AudioContext resume and play(),
          // both of which may remain pending before a media readiness event.
          const sourceController = new AbortController();
          const cancelSource = () => sourceController.abort();
          const cancelled = new Promise<never>((_, reject) => sourceController.signal.addEventListener('abort', () => reject(new Error('source_cancelled')), { once: true }));
          controller.signal.addEventListener('abort', cancelSource, { once: true });
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error('source_timeout'));
              sourceController.abort();
              if (current()) audioEngine.stop();
            }, remaining(7000));
          });
          try {
            await Promise.race([(async () => {
              await audioEngine.load(resolved.url, {
                autoplay: false, contextReady, position: currentPosition, signal: sourceController.signal,
                timeoutMs: remaining(7000),
                normalizationGainDb: computeTrackNormalizationGainDb(get().currentTrack, get().isLoudnessNormalizationEnabled),
              });
              if (!current() || sourceController.signal.aborted) return;
              if (desiredPlaying) await audioEngine.play();
            })(), timeout, cancelled]);
          } finally {
            clearTimeout(timer);
            controller.signal.removeEventListener('abort', cancelSource);
          }
          if (!current()) return;
          set({ status: desiredPlaying ? 'playing' : 'paused' });
          return;
        } catch (error) {
          if (!current()) return;
          if (error instanceof Error && error.name === 'NotAllowedError') { desiredPlaying = false; set({ status: 'paused' }); return; }
          if (error instanceof Error && ['decode_error', 'unsupported_format'].includes(error.message)) throw error;
          currentPosition = Math.max(currentPosition, get().currentTime);
          audioEngine.stop();
          source = null;
          invalidateAudioTicket(track.id);
          if (!refreshUsed) { refreshUsed = true; mode = undefined; }
          else if (!directUsed && resolved.delivery === 'cdn') { directUsed = true; mode = 'direct'; }
          else throw error;
        }
      }
      if (current()) throw new MediaDeliveryError('timeout');
    } catch (error) {
      if (current()) terminalAudio(error);
    } finally {
      if (episode === currentEpisode) episode = null;
    }
  }
  function resumeAudio(position = get().currentTime) {
    const track = get().currentTrack;
    if (!track) return;
    desiredPlaying = true;
    if (episode && !episode.controller.signal.aborted) return;
    if (exhausted) {
      exhausted = false;
      ++audioLoadGeneration;
      void runAudio(track, position);
    } else if (!source || !isAudioDeliveryUsable(source)) {
      void runAudio(track, position, Boolean(source));
    } else {
      const generation = audioLoadGeneration;
      const session = captureApiSession();
      const activeSource = source;
      void audioEngine.play().catch(error => {
        if (generation !== audioLoadGeneration || source !== activeSource || !isApiSessionCurrent(session)) return;
        if (error?.name === 'NotAllowedError') { desiredPlaying = false; set({ status: 'paused' }); }
        else recoverAudio();
      });
    }
  }
  function recoverAudio() {
    if (!get().currentTrack || !desiredPlaying || exhausted || episode) return;
    void runAudio(get().currentTrack!, get().currentTime, true);
  }
  onApiSessionChange(() => get().resetUserData());
  async function loadWaveBatch(start = false): Promise<Track[]> {
    const generation = queueGeneration;
    const { currentTrack, queue, wavePlayedIds } = get();
    const exclusions = buildWaveExclusions(currentTrack, queue, wavePlayedIds);

    set({ isWaveLoading: true });
    try {
      // requestWaveBatch de-duplicates concurrent callers by sharing one promise,
      // so a second Next press waits for the same in-flight request instead of
      // dropping it and returning an empty batch.
      const tracks = (start && waveSearch.takePreview()) ||
        await requestWaveBatch(currentTrack?.id, exclusions, start ? 'start' : personalWave ? 'mix' : undefined,
          start ? waveSearch.probes : undefined);
      return generation === queueGeneration ? tracks : [];
    } catch (e) {
      if (generation === queueGeneration) console.warn('Wave queue fetch failed:', e);
      return [];
    } finally {
      if (generation === queueGeneration) set({ isWaveLoading: false });
    }
  }

  /**
   * Consume the buffered wave head, if any. Returns true when playback advanced,
   * false when the buffer is exhausted (caller proceeds to a fresh fetch).
   * State mutations land synchronously before the first await, so concurrent
   * Next presses resolve to distinct heads instead of replaying one.
   */
  async function playWaveBufferHead(resolvedIndex: number, playedIds: string[]): Promise<boolean> {
    const generation = queueGeneration;
    const { queue, isWaveActive, playTrack } = get();
    if (!isWaveActive) return false;

    if (!queue[resolvedIndex]) return false;
    const compacted = compactWaveQueue(queue, resolvedIndex, playedIds);
    const head = compacted[1];
    if (!head) return false;

    set({
      wavePlayedIds: playedIds,
      queue: compacted,
      currentTrackIndex: 1,
    });
    await playTrack(head, compacted, 'wave');

    if (generation === queueGeneration && get().isWaveActive && compacted.length - 2 <= WAVE_PREFETCH_THRESHOLD) {
      void prefetchWave();
    }
    return true;
  }

  function mergeRecommendations(buffer: Track[], fresh: Track[], excluded: Set<string>) {
    const { currentTrack, recentlyPlayed } = get();
    if (currentTrack) excluded.add(currentTrack.id);
    return mergeWaveTracks(buffer, fresh, excluded, currentTrack ? [currentTrack, ...recentlyPlayed] : recentlyPlayed);
  }

  /**
   * Wave navigation: play the next buffered track, or fetch a fresh batch only
   * when the buffer is exhausted. The finished track is remembered so the
   * backend never returns it again within the session.
   */
  async function advanceWave(finishedTrack: Track | null) {
    const generation = queueGeneration;
    const { queue, currentTrackIndex, currentTrack, wavePlayedIds, playTrack } = get();
    const playedIds = finishedTrack?.id
      ? trimPlayedIds([...wavePlayedIds, finishedTrack.id])
      : wavePlayedIds;

    // Trust the playing track's id over a possibly stale index (manual queue edits).
    const resolvedIndex = currentQueueIndex(queue, currentTrackIndex, currentTrack);
    if (await playWaveBufferHead(resolvedIndex, playedIds)) return;
    if (generation !== queueGeneration || !get().isWaveActive) return;

    set({ wavePlayedIds: playedIds });
    const fresh = await loadWaveBatch();
    if (generation !== queueGeneration || !get().isWaveActive) return;
    const merged = mergeRecommendations(
      compactWaveQueue(queue, resolvedIndex, playedIds),
      fresh,
      new Set(playedIds),
    );

    if (merged.length === 0) return;
    await playTrack(merged[0], merged, 'wave');
  }

  /**
   * Serialized wave transition. A press that lands while an advance (including
   * its fetch) is in flight waits for it, then consumes one track from the
   * refreshed buffer — it never replays the just-landed batch head, which
   * would double-play it. Buffered presses stay sequential per press.
   */
  function advanceWaveOnce(finishedTrack: Track | null): Promise<void> {
    const generation = queueGeneration;
    if (waveAdvanceInFlight) {
      return waveAdvanceInFlight.then(() => {
        if (generation !== queueGeneration) return;
        const { currentTrack, queue, currentTrackIndex, wavePlayedIds } = get();
        const resolvedIndex = currentQueueIndex(queue, currentTrackIndex, currentTrack);
        return playWaveBufferHead(resolvedIndex, wavePlayedIds).then(() => undefined);
      });
    }

    waveAdvanceInFlight = advanceWave(finishedTrack).finally(() => {
      if (generation === queueGeneration) waveAdvanceInFlight = null;
    });
    return waveAdvanceInFlight;
  }

  /** Background refill: never touches playback, only extends the queue. */
  async function prefetchWave() {
    const generation = queueGeneration;
    const { currentTrack, queue, wavePlayedIds, isWaveLoading } = get();
    if (isWaveLoading) return;

    const playedIds = trimPlayedIds(wavePlayedIds);
    const exclusions = buildWaveExclusions(currentTrack, queue, playedIds);

    set({ isWaveLoading: true });
    try {
      const fresh = await requestWaveBatch(currentTrack?.id, exclusions, personalWave ? 'mix' : undefined);
      if (generation !== queueGeneration || !get().isWaveActive) return;
      const state = get();
      if (state.queue.some(item => item.queuedNext)) return;
      const resolvedIndex = currentQueueIndex(state.queue, state.currentTrackIndex, state.currentTrack);
      const compacted = compactWaveQueue(state.queue, resolvedIndex, state.wavePlayedIds);
      const merged = mergeRecommendations(compacted, fresh, new Set(state.wavePlayedIds));
      set({ queue: state.currentTrack ? [state.currentTrack, ...merged] : merged, currentTrackIndex: state.currentTrack ? 0 : state.currentTrackIndex });
    } catch (e) {
      if (generation === queueGeneration) console.warn('Wave prefetch failed:', e);
    } finally {
      if (generation === queueGeneration) set({ isWaveLoading: false });
    }
  }

  /**
   * Navigation shared by manual Next and natural track end. Auto-advance passes
   * reportSkip=false: the ended listener has already reported `finish` for the
   * same track, and a duplicate skip would double-count it.
   */
  async function goToNextTrack(reportSkip: boolean) {
    const { queue, currentTrackIndex, isWaveActive, currentTrack, currentTime, duration, playTrack } = get();

    if (reportSkip && currentTrack) {
      const listenMs = Math.round(currentTime * 1000);
      const totalMs = Math.round((currentTrack.duration || duration || 0) * 1000);
      if (localStorage.getItem('puuk_token')) {
        sendWaveFeedback(currentTrack.id, 'skip', listenMs, totalMs, isWaveActive ? 'wave' : 'manual',
          waveSearch.outcome(currentTrack.id, 'skip')).catch(() => {});
      }
    }

    const explicit = queue[currentTrackIndex + 1];
    if (explicit?.queuedNext) {
      await playTrack(explicit, undefined, undefined, currentTrackIndex + 1);
      return;
    }
    // Wave active: consume the already-fetched buffer before asking Qdrant again.
    if (isWaveActive) {
      await advanceWaveOnce(currentTrack);
      return;
    }

    if (queue.length === 0) return;

    // Follow the exact order shown in the queue, including edits made after shuffle.
    let nextIndex = currentTrackIndex + 1;
    if (nextIndex >= queue.length) {
      if (get().repeatMode === 'all') {
        nextIndex = 0;
      } else {
        if (get().autoplayAfterQueue && currentTrack && localStorage.getItem('puuk_token')) {
          set({ isWaveActive: true, wavePlayedIds: queue.map((track) => track.id) });
          await advanceWaveOnce(currentTrack);
        }
        return;
      }
    }

    if (queue[nextIndex]) {
      await playTrack(queue[nextIndex], undefined, undefined, nextIndex);
    }
  }

  audioEngine.setUserVolume(INITIAL_VOLUME);

  audioEngine.on('timeupdate', ({ currentTime, duration }) => {
    const state = get();
    if (!state.currentTrack) return;
    if (personalWave && state.status === 'playing' && currentTime > state.currentTime) {
      waveSearch.heard(state.currentTrack, state.queue, state.wavePlayedIds);
    }
    if (currentTime > get().currentTime) clearStall();
    set({ currentTime, duration: duration || get().duration });
  });

  audioEngine.on('statuschange', ({ status }) => {
    if (!get().currentTrack || exhausted) return;
    if (status === 'loading' && desiredPlaying && !episode && !stallTimer) {
      stallTimer = setTimeout(() => { stallTimer = null; recoverAudio(); }, 7000);
    } else if (status === 'playing' || status === 'paused') clearStall();
    if (status !== 'error') set({ status });
  });
  audioEngine.on('error', ({ message }) => {
    if (!get().currentTrack || episode || exhausted) return;
    if (message === 'decode_error' || message === 'unsupported_format') terminalAudio(new Error(message));
    else recoverAudio();
  });

  audioEngine.on('ended', () => {
    if (episode || exhausted) return;
    const { repeatMode, currentTrack, duration } = get();
    if (currentTrack && localStorage.getItem('puuk_token')) {
      const trackDurationMs = Math.round((currentTrack.duration || duration || 0) * 1000);
      sendWaveFeedback(currentTrack.id, 'finish', trackDurationMs, trackDurationMs, get().isWaveActive ? 'wave' : 'manual',
        waveSearch.outcome(currentTrack.id, 'finish')).catch(() => {});
    }

    if (repeatMode === 'one' && currentTrack) {
      if (source && isAudioDeliveryUsable(source)) { audioEngine.seek(0); resumeAudio(0); }
      else { desiredPlaying = true; void runAudio(currentTrack, 0, Boolean(source)); }
    } else {
      goToNextTrack(false);
    }
  });

  return {
    currentTrack: null,
    status: 'idle',
    currentTime: 0,
    duration: 0,
    volume: INITIAL_VOLUME,
    playbackRate: 1,
    sourceKey: null,
    isMuted: false,
    repeatMode: 'off',
    isShuffled: false,
    isWaveActive: false,
    autoplayAfterQueue: false,
    isWaveLoading: false,
    isLoudnessNormalizationEnabled: getInitialLoudnessSetting(),

    activeView: 'home',
    isRightPanelOpen: false,
    rightPanelTab: 'lyrics',
    isTrackInfoOpen: false,
    isFullscreen: false,
    isDebugOpen: false,
    isLoginOpen: false,
    accentColor: '#ff9b76',

     queue: [],
    history: [],
    recentlyPlayed: [],
    isHistoryLoading: false,
    currentTrackIndex: -1,
    wavePlayedIds: [],
    likesById: {},

    lyrics: [],
    isLyricsLoading: false,
    rawLyricsText: '',

    playTrack: async (track, newQueue, source, atIndex, sourceKey) => {
      if (!captureApiSession().token) { set({ isLoginOpen: true }); return; }
      if (source !== 'wave' && (newQueue || source)) {
        originalOrder = [];
        personalWave = false;
        waveSearch.reset();
        invalidateWaveRequests();
        set({
          isWaveActive: source === 'search',
          isShuffled: false,
          isWaveLoading: false,
          autoplayAfterQueue: source === 'collection' || source === 'search',
          wavePlayedIds: source === 'search' ? [track.id] : [],
        });
      }
      if (personalWave) waveSearch.select(track.id, track === openingTrack);
      openingTrack = undefined;
      const state = get();
      let updatedQueue = source === 'search' ? [track] : newQueue || (state.queue.length > 0 ? state.queue : [track]);
      let index = atIndex != null && updatedQueue[atIndex]?.id === track.id ? atIndex : updatedQueue.indexOf(track);
      if (index < 0) index = updatedQueue.findIndex(t => trackRowKey(t) === trackRowKey(track));
      if (track.queuedNext || state.likesById[track.id] != null) {
        track = { ...track, queuedNext: undefined, is_liked: state.likesById[track.id] ?? track.is_liked };
        if (index >= 0) updatedQueue = updatedQueue.map((item, i) => i === index ? track : item);
      }
      ++audioLoadGeneration;
      desiredPlaying = true;
      exhausted = false;

      if (state.playbackRate !== 1) audioEngine.setPlaybackRate(1);
      // A manual jump inside an active wave counts as "already heard".
      const nextPlayedIds = state.isWaveActive
        ? trimPlayedIds([...state.wavePlayedIds, track.id])
        : state.wavePlayedIds;

      set({
        currentTrack: track,
        playbackRate: 1,
        sourceKey: source === 'wave' ? (personalWave ? 'wave' : null)
          : newQueue || source ? sourceKey ?? null : state.sourceKey,
        currentTrackIndex: index >= 0 ? index : 0,
        queue: updatedQueue,
        wavePlayedIds: nextPlayedIds,
        status: 'loading',
        currentTime: 0,
        duration: track.duration || 0,
        lyrics: [],
        rawLyricsText: '',
      });

      const playback = runAudio(track, 0);

      get().fetchLyrics(track.id);
      get().recordHistory(track);
      if (source === 'search') void prefetchWave();

      await playback;
      if (get().currentTrack?.id === track.id && track.loudness_status !== 'analyzed') void get().refreshTrackLoudness(track.id);
    },

    togglePlay: () => {
      const { currentTrack, queue } = get();
      if (!currentTrack) {
        if (queue.length) void get().playTrack(queue[0]);
        else {
          const session = captureApiSession();
          const generation = audioLoadGeneration;
          void fetchTracks({ limit: 50 }).then(tracks => {
            if (isApiSessionCurrent(session) && generation === audioLoadGeneration && tracks.length) void get().playTrack(tracks[0], tracks);
          }).catch(() => {});
        }
      } else if (desiredPlaying && !exhausted) get().pause();
      else resumeAudio();
    },

    pause: () => {
      desiredPlaying = false;
      clearStall();
      if (episode) { episode.controller.abort(); source = null; audioEngine.stop(); }
      audioEngine.pause();
      set({ status: 'paused' });
    },

    resume: () => { resumeAudio(); },

    seek: (seconds: number) => {
      if (!Number.isFinite(seconds) || !get().currentTrack) return;
      const position = Math.max(0, Math.min(seconds, get().duration || seconds));
      set({ currentTime: position });
      if (episode || !source || !isAudioDeliveryUsable(source)) {
        void runAudio(get().currentTrack!, position, Boolean(source));
      } else audioEngine.seek(position);
    },

    setPlaybackRate: (rate) => {
      if (!get().currentTrack || !Number.isFinite(rate)) return;
      const playbackRate = Math.min(1.5, Math.max(0.75, rate));
      audioEngine.setPlaybackRate(playbackRate);
      set({ playbackRate });
    },

    setVolume: (volume: number) => {
      const clamped = Math.max(0, Math.min(1, volume));
      audioEngine.setUserVolume(clamped);
      audioEngine.setMuted(false);
      set({ volume: clamped, isMuted: false });
    },

    toggleMute: () => {
      const { isMuted } = get();
      const nextMuted = !isMuted;
      audioEngine.setMuted(nextMuted);
      set({ isMuted: nextMuted });
    },

    toggleLoudnessNormalization: () => {
      const next = !get().isLoudnessNormalizationEnabled;
      get().setLoudnessNormalizationEnabled(next);
    },

    setLoudnessNormalizationEnabled: (enabled: boolean) => {
      try {
        localStorage.setItem(LOUDNESS_STORAGE_KEY, String(enabled));
      } catch (err) {
        console.warn('Failed to save loudness normalization setting to localStorage:', err);
      }
      set({ isLoudnessNormalizationEnabled: enabled });

      const { currentTrack } = get();
      const nextGainDb = computeTrackNormalizationGainDb(currentTrack, enabled);
      audioEngine.setNormalizationGainDb(nextGainDb);
    },

    refreshTrackLoudness: async (trackId: string) => {
      const session = captureApiSession();
      try {
        const fresh = await fetchTrack(trackId);
        if (!isApiSessionCurrent(session)) return;
        if (fresh.loudness_status !== 'analyzed' || fresh.normalization_gain_db == null) return;

        const { currentTrack, queue, isLoudnessNormalizationEnabled } = get();
        if (currentTrack?.id !== trackId) return;

        const loudnessPatch: Partial<Track> = {
          loudness_status: fresh.loudness_status,
          normalization_gain_db: fresh.normalization_gain_db,
          loudness_lufs: fresh.loudness_lufs ?? null,
          true_peak_db: fresh.true_peak_db ?? null,
        };

        set({
          currentTrack: { ...currentTrack, ...loudnessPatch },
          queue: queue.map((t) => (t.id === trackId ? { ...t, ...loudnessPatch } : t)),
        });

        if (isLoudnessNormalizationEnabled) {
          audioEngine.setNormalizationGainDb(computeTrackNormalizationGainDb(get().currentTrack, true));
        }
      } catch {
        // Метаданные громкости некритичны для воспроизведения.
      }
    },

    nextTrack: () => goToNextTrack(true),

    previousTrack: () => {
      const { currentTime, queue, currentTrackIndex, playTrack } = get();
      if (currentTime > 3) {
        get().seek(0);
        return;
      }

      if (queue.length === 0) return;
      const prevIndex = currentTrackIndex > 0 ? currentTrackIndex - 1 : 0;
      if (queue[prevIndex]) {
        playTrack(queue[prevIndex], undefined, undefined, prevIndex);
      }
    },

    setRepeatMode: (repeatMode: RepeatMode) => {
      set({ repeatMode });
    },

    toggleShuffle: () => {
      const { queue, currentTrackIndex, isShuffled } = get();
      const start = currentTrackIndex + 1;
      const remaining = queue.slice(start);
      if (!isShuffled && remaining.length < 2) return;
      const order = isShuffled
        ? restoreOrder(remaining, originalOrder)
        : [...remaining.filter(t => t.queuedNext), ...shuffledTracks(remaining.filter(t => !t.queuedNext))];
      originalOrder = isShuffled ? [] : remaining.map(trackRowKey);
      set({ queue: [...queue.slice(0, start), ...order], isShuffled: !isShuffled });
    },

    toggleWave: async (): Promise<boolean> => {
      if (!get().isWaveActive) return get().startWave();
      invalidateWaveRequests();
      personalWave = false;
      waveSearch.reset();
      set({ isWaveActive: false, isWaveLoading: false, autoplayAfterQueue: false, sourceKey: null });
      return false;
    },

    startWave: async (): Promise<boolean> => {
      if (!localStorage.getItem('puuk_token')) {
        set({ isLoginOpen: true });
        return false;
      }
      invalidateWaveRequests();
      const generation = queueGeneration;
      const { currentTrack, isWaveActive: wasActive, wavePlayedIds } = get();
      set({ isWaveActive: true });
      const waveTracks = await loadWaveBatch(true);
      if (generation !== queueGeneration) return false;
      const fresh = mergeRecommendations([], waveTracks, new Set(waveSearch.probes));
      if (!fresh.length) {
        set({ isWaveActive: wasActive });
        return false;
      }
      if (personalWave && currentTrack) {
        const outcome = waveSearch.outcome(currentTrack.id, 'skip', true);
        if (outcome) void sendWaveFeedback(currentTrack.id, 'skip', get().currentTime * 1000,
          currentTrack.duration * 1000, 'wave', outcome).catch(() => {});
      }
      personalWave = true;
      openingTrack = fresh[0];
      originalOrder = [];
      set({
        isShuffled: false,
        wavePlayedIds: trimPlayedIds([...wavePlayedIds, ...(currentTrack ? [currentTrack.id] : [])]),
      });
      await get().playTrack(fresh[0], fresh, 'wave');
      return true;
    },

    enqueueNext: (track: Track) => {
      const { queue, currentTrack, currentTrackIndex } = get();
      if (!currentTrack) { void get().playTrack(track, [track], 'collection'); return; }
      const anchored = queue[currentTrackIndex]?.id === currentTrack.id;
      const index = anchored ? currentTrackIndex : -1;
      const before = anchored ? queue.slice(0, index + 1) : [currentTrack];
      set({ queue: [...before, { ...track, queuedNext: true }, ...queue.slice(index + 1)], currentTrackIndex: before.length - 1 });
    },

    addToQueue: (track: Track) => {
      set((state) => ({
        queue: [...state.queue, track],
      }));
    },

    moveQueueTrack: (from, to) => {
      const { queue, currentTrackIndex } = get();
      if (![from, to].every(i => Number.isInteger(i) && i > currentTrackIndex && i < queue.length) || from === to) return;
      const next = [...queue];
      next.splice(to, 0, ...next.splice(from, 1));
      set({ queue: next });
    },

    removeFromQueue: (index: number) => {
      set((state) => {
        const newQueue = [...state.queue];
        newQueue.splice(index, 1);

        // Keep currentTrackIndex pointing at the playing track when the removed
        // row sat before it, otherwise upcoming navigation skips a track.
        let currentTrackIndex = state.currentTrackIndex;
        if (index < currentTrackIndex) {
          currentTrackIndex -= 1;
        } else if (index === currentTrackIndex && state.currentTrack) {
          const realIndex = newQueue.findIndex((t) => state.currentTrack && trackRowKey(t) === trackRowKey(state.currentTrack));
          currentTrackIndex = realIndex >= 0 ? realIndex : currentTrackIndex;
        }

        return { queue: newQueue, currentTrackIndex };
      });
    },

    // Track deleted from the library: drop every upcoming occurrence so playback
    // never lands on a dead entry, but let the currently playing copy finish.
    purgeTrackFromQueue: (trackId: string) => {
      set((state) => {
        const kept: Track[] = [];
        let removedBeforeCurrent = 0;
        state.queue.forEach((t, index) => {
          const isPlayingSlot =
            t.id === trackId && state.currentTrackIndex >= 0 && index === state.currentTrackIndex;
          if (isPlayingSlot) {
            kept.push(t);
            return;
          }
          if (t.id === trackId) {
            if (index < state.currentTrackIndex) removedBeforeCurrent += 1;
            return;
          }
          kept.push(t);
        });
        if (kept.length === state.queue.length) return {};
        return { queue: kept, currentTrackIndex: state.currentTrackIndex - removedBeforeCurrent };
      });
    },

    clearQueue: () => {
      waveSearch.reset();
      personalWave = false;
      invalidateWaveRequests();
      originalOrder = [];
      set({
        queue: [], currentTrackIndex: -1, sourceKey: null, isShuffled: false,
        isWaveActive: false, isWaveLoading: false, autoplayAfterQueue: false,
      });
    },

    setActiveView: (activeView: ActiveView) => {
      set({ activeView });
    },

    setIsRightPanelOpen: (isRightPanelOpen: boolean) => {
      set({ isRightPanelOpen });
    },

    toggleRightPanel: (tab?: RightPanelTab) => {
      const { isRightPanelOpen, rightPanelTab, currentTrack, lyrics, rawLyricsText } = get();
      if (tab === 'lyrics' && !hasLyricsContent(currentTrack, lyrics, rawLyricsText)) {
        return;
      }
      if (tab) {
        if (isRightPanelOpen && rightPanelTab === tab) {
          set({ isRightPanelOpen: false });
        } else {
          set({ isRightPanelOpen: true, rightPanelTab: tab });
        }
      } else {
        set({ isRightPanelOpen: !isRightPanelOpen });
      }
    },

    setRightPanelTab: (rightPanelTab: RightPanelTab) => {
      if (rightPanelTab === 'lyrics') {
        const { currentTrack, lyrics, rawLyricsText } = get();
        if (!hasLyricsContent(currentTrack, lyrics, rawLyricsText)) {
          return;
        }
      }
      set({ rightPanelTab, isRightPanelOpen: true });
    },

    setIsTrackInfoOpen: (isTrackInfoOpen: boolean) => {
      set({ isTrackInfoOpen });
    },

    toggleTrackInfo: () => {
      set((state) => ({ isTrackInfoOpen: !state.isTrackInfoOpen }));
    },

    setIsFullscreen: (isFullscreen: boolean) => {
      set({ isFullscreen });
    },

    setIsDebugOpen: (isDebugOpen: boolean) => {
      set({ isDebugOpen });
    },

    setIsLoginOpen: (isLoginOpen: boolean) => {
      set({ isLoginOpen });
    },

    fetchLyrics: async (trackId: string, force = false) => {
      const session = captureApiSession();
      const request = ++lyricsRequest;
      set({ isLyricsLoading: true, lyrics: [], rawLyricsText: '' });
      try {
        const data = await apiFetchLyrics(trackId, force);
        if (!isApiSessionCurrent(session)) return;
        // Ответ устаревшего запроса (трек уже переключили) не должен
        // перезаписывать текст актуального трека.
        if (request !== lyricsRequest || get().currentTrack?.id !== trackId) return;
        const { lyrics: parsed, rawLyricsText } = parseLyricsPayload(data);
        const hasLyrics = parsed.length > 0 || Boolean(rawLyricsText && rawLyricsText.trim().length > 0);

        const currentTrack = get().currentTrack;
        const updatedTrack = currentTrack && currentTrack.id === trackId
          ? { ...currentTrack, has_lyrics: hasLyrics }
          : currentTrack;

        set({
          currentTrack: updatedTrack,
          lyrics: parsed,
          rawLyricsText,
          isLyricsLoading: false,
        });

        if (!hasLyrics && get().isRightPanelOpen && get().rightPanelTab === 'lyrics') {
          set({ rightPanelTab: 'queue' });
        }
      } catch (err) {
        if (request !== lyricsRequest || !isApiSessionCurrent(session) || get().currentTrack?.id !== trackId) return;
        console.warn('Could not fetch lyrics:', err);
        set({ lyrics: [], rawLyricsText: '', isLyricsLoading: false });
        if (get().isRightPanelOpen && get().rightPanelTab === 'lyrics') {
          set({ rightPanelTab: 'queue' });
        }
      }
    },

    updateTime: (currentTime: number, duration: number) => {
      set({ currentTime, duration });
    },

    setStatus: (status: PlaybackStatus) => {
      set({ status });
    },

    toggleLike: async (trackId, displayedLike, sourceTrack) => {
      const session = captureApiSession();
      if (!session.token) { set({ isLoginOpen: true }); return; }
      if (pendingLikes.get(trackId) === session.generation) return;
      pendingLikes.set(trackId, session.generation);
      const state = get();
      const track = sourceTrack ?? (state.currentTrack?.id === trackId ? state.currentTrack : state.queue.find(t => t.id === trackId));
      const wasLiked = displayedLike ?? state.likesById[trackId] ?? !!track?.is_liked;
      const update = (liked: boolean) => {
        set(s => ({ likesById: { ...s.likesById, [trackId]: liked } }));
        get().updateTrackInStore(trackId, { is_liked: liked });
        queryClient.setQueriesData<Track[]>({ queryKey: ['favorites'] }, old => {
          if (!old) return old;
          const others = old.filter(t => t.id !== trackId);
          return liked && track ? [{ ...track, is_liked: true }, ...others] : others;
        });
      };
      update(!wasLiked);
      try {
        const response = await toggleLikeTrack(trackId, wasLiked);
        if (!isApiSessionCurrent(session)) return;
        const liked = response.is_liked ?? !wasLiked;
        if (liked === wasLiked) update(liked);
        if (liked) {
          const listenMs = state.currentTrack?.id === trackId ? Math.round(state.currentTime * 1000) : 0;
          sendWaveFeedback(trackId, 'like', listenMs, Math.round((track?.duration ?? 0) * 1000)).catch(() => {});
        }
        void queryClient.invalidateQueries({ queryKey: ['favorites'] });
        void queryClient.invalidateQueries({ queryKey: ['tracks'] });
      } catch {
        if (isApiSessionCurrent(session)) { update(wasLiked); toast.error('Не удалось сохранить оценку'); }
      } finally {
        if (pendingLikes.get(trackId) === session.generation) pendingLikes.delete(trackId);
      }
    },

    recordHistory: (track: Track) => {
      if (!track?.id || isDemoTrack(track.id) || !localStorage.getItem('puuk_token')) return;

      set((state) => {
        const withoutDuplicate = state.recentlyPlayed.filter((t) => t.id !== track.id);
        return {
          recentlyPlayed: [track, ...withoutDuplicate].slice(0, HISTORY_LIMIT),
          history: [track, ...state.history.filter((t) => t.id !== track.id)].slice(0, HISTORY_LIMIT),
        };
      });

      recordTrackHistory(track.id).catch(() => {});
    },

    loadHistory: async () => {
      const session = captureApiSession();
      if (!localStorage.getItem('puuk_token')) {
        set({ history: [], recentlyPlayed: [], isHistoryLoading: false });
        return;
      }
      set({ isHistoryLoading: true });
      try {
        const serverHistory = await fetchHistory(HISTORY_LIMIT);
        if (!isApiSessionCurrent(session)) return;
        const seen = new Set<string>();
        const deduped = serverHistory.filter((track) => {
          if (seen.has(track.id)) return false;
          seen.add(track.id);
          return true;
        });
        set({ recentlyPlayed: deduped, history: deduped, isHistoryLoading: false });
      } catch (err) {
        console.warn('Could not load listening history:', err);
        set({ isHistoryLoading: false });
      }
    },

    resetUserData: () => {
      waveSearch.reset();
      personalWave = false;
      pendingLikes.clear();
      originalOrder = [];
      ++audioLoadGeneration;
      invalidateWaveRequests();
      desiredPlaying = false;
      exhausted = false;
      cancelAudio();
      if (typeof navigator !== 'undefined' && navigator.mediaSession) {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
        for (const action of ['play', 'pause', 'nexttrack', 'previoustrack', 'seekto'] as const) navigator.mediaSession.setActionHandler(action, null);
      }
      if (get().playbackRate !== 1) audioEngine.setPlaybackRate(1);
      set({ currentTrack: null, currentTrackIndex: -1, likesById: {}, queue: [], history: [], recentlyPlayed: [], isHistoryLoading: false, isLyricsLoading: false, lyrics: [], rawLyricsText: '', currentTime: 0, duration: 0, status: 'idle', isWaveActive: false, isWaveLoading: false, wavePlayedIds: [], autoplayAfterQueue: false, isTrackInfoOpen: false,
        sourceKey: null, playbackRate: 1, isShuffled: false, isFullscreen: false, isRightPanelOpen: false, activeView: 'home' });
    },

    updateTrackInStore: (trackId: string, updatedTrack: Partial<Track>) => {
      set((state) => {
        const update = (t: Track): Track => (t.id === trackId ? { ...t, ...updatedTrack } : t);

        let newCurrent = state.currentTrack;
        let newLyrics = state.lyrics;
        let newRawLyrics = state.rawLyricsText;
        let isLyricsLoading = state.isLyricsLoading;

        if (state.currentTrack?.id === trackId) {
          newCurrent = { ...state.currentTrack, ...updatedTrack };

          if (updatedTrack.lyrics !== undefined) {
            // A lookup started before the save must not overwrite the edited LRC.
            ++lyricsRequest;
            isLyricsLoading = false;
            const rawLrc = updatedTrack.lyrics || '';
            newRawLyrics = rawLrc;
            newLyrics = parseLRC(rawLrc);
            const hasLyrics = newLyrics.length > 0 || Boolean(rawLrc.trim().length > 0);
            newCurrent = { ...newCurrent, has_lyrics: hasLyrics };
          }
        }

        return {
          currentTrack: newCurrent,
          queue: state.queue.map(update),
          history: state.history.map(update),
          recentlyPlayed: state.recentlyPlayed.map(update),
          lyrics: newLyrics,
          rawLyricsText: newRawLyrics,
          isLyricsLoading,
        };
      });
    },

    replaceTrackInStore: (trackId: string, updatedTrack: Track) => {
      invalidateAudioTicket(trackId);
      const isCurrent = get().currentTrack?.id === trackId;
      const shouldReplay = isCurrent && desiredPlaying && !exhausted;

      get().updateTrackInStore(trackId, updatedTrack);

      if (!isCurrent) return;
      ++audioLoadGeneration;
      clearStall();
      if (episode) {
        episode.controller.abort();
        episode = null;
      }
      source = null;
      exhausted = false;
      audioEngine.stop();

      const current = get().currentTrack;
      if (!current) return;

      if (shouldReplay) {
        set({ currentTime: 0, duration: current.duration || 0, status: 'loading' });
        void runAudio(current, 0);
      } else {
        desiredPlaying = false;
        set({ currentTime: 0, duration: current.duration || 0, status: 'idle' });
      }
      void get().fetchLyrics(trackId);
    },
  };
});
