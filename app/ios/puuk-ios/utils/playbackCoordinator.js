import { translateMessage } from '../shared/localization/translations';
import { musicLabel } from '../shared/localization/musicLabel';
import { acquirePlayable, getOfflineSession, isOfflineSessionCurrent, markMissing } from '../offline';
/**
 * Playback Coordinator.
 * Coordinates AudioPlayer (expo-audio), AudioCache, and PreloadScheduler.
 * Implements gapless preload/replace mechanism, remote URI fallback,
 * idempotent playback, generation/token race protection,
 * fine-grained error classification, and debug-gated diagnostics.
 */

import { mediaDelivery, boundedMediaOperation } from '../shared/api/media';
import defaultAudioCache from './audioCache';
import defaultPreloadScheduler, { TRACK_STATUS } from './preloadScheduler';
import { isServerCoverUri, resolveCoverUri, resolveLockScreenCover, prefetchCover } from '../shared/media/CoverImage';
import {
  SERVER_URL,
  addSessionListener,
  getAuthSessionGeneration,
} from '../shared/api/api';
import { getSettings } from '../shared/storage/settings';
import {
  applyTrackNormalization,
  computeEffectivePlayerVolume,
  computeTrackNormalizationGainDb,
} from './loudnessNormalization';
import { getTrackId, areTrackIdsEqual } from '../shared/domain/trackAdapter';

// Native expo-audio preload is disabled because it registers an AVQueuePlayer in the native registry,
// which triggers an NSInvalidArgumentException / HostFunction crash in unpatched iOS binaries.
// Background preloading is handled safely and reliably by PreloadScheduler + AudioCache using local file URIs.
let expoPreloadNative = null;

export const BYPASS_AUDIO_CACHE = false;

// iOS keeps the player's intent revision even when there is no AVPlayerItem.
function nativeIntentSnapshot(player) {
  try {
    const status = player?.currentStatus;
    if (status?.sourceIdentityVersion === 1 &&
        Number.isSafeInteger(status.intentRevision) && status.intentRevision >= 0)
      return status;
  } catch {
    // An older or already released player may have no readable snapshot.
  }
  return null;
}

function lockScreenLabels(track) {
  const { language } = getSettings();
  const translate = (key) => translateMessage(key, language);
  return {
    title: musicLabel(track?.title, translate) || translate('unknownTrack'),
    artist: musicLabel(track?.artist, translate) || translate('unknownArtist'),
    albumTitle: musicLabel(track?.album, translate) || 'puuk',
  };
}

const isDev =
  typeof __DEV__ !== 'undefined'
    ? Boolean(globalThis.__DEV__)
    : typeof process !== 'undefined' &&
      process.env &&
      process.env.NODE_ENV !== 'production';

/**
 * Классифицированная ошибка воспроизведения.
 */
export class PlaybackError extends Error {
  /**
   * @param {string} message
   * @param {Object} [options]
   * @param {'local_cache_error' | 'remote_replace_error' | 'play_error' | 'network_timeout' | 'auth_error' | 'unknown'} [options.type]
   * @param {Error} [options.cause]
   * @param {string} [options.trackId]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'PlaybackError';
    this.type = options.type || 'unknown';
    this.code = this.type;
    this.cause = options.cause || null;
    this.trackId = options.trackId ? String(options.trackId) : null;
  }
}

/**
 * Классифицирует произвольную ошибку воспроизведения.
 * @param {Error|any} err
 * @param {string|number} [trackId]
 * @returns {PlaybackError}
 */
export function classifyPlaybackError(err, trackId) {
  if (err instanceof PlaybackError) {
    return err;
  }

  const msg = err?.message || '';
  const safeMessage = 'Playback error';
  const status =
    typeof err?.status === 'number'
      ? err.status
      : typeof err?.statusCode === 'number'
        ? err.statusCode
        : typeof err?.response?.status === 'number'
          ? err.response.status
          : null;
  let type = 'unknown';

  if (status === 401 || status === 403) {
    type = 'auth_error';
  } else if (status === 404) {
    type = 'not_found';
  } else if (
    status === 408 ||
    err?.name === 'TimeoutError' ||
    /\b(timeout|timed out)\b/i.test(msg)
  ) {
    type = 'network_timeout';
  } else if (/\b(cache|local)\b/i.test(msg)) {
    type = 'local_cache_error';
  } else if (/\b(play|playback)\b/i.test(msg)) {
    type = 'play_error';
  } else {
    type = 'remote_replace_error';
  }

  return new PlaybackError(safeMessage, { type, trackId });
}

/**
 * Сравнивает два объекта заголовков без учёта регистра ключей.
 */
export function areHeadersEqual(a, b) {
  if (a === b) return true;
  if (!a && !b) return true;
  const normA = {};
  if (a) {
    for (const [k, v] of Object.entries(a)) {
      if (typeof v === 'string') normA[k.toLowerCase()] = v.trim();
    }
  }
  const normB = {};
  if (b) {
    for (const [k, v] of Object.entries(b)) {
      if (typeof v === 'string') normB[k.toLowerCase()] = v.trim();
    }
  }
  const keysA = Object.keys(normA);
  const keysB = Object.keys(normB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (normA[k] !== normB[k]) return false;
  }
  return true;
}

import { normalizeStreamUrl } from './streamUrl';
export {
  normalizeStreamUrl,
  applyTrackNormalization,
  computeEffectivePlayerVolume,
  computeTrackNormalizationGainDb,
};

export class PlaybackCoordinator {
  constructor(options = {}) {
    this._offlineLease = null;
    this.mediaDelivery = options.resolveMedia ? null : (options.mediaDelivery || mediaDelivery);
    this.resolveMedia = options.resolveMedia || ((track, opts) => this.mediaDelivery.resolve(track, opts));
    this._mediaController = null;
    this._lockCoverController = null;
    this._mediaDescriptor = null;
    this.cache = options.cache || defaultAudioCache;
    this.scheduler = options.scheduler || defaultPreloadScheduler;
    this.preloadNative = options.preloadNative || null;
    this._explicitServerUrl = options.serverUrl || null;
    this._getServerUrl =
      typeof options.getServerUrl === 'function'
        ? options.getServerUrl
        : () => this._explicitServerUrl || SERVER_URL;
    this._lastServerUrl = this._resolveServerUrl();
    this.bypassCache =
      options.bypassCache !== undefined
        ? options.bypassCache
        : BYPASS_AUDIO_CACHE;
    this.debug = Boolean(options.debug);

    // Monotonic clock (injectable for deterministic testing)
    this.clock =
      typeof options.clock === 'function'
        ? options.clock
        : () =>
            typeof globalThis.performance !== 'undefined' &&
            globalThis.performance.now
              ? globalThis.performance.now()
              : Date.now();

    // Native capability / Source Identity Version
    this.identityAvailable = false;
    this._player = null;

    // Independent current state
    this.current = {
      requestId: null,
      trackId: null,
      sourceAttemptId: null,
      source: null, // 'local' | 'remote' | null
      status: 'idle', // 'idle' | 'starting' | 'playing' | 'paused' | 'interrupted' | 'stalled' | 'recovering' | 'error'
      intent: 'play', // 'play' | 'pause'
      positionSeconds: 0,
      error: null, // null | { kind: 'auth'|'not_found'|'transient'|'playback'|'timeout', retryable: boolean, message?: string, holdTrack?: boolean }
    };

    // Independent next state
    this.next = {
      trackId: null,
      status: TRACK_STATUS.IDLE,
      error: null,
    };

    // Compatibility fields
    this.currentTrack = null;
    this.currentTrackId = null;
    this.currentPlayUri = null;
    this.currentIsLocal = false;
    this._currentSourceHeaders = null;
    this.playbackGeneration = 0;
    this.serverEpoch = 0;
    this.upNextQueue = [];
    this.listeners = new Set();

    this.networkStatus = 'good'; // 'good' | 'slow' | 'error'
    this.nextTrackStatus = TRACK_STATUS.IDLE;
    this.networkError = null;
    this.lastErrorType = null;
    this.lastCacheError = null;
    this.isBufferingSlow = false;
    this._bufferingTimeout = null;
    this._backgroundCacheTimer = null;
    this.backgroundCacheDelayMs = options.backgroundCacheDelayMs ?? 5000;

    // Buffering observation and source recovery timeouts
    this.stallTimeoutMs = options.stallTimeoutMs ?? 7000;
    this.headerTimeoutMs = options.headerTimeoutMs ?? 3000;
    this.seekTimeoutMs = options.seekTimeoutMs ?? 5000;

    // Intent and progress confirmation
    this._intentGeneration = 0;
    this._loadedCompletionCallback = null;
    this._lastConfirmedPosition = null;
    this._confirmedPlaybackStarted = false;
    this._finishHandled = false;
    this._acceptedIntentRevision = -1;
    this._pendingStartRevision = null;
    this._startAfterSeek = null;
    this._lastSeekTarget = null;
    this._seekPending = false;
    this._seekCompletionCallback = null;
    this._authEpoch = options.authEpoch ?? 0;
    this._getHeadersAsyncFn = null;

    // Timers
    this._stallWatchdog = null;
    this._activeRetryPromise = null;
    this._manualRetryToken = null;

    // Stable proof tracking (§4.2: >=2 advancing progress spanning 1,000 ms, net advance >= 0.25 s)
    this._progressEvents = [];
    this._hasStableProof = false;

    // Bounded dev diagnostics ring buffer (max 200 entries, safe sanitized fields)
    this._diagnosticsRing = [];
    this._lastProgressDiagnosticTime = -Infinity;

    // Monotonic ID counters
    this._requestIdCounter = 0;
    this._attemptIdCounter = 0;
    this._startedRequestIds = new Set();
    this._retryGeneration = 0;

    // Subscribe to preload scheduler events
    this._unsubscribeScheduler = this.scheduler.addListener((event) => {
      this._handleSchedulerEvent(event);
    });
  }

  get serverUrl() {
    if (this._explicitServerUrl) return this._explicitServerUrl;
    return typeof this._getServerUrl === 'function'
      ? this._getServerUrl()
      : SERVER_URL;
  }

  set serverUrl(value) {
    this._explicitServerUrl = value;
  }

  _resolveServerUrl() {
    const raw = this.serverUrl;
    return (raw || SERVER_URL || 'https://web.puuk.fun')
      .trim()
      .replace(/\/+$/, '');
  }

  _checkIdentityCapability(player) {
    this._player = player;
    if (
      player &&
      player.puukSourceIdentityVersion === 1 &&
      typeof player.replaceWithAttempt === 'function' &&
      typeof player.playForAttempt === 'function' &&
      typeof player.seekForAttempt === 'function'
    ) {
      this.identityAvailable = true;
    } else {
      this.identityAvailable = false;
    }
    return this.identityAvailable;
  }
  _clearStallWatchdog() {
    if (!this._stallWatchdog) return;
    clearTimeout(this._stallWatchdog.timer);
    this._stallWatchdog = null;
  }

