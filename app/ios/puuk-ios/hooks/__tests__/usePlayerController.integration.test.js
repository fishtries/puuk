import { DeviceEventEmitter } from 'react-native';
async function mockResolveMedia(track) { const headers = this._getHeadersAsyncFn ? await this._getHeadersAsyncFn() : {}; return { uri: this._resolveServerUrl() + '/api/stream/' + (track.id ?? track.track_id), headers, delivery: 'direct', usableUntil: Infinity }; }
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import usePlayerController from '../usePlayerController';
import { PlaybackCoordinator, PlaybackError } from '../../utils/playbackCoordinator';
import {
  getAuthHeaders,
  getCachedAuthHeaders,
  authFetch,
} from '../../shared/api/api';
import { recordPlayStart } from '../../shared/api/artists';
import { MediaDeliveryError } from '../../shared/api/media';
import { resolveLockScreenCover } from '../../shared/media/CoverImage';
import { createOfflineOutbox } from '../../offline/outbox';
import { recordOutcome, recordStarted } from '../../offline/outbox/runtime';
import { createOfflineId } from '../../offline/session';
import { readVibeExclusions, readWaveQueue, saveWaveQueue, selectLocalWaveTracks } from '../../offline/wave';
import { queueKey } from '../../utils/queueIdentity';
import { updateSetting } from '../../shared/storage/settings';

const mockSession = { owner: { userId: 1, origin: 'https://puuk.app' }, activationId: 'a', generation: 1 };
let mockActiveSession;
const mockAcquirePlayable = jest.fn();
const mockReadMediaKey = jest.fn();
const mockReadPlayableIds = jest.fn();
let mockCurrentNetworkPolicy;
jest.mock('../../offline', () => ({
  ...jest.requireActual('../../offline'),
  acquirePlayable: (...args) => mockAcquirePlayable(...args),
  readMediaKey: (...args) => mockReadMediaKey(...args),
  readPlayableIds: (...args) => mockReadPlayableIds(...args),
}));
jest.mock('../../offline/session', () => ({
  getOfflineSession: () => mockActiveSession,
  isOfflineSessionCurrent: (session) => !!session && session === mockActiveSession,
  subscribeOfflineIndex: () => () => {},
  createOfflineId: jest.fn(),
}));
jest.mock('../../offline/outbox/runtime', () => ({
  startOutboxSync: () => () => {},
  getLocalDislikeIds: async () => new Set(),
  getRatingOverlay: async () => [],
  setLocalRating: async (_, track, rating) => ({ trackId: track.id, rating }),
  recordStarted: jest.fn().mockResolvedValue(),
  recordOutcome: jest.fn().mockResolvedValue(),
}));
jest.mock('../../offline/wave', () => ({
  LOCAL_WAVE_BATCH_SIZE: 12,
  readVibeExclusions: jest.fn(async () => new Set()),
  readWaveQueue: jest.fn(),
  selectLocalWaveTracks: jest.fn(),
  waveTrackDuration: (track) => track.duration || 0,
  saveWaveQueue: jest.fn(async () => true),
  setWavePlaybackMode: () => {},
}));

let mockCoordinator;
let mockPlayer;
let mockStatus;
jest.mock('../playbackStatus', () => ({
  usePlaybackState: () => mockStatus,
  getPlaybackSnapshot: () => mockStatus,
}));
const mockAuthListeners = new Set();
jest.mock('../../utils/playbackCoordinator', () => {
  const actual = jest.requireActual('../../utils/playbackCoordinator');
  return {
    __esModule: true,
    ...actual,
    default: new Proxy(
      {},
      {
        get: (_, key) => {
          const value = mockCoordinator[key];
          return typeof value === 'function'
            ? value.bind(mockCoordinator)
            : value;
        },
      },
    ),
  };
});
jest.mock('../../utils/networkPolicy', () => ({
  getCurrentNetworkPolicy: () => mockCurrentNetworkPolicy,
  getNetworkPolicy: async () => mockCurrentNetworkPolicy,
  subscribeNetworkPolicy: () => () => {},
}));
jest.mock('expo-audio', () => ({
  useAudioPlayer: () => mockPlayer,
  setAudioModeAsync: jest.fn().mockResolvedValue(),
}));
jest.mock('../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  getAuthSessionGeneration: () => 0,
  authFetch: jest.fn(),
  getAuthHeaders: jest.fn(),
  getCachedAuthHeaders: jest.fn(),
  getCachedAuthToken: () => null,
  getCachedUser: () => ({ id: 1 }),
  getSavedUser: () => Promise.resolve({ id: 1 }),
  addAuthListener: (cb) => {
    mockAuthListeners.add(cb);
    return () => mockAuthListeners.delete(cb);
  },
  isRetryableStatus: (status) => status >= 500,
  isNetworkError: () => false,
  ApiError: class extends Error {},
}));
jest.mock('../../shared/api/artists', () => ({
  recordPlayStart: jest.fn().mockResolvedValue({}),
}));
jest.mock('../../shared/media/CoverImage', () => ({
  resolveCoverUri: (uri) => uri,
  isServerCoverUri: (uri) => uri?.startsWith('/api/cover/'),
  resolveLockScreenCover: jest.fn().mockResolvedValue(undefined),
  prefetchCover: jest.fn(),
}));

// Native contract model: install/play/seek reject obsolete source or revision;
// successful commands are acceptance only, readiness/progress are separate events.
function nativePlayer() {
  const listeners = new Map();
  const p = {
    puukSourceIdentityVersion: 1,
    puukExpectedIntentVersion: 1,
    replaceWithExpectedIntent: jest.fn((source, attempt, revision, expected, intent) => p.replaceWithAttempt(source, attempt, revision, expected, intent)),
    attempt: null,
    revision: 0,
    intent: 'pause',
    position: 0,
    addListener: jest.fn((name, callback) => {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(callback);
      return { remove: () => listeners.get(name).delete(callback) };
    }),
    event(patch = {}) {
      return {
        sourceIdentityVersion: 1,
        sourceAttemptId: p.attempt,
        intentRevision: p.revision,
        nativeIntent: p.intent,
        nativeEvent: 'snapshot',
        isLoaded: true,
        playing: p.intent === 'play',
        currentTime: p.position,
        duration: 100,
        ...patch,
      };
    },
    emit(patch = {}, name = 'playbackStatusUpdate') {
      const event = p.event(patch);
      for (const listener of listeners.get(name) || []) listener(event);
      return event;
    },
    replaceWithAttempt: jest.fn((source, attempt, revision, expected, intent = 'play') => {
      if (
        revision !== null &&
        (expected !== p.attempt ||
          revision !== p.revision ||
          p.intent !== intent)
      )
        return false;
      p.attempt = attempt;
      p.position = 0;
      p.onInstall?.();
      return true;
    }),
    playForAttempt: jest.fn((attempt, revision) => {
      if (
        attempt !== p.attempt ||
        (revision !== null && (revision !== p.revision || p.intent !== 'play'))
      )
        return false;
      p.intent = 'play';
      p.revision += 1;
      p.emit({ nativeEvent: 'intent' });
      return true;
    }),
    seekForAttempt: jest.fn((attempt, target, revision) => {
      if (
        attempt !== p.attempt ||
        (revision !== null && revision !== p.revision)
      )
        return false;
      if (revision === null) p.revision += 1;
      const seekOrigin = revision === null ? 'user' : 'recovery';
      p.emit({
        nativeEvent: 'seekIntent',
        seekTargetSeconds: target,
        seekOrigin,
      });
      p.position = target;
      if (p.ackSeek)
        p.emit({
          nativeEvent: 'seek',
          seekTargetSeconds: target,
          seekOrigin,
          seekCompleted: true,
        });
      return true;
    }),
    ackSeek: true,
    pause: jest.fn(() => {
      p.intent = 'pause';
      p.revision += 1;
      p.emit({ nativeEvent: 'intent' });
    }),
    play: jest.fn(() => {
      p.intent = 'play';
    }),
    replace: jest.fn((source) => { if (!source) p.attempt = null; }),
    get currentStatus() { return { sourceIdentityVersion: 1, sourceAttemptId: p.attempt, nativeIntent: p.intent, intentRevision: p.revision }; },
    seekTo: jest.fn(),
    setActiveForLockScreen: jest.fn(),
    setPlaybackRate: jest.fn(),
  };
  return p;
}