  _armStallWatchdog(attemptId, requestId, now) {
    if (!this.identityAvailable) {
      this._clearStallWatchdog();
      return;
    }
    // Each confirmed sample moves the deadline. Only cross the native timer
    // boundary when the previous deadline arrives or the source changes.
    const deadline = now + this.stallTimeoutMs;
    const current = this._stallWatchdog;
    if (current && current.attemptId === attemptId && current.requestId === requestId) {
      current.deadline = deadline;
      return;
    }
    this._clearStallWatchdog();
    const watch = { attemptId, requestId, deadline, timer: null };
    this._stallWatchdog = watch;
    const check = () => {
      // A queued callback from before pause/retry must not touch its successor.
      if (this._stallWatchdog !== watch) return;
      if (this.current.sourceAttemptId !== attemptId ||
          this.current.requestId !== requestId || this.current.intent !== 'play') {
        this._stallWatchdog = null;
        return;
      }
      const remaining = watch.deadline - this.clock();
      if (remaining > 0) {
        watch.timer = setTimeout(check, Math.ceil(remaining));
        return;
      }
      this._stallWatchdog = null;
      // The native item stays installed and owns buffering and resumption.
      this.current.status = 'stalled';
      this.networkStatus = 'slow';
      this.scheduler?.setPlaybackPressure?.({ requestId, phase: 'stalled' });
      this._recordDiagnostic('stall_timeout_fired');
      this._notifyState();
    };
    watch.timer = setTimeout(check, this.stallTimeoutMs);
  }

  _cancelRetry(reason = 'cancelled') {
    this._intentGeneration += 1;
    if (this._retrySourceError &&
        ['user_pause', 'native_pause', 'user_seek', 'user_seekIntent'].includes(reason)) {
      this.current.error = this._retrySourceError;
      if (this.current.intent === 'play') this.current.status = 'error';
    }
    this._retrySourceError = null;
    if (this._manualRetryToken) {
      this._manualRetryToken = null;
      if (reason !== 'user_seek' && reason !== 'user_seekIntent')
        this._seekPending = false;
    }
    if (this._retryCancel) this._retryCancel();
    if (this._loadedCompletionCallback) {
      this._loadedCompletionCallback(null);
      this._loadedCompletionCallback = null;
    }
    if (this._seekCompletionCallback) {
      this._seekCompletionCallback(null);
      this._seekCompletionCallback = null;
    }
  }

  async _resolveRemote(track, { force = false, pendingTicket } = {}) {
    const selection = this.playbackGeneration;
    const auth = getAuthSessionGeneration();
    const server = this._resolveServerUrl();
    const controller = this._mediaController;
    let negotiated = false;
    const descriptor = await boundedMediaOperation(
      async signal => {
        if (pendingTicket) {
          let ticket;
          try {
            ticket = await pendingTicket;
          } catch (error) {
            // A preload near its deadline must not consume the user's whole attempt.
            if (error.code !== 'timeout') throw error;
          }
          if (signal.aborted) throw new PlaybackError('Superseded', { type: 'abort' });
          if (ticket && this.clock() < ticket.usableUntil) return ticket;
        }
        return this.resolveMedia(track, {
          force,
          priority: 'current',
          signal,
          consumeNegotiation: () => {
            if (negotiated) return false;
            negotiated = true;
            return true;
          },
        });
      },
      { signal: controller?.signal },
    );
    if (
      selection !== this.playbackGeneration ||
      auth !== getAuthSessionGeneration() ||
      server !== this._resolveServerUrl() ||
      controller?.signal.aborted
    ) {
      throw new PlaybackError('Superseded', { type: 'abort' });
    }
    this._mediaDescriptor = descriptor;
    return descriptor;
  }

  foreground() {
    if (this.cache.foreground === true) return;
    this.mediaDelivery?.clearForAppStateChange?.();
    this.cache.setForeground?.(true);
    if (!this.current.requestId || !this.currentPlayUri || this.current.status === 'idle' || this.current.error ||
        !areTrackIdsEqual(this.currentTrack, this.current.trackId)) return;
    const cacheOptions = this.current.source === 'remote' && !this.bypassCache
      ? { headers: this._currentSourceHeaders }
      : null;
    this.scheduler.resumeForeground?.(this.currentTrack, cacheOptions);
    if (this.upNextQueue[0]?.coverArt) prefetchCover(this.upNextQueue[0].coverArt);
  }

  _terminateWithError(error, { holdTrack = false } = {}) {
    this._startAfterSeek = null;
    this.syncPendingIntent();
    if (this._pendingStartRevision !== null) {
      this._acceptedIntentRevision = Math.max(this._acceptedIntentRevision, this._pendingStartRevision);
    }
    this._pendingStartRevision = null;
    this._clearStallWatchdog();
    this._cancelRetry('error');
    this.current.status = 'error';
    this._mediaController?.abort();
    this._terminating = true;
    this._terminalUnloaded = false;
    this._terminalUnloadFailed = false;
    if (!holdTrack) {
      try {
        this._unloadSource(this._player);
        this._terminalUnloaded = true;
      } catch {
        this._terminalUnloadFailed = true;
        // Best effort stop when unload is unavailable. Never infer that it succeeded.
        try { this._player?.pause?.(); } catch {}
        this.current.intent = 'pause';
      }
    }
    this._terminating = false;
    this.current.status = 'error';
    const isAuth = error.type === 'auth_error' || error.type === 'auth';
    const isNotFound = error.type === 'not_found' || [403, 404, 410].includes(error.status) || error.type === 'security';
    const isTimeout =
      error.type === 'network_timeout' || error.type === 'timeout';

    let kind = 'playback';
    let retryable = true;

    if (isAuth) {
      kind = 'auth';
      retryable = false;
    } else if (isNotFound) {
      kind = 'not_found';
      retryable = false;
    } else if (isTimeout) {
      kind = 'timeout';
      retryable = true;
    } else if (error.type === 'local_cache_error') {
      kind = 'transient';
      retryable = true;
    }

    const safeMessage =
      kind === 'auth'
        ? 'Authentication failed'
        : kind === 'not_found'
          ? 'Track unavailable'
          : kind === 'timeout'
            ? 'Playback timed out'
            : kind === 'transient'
              ? 'Connection issue'
              : 'Playback error';

    this.current.error = {
      kind,
      retryable,
      ...(holdTrack && { holdTrack }),
      message: this._terminalUnloadFailed ? 'Unable to unload audio' : safeMessage,
    };
    this.networkStatus = 'error';
    this.networkError = this.current.error.message;
    this.lastErrorType = error.type || kind;
    if (
      this.scheduler &&
      typeof this.scheduler.setPlaybackPressure === 'function'
    ) {
      this.scheduler.setPlaybackPressure({
        requestId: this.current.requestId,
        phase: 'idle',
      });
    }
    this._recordDiagnostic('terminated_error', { errorKind: kind });
    this._notifyState();
  }

  _recordDiagnostic(phase, extra = {}) {
    if (!isDev) {
      return;
    }
    const safePhases = [
      'play',
      'starting',
      'playing',
      'paused',
      'interrupted',
      'stalled',
      'recovering',
      'terminated_error',
      'cancelled',
      'intent_play',
      'intent_pause',
      'intent_seek',
      'stable_proof',
      'stall_timeout_fired',
      'progress',
      'loaded',
      'seek',
      'finish',
      'error',
      'event',
      'command',
      'command_warning',
      'command_error',
    ];
    const safePhase = safePhases.includes(phase) ? phase : 'event';
    const now = Math.round(this.clock());
    if (safePhase === 'progress') {
      if (now - this._lastProgressDiagnosticTime < 1000) {
        return;
      }
      this._lastProgressDiagnosticTime = now;
    }

    const safeErrorKind = this.current.error?.kind || extra.errorKind || null;

    const entry = {
      time: now,
      phase: safePhase,
      requestId: this.current.requestId,
      attemptId: this.current.sourceAttemptId,
      trackId: this.current.trackId,
      source: this.current.source,
      intent: this.current.intent,
      status: this.current.status,
      position:
        typeof this.current.positionSeconds === 'number'
          ? this.current.positionSeconds
          : 0,
      errorKind: safeErrorKind,
    };

    if (this._diagnosticsRing.length >= 200) {
      this._diagnosticsRing.shift();
    }
    this._diagnosticsRing.push(entry);
  }

  getDiagnostics() {
    return [...this._diagnosticsRing];
  }

  _unloadSource(player) {
    if (typeof player?.replace !== 'function') throw new Error('unload unavailable');
    const result = player.replace(null);
    // Expo's replace is synchronous. A rejected or deferred command cannot
    // establish that native playback has released the file.
    if (typeof result?.then === 'function') {
      Promise.resolve(result).catch(() => {});
      throw new Error('unload unconfirmed');
    }
    if (result === false) throw new Error('unload rejected');
    this._offlineLease?.release();
    this._offlineLease = null;
  }

  cancelCurrent(reason = 'superseded', player = null) {
    const p = player || this._player;
    const handingOff = reason === 'superseded';
    // A route change can race even the synchronous removal of the previous item.
    const selectionRevision = handingOff ? nativeIntentSnapshot(p)?.intentRevision : undefined;
    this._pendingStartRevision = null;
    this._startAfterSeek = null;
    this._mediaController?.abort();
    this._lockCoverController?.abort();
    this._mediaDescriptor = null;
    this.playbackGeneration += 1;
    this._clearStallWatchdog();
    this._cancelRetry(reason);
    this._activeRetryPromise = null;

    if (reason === 'auth-change' || reason === 'logout') {
      this._authEpoch += 1;
    }

    this.current.requestId = null;
    this.current.sourceAttemptId = null;
    this.current.trackId = null;
    this.current.status = 'idle';
    this.current.source = null;
    this.current.intent = 'pause';

    this._pendingUserSeek = null;
    this._seekPending = false;

    this.currentTrack = null;
    this.currentTrackId = null;
    this.currentPlayUri = null;
    this.currentIsLocal = false;

    if (
      this.scheduler &&
      typeof this.scheduler.setPlaybackPressure === 'function'
    ) {
      this.scheduler.setPlaybackPressure({ requestId: null, phase: 'idle' });
    }

    if (
      reason === 'unmount' ||
      reason === 'logout' ||
      reason === 'auth-change' ||
      reason === 'dismiss' || reason === 'server' || reason === 'token'
    ) {
      if (this.scheduler && typeof this.scheduler.cancelAll === 'function') {
        this.scheduler.cancelAll();
      }
    }

    // Replacing the item already stops its audio. An explicit native pause also
    // ends the background task that bridges finish/Next to the following song.
    if (!handingOff) {
      try { p?.pause?.(); } catch {}
      try { p?.setActiveForLockScreen?.(false); } catch {}
    }
    try {
      this._unloadSource(p);
    } catch {
      if (handingOff) {
        try { p?.pause?.(); } catch {}
      }
    }
    this.cache?.setActiveTrackId?.(null);
    this._recordDiagnostic('cancelled');
    this._notifyState();
    return selectionRevision;
  }