const track = (id) => ({
  id,
  title: id,
  duration: 100,
  loudness_status: 'analyzed',
});
const flush = async () => {
  for (let i = 0; i < 60; i++) await Promise.resolve();
};
describe('usePlayerController with accepted real coordinator', () => {
  let controller, renderer, scheduler, cache;
  function Harness() {
    controller = usePlayerController({ setTracks: () => {} });
    return null;
  }
  async function select(id = 'A') {
    await act(async () => {
      controller.playTrack(track(id));
      await flush();
    });
  }
  async function progress(position = 1) {
    await act(async () => {
      mockPlayer.position = position;
      mockPlayer.emit({ nativeEvent: 'progress' });
      await flush();
    });
  }
  async function advance(ms) {
    await act(async () => {
      jest.advanceTimersByTime(ms);
      await flush();
    });
  }
  async function retryReady() {
    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'loaded' });
      await flush();
    });
  }

  function holdNextTicket() {
    const ticket = {};
    jest.spyOn(mockCoordinator, 'resolveMedia').mockImplementationOnce(item => new Promise((resolve, reject) => {
      ticket.release = () => resolve({ uri: 'https://puuk.app/api/stream/' + item.id, headers: {} });
      ticket.fail = () => reject(new MediaDeliveryError('ticket_error', 503));
    }));
    return ticket;
  }

  // The native revision changes immediately, even when the bridge has not
  // delivered the command and the next item is still waiting for its ticket.
  function nativeCommand(intent, { delayed = false } = {}) {
    mockPlayer.intent = intent;
    mockPlayer.revision++;
    const event = mockPlayer.event({
      nativeEvent: 'intent',
      playing: Boolean(mockPlayer.attempt) && intent === 'play',
    });
    if (!delayed) mockPlayer.emit(event);
    return event;
  }

  beforeEach(async () => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    mockCurrentNetworkPolicy = { isConnected: true };
    mockAuthListeners.clear();
    mockActiveSession = mockSession;
    mockAcquirePlayable.mockResolvedValue(null);
    readWaveQueue.mockReset().mockResolvedValue(null);
    readVibeExclusions.mockReset().mockResolvedValue(new Set());
    saveWaveQueue.mockReset().mockResolvedValue(true);
    selectLocalWaveTracks.mockReset().mockResolvedValue({ tracks: [], reserveIds: new Set() });
    let playId = 0;
    createOfflineId.mockImplementation(() => `play-${++playId}`);
    getAuthHeaders.mockResolvedValue({ Authorization: 'Bearer synthetic' });
    getCachedAuthHeaders.mockReturnValue({ Authorization: 'Bearer synthetic' });
    authFetch.mockReset().mockResolvedValue({ ok: true, json: async () => [] });
    mockReadMediaKey.mockReset().mockResolvedValue('local://fixture');
    mockReadPlayableIds.mockReset().mockImplementation(async (_, ids) => new Set(ids.map(String)));
    await updateSetting('genreMixEndMode', 'suggest');
    mockStatus = {
      playing: false,
      currentTime: 0,
      duration: 100,
      didJustFinish: false,
    };
    mockPlayer = nativePlayer();
    scheduler = {
      addListener: () => () => {},
      syncQueue: jest.fn(),
      getStatus: () => 'idle',
      getError: () => null,
      setPlaybackPressure: jest.fn(),
      cancelAll: jest.fn(),
    };
    cache = {
      getCachedUri: () => null,
      setProtectedQueue: jest.fn(),
      invalidate: jest.fn().mockResolvedValue(true),
    };
    mockCoordinator = new PlaybackCoordinator({
      resolveMedia: mockResolveMedia,
      cache,
      scheduler,
      serverUrl: 'https://puuk.app',
      clock: () => Date.now(),
      preloadNative: jest.fn(),
    });
    await act(async () => {
      renderer = TestRenderer.create(<Harness />);
      await flush();
    });
  });
  afterEach(async () => {
    if (renderer) await act(async () => renderer.unmount());
    renderer = null;
    mockCoordinator.destroy();
    jest.useRealTimers();
  });

  test.each(['ticket', 'buffering', 'next'])('Wave switches to verified audio when remote %s never starts', async phase => {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => [track('A'), track('B'), track('C')] });
    selectLocalWaveTracks.mockResolvedValue({ tracks: [track('C')], reserveIds: new Set(['C']) });
    mockAcquirePlayable.mockImplementation(async (_session, id) =>
      id === 'C' ? { uri: 'file:///C', release() {} } : null,
    );
    if (phase === 'ticket') mockCoordinator.resolveMedia = () => new Promise(() => {});
    let start;
    await act(async () => { start = controller.startWave(); await flush(); });
    expect(controller.currentTrack.id).toBe('A');
    if (phase === 'next') {
      await progress(1);
      await act(async () => { await controller.fetchNextTrack(); await flush(); });
      expect(controller.currentTrack.id).toBe('B');
    }
    await advance(650);
    await start;
    expect(controller.currentTrack.id).toBe('C');
    expect(controller.currentPlayback.source).toBe('local');
    expect(recordOutcome).not.toHaveBeenCalled();
    await advance(5000);
    expect(controller.currentTrack.id).toBe('C');
  });

  test('a late reserve lookup cannot replace remote playback that has started', async () => {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => [track('A'), track('B')] });
    await act(async () => { await controller.startWave(); await flush(); });
    let finish;
    selectLocalWaveTracks.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await advance(650);
    await progress(1);
    await act(async () => {
      finish({ tracks: [track('B')], reserveIds: new Set(['B']) });
      await flush();
    });
    expect(controller.currentTrack.id).toBe('A');
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
  });

  test.each(['pause', 'interrupted', 'reserve'])('Wave buffering checks the installed item before replacing it after %s', async action => {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => [track('A'), track('B')] });
    const reserve = { tracks: [track('C')], reserveIds: new Set(['C']) };
    selectLocalWaveTracks.mockResolvedValue(reserve);
    mockAcquirePlayable.mockImplementation(async (_, id) => id === 'C' ? { uri: 'file:///C', release() {} } : null);
    await act(async () => { await controller.startWave(); await flush(); });
    expect(controller.currentPlayback.status).toBe('starting');
    let release;
    if (action === 'reserve') {
      selectLocalWaveTracks.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      await advance(650);
    }
    const event = nativeCommand(action === 'interrupted' ? 'interrupted' : 'pause', { delayed: true });
    if (action === 'reserve') await act(async () => { release(reserve); await flush(); });
    else await advance(650);
    expect(controller.currentPlayback).toMatchObject({ trackId: 'A', intent: 'pause' });
    await act(async () => { mockPlayer.emit(event); });
    expect(controller.upNextQueue.map(t => t.id)).toEqual(['B']);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
  });

  test('Wave tries recovery once and keeps the track selected if it fails', async () => {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => [track('A'), track('B')] });
    await act(async () => { await controller.startWave(); await flush(); });
    await progress(3);
    await advance(180000);
    expect(controller.currentPlayback).toMatchObject({
      status: 'stalled', positionSeconds: 3, error: null,
    });
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
    expect(mockPlayer.seekForAttempt).not.toHaveBeenCalled();

    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'error', error: 'Connection lost' });
      await flush();
    });
    expect(controller.currentPlayback).toMatchObject({
      status: 'recovering', positionSeconds: 3,
    });
    expect(controller.isBufferingTrack).toBe(true);
    expect(controller.currentTime).toBe(3);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(2);
    await advance(180000);
    expect(controller.currentPlayback).toMatchObject({
      status: 'error', positionSeconds: 3,
    });
    expect(controller.currentTrack.id).toBe('A');
    expect(controller.isBufferingTrack).toBe(false);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(2);
    await act(async () => { await controller.fetchNextTrack(); await flush(); });
    expect(controller.currentTrack.id).toBe('B');
  });

  test('terminal Wave fallback keeps the confirmed start and closes the failed listening episode without an outcome', async () => {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => [track('A')] });
    selectLocalWaveTracks.mockResolvedValue({ tracks: [track('B')], reserveIds: new Set(['B']) });
    mockAcquirePlayable.mockImplementation(async (_session, id) =>
      id === 'B' ? { uri: 'file:///B', release() {} } : null,
    );
    await act(async () => { await controller.startWave(); await flush(); });
    expect(controller.currentTrack.id).toBe('A');
    await progress(0.1);
    expect(recordStarted).toHaveBeenCalledWith(mockSession, expect.objectContaining({
      trackId: 'A', context: 'wave',
    }));
    await act(async () => {
      mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' }));
      await flush();
    });
    expect(controller.currentTrack.id).toBe('B');
    expect(recordOutcome).not.toHaveBeenCalled();
    expect(recordStarted).toHaveBeenCalledTimes(1);
  });

  test.each(['unmounted', 'replaced', 'current'])('queue rejection for %s selection is reported only while current', async (state) => {
    let rejectQueue;
    let signal;
    authFetch.mockImplementationOnce((_url, options) => new Promise((_, reject) => {
      rejectQueue = reject;
      signal = options.signal;
    }));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await act(async () => { controller.playTrack(track('A'), { source: 'search' }); await flush(); });
      expect(rejectQueue).toEqual(expect.any(Function));
      await act(async () => {
        if (state === 'unmounted') {
          renderer.unmount();
          renderer = null;
        } else if (state === 'replaced') {
          controller.playTrack(track('B'));
        }
        await flush();
      });
      expect(signal.aborted).toBe(state !== 'current');
      await act(async () => {
        rejectQueue(new Error('queue offline'));
        await flush();
      });
      const queueWarnings = warn.mock.calls.filter(([label]) => label === 'Failed to load queue:');
      expect(queueWarnings).toEqual(state === 'current' ? [['Failed to load queue:', 'queue offline']] : []);
    } finally {
      warn.mockRestore();
    }
  });

  test('subscription precedes commands; pending, snapshot and loaded are not start, real progress starts once', async () => {
    mockPlayer.onInstall = () => {
      expect(mockPlayer.addListener.mock.calls[0][0]).toBe(
        'playbackStatusUpdate',
      );
      mockPlayer.emit({ nativeEvent: 'loaded' });
    };
    await select();
    expect(controller.currentPlayback.status).toBe('starting');
    expect(recordPlayStart).not.toHaveBeenCalled();
    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'snapshot', currentTime: 30 });
    });
    expect(recordPlayStart).not.toHaveBeenCalled();
    await progress(1);
    await progress(2);
    expect(recordPlayStart).toHaveBeenCalledTimes(1);
    expect(recordPlayStart).toHaveBeenCalledWith('A', { retry: 1 });
  });

  test('late progress, seeks and reselecting A after B count only confirmed logical starts', async () => {
    await select('A');
    await progress(0.1);
    const old = mockPlayer.event({ nativeEvent: 'progress', currentTime: 0.2 });
    await select('B');
    await progress(0.1);
    await select('A');
    await act(async () => { mockPlayer.emit(old); await flush(); });
    expect(recordPlayStart).toHaveBeenCalledTimes(2);
    expect(recordStarted).toHaveBeenCalledTimes(2);
    await progress(0.1);
    await act(async () => { await controller.seekTo(0); await flush(); });
    await progress(0.1);
    await progress(0.2);
    await select('A');
    await progress(0.1);
    const expected = ['A', 'B', 'A', 'A'];
    expect(recordPlayStart.mock.calls.map(([id]) => id)).toEqual(expected);
    expect(recordStarted.mock.calls.map(([, play]) => play.trackId)).toEqual(expected);
    expect(new Set(recordStarted.mock.calls.map(([, play]) => play.playbackId)).size).toBe(4);
  });

  test('a failed source cannot start before the play command is accepted', async () => {
    mockPlayer.onInstall = () =>
      mockPlayer.emit({ nativeEvent: 'error', error: 'broken' });
    await select();
    await advance(180000);
    expect(controller.currentPlayback.status).toBe('error');
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
    expect(mockPlayer.playForAttempt).not.toHaveBeenCalled();
    expect(recordPlayStart).not.toHaveBeenCalled();
  });

  test('local audio failure invalidates the cache and continues from the same position online', async () => {
    jest.spyOn(cache, 'getCachedUri').mockReturnValue('file:///cached-A');
    await select();
    await progress(15);
    const requestId = controller.currentPlayback.requestId;
    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'error', error: 'Cannot read local audio' });
      await flush();
    });
    expect(cache.invalidate).toHaveBeenCalledWith('A', 'file:///cached-A');
    expect(mockPlayer.replaceWithAttempt.mock.calls.at(-1)[0].uri).toBe('https://puuk.app/api/stream/A');
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
    await retryReady();
    expect(mockPlayer.seekForAttempt).toHaveBeenLastCalledWith(mockPlayer.attempt, 15, expect.any(Number));
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(2);
    await progress(16);
    expect(controller.currentPlayback).toMatchObject({ requestId, status: 'playing', error: null });
    expect(recordPlayStart).toHaveBeenCalledTimes(1);
  });

  test('current Retry replaces source, joins double taps, waits loaded/true seek ack, preserves logical history/start', async () => {
    await select();
    await progress(0.1);
    await progress(4);
    const request = controller.currentPlayback.requestId;
    const oldAttempt = mockPlayer.attempt;
    const histories = () => recordStarted.mock.calls;
    expect(histories()).toHaveLength(1);
    mockPlayer.ackSeek = false;
    let one, two;
    await act(async () => {
      one = controller.retryCurrent();
      two = controller.retryCurrent();
      await flush();
    });
    expect(one).toBe(two);
    expect(mockPlayer.attempt).not.toBe(oldAttempt);
    expect(getAuthHeaders).toHaveBeenCalled();
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
    await retryReady();
    expect(mockPlayer.seekForAttempt).toHaveBeenLastCalledWith(
      mockPlayer.attempt,
      4,
      expect.any(Number),
    );
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
    await act(async () => {
      mockPlayer.emit({
        nativeEvent: 'seek',
        seekOrigin: 'recovery',
        seekCompleted: false,
      });
      await flush();
    });
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
    // The regular Play button can retry a failed restore.
    await act(async () => {
      await one;
    });
    expect(controller.currentPlayback.status).toBe('error');
    mockPlayer.ackSeek = true;
    let retry;
    await act(async () => {
      retry = controller.togglePlayPause();
      await flush();
    });
    await retryReady();
    await act(async () => {
      await retry;
    });
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(2);
    expect(controller.currentPlayback.requestId).toBe(request);
    await progress(5);
    expect(recordPlayStart).toHaveBeenCalledTimes(1);
    expect(histories()).toHaveLength(1);
    await select('B');
    expect(recordOutcome).toHaveBeenCalledWith(mockSession, expect.objectContaining({
      playbackId: histories()[0][1].playbackId,
      outcome: 'skip',
    }));
  });

  test.each(['native-pause', 'logout', 'track'])('terminal Retry fences %s while ticket is pending', async action => {
    await select();
    await progress(3);
    await act(async () => { mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' })); await flush(); });
    expect(mockPlayer.attempt).toBeNull();
    let resolveTicket;
    mockCoordinator.resolveMedia = jest.fn(t => t.id === 'A' ? new Promise(resolve => { resolveTicket = resolve; }) : Promise.resolve({ uri: 'https://puuk.app/api/stream/B', headers: {}, delivery: 'direct', usableUntil: Infinity }));
    let retry;
    await act(async () => { retry = controller.retryCurrent(); await flush(); });
    const installs = mockPlayer.replaceWithAttempt.mock.calls.length;
    const plays = mockPlayer.playForAttempt.mock.calls.length;
    await act(async () => {
      if (action === 'native-pause') mockPlayer.pause();
      if (action === 'logout') for (const cb of mockAuthListeners) cb(null);
      if (action === 'track') controller.playTrack(track('B'));
      await flush();
    });
    const installsAfter = mockPlayer.replaceWithAttempt.mock.calls.length;
    const playsAfter = mockPlayer.playForAttempt.mock.calls.length;
    await act(async () => { resolveTicket({ uri: 'https://puuk.app/api/stream/A', headers: {}, delivery: 'direct', usableUntil: Infinity }); await retry; await flush(); });
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(playsAfter);
    if (action !== 'native-pause') expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(installsAfter);
    else {
      // Guarded install is rejected by native after its revision changes.
      expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(installs + 1);
      expect(mockPlayer.replaceWithAttempt.mock.results.at(-1).value).toBe(false);
      expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(plays);
    }
  });

  test('native pause before Retry prepares a paused source, then explicit Play resumes it', async () => {
    await select(); await progress(3);
    await act(async () => { mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' })); mockPlayer.pause(); await flush(); });
    const plays = mockPlayer.playForAttempt.mock.calls.length;
    let retry;
    await act(async () => { retry = controller.retryCurrent(); await flush(); });
    await retryReady();
    await act(async () => { await retry; await flush(); });
    expect(mockCoordinator._manualRetryToken).toBeNull();
    expect(controller.currentPlayback.status).toBe('paused');
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(plays);
    await act(async () => { controller.togglePlayPause(); await flush(); });
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(plays + 1);
  });

  test.each(['play', 'pause', 'interrupted'])('paused terminal Retry fences native %s before source installation', async nativeIntent => {
    await select(); await progress(3);
    await act(async () => { mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' })); mockPlayer.pause(); await flush(); });
    let resolveTicket;
    mockCoordinator.resolveMedia = jest.fn(() => new Promise(resolve => { resolveTicket = resolve; }));
    let retry;
    await act(async () => { retry = controller.retryCurrent(); await flush(); });
    await act(async () => { mockPlayer.intent = nativeIntent; mockPlayer.revision += 1; mockPlayer.emit({ nativeEvent: 'intent' }); await flush(); });
    await act(async () => { resolveTicket({ uri: 'https://puuk.app/api/stream/A', headers: {}, delivery: 'direct', usableUntil: Infinity }); await flush(); });
    expect(mockPlayer.replaceWithAttempt.mock.results.at(-1).value).toBe(false);
    await retry;
  });

  test('older binary never emulates atomic paused Retry with unconditional replacement', async () => {
    await select(); await progress(3);
    await act(async () => {
      mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' }));
      mockPlayer.pause(); await flush();
    });
    mockPlayer.puukExpectedIntentVersion = undefined;
    mockPlayer.replaceWithExpectedIntent = undefined;
    const installs = mockPlayer.replaceWithAttempt.mock.calls.length;
    const plays = mockPlayer.playForAttempt.mock.calls.length;
    await act(async () => { await controller.retryCurrent(); await flush(); });
    expect(controller.currentPlayback.status).toBe('error');
    expect(mockCoordinator._manualRetryToken).toBeNull();
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(installs);
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(plays);
  });

  test.each([undefined, { sourceIdentityVersion: 1, sourceAttemptId: null, nativeIntent: 'interrupted', intentRevision: 3 }, { sourceIdentityVersion: 1, sourceAttemptId: null, nativeIntent: 'play', intentRevision: -1 }, { sourceIdentityVersion: 1, sourceAttemptId: 'old', nativeIntent: 'play', intentRevision: 3 }])('unverifiable terminal snapshot %j keeps stable error across retries and Play', async snapshot => {
    await select(); await progress(3);
    await act(async () => { mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' })); await flush(); });
    Object.defineProperty(mockPlayer, 'currentStatus', { configurable: true, get: () => snapshot });
    const notify = jest.spyOn(mockCoordinator, '_notifyState');
    const installs = mockPlayer.replaceWithAttempt.mock.calls.length;
    const plays = mockPlayer.playForAttempt.mock.calls.length;
    await act(async () => { await controller.retryCurrent(); await controller.retryCurrent(); await flush(); });
    expect(mockCoordinator._manualRetryToken).toBeNull();
    expect(notify).toHaveBeenCalled();
    expect(controller.currentPlayback.intent).toBe('pause');
    expect(controller.currentPlayback.status).toBe('error');
    await act(async () => { controller.togglePlayPause(); await flush(); });
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(installs);
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(plays);
  });

  test.each(['throws', 'missing'])('terminal unload %s is observable and repeated Retry cannot play until unload succeeds', async failure => {
    await select(); await progress(3);
    const replace = mockPlayer.replace;
    if (failure === 'throws') replace.mockImplementation(() => { throw new Error('bridge failure'); });
    else mockPlayer.replace = undefined;
    await act(async () => { mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' })); await flush(); });
    expect(controller.currentPlayback.status).toBe('error');
    expect(controller.currentPlayback.error.message).toBe('Unable to unload audio');
    expect(mockPlayer.pause).toHaveBeenCalled();
    const plays = mockPlayer.playForAttempt.mock.calls.length;
    await act(async () => { await controller.retryCurrent(); await controller.retryCurrent(); controller.togglePlayPause(); await flush(); });
    expect(mockCoordinator._manualRetryToken).toBeNull();
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(plays);
    mockPlayer.replace = replace;
    replace.mockImplementation(source => { if (!source) mockPlayer.attempt = null; });
    let retry;
    await act(async () => { retry = controller.retryCurrent(); await flush(); });
    await retryReady();
    await act(async () => { await retry; await flush(); });
    expect(controller.currentPlayback.status).toBe('paused');
    await act(async () => { controller.togglePlayPause(); await flush(); });
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(plays + 1);
  });

  test('terminal error does not schedule automatic retry', async () => {
    await select();
    await act(async () => { mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' })); await flush(); });
    const installs = mockPlayer.replaceWithAttempt.mock.calls.length;
    await advance(35000);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(installs);
  });

  test.each([
    'pause',
    'seek',
    'dismiss',
    'logout',
    'auth-change',
    'unmount',
    'track',
  ])('%s cancels pending retry headers and old callbacks', async (action) => {
    await select();
    await progress(3);
    let headers;
    getAuthHeaders.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          headers = resolve;
        }),
    );
    let retry;
    await act(async () => {
      retry = controller.retryCurrent();
      await flush();
    });
    const old = mockPlayer.event({
      nativeEvent: 'finish',
      didJustFinish: true,
    });
    await act(async () => {
      if (action === 'pause') controller.togglePlayPause();
      if (action === 'seek') controller.seekTo(17);
      if (action === 'dismiss') await controller.dismissPlayer();
      if (action === 'logout' || action === 'auth-change')
        for (const cb of mockAuthListeners)
          cb(action === 'logout' ? null : { id: 2 });
      if (action === 'track') controller.playTrack(track('B'));
      if (action === 'unmount') {
        renderer.unmount();
        renderer = null;
      }
      await flush();
    });
    const replacements = mockPlayer.replaceWithAttempt.mock.calls.length;
    const plays = mockPlayer.playForAttempt.mock.calls.length;
    await act(async () => {
      headers({ Authorization: 'Bearer late' });
      await retry;
      await flush();
    });
    await advance(35000);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(replacements);
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(plays);
    if (action !== 'pause' && action !== 'seek') {
      await act(async () => {
        mockPlayer.emit(old);
        await flush();
      });
      expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(replacements);
    }
  });

  test('pause during buffering and same-turn double toggle retain latest intent', async () => {
    await select();
    await progress(1);
    await advance(8000);
    expect(controller.currentPlayback.status).toBe('stalled');
    await act(async () => controller.togglePlayPause());
    await advance(180000);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
    expect(mockPlayer.intent).toBe('pause');
    await act(async () => {
      controller.togglePlayPause();
      controller.togglePlayPause();
    });
    expect(mockPlayer.intent).toBe('pause');
  });

  test.each(['route loss', 'interruption', 'no event', 'button', 'no pause'])(
    'next ticket arrives after %s between sources',
    async (action) => {
      await select('A');
      await progress();
      let release;
      mockCoordinator.resolveMedia = () => new Promise(resolve => { release = resolve; });
      await select('B');
      expect(mockPlayer.attempt).toBeNull();
      mockPlayer.playForAttempt.mockClear();
      await act(async () => {
        if (action === 'route loss') mockPlayer.pause();
        if (action === 'interruption') {
          mockPlayer.intent = 'interrupted';
          mockPlayer.revision++;
          mockPlayer.emit({ nativeEvent: 'intent' });
        }
        if (action === 'no event') {
          // Older native binaries drop all events when there is no AVPlayerItem.
          mockPlayer.intent = 'pause';
          mockPlayer.revision++;
        }
        if (action === 'button') await controller.togglePlayPause();
      });
      if (action === 'route loss' || action === 'interruption')
        expect(controller.currentPlayback.intent).toBe('pause');
      await act(async () => {
        release({ uri: 'https://puuk.app/api/stream/B', headers: {} });
        await flush();
      });
      expect(controller.currentTrack.id).toBe('B');
      expect(mockPlayer.attempt).toBe(controller.currentPlayback.sourceAttemptId);
      expect(recordPlayStart).toHaveBeenCalledTimes(1);
      if (action !== 'no pause') {
        expect(mockPlayer.playForAttempt).not.toHaveBeenCalled();
        expect(mockPlayer.play).not.toHaveBeenCalled();
        expect(controller.currentPlayback).toMatchObject({ intent: 'pause', error: null });
        expect(scheduler.setPlaybackPressure).toHaveBeenLastCalledWith(
          expect.objectContaining({ phase: 'suspended' }),
        );
        await act(async () => controller.togglePlayPause());
      }
      expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
      await progress();
      expect(controller.currentPlayback.status).toBe('playing');
      expect(recordPlayStart).toHaveBeenCalledTimes(2);
    },
  );

  test('explicit Play while the ticket is pending supersedes the previous native pause', async () => {
    await select('A');
    let release;
    mockCoordinator.resolveMedia = () => new Promise(resolve => { release = resolve; });
    await select('B');
    mockPlayer.playForAttempt.mockClear();
    let oldPause;
    await act(async () => {
      mockPlayer.pause();
      oldPause = mockPlayer.event({ nativeEvent: 'intent' });
    });
    await act(async () => controller.togglePlayPause());
    expect(mockPlayer.playForAttempt).not.toHaveBeenCalled();
    await act(async () => {
      mockPlayer.emit(oldPause);
      release({ uri: 'https://puuk.app/api/stream/B', headers: {} });
      await flush();
    });
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
    expect(mockPlayer.intent).toBe('play');
    expect(controller.currentPlayback.status).toBe('starting');
  });

  test.each(['pause', 'interrupted'])('a delayed resume after %s starts the new item exactly once', async blocker => {
    await select();
    await progress();
    const ticket = holdNextTicket();
    await select('B');
    expect(mockPlayer.attempt).toBeNull();
    mockPlayer.playForAttempt.mockClear();
    await act(async () => { nativeCommand(blocker); });
    expect(controller.currentPlayback.intent).toBe('pause');
    const resume = nativeCommand('play', { delayed: true });
    await act(async () => {
      ticket.release();
      await flush();
      expect(mockPlayer.attempt).not.toBeNull();
      mockPlayer.emit(resume);
    });
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
    expect(recordPlayStart).toHaveBeenCalledTimes(1);
    await progress();
    await progress(2);
    expect(controller.currentPlayback).toMatchObject({ trackId: 'B', status: 'playing', error: null });
    expect(recordPlayStart.mock.calls.map(([id]) => id)).toEqual(['A', 'B']);
  });

  test('a loaded snapshot cannot hide a newer pause during installation', async () => {
    await select();
    mockPlayer.onInstall = () => {
      nativeCommand('pause', { delayed: true });
      mockPlayer.emit({ nativeEvent: 'loaded' });
    };
    await select('B');
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
    expect(controller.currentPlayback).toMatchObject({ trackId: 'B', status: 'paused', error: null });
  });

  test.each(['double seek', 'app Play', 'pause before seek', 'pause after seek'])(
    'a guarded start waits for the matching user seek after %s',
    async action => {
      await select('A');
      await progress();
      const ticket = holdNextTicket();
      await select('B');
      if (action !== 'double seek') {
        await act(async () => { nativeCommand('pause'); await controller.togglePlayPause(); });
      }
      const events = [];
      const seeks = action === 'double seek' ? 2 : 1;
      mockPlayer.playForSelection = jest.fn((attempt, revision) => {
        if (attempt !== mockPlayer.attempt || revision !== mockPlayer.revision) return false;
        if (mockPlayer.playForSelection.mock.calls.length <= seeks) {
          if (action === 'pause before seek') events.push(nativeCommand('pause', { delayed: true }));
          mockPlayer.revision++;
          events.push(mockPlayer.event({ nativeEvent: 'seekIntent', seekOrigin: 'user', seekTargetSeconds: 5 }));
          events.push(mockPlayer.event({ nativeEvent: 'seek', seekOrigin: 'user', seekCompleted: true, currentTime: 5 }));
          return false;
        }
        nativeCommand('play');
        return true;
      });
      await act(async () => { ticket.release(); await flush(); });
      expect(controller.currentPlayback.error).toBeNull();
      expect(mockPlayer.playForSelection).toHaveBeenCalledTimes(seeks);
      await act(async () => {
        if (action === 'pause after seek') events.push(nativeCommand('pause', { delayed: true }));
        events.forEach(event => mockPlayer.emit(event));
        await flush();
      });
      if (action.startsWith('pause')) {
        expect(mockPlayer.playForSelection).toHaveBeenCalledTimes(seeks);
        expect(controller.currentPlayback.intent).toBe('pause');
        return;
      }
      expect(mockPlayer.playForSelection).toHaveBeenCalledTimes(seeks + 1);
      await progress(6);
      expect(controller.currentPlayback.status).toBe('playing');
      expect(recordPlayStart.mock.calls.map(([id]) => id)).toEqual(['A', 'B']);
    },
  );

  test.each(['play', 'seek', 'pause', 'interrupted', 'refusal'])(
    'a guarded start reconciles %s at the native revision check',
    async command => {
      await select();
      await progress();
      mockPlayer.playForAttempt.mockClear();
      let playing = false;
      Object.defineProperty(mockPlayer, 'currentStatus', { get: () => mockPlayer.event({ playing }) });
      mockPlayer.playForSelection = jest.fn((attempt, revision) => {
        if (mockPlayer.playForSelection.mock.calls.length === 1) {
          if (command === 'refusal') return false;
          if (command === 'seek') mockPlayer.seekForAttempt(attempt, 3, null);
          else {
            playing = command === 'play';
            nativeCommand(command, { delayed: true });
          }
        }
        if (revision !== mockPlayer.revision) return false;
        return mockPlayer.playForAttempt(attempt, revision);
      });
      await select('B');
      expect(mockPlayer.playForSelection).toHaveBeenCalledTimes(command === 'seek' ? 2 : 1);
      expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(command === 'seek' ? 1 : 0);
      expect(recordPlayStart).toHaveBeenCalledTimes(1);
      if (command === 'refusal') {
        expect(controller.currentPlayback.status).toBe('error');
      } else if (command === 'pause' || command === 'interrupted') {
        expect(controller.currentPlayback).toMatchObject({
          status: command === 'pause' ? 'paused' : 'interrupted', intent: 'pause', error: null,
        });
      } else {
        expect(controller.currentPlayback).toMatchObject({ status: 'starting', error: null });
        await progress(4);
        await progress(5);
        expect(controller.currentPlayback.status).toBe('playing');
        expect(recordPlayStart.mock.calls.map(([id]) => id)).toEqual(['A', 'B']);
      }
    },
  );

  test.each(['pause', 'interrupted', 'resume'])('a genre selection keeps its queue across %s during the ticket', async action => {
    await act(async () => { controller.playTrackList([track('A'), track('OLD')]); await flush(); });
    await progress();
    const ticket = holdNextTicket();
    authFetch.mockResolvedValueOnce({
      ok: true, json: async () => ({ tracks: [track('B'), track('NEW')], exhausted: true, next_cursor: null }),
    });
    let start;
    await act(async () => {
      start = controller.startGenreMix({ kind: 'family', id: 'electronic' });
      await flush();
      expect(mockPlayer.attempt).toBeNull();
      nativeCommand(action === 'interrupted' ? 'interrupted' : 'pause');
      if (action === 'resume') nativeCommand('play');
      ticket.release();
      expect(await start).toBe(true);
    });
    expect(controller.currentTrack.id).toBe('B');
    expect(controller.activeGenreScope.id).toBe('electronic');
    expect(controller.history.map(t => t.id)).toEqual(['A']);
    expect(controller.upNextQueue.map(t => t.id)).toEqual(['NEW']);
    if (action !== 'resume') {
      expect(controller.currentPlayback.intent).toBe('pause');
      expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
      await act(async () => { nativeCommand('play'); });
    }
    await progress();
    await act(async () => { mockPlayer.emit({ nativeEvent: 'finish', didJustFinish: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('NEW');
    expect(controller.history.map(t => t.id)).toEqual(['A', 'B']);
  });

  test.each(['suggest', 'parent'])('a resumed genre continuation commits the parent once in %s mode', async mode => {
    const pages = [
      { tracks: [track('A')], exhausted: true, next_cursor: null },
      { tracks: [track('B'), track('NEW')], exhausted: true, next_cursor: null },
    ];
    authFetch.mockImplementation(async () => ({ ok: true, json: async () => pages.shift() }));
    await act(async () => {
      await updateSetting('genreMixEndMode', mode);
      controller.queueControls.toggleAutoplay();
      await controller.startGenreMix({ kind: 'style', id: 'jungle', parent_id: 'electronic' });
    });
    await progress();
    if (mode === 'suggest') await act(async () => { await controller.fetchNextTrack({ finished: true }); });
    const ticket = holdNextTicket();
    await act(async () => {
      const operation = mode === 'suggest'
        ? controller.continueGenreMix(controller.genreContinuation.offerId)
        : controller.fetchNextTrack({ finished: true });
      await flush();
      nativeCommand('interrupted');
      nativeCommand('play');
      ticket.release();
      const accepted = await operation;
      if (mode === 'suggest') expect(accepted).toBe(true);
    });
    expect(controller.activeGenreScope.id).toBe('electronic');
    expect(controller.genreContinuation).toBeNull();
    expect(controller.history.map(t => t.id)).toEqual(['A']);
    await progress();
    await act(async () => { await controller.fetchNextTrack({ finished: true }); });
    expect(controller.currentTrack.id).toBe('NEW');
    expect(authFetch).toHaveBeenCalledTimes(2);
  });

  test.each(['opening', 'next', 'pause', 'reserve-pause', 'logout', 'replace'])(
    'Wave ticket 503 respects the current selection and intent during %s',
    async action => {
      const next = action === 'next';
      authFetch.mockResolvedValueOnce({
        ok: true, json: async () => (next ? ['A', 'B', 'NEW'] : ['B', 'NEW']).map(track),
      });
      const reserve = { tracks: [track('C'), track('D')], reserveIds: new Set(['C', 'D']) };
      selectLocalWaveTracks.mockResolvedValue(reserve);
      mockAcquirePlayable.mockImplementation(async (_, id) =>
        ['C', 'D'].includes(id) ? { uri: 'file:///' + id, release() {} } : null);
      await act(async () => {
        if (next) await controller.startWave();
        else controller.playTrackList([track('A'), track('OLD')]);
        await flush();
      });
      await progress();
      const ticket = holdNextTicket();
      let operation;
      await act(async () => {
        operation = next ? controller.fetchNextTrack() : controller.startWave();
        await flush();
      });
      expect(controller.currentTrack.id).toBe('B');
      expect(mockPlayer.attempt).toBeNull();
      await act(async () => {
        let releaseReserve;
        if (action === 'reserve-pause') {
          selectLocalWaveTracks.mockImplementationOnce(() => new Promise(resolve => { releaseReserve = resolve; }));
        }
        nativeCommand(next ? 'interrupted' : 'pause');
        if (action !== 'pause') nativeCommand('play');
        if (action === 'logout') for (const callback of mockAuthListeners) callback(null);
        if (action === 'replace') controller.playTrackList([track('X'), track('Y')]);
        ticket.fail();
        if (action === 'reserve-pause') {
          await flush();
          nativeCommand('pause', { delayed: true });
          releaseReserve(reserve);
        }
        await operation;
        await flush();
      });
      if (action !== 'opening' && !next) {
        expect(controller.currentTrack?.id ?? null).toBe({ pause: 'B', 'reserve-pause': 'B', logout: null, replace: 'X' }[action]);
        expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(action === 'replace' ? 2 : 1);
        if (action === 'pause') expect(controller.currentPlayback.intent).toBe('pause');
        if (action === 'replace') expect(controller.upNextQueue.map(t => t.id)).toEqual(['Y']);
        return;
      }
      expect(controller.currentPlayback).toMatchObject({ trackId: 'C', source: 'local', error: null });
      expect(controller.upNextQueue.map(t => t.id)).toEqual(['D']);
      expect(controller.history.map(t => t.id)).toEqual(['A']);
      await progress();
      expect(recordPlayStart.mock.calls.map(([id]) => id)).toEqual(['A', 'C']);
    },
  );

  test('native pause during a Wave ticket stops the automatic switch to a download', async () => {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => [track('A'), track('B')] });
    selectLocalWaveTracks.mockResolvedValue({ tracks: [track('C')], reserveIds: new Set(['C']) });
    mockAcquirePlayable.mockImplementation(async (_session, id) =>
      id === 'C' ? { uri: 'file:///C', release() {} } : null,
    );
    let release, start;
    mockCoordinator.resolveMedia = () => new Promise(resolve => { release = resolve; });
    await act(async () => { start = controller.startWave(); await flush(); });
    expect(mockPlayer.attempt).toBeNull();
    await act(async () => mockPlayer.pause());
    await advance(700);
    expect(controller.currentTrack.id).toBe('A');
    await act(async () => {
      release({ uri: 'https://puuk.app/api/stream/A', headers: {} });
      await start;
    });
    expect(mockPlayer.playForAttempt).not.toHaveBeenCalled();
    expect(controller.currentPlayback.intent).toBe('pause');
  });

  test('applies only the latest seek when a pending source loads and honors pause', async () => {
    let resolveTicket;
    mockCoordinator.resolveMedia = () => new Promise(resolve => { resolveTicket = resolve; });
    await select();
    await act(async () => {
      await controller.seekTo(18);
      await controller.seekTo(34);
      await controller.togglePlayPause();
    });
    expect(mockPlayer.seekForAttempt).not.toHaveBeenCalled();
    await act(async () => {
      resolveTicket({ uri: 'https://puuk.app/api/stream/A', headers: {}, delivery: 'direct', usableUntil: Infinity });
      await flush();
    });
    await retryReady();
    expect(mockPlayer.seekForAttempt).toHaveBeenCalledTimes(1);
    expect(mockPlayer.seekForAttempt).toHaveBeenCalledWith(mockPlayer.attempt, 34, null);
    expect(mockPlayer.playForAttempt).not.toHaveBeenCalled();
    expect(controller.currentPlayback.positionSeconds).toBe(34);
  });

  test('a rejected seek leaves subsequent audio progress available', async () => {
    await select();
    await progress(8);
    mockPlayer.seekForAttempt.mockReturnValueOnce(false);
    await act(async () => controller.seekTo(35));
    expect(mockCoordinator.getState().current.positionSeconds).toBe(8);
    await progress(9);
    expect(mockCoordinator.getState().current.positionSeconds).toBe(9);
  });

  test('progress remains exact without publishing every sample to the player UI', async () => {
    await select();
    await progress(8);
    const currentPlayback = controller.currentPlayback;
    const snapshot = jest.spyOn(mockCoordinator, 'getState');
    await progress(8.1);
    await progress(8.2);
    expect(snapshot).not.toHaveBeenCalled();
    expect(controller.currentPlayback).toBe(currentPlayback);
    expect(mockCoordinator.getState().current.positionSeconds).toBe(8.2);
  });

  test('A/B/A and same-track explicit selections have distinct IDs; obsolete/missing status and skip are inert', async () => {
    await select();
    const a = mockPlayer.event({ nativeEvent: 'finish', didJustFinish: true });
    const first = controller.currentPlayback.requestId;
    await select('B');
    await select();
    const third = controller.currentPlayback.requestId;
    expect(third).not.toBe(first);
    await select();
    expect(controller.currentPlayback.requestId).not.toBe(third);
    const installs = mockPlayer.replaceWithAttempt.mock.calls.length;
    await act(async () => {
      mockPlayer.emit(a);
      mockPlayer.emit({
        nativeEvent: 'error',
        sourceAttemptId: null,
        error: 'broken',
      });
      mockPlayer.emit(a, 'nextTrack');
      mockPlayer.emit({ sourceAttemptId: null }, 'previousTrack');
    });
    await advance(1000);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(installs);
    expect(controller.currentTrack.id).toBe('A');
  });

  test('saved metadata survives returning to a track and updates queued copies', async () => {
    await act(async () => {
      controller.playTrackList([track('A'), track('B'), { ...track('A'), playlist_entry_id: 7 }]);
      await flush();
    });
    const saved = { id: 'A', title: 'Edited', coverArt: '/api/cover/A?v=2' };
    await act(async () => {
      mockPlayer.emit(mockPlayer.event({ nativeEvent: 'finish', didJustFinish: true, currentTime: 100 }));
      await flush();
    });
    expect(controller.currentTrack.id).toBe('B');
    await act(async () => {
      DeviceEventEmitter.emit('PUUK_TRACK_UPDATED', { ...saved, playlist_entry_id: 3 });
    });
    expect(controller.upNextQueue[0]).toMatchObject({ ...saved, playlist_entry_id: 7 });
    await act(async () => { await controller.playPreviousTrack(true); await flush(); });
    expect(controller.currentTrack).toMatchObject(saved);
  });

  test('accepted finish advances exactly once even with duplicate events and React didJustFinish', async () => {
    await act(async () => {
      controller.playTrackList([track('A'), track('B'), track('C')]);
      await flush();
    });
    const finish = mockPlayer.event({
      nativeEvent: 'finish',
      didJustFinish: true,
      currentTime: 100,
    });
    mockStatus.didJustFinish = true;
    await act(async () => {
      mockPlayer.emit(finish);
      mockPlayer.emit(finish);
      await flush();
    });
    expect(controller.currentTrack.id).toBe('B');
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(2);
    expect(controller.upNextQueue.map((t) => t.id)).toEqual(['C']);
  });

  test('natural finish keeps the lock screen active until the downloaded next song plays with its cover', async () => {
    await act(async () => {
      controller.playTrackList([track('A'), { ...track('B'), coverArt: '/api/cover/B' }]);
      await flush();
    });
    await progress(99);
    let completeLookup;
    mockAcquirePlayable.mockImplementationOnce(() => new Promise(resolve => { completeLookup = resolve; }));
    resolveLockScreenCover.mockResolvedValueOnce('file:///covers/B.jpg');
    mockPlayer.setActiveForLockScreen.mockClear();
    mockPlayer.pause.mockClear();

    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'finish', didJustFinish: true, playing: false, currentTime: 100 });
      await flush();
    });
    expect(controller.currentTrack.id).toBe('B');
    expect(controller.isLoading).toBe(true);
    expect(mockPlayer.setActiveForLockScreen).not.toHaveBeenCalledWith(false);
    expect(mockPlayer.pause).not.toHaveBeenCalled();
    await act(async () => {
      completeLookup({ uri: 'file:///B', release() {} });
      await flush();
    });
    await progress(1);
    expect(controller.currentPlayback).toMatchObject({ status: 'playing', positionSeconds: 1 });
    expect(controller.isLoading).toBe(false);
    expect(controller.isStartingPlayback).toBe(false);
    expect(mockPlayer.setActiveForLockScreen).toHaveBeenCalledWith(true,
      expect.objectContaining({ title: 'B', artworkUrl: 'file:///covers/B.jpg' }), expect.anything());
  });

  test('next-only Retry forces queue sync, joins taps and cannot replace current or clear current error', async () => {
    await act(async () => {
      controller.playTrackList([track('A'), track('B')]);
      await flush();
    });
    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'error', error: { statusCode: 404 } });
    });
    expect(controller.currentPlayback.error.kind).toBe('not_found');
    let one, two;
    await act(async () => {
      one = controller.retryPreload();
      two = controller.retryPreload();
      await one;
    });
    expect(one).toBe(two);
    expect(scheduler.syncQueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: 'A' }),
      [expect.objectContaining({ id: 'B' })],
      expect.objectContaining({ force: true }),
    );
    expect(controller.currentPlayback.error.kind).toBe('not_found');
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
  });

  test('missing guarded capability uses legacy completion and remote controls, with no attributed recovery', async () => {
    delete mockPlayer.seekForAttempt;
    await select();
    expect(controller.identityAvailable).toBe(false);
    await act(async () => {
      mockPlayer.emit({}, 'previousTrack');
    });
    expect(mockPlayer.seekTo).toHaveBeenCalledWith(0);
    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'error', error: 'broken' });
    });
    await advance(35000);
    expect(mockPlayer.replaceWithAttempt).not.toHaveBeenCalled();
    expect(mockPlayer.replace.mock.calls.filter(([source]) => source)).toHaveLength(1);
    expect(mockPlayer.replace).toHaveBeenCalledWith(null); // initial session revocation unload
    mockStatus.didJustFinish = true;
    await act(async () => {
      controller.setCurrentTrack({ ...controller.currentTrack });
      await flush();
    });
    expect(mockPlayer.pause).toHaveBeenCalled();
  });

  test.each([false, true])(
    'manual zero-position Retry restores loaded/seek ack and retains paused=%s',
    async (paused) => {
      await select();
      if (paused) await act(async () => controller.togglePlayPause());
      let pending;
      await act(async () => {
        pending = controller.retryCurrent();
        await flush();
      });
      expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
      await retryReady();
      await act(async () => {
        await pending;
      });
      expect(mockPlayer.seekForAttempt).toHaveBeenLastCalledWith(
        mockPlayer.attempt,
        0,
        expect.any(Number),
      );
      expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(paused ? 1 : 2);
      expect(mockPlayer.intent).toBe(paused ? 'pause' : 'play');
    },
  );

  test('native pause during buffering wins over stale play/progress', async () => {
    await select();
    await advance(180000);
    expect(controller.currentPlayback.status).toBe('starting');
    await act(async () => {
      const queued = mockPlayer.event({
        nativeEvent: 'progress',
        currentTime: 1,
      });
      mockPlayer.pause();
      mockPlayer.emit(queued);
    });
    await advance(35000);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
    expect(controller.currentPlayback.intent).toBe('pause');
    expect(recordPlayStart).not.toHaveBeenCalled();
  });

  test('unstructured unauthorized text is generic and never changes auth owner', async () => {
    await select();
    await act(async () =>
      mockPlayer.emit({
        nativeEvent: 'error',
        error: 'unauthorized credential=privatevalue',
      }),
    );
    await advance(800);
    await retryReady();
    await act(async () =>
      mockPlayer.emit({
        nativeEvent: 'error',
        error: 'unauthorized credential=privatevalue',
      }),
    );
    expect(controller.currentPlayback.error.kind).toBe('playback');
    expect(controller.currentTrack.id).toBe('A');
    expect(mockAuthListeners.size).toBe(1);
  });

  test('minimizing keeps playback; dismiss makes captured native callbacks inert', async () => {
    await select();
    const listener = mockPlayer.addListener.mock.calls.find(
      ([name]) => name === 'playbackStatusUpdate',
    )[1];
    const finish = mockPlayer.event({
      nativeEvent: 'finish',
      didJustFinish: true,
    });
    const pauses = mockPlayer.pause.mock.calls.length;
    await act(async () => controller.setIsPlayerVisible(false));
    expect(mockPlayer.pause).toHaveBeenCalledTimes(pauses);
    await act(async () => controller.dismissPlayer());
    await act(async () => {
      listener(finish);
      listener(mockPlayer.event({ nativeEvent: 'error', error: 'broken' }));
    });
    await advance(35000);
    expect(controller.currentTrack).toBeNull();
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
  });

  test('pause while collection tail awaits recommendations prevents delayed autoplay', async () => {
    await act(async () => {
      controller.playTrackList([track('A')]);
      await flush();
    });
    let response;
    authFetch.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          response = resolve;
        }),
    );
    let next;
    await act(async () => {
      next = controller.fetchNextTrack();
      await flush();
    });
    await act(async () => controller.togglePlayPause());
    await act(async () => {
      response({ ok: true, json: async () => [track('B')] });
      await next;
    });
    expect(controller.currentTrack.id).toBe('A');
    expect(mockPlayer.intent).toBe('pause');
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
  });

  test('finish with no next track closes the episode and replay creates a new ID', async () => {
    await select();
    await progress(0.1);
    const [, first] = recordStarted.mock.calls[0];
    const finish = async () => {
      await act(async () => {
        mockPlayer.emit({ nativeEvent: 'finish', playing: false, didJustFinish: true, currentTime: 100 });
        await flush();
      });
    };
    await finish();
    await finish();
    expect(controller.currentTrack.id).toBe('A');
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    expect(recordOutcome).toHaveBeenCalledWith(mockSession, {
      ...first, outcome: 'finish', listenDurationMs: 100, trackDurationMs: 100000,
    });
    await act(async () => { await controller.togglePlayPause(); await flush(); });
    expect(recordStarted).toHaveBeenCalledTimes(1);
    await progress(0.1);
    expect(recordStarted).toHaveBeenLastCalledWith(mockSession, expect.objectContaining({ playbackId: 'play-2' }));
  });

  test('repeat-one ends the first episode before starting another from native progress', async () => {
    await select();
    await act(async () => { controller.queueControls.cycleRepeatMode(); controller.queueControls.cycleRepeatMode(); });
    expect(controller.queueControls.repeatMode).toBe('one');
    await progress(0.1);
    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'finish', playing: false, didJustFinish: true, currentTime: 100 });
      await flush();
    });
    expect(recordOutcome).toHaveBeenCalledWith(mockSession, expect.objectContaining({ playbackId: 'play-1', outcome: 'finish' }));
    expect(recordStarted).toHaveBeenCalledTimes(1);
    await progress(0.1);
    expect(recordStarted).toHaveBeenLastCalledWith(mockSession, expect.objectContaining({ playbackId: 'play-2' }));
  });

  test('skip counts only observed progress and ignores seek, pause, buffering and stale sources', async () => {
    await act(async () => { controller.playTrackList([track('A'), track('B')]); await flush(); });
    await act(async () => { await controller.seekTo(70); });
    expect(createOfflineId).not.toHaveBeenCalled();
    await progress(70.1);
    await act(async () => controller.togglePlayPause());
    await progress(80);
    await act(async () => controller.togglePlayPause());
    await act(async () => {
      mockPlayer.position = 90;
      mockPlayer.emit({ nativeEvent: 'progress', isBuffering: true });
      mockPlayer.emit({ nativeEvent: 'progress', sourceAttemptId: 'previous', currentTime: 95 });
      await flush();
    });
    await progress(90.1);
    await progress(90.2);
    await act(async () => { await controller.fetchNextTrack(); await flush(); });
    expect(recordStarted).toHaveBeenCalledTimes(1);
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    expect(recordOutcome).toHaveBeenCalledWith(mockSession, {
      ...recordStarted.mock.calls[0][1], outcome: 'skip', listenDurationMs: 200, trackDurationMs: 100000,
    });
  });

  test('restored metadata and a closed session cannot manufacture listening outcomes', async () => {
    await act(async () => controller.setCurrentTrack(track('A')));
    expect(createOfflineId).not.toHaveBeenCalled();
    await act(async () => { await controller.togglePlayPause(); await flush(); });
    expect(createOfflineId).not.toHaveBeenCalled();
    await progress(0.1);
    expect(recordStarted).toHaveBeenCalledWith(mockSession, expect.objectContaining({ trackId: 'A', playbackId: 'play-1' }));
    mockActiveSession = { ...mockSession, owner: { ...mockSession.owner, userId: 2 }, activationId: 'b', generation: 2 };
    await act(async () => { for (const callback of mockAuthListeners) callback({ id: 2 }); });
    expect(recordOutcome).not.toHaveBeenCalled();
    await select('B');
    await progress(0.1);
    expect(recordStarted).toHaveBeenLastCalledWith(mockActiveSession, expect.objectContaining({ trackId: 'B', playbackId: 'play-2' }));
  });

  test('finish before installation is ignored; installed finish advances the selected queue', async () => {
    await act(async () => {
      controller.playTrackList([track('A'), track('B'), track('C')]);
      mockPlayer.intent = 'play';
      mockPlayer.emit({ nativeEvent: 'finish', didJustFinish: true });
      await flush();
    });
    expect(controller.currentTrack.id).toBe('A');
    expect(controller.upNextQueue.map((t) => t.id)).toEqual(['B', 'C']);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(1);
    await act(async () => { mockPlayer.emit({ nativeEvent: 'finish', didJustFinish: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('B');
    expect(controller.upNextQueue.map((t) => t.id)).toEqual(['C']);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(2);
  });

  test('previous-to-zero and terminal queue pause route through coordinator intents', async () => {
    await select();
    await progress(5);
    await act(async () => controller.playPreviousTrack());
    expect(mockPlayer.seekForAttempt).toHaveBeenLastCalledWith(
      mockPlayer.attempt,
      0,
      null,
    );
    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'finish', didJustFinish: true });
      await flush();
    });
    expect(controller.currentPlayback.intent).toBe('pause');
    expect(mockPlayer.intent).toBe('pause');
  });

  test('obsolete next-only retry headers cannot sync a new selection or user', async () => {
    await select();
    let headers;
    getAuthHeaders.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          headers = resolve;
        }),
    );
    let pending;
    await act(async () => {
      pending = controller.retryPreload();
    });
    await select('B');
    scheduler.syncQueue.mockClear();
    await act(async () => {
      headers({ Authorization: 'Bearer late' });
      await pending;
    });
    expect(scheduler.syncQueue).not.toHaveBeenCalled();
    expect(controller.currentTrack.id).toBe('B');
  });

  test('queued native error after command microtasks is delivered despite a later presentation snapshot', async () => {
    const play = mockPlayer.playForAttempt.getMockImplementation();
    mockPlayer.playForAttempt.mockImplementationOnce((...args) => {
      const accepted = play(...args);
      const event = mockPlayer.event({
        nativeEvent: 'error',
        error: 'queued item failure',
      });
      setTimeout(() => {
        mockPlayer.emit(event);
        mockPlayer.emit({ nativeEvent: 'snapshot', error: undefined });
      }, 0);
      return accepted;
    });
    await select();
    expect(controller.currentPlayback.status).toBe('starting');
    await advance(0);
    expect(controller.currentPlayback.status).toBe('recovering');
    await advance(180000);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(2);
    expect(mockPlayer.seekForAttempt).not.toHaveBeenCalled();
    expect(recordPlayStart).not.toHaveBeenCalled();
  });

  test('captured user selection callbacks cannot restart playback after owner unmount', async () => {
    await select();
    const stale = controller;
    await act(async () => {
      renderer.unmount();
      renderer = null;
    });
    const calls = mockPlayer.replaceWithAttempt.mock.calls.length;
    authFetch.mockClear();
    await act(async () => {
      stale.playTrack(track('B'));
      stale.playTrackList([track('C')]);
      await stale.startWave();
      stale.togglePlayPause();
      stale.seekTo(9);
      await stale.retryCurrent();
      await stale.retryPreload();
    });
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(calls);
    expect(authFetch).not.toHaveBeenCalled();
  });

  test.each([false, true])('immutable installation error delivered FIFO triggers one recovery after play admission (newer Play snapshot %s)', async newerPlay => {
    const queued = [];
    const deliver = mockPlayer.emit;
    mockPlayer.emit = (patch = {}, name = 'playbackStatusUpdate') => {
      const event = mockPlayer.event(patch);
      queued.push([event, name]);
      return event;
    };
    mockPlayer.onInstall = () => {
      mockPlayer.emit({
        nativeEvent: 'error',
        error: 'queued installation failure',
      });
      if (newerPlay) nativeCommand('play');
    };
    await select();
    mockPlayer.onInstall = null;
    const sourceEvents = queued.filter(
      ([event]) => event.sourceAttemptId === mockPlayer.attempt,
    );
    expect(sourceEvents[0][0]).toEqual(
      expect.objectContaining({ nativeEvent: 'error', nativeIntent: 'pause' }),
    );
    expect(sourceEvents[1][0]).toEqual(
      expect.objectContaining({ nativeEvent: 'intent', nativeIntent: 'play' }),
    );
    expect(sourceEvents[0][0].intentRevision).toBeLessThan(
      sourceEvents[1][0].intentRevision,
    );
    mockPlayer.emit = deliver;
    await act(async () => {
      for (const [event, name] of queued) deliver(event, name);
      await flush();
    });
    expect(controller.currentPlayback.status).toBe('recovering');
    await advance(180000);
    expect(mockPlayer.replaceWithAttempt).toHaveBeenCalledTimes(2);
    expect(mockPlayer.playForAttempt).toHaveBeenCalledTimes(1);
    expect(mockPlayer.seekForAttempt).not.toHaveBeenCalled();
    expect(recordPlayStart).not.toHaveBeenCalled();
    expect(recordStarted).not.toHaveBeenCalled();
  });

  it('passes a genre episode through outbox validation once at progress and once at finish', async () => {
    const enqueuePlayback = jest.fn().mockResolvedValue(true);
    const outbox = createOfflineOutbox({
      storage: { enqueuePlayback },
      isSessionCurrent: session => session === mockActiveSession,
    });
    recordStarted.mockImplementationOnce(outbox.recordStarted);
    recordOutcome.mockImplementationOnce(outbox.recordOutcome);
    authFetch.mockResolvedValue({ ok: true, json: async () => ({
      tracks: [track('A')], exhausted: true, next_cursor: null,
    }) });
    await act(async () => { await controller.startGenreMix({ kind: 'family', id: 'electronic' }); await flush(); });
    expect(recordStarted).not.toHaveBeenCalled();
    await progress(0.1);
    await progress(0.2);
    await act(async () => {
      mockPlayer.emit({ nativeEvent: 'finish', playing: false, didJustFinish: true, currentTime: 100 });
      await flush();
    });
    expect(recordStarted).toHaveBeenCalledTimes(1);
    expect(recordOutcome).toHaveBeenCalledTimes(1);
    const identity = { playback_id: 'play-1', context: 'genre', occurred_at: recordStarted.mock.calls[0][1].occurredAt };
    expect(enqueuePlayback.mock.calls).toEqual([
      [mockSession, { kind: 'history', trackId: 'A', eventId: 'play-1', body: identity }],
      [mockSession, { kind: 'feedback', trackId: 'A', eventId: 'play-1', body: {
        ...identity, event_id: 'play-1', track_id: 'A', event_type: 'finish',
        listen_duration_ms: 200, track_duration_ms: 100000, client: 'ios',
      } }],
    ]);
  });

  it('continues a genre mix by cursor after manual queue entries and does not request the general wave', async () => {
    const pages = [
      { tracks: [track('A'), track('B')], exhausted: false, next_cursor: 'cursor-1' },
      { tracks: [track('C')], exhausted: true, next_cursor: null },
    ];
    authFetch.mockImplementation(async (path, options = {}) => ({
      ok: true,
      json: async () => path === '/api/genre-mixes/page' ? pages.shift() : [],
    }));
    await act(async () => {
      await controller.startGenreMix({ kind: 'style', id: 'jungle', parent_id: 'electronic' });
      await flush();
    });
    expect(controller.currentTrack.id).toBe('A');
    await act(async () => { controller.queueControls.enqueue(track('D'), 'last'); await flush(); });
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('B');
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('D');
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('C');
    const genreCalls = authFetch.mock.calls.filter(([path]) => path === '/api/genre-mixes/page');
    expect(genreCalls).toHaveLength(2);
    expect(genreCalls[0][1].body).toEqual(expect.objectContaining({ run_id: expect.any(String), cursor: null }));
    expect(genreCalls[1][1].body).toEqual(expect.objectContaining({
      run_id: genreCalls[0][1].body.run_id, cursor: 'cursor-1',
    }));
    expect(authFetch.mock.calls.some(([path]) => String(path).startsWith('/api/wave/queue'))).toBe(false);
  });

  it('starts clean, preserves preexisting manual order before genre remainder, and leaves infinity unchanged', async () => {
    authFetch.mockImplementation(async () => ({ ok: true, json: async () => ({
      tracks: [track('A'), track('B')], exhausted: true, next_cursor: null,
    }) }));
    await select('OLD');
    await act(async () => { controller.queueControls.enqueue(track('D'), 'last'); await flush(); });
    await act(async () => { await controller.startGenreMix({ kind: 'style', id: 'jungle' }); await flush(); });
    expect(controller.currentTrack.id).toBe('A');
    expect(controller.queueControls.autoplayEnabled).toBe(false);
    expect(authFetch.mock.calls[0][1].body.exclude_ids).toEqual([]);
    const observed = [controller.currentTrack.id];
    await progress(0.1);
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    observed.push(controller.currentTrack.id);
    await progress(0.1);
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    observed.push(controller.currentTrack.id);
    await progress(0.1);
    expect(observed).toEqual(['A', 'D', 'B']);
    expect(recordStarted.mock.calls.map(([, play]) => [play.trackId, play.context])).toEqual([
      ['A', 'genre'], ['D', 'manual'], ['B', 'genre'],
    ]);
  });

  it('keeps parent cursor across a failed page retry and excludes played manual IDs', async () => {
    await act(async () => { await updateSetting('genreMixEndMode', 'parent'); });
    const responses = [
      { ok: true, data: { tracks: [track('A'), track('B')], exhausted: false, next_cursor: 'style-cursor' } },
      { ok: true, data: { tracks: [], exhausted: true, next_cursor: null } },
      { ok: true, data: { tracks: [track('C')], exhausted: false, next_cursor: 'parent-cursor' } },
      { ok: false, status: 503 },
      { ok: true, data: { tracks: [track('E')], exhausted: true, next_cursor: null } },
    ];
    authFetch.mockImplementation(async () => {
      const response = responses.shift();
      return { ok: response.ok, status: response.status, json: async () => response.data };
    });
    await act(async () => { controller.playTrack(track('OLD')); await flush(); });
    await act(async () => { controller.queueControls.toggleAutoplay(); await flush(); });
    await act(async () => { controller.queueControls.enqueue(track('D')); await flush(); });
    await act(async () => { await controller.startGenreMix({
      kind: 'style', id: 'jungle', parent_id: 'electronic',
      parent: { kind: 'family', id: 'electronic', name_ru: 'Электроника', name_en: 'Electronic' },
    }); await flush(); });
    const observed = [controller.currentTrack.id];
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    observed.push(controller.currentTrack.id);
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    observed.push(controller.currentTrack.id);
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    observed.push(controller.currentTrack.id);
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.genreError).toEqual({ code: 'transport', retryable: true });
    await act(async () => { await controller.retryGenreMix(); await flush(); });
    observed.push(controller.currentTrack.id);
    expect(observed).toEqual(['A', 'D', 'B', 'C', 'E']);
    const calls = authFetch.mock.calls.map(([, options]) => options.body);
    expect(calls[2].exclude_ids).toEqual(expect.arrayContaining(['A', 'B', 'D']));
    expect(calls[4]).toEqual(expect.objectContaining({ run_id: calls[3].run_id, cursor: 'parent-cursor' }));
    expect(controller.genreError).toBe(null);
  });

  it('repeats one at a page boundary and repeats the whole selected cycle after the last page', async () => {
    const pages = [
      { tracks: [track('A')], exhausted: false, next_cursor: 'next' },
      { tracks: [track('A')], exhausted: false, next_cursor: 'next' },
      { tracks: [track('B')], exhausted: true, next_cursor: null },
    ];
    authFetch.mockImplementation(async () => ({ ok: true, json: async () => pages.shift() }));
    await act(async () => { await controller.startGenreMix({ kind: 'family', id: 'electronic' }); await flush(); });
    await act(async () => { controller.queueControls.cycleRepeatMode(); controller.queueControls.cycleRepeatMode(); });
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('A');
    expect(authFetch).toHaveBeenCalledTimes(1);

    await act(async () => { await controller.startGenreMix({ kind: 'family', id: 'electronic' }); await flush(); });
    await act(async () => { controller.queueControls.cycleRepeatMode(); controller.queueControls.cycleRepeatMode(); });
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('B');
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('A');
    expect(authFetch).toHaveBeenCalledTimes(3);
  });

  it('suggests a localized parent only with infinity enabled and dismisses stale offers', async () => {
    await act(async () => { await updateSetting('genreMixEndMode', 'suggest'); });
    const pages = [
      { tracks: [track('A')], exhausted: true, next_cursor: null },
      { tracks: [track('C')], exhausted: false, next_cursor: 'parent-cursor' },
      { tracks: [track('E')], exhausted: true, next_cursor: null },
      { tracks: [track('F')], exhausted: true, next_cursor: null },
      { tracks: [track('G')], exhausted: true, next_cursor: null },
    ];
    authFetch.mockImplementation(async () => ({ ok: true, json: async () => pages.shift() }));
    await act(async () => { controller.queueControls.toggleAutoplay(); await flush(); });
    await act(async () => { await controller.startGenreMix({
      kind: 'style', id: 'jungle', parent_id: 'electronic',
      parent: { kind: 'family', id: 'electronic', name_ru: 'Электроника', name_en: 'Electronic' },
    }); await flush(); });
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    const offer = controller.genreContinuation;
    expect(offer.parent).toEqual(expect.objectContaining({ name_ru: 'Электроника', name_en: 'Electronic' }));
    expect(await controller.continueGenreMix('stale-offer')).toBe(false);
    expect(await controller.continueGenreMix()).toBe(false);
    expect(controller.genreContinuation.offerId).toBe(offer.offerId);
    await act(async () => { await controller.continueGenreMix(offer.offerId); await flush(); });
    expect(controller.currentTrack.id).toBe('C');
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('E');

    await act(async () => { await controller.startGenreMix({
      kind: 'style', id: 'jungle', parent_id: 'electronic',
      parent: { kind: 'family', id: 'electronic', name_ru: 'Электроника', name_en: 'Electronic' },
    }); await flush(); });
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    const staleOffer = controller.genreContinuation;
    await act(async () => { controller.queueControls.toggleAutoplay(); });
    expect(controller.genreContinuation).toBe(null);
    expect(await controller.continueGenreMix(staleOffer.offerId)).toBe(false);
  });

  it('does not request a parent when infinity is off or completion is stop', async () => {
    await act(async () => { await updateSetting('genreMixEndMode', 'suggest'); });
    const pages = [
      { tracks: [track('A')], exhausted: true, next_cursor: null },
      { tracks: [track('B')], exhausted: true, next_cursor: null },
    ];
    authFetch.mockImplementation(async () => ({ ok: true, json: async () => pages.shift() }));
    await act(async () => { await controller.startGenreMix({ kind: 'style', id: 'jungle', parent_id: 'electronic' }); await flush(); });
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(authFetch).toHaveBeenCalledTimes(1);
    expect(controller.genreContinuation).toBe(null);
    expect(controller.currentTrack.id).toBe('A');

    await act(async () => { await updateSetting('genreMixEndMode', 'stop'); });
    await act(async () => { controller.queueControls.toggleAutoplay(); await flush(); });
    await act(async () => { await controller.startGenreMix({ kind: 'style', id: 'jungle', parent_id: 'electronic' }); await flush(); });
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(authFetch).toHaveBeenCalledTimes(2);
    expect(controller.genreContinuation).toBe(null);
  });

  it('honors turning infinity off while an automatic parent page is still loading', async () => {
    await act(async () => { await updateSetting('genreMixEndMode', 'parent'); });
    let resolveParent;
    authFetch.mockImplementation(async (path) => {
      if (authFetch.mock.calls.length === 1) return { ok: true, json: async () => ({
        tracks: [track('A')], exhausted: true, next_cursor: null,
      }) };
      return new Promise(resolve => { resolveParent = resolve; });
    });
    await act(async () => { controller.queueControls.toggleAutoplay(); await flush(); });
    await act(async () => { await controller.startGenreMix({
      kind: 'style', id: 'jungle', parent_id: 'electronic',
      parent: { kind: 'family', id: 'electronic', name_ru: 'Электроника', name_en: 'Electronic' },
    }); await flush(); });
    let advance;
    await act(async () => { advance = controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(authFetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      controller.queueControls.toggleAutoplay();
      resolveParent({ ok: true, json: async () => ({ tracks: [track('C')], exhausted: true, next_cursor: null }) });
      await advance;
      await flush();
    });
    expect(controller.currentTrack.id).toBe('A');
    expect(controller.genreContinuation).toBe(null);
    expect(controller.queueControls.autoplayEnabled).toBe(false);
  });

  it('filters unavailable queued IDs after going offline and keeps available local occurrences', async () => {
    authFetch.mockImplementation(async () => ({ ok: true, json: async () => ({
      tracks: [track('A'), track('B')], exhausted: true, next_cursor: null,
    }) }));
    await act(async () => { controller.playTrack(track('OLD')); await flush(); });
    await act(async () => { controller.queueControls.enqueue(track('D')); await flush(); });
    await act(async () => { await controller.startGenreMix({ kind: 'style', id: 'jungle' }); await flush(); });
    mockReadPlayableIds.mockResolvedValueOnce(new Set(['B']));
    mockAcquirePlayable.mockImplementation(async (_, id) => id === 'B' ? { uri: 'file:///B', release() {} } : null);
    mockCurrentNetworkPolicy = { isConnected: false };
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(controller.currentTrack.id).toBe('B');
    expect(mockReadPlayableIds).toHaveBeenCalledWith(mockSession, ['D', 'B'], undefined, { queue: true });
    expect(mockReadMediaKey).not.toHaveBeenCalled();
    expect(mockAcquirePlayable.mock.lastCall.slice(0, 2)).toEqual([mockSession, 'B']);
    expect(mockCoordinator.getState().current.source).toBe('local');
    await progress(0.1);
    expect(recordStarted).toHaveBeenCalledWith(mockSession, expect.objectContaining({
      trackId: 'B', context: 'genre', playbackId: 'play-1',
    }));
  });

  it.each([false, true])('keeps duplicates before genre entries offline, including on file error (%s)', async fileError => {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({
      tracks: [track('A'), track('B')], exhausted: true, next_cursor: null,
    }) });
    await act(async () => { await controller.startGenreMix({ kind: 'style', id: 'jungle' }); });
    await act(async () => {
      for (const id of ['0', 'bad', '0']) controller.queueControls.enqueue(track(id), 'next');
    });
    const [first, , second, genre] = controller.upNextQueue;
    if (fileError) mockReadPlayableIds.mockRejectedValueOnce(new Error('Invalid offline file path'));
    else mockReadPlayableIds.mockResolvedValueOnce(new Set(['0', 'B']));
    mockReadMediaKey.mockImplementation(async (_, id) => {
      if (id === 'bad') throw new Error('Invalid offline file path');
      return { trackId: id };
    });
    mockAcquirePlayable.mockImplementation(async (_, id) => ({ uri: 'file:///' + id, release() {} }));
    mockCurrentNetworkPolicy = { isConnected: false };
    await act(async () => { await controller.fetchNextTrack({ finished: true }); await flush(); });
    expect(mockReadPlayableIds).toHaveBeenCalledWith(mockSession, ['0', 'bad', '0', 'B'], undefined, { queue: true });
    if (fileError) expect(mockReadMediaKey).toHaveBeenCalledWith(mockSession, 'bad');
    else expect(mockReadMediaKey).not.toHaveBeenCalled();
    expect(controller.currentTrack).toBe(first);
    expect(controller.upNextQueue[0]).toBe(second);
    expect(controller.upNextQueue[1]).toBe(genre);
    expect(controller.upNextQueue).toHaveLength(2);
    expect(mockCoordinator.getState().current.source).toBe('local');
  });

  it('clears loading and rejects a late initial page after queue clear or source replacement', async () => {
    let resolvePage;
    authFetch.mockImplementation(() => new Promise(resolve => { resolvePage = resolve; }));
    await select('OLD');
    let starting;
    await act(async () => { starting = controller.startGenreMix({ kind: 'family', id: 'electronic' }); await flush(); });
    await act(async () => { controller.queueControls.clear(); await flush(); });
    await act(async () => { resolvePage({ ok: true, json: async () => ({ tracks: [track('A')], exhausted: true, next_cursor: null }) }); await starting; await flush(); });
    expect(controller.currentTrack.id).toBe('OLD');
    expect(controller.isLoading).toBe(false);

    let resolveSecond;
    authFetch.mockImplementation(() => new Promise(resolve => { resolveSecond = resolve; }));
    await act(async () => { starting = controller.startGenreMix({ kind: 'family', id: 'electronic' }); await flush(); });
    await act(async () => { controller.playTrack(track('SOURCE')); await flush(); });
    await act(async () => { resolveSecond({ ok: true, json: async () => ({ tracks: [track('STALE')], exhausted: true, next_cursor: null }) }); await starting; await flush(); });
    expect(controller.currentTrack.id).toBe('SOURCE');
    expect(controller.isLoading).toBe(false);
  });

  it('reports an empty result and retries initial transport errors without installing the pass', async () => {
    await select('OLD');
    await act(async () => { controller.queueControls.enqueue(track('D')); await flush(); });
    authFetch.mockResolvedValueOnce({ ok: false, status: 503 });
    await act(async () => { await controller.startGenreMix({ kind: 'family', id: 'electronic' }); await flush(); });
    expect(controller.currentTrack.id).toBe('OLD');
    expect(controller.genreError).toEqual({ code: 'transport', retryable: true });
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ tracks: [track('A')], exhausted: true, next_cursor: null }) });
    await act(async () => { await controller.retryGenreMix(); await flush(); });
    expect(controller.currentTrack.id).toBe('A');
    expect(controller.upNextQueue.map(item => item.id)).toEqual(['D']);
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ tracks: [], exhausted: true, next_cursor: null }) });
    await act(async () => { await controller.startGenreMix({ kind: 'family', id: 'empty' }); await flush(); });
    expect(controller.genreError).toEqual({ code: 'empty', retryable: false });
    expect(controller.upNextQueue.map(item => item.id)).toEqual(['D']);
  });

  describe('v2 Wave sessions', () => {
    const page = (body, ids, cursor = 'page-1') => ({
      ok: true,
      json: async () => ({
        ...body,
        next_cursor: ids.length ? cursor : null,
        status: ids.length ? 'ready' : 'exhausted',
        tracks: ids.map(id => ({
          ...track(id),
          wave_trace: { source: body.vibe, anchor_id: 'seed' },
        })),
      }),
    });
    const respond = (ids, cursor) => authFetch.mockImplementationOnce(async (_, { body }) => page(body, ids, cursor));
    const start = async (vibe, artistId) => {
      let result;
      await act(async () => { result = await controller.startWave({ vibe, artistId }); await flush(); });
      return result;
    };
    const next = async () => {
      await act(async () => { await controller.fetchNextTrack(); await flush(); });
    };
    const bodies = () => authFetch.mock.calls.map(([, options]) => options.body);
    const queue = () => controller.upNextQueue.map(t => t.id);
    const finish = async () => {
      await act(async () => {
        mockPlayer.emit({ nativeEvent: 'finish', playing: false, didJustFinish: true, currentTime: 100 });
        await flush();
      });
    };

    test.each(['wave', 'favorites', 'artist', 'other', 'discoveries', 'vault', 'recent'])(
      '%s keeps the same cursor chain and feedback across thirty songs',
      async vibe => {
        await select('Days');
        const artist = vibe === 'artist' ? 'vacations-id' : null;
        for (let p = 0; p < 5; p++) {
          respond(Array.from({ length: 8 }, (_, i) => String(8 * p + i)), 'page-' + (p + 1));
        }
        expect(await start(vibe, artist)).toBe(true);
        expect(queue()).toHaveLength(7);
        await progress(0.1);
        await act(async () => { await controller.handleToggleLike(controller.currentTrack, false); });
        await finish();
        await next();
        for (let i = 2; i < 30; i++) {
          expect(controller.currentTrack.id).toBe(String(i));
          if (i < 29) await finish();
        }
        const requests = bodies();
        expect(requests).toHaveLength(5);
        expect(new Set(requests.map(b => b.request_id)).size).toBe(5);
        requests.forEach((body, i) => {
          expect(body).toMatchObject({
            session_id: requests[0].session_id, vibe, artist_id: artist,
            cursor: i ? 'page-' + i : null, limit: 8,
          });
        });
        expect(requests[0].current_id).toBe('Days');
        expect(requests[1].queued_ids).toEqual(['6', '7']);
        expect(requests[1].events.slice(0, 3).map(e => [e.track_id, e.kind])).toEqual([
          ['0', 'like'], ['0', 'finish'], ['1', 'skip'],
        ]);
        expect(authFetch.mock.calls.every(([url]) => url === '/api/wave/v2/page')).toBe(true);
        expect(selectLocalWaveTracks).not.toHaveBeenCalled();
      },
    );

    test.each(['page', 'ticket'])('manual copies survive a v2 opening during the %s', async phase => {
      await select('previous');
      let pending, release;
      if (phase === 'page') {
        authFetch.mockImplementationOnce((_, { body }) => new Promise(resolve => {
          release = () => resolve(page(body, ['A', 'B', 'C', 'copy']));
        }));
      } else {
        respond(['A', 'B', 'C', 'copy']);
        const ticket = holdNextTicket();
        release = () => ticket.release();
      }
      await act(async () => { pending = controller.startWave({ vibe: 'favorites' }); await flush(); });
      let keys;
      await act(async () => {
        keys = [controller.queueControls.enqueue(track('copy')), controller.queueControls.enqueue(track('copy'))];
        await flush();
      });
      await advance(1000);
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
      if (phase === 'ticket') await act(async () => { nativeCommand('pause'); });
      await act(async () => { release(); expect(await pending).toBe(true); await flush(); });
      expect(controller.currentTrack.id).toBe('A');
      expect(queue()).toEqual(['copy', 'copy', 'B', 'C']);
      expect(controller.upNextQueue.slice(0, 2).map(queueKey)).toEqual(keys);
      expect(controller.currentPlayback.intent).toBe(phase === 'ticket' ? 'pause' : 'play');
      expect(saveWaveQueue.mock.lastCall[1].vibe.events).toEqual([]);
      expect(authFetch).toHaveBeenCalledTimes(1);
    });

    test('a v2 opening is attributed to Wave and paused or repeated playback never fabricates skip', async () => {
      respond(['A', 'B', 'C', 'D']);
      respond([], null);
      await start('recent');
      await progress(0.1);
      await act(async () => { controller.togglePlayPause(); await flush(); });
      expect(controller.currentPlayback.intent).toBe('pause');
      await act(async () => {
        await controller.togglePlayPause();
        controller.queueControls.cycleRepeatMode();
        controller.queueControls.cycleRepeatMode();
      });
      await finish();
      expect(controller.currentTrack.id).toBe('A');
      expect(recordOutcome).toHaveBeenCalledWith(mockSession, expect.objectContaining({
        context: 'wave', waveSearchId: expect.any(String), waveOpening: true, outcome: 'finish',
      }));
      expect(authFetch).toHaveBeenCalledTimes(1);
      await act(async () => { controller.queueControls.cycleRepeatMode(); });
      await progress(0.1);
      await finish();
      expect(controller.currentTrack.id).toBe('B');
      expect(bodies()[1].events.map(e => e.kind)).toEqual(['finish', 'finish']);
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
    });

    test('terminal playback errors select only local session audio without reporting skips', async () => {
      respond(['A', 'B', 'C', 'D']);
      await start('vault');
      await progress(0.1);
      mockReadPlayableIds.mockResolvedValue(new Set(['B']));
      mockAcquirePlayable.mockImplementation(async (_, id) => id === 'B' ? { uri: 'file:///B', release() {} } : null);
      await act(async () => {
        mockCoordinator._terminateWithError(new PlaybackError('fixture', { type: 'play_error' }));
        await flush();
      });
      expect(controller.currentTrack.id).toBe('B');
      expect(recordOutcome).not.toHaveBeenCalled();
      expect(saveWaveQueue.mock.lastCall[1].vibe.events).toEqual([]);
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
    });

    test('a failed opening ticket uses a verified song from that page, without a legacy Wave timer', async () => {
      respond(['A', 'B', 'C', 'D', 'E']);
      mockReadPlayableIds.mockResolvedValue(new Set(['C']));
      mockAcquirePlayable.mockImplementation(async (_, id) => id === 'C' ? { uri: 'file:///C', release() {} } : null);
      const ticket = holdNextTicket();
      let pending;
      await act(async () => { pending = controller.startWave({ vibe: 'discoveries' }); await flush(); });
      await advance(1000);
      expect(authFetch).toHaveBeenCalledTimes(1);
      expect(controller.currentTrack.id).toBe('A');
      await act(async () => { ticket.fail(); expect(await pending).toBe(true); await flush(); });
      expect(controller.currentPlayback).toMatchObject({ trackId: 'C', source: 'local', error: null });
      expect(queue()).toEqual(['B', 'D', 'E']);
      expect(saveWaveQueue.mock.lastCall[1].vibe.events).toEqual([]);
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
      expect(authFetch).toHaveBeenCalledTimes(1);
    });

    test('a failed v2 switch leaves the previous queue resumable without playing the failed ticket', async () => {
      respond(['A', 'B', 'C', 'D']);
      await start('recent');
      const before = saveWaveQueue.mock.lastCall[1].vibe.session_id;
      const ticket = holdNextTicket();
      mockReadPlayableIds.mockResolvedValue(new Set());
      respond(['other', 'other-2']);
      let pending;
      await act(async () => { pending = controller.startWave({ vibe: 'other' }); await flush(); });
      await act(async () => { ticket.fail(); expect(await pending).toEqual({ error: 'unavailable' }); await flush(); });
      expect(controller.currentTrack.id).toBe('A');
      expect(queue()).toEqual(['B', 'C', 'D']);
      expect(saveWaveQueue.mock.lastCall[1].vibe.session_id).toBe(before);
      await act(async () => { await controller.togglePlayPause(); await flush(); });
      expect(controller.currentPlayback).toMatchObject({ trackId: 'A', intent: 'play' });
      expect(authFetch).toHaveBeenCalledTimes(2);
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
    });

    test('a page survives manual edits, skip and pause, without attributing inserted copies', async () => {
      respond(['A', 'B', 'C', 'D']);
      let release;
      authFetch.mockImplementationOnce((_, { body }) => new Promise(resolve => {
        release = () => resolve(page(body, ['manual', 'E', 'F', 'G'], 'page-2'));
      }));
      respond([], null);
      expect(await start('other')).toBe(true);
      await next();
      expect(bodies()).toHaveLength(2);
      await act(async () => {
        controller.queueControls.enqueue(track('manual'), 'next');
        controller.queueControls.enqueue(track('manual'), 'next');
      });
      await next();
      await act(async () => { await controller.handleToggleLike(controller.currentTrack, false); });
      await act(async () => { controller.togglePlayPause(); release(); await flush(); });
      expect(controller.currentPlayback.intent).toBe('pause');
      expect(controller.currentTrack.id).toBe('manual');
      expect(queue()).toEqual(['manual', 'C', 'D', 'E', 'F', 'G']);
      await next();
      await next();
      await next();
      await next();
      expect(bodies()[2].events.map(e => e.track_id)).toEqual(['B', 'C', 'D']);
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
    });

    test('a late append respects manual moves and removals while the next ticket is installing', async () => {
      respond(['A', 'B', 'C', 'D']);
      let deliver;
      authFetch.mockImplementationOnce((_, { body }) => new Promise(resolve => {
        deliver = () => resolve(page(body, ['E', 'F', 'G'], 'page-2'));
      }));
      expect(await start('recent')).toBe(true);
      const ticket = holdNextTicket();
      let advancing;
      await act(async () => { advancing = controller.fetchNextTrack(); await flush(); });
      expect(controller.currentTrack.id).toBe('B');
      const [c, d] = controller.upNextQueue.map(queueKey);
      await act(async () => {
        controller.queueControls.move(d, c);
        controller.queueControls.enqueue(track('manual'), 'last');
        controller.queueControls.remove(c);
        deliver();
        await flush();
      });
      expect(queue()).toEqual(['D', 'manual', 'E', 'F', 'G']);
      expect(queueKey(controller.upNextQueue[0])).toBe(d);
      await act(async () => { ticket.release(); await advancing; await flush(); });
      expect(controller.currentTrack.id).toBe('B');
      expect(queue()).toEqual(['D', 'manual', 'E', 'F', 'G']);
      expect(saveWaveQueue.mock.lastCall[1].vibe.removedIds).toContain('C');
      expect(authFetch).toHaveBeenCalledTimes(2);
    });

    test('a stale reply cannot move another vibe or drop duplicate manual additions', async () => {
      respond(['A', 'B', 'C', 'D']);
      let release;
      authFetch.mockImplementationOnce((_, { body }) => new Promise(resolve => {
        release = () => resolve(page(body, ['old'], 'old-cursor'));
      }));
      respond(['X', 'Y', 'Z', 'W'], 'new-cursor');
      await start('discoveries');
      await next();
      let keys;
      await act(async () => {
        keys = [controller.queueControls.enqueue(track('manual')), controller.queueControls.enqueue(track('manual'))];
      });
      expect(await start('other')).toBe(true);
      await act(async () => { release(); await flush(); });
      expect(controller.currentTrack.id).toBe('X');
      expect(queue()).toEqual(['manual', 'manual', 'Y', 'Z', 'W']);
      expect(controller.upNextQueue.slice(0, 2).map(queueKey)).toEqual(keys);
      expect(saveWaveQueue.mock.lastCall[1].vibe).toMatchObject({ cursor: 'new-cursor', vibe: 'other' });
      expect(bodies()[2].queued_ids).toEqual(['manual']);
    });

    test('discovery exclusions are capped on the wire and rechecked in full after edits', async () => {
      await select('history');
      await select('now');
      const known = new Set(Array.from({ length: 550 }, (_, i) => 'known-' + i));
      readVibeExclusions.mockResolvedValue(known);
      respond(['known-549', 'A', 'B', 'C', 'D', 'E']);
      respond(['F', 'G', 'H'], 'page-2');
      expect(await start('discoveries')).toBe(true);
      expect(controller.currentTrack.id).toBe('A');
      expect(bodies()[0].exclude_ids).toHaveLength(512);
      expect(bodies()[0].exclude_ids).toContain('history');
      expect(bodies()[0].current_id).toBe('now');
      await act(async () => { controller.queueControls.remove(queueKey(controller.upNextQueue[1])); });
      await next();
      expect(bodies()[1].exclude_ids).toContain('C');
      expect(queue()).toEqual(['D', 'E', 'F', 'G', 'H']);
      expect(readVibeExclusions).toHaveBeenCalledTimes(2);
      expect(readVibeExclusions).toHaveBeenLastCalledWith(mockSession, true);
    });

    test.each([409, 410])('a terminal %s keeps the buffer and stops refills', async status => {
      const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        respond(['A', 'B', 'C', 'D']);
        authFetch.mockResolvedValueOnce({ ok: false, status });
        await start('vault');
        await next();
        expect(queue()).toEqual(['C', 'D']);
        await finish();
        await finish();
        await finish();
        await advance(60000);
        expect(controller.currentPlayback.intent).toBe('pause');
        expect(authFetch).toHaveBeenCalledTimes(2);
        expect(selectLocalWaveTracks).not.toHaveBeenCalled();
      } finally {
        warning.mockRestore();
      }
    });

    test('a pending legacy opening timer cannot steal playback while v2 is starting', async () => {
      authFetch.mockResolvedValueOnce({ ok: true, json: async () => [track('legacy')] });
      await act(async () => { await controller.startWave(); await flush(); });
      const before = selectLocalWaveTracks.mock.calls.length;
      let pending, release;
      authFetch.mockImplementationOnce((_, { body }) => new Promise(resolve => {
        release = () => resolve(page(body, ['A', 'B', 'C', 'D']));
      }));
      await act(async () => { pending = controller.startWave({ vibe: 'recent' }); await flush(); });
      await advance(1000);
      expect(selectLocalWaveTracks).toHaveBeenCalledTimes(before);
      expect(controller.currentTrack.id).toBe('legacy');
      await act(async () => { release(); expect(await pending).toBe(true); await flush(); });
      expect(controller.currentTrack.id).toBe('A');
      expect(queue()).toEqual(['B', 'C', 'D']);
    });

    test('retry after a lost reply replays the original body, keeping later events for the following page', async () => {
      const warning = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        respond(['A', 'B', 'C', 'D']);
        authFetch.mockResolvedValueOnce({ ok: false, status: 503 });
        respond(['E', 'F', 'G'], 'page-2');
        respond([], null);
        await start('vault');
        await next();
        const lost = JSON.parse(JSON.stringify(bodies()[1]));
        expect(saveWaveQueue.mock.lastCall[1].vibe.pending).toEqual(lost);
        await next();
        await advance(30000);
        expect(bodies()[2]).toEqual(lost);
        await next();
        await next();
        expect(bodies()[3].cursor).toBe('page-2');
        expect(bodies()[3].events.map(e => e.track_id)).toEqual(['B', 'C', 'D']);
        await next();
        await next();
        await finish();
        expect(controller.currentPlayback.intent).toBe('pause');
        expect(authFetch).toHaveBeenCalledTimes(4);
        expect(selectLocalWaveTracks).not.toHaveBeenCalled();
      } finally {
        warning.mockRestore();
      }
    });

    test('restoring a paused Wave waits for Play and resends a persisted request with the same id', async () => {
      respond(['A', 'B', 'C', 'D']);
      authFetch.mockImplementationOnce(() => new Promise(() => {}));
      await start('favorites');
      await next();
      const saved = JSON.parse(JSON.stringify(saveWaveQueue.mock.lastCall[1]));
      expect(saved.vibe.pending).toEqual(bodies()[1]);
      await act(async () => { renderer.unmount(); await flush(); });
      readWaveQueue.mockResolvedValueOnce(saved);
      respond(['E', 'F', 'G'], 'page-2');
      await act(async () => { renderer = TestRenderer.create(<Harness />); await flush(); });
      await act(async () => { expect(await controller.restoreSavedWave(mockSession, saved.current)).toBe(true); });
      expect(controller.currentTrack.id).toBe('B');
      expect(queue()).toEqual(['C', 'D']);
      expect(authFetch).toHaveBeenCalledTimes(2);
      await act(async () => { await controller.togglePlayPause(); await flush(); });
      expect(bodies()[2]).toEqual(bodies()[1]);
      expect(queue()).toEqual(['C', 'D', 'E', 'F', 'G']);
      expect(saveWaveQueue.mock.lastCall[1].vibe.pending).toBeNull();
    });

    test('offline uses only a playable occurrence from the active queue, keeping unplayable manual copies', async () => {
      respond(['A', 'B', 'C', 'D']);
      await start('recent');
      await act(async () => { controller.queueControls.enqueue(track('manual'), 'next'); });
      mockCurrentNetworkPolicy = { isConnected: false };
      mockReadPlayableIds.mockResolvedValue(new Set(['C']));
      mockAcquirePlayable.mockImplementation(async (_, id) => id === 'C' ? { uri: 'file:///C', release() {} } : null);
      await next();
      expect(controller.currentTrack.id).toBe('C');
      expect(queue()).toEqual(['manual', 'B', 'D']);
      await next();
      expect(controller.currentPlayback.intent).toBe('pause');
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
      expect(authFetch).toHaveBeenCalledTimes(1);
      expect(await start('vault')).toEqual({ error: 'offline' });
      expect(queue()).toEqual(['manual', 'B', 'D']);
    });

    test('a failed or superseded explicit start never launches a different source', async () => {
      await select('old');
      authFetch.mockResolvedValueOnce({ ok: false, status: 404 });
      expect(await start('artist', 'artist-id')).toEqual({ error: 'unsupported' });
      respond([]);
      expect(await start('favorites')).toEqual({ error: 'exhausted' });
      expect(controller.currentTrack.id).toBe('old');
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
      let release, pending;
      authFetch.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve({ ok: false, status: 405 });
      }));
      await act(async () => { pending = controller.startWave({ vibe: 'wave' }); await flush(); });
      respond(['X', 'Y', 'Z', 'W']);
      expect(await start('other')).toBe(true);
      await act(async () => { release(); expect(await pending).toBe(false); await flush(); });
      expect(controller.currentTrack.id).toBe('X');
      expect(selectLocalWaveTracks).not.toHaveBeenCalled();
      expect(authFetch).toHaveBeenCalledTimes(4);
    });

    test('the plain Wave alone falls back on older servers', async () => {
      authFetch.mockResolvedValueOnce({ ok: false, status: 405 });
      authFetch.mockResolvedValueOnce({ ok: true, json: async () => [track('legacy')] });
      expect(await start('wave')).toBe(true);
      expect(controller.currentTrack.id).toBe('legacy');
      expect(authFetch.mock.calls[1][0]).toContain('/api/wave/queue?');
    });
  });
});