  async setIntent(player, { type, positionSeconds, requestId } = {}) {
    if (
      requestId &&
      (!this.current.requestId || requestId !== this.current.requestId)
    ) {
      return;
    }

    if (
      !this.current.requestId ||
      (this.current.status === 'idle' && type !== 'pause')
    ) {
      return;
    }

    if (type === 'play' && (this._terminalUnloadFailed || this.current.error)) {
      this._notifyState();
      return; // Retry must first prepare a valid source.
    }

    if (type === 'pause' || type === 'play') this._startAfterSeek = null;
    if (type === 'pause') {
      this.current.intent = 'pause';
      this.current.status = 'paused';
      this._clearStallWatchdog();
      this._cancelRetry('user_pause');
      if (
        this.scheduler &&
        typeof this.scheduler.setPlaybackPressure === 'function'
      ) {
        this.scheduler.setPlaybackPressure({
          requestId: this.current.requestId,
          phase: 'suspended',
        });
      }
      this._recordDiagnostic('intent_pause');
      this._notifyState();

      if (player && typeof player.pause === 'function') {
        try {
          await player.pause();
        } catch (err) {
          this._warn('[Coordinator] player.pause failed in setIntent');
        }
      }
      return;
    }

    if (type === 'play') {
      // A new user command supersedes a pause while the next item is loading.
      // The pending selection will issue the one Play once it has an item.
      const pendingStart = this._pendingStartRevision !== null;
      if (pendingStart) {
        this._pendingStartRevision = nativeIntentSnapshot(player)?.intentRevision ?? this._pendingStartRevision;
      }
      if (this._manualRetryToken && this.current.intent !== 'play')
        this._cancelRetry('user_play');
      this.current.intent = 'play';
      const isResuming =
        this.current.status === 'paused' ||
        this.current.status === 'interrupted';
      if (isResuming) {
        this.current.status = 'starting'; // Remains starting until progress confirms audio!
        this._confirmedPlaybackStarted = false;
        this._hasStableProof = false;
        this._progressEvents = [];
        if (
          this.scheduler &&
          typeof this.scheduler.setPlaybackPressure === 'function'
        ) {
          this.scheduler.setPlaybackPressure({
            requestId: this.current.requestId,
            phase: 'startup',
          });
        }
      }
      this._recordDiagnostic('intent_play');
      this._notifyState();
      if (pendingStart) return;

      if (player) {
        try {
          if (
            this.identityAvailable &&
            typeof player.playForAttempt === 'function' &&
            this.current.sourceAttemptId
          ) {
            player.playForAttempt(this.current.sourceAttemptId, null);
          } else if (
            !this.identityAvailable &&
            typeof player.play === 'function'
          ) {
            await player.play();
          }
        } catch (err) {
          this._warn('[Coordinator] player.play failed in setIntent');
        }
      }
      return;
    }

    if (type === 'seek') {
      if (!Number.isFinite(positionSeconds)) return;
      this._pendingUserSeek = Math.max(0, positionSeconds);
      this.current.positionSeconds = this._pendingUserSeek;
      this._cancelRetry('user_seek');
      this._recordDiagnostic('intent_seek');
      this._notifyState();

      return this._applyPendingUserSeek(player);
    }
  }

  async _applyPendingUserSeek(player) {
    const { sourceAttemptId, requestId } = this.current;
    const target = this._pendingUserSeek;
    if (target == null || !player || this.current.error) return;
    if (this.identityAvailable
      ? this._loadedAttemptId !== sourceAttemptId
      : !this.currentPlayUri) return;

    this._pendingUserSeek = null;
    this._lastSeekTarget = target;
    this._seekPending = this.identityAvailable;
    try {
      if (this.identityAvailable) {
        if (player.seekForAttempt(sourceAttemptId, target, null) === true) return;
      } else if (typeof player.seekTo === 'function') {
        await player.seekTo(target);
        return;
      }
    } catch {
      this._warn('[Coordinator] user seek failed');
    }
    if (this.current.requestId === requestId && this.current.sourceAttemptId === sourceAttemptId &&
        this._lastSeekTarget === target && this._pendingUserSeek == null) {
      this._seekPending = false;
      this.current.positionSeconds = this._lastConfirmedPosition ?? 0;
      this._notifyState();
    }
  }

  retryCurrent(player, options = {}) {
    if (this._activeRetryPromise) {
      return this._activeRetryPromise;
    }

    const retryPromise = this._doRetryCurrent(player, options).finally(() => {
      if (this._activeRetryPromise === retryPromise) {
        this._activeRetryPromise = null;
      }
    });
    this._activeRetryPromise = retryPromise;

    return this._activeRetryPromise;
  }

  // Each retry wait owns its cancellation and timer. A late settlement cannot
  // clear the callback belonging to a newer retry.
  async _retryWait(operation, timeoutMs, isStale) {
    if (isStale()) throw new Error('Retry cancelled');
    let timer;
    let cancel;
    const cancelled = new Promise((_, reject) => {
      cancel = () => reject(new Error('Retry cancelled'));
      this._retryCancel = cancel;
      timer = setTimeout(
        () =>
          reject(
            new PlaybackError('Playback timed out', {
              type: 'network_timeout',
            }),
          ),
        Math.max(0, timeoutMs),
      );
    });
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => {
          if (isStale()) throw new Error('Retry cancelled');
          return operation();
        }),
        cancelled,
      ]);
      if (isStale()) throw new Error('Retry cancelled');
      return result;
    } finally {
      clearTimeout(timer);
      if (this._retryCancel === cancel) this._retryCancel = null;
    }
  }

  async _doRetryCurrent(player, options = {}) {
    const track = this.currentTrack;
    const requestId = this.current.requestId;
    if (
      !track ||
      !requestId ||
      (options.requestId && options.requestId !== requestId) ||
      (options.automatic && (!this.current.error?.retryable || this.current.intent !== 'play'))
    ) {
      return { isLocal: false, uri: null };
    }

    // Resolve terminal state before creating a retry token or mutating generations.
    if (this._terminalUnloadFailed) {
      try {
        this._unloadSource(player);
        this._terminalUnloadFailed = false;
        this._terminalUnloaded = true;
      } catch {
        this._notifyState();
        return { isLocal: false, uri: null, requestId };
      }
    }
    // Snapshot native intent before any awaited ticket operation. Every installation
    // compares it under the native source lock, including paused preparation.
    let retrySnapshot = null;
    if (this.identityAvailable) {
      try { retrySnapshot = player.currentStatus; } catch {}
      const expectedAttempt = this._terminalUnloaded ? null : this.current.sourceAttemptId;
      const atomicIntent = player.puukExpectedIntentVersion === 1 &&
        typeof player.replaceWithExpectedIntent === 'function';
      if (retrySnapshot?.sourceIdentityVersion !== 1 ||
          retrySnapshot.sourceAttemptId !== expectedAttempt ||
          !['play', 'pause'].includes(retrySnapshot.nativeIntent) ||
          !Number.isInteger(retrySnapshot.intentRevision) || retrySnapshot.intentRevision < 0 ||
          (retrySnapshot.nativeIntent === 'pause' && !atomicIntent)) {
        // Older binaries cannot prepare paused sources atomically.
        this.current.intent = 'pause';
        this._notifyState();
        return { isLocal: false, uri: null, requestId };
      }
      this.current.intent = retrySnapshot.nativeIntent;
      this._acceptedIntentRevision = retrySnapshot.intentRevision;
      if (options.automatic && retrySnapshot.nativeIntent !== 'play') {
        this._notifyState();
        return { isLocal: false, uri: null, requestId };
      }
    }

    this._clearStallWatchdog();
    this._cancelRetry('manual_retry');
    const retryGen = ++this._retryGeneration;
    this._manualRetryToken = retryGen;
    const generation = ++this.playbackGeneration;
    const intentGeneration = this._intentGeneration;
    if (options.authEpoch !== undefined) this._authEpoch = options.authEpoch;
    const auth = this._authEpoch;
    const intent = this.current.intent;
    const holdTrack = Boolean(options.automatic && this.current.error?.holdTrack);
    const target = this.current.positionSeconds ?? 0;
    let attempt = this.current.sourceAttemptId;
    const isStale = () =>
      this._retryGeneration !== retryGen ||
      this.playbackGeneration !== generation ||
      this._intentGeneration !== intentGeneration ||
      this._authEpoch !== auth ||
      this.current.requestId !== requestId ||
      this.current.sourceAttemptId !== attempt;
    const result = {
      isLocal: false,
      uri: null,
      requestId,
      sourceAttemptId: attempt,
    };
    this._mediaController?.abort();
    this._mediaController = new AbortController();
    this._retrySourceError = this.current.error;
    this.current.error = null;
    this.current.status = intent === 'play' ? 'recovering' : 'paused';
    this.networkError = null;
    this.networkStatus = 'good';
    this.lastErrorType = null;
    this._confirmedPlaybackStarted = false;
    this._progressEvents = [];
    this._hasStableProof = false;
    this._pendingUserSeek = null;
    this._seekPending = true;
    this.scheduler?.setPlaybackPressure?.({
      requestId,
      phase: intent === 'play' ? 'recovering' : 'suspended',
    });
    this._notifyState();

    let seekCallback = null;
    try {
      const getHeaders = options.getHeaders || options.getHeadersAsync;
      if (getHeaders) this._getHeadersAsyncFn = getHeaders;
      const descriptor = await this._retryWait(
        () => this._resolveRemote(track, { force: true }),
        3000,
        isStale,
      );
      if (isStale()) return result;
      const uri = descriptor.uri;
      const cleanHeaders = { ...descriptor.headers };
      const source = { uri, headers: cleanHeaders };
      const oldAttempt = attempt;
      const oldSource = this.current.source;
      const oldUri = this.currentPlayUri;
      const oldIsLocal = this.currentIsLocal;
      const oldHeaders = this._currentSourceHeaders;
      const newAttempt = `att_${++this._attemptIdCounter}_${Date.now()}`;
      const accepted = await this._retryWait(
        () => {
          // Identity changes in the same synchronous turn as installation;
          // old installed-source intent remains valid until this boundary.
          attempt = newAttempt;
          result.sourceAttemptId = attempt;
          this.current.sourceAttemptId = attempt;
          this.current.source = 'remote';
          this.currentPlayUri = uri;
          this.currentIsLocal = false;
          this._currentSourceHeaders = cleanHeaders;
          this._loadedAttemptId = null;
          if (!this.identityAvailable) return player.replace(source);
          if (player.puukExpectedIntentVersion === 1 &&
              typeof player.replaceWithExpectedIntent === 'function') {
            return player.replaceWithExpectedIntent(source, attempt,
              retrySnapshot.intentRevision, retrySnapshot.sourceAttemptId,
              retrySnapshot.nativeIntent);
          }
          // Legacy guarded API supports play intent only; paused path was rejected above.
          return player.replaceWithAttempt(source, attempt,
            retrySnapshot.intentRevision, retrySnapshot.sourceAttemptId);
        },
        this.headerTimeoutMs,
        isStale,
      );
      if (isStale()) return result;
      if (this.identityAvailable && accepted !== true) {
        this.current.sourceAttemptId = oldAttempt;
        this.current.source = oldSource;
        this.currentPlayUri = oldUri;
        this.currentIsLocal = oldIsLocal;
        this._currentSourceHeaders = oldHeaders;
        attempt = oldAttempt;
        throw new PlaybackError('Source replacement rejected', {
          type: 'play_error',
        });
      }
      this._terminalUnloaded = false;
      this._retrySourceError = null;
      result.uri = uri;
      result.confirmation = this.identityAvailable ? 'pending' : 'unavailable';

      if (this.identityAvailable) {
        if (this._loadedAttemptId !== attempt) {
          let loadedCallback;
          try {
            await this._retryWait(
              () =>
                new Promise((resolve) => {
                  if (this._loadedAttemptId === attempt) return resolve();
                  loadedCallback = (event) => resolve(event);
                  this._loadedCompletionCallback = loadedCallback;
                }),
              this.seekTimeoutMs,
              isStale,
            );
          } finally {
            if (this._loadedCompletionCallback === loadedCallback)
              this._loadedCompletionCallback = null;
          }
        }
        if (isStale()) return result;
        const revision = this._acceptedIntentRevision;
        if (!Number.isInteger(revision) || revision < 0)
          throw new PlaybackError('Missing native revision', {
            type: 'play_error',
          });
        // Register before issuing the command: a native acknowledgement may be synchronous.
        await this._retryWait(
          () =>
            new Promise((resolve, reject) => {
              seekCallback = (event) => {
                if (
                  event?.sourceAttemptId === attempt &&
                  event.intentRevision === revision &&
                  event.seekOrigin === 'recovery'
                ) {
                  if (event.seekCompleted === true) resolve(event);
                  else
                    reject(
                      new PlaybackError('Position restoration failed', {
                        type: 'play_error',
                      }),
                    );
                  return true;
                }
                return false;
              };
              this._seekCompletionCallback = seekCallback;
              if (player.seekForAttempt(attempt, target, revision) !== true) {
                reject(
                  new PlaybackError('Position restoration rejected', {
                    type: 'play_error',
                  }),
                );
              }
            }),
          this.seekTimeoutMs,
          isStale,
        );
      } else if (target > 0 && typeof player.seekTo === 'function') {
        await this._retryWait(
          () => player.seekTo(target),
          this.seekTimeoutMs,
          isStale,
        );
      }
      if (isStale()) return result;
      this._seekPending = false;
      this.current.positionSeconds = target;
      this._lastConfirmedPosition = target;
      if (intent === 'play' && this.current.intent === 'play') {
        const acceptedPlay = await this._retryWait(
          () =>
            this.identityAvailable
              ? player.playForAttempt(attempt, this._acceptedIntentRevision)
              : player.play(),
          this.seekTimeoutMs,
          isStale,
        );
        if (isStale()) return result;
        if (this.identityAvailable && acceptedPlay !== true)
          throw new PlaybackError('Resume rejected', { type: 'play_error' });
        this.current.status = 'starting';
      } else {
        this.current.status = 'paused';
      }
      this._notifyState();
    } catch (error) {
      if (!isStale())
        this._terminateWithError(
          classifyPlaybackError(error, this.current.trackId),
          { holdTrack: holdTrack && !this._terminalUnloaded },
        );
    } finally {
      if (this._seekCompletionCallback === seekCallback)
        this._seekCompletionCallback = null;
      if (!isStale()) this._seekPending = false;
      if (this._manualRetryToken === retryGen) this._manualRetryToken = null;
    }
    return result;
  }

  // Commands can arrive before their JS events, including a resume between
  // items. Only commands newer than the selection can change its intent.
  syncPendingIntent() {
    const installing = this._pendingStartRevision !== null;
    if (!installing && (!this.identityAvailable || this.current.status !== 'starting')) return;
    const status = nativeIntentSnapshot(this._player);
    if (!status) return;
    // During buffering the Wave timer must observe a pause on this item
    // even before the event arrives. Never reapply an existing Play from a
    // snapshot: its newer revision can hide a queued installation error.
    const relevant = installing ? status.intentRevision > this._pendingStartRevision
      : status.sourceAttemptId === this.current.sourceAttemptId;
    if (relevant && (status.nativeIntent === 'pause' || status.nativeIntent === 'interrupted' ||
        (status.nativeIntent === 'play' && this.current.intent === 'pause'))) {
      this.handleNativeStatus(this._player, { ...status, nativeEvent: 'intent' });
    }
    return status;
  }

  // A failed item no longer accepts events. A pause can still arrive while
  // the controller looks up a fallback, after the failed source was unloaded.
  canAdvanceAfterFailure(requestId) {
    if (this.current.requestId !== requestId || !this.current.error || this.current.intent !== 'play') return false;
    const status = this.identityAvailable && nativeIntentSnapshot(this._player);
    return !status || status.intentRevision <= this._acceptedIntentRevision || status.nativeIntent === 'play';
  }

  _startSelection(player, attemptId, snapshot, isCurrent) {
    // Guard the start under the native source lock. A concurrent seek can
    // invalidate the revision without actually starting the installed item.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!isCurrent() || this.current.intent !== 'play') return false;
      if (snapshot?.sourceAttemptId === attemptId && snapshot.nativeIntent === 'play' &&
          snapshot.playing === true) return true;
      const accepted = snapshot && typeof player.playForSelection === 'function'
        ? player.playForSelection(attemptId, snapshot.intentRevision)
        : player.playForAttempt(attemptId, snapshot?.nativeIntent === 'play' ? snapshot.intentRevision : null);
      if (accepted || !isCurrent()) return accepted;
      const live = this.syncPendingIntent();
      if (!snapshot || live?.sourceAttemptId !== attemptId ||
          live.intentRevision <= snapshot.intentRevision) return false;
      if (live.nativeIntent === 'play' && live.playing === true) return true;
      // A seek keeps the old native intent, including a pause superseded
      // by the app's pending Play. Never guess which command changed the
      // revision. After one retry, wait for the actual seek acknowledgement.
      const retainedPause = live.nativeIntent === 'pause' && snapshot.nativeIntent === 'pause' &&
        live.intentRevision === snapshot.intentRevision + 1 && typeof player.playForSelection === 'function';
      if (retainedPause || (attempt === 1 && live.nativeIntent === 'play')) {
        this._startAfterSeek = { attemptId, revision: live.intentRevision, isCurrent };
        return true;
      }
      if (live.nativeIntent !== 'play') return false;
      snapshot = live;
    }
    return false;
  }

  handleNativeStatus(player, event) {
    if (this._terminating || this.current.error) return { accepted: false, didStart: false, didFinish: false };
    if (!this.identityAvailable || event?.sourceIdentityVersion !== 1) {
      return { accepted: false, didStart: false, didFinish: false };
    }

    if (event.sourceAttemptId == null) {
      // Only a live intent can cross the empty interval. Never attribute a
      // source-less progress, failure or completion to the incoming item.
      const live = this._pendingStartRevision !== null && event.nativeEvent === 'intent' &&
        event.intentRevision > this._pendingStartRevision && nativeIntentSnapshot(player);
      if (!live || live.sourceAttemptId != null || live.intentRevision !== event.intentRevision ||
          live.nativeIntent !== event.nativeIntent || event.error || event.didJustFinish)
        return { accepted: false, didStart: false, didFinish: false };
      event = { nativeEvent: 'intent', nativeIntent: live.nativeIntent, intentRevision: live.intentRevision };
    } else if (!event.sourceAttemptId || event.sourceAttemptId !== this.current.sourceAttemptId) {
      return { accepted: false, didStart: false, didFinish: false };
    }

    const incomingRevision =
      typeof event.intentRevision === 'number' ? event.intentRevision : null;
    if (incomingRevision !== null) {
      if (
        this._acceptedIntentRevision >= 0 &&
        incomingRevision < this._acceptedIntentRevision
      ) {
        return { accepted: false, didStart: false, didFinish: false };
      }
    }

    this._recordDiagnostic(event.nativeEvent || 'event');

    const deferred = this._startAfterSeek;
    if (deferred && (deferred.attemptId !== event.sourceAttemptId ||
        incomingRevision > deferred.revision || event.nativeEvent === 'intent')) {
      this._startAfterSeek = null;
    }

    let didStart = false;
    let didFinish = false;

    // Item failure and intent are separate facts. An error snapshot can have
    // been captured during installation, before the explicit play command,
    // and delivered ahead of that command's newer intent event. Its retained
    // pause field is not a new pause. Explicit intent events and the revision
    // fence above still own pause/seek ordering.
    // Command return is not delivery acknowledgement: queued loaded/error
    // snapshots captured by replace still precede the first native intent.
    if (
      event.nativeEvent === 'intent' &&
      this._explicitInstallAttempt === event.sourceAttemptId
    ) {
      this._explicitInstallAttempt = null;
    }
    const sourceError = event.nativeEvent === 'error' || Boolean(event.error);
    const intentEvent =
      event.nativeEvent === 'intent' || event.nativeEvent === 'seekIntent';
    const pausedPresentation =
      (!sourceError || intentEvent) &&
      (event.nativeIntent === 'pause' || event.nativeIntent === 'interrupted');
    const installingReady =
      ['loaded', 'error', 'snapshot'].includes(event.nativeEvent) &&
      this._explicitInstallAttempt === event.sourceAttemptId;
    const newPause =
      pausedPresentation &&
      !installingReady &&
      (this.current.intent !== 'pause' ||
        (event.nativeEvent === 'intent' &&
          (incomingRevision === null ||
            incomingRevision > this._acceptedIntentRevision)));
    if (newPause) {
      this.current.intent = 'pause';
      this.current.status =
        event.nativeIntent === 'interrupted' ? 'interrupted' : 'paused';
      this._clearStallWatchdog();
      this._cancelRetry('native_pause');
      if (incomingRevision !== null) {
        this._acceptedIntentRevision = Math.max(
          this._acceptedIntentRevision,
          incomingRevision,
        );
      }
      if (
        this.scheduler &&
        typeof this.scheduler.setPlaybackPressure === 'function'
      ) {
        this.scheduler.setPlaybackPressure({
          requestId: this.current.requestId,
          phase: 'suspended',
        });
      }
      this._notifyState();
      if (!sourceError && event.isLoaded === true) {
        this._loadedAttemptId = event.sourceAttemptId;
        void this._applyPendingUserSeek(player);
      }
      return this._acceptedStatus();
    }

    // Native system resume: strictly newer play revision required
    if (
      (!sourceError || intentEvent) &&
      event.nativeIntent === 'play' &&
      this.current.intent === 'pause'
    ) {
      if (
        incomingRevision !== null &&
        incomingRevision > this._acceptedIntentRevision
      ) {
        this._acceptedIntentRevision = incomingRevision;
        this.current.intent = 'play';
        this.current.status = 'starting'; // Remains starting until progress confirms audio!
        this._confirmedPlaybackStarted = false;
        // A lock-screen Play starts a fresh stability window just like a
        // foreground Play. Pre-pause progress cannot confirm the new intent.
        this._hasStableProof = false;
        this._progressEvents = [];
        if (
          this.scheduler &&
          typeof this.scheduler.setPlaybackPressure === 'function'
        ) {
          this.scheduler.setPlaybackPressure({
            requestId: this.current.requestId,
            phase: 'startup',
          });
        }
        this._notifyState();
      }
    }

    if (incomingRevision !== null) {
      this._acceptedIntentRevision = Math.max(
        this._acceptedIntentRevision,
        incomingRevision,
      );
    }

    if (event.nativeEvent === 'seekIntent') {
      if (event.seekOrigin === 'user') {
        if (this._startAfterSeek?.revision === incomingRevision) this._startAfterSeek.seeking = true;
        this._pendingUserSeek = null;
        this._seekPending = true;
        if (typeof event.seekTargetSeconds === 'number') {
          this._lastSeekTarget = event.seekTargetSeconds;
          this.current.positionSeconds = event.seekTargetSeconds;
        }
        this._cancelRetry('user_seekIntent');
      }
      return this._acceptedStatus();
    }

    if (event.nativeEvent === 'loaded') {
      this._loadedAttemptId = event.sourceAttemptId;
      if (this._loadedCompletionCallback) {
        this._loadedCompletionCallback(event);
        this._loadedCompletionCallback = null;
      }
      void this._applyPendingUserSeek(player);
      return this._acceptedStatus();
    }

    if (event.nativeEvent === 'seek') {
      const callback = this._seekCompletionCallback;
      if (callback) {
        const consumed = callback(event);
        if (consumed === false)
          return { accepted: false, didStart: false, didFinish: false };
        if (this._seekCompletionCallback === callback)
          this._seekCompletionCallback = null;
      }
      if (typeof event.seekCompleted === 'boolean') {
        this._seekPending = false;
        const pos =
          Number.isFinite(event.currentTime)
            ? event.currentTime
            : (event.seekCompleted ? this._lastSeekTarget : this._lastConfirmedPosition) ?? 0;
        this.current.positionSeconds = pos;
        this._lastConfirmedPosition = pos;
        this._progressEvents = [];
        this._hasStableProof = false;
        this._notifyState();
        const start = this._startAfterSeek;
        if (start?.seeking && start.revision === incomingRevision && event.seekOrigin === 'user') {
          this._startAfterSeek = null;
          const live = nativeIntentSnapshot(player);
          if (start.isCurrent() && live?.sourceAttemptId === start.attemptId &&
              live.intentRevision === start.revision && !live.playing) {
            if (typeof player.playForSelection === 'function') player.playForSelection(start.attemptId, start.revision);
            else if (live.nativeIntent === 'play') player.playForAttempt(start.attemptId, start.revision);
          }
        }
      }
      return this._acceptedStatus();
    }

    if (!sourceError && event.isLoaded === true) {
      this._loadedAttemptId = event.sourceAttemptId;
      if (this._pendingUserSeek != null) {
        void this._applyPendingUserSeek(player);
        if (event.nativeEvent === 'progress') return this._acceptedStatus();
      }
    }

    // Strict confirmation requirements (§4.2):
    // ONLY nativeEvent progress AND loaded AND playing AND nativeIntent play AND finite actual advance.
    const isAdvancingTime =
      typeof event.currentTime === 'number' &&
      Number.isFinite(event.currentTime) &&
      !this._seekPending &&
      (this._lastConfirmedPosition === null
        ? event.currentTime > 0
        : event.currentTime > this._lastConfirmedPosition);

    const isConfirmedProgress =
      !sourceError &&
      event.nativeEvent === 'progress' &&
      event.isLoaded === true &&
      event.playing === true &&
      event.nativeIntent === 'play' &&
      this.current.intent === 'play' &&
      isAdvancingTime;

    if (isConfirmedProgress) {
      const sampleTime = this.clock();
      const stateChanged = this.current.status !== 'playing' ||
        this.networkStatus !== 'good' || !this._confirmedPlaybackStarted;
      this.current.positionSeconds = event.currentTime;
      this._lastConfirmedPosition = event.currentTime;

      if (this.current.status === 'stalled' && this._hasStableProof) {
        this.scheduler?.setPlaybackPressure?.({
          requestId: this.current.requestId,
          phase: 'stable',
        });
      }

      if (!this._confirmedPlaybackStarted) {
        this._confirmedPlaybackStarted = true;
        const reqId = this.current.requestId;
        const isFirstForLogicalRequest =
          reqId && !this._startedRequestIds.has(reqId);
        if (isFirstForLogicalRequest) {
          this._startedRequestIds.add(reqId);
          while (this._startedRequestIds.size > 200) this._startedRequestIds.delete(this._startedRequestIds.values().next().value);
          didStart = true;
        } else if (!reqId) {
          didStart = true;
        }
        this.networkError = null;
        this.lastErrorType = null;
      }
      this.current.status = 'playing';
      this.networkStatus = 'good';
      this._armStallWatchdog(this.current.sourceAttemptId, this.current.requestId, sampleTime);

      if (!this._hasStableProof) {
        this._progressEvents.push({ time: sampleTime, position: event.currentTime });
        this._progressEvents = this._progressEvents.filter(
          (e) => sampleTime - e.time <= 10000,
        );
        const oldest = this._progressEvents[0];
        if (this._progressEvents.length >= 2 && sampleTime - oldest.time >= 1000 &&
            event.currentTime - oldest.position >= 0.25) {
          this._hasStableProof = true;
          this._progressEvents.length = 0;
          if (
            this.scheduler &&
            typeof this.scheduler.setPlaybackPressure === 'function'
          ) {
            this.scheduler.setPlaybackPressure({
              requestId: this.current.requestId,
              phase: 'stable',
            });
          }
          this._recordDiagnostic('stable_proof');
        }
      }

      if (stateChanged) this._notifyState();
    }

    if (!sourceError && (event.nativeEvent === 'finish' || event.didJustFinish)) {
      if (!this._finishHandled) {
        this._finishHandled = true;
        didFinish = true;
        this.current.status = 'idle';
        this._clearStallWatchdog();
        this._cancelRetry('finish');
        if (
          this.scheduler &&
          typeof this.scheduler.setPlaybackPressure === 'function'
        ) {
          this.scheduler.setPlaybackPressure({
            requestId: this.current.requestId,
            phase: 'idle',
          });
        }
        this._notifyState();
      }
    }

    if (sourceError) {
      const errorPayload =
        event.error && typeof event.error === 'object'
          ? event.error
          : new Error(
              typeof event.error === 'string' ? event.error : 'Native playback error',
            );
      const error = classifyPlaybackError(errorPayload, this.current.trackId);
      if (!this._seekPending && Number.isFinite(event.currentTime)) {
        this.current.positionSeconds = Math.max(
          this.current.positionSeconds,
          event.currentTime,
        );
      }

      if (
        this.current.source === 'local' &&
        error.type !== 'auth_error' &&
        error.type !== 'not_found'
      ) {
        if (this._offlineLease) {
          const { session, mediaKey } = this._offlineLease;
          markMissing(session, mediaKey, 'native_source_failed').catch(() => {});
        } else if (this.currentPlayUri) {
          this.cache
            ?.invalidate?.(this.current.trackId, this.currentPlayUri)
            ?.catch(() => {});
        }
        this._terminateWithError(
          new PlaybackError('Local audio failed', {
            type: 'local_cache_error',
            cause: errorPayload,
            trackId: this.current.trackId,
          }),
        );
      } else {
        this._terminateWithError(error, { holdTrack: this.current.source === 'remote' });
      }
    }

    return this._acceptedStatus(didStart, didFinish);
  }

  _acceptedStatus(didStart = false, didFinish = false) {
    const { requestId, intent } = this.current;
    return { accepted: true, didStart, didFinish, requestId, intent };
  }

  destroy() {
    this.cancelCurrent('unmount');
    if (this._unsubscribeScheduler) {
      this._unsubscribeScheduler();
      this._unsubscribeScheduler = null;
    }
    if (this._bufferingTimeout) {
      clearTimeout(this._bufferingTimeout);
      this._bufferingTimeout = null;
    }
    if (this._backgroundCacheTimer) {
      clearTimeout(this._backgroundCacheTimer);
      this._backgroundCacheTimer = null;
    }
    this.listeners.clear();
  }

  /**
   * Выполняет player.replace с защитой от out-of-order завершения.
   * Если устаревший replace завершается позже, чем уже начал играть более новый трек,
   * повторно устанавливает актуальный источник, сохраняя паузу/seek (без безусловного play).
   *
   * @private
   */
  async _performReplace(
    player,
    source,
    isCurrent,
    generation,
    serverEpoch,
    attemptId = null,
  ) {
    if (!isCurrent()) {
      return { superseded: true };
    }

    if (
      this.identityAvailable &&
      typeof player.replaceWithAttempt === 'function' &&
      attemptId
    ) {
      this.syncPendingIntent();
      if (!isCurrent()) return { superseded: true };
      const res = player.replaceWithAttempt(source, attemptId, null, null);
      const ok = typeof res?.then === 'function' ? await res : res;
      if (!ok) {
        return { superseded: true };
      }
    } else {
      await player.replace(source);
    }

    if (!isCurrent()) {
      // Guarded native replacement is synchronous. A late bridge promise is
      // never authority to reinstall or resume the newer logical selection.
      if (this.identityAvailable) return { superseded: true };
      if (
        this.currentPlayUri &&
        this.currentPlayUri !== source.uri &&
        this.playbackGeneration > generation &&
        (serverEpoch === undefined || this.serverEpoch === serverEpoch)
      ) {
        const repairGeneration = this.playbackGeneration;
        const repairRequest = this.current.requestId;
        const repairAuth = this._authEpoch;
        const repairIntent = this._intentGeneration;
        const ownsRepair = () =>
          this.playbackGeneration === repairGeneration &&
          this.current.requestId === repairRequest &&
          this._authEpoch === repairAuth &&
          this._intentGeneration === repairIntent;
        const currentSource = this.currentIsLocal
          ? { uri: this.currentPlayUri }
          : {
              uri: this.currentPlayUri,
              ...(this._currentSourceHeaders
                ? { headers: this._currentSourceHeaders }
                : {}),
            };
        try {
          if (!ownsRepair()) return { superseded: true };
          await player.replace(currentSource);
          if (!ownsRepair()) return { superseded: true };
          if (
            this.current.positionSeconds > 0 &&
            typeof player.seekTo === 'function'
          ) {
            await player.seekTo(this.current.positionSeconds);
            if (!ownsRepair()) return { superseded: true };
          }
          if (ownsRepair() && this.current.intent === 'play')
            await player.play();
        } catch {
          // An obsolete legacy repair cannot fail a later selection.
          if (ownsRepair()) this._warn('legacy_repair_failed');
        }
      }
      return { superseded: true };
    }

    return { superseded: false };
  }

  /**
   * Воспроизводит трек:
   * 1. Идемпотентность: если тот же трек уже загружен из того же источника, просто вызывает play()
   * 2. Generation token: защищает от race condition при быстром переключении треков (A -> B)
   * 3. Cache-first с плавным fallback на remote при локальной ошибке
   * 4. Разделение ошибок (PlaybackError)
   * 5. Диагностика скрыта под debug-флагом
   *
   * @param {Object} player - Экземпляр AudioPlayer
   * @param {Object} track - DTO трека
   * @param {Object} [options]
   * @param {Record<string, string>} [options.headers]
   * @param {boolean} [options.force] - Принудительно перезагрузить источник
   * @returns {Promise<{ isLocal: boolean, uri: string, reused?: boolean, superseded?: boolean }>}
   */
  async play(player, track, options = {}) {
    const rawTrackId = getTrackId(track);

    if (rawTrackId === null) {
      this._warn('[Coordinator] play() called without valid track:', track);
      return { isLocal: false, uri: null };
    }

    this._checkIdentityCapability(player);

    const trackIdStr = String(rawTrackId).trim();
    let requestId = options.requestId;
    if (!requestId) {
      if (
        options.isUserSelection ||
        this.currentTrackId !== trackIdStr ||
        !this.current.requestId
      ) {
        requestId = `req_${++this._requestIdCounter}_${Date.now()}`;
      } else {
        requestId = this.current.requestId;
      }
    }
    const authEpoch = options.authEpoch ?? this._authEpoch;
    this._authEpoch = authEpoch;
    const headersGetter =
      options.getHeadersAsync || options.getHeaders || this._getHeadersAsyncFn;
    if (headersGetter) {
      this._getHeadersAsyncFn = headersGetter;
    }

    const currentServerUrl = this._resolveServerUrl();
    const serverChanged = Boolean(
      this._lastServerUrl && this._lastServerUrl !== currentServerUrl,
    );
    if (serverChanged) {
      this._lastServerUrl = currentServerUrl;
      this.serverEpoch += 1;
      if (this._backgroundCacheTimer) {
        clearTimeout(this._backgroundCacheTimer);
        this._backgroundCacheTimer = null;
      }
      if (this.scheduler && typeof this.scheduler.cancelAll === 'function') {
        this.scheduler.cancelAll();
      }
    } else {
      this._lastServerUrl = currentServerUrl;
    }

    const offlineSession = getOfflineSession();
    // 1. Нормализация URL
    const normalizedStreamUrl = normalizeStreamUrl(track, currentServerUrl);

    // 2. Проверка локального кеша
    const useCache = !this.bypassCache && !options.bypassLocal && !options.offlineOnly;
    const readCache = () => {
      try {
        const localUri = this.cache.getCachedUri(trackIdStr, track.content_version);
        this._log('[Coordinator][Stage 2: get_cached_uri]', {
          trackId: trackIdStr,
          hasLocalUri: Boolean(localUri),
          localUri,
        });
        return localUri;
      } catch (cacheErr) {
        this._warn('[Coordinator][Stage 2: get_cached_uri FAILED]', {
          trackId: trackIdStr,
          error: cacheErr?.message,
        });
        this.lastCacheError = new PlaybackError(
          cacheErr?.message || 'Cache lookup failed',
          {
            type: 'local_cache_error',
            cause: cacheErr,
            trackId: trackIdStr,
          },
        );
        return null;
      }
    };
    // With downloads enabled, check ordinary cache after the asynchronous
    // offline lookup. Only a running source needs the early idempotency check.
    const checkBeforeLease = !offlineSession || (this._offlineLease && this.currentTrackId === trackIdStr);
    let localUri = useCache && checkBeforeLease ? readCache() : null;

    const expectedUri = localUri || normalizedStreamUrl;
    const expectedIsLocal = Boolean(localUri);

    const headers = options.headers || {};
    let cleanHeaders = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string' && v.trim()) cleanHeaders[k] = v.trim();
    }
    let hasHeaders = Object.keys(cleanHeaders).length > 0;
    const sameHeaders =
      expectedIsLocal ||
      areHeadersEqual(cleanHeaders, this._currentSourceHeaders);

    // 3. Идемпотентность play: если уже играет тот же трек, источник и заголовки не изменились
    // Либо если это обычный ререндер уже играющего здорового трека (без смены трека и без force),
    // то уже играющий нативный источник не заменяется даже при фоновой смене адреса сервера.
    const isRerenderOfCurrent =
      !options.force &&
      !options.isUserSelection &&
      this.currentTrackId === trackIdStr &&
      Boolean(this.currentPlayUri);

    if (
      !this.current.error &&
      (!offlineSession || this._offlineLease) &&
      !serverChanged &&
      sameHeaders &&
      ((!options.force &&
        this.currentTrackId === trackIdStr &&
        this.currentPlayUri === expectedUri) ||
        (isRerenderOfCurrent && expectedIsLocal === this.currentIsLocal))
    ) {
      this._log(
        '[Coordinator] Idempotent play() - same track, uri, and headers, resuming playback',
      );
      this.applyVolumeNormalization(player, track, options);
      try {
        if (
          this.identityAvailable &&
          typeof player.playForAttempt === 'function' &&
          this.current.sourceAttemptId
        ) {
          player.playForAttempt(this.current.sourceAttemptId, null);
        } else {
          await player.play();
        }
      } catch (playErr) {
        const classified = new PlaybackError(
          playErr?.message || 'Player play failed',
          {
            type: 'play_error',
            cause: playErr,
            trackId: trackIdStr,
          },
        );
        this.current.error = {
          kind: 'playback',
          retryable: true,
          message: classified.message,
        };
        this.current.status = 'error';
        this.networkError = classified.message;
        this.networkStatus = 'error';
        this.lastErrorType = classified.type;
        this._notifyState();
        throw classified;
      }
      return {
        isLocal: this.currentIsLocal,
        uri: this.currentPlayUri,
        requestId: this.current.requestId,
        sourceAttemptId: this.current.sourceAttemptId,
        confirmation: this.identityAvailable ? 'pending' : 'unavailable',
        reused: true,
      };
    }

    // 4. Generation token защиты от race condition при быстрых переключениях
    this._mediaController?.abort();
    this._lockCoverController?.abort();
    this._mediaController = new AbortController();
    this.playbackGeneration += 1;
    const currentGeneration = this.playbackGeneration;
    const requestServerEpoch = this.serverEpoch;
    const apiGeneration = getAuthSessionGeneration();
    const isCurrent = () =>
      this.playbackGeneration === currentGeneration &&
      this.serverEpoch === requestServerEpoch &&
      getAuthSessionGeneration() === apiGeneration && this._resolveServerUrl() === currentServerUrl;

    let sourceAttemptId = `att_${++this._attemptIdCounter}_${Date.now()}`;

    if (this._backgroundCacheTimer) {
      clearTimeout(this._backgroundCacheTimer);
      this._backgroundCacheTimer = null;
    }

    this.currentTrack = track;
    this.currentTrackId = trackIdStr;
    this.cache?.setActiveTrackId?.(trackIdStr);
    this._terminalUnloaded = false;
    this._terminalUnloadFailed = false;

    this._activeRetryPromise = null;

    // Reset progress tracking for the new source
    this._lastConfirmedPosition = null;
    this._confirmedPlaybackStarted = false;
    this._finishHandled = false;
    this._acceptedIntentRevision = -1;
    this._lastSeekTarget = null;
    this._seekPending = false;
    this._pendingUserSeek = null;
    this._loadedAttemptId = null;
    this._progressEvents = [];
    this._hasStableProof = false;
    this._clearStallWatchdog();
    this._cancelRetry('new_selection');

    const initialIntent = options.initialIntent || 'play';
    this.current = {
      requestId,
      trackId: trackIdStr,
      sourceAttemptId,
      source: expectedIsLocal ? 'local' : 'remote',
      status: initialIntent === 'pause' ? 'paused' : 'starting',
      intent: initialIntent,
      positionSeconds: 0,
      error: null,
    };

    this._explicitInstallAttempt = sourceAttemptId;
    this._pendingStartRevision = this.identityAvailable
      ? options.selectionRevision ?? nativeIntentSnapshot(player)?.intentRevision ?? null
      : null;
    this._recordDiagnostic('play');
    this._notifyState();

    // Keep this selection's in-flight ticket when startup cancels the
    // scheduler. A local cache hit must never start a network request here.
    const selectionSignal = this._mediaController.signal;
    let pendingTicket = !options.offlineOnly && !localUri && this.mediaDelivery?.resolve(track, {
      pendingOnly: true, signal: selectionSignal, consumeNegotiation: () => true,
    });
    if (pendingTicket) pendingTicket.catch(() => {});

    if (
      this.scheduler &&
      typeof this.scheduler.setPlaybackPressure === 'function'
    ) {
      this.scheduler.setPlaybackPressure({ requestId, phase: 'startup' });
    }

    // Немедленное синхронное обновление метаданных и обложки на экране блокировки/шторке,
    // не дожидаясь окончания сетевой буферизации аудио и вызова player.play().
    this.applyLockScreenMetadata(player, track, isCurrent);
    this.applyVolumeNormalization(player, track, options);

    let isLocal = false;
    let playUri = null;

    let offlineLease = null;
    if (offlineSession && !options.bypassLocal) {
      offlineLease = await acquirePlayable(offlineSession, trackIdStr, track.content_version)
        .catch(() => null);
      if (!isCurrent() || !isOfflineSessionCurrent(offlineSession)) {
        offlineLease?.release();
        return { superseded: true, uri: null, isLocal: false };
      }
      if (offlineLease) {
        localUri = offlineLease.uri;
      } else if (useCache) {
        localUri = readCache();
      }
    }
    // A stale cache entry and its streaming fallback share one authorized ticket.
    let ticketRequest;
    const resolveTicket = () => (ticketRequest ??= this._resolveRemote(track, {
      pendingTicket: selectionSignal.aborted ? null : pendingTicket,
    }));
    if (!localUri && useCache && this.cache.prepareTrack) {
      localUri = await this.cache.prepareTrack(track, { signal: this._mediaController.signal, resolveTicket });
      if (!isCurrent()) return { superseded: true, uri: null, isLocal: false };
    }

    // СТАДИЯ 3: Native replace
    if (localUri) {
      this.current.source = 'local';
      isLocal = true;
      playUri = localUri;
      this._log('[Coordinator][Stage 3: local_replace]', {
        trackId: trackIdStr,
        localUri,
      });

      try {
        const replaceRes = await this._performReplace(
          player,
          { uri: localUri },
          isCurrent,
          currentGeneration,
          requestServerEpoch,
          sourceAttemptId,
        );
        if (replaceRes.superseded) {
          offlineLease?.release();
          return {
            isLocal: false,
            uri: null,
            requestId,
            sourceAttemptId,
            confirmation: this.identityAvailable ? 'pending' : 'unavailable',
            superseded: true,
          };
        }
        this._offlineLease?.release();
        this._offlineLease = offlineLease ? { ...offlineLease, session: offlineSession } : null;
      } catch (localErr) {
        if (offlineLease) {
          offlineLease.release();
          markMissing(offlineSession, offlineLease.mediaKey, 'replace_failed').catch(() => {});
          offlineLease = null;
        }
        if (!isCurrent())
          return {
            isLocal: false,
            uri: null,
            requestId,
            sourceAttemptId,
            confirmation: this.identityAvailable ? 'pending' : 'unavailable',
            superseded: true,
          };
        this._warn(
          '[Coordinator][Stage 3: local_replace FAILED, falling back to remote]',
          localErr?.message,
        );
        if (this.cache && typeof this.cache.invalidate === 'function') {
          this.cache.invalidate(trackIdStr, localUri).catch(() => {});
        }
        this.lastCacheError = new PlaybackError(
          localErr?.message || 'Local replace failed',
          {
            type: 'local_cache_error',
            cause: localErr,
            trackId: trackIdStr,
          },
        );
        isLocal = false;
        playUri = null;
        // A native replace can take time. Let the delivery cache check the
        // ticket's remaining lifetime again before falling back to streaming.
        ticketRequest = undefined;
        pendingTicket = null;
        if (this.identityAvailable) {
          sourceAttemptId = `att_${++this._attemptIdCounter}_${Date.now()}`;
          this.current.sourceAttemptId = sourceAttemptId;
        }
      }
    }

    if (!isCurrent()) {
      return {
        isLocal: false,
        uri: null,
        requestId,
        sourceAttemptId,
        confirmation: this.identityAvailable ? 'pending' : 'unavailable',
        superseded: true,
      };
    }

    if (!playUri) {
      if (options.offlineOnly) {
        const error = new PlaybackError('Local audio unavailable', { type: 'local_cache_error', trackId: trackIdStr });
        this._terminateWithError(error);
        throw error;
      }
      if (
        !normalizedStreamUrl ||
        !normalizedStreamUrl.startsWith('https://')
      ) {
        const urlErr = new PlaybackError(
          'Invalid stream URL',
          {
            type: 'remote_replace_error',
            trackId: trackIdStr,
          },
        );
        this._error('[Coordinator][Stage 1: normalize_url FAILED]', urlErr);
        throw urlErr;
      }

      this.current.source = 'remote';
      isLocal = false;
      playUri = normalizedStreamUrl;
      this._log('[Coordinator][Stage 3: remote_replace]', {
        trackId: trackIdStr,
        normalizedStreamUrl,
      });

      let descriptor;
      try { descriptor = await resolveTicket(); }
      catch (e) { if (!isCurrent()) return { superseded: true, uri: null, isLocal: false }; this._terminateWithError(e); throw e; }
      if (!isCurrent()) return { superseded: true, uri: null, isLocal: false };
      playUri = descriptor.uri;
      cleanHeaders = { ...descriptor.headers };
      hasHeaders = Object.keys(cleanHeaders).length > 0;
      const source = { uri: playUri, headers: cleanHeaders };

      try {
        const replaceRes = await this._performReplace(
          player,
          source,
          isCurrent,
          currentGeneration,
          requestServerEpoch,
          sourceAttemptId,
        );
        if (replaceRes.superseded)
          return {
            isLocal: false,
            uri: null,
            requestId,
            sourceAttemptId,
            confirmation: this.identityAvailable ? 'pending' : 'unavailable',
            superseded: true,
          };
      } catch (remoteErr) {
        if (!isCurrent())
          return {
            isLocal: false,
            uri: null,
            requestId,
            sourceAttemptId,
            confirmation: this.identityAvailable ? 'pending' : 'unavailable',
            superseded: true,
          };
        const error = classifyPlaybackError(remoteErr, trackIdStr);
        this._terminateWithError(error);
        throw error;
      }

      if (!isCurrent()) {
        return {
          isLocal: false,
          uri: null,
          requestId,
          sourceAttemptId,
          confirmation: this.identityAvailable ? 'pending' : 'unavailable',
          superseded: true,
        };
      }

      // Фоновое кеширование текущего трека через scheduler (scheduler управляет задержкой 5с после stable)
      if (!this.bypassCache && this.cache.foreground !== false) {
        if (
          this.scheduler &&
          typeof this.scheduler.cacheCurrent === 'function'
        ) {
          this.scheduler
            .cacheCurrent(track, { headers: cleanHeaders })
            .catch((cacheErr) => {
              this._warn(
                `[Coordinator] Background cacheCurrent for track ${trackIdStr} failed:`,
                cacheErr?.message,
              );
            });
        } else {
          const cacheDelay =
            options.cacheDelayMs !== undefined
              ? options.cacheDelayMs
              : this.backgroundCacheDelayMs;

          const triggerBackgroundCache = () => {
            if (!isCurrent() || this.cache.foreground === false) return;
            if (this.cache && typeof this.cache.getOrFetch === 'function') {
              this.cache
                .getOrFetch(trackIdStr, this._mediaDescriptor, {
                  headers: cleanHeaders,
                })
                .catch((cacheErr) => {
                  this._warn(
                    `[Coordinator] Background cache for track ${trackIdStr} failed:`,
                    cacheErr?.message,
                  );
                });
            }
          };

          if (cacheDelay > 0) {
            this._backgroundCacheTimer = setTimeout(() => {
              this._backgroundCacheTimer = null;
              triggerBackgroundCache();
            }, cacheDelay);
          } else {
            triggerBackgroundCache();
          }
        }
      }
    }

    if (!isCurrent()) {
      return {
        isLocal: false,
        uri: null,
        requestId,
        sourceAttemptId,
        confirmation: this.identityAvailable ? 'pending' : 'unavailable',
        superseded: true,
      };
    }

    if (this.current.error) {
      return {
        isLocal,
        uri: playUri,
        requestId,
        sourceAttemptId,
        superseded: true,
      };
    }

    // СТАДИЯ 4: Native play
    this._log('[Coordinator][Stage 4: player_play]', {
      trackId: trackIdStr,
      isLocal,
      playUri,
    });

    this.applyVolumeNormalization(player, track, options);

    const native = this.syncPendingIntent();
    if (this.current.intent === 'play' && !options.suppressPlay) {
      if (
        this.identityAvailable &&
        typeof player.playForAttempt === 'function'
      ) {
        const playOk = this._startSelection(player, sourceAttemptId, native, isCurrent);
        if (!isCurrent()) return { superseded: true, uri: null, isLocal: false };
        if (!playOk && this.current.intent === 'play') {
          this._pendingStartRevision = null;
          const playErr = new PlaybackError(
            'player.playForAttempt rejected command',
            {
              type: 'play_error',
              trackId: trackIdStr,
            },
          );
          this.current.error = {
            kind: 'playback',
            retryable: true,
            message: playErr.message,
          };
          this.current.status = 'error';
          this.networkError = playErr.message;
          this.networkStatus = 'error';
          this.lastErrorType = playErr.type;
          this._notifyState();
          throw playErr;
        }
        if (this.current.intent === 'play' && !this._confirmedPlaybackStarted) this.current.status = 'starting';
      } else if (!this.identityAvailable) {
        try {
          await player.play();
        } catch (playErr) {
          if (!isCurrent())
            return {
              isLocal: false,
              uri: null,
              requestId,
              sourceAttemptId,
              confirmation: this.identityAvailable ? 'pending' : 'unavailable',
              superseded: true,
            };

          this.currentPlayUri = null;
          this.currentIsLocal = false;
          const classified = new PlaybackError(
            playErr?.message || 'Player play failed',
            {
              type: 'play_error',
              cause: playErr,
              trackId: trackIdStr,
            },
          );
          this.current.error = {
            kind: 'playback',
            retryable: true,
            message: classified.message,
          };
          this.current.status = 'error';
          this.networkError = classified.message;
          this.networkStatus = 'error';
          this.lastErrorType = classified.type;
          this._notifyState();
          throw classified;
        }
      }
    } else if (this.current.status !== 'interrupted') {
      this.current.status = 'paused';
    }

    if (!isCurrent()) {
      return {
        isLocal: false,
        uri: null,
        requestId,
        sourceAttemptId,
        confirmation: this.identityAvailable ? 'pending' : 'unavailable',
        superseded: true,
      };
    }

    // Сохраняем активный источник после успешного replace + play
    this._pendingStartRevision = null;
    if (!isLocal) {
      this._offlineLease?.release();
      this._offlineLease = null;
    }
    this.currentPlayUri = playUri;
    this.currentIsLocal = isLocal;
    this._currentSourceHeaders = hasHeaders ? cleanHeaders : null;

    // СТАДИЯ 5: Обновление метаданных Lock Screen
    this._log('[Coordinator][Stage 5: lock_screen]', {
      trackId: trackIdStr,
      title: track?.title,
    });

    if (track?.coverArt && typeof player.setActiveForLockScreen === 'function') {
      const offlineOnly = options.offlineOnly || this.cache.online === false;
      void this.updateLockScreenMetadata(player, track, isCurrent, offlineOnly);
    }
    if (!this.identityAvailable) void this._applyPendingUserSeek(player);

    // Сбрасываем ошибку сети при успешном начале воспроизведения
    this.networkError = null;
    this.networkStatus = 'good';
    this.lastErrorType = null;
    this._notifyState();

    return {
      isLocal,
      uri: playUri,
      requestId,
      sourceAttemptId,
      confirmation: this.identityAvailable ? 'pending' : 'unavailable',
    };
  }

  /**
   * Обновляет состояние очереди в координаторе и передаёт в планировщик предзагрузки.
   *
   * @param {Object|null} currentTrack
   * @param {Array<Object>} upNextQueue
   * @param {Object} [options]
   */
  updateQueue(currentTrack, upNextQueue = [], options = {}) {
    this.currentTrack = currentTrack;
    if (!currentTrack) this.cache?.setActiveTrackId?.(null);
    this.upNextQueue = Array.isArray(upNextQueue) ? upNextQueue : [];

    // Защищаем текущий трек и очередь от LRU вытеснения из кеша
    this.cache?.setProtectedQueue?.(currentTrack, this.upNextQueue);

    // Синхронизируем планировщик
    this.scheduler.syncQueue(currentTrack, this.upNextQueue, options);

    // Обновляем статус следующего трека
    const nextTrack = this.upNextQueue[0];
    const nextId = getTrackId(nextTrack);

    if (nextId !== null) {
      const nextIdStr = String(nextId).trim();
      this.next.trackId = nextIdStr;
      this.next.status = this.scheduler.getStatus(nextTrack);
      this.nextTrackStatus = this.next.status;
      const err = this.scheduler.getError(nextIdStr);
      if (err) {
        this.next.error = {
          kind: 'network_error',
          retryable: true,
          message: err?.message,
        };
        if (!this.current.error) {
          this.networkError = err?.message || null;
          if (this.next.status === TRACK_STATUS.FAILED) {
            this.networkStatus = 'error';
            const classified = classifyPlaybackError(err, nextIdStr);
            this.lastErrorType = classified.type;
          }
        }
      } else {
        this.next.error = null;
        if (!this.current.error && this.networkStatus === 'error') {
          this.networkStatus = 'good';
          this.networkError = null;
          this.lastErrorType = null;
        }
      }
    } else {
      this.next.trackId = null;
      this.next.status = TRACK_STATUS.IDLE;
      this.next.error = null;
      this.nextTrackStatus = TRACK_STATUS.IDLE;
    }

    // Предзагружаем обложку следующего трека для мгновенного отображения при переключении
    if (this.cache.foreground !== false && this.upNextQueue[0]?.coverArt) {
      prefetchCover(this.upNextQueue[0].coverArt);
    }

    this._notifyState();
  }

  /**
   * Отслеживает буферизацию плеера и выявляет медленное соединение.
   * @param {boolean} isBuffering
   */
  handleBufferingStatus(isBuffering) {
    if (isBuffering) {
      if (!this._bufferingTimeout) {
        // Если буферизация длится дольше 3.5 секунд — информируем о медленном интернете
        this._bufferingTimeout = setTimeout(() => {
          this.isBufferingSlow = true;
          this.networkStatus = 'slow';
          this._notifyState();
        }, 3500);
      }
    } else {
      if (this._bufferingTimeout) {
        clearTimeout(this._bufferingTimeout);
        this._bufferingTimeout = null;
      }
      if (this.isBufferingSlow) {
        this.isBufferingSlow = false;
        if (this.networkStatus === 'slow') {
          this.networkStatus = 'good';
        }
        this._notifyState();
      }
    }
  }

  /**
   * Немедленно применяет метаданные экрана блокировки (Now Playing Info) для трека.
   * Защищённая обложка будет добавлена после получения короткого билета.
   */
  applyLockScreenMetadata(player, track, isCurrent = null) {
    if (!player || typeof player.setActiveForLockScreen !== 'function') return;
    if (isCurrent && !isCurrent()) return;

    try {
      const artworkUrl = track?.coverArt && !isServerCoverUri(track.coverArt)
        ? resolveCoverUri(track.coverArt) : undefined;
      player.setActiveForLockScreen(
        true,
        {
          ...lockScreenLabels(track),
          artworkUrl,
        },
        {
          isLiveStream: false,
          showSeekForward: false,
          showSeekBackward: false,
        },
      );
    } catch (err) {
      this._warn(
        '[Coordinator] Failed to set immediate lock screen controls:',
        err?.message,
      );
    }
  }

  /**
   * Применяет выравнивание громкости (нормализацию) к плееру.
   *
   * @param {Object} player
   * @param {Object|null|undefined} [track]
   * @param {Object} [options]
   * @param {boolean} [options.soundCheck]
   * @returns {number} Применённая громкость (0.0 - 1.0)
   */
  applyVolumeNormalization(player, track = this.currentTrack, options = {}) {
    const isNormalizationEnabled =
      options.soundCheck !== undefined
        ? Boolean(options.soundCheck)
        : typeof getSettings === 'function'
          ? Boolean(getSettings()?.soundCheck)
          : true;

    const effectiveVolume = applyTrackNormalization(
      player,
      track,
      isNormalizationEnabled,
    );
    this._log('[Coordinator] Applied volume normalization:', {
      trackId: getTrackId(track),
      isNormalizationEnabled,
      loudnessStatus: track?.loudness_status,
      normalizationGainDb: track?.normalization_gain_db,
      effectiveVolume,
    });
    return effectiveVolume;
  }

  /**
   * Обновляет метаданные экрана блокировки (Now Playing Info) для трека.
   * Безопасен к асинхронным гонкам и смене активного трека.
   */
  async updateLockScreenMetadata(player, track, isCurrent = null, offlineOnly = false) {
    if (!player || typeof player.setActiveForLockScreen !== 'function') return;
    if (isCurrent && !isCurrent()) return;
    if (this.currentTrack && !areTrackIdsEqual(track, this.currentTrack)) return;

    // Only the private ticket request belongs to this selection. Audio retries
    // and other consumers of the same cover have independent lifetimes.
    this._lockCoverController?.abort();
    const request = new AbortController();
    this._lockCoverController = request;
    try {
      const generation = getAuthSessionGeneration();
      const artworkUrl = await resolveLockScreenCover(track?.coverArt, {
        offlineOnly, signal: request.signal,
      }).catch(() => undefined);
      if (request.signal.aborted || generation !== getAuthSessionGeneration()) return;
      if (isCurrent && !isCurrent()) return;

      if (this.currentTrack && !areTrackIdsEqual(track, this.currentTrack)) {
        // Трек уже сменился — не перезаписываем экран блокировки устаревшими данными
        return;
      }

      player.setActiveForLockScreen(
        true,
        {
          ...lockScreenLabels(track),
          artworkUrl,
        },
        {
          isLiveStream: false,
          showSeekForward: false,
          showSeekBackward: false,
        },
      );
    } catch (err) {
      this._warn(
        '[Coordinator] Failed to set lock screen controls:',
        err?.message,
      );
    } finally {
      if (this._lockCoverController === request) this._lockCoverController = null;
    }
  }

  /**
   * Подписка на изменение сетевых статусов и предзагрузки для UI.
   * @param {Function} listener ({ networkStatus, nextTrackStatus, networkError, isBufferingSlow, lastErrorType }) => void
   * @returns {Function} unsubscribe
   */
  subscribe(listener) {
    this.listeners.add(listener);
    // Сразу передаём текущее состояние
    listener(this.getState());
    return () => this.listeners.delete(listener);
  }

  getState() {
    let networkStatus = 'good';
    let networkError = null;
    let lastErrorType = null;

    if (this.current.error) {
      networkStatus = 'error';
      networkError =
        this.networkError || this.current.error.message || 'Playback error';
      lastErrorType = this.lastErrorType || this.current.error.kind;
    } else if (this.networkError || this.networkStatus === 'error') {
      networkStatus = 'error';
      networkError = this.networkError;
      lastErrorType = this.lastErrorType;
    } else if (this.isBufferingSlow || this.current.status === 'stalled') {
      networkStatus = 'slow';
    } else if (this.next.error || this.next.status === TRACK_STATUS.FAILED) {
      networkStatus = 'error';
      networkError =
        this.next.error?.message || this.networkError || 'Failed to download';
      lastErrorType =
        this.next.error?.kind || this.lastErrorType || 'network_error';
    }

    const offlineSession = getOfflineSession();
    const ticket = this._mediaDescriptor;
    const mediaKey = this.current.source === 'local'
      ? this._offlineLease?.mediaKey
      : offlineSession && ticket?.contentVersion && ticket.trackId === this.current.trackId
        ? { owner: offlineSession.owner, trackId: ticket.trackId, contentVersion: ticket.contentVersion }
        : undefined;
    return {
      identityAvailable: this.identityAvailable,
      current: { ...this.current, mediaKey },
      next: { ...this.next },
      networkStatus,
      nextTrackStatus: this.next.status,
      networkError,
      lastErrorType,
      isBufferingSlow: this.isBufferingSlow,
    };
  }

  // --- Внутренние методы ---

  _handleSchedulerEvent(event) {
    const nextTrack = this.upNextQueue[0];
    if (areTrackIdsEqual(nextTrack, event?.trackId)) {
      this.next.trackId = String(getTrackId(nextTrack));
      this.next.status = event.status;
      this.nextTrackStatus = event.status;

      if (event.status === TRACK_STATUS.READY) {
        this.next.error = null;
        if (!this.current.error) {
          this.networkError = null;
          this.networkStatus = 'good';
          this.lastErrorType = null;
        }
      } else if (event.status === TRACK_STATUS.FAILED) {
        this.next.error = {
          kind: 'network_error',
          retryable: true,
          message: event.error?.message || 'Failed to download',
        };
        if (!this.current.error) {
          this.networkError = event.error?.message || 'Failed to download';
          this.networkStatus = 'error';
          const classified = classifyPlaybackError(event.error, event.trackId);
          this.lastErrorType = classified.type;
        }
      }
      this._notifyState();
    }
  }

  _notifyState() {
    const state = this.getState();
    for (const listener of this.listeners) {
      try {
        listener(state);
      } catch (err) {
        this._warn('[Coordinator] listener error:', err);
      }
    }
  }

  _log() {
    if (this.debug) this._recordDiagnostic('command');
  }

  _warn() {
    if (this.debug) this._recordDiagnostic('command_warning');
  }

  _error() {
    if (this.debug) this._recordDiagnostic('command_error');
  }
}

const defaultPlaybackCoordinator = new PlaybackCoordinator();
if (typeof addSessionListener === 'function') addSessionListener(reason => defaultPlaybackCoordinator.cancelCurrent(reason === 'server' ? 'server' : 'logout'));
export default defaultPlaybackCoordinator;
