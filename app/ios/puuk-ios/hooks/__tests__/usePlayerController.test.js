import React from 'react';
import { DeviceEventEmitter } from 'react-native';
import { getNetworkStateAsync } from 'expo-network';
import { getNetworkPolicy } from '../../utils/networkPolicy';
import TestRenderer, { act } from 'react-test-renderer';
import usePlayerController, { normalizeTrackDto } from '../usePlayerController';
import defaultPlaybackCoordinator from '../../utils/playbackCoordinator';
import { authFetch } from '../../shared/api/api';
import { getSettings, updateSetting } from '../../shared/storage/settings';
import { recordPlayStart } from '../../shared/api/artists';
import { setLocalRating } from '../../offline/outbox/runtime';
import { readMediaKey } from '../../offline';
import { notifyOfflineIndex } from '../../offline/session';
import { readWaveQueue, saveWaveQueue, selectLocalWaveTracks } from '../../offline/wave';
import { nativeEQ } from '../../features/equalizer/equalizer';
import { queueKey } from '../../utils/queueIdentity';

jest.mock('../../features/equalizer/equalizer', () => ({
  nativeEQ: {
    bind: jest.fn(), unbind: jest.fn(), setReverb: jest.fn(), configureReverb: jest.fn(),
    addListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));

const mockSession = { owner: { userId: 1, origin: 'https://puuk.app' }, activationId: 'a', generation: 1 };
const mockOfflineListeners = new Set();
const mockOfflineRatings = new Map();
jest.mock('../../offline/session', () => ({
  getOfflineSession: () => mockSession,
  createOfflineId: () => 'playback-test',
  isOfflineSessionCurrent: (session) => session === mockSession,
  notifyOfflineIndex: (event) => mockOfflineListeners.forEach((callback) => callback(event)),
  subscribeOfflineIndex: (callback) => {
    mockOfflineListeners.add(callback);
    return () => mockOfflineListeners.delete(callback);
  },
}));
jest.mock('../../offline/wave', () => ({
  LOCAL_WAVE_BATCH_SIZE: 12,
  readWaveQueue: jest.fn(async () => null),
  saveWaveQueue: jest.fn(async () => true),
  selectLocalWaveTracks: jest.fn(),
  setWavePlaybackMode: jest.fn(),
  waveTrackDuration: track => track.duration || 0,
}));
jest.mock('../../offline', () => ({
  ...jest.requireActual('../../offline'),
  readMediaKey: jest.fn(async () => null),
}));
const isWaveStart = (url) => url.includes('/api/wave/queue') && !url.includes('current_track_id=');
jest.mock('../../offline/outbox/runtime', () => {
  const { overlayFavoriteIds, overlayDislikeIds } = jest.requireActual('../../offline/outbox/runtime');
  return {
    startOutboxSync: () => () => {},
    getRatingOverlay: jest.fn(async () => [...mockOfflineRatings.values()]),
    getLocalDislikeIds: async () => overlayDislikeIds([], mockOfflineRatings.values()),
    overlayFavoriteIds,
    overlayDislikeIds,
    setLocalRating: jest.fn(),
    recordStarted: jest.fn(async () => {}),
    recordOutcome: jest.fn(async () => {}),
  };
});

const mockCoordinatorListeners = new Set();
const mockAuthListeners = new Set();
let mockAudioStatus;

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(async () => ({ isConnected: true, type: 'WIFI' })),
  addNetworkStateListener: jest.fn(() => ({ remove() {} })),
}));

jest.mock('../playbackStatus', () => ({
  usePlaybackState: () => mockAudioStatus,
  getPlaybackSnapshot: () => mockAudioStatus,
}));

// Mock dependencies
jest.mock('../../utils/playbackCoordinator', () => {
  return {
    __esModule: true,
    default: {
      play: jest
        .fn()
        .mockResolvedValue({ isLocal: false, uri: 'mock://stream' }),
      updateQueue: jest.fn(),
      cancelCurrent: jest.fn((reason, player) => player?.pause()),
      canAdvanceAfterFailure: jest.fn(() => true),
      handleNativeStatus: jest.fn(() => ({ accepted: false })),
      retryCurrent: jest.fn().mockResolvedValue({ uri: 'mock://retry' }),
      setIntent: jest.fn((player, { type, positionSeconds }) => {
        if (type === 'pause') player.pause();
        if (type === 'play') player.play();
        if (type === 'seek') player.seekTo(positionSeconds);
        return Promise.resolve();
      }),
      handleBufferingStatus: jest.fn(),
      subscribe: jest.fn((listener) => {
        mockCoordinatorListeners.add(listener);
        listener({
          networkStatus: 'good',
          nextTrackStatus: 'idle',
          networkError: null,
          isBufferingSlow: false,
        });
        return () => mockCoordinatorListeners.delete(listener);
      }),
      getState: jest.fn(() => ({
        networkStatus: 'good',
        nextTrackStatus: 'idle',
        networkError: null,
        isBufferingSlow: false,
      })),
    },
  };
});

const mockPlayerInstance = {
  setPlaybackRate: jest.fn(),
  replace: jest.fn(),
  play: jest.fn(),
  pause: jest.fn(),
  seekTo: jest.fn(),
  setActiveForLockScreen: jest.fn(),
  setFavoriteState: jest.fn(),
  setFavoritePending: jest.fn(),
  addListener: jest.fn(() => ({ remove: jest.fn() })),
};

jest.mock('expo-audio', () => ({
  useAudioPlayer: jest.fn(() => mockPlayerInstance),
  setAudioModeAsync: jest.fn().mockResolvedValue(undefined),
  preload: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  getAuthSessionGeneration: () => 0,
  authFetch: jest.fn(),
  getAuthHeaders: jest
    .fn()
    .mockResolvedValue({ Authorization: 'Bearer mock_token' }),
  getCachedAuthHeaders: jest.fn(() => ({ Authorization: 'Bearer mock_token' })),
  getCachedAuthToken: jest.fn(() => 'mock_token'),
  getCachedUser: jest.fn(() => ({ id: 1, username: 'tester' })),
  getSavedUser: jest.fn().mockResolvedValue({ id: 1, username: 'tester' }),
  addAuthListener: jest.fn((cb) => {
    mockAuthListeners.add(cb);
    return () => mockAuthListeners.delete(cb);
  }),
  isRetryableStatus: (status) =>
    status === 408 ||
    status === 429 ||
    (typeof status === 'number' && status >= 500 && status <= 599),
  isNetworkError: (err) => {
    if (!err) return false;
    const msg = (err.message || '').toLowerCase();
    return (
      msg.includes('network') ||
      msg.includes('timeout') ||
      msg.includes('failed to fetch')
    );
  },
  ApiError: class ApiError extends Error {
    constructor(
      message,
      { type = 'unknown', status = null, code = null } = {},
    ) {
      super(message);
      this.name = 'ApiError';
      this.type = type;
      this.status = status;
      this.code = code;
    }
  },
}));

jest.mock('../../shared/api/artists', () => ({
  recordPlayStart: jest.fn().mockResolvedValue({ status: 'recorded' }),
}));

jest.mock('../../shared/media/CoverImage', () => ({
  resolveCoverUri: jest.fn((uri) => uri),
}));

describe('usePlayerController', () => {
  let controller;
  let setTracksMock;

  function HookHarness() {
    setTracksMock = jest.fn();
    controller = usePlayerController({ setTracks: setTracksMock });
    return null;
  }

  let renderer;

  beforeEach(async () => {
    jest.clearAllMocks();
    mockOfflineRatings.clear();
    getNetworkStateAsync.mockResolvedValue({ isConnected: true, type: 'WIFI' });
    await getNetworkPolicy();
    readWaveQueue.mockResolvedValue(null);
    selectLocalWaveTracks.mockResolvedValue({ tracks: [], reserveIds: new Set() });
    setLocalRating.mockImplementation(async (session, track, rating) => {
      const trackId = String(track.id);
      const revision = (mockOfflineRatings.get(trackId)?.revision || 0) + 1;
      const entry = { trackId, track, rating, state: 'pending', revision, operationId: `${trackId}-${revision}` };
      mockOfflineRatings.set(trackId, entry);
      notifyOfflineIndex({ type: 'rating', session, entry });
      return entry;
    });
    mockAudioStatus = {
      playing: false,
      currentTime: 0,
      duration: 100,
      isBuffering: false,
      didJustFinish: false,
    };
    authFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => [],
    });

    await act(async () => {
      renderer = TestRenderer.create(<HookHarness />);
    });
  });

  afterEach(async () => {
    await act(async () => {
      renderer?.unmount();
    });
  });

  test('audio position updates preserve queue controls until a queue setting changes', async () => {
    const controls = controller.queueControls;
    mockAudioStatus = { ...mockAudioStatus, currentTime: 0.1 };
    await act(async () => { renderer.update(<HookHarness />); });
    expect(controller.currentTime).toBe(0.1);
    expect(controller.queueControls).toBe(controls);
    await act(async () => { controller.queueControls.cycleRepeatMode(); });
    expect(controller.queueControls).not.toBe(controls);
    expect(controller.queueControls.repeatMode).not.toBe(controls.repeatMode);
  });

  test('speed changes live, survives pause and resets for another track', async () => {
    expect(controller.playbackRate).toBe(1);
    expect(mockPlayerInstance.shouldCorrectPitch).toBe(false);
    await act(async () => controller.changePlaybackRate(0.85));
    expect(controller.playbackRate).toBe(0.85);
    expect(mockPlayerInstance.setPlaybackRate).toHaveBeenLastCalledWith(0.85);
    expect(mockPlayerInstance.play).not.toHaveBeenCalled();
    expect(mockPlayerInstance.replace).not.toHaveBeenCalled();
    await act(async () => controller.playTrack({ id: 101, title: 'First' }));
    await act(async () => controller.togglePlayPause());
    expect(controller.playbackRate).toBe(0.85);
    await act(async () => controller.playTrack({ id: 101, title: 'First' }));
    expect(controller.playbackRate).toBe(0.85);
    await act(async () => controller.playTrack({ id: 102, title: 'Next' }));
    expect(controller.playbackRate).toBe(1);
    expect(mockPlayerInstance.setPlaybackRate).toHaveBeenLastCalledWith(1);
    expect(mockPlayerInstance.shouldCorrectPitch).toBe(false);
  });

  test('reverb previews independently, commits once and resets on track change', async () => {
    await act(async () => controller.playTrack({ id: 101 }));
    expect(controller.reverbControl.mix).toBe(0);
    nativeEQ.setReverb.mockClear();
    const beforePreview = controller;
    await act(async () => controller.reverbControl.onChange(37.1, { commit: false }));
    expect(controller).toBe(beforePreview);
    expect(nativeEQ.setReverb).toHaveBeenLastCalledWith(37);
    await act(async () => controller.reverbControl.onChange(37));
    expect(controller.reverbControl.mix).toBe(37);
    expect(nativeEQ.setReverb).toHaveBeenCalledTimes(1);
    await act(async () => controller.changePlaybackRate(0.85));
    await act(async () => controller.togglePlayPause());
    await act(async () => controller.playTrack({ id: 101 }));
    expect(controller.reverbControl.mix).toBe(37);
    await act(async () => controller.reverbControl.onChange(80, { commit: false }));
    await act(async () => controller.playTrack({ id: 102 }));
    expect(nativeEQ.setReverb).toHaveBeenLastCalledWith(0);
    expect(controller.reverbControl.mix).toBe(0);
  });

  test('room settings restore after startup, preview live, and persist independently of track mix', async () => {
    const defaults = { roomSize: 50, decayTenths: 9, brightness: 50, preDelayMs: 0 };
    const custom = { roomSize: 72, decayTenths: 13, brightness: 25, preDelayMs: 19 };
    expect(controller.reverbControl.settings).toEqual(defaults);
    expect(nativeEQ.configureReverb).toHaveBeenCalledWith(50, 9, 50, 0);
    try {
      await act(async () => updateSetting('reverbSettings', { roomSize: -1, brightness: 'bad', decayTenths: 88, preDelayMs: 160 }));
      expect(nativeEQ.configureReverb).toHaveBeenLastCalledWith(0, 40, 50, 120);
      expect(controller.reverbControl.settings).toEqual({ roomSize: 0, decayTenths: 40, brightness: 50, preDelayMs: 120 });
      await act(async () => controller.playTrack({ id: 101 }));
      await act(async () => controller.reverbControl.onChange(36));
      nativeEQ.configureReverb.mockClear();
      nativeEQ.setReverb.mockClear();
      const before = controller;
      await act(async () => controller.reverbControl.onSettingsChange(custom, { commit: false }));
      expect(controller).toBe(before);
      expect(nativeEQ.configureReverb).toHaveBeenCalledWith(72, 13, 25, 19);
      expect(getSettings().reverbSettings).not.toEqual(custom);
      await act(async () => controller.reverbControl.onSettingsChange(custom));
      expect(getSettings().reverbSettings).toEqual(custom);
      expect(nativeEQ.configureReverb).toHaveBeenCalledTimes(1);
      expect(nativeEQ.setReverb).not.toHaveBeenCalled();
      await act(async () => controller.playTrack({ id: 102 }));
      expect(controller.reverbControl.mix).toBe(0);
      expect(controller.reverbControl.settings).toEqual(custom);
      await act(async () => renderer.unmount());
      nativeEQ.configureReverb.mockClear();
      await act(async () => { renderer = TestRenderer.create(<HookHarness />); });
      expect(nativeEQ.configureReverb).toHaveBeenCalledWith(72, 13, 25, 19);
      expect(nativeEQ.setReverb).toHaveBeenLastCalledWith(0);
    } finally {
      await act(async () => updateSetting('reverbSettings', undefined));
    }
  });

  test('preview applies 0.005 steps immediately and commits without another native update', async () => {
    const beforePreview = controller;
    await act(async () => controller.changePlaybackRate(0.855, { commit: false }));
    expect(mockPlayerInstance.setPlaybackRate).toHaveBeenLastCalledWith(0.855);
    expect(controller).toBe(beforePreview);
    expect(controller.playbackRate).toBe(1);
    await act(async () => controller.changePlaybackRate(0.85500001, { commit: false }));
    expect(mockPlayerInstance.setPlaybackRate).toHaveBeenCalledTimes(1);
    await act(async () => controller.changePlaybackRate(0.855));
    expect(controller.playbackRate).toBe(0.855);
    expect(mockPlayerInstance.setPlaybackRate).toHaveBeenCalledTimes(1);
  });

  test('speed rejects invalid values and clamps to the supported UI range', async () => {
    await act(async () => controller.changePlaybackRate(NaN));
    expect(mockPlayerInstance.setPlaybackRate).not.toHaveBeenCalled();
    await act(async () => controller.changePlaybackRate(5));
    expect(controller.playbackRate).toBe(1.5);
    await act(async () => controller.changePlaybackRate(0));
    expect(controller.playbackRate).toBe(0.75);
  });

  test('initial state has default queue and network UX values', () => {
    expect(controller.currentTrack).toBeNull();
    expect(controller.upNextQueue).toEqual([]);
    expect(controller.networkStatus).toBe('good');
    expect(controller.nextTrackStatus).toBe('idle');
    expect(controller.networkError).toBeNull();
  });

  const queueIds = () => controller.upNextQueue.map((track) => track.id);
  const startQueue = async () => {
    await act(async () =>
      controller.playTrackList(
        [1, 2, 3, 4].map((id) => ({ id, title: `Track ${id}` })),
      ),
    );
  };

  test('feedback preserves projected rows and still seeds a new player and applies rating changes', async () => {
    const refresh = (extra) => act(async () => notifyOfflineIndex({
      type: 'ratings-refreshed', session: mockSession, unchangedPlayback: true,
      favoriteIds: ['1'], dislikes: [42], overlay: [], ...extra,
    }));
    await act(async () => controller.playTrackList([{ id: 1 }, { id: 2 }]));
    await refresh();
    expect(controller.currentTrack.is_liked).toBe(true);
    expect(controller.dislikeIds.has('42')).toBe(true);
    const { favoriteIds, getRowLike, dislikeIds, upNextQueue } = controller;
    await refresh();
    expect(controller.favoriteIds).toBe(favoriteIds);
    expect(controller.getRowLike).toBe(getRowLike);
    expect(controller.dislikeIds).toBe(dislikeIds);
    expect(controller.upNextQueue).toBe(upNextQueue);
    await refresh({ favoriteIds: ['2'], dislikes: [41] });
    expect(controller.currentTrack.is_liked).toBe(false);
    expect(controller.dislikeIds.has('41')).toBe(true);
    expect(controller.upNextQueue[0].is_liked).toBe(true);
    await refresh({ favoriteIds: ['2'], dislikes: [41], overlay: [
      { trackId: '2', state: 'pending', rating: 'neutral', revision: 1 },
    ] });
    expect(controller.upNextQueue[0].is_liked).toBe(false);
  });

  test('dislike clears a like without advancing a manual queue and can be removed', async () => {
    await act(async () => controller.playTrackList([
      { id: 1, is_liked: true }, { id: 2 },
    ]));
    await act(async () => controller.handleToggleDislike(controller.currentTrack));
    expect(controller.currentTrack.id).toBe(1);
    expect(controller.currentTrack.is_liked).toBe(false);
    expect(controller.dislikeIds.has('1')).toBe(true);
    expect(setLocalRating).toHaveBeenCalledWith(mockSession, expect.objectContaining({ id: 1 }), 'dislike');
    await act(async () => controller.handleToggleDislike(controller.currentTrack));
    expect(controller.dislikeIds.has('1')).toBe(false);
    expect(setLocalRating).toHaveBeenLastCalledWith(mockSession, expect.objectContaining({ id: 1 }), 'neutral');
  });

  test('failed dislike preserves the like and queue', async () => {
    await act(async () => controller.playTrackList([{ id: 1, is_liked: true }, { id: 2 }]));
    setLocalRating.mockRejectedValueOnce(new Error('SQLite unavailable'));
    await act(async () => controller.handleToggleDislike(controller.currentTrack));
    expect(controller.currentTrack.is_liked).toBe(true);
    expect(controller.dislikeIds.has('1')).toBe(false);
    expect(controller.dislikePending).toBe(false);
    expect(queueIds()).toEqual([2]);
  });

  test('advancing the queue resets an uncommitted speed preview', async () => {
    await startQueue();
    await act(async () => controller.changePlaybackRate(0.855, { commit: false }));
    await act(async () => { await controller.fetchNextTrack({ finished: true }); });
    expect(controller.currentTrack.id).toBe(2);
    expect(controller.playbackRate).toBe(1);
    expect(mockPlayerInstance.setPlaybackRate).toHaveBeenLastCalledWith(1);
  });

  test('next and queue selections retain the prepared tail of a large playlist', async () => {
    const tracks = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1 }));
    const last = tracks.at(-1);
    const readRating = jest.fn(() => true);
    Object.defineProperty(last, 'is_liked', { get: readRating, enumerable: true });
    await act(async () => controller.playTrackList(tracks));
    const lastKey = queueKey(controller.upNextQueue.at(-1));
    readRating.mockClear();

    await act(async () => controller.fetchNextTrack());
    expect(controller.currentTrack.id).toBe(2);
    const selected = controller.upNextQueue[1200];
    await act(async () => controller.playTrack(selected, { source: 'queue', queueIndex: 1200 }));
    expect(controller.currentTrack).toBe(selected);
    expect(controller.upNextQueue[0].id).toBe(selected.id + 1);
    expect(controller.upNextQueue.at(-1)).toBe(last);
    expect(queueKey(last)).toBe(lastKey);
    expect(readRating).not.toHaveBeenCalled();
  });

  test('current loudness, credits and unrelated edits leave a prepared queue intact', async () => {
    let finish;
    const response = new Promise(resolve => { finish = resolve; });
    authFetch.mockImplementation(url => url === '/api/tracks/0'
      ? response
      : Promise.resolve({ ok: true, json: async () => [] }));
    const upcoming = Array.from({ length: 1000 }, (_, index) => ({ id: index + 1 }));
    const readRating = jest.fn(() => true);
    Object.defineProperty(upcoming.at(-1), 'is_liked', { get: readRating, enumerable: true });
    await act(async () => controller.playTrackList([{ id: 0, loudness_status: 'pending' }, ...upcoming]));
    const { upNextQueue, history } = controller;
    readRating.mockClear();
    await act(async () => {
      finish({ ok: true, json: async () => ({
        id: 0, loudness_status: 'analyzed', normalization_gain_db: -6,
      }) });
    });
    expect(controller.currentTrack.normalization_gain_db).toBe(-6);
    await act(async () => {
      DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', {
        scope: 'track', track: { id: 0, artist: 'Updated' },
      });
      DeviceEventEmitter.emit('PUUK_TRACK_UPDATED', { id: 5000, title: 'Other' });
    });
    expect(controller.currentTrack.artist).toBe('Updated');
    expect(readRating).not.toHaveBeenCalled();
    expect(controller.upNextQueue).toBe(upNextQueue);
    expect(controller.history).toBe(history);
  });

  test('metadata edits preserve repeated song occurrences and queue keys', async () => {
    await act(async () => controller.playTrackList([0, 1, 2, 1].map((id, playlist_entry_id) => ({
      id, playlist_entry_id, loudness_status: 'analyzed',
    }))));
    const keys = controller.upNextQueue.map(queueKey);
    await act(async () => {
      DeviceEventEmitter.emit('PUUK_TRACK_UPDATED', { id: 1, title: 'Updated', playlist_entry_id: 99 });
    });
    expect(controller.upNextQueue.map(queueKey)).toEqual(keys);
    expect(controller.upNextQueue.map(t => t.playlist_entry_id)).toEqual([1, 2, 3]);
    expect(controller.upNextQueue.map(t => t.title)).toEqual(['Updated', undefined, 'Updated']);
  });

  test('manual queue ratings skip recommendation identity lookups when there are no recommendations', async () => {
    await act(async () => controller.playTrackList(Array.from({ length: 1001 }, (_, id) => ({ id }))));
    const lookup = jest.spyOn(require('../../utils/queueIdentity'), 'queueKey');
    try {
      await act(async () => notifyOfflineIndex({
        type: 'ratings-refreshed', session: mockSession, favoriteIds: ['0'], dislikes: [1], overlay: [],
      }));
      expect(controller.currentTrack.is_liked).toBe(true);
      expect(controller.upNextQueue[0].id).toBe(1);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
    }
  });

  test('background import restores upcoming gaps once and keeps manual entries and repeat order', async () => {
    const refreshed = [9, 2, 5, 8, 5, 7, 6].map((id, playlist_entry_id) => ({
      id, playlist_entry_id, loudness_status: 'analyzed',
    }));
    const added = [0, 2, 3, 5, 6].map(index => refreshed[index]);
    const imported = () => DeviceEventEmitter.emit('PUUK_PLAYLIST_POSITIONS_READY', { refreshed, added });
    await act(async () => controller.playTrackList([refreshed[1], refreshed[4]]));
    await act(async () => controller.queueControls.enqueue({ id: 42 }, 'next'));
    await act(async () => controller.queueControls.cycleRepeatMode());
    const first = controller.upNextQueue[0];
    const existing = controller.upNextQueue[1];
    const playing = controller.currentTrack;
    await act(async () => { imported(); });
    expect(queueIds()).toEqual([42, 5, 8, 5, 7, 6]);
    expect(controller.currentTrack).toBe(playing);
    expect(controller.upNextQueue[0]).toBe(first);
    expect(controller.upNextQueue[3]).toBe(existing);
    expect(queueKey(controller.upNextQueue[1])).not.toBe(queueKey(existing));
    const restored = controller.upNextQueue;
    await act(async () => { imported(); });
    expect(controller.upNextQueue).toBe(restored);
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(1);
    for (let i = 0; i <= restored.length; i++)
      await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe(2);
    expect(queueIds()).toEqual([42, 5, 8, 5, 7, 6]);
  });

  test('import does not revive removed anchors or change a shuffled queue', async () => {
    const refreshed = [0, 1, 2, 3].map(id => ({ id, playlist_entry_id: id }));
    const added = [refreshed[1]];
    const imported = () => DeviceEventEmitter.emit('PUUK_PLAYLIST_POSITIONS_READY', { refreshed, added });
    await act(async () => controller.playTrackList([refreshed[0], refreshed[2], refreshed[3]]));
    await act(async () => controller.queueControls.toggleShuffle());
    const shuffled = controller.upNextQueue;
    await act(async () => { imported(); });
    expect(controller.upNextQueue).toBe(shuffled);
    await act(async () => controller.queueControls.toggleShuffle());
    await act(async () => controller.queueControls.remove(queueKey(controller.upNextQueue[0])));
    await act(async () => { imported(); });
    expect(queueIds()).toEqual([3]);
  });

  test('one import batch reads playlist positions linearly even for many restored gaps', async () => {
    let reads = 0;
    const refreshed = Array.from({ length: 1000 }, (_, id) => ({
      id, loudness_status: 'analyzed',
      get playlist_entry_id() { reads++; return id; },
    }));
    const added = refreshed.filter(t => t.id % 5 === 1);
    await act(async () => controller.playTrackList(refreshed.filter(t => t.id % 5 !== 1)));
    reads = 0;
    await act(async () => {
      DeviceEventEmitter.emit('PUUK_PLAYLIST_POSITIONS_READY', { refreshed, added });
    });
    expect(queueIds()).toEqual(refreshed.slice(1).map(t => t.id));
    expect(reads).toBeLessThan(10 * refreshed.length);
  });

  test('queue edits address occurrences, update preloading and undo without restarting audio', async () => {
    await startQueue();
    await act(async () => controller.queueControls.enqueue({ id: 2 }, 'next'));
    expect(queueIds()).toEqual([2, 2, 3, 4]);
    const added = controller.upNextQueue[0];
    const original = controller.upNextQueue[1];
    expect(queueKey(added)).not.toBe(queueKey(original));
    const playbackCalls = defaultPlaybackCoordinator.play.mock.calls.length;
    await act(async () => controller.queueControls.remove(queueKey(added)));
    expect(queueIds()).toEqual([2, 3, 4]);
    expect(controller.queueControls.undoMessage).toBeTruthy();
    await act(async () => controller.queueControls.undo());
    expect(queueIds()).toEqual([2, 2, 3, 4]);
    await act(async () =>
      controller.queueControls.move(
        queueKey(original),
        queueKey(controller.upNextQueue[3]),
      ),
    );
    expect(queueIds()).toEqual([2, 3, 4, 2]);
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(
      playbackCalls,
    );
    expect(
      defaultPlaybackCoordinator.updateQueue.mock.calls
        .at(-1)[1]
        .map((track) => track.id),
    ).toEqual([2, 3, 4, 2]);
  });

  test('playing a queued occurrence next and undoing preserves its original place', async () => {
    await startQueue();
    const original = controller.upNextQueue.map(queueKey);
    const selected = controller.upNextQueue.at(-1);
    let copyKey;
    await act(async () => { copyKey = controller.queueControls.enqueue(selected, 'next'); });
    expect(queueIds()).toEqual([4, 2, 3, 4]);
    expect(copyKey).not.toBe(queueKey(selected));
    expect(controller.upNextQueue.map(queueKey)).toEqual([copyKey, ...original]);
    await act(async () => controller.queueControls.undoEnqueue(copyKey));
    expect(controller.upNextQueue.map(queueKey)).toEqual(original);
  });

  test('clear and undo leave the current song playing, and a new selection invalidates undo', async () => {
    await startQueue();
    await act(async () => controller.queueControls.clear());
    expect(queueIds()).toEqual([]);
    expect(controller.currentTrack.id).toBe(1);
    await act(async () => controller.queueControls.undo());
    expect(queueIds()).toEqual([2, 3, 4]);
    await act(async () => controller.queueControls.clear());
    await act(async () => controller.playTrack({ id: 99 }));
    await act(async () => controller.queueControls.undo());
    expect(controller.currentTrack.id).toBe(99);
    expect(queueIds()).toEqual([]);
  });

  test('shuffle restores unplayed order, including after metadata changes and additions', async () => {
    await startQueue();
    const random = jest.spyOn(Math, 'random').mockReturnValue(0);
    try {
      await act(async () => controller.queueControls.toggleShuffle());
      expect(queueIds()).toEqual([3, 4, 2]);
      expect(controller.queueControls.shuffleEnabled).toBe(true);
      await act(async () =>
        controller.handleToggleLike(controller.upNextQueue[0]),
      );
      await act(async () => controller.queueControls.enqueue({ id: 5 }));
      await act(async () => controller.queueControls.toggleShuffle());
      expect(queueIds()).toEqual([2, 3, 4, 5]);
      expect(controller.queueControls.shuffleEnabled).toBe(false);
    } finally {
      random.mockRestore();
    }
  });

  test('repeat all cycles the collection before asking for recommendations', async () => {
    await startQueue();
    await act(async () => controller.queueControls.cycleRepeatMode());
    for (let i = 0; i < 4; i++)
      await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe(1);
    expect(queueIds()).toEqual([2, 3, 4]);
    expect(
      authFetch.mock.calls.some(([url]) => url.includes('/api/wave/queue')),
    ).toBe(false);
  });

  test('repeat one replays on finish but manual Next still advances', async () => {
    await startQueue();
    await act(async () => {
      controller.queueControls.cycleRepeatMode();
      controller.queueControls.cycleRepeatMode();
    });
    expect(controller.queueControls.repeatMode).toBe('one');
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe(1);
    expect(queueIds()).toEqual([2, 3, 4]);
    expect(defaultPlaybackCoordinator.play.mock.calls.at(-1)[1].id).toBe(1);
    await act(async () => controller.fetchNextTrack());
    expect(controller.currentTrack.id).toBe(2);
  });

  test('autoplay off stops at the end without requesting a recommendation', async () => {
    await act(async () => controller.playTrackList([{ id: 1 }]));
    await act(async () => controller.queueControls.toggleAutoplay());
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(
      authFetch.mock.calls.some(([url]) => url.includes('/api/wave/queue')),
    ).toBe(false);
    expect(defaultPlaybackCoordinator.setIntent).toHaveBeenLastCalledWith(
      mockPlayerInstance,
      expect.objectContaining({ type: 'pause' }),
    );
  });

  test('editing the queue rejects a recommendation response already in flight', async () => {
    let resolveQueue;
    authFetch.mockImplementation(async (url) => {
      if (url.includes('/api/wave/queue'))
        return new Promise((resolve) => {
          resolveQueue = resolve;
        });
      return { ok: true, json: async () => ({}) };
    });
    await act(async () =>
      controller.playTrack({ id: 1 }, { source: 'search' }),
    );
    await act(async () => controller.queueControls.enqueue({ id: 2 }, 'next'));
    await act(async () =>
      resolveQueue({ ok: true, json: async () => [{ id: 99 }] }),
    );
    expect(queueIds()).toEqual([2]);
    await act(async () => controller.fetchNextTrack());
    expect(controller.currentTrack.id).toBe(2);
  });

  test.each([false, true])('startup indicator uses loaded status only without native identity (identity=%s)', async (identityAvailable) => {
    await act(async () => {
      await controller.playTrack({ id: 91, title: 'Track' });
      for (const listener of mockCoordinatorListeners) {
        listener({
          identityAvailable,
          current: { status: 'starting' },
          networkStatus: 'good',
          isBufferingSlow: false,
        });
      }
    });
    expect(controller.isStartingPlayback).toBe(true);

    mockAudioStatus = { ...mockAudioStatus, isLoaded: true, playing: true };
    await act(async () => renderer.update(<HookHarness />));
    expect(controller.isStartingPlayback).toBe(identityAvailable);

    mockAudioStatus = { ...mockAudioStatus, playing: false };
    await act(async () => renderer.update(<HookHarness />));
    expect(controller.isStartingPlayback).toBe(identityAvailable);

    if (identityAvailable) {
      await act(async () => {
        for (const listener of mockCoordinatorListeners) {
          listener({ identityAvailable, current: { status: 'playing' } });
        }
      });
      expect(controller.isStartingPlayback).toBe(false);
    }
  });

  const remoteFavorite = () => mockPlayerInstance.addListener.mock.calls
    .find(([name]) => name === 'toggleFavorite')[1];
  const selection = () => mockPlayerInstance.setFavoriteState.mock.calls.at(-1)[0];

  test('lock screen toggles the selected track and mirrors app changes', async () => {
    await act(async () => { controller.playTrackList([{ id: 41, is_liked: false }], 0); });
    const token = selection();
    expect(token).toBeTruthy();
    expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith(token, false, true);
    authFetch.mockClear();
    await act(async () => { await remoteFavorite()({ favoriteSelectionId: token }); });
    expect(setLocalRating).toHaveBeenCalledWith(mockSession, expect.objectContaining({ id: 41 }), 'like');
    expect(controller.currentTrack.is_liked).toBe(true);
    expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith(token, true, true);
    await act(async () => { await controller.handleToggleLike(controller.currentTrack); });
    expect(setLocalRating).toHaveBeenLastCalledWith(mockSession, expect.objectContaining({ id: 41 }), 'neutral');
    expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith(token, false, true);
  });

  test('lock screen ignores missing and obsolete selection tokens', async () => {
    await act(async () => { controller.playTrackList([{ id: 41, is_liked: false }, { id: 42, is_liked: false }], 0); });
    const oldToken = selection();
    await act(async () => { await controller.fetchNextTrack(); });
    authFetch.mockClear();
    await act(async () => {
      remoteFavorite()({ favoriteSelectionId: oldToken });
      remoteFavorite()({});
      remoteFavorite()();
    });
    expect(authFetch).not.toHaveBeenCalled();
    expect(controller.currentTrack.id).toBe(42);
    expect(controller.currentTrack.is_liked).toBe(false);
  });

  test('player heart reflects a like before SQLite commits and follows track switches', async () => {
    await act(async () => controller.playTrackList([{ id: 41 }, { id: 42, is_liked: false }]));
    let finish;
    const save = setLocalRating.getMockImplementation();
    setLocalRating.mockImplementationOnce(async (...args) => {
      await new Promise(resolve => { finish = resolve; });
      return save(...args);
    });
    let pending;
    await act(async () => {
      pending = controller.handleToggleLike(controller.currentTrack, controller.playerIsLiked);
    });
    expect(controller.playerIsLiked).toBe(true);
    expect(controller.currentTrack.is_liked).toBeFalsy();

    await act(async () => controller.handleToggleLike(controller.currentTrack, controller.playerIsLiked));
    expect(setLocalRating).toHaveBeenCalledTimes(1);
    await act(async () => controller.fetchNextTrack());
    expect(controller.currentTrack.id).toBe(42);
    expect(controller.playerIsLiked).toBe(false);
    await act(async () => { finish(); await pending; });
    expect(controller.playerIsLiked).toBe(false);
    await act(async () => controller.playTrack({ id: 41, is_liked: false }));
    expect(controller.playerIsLiked).toBe(true);
  });

  test('player heart removes a like immediately and restores it if SQLite fails', async () => {
    await act(async () => controller.playTrackList([{ id: 41, is_liked: true }]));
    let fail;
    setLocalRating.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    let pending;
    await act(async () => {
      pending = controller.handleToggleLike(controller.currentTrack, controller.playerIsLiked);
    });
    expect(controller.playerIsLiked).toBe(false);
    expect(setLocalRating).toHaveBeenCalledWith(mockSession, expect.objectContaining({ id: 41 }), 'neutral');
    await act(async () => { fail(new Error('SQLite unavailable')); await pending; });
    expect(controller.playerIsLiked).toBe(true);
  });

  test('a slow local commit keeps the command enabled and applies only after commit', async () => {
    await act(async () => controller.playTrackList([{ id: 41, is_liked: false }]));
    const token = selection();
    let finish;
    const save = setLocalRating.getMockImplementation();
    setLocalRating.mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => { finish = resolve; });
      return save(...args);
    });
    await act(async () => {
      remoteFavorite()({ favoriteSelectionId: token });
      remoteFavorite()({ favoriteSelectionId: token });
    });
    expect(setLocalRating).toHaveBeenCalledTimes(1);
    expect(controller.currentTrack.is_liked).toBe(false);
    expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith(token, false, true);
    expect(mockPlayerInstance.setFavoritePending).toHaveBeenLastCalledWith(token, true);
    await act(async () => { finish(); });
    expect(controller.currentTrack.is_liked).toBe(true);
    expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith(token, true, true);
    expect(mockPlayerInstance.setFavoritePending).toHaveBeenLastCalledWith(token, false);
  });

  test('an older binary disables the command while the local commit is pending', async () => {
    const setFavoritePending = mockPlayerInstance.setFavoritePending;
    delete mockPlayerInstance.setFavoritePending;
    try {
      await act(async () => controller.playTrackList([{ id: 41 }]));
      const token = selection();
      let finish;
      const save = setLocalRating.getMockImplementation();
      setLocalRating.mockImplementationOnce(async (...args) => {
        await new Promise((resolve) => { finish = resolve; });
        return save(...args);
      });
      await act(async () => { remoteFavorite()({ favoriteSelectionId: token }); });
      expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith(token, false, false);
      await act(async () => { finish(); });
      expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith(token, true, true);
    } finally {
      mockPlayerInstance.setFavoritePending = setFavoritePending;
    }
  });

  test('a pending rating overrides stale DTOs when switching tracks', async () => {
    await act(async () => controller.playTrackList([{ id: 41 }, { id: 42, is_liked: true }]));
    await act(async () => controller.handleToggleLike(controller.currentTrack));
    await act(async () => controller.fetchNextTrack());
    await act(async () => controller.playTrack({ id: 41, is_liked: false }));
    expect(controller.currentTrack.is_liked).toBe(true);
  });

  test('reselecting the same track gets a new token and rejects its earlier command', async () => {
    const track = { id: 41, is_liked: false };
    await act(async () => { controller.playTrackList([track], 0); });
    const oldToken = selection();
    await act(async () => { controller.playTrackList([track], 0); });
    expect(selection()).not.toBe(oldToken);
    authFetch.mockClear();
    await act(async () => { remoteFavorite()({ favoriteSelectionId: oldToken }); });
    expect(authFetch).not.toHaveBeenCalled();
  });

  test('failed local removal preserves the favorite and dismissal disables the command', async () => {
    await act(async () => { controller.playTrackList([{ id: 41, is_liked: true }], 0); });
    const token = selection();
    setLocalRating.mockRejectedValueOnce(new Error('SQLite unavailable'));
    await act(async () => { remoteFavorite()({ favoriteSelectionId: token }); });
    expect(controller.currentTrack.is_liked).toBe(true);
    expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith(token, true, true);
    await act(async () => { controller.dismissPlayer(); });
    expect(mockPlayerInstance.setFavoriteState).toHaveBeenLastCalledWith('', false, false);
  });

  test('a late local commit after unmount never touches the released player', async () => {
    await act(async () => { controller.playTrackList([{ id: 41, is_liked: false }], 0); });
    let finish;
    const save = setLocalRating.getMockImplementation();
    setLocalRating.mockImplementationOnce(async (...args) => {
      await new Promise((resolve) => { finish = resolve; });
      return save(...args);
    });
    await act(async () => { remoteFavorite()({ favoriteSelectionId: selection() }); });
    await act(async () => { renderer.unmount(); });
    mockPlayerInstance.setFavoriteState.mockClear();
    mockPlayerInstance.setFavoritePending.mockClear();
    setTracksMock.mockClear();
    await act(async () => { finish(); });
    expect(mockPlayerInstance.setFavoriteState).not.toHaveBeenCalled();
    expect(mockPlayerInstance.setFavoritePending).not.toHaveBeenCalled();
    expect(setTracksMock).not.toHaveBeenCalled();
  });

  test('credit event patches active and queued tracks without touching playback', async () => {
    const first = { id: 'credit-1', title: 'First', artist: 'Old', artists: [{ id: 'old', name: 'Old' }] };
    const second = { id: 'credit-2', title: 'Second', artist: 'Old' };
    await act(async () => { controller.playTrackList([first, second], 0); });
    defaultPlaybackCoordinator.play.mockClear();
    mockPlayerInstance.seekTo.mockClear();
    mockPlayerInstance.replace.mockClear();
    await act(async () => {
      DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'album', tracks: [
        { id: 'credit-1', artist: 'A, B', artists: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], artists_revision: 1 },
        { id: 'credit-2', artist: 'A, B', artists: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }], artists_revision: 1 },
      ] });
    });
    expect(controller.currentTrack.artist).toBe('A, B');
    expect(controller.upNextQueue[0].artist).toBe('A, B');
    expect(defaultPlaybackCoordinator.play).not.toHaveBeenCalled();
    expect(mockPlayerInstance.seekTo).not.toHaveBeenCalled();
    expect(mockPlayerInstance.replace).not.toHaveBeenCalled();
  });

  test('bulk event fetches affected queue metadata and preserves playback', async () => {
    await act(async () => { controller.playTrackList([{ id: 'bulk-a', title: 'A', artist: 'Old' }, { id: 'bulk-b', title: 'B', artist: 'Old' }], 0); });
    defaultPlaybackCoordinator.play.mockClear();
    mockPlayerInstance.seekTo.mockClear();
    authFetch.mockImplementation(async (url) => url.includes('credits_only=true') ? { ok: true, json: async () => ({ id: url.includes('bulk-a') ? 'bulk-a' : 'bulk-b', artist: 'New', artists: [{ id: 'n', name: 'New' }], artists_revision: 2 }) } : { ok: true, json: async () => [] });
    await act(async () => { DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: ['bulk-a', 'bulk-b', 'unrelated'] } }); });
    expect(controller.currentTrack.artist).toBe('New');
    expect(controller.upNextQueue[0].artist).toBe('New');
    expect(authFetch.mock.calls.filter(([url]) => url.includes('credits_only=true'))).toHaveLength(2);
    expect(defaultPlaybackCoordinator.play).not.toHaveBeenCalled();
    expect(mockPlayerInstance.seekTo).not.toHaveBeenCalled();
  });

  test('review: unrelated credit event must not discard pending bulk refresh', async () => {
    await act(async () => { controller.playTrackList([{ id: 'race-a', title: 'A', artist: 'Old' }], 0); });
    let resolveResponse;
    authFetch.mockImplementation((url) => url.includes('credits_only=true') ? new Promise(resolve => { resolveResponse = resolve; }) : Promise.resolve({ok: true, json: async () => []}));
    await act(async () => { DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: ['race-a'] } }); });
    expect(resolveResponse).toBeDefined();
    await act(async () => { DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'track', track: { id: 'race-b', artist: 'B' } }); });
    await act(async () => { resolveResponse({ok: true, json: async () => ({ id: 'race-a', artist: 'New', artists_revision: 2 })}); });
    expect(controller.currentTrack.artist).toBe('New');
  });

  test('review: bulk response from previous user must not update active metadata', async () => {
    await act(async () => { controller.playTrackList([{ id: 'auth-race', title: 'A', artist: 'Old' }], 0); });
    let resolveResponse;
    authFetch.mockImplementation((url) => url.includes('credits_only=true') ? new Promise(resolve => { resolveResponse = resolve; }) : Promise.resolve({ok: true, json: async () => []}));
    await act(async () => { DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: ['auth-race'] } }); });
    expect(resolveResponse).toBeDefined();
    await act(async () => { for (const listener of mockAuthListeners) listener({id: 2, username: 'other'}); });
    await act(async () => { resolveResponse({ok: true, json: async () => ({ id: 'auth-race', artist: 'Old User', artists_revision: 2 })}); });
    expect(controller.currentTrack.artist).toBe('Old');
  });

  test('review: newer event for same track supersedes bulk response', async () => {
    await act(async () => { controller.playTrackList([{id:'same-a', title:'A', artist:'Old'}], 0); });
    let resolveResponse;
    authFetch.mockImplementation((url) => url.includes('credits_only=true') ? new Promise(resolve => {resolveResponse=resolve;}) : Promise.resolve({ok:true,json:async()=>[]}));
    await act(async () => {DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED',{scope:'bulk',affected:{track_ids:['same-a']}});});
    await act(async () => {DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED',{scope:'track',track:{id:'same-a',artist:'Newest',artists_revision:3}});});
    await act(async () => {resolveResponse({ok:true,json:async()=>({id:'same-a',artist:'Older',artists_revision:2})});});
    expect(controller.currentTrack.artist).toBe('Newest');
  });

  test('disjoint bulks update current and queue independently', async () => {
    await act(async () => { controller.playTrackList([{ id: 'a', artist: 'Old' }, { id: 'b', artist: 'Old' }], 0); });
    const requests = {};
    authFetch.mockImplementation((url) => url.includes('credits_only=true') ? new Promise((resolve) => { requests[url.includes('/a?') ? 'a' : 'b'] = resolve; }) : Promise.resolve({ ok: true, json: async () => [] }));
    await act(async () => { DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: ['a', 'a'] } }); DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: ['b'] } }); });
    await act(async () => { requests.b({ ok: true, json: async () => ({ id: 'b', artist: 'New B' }) }); requests.a({ ok: true, json: async () => ({ id: 'a', artist: 'New A' }) }); });
    expect(controller.currentTrack.artist).toBe('New A');
    expect(controller.upNextQueue[0].artist).toBe('New B');
    expect(authFetch.mock.calls.filter(([url]) => url.includes('credits_only=true'))).toHaveLength(2);
  });

  test('bulk refresh limits concurrent requests and deduplicates IDs', async () => {
    const tracks = Array.from({ length: 8 }, (_, i) => ({ id: `limit-${i}`, artist: 'Old' }));
    await act(async () => { controller.playTrackList(tracks, 0); });
    const pending = [];
    authFetch.mockImplementation((url) => url.includes('credits_only=true') ? new Promise((resolve) => pending.push({ url, resolve })) : Promise.resolve({ ok: true, json: async () => [] }));
    await act(async () => { DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: [...tracks.map((t) => t.id), tracks[0].id] } }); });
    expect(pending).toHaveLength(4);
    await act(async () => { pending[0].resolve({ ok: true, json: async () => ({ id: 'limit-0', artist: 'New' }) }); });
    expect(pending).toHaveLength(5);
    await act(async () => { for (let i = 1; i < pending.length; i += 1) pending[i].resolve({ ok: false }); });
  });

  test('credit requests retain the four-request bound across repeated users and queue replacement', async () => {
    const oldTracks = Array.from({ length: 4 }, (_, i) => ({ id: `old-${i}`, artist: 'Old' }));
    const newTracks = Array.from({ length: 6 }, (_, i) => ({ id: `new-${i}`, artist: 'Old', title: `Title ${i}` }));
    await act(async () => { controller.playTrackList(oldTracks, 0); });
    const requests = [];
    let outstanding = 0;
    let maximum = 0;
    authFetch.mockImplementation((url) => {
      if (!url.includes('credits_only=true')) return Promise.resolve({ ok: true, json: async () => [] });
      outstanding += 1;
      maximum = Math.max(maximum, outstanding);
      const id = decodeURIComponent(url.split('/api/tracks/')[1].split('?')[0]);
      return new Promise((resolve) => requests.push({ finish(artist) {
        outstanding -= 1;
        resolve({ ok: true, json: async () => ({ id, artist, title: 'Do not overwrite' }) });
      } }));
    });
    const emitBulk = (tracks) => DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: tracks.map((track) => track.id) } });
    await act(async () => { emitBulk(oldTracks); });
    await act(async () => { mockAuthListeners.forEach((fn) => fn({ id: 2 })); emitBulk(oldTracks); });
    await act(async () => { mockAuthListeners.forEach((fn) => fn({ id: 3 })); controller.playTrackList(newTracks, 0); });
    mockAudioStatus.currentTime = 27;
    await act(async () => { renderer.update(<HookHarness />); emitBulk(newTracks); });
    expect(requests).toHaveLength(4);
    const operations = [defaultPlaybackCoordinator.play, ...['play', 'pause', 'seekTo', 'replace'].map((key) => mockPlayerInstance[key])];
    const operationCounts = operations.map((operation) => operation.mock.calls.length);
    setTracksMock.mockClear();
    for (let i = 0; i < 4; i += 1) {
      await act(async () => { requests[i].finish('Stale'); });
      expect(outstanding).toBe(4);
      expect(controller.currentTrack.artist).toBe('Old');
      expect(controller.upNextQueue.every((track) => track.artist === 'Old')).toBe(true);
      expect(setTracksMock).not.toHaveBeenCalled();
    }
    // Drain the new context without emitting more events, including queued IDs.
    for (let i = 4; i < requests.length; i += 1) await act(async () => { requests[i].finish('Newest'); });
    expect(requests).toHaveLength(10);
    expect(maximum).toBe(4);
    expect(outstanding).toBe(0);
    expect(controller.currentTrack).toEqual(expect.objectContaining({ id: 'new-0', artist: 'Newest', title: 'Title 0' }));
    expect(controller.upNextQueue.map((track) => track.artist)).toEqual(Array(5).fill('Newest'));
    expect(controller.history.some((track) => track.artist === 'Stale')).toBe(false);
    expect(controller.currentTime).toBe(27);
    expect(operations.map((operation) => operation.mock.calls.length)).toEqual(operationCounts);
  });

  test('pending bulk is discarded after server or playback context changes', async () => {
    const api = require('../../shared/api/api');
    await act(async () => { controller.playTrack({ id: 'a', artist: 'Old' }); });
    let resolve;
    authFetch.mockImplementation((url) => url.includes('credits_only=true') ? new Promise((done) => { resolve = done; }) : Promise.resolve({ ok: true, json: async () => [] }));
    await act(async () => { DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: ['a'] } }); });
    api.SERVER_URL = 'https://other';
    await act(async () => { resolve({ ok: true, json: async () => ({ id: 'a', artist: 'Stale' }) }); });
    expect(controller.currentTrack.artist).toBe('Old');
    api.SERVER_URL = 'https://puuk.app';
    await act(async () => { DeviceEventEmitter.emit('PUUK_ARTIST_CREDITS_UPDATED', { scope: 'bulk', affected: { track_ids: ['a'] } }); });
    await act(async () => { controller.playTrack({ id: 'b', artist: 'B' }); });
    await act(async () => { resolve({ ok: true, json: async () => ({ id: 'a', artist: 'Stale' }) }); });
    expect(controller.currentTrack.artist).toBe('B');
    expect(controller.history.find((track) => track.id === 'a')?.artist).not.toBe('Stale');
  });

  describe('play start confirmation telemetry', () => {
    test('does not attribute the previous playing status to a pending or failed track', async () => {
      mockAudioStatus.playing = true;
      await act(async () => {
        controller.playTrack({ id: 710 });
      });
      recordPlayStart.mockClear();

      let rejectLoad;
      defaultPlaybackCoordinator.play.mockImplementationOnce(() => new Promise((resolve, reject) => {
        rejectLoad = reject;
      }));
      await act(async () => {
        controller.playTrack({ id: 711 });
      });
      expect(recordPlayStart).not.toHaveBeenCalled();
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
      await act(async () => {
        rejectLoad(new Error('load failed'));
      });
      errorLog.mockRestore();
      expect(recordPlayStart).not.toHaveBeenCalled();
    });

    test('only confirms the latest successful load when requests complete out of order', async () => {
      mockAudioStatus.playing = true;
      let finishOld;
      let finishNew;
      defaultPlaybackCoordinator.play
        .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
        .mockImplementationOnce(() => new Promise((resolve) => { finishNew = resolve; }));
      await act(async () => { controller.playTrack({ id: 712 }); });
      await act(async () => { controller.playTrack({ id: 713 }); });
      expect(recordPlayStart).not.toHaveBeenCalled();
      await act(async () => { finishOld({ uri: 'mock://old' }); });
      expect(recordPlayStart).not.toHaveBeenCalled();
      await act(async () => { finishNew({ uri: 'mock://new' }); });
      expect(recordPlayStart).toHaveBeenCalledTimes(1);
      expect(recordPlayStart).toHaveBeenCalledWith(713, { retry: 1 });
    });

    test('does not confirm a superseded playback result', async () => {
      mockAudioStatus.playing = true;
      defaultPlaybackCoordinator.play.mockResolvedValueOnce({ uri: null, superseded: true });
      await act(async () => { controller.playTrack({ id: 714 }); });
      expect(recordPlayStart).not.toHaveBeenCalled();
    });

    test('records one play start per confirmation key', async () => {
      const track = { id: 701, title: 'Confirmed Track' };
      mockAudioStatus.playing = true;

      await act(async () => {
        controller.playTrackList([track], 0);
      });

      expect(recordPlayStart).toHaveBeenCalledTimes(1);
      expect(recordPlayStart).toHaveBeenCalledWith(701, { retry: 1 });

      // Re-rendering the same confirmed track must not record it again.
      await act(async () => {
        controller.setCurrentTrack({ ...track, title: 'Updated title' });
      });
      expect(recordPlayStart).toHaveBeenCalledTimes(1);

      // A new playback session gets a new confirmation key.
      await act(async () => {
        controller.playTrackList([track], 0);
      });
      expect(recordPlayStart).toHaveBeenCalledTimes(2);
    });

    test('legacy playback deduplicates A-B-A within one list session', async () => {
      mockAudioStatus.playing = true;
      const tracks = [{ id: 'A' }, { id: 'B' }, { id: 'A' }];
      await act(async () => { controller.playTrackList(tracks); });
      await act(async () => { await controller.fetchNextTrack(); });
      await act(async () => { await controller.fetchNextTrack(); });
      expect(controller.currentTrack.id).toBe('A');
      expect(recordPlayStart.mock.calls.map(([id]) => id)).toEqual(['A', 'B']);
    });

    test('does not record when playing is false', async () => {
      const track = { id: 703, title: 'Paused Track' };
      mockAudioStatus.playing = false;

      await act(async () => {
        controller.playTrack(track);
      });

      expect(recordPlayStart).not.toHaveBeenCalled();
    });

    test('records when playing transitions from false to true and does not record on pause/resume', async () => {
      const track = { id: 704, title: 'Transition Track' };
      mockAudioStatus.playing = false;

      await act(async () => {
        controller.playTrack(track);
      });
      expect(recordPlayStart).not.toHaveBeenCalled();

      // Audio engine reports playing = true
      mockAudioStatus.playing = true;
      await act(async () => {
        controller.setCurrentTrack({ ...track });
      });
      expect(recordPlayStart).toHaveBeenCalledTimes(1);
      expect(recordPlayStart).toHaveBeenCalledWith(704, { retry: 1 });

      // Pause (playing = false)
      mockAudioStatus.playing = false;
      await act(async () => {
        controller.setCurrentTrack({ ...track });
      });
      expect(recordPlayStart).toHaveBeenCalledTimes(1);

      // Resume (playing = true again in same session)
      mockAudioStatus.playing = true;
      await act(async () => {
        controller.setCurrentTrack({ ...track });
      });
      expect(recordPlayStart).toHaveBeenCalledTimes(1);
    });

    test('EV-16: calling playTrackList explicitly starts a new session and emits play start for the same track', async () => {
      const track = { id: 705, title: 'Repeat Single Track' };
      mockAudioStatus.playing = true;

      await act(async () => {
        controller.playTrackList([track], 0);
      });
      expect(recordPlayStart).toHaveBeenCalledTimes(1);
      expect(recordPlayStart).toHaveBeenCalledWith(705, { retry: 1 });

      // Explicitly playing the same track again via playTrackList creates a new playback session
      await act(async () => {
        controller.playTrackList([track], 0);
      });
      expect(recordPlayStart).toHaveBeenCalledTimes(2);
      expect(recordPlayStart).toHaveBeenLastCalledWith(705, { retry: 1 });
    });

    test('ignores tracks without valid identifier', async () => {
      mockAudioStatus.playing = true;

      await act(async () => {
        controller.setCurrentTrack({ title: 'No ID Track' });
      });
      expect(recordPlayStart).not.toHaveBeenCalled();
    });

    test('does not retry after a rejected play start call', async () => {
      const track = { id: 702, title: 'Rejected Confirmation' };
      recordPlayStart.mockRejectedValueOnce(new Error('recording failed'));
      mockAudioStatus.playing = true;

      await act(async () => {
        controller.playTrackList([track], 0);
        await Promise.resolve();
      });

      // The key is consumed before the promise settles, so a later render
      // cannot issue a second request for the rejected call.
      await act(async () => {
        controller.setCurrentTrack({ ...track, title: 'Updated title' });
        await Promise.resolve();
      });

      expect(recordPlayStart).toHaveBeenCalledTimes(1);
    });
  });

  test('selection from a playlist appears while audio is pending and a late completion cannot replace a newer tap', async () => {
    const first = { id: 1, title: 'First', coverArt: 'first.jpg' };
    const next = { id: 2, title: 'Second', coverArt: 'second.jpg' };
    let finish;
    defaultPlaybackCoordinator.play.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const select = controller.playTrack;
    await act(async () => { controller.playTrackList([first, next, first]); });
    expect(controller.currentTrack).toMatchObject(first);
    expect(controller.upNextQueue[0]).toBe(next);
    expect(queueKey(controller.currentTrack)).not.toBe(queueKey(controller.upNextQueue[1]));
    expect(controller.playTrack).toBe(select);
    await act(async () => { select(next); });
    await act(async () => { finish({ isLocal: false, uri: 'mock://first' }); });
    expect(controller.currentTrack).toMatchObject(next);
  });

  test('playTrackList sets manual queue and plays first track', async () => {
    const list = [
      { id: 1, title: 'Track 1' },
      { id: 2, title: 'Track 2' },
      { id: 3, title: 'Track 3' },
    ];

    await act(async () => {
      controller.playTrackList(list, 0);
    });

    expect(controller.currentTrack).toEqual(list[0]);
    expect(controller.upNextQueue).toEqual([list[1], list[2]]);
  });

  test('a shuffled start includes the whole playlist and restores the remaining order', async () => {
    const list = [1, 2, 3, 4].map((id) => ({ id }));
    const random = jest.spyOn(Math, 'random').mockReturnValueOnce(0.3).mockReturnValue(0);
    try {
      await act(async () => controller.playTrackList(list, 0, { shuffle: true }));
      expect(controller.currentTrack.id).toBe(2);
      expect(controller.upNextQueue.map((track) => track.id)).toEqual([3, 4, 1]);
      expect(controller.queueControls.shuffleEnabled).toBe(true);

      await act(async () => controller.fetchNextTrack());
      await act(async () => controller.queueControls.toggleShuffle());
      expect(controller.currentTrack.id).toBe(3);
      expect(controller.upNextQueue.map((track) => track.id)).toEqual([1, 4]);
      expect(controller.queueControls.shuffleEnabled).toBe(false);
    } finally {
      random.mockRestore();
    }
  });

  test('adding a track after a shuffled start keeps each occurrence once in repeat all', async () => {
    const list = [1, 2, 3].map((id) => ({ id }));
    const random = jest.spyOn(Math, 'random').mockReturnValueOnce(0.5).mockReturnValue(0);
    try {
      await act(async () => controller.playTrackList(list, 0, { shuffle: true }));
      await act(async () => controller.queueControls.enqueue({ id: 4 }));
      await act(async () => controller.queueControls.cycleRepeatMode());
      await act(async () => controller.queueControls.toggleShuffle());
      for (let i = 0; i < 4; i++) {
        await act(async () => controller.fetchNextTrack({ finished: true }));
      }

      expect([controller.currentTrack, ...controller.upNextQueue].map((track) => track.id).sort())
        .toEqual([1, 2, 3, 4]);
    } finally {
      random.mockRestore();
    }
  });

  test('collection starts in the middle, stays ordered, and requests similar tracks only at the end', async () => {
    const list = [1, 2, 3].map((id) => ({ id, title: `Track ${id}` }));
    authFetch.mockImplementation(async (url) => ({
      ok: true, status: 200,
      json: async () => url.includes('/api/wave/queue') ? [{ id: 4 }, { id: 5 }, { id: 6 }, { id: 7 }] : {},
    }));
    const queueCalls = () => authFetch.mock.calls.filter(([url]) => url.includes('/api/wave/queue'));
    await act(async () => { controller.playTrackList(list, 1); });
    expect(controller.currentTrack.id).toBe(2);
    expect(controller.upNextQueue.map((t) => t.id)).toEqual([3]);
    expect(controller.previousTrack.id).toBe(1);
    await act(async () => { await controller.fetchNextTrack(); });
    expect(controller.currentTrack.id).toBe(3);
    expect(queueCalls()).toHaveLength(0);
    await act(async () => {
      mockAudioStatus = { ...mockAudioStatus, didJustFinish: true, currentTime: 100 };
      renderer.update(<HookHarness />);
    });
    expect(controller.currentTrack.id).toBe(4);
    expect(controller.upNextQueue.map((t) => t.id)).toEqual([5, 6, 7]);
    expect(queueCalls()).toHaveLength(1);
    const query = new URL(queueCalls()[0][0], 'https://puuk.app').searchParams;
    expect(query.get('current_track_id')).toBe('3');
    expect(query.getAll('exclude_track_ids')).toEqual(expect.arrayContaining(['1', '2', '3']));
  });

  test('single track does not start recommendations; search does', async () => {
    authFetch.mockImplementation(async (url) => ({
      ok: true, status: 200, json: async () => url.includes('/api/wave/queue') ? [{ id: 2 }] : {},
    }));
    await act(async () => { controller.playTrack({ id: 1 }); });
    expect(authFetch.mock.calls.some(([url]) => url.includes('/api/wave/queue'))).toBe(false);
    await act(async () => { controller.playTrack({ id: 1 }, { source: 'search' }); });
    expect(controller.upNextQueue.map((t) => t.id)).toEqual([2]);
  });

  test('selecting a queued collection track preserves the remaining order', async () => {
    const list = [1, 2, 3, 4].map((id) => ({ id }));
    await act(async () => { controller.playTrackList(list); });
    await act(async () => { controller.playTrack(list[2], { source: 'queue', queueIndex: 1 }); });
    expect(controller.currentTrack.id).toBe(3);
    expect(controller.upNextQueue.map((t) => t.id)).toEqual([4]);
    expect(authFetch.mock.calls.some(([url]) => url.includes('/api/wave/queue'))).toBe(false);
  });

  test.each(['new collection', 'dismiss'])('late end-of-queue response cannot override %s', async (action) => {
    let resolveQueue;
    authFetch.mockImplementation(async (url) => {
      if (url.includes('/api/wave/queue')) return new Promise((resolve) => { resolveQueue = resolve; });
      return { ok: true, status: 200, json: async () => ({}) };
    });
    await act(async () => { controller.playTrackList([{ id: 1 }]); });
    let advance;
    await act(async () => { advance = controller.fetchNextTrack(); });
    await act(async () => {
      if (action === 'dismiss') await controller.dismissPlayer();
      else controller.playTrackList([{ id: 10 }, { id: 11 }]);
    });
    if (action !== 'dismiss') await act(async () => { await controller.fetchNextTrack(); });
    await act(async () => {
      resolveQueue({ ok: true, json: async () => [{ id: 99 }] });
      await advance;
    });
    expect(controller.currentTrack?.id ?? null).toBe(action === 'dismiss' ? null : 11);
    expect(controller.upNextQueue).toEqual([]);
  });

  test('empty recommendations leave the final track selected and pause playback', async () => {
    await act(async () => { controller.playTrackList([{ id: 1 }]); });
    await act(async () => { await controller.fetchNextTrack(); });
    expect(controller.currentTrack.id).toBe(1);
    expect(controller.upNextQueue).toEqual([]);
    expect(mockPlayerInstance.pause).toHaveBeenCalled();
  });

  const confirmWaveStart = () => {
    const requestId = defaultPlaybackCoordinator.play.mock.lastCall[2].requestId;
    defaultPlaybackCoordinator.handleNativeStatus.mockReturnValueOnce({
      requestId, accepted: true, didStart: true, intent: 'play',
    });
    mockPlayerInstance.addListener.mock.calls.filter(([name]) => name === 'playbackStatusUpdate')
      .at(-1)[1]({ nativeEvent: 'progress', currentTime: 0.2 });
  };

  test('only a confirmed opening prepares a restart, without changing the playing queue', async () => {
    const grouped = id => ({ id, wave_trace: { source: 'group' } });
    readWaveQueue.mockResolvedValue({ openingIds: ['x'] });
    const batches = [[grouped('x'), { id: 'y' }], [grouped('b'), { id: 'c' }]];
    authFetch.mockImplementation(async url => ({
      ok: true, json: async () => isWaveStart(url) ? batches.shift() : [],
    }));
    const requests = () => authFetch.mock.calls.map(([url]) => url).filter(isWaveStart);
    await act(async () => controller.startWave());
    expect(controller.currentTrack.id).toBe('x');
    expect(requests()).toHaveLength(1);
    await act(async () => confirmWaveStart());
    const query = new URL(requests()[1], 'https://puuk.app').searchParams;
    expect(query.get('preview')).toBe('true');
    expect(query.getAll('probe_track_ids')).toEqual(['x']);
    expect(queueIds()).toEqual(['y']);
    await act(async () => controller.startWave());
    expect(requests()).toHaveLength(2);
    expect(controller.currentTrack.id).toBe('b');
    expect(queueIds()).toEqual(['c']);
  });

  const drainWave = () => act(async () => {
    notifyOfflineIndex({ type: 'interactions-drained', session: mockSession });
  });
  const waveQueries = () => authFetch.mock.calls
    .filter(([path]) => path.includes('/wave/queue'))
    .map(([path]) => new URL(path, 'https://puuk.app').searchParams);

  test('a restart keeps the announced continuation and sends dismissed openings on the next refill', async () => {
    const batches = [[{ id: 'house' }], [{ id: 'vacations' }, { id: 'planned', duration: 3600 }]];
    authFetch.mockImplementation(async url => ({
      ok: true, json: async () => isWaveStart(url) ? batches.shift() : [{ id: 'indie', duration: 3600 }],
    }));
    for (let i = 0; i < 2; i++) {
      await act(async () => controller.startWave());
      await act(async () => confirmWaveStart());
    }
    await drainWave();
    expect(waveQueries()).toHaveLength(2);
    expect(controller.currentTrack.id).toBe('vacations');
    expect(queueIds()).toEqual(['planned']);
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe('planned');
    expect(waveQueries().at(-1).get('current_track_id')).toBe('planned');
    expect(waveQueries().at(-1).getAll('probe_track_ids')).toEqual(['house']);
    expect(queueIds()).toEqual(['indie']);
  });

  const playBriefly = async () => {
    const requestId = defaultPlaybackCoordinator.play.mock.lastCall[2].requestId;
    const status = mockPlayerInstance.addListener.mock.calls.filter(([name]) => name === 'playbackStatusUpdate')
      .at(-1)[1];
    for (const currentTime of [0, 0.1]) {
      defaultPlaybackCoordinator.handleNativeStatus.mockReturnValueOnce({
        requestId, accepted: true, didStart: currentTime > 0, intent: 'play',
      });
      status({ nativeEvent: 'progress', nativeIntent: 'play', isLoaded: true, playing: true, currentTime });
    }
  };

  test('two early skips steer the refill without replacing the next songs', async () => {
    const songs = ['house1', 'house2', 'vacations', 'indie', 'more'].map(id => ({ id, duration: 1200 }));
    authFetch.mockImplementation(async url => ({
      ok: true,
      json: async () => isWaveStart(url) ? songs : [songs[0], songs[3], { id: 'new', duration: 1200 }],
    }));
    await act(async () => controller.startWave());
    for (const n of [1, 2]) {
      await act(playBriefly);
      await act(async () => controller.fetchNextTrack());
      expect(controller.currentTrack.id).toBe(songs[n].id);
      await drainWave();
      expect(waveQueries()).toHaveLength(n);
    }
    const refill = waveQueries()[1];
    expect(refill.get('current_track_id')).toBe('vacations');
    expect(refill.getAll('probe_track_ids')).toEqual(['house1', 'house2']);
    expect(refill.getAll('queued_track_ids')).toEqual(['indie', 'more']);
    expect(queueIds()).toEqual(['indie', 'more', 'new']);
  });

  test('without prefetch, audible restarts and normal skips share a search but send different outcomes', async () => {
    const { recordOutcome } = require('../../offline/outbox/runtime');
    const head = id => ({ id, duration: 240, wave_trace: { source: 'group', allow_preview: false } });
    const batches = [[head('a')], [head('b'), { id: 'c' }, { id: 'd' }, { id: 'e' }]];
    authFetch.mockImplementation(async url => ({
      ok: true, json: async () => isWaveStart(url) ? batches.shift() : [],
    }));
    await act(async () => controller.startWave());
    await act(playBriefly);
    const starts = () => authFetch.mock.calls.map(([url]) => url).filter(isWaveStart);
    expect(starts()).toHaveLength(1);
    await act(async () => controller.startWave());
    expect(new URL(starts()[1], 'https://puuk.app').searchParams.getAll('probe_track_ids')).toEqual(['a']);
    await act(playBriefly);
    await act(async () => controller.fetchNextTrack());
    expect(controller.currentTrack.id).toBe('c');
    expect(starts()).toHaveLength(2);
    const [restart, skip] = recordOutcome.mock.calls.map(([, body]) => body);
    expect(restart).toMatchObject({ trackId: 'a', waveOpening: true, waveRestarted: true,
      waveSearchId: expect.any(String) });
    expect(skip).toMatchObject({ trackId: 'b', waveOpening: true, waveRestarted: false,
      waveSearchId: restart.waveSearchId });
  });

  test('each Wave launch requests a new online queue and avoids restarting the last track', async () => {
    const current = { id: 'saved-current' };
    const old = { id: 'saved-future' };
    const a = { id: 'a', duration: 3600 };
    const b = { id: 'b', duration: 3600 };
    const c = { id: 'c', duration: 3600 };
    readWaveQueue.mockResolvedValue({ current, future: [old], history: [] });
    const batches = [[current, a, b], [a, c, b]];
    authFetch.mockImplementation(async (url) => ({
      ok: true,
      json: async () => isWaveStart(url) ? batches.shift() : [],
    }));
    await act(async () => controller.startWave());
    expect(controller.currentTrack.id).toBe(a.id);
    expect(queueIds()).toEqual([b.id, current.id]);

    await act(async () => controller.startWave());
    expect(controller.currentTrack.id).toBe(c.id);
    expect(queueIds()).toEqual([b.id, a.id]);
    const requests = authFetch.mock.calls.map(([url]) => url).filter(isWaveStart);
    expect(requests).toHaveLength(2);
    expect(requests[1]).not.toContain('probe_track_ids');
    expect(new URL(requests[0], 'https://puuk.app').searchParams.getAll('exclude_track_ids')).toEqual([current.id]);
    expect(new URL(requests[1], 'https://puuk.app').searchParams.getAll('exclude_track_ids')).toEqual([current.id, a.id]);
  });

  test('offline launch uses recent plays for a fresh queue while Play resumes the saved session', async () => {
    const current = { id: 'saved' };
    const old = { id: 'old' };
    const a = { id: 'a' };
    const b = { id: 'b' };
    const snapshot = { current, future: [old], history: [], localFuture: true };
    readWaveQueue.mockResolvedValue(snapshot);
    await act(async () => { await controller.restoreSavedWave(mockSession, current); });
    expect(saveWaveQueue).toHaveBeenLastCalledWith(mockSession, expect.any(Object), { updateReserve: false });
    getNetworkStateAsync.mockResolvedValue({ isConnected: false, type: 'NONE' });
    await act(async () => getNetworkPolicy());
    readMediaKey.mockResolvedValueOnce({ trackId: current.id });
    await act(async () => controller.togglePlayPause());
    expect(defaultPlaybackCoordinator.play.mock.lastCall[1].id).toBe(current.id);
    expect(queueIds()).toEqual([old.id]);
    expect(selectLocalWaveTracks).not.toHaveBeenCalled();

    selectLocalWaveTracks
      .mockResolvedValueOnce({ tracks: [a, b], reserveIds: new Set([a.id]) })
      .mockResolvedValueOnce({ tracks: [b, current], reserveIds: new Set() });
    await act(async () => controller.startWave());
    expect(controller.currentTrack.id).toBe(a.id);
    expect(queueIds()).toEqual([b.id]);
    await act(async () => controller.startWave());
    expect(controller.currentTrack.id).toBe(b.id);
    expect(queueIds()).toEqual([current.id]);
    expect(authFetch.mock.calls.some(([url]) => url.includes('/wave/queue'))).toBe(false);
    expect(selectLocalWaveTracks).toHaveBeenLastCalledWith(mockSession, expect.objectContaining({
      current: null,
      future: [],
      history: [expect.objectContaining({ id: current.id }), expect.objectContaining({ id: a.id })],
    }));
    expect(saveWaveQueue).toHaveBeenLastCalledWith(mockSession, expect.objectContaining({
      current: expect.objectContaining({ id: b.id }),
    }), { updateReserve: false });
  });

  test('pausing the selected track during Wave startup keeps its new queue', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => [{ id: 'first' }, { id: 'next', duration: 3600 }] });
    let ready;
    defaultPlaybackCoordinator.play.mockImplementationOnce(() => new Promise((resolve) => { ready = resolve; }));
    let start;
    await act(async () => { start = controller.startWave(); });
    await act(async () => controller.togglePlayPause());
    expect(defaultPlaybackCoordinator.setIntent.mock.lastCall[1].type).toBe('pause');
    await act(async () => {
      ready({ uri: 'mock://stream' });
      await start;
    });
    expect(controller.currentTrack.id).toBe('first');
    expect(queueIds()).toEqual(['next']);
  });

  describe('starting Wave with a downloaded reserve', () => {
    let reply;
    beforeEach(() => {
      jest.useFakeTimers();
      readWaveQueue.mockResolvedValue({
        current: { id: 'recent' }, history: [],
        reserve: ['recent', 'missing', 'ready', 'also-ready'].map(id => ({ id })),
      });
      selectLocalWaveTracks.mockResolvedValue({ tracks: [{ id: 'ready' }, { id: 'also-ready' }], reserveIds: new Set(['ready']) });
      authFetch.mockImplementation(url => isWaveStart(url)
        ? new Promise(resolve => {
          reply = (id = 'ready') => resolve({ ok: true, json: async () => [{ id }, { id: 'fresh', duration: 3600 }] });
        })
        : Promise.resolve({ ok: true, json: async () => [] }));
    });
    afterEach(() => jest.useRealTimers());

    test('failed requests keep the next skips local and retry during playback without a network event', async () => {
      authFetch.mockRejectedValueOnce(new Error('server unreachable'));
      selectLocalWaveTracks.mockResolvedValue({
        tracks: ['a', 'b', 'c', 'd'].map(id => ({ id })), reserveIds: new Set(['a', 'b', 'c', 'd']),
      });
      await act(async () => controller.startWave());
      expect(controller.currentTrack.id).toBe('a');
      await act(async () => controller.fetchNextTrack());
      expect(controller.currentTrack.id).toBe('b');
      expect(selectLocalWaveTracks).toHaveBeenCalledTimes(1);
      expect(queueIds()).toEqual(['c', 'd']);
      authFetch.mockResolvedValue({ ok: true, json: async () => [{ id: 'fresh', duration: 3600 }] });
      await act(async () => jest.advanceTimersByTimeAsync(30001));
      expect(controller.currentTrack.id).toBe('b');
      expect(queueIds()).toEqual(['c', 'd', 'fresh']);
      expect(waveQueries().at(-1).getAll('queued_track_ids')).toEqual(['c', 'd']);
      expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(2);
    });

    test('a slow connection starts from disk without waiting for a timer', async () => {
      defaultPlaybackCoordinator.getState.mockReturnValueOnce({ networkStatus: 'slow' });
      await act(async () => controller.startWave());
      expect(controller.currentTrack.id).toBe('ready');
      expect(defaultPlaybackCoordinator.play.mock.lastCall[2]).toMatchObject({ offlineOnly: true });
      expect(authFetch.mock.calls.some(([url]) => url.includes('current_track_id=ready'))).toBe(true);
    });

    test('a restart after a reserve win remembers the audible reserve, not the late reply', async () => {
      let start;
      await act(async () => { start = controller.startWave(); });
      await act(async () => jest.advanceTimersByTimeAsync(401));
      await start;
      await act(async () => confirmWaveStart());
      await act(async () => { reply(); });
      authFetch.mockImplementation(async () => ({ ok: true, json: async () => [{ id: 'other' }] }));
      await act(async () => controller.startWave());
      const url = authFetch.mock.calls.map(([path]) => path).filter(isWaveStart).at(-1);
      expect(new URL(url, 'https://puuk.app').searchParams.getAll('probe_track_ids')).toEqual(['ready']);
      expect(controller.currentTrack.id).toBe('other');
    });

    test.each(['ok', 'offline', 'switched'])('a different late opening never seeds the local continuation (%s)', async state => {
      let start;
      await act(async () => { start = controller.startWave(); });
      await act(async () => jest.advanceTimersByTimeAsync(120));
      await start;
      expect(controller.currentTrack.id).toBe('ready');
      if (state === 'switched')
        await act(async () => controller.playTrackList([{ id: 'manual' }, { id: 'next' }]));
      authFetch.mockResolvedValue({
        ok: state === 'ok', status: 503,
        json: async () => [{ id: 'local-neighbour', duration: 3600 }],
      });
      await act(async () => { reply('unheard-house'); });
      const requests = authFetch.mock.calls.map(([url]) => url).filter(url => url.includes('/wave/queue'));
      if (state === 'switched') {
        expect(requests).toHaveLength(1);
        expect(queueIds()).toEqual(['next']);
        return;
      }
      expect(requests).toHaveLength(2);
      const query = new URL(requests[1], 'https://puuk.app').searchParams;
      expect(query.get('mode')).toBe('mix');
      expect(query.get('current_track_id')).toBe('ready');
      expect(query.getAll('exclude_track_ids')).toContain('recent');
      expect(controller.currentTrack.id).toBe('ready');
      expect(query.getAll('queued_track_ids')).toEqual(['also-ready']);
      expect(queueIds()).toEqual(state === 'ok' ? ['also-ready', 'local-neighbour'] : ['also-ready']);
    });

    test.each(['play', 'switch'])('slow recommendations arrive after local playback (%s)', async action => {
      let start;
      await act(async () => { start = controller.startWave(); });
      expect(selectLocalWaveTracks).toHaveBeenCalledTimes(1);
      await act(async () => jest.advanceTimersByTimeAsync(120));
      await start;
      expect(selectLocalWaveTracks).toHaveBeenCalledWith(mockSession, { history: [{ id: 'recent' }] });
      expect(controller.currentTrack.id).toBe('ready');
      expect(defaultPlaybackCoordinator.play.mock.lastCall[2].offlineOnly).toBe(true);
      expect(queueIds()).toEqual(['also-ready']);
      if (action === 'switch') await act(async () => controller.playTrackList([{ id: 'manual' }, { id: 'next' }]));
      const plays = defaultPlaybackCoordinator.play.mock.calls.length;
      await act(async () => { reply(); });
      expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(plays);
      expect(controller.currentTrack.id).toBe(action === 'switch' ? 'manual' : 'ready');
      expect(queueIds()).toEqual(action === 'switch' ? ['next'] : ['also-ready', 'fresh']);
      expect(authFetch.mock.calls.filter(([url]) => url.includes('/wave/queue'))).toHaveLength(1);
      if (action === 'play') {
        expect(controller.upNextQueue[1].wave_trace.action).toBe('after_reserve');
        await act(async () => controller.queueControls.cycleRepeatMode());
        await act(async () => controller.fetchNextTrack());
        expect(controller.currentTrack.id).toBe('also-ready');
        await act(async () => controller.fetchNextTrack());
        expect(controller.currentTrack.id).toBe('fresh');
        await act(async () => controller.fetchNextTrack());
        expect(controller.currentTrack.id).toBe('ready');
        expect(queueIds()).toEqual(['also-ready', 'fresh']);
      }
    });

    test.each(['fast network', 'empty reserve', 'local playback failed'])('%s keeps the original recommendations request', async scenario => {
      selectLocalWaveTracks.mockResolvedValue({ tracks: scenario === 'empty reserve' ? [] : [{ id: 'also-ready' }], reserveIds: new Set() });
      if (scenario === 'local playback failed')
        defaultPlaybackCoordinator.play.mockResolvedValueOnce({ error: new Error('File gone') });
      let start;
      await act(async () => { start = controller.startWave(); });
      if (scenario !== 'fast network') await act(async () => jest.advanceTimersByTimeAsync(450));
      await act(async () => { reply(); await start; });
      expect(selectLocalWaveTracks).toHaveBeenCalledTimes(1);
      expect(controller.currentTrack.id).toBe('ready');
      expect(queueIds()).toEqual(['fresh']);
      expect(defaultPlaybackCoordinator.play.mock.lastCall[2].offlineOnly).toBeUndefined();
      expect(authFetch.mock.calls.filter(([url]) => url.includes('/wave/queue'))).toHaveLength(1);
    });
  });

  test('dislike advances the wave and does not affect a track selected during the request', async () => {
    authFetch.mockImplementation(async (url) => ({
      ok: true,
      json: async () => isWaveStart(url) ? [{ id: 999 }, { id: 1001 }, { id: 1002 }] : [],
    }));
    await act(async () => controller.startWave());
    await act(async () => controller.handleToggleDislike(controller.currentTrack));
    expect(controller.currentTrack.id).toBe(1001);
    expect(controller.dislikeIds.has('999')).toBe(true);
    let resolve;
    const response = new Promise((done) => { resolve = done; });
    const save = setLocalRating.getMockImplementation();
    setLocalRating.mockImplementationOnce(async (...args) => { await response; return save(...args); });
    let pending;
    await act(async () => { pending = controller.handleToggleDislike(controller.currentTrack); });
    expect(controller.dislikePending).toBe(true);
    await act(async () => controller.playTrackList([{ id: 7, is_liked: true }, { id: 8 }]));
    await act(async () => { resolve({ ok: true }); await pending; });
    expect(controller.currentTrack.id).toBe(7);
    expect(controller.currentTrack.is_liked).toBe(true);
    expect(queueIds()).toEqual([8]);
  });

  test('repeated drains preserve the planned order, manual edits and current audio', async () => {
    const opening = ['now', 'first', 'removed', 'moved'].map(id => ({ id, duration: 3600 }));
    authFetch.mockImplementation(async (url) => ({
      ok: true,
      json: async () => isWaveStart(url) ? opening : [
        { id: 'removed' }, { id: 'unavailable' }, { id: 'first' }, { id: 'manual' },
        { id: 'fresh', wave_trace: { source: 'alternate', anchor_id: 'seed' } },
      ],
    }));
    await act(async () => controller.startWave());
    expect(controller.currentTrack.wave_trace).toMatchObject({ action: 'start', start_position: 1 });
    const [first, removed, moved] = controller.upNextQueue.map(queueKey);
    await act(async () => controller.queueControls.move(moved, first));
    await act(async () => controller.queueControls.remove(removed));
    await act(async () => controller.queueControls.enqueue({ id: 'manual', wave_trace: { action: 'start' } }));
    expect(queueIds()).toEqual(['moved', 'first', 'manual']);
    await act(async () => controller.handleToggleDislike({ id: 'unavailable' }));
    const plays = defaultPlaybackCoordinator.play.mock.calls.length;
    const token = selection();
    const keys = controller.upNextQueue.map(queueKey);
    await drainWave();
    await drainWave();
    expect(waveQueries()).toHaveLength(1);
    expect(controller.upNextQueue.map(queueKey)).toEqual(keys);
    expect(controller.upNextQueue[2].wave_trace).toBeUndefined();
    expect(controller.currentTrack.id).toBe('now');
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(plays);
    expect(selection()).toBe(token);
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe('moved');
    expect(queueIds()).toEqual(['first', 'manual', 'fresh']);
    expect(controller.upNextQueue[2].wave_trace).toEqual({
      action: 'append', source: 'alternate', anchor_id: 'seed',
    });
  });

  test('recovery appends to the reserve, keeping duplicate manual entries and excluding removals', async () => {
    const tracks = ['now', 'local', 'removed'].map(id => ({ id, duration: 3600 }));
    authFetch.mockResolvedValue({ ok: true, json: async () => tracks });
    await act(async () => controller.startWave());
    selectLocalWaveTracks.mockResolvedValue({ tracks: tracks.slice(1), reserveIds: new Set(['local', 'removed']) });
    getNetworkStateAsync.mockResolvedValue({ isConnected: false, type: 'NONE' });
    await act(async () => getNetworkPolicy());
    await act(async () => controller.queueControls.remove(queueKey(controller.upNextQueue[1])));
    await act(async () => controller.queueControls.enqueue({ id: 'local' }, 'next'));
    await act(async () => controller.queueControls.enqueue({ id: 'last' }));
    const keys = controller.upNextQueue.map(queueKey);
    expect(new Set(keys).size).toBe(3);
    authFetch.mockResolvedValue({ ok: true, json: async () => [
      ...tracks, { id: 'fresh' }, { id: 'fresh' }, { id: 'last' },
    ] });
    getNetworkStateAsync.mockResolvedValue({ isConnected: true, type: 'WIFI' });
    await act(async () => getNetworkPolicy());
    expect(waveQueries()).toHaveLength(1);
    await drainWave();
    await drainWave();
    expect(waveQueries()).toHaveLength(2);
    expect(queueIds()).toEqual(['local', 'local', 'last', 'fresh']);
    expect(controller.upNextQueue.slice(0, 3).map(queueKey)).toEqual(keys);
    expect(controller.upNextQueue.at(-1).wave_trace.action).toBe('sync');
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(1);
  });

  test('brain failure plays the verified reserve then a downloaded collection and reconnect refreshes at the boundary', async () => {
    readWaveQueue.mockResolvedValue({
      current: { id: 'wave-current' },
      future: [{ id: 'wave-missing' }, { id: 'wave-ready' }],
      history: [],
    });
    authFetch.mockImplementation(async (url) => ({
      ok: !url.includes('/wave/queue'),
      status: url.includes('/wave/queue') ? 503 : 200,
      json: async () => [],
    }));
    selectLocalWaveTracks
      .mockResolvedValueOnce({ tracks: [{ id: 'wave-ready' }, { id: 'downloaded' }], reserveIds: new Set(['wave-ready']) })
      .mockResolvedValueOnce({ tracks: [{ id: 'downloaded' }], reserveIds: new Set() });
    await act(async () => controller.startWave());
    expect(controller.currentTrack.id).toBe('wave-ready');
    expect(defaultPlaybackCoordinator.play.mock.lastCall[2]).toMatchObject({ offlineOnly: true });
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe('downloaded');
    expect(defaultPlaybackCoordinator.play.mock.lastCall[2]).toMatchObject({ offlineOnly: true });

    authFetch.mockImplementation(async () => ({
      ok: true, json: async () => [{ id: 'new-after-drain', duration: 3600 }],
    }));
    const before = defaultPlaybackCoordinator.play.mock.calls.length;
    await act(async () => notifyOfflineIndex({ type: 'interactions-drained', session: mockSession }));
    expect(controller.currentTrack.id).toBe('downloaded');
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(before);
    expect(controller.upNextQueue[0].id).toBe('new-after-drain');
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe('new-after-drain');
    expect(defaultPlaybackCoordinator.play.mock.lastCall[2]).not.toHaveProperty('offlineOnly');
  });

  test('deleting a single occurrence does not blacklist the other copy when going offline', async () => {
    const songs = ['now', 'copy', 'later'].map(id => ({ id, duration: 3600 }));
    authFetch.mockResolvedValue({ ok: true, json: async () => songs });
    await act(async () => controller.startWave());
    const original = queueKey(controller.upNextQueue[0]);
    await act(async () => controller.queueControls.enqueue(songs[1], 'next'));
    await act(async () => controller.queueControls.remove(original));
    const manual = queueKey(controller.upNextQueue[0]);
    selectLocalWaveTracks.mockImplementation(async (_, { future }) => ({
      tracks: future, reserveIds: new Set(['copy', 'later']),
    }));
    getNetworkStateAsync.mockResolvedValue({ isConnected: false, type: 'NONE' });
    await act(async () => getNetworkPolicy());
    const preparation = selectLocalWaveTracks.mock.lastCall[1];
    expect(preparation.removedIds).toEqual(new Set(['copy']));
    expect(preparation.exclude ?? []).not.toContain('copy');
    expect(queueKey(controller.upNextQueue[0])).toBe(manual);
    await act(async () => controller.fetchNextTrack());
    expect(selectLocalWaveTracks.mock.lastCall[1].exclude).not.toContain('copy');
    expect(controller.currentTrack).toMatchObject({ id: 'copy', queueOrigin: 'manual' });
    expect(queueIds()).toEqual(['later']);
  });

  test('disconnect prepares a verified continuation before Next and keeps the current track playing', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => [
      { id: 'heard' }, { id: 'remote', duration: 3600 }, { id: 'local' },
    ] });
    await act(async () => controller.startWave());
    selectLocalWaveTracks.mockClear().mockResolvedValue({
      tracks: [{ id: 'local', coverArt: '/api/cover/local?v=7' }, { id: 'similar' }, { id: 'next' }],
      reserveIds: new Set(['local']),
    });
    getNetworkStateAsync.mockResolvedValue({ isConnected: false, type: 'NONE' });
    await act(async () => getNetworkPolicy());
    expect(controller.currentTrack.id).toBe('heard');
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(1);
    expect(queueIds()).toEqual(['local', 'similar', 'next']);
    expect(saveWaveQueue.mock.lastCall[2].updateReserve).toBe(false);
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(selectLocalWaveTracks).toHaveBeenCalledTimes(1);
    expect(defaultPlaybackCoordinator.play.mock.lastCall[2].offlineOnly).toBe(true);
    expect(controller.currentTrack.coverArt).toBe('https://puuk.app/api/cover/local');
  });

  test('network reachability cannot refresh Wave before S4 drain and never replaces the current source', async () => {
    const current = { id: 'offline-now' };
    const ready = { id: 'offline-next', duration: 3600 };
    const fresh = { id: 'recommended-after-drain', duration: 3600 };
    let reconciled = false;
    authFetch.mockImplementation(async (path) => ({
      ok: true,
      json: async () => isWaveStart(path) ? [current, ready] : reconciled ? [fresh] : [],
    }));
    await act(async () => controller.startWave());
    const plays = defaultPlaybackCoordinator.play.mock.calls.length;
    authFetch.mockClear();

    getNetworkStateAsync.mockResolvedValue({ isConnected: false, type: 'NONE' });
    await act(async () => getNetworkPolicy());
    getNetworkStateAsync.mockResolvedValue({ isConnected: true, type: 'WIFI' });
    await act(async () => getNetworkPolicy());
    expect(authFetch.mock.calls.some(([path]) => path.includes('/wave/queue'))).toBe(false);
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(plays);

    selectLocalWaveTracks.mockResolvedValueOnce({ tracks: [ready], reserveIds: new Set([ready.id]) });
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe(ready.id);
    expect(defaultPlaybackCoordinator.play.mock.lastCall[2]).toMatchObject({ offlineOnly: true });
    expect(authFetch.mock.calls.some(([path]) => path.includes('/wave/queue'))).toBe(false);

    reconciled = true;
    await act(async () => notifyOfflineIndex({ type: 'interactions-drained', session: mockSession }));
    expect(authFetch.mock.calls.some(([path]) => path.includes('/wave/queue'))).toBe(true);
    expect(controller.currentTrack.id).toBe(ready.id);
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(plays + 1);
    await act(async () => controller.fetchNextTrack({ finished: true }));
    expect(controller.currentTrack.id).toBe(fresh.id);
    expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(plays + 2);
  });

  test.each(['continue', 'pause', 'switch', 'error', 'empty', 'offline'])(
    'the last downloaded track finishes during a refill (%s)',
    async (action) => {
      const ready = { id: 'download' };
      getNetworkStateAsync.mockResolvedValue({ isConnected: false, type: 'NONE' });
      await act(async () => getNetworkPolicy());
      selectLocalWaveTracks.mockResolvedValueOnce({ tracks: [ready], reserveIds: new Set([ready.id]) });
      await act(async () => controller.startWave());
      expect(controller.currentTrack.id).toBe(ready.id);
      expect(queueIds()).toEqual([]);

      let reply;
      authFetch.mockImplementation(() => new Promise(resolve => {
        reply = () => resolve({
          ok: action !== 'error', status: action === 'error' ? 503 : 200,
          json: async () => action === 'empty' ? [] : ['X', 'Y', 'Z', 'W'].map(id => ({ id, duration: 1200 })),
        });
      }));
      getNetworkStateAsync.mockResolvedValue({ isConnected: true, type: 'WIFI' });
      await act(async () => getNetworkPolicy());
      await drainWave();
      await drainWave();
      expect(waveQueries()).toHaveLength(1);
      let pending;
      await act(async () => { pending = controller.fetchNextTrack({ finished: true }); });
      expect(controller.currentTrack.id).toBe(ready.id);
      if (action === 'pause') await act(async () => controller.togglePlayPause());
      if (action === 'switch')
        await act(async () => controller.playTrackList([{ id: 'album' }, { id: 'album2' }]));
      if (action === 'offline') {
        getNetworkStateAsync.mockResolvedValue({ isConnected: false, type: 'NONE' });
        await act(async () => getNetworkPolicy());
      }
      await act(async () => { reply(); await pending; });
      expect(waveQueries()).toHaveLength(1);
      expect(controller.isLoading).toBe(false);
      if (action === 'continue') {
        expect(controller.currentTrack.id).toBe('X');
        expect(queueIds()).toEqual(['Y', 'Z', 'W']);
        expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(2);
      } else if (action === 'switch') {
        expect(controller.currentTrack.id).toBe('album');
        expect(queueIds()).toEqual(['album2']);
      } else {
        expect(controller.currentTrack.id).toBe(ready.id);
        expect(defaultPlaybackCoordinator.play).toHaveBeenCalledTimes(1);
        expect(defaultPlaybackCoordinator.setIntent.mock.lastCall[1].type).toBe('pause');
        expect(queueIds()).toEqual(action === 'pause' ? ['X', 'Y', 'Z', 'W'] : []);
      }
    },
  );

  test('late initial wave response cannot replace a collection', async () => {
    let resolveWave;
    authFetch.mockImplementation(async (url) => {
      if (isWaveStart(url)) return new Promise((resolve) => { resolveWave = resolve; });
      return { ok: true, status: 200, json: async () => ({}) };
    });
    let start;
    await act(async () => { start = controller.startWave(); });
    await act(async () => { controller.playTrackList([{ id: 10 }, { id: 11 }]); });
    await act(async () => {
      resolveWave({ ok: true, json: async () => [{ id: 99 }] });
      await start;
    });
    expect(controller.currentTrack.id).toBe(10);
    expect(controller.upNextQueue.map((t) => t.id)).toEqual([11]);
  });

  test('race condition: late wave queue response does not pollute manual playlist', async () => {
    let waveQueueResolve;
    const waveQueuePromise = new Promise((resolve) => {
      waveQueueResolve = resolve;
    });

    authFetch.mockImplementation(async (url) => {
      if (isWaveStart(url)) {
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 50, title: 'Wave 50' }, { id: 49 }],
        };
      }
      if (url.includes('/api/wave/queue')) {
        await waveQueuePromise;
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 51, title: 'Stale Wave Rec' }],
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    // 1. User starts wave
    await act(async () => {
      await controller.startWave();
    });
    expect(authFetch.mock.calls.some(([url]) => url.includes('current_track_id=50'))).toBe(true);

    // 2. User quickly switches to a manual album playlist before wave response arrives
    const albumList = [
      { id: 201, title: 'Album 1' },
      { id: 202, title: 'Album 2' },
    ];
    await act(async () => {
      controller.playTrackList(albumList, 0);
    });

    expect(controller.currentTrack.id).toBe(201);
    expect(controller.upNextQueue.map((t) => t.id)).toEqual([202]);

    // 3. Late wave response finally arrives
    await act(async () => {
      waveQueueResolve();
    });

    // The manual queue must NOT be polluted with Stale Wave Rec!
    expect(controller.upNextQueue.map((t) => t.id)).toEqual([202]);
  });

  test('leaving an unplayed selection creates no history or feedback', async () => {
    await act(async () => controller.playTrackList([{ id: 10 }, { id: 20 }]));
    await act(async () => controller.fetchNextTrack());
    expect(controller.currentTrack.id).toBe(20);
    expect(authFetch.mock.calls.some(([url]) => /history|feedback/.test(url))).toBe(false);
  });

  test('each manual Next advances the queue, including during playback startup', async () => {
    const list = [
      { id: 1, title: 'T1' },
      { id: 2, title: 'T2' },
      { id: 3, title: 'T3' },
    ];

    await act(async () => {
      controller.playTrackList(list, 0);
    });

    // Trigger two rapid Next clicks concurrently
    await act(async () => {
      const p1 = controller.fetchNextTrack();
      const p2 = controller.fetchNextTrack();
      await Promise.all([p1, p2]);
    });

    expect(controller.currentTrack.id).toBe(3);
    expect(controller.upNextQueue).toEqual([]);
  });

  describe('normalizeTrackDto', () => {
    test('preserves id: 0 correctly and generates /api/cover/0', () => {
      const dto = normalizeTrackDto({ id: 0, title: 'Zero Track' });
      expect(dto.id).toBe(0);
      expect(dto.coverArt).toBe('https://puuk.app/api/cover/0');
    });

    test('maps track_id to id when id is missing', () => {
      const dto = normalizeTrackDto({ track_id: 42, title: 'Track 42' });
      expect(dto.id).toBe(42);
      expect(dto.coverArt).toBe('https://puuk.app/api/cover/42');
    });

    test('preserves loudness normalization metrics and status', () => {
      const dto = normalizeTrackDto({
        id: 7,
        title: 'Loud Track',
        normalization_gain_db: -4.5,
        loudness_status: 'analyzed',
        loudness_lufs: -9.5,
        true_peak_db: -0.5,
      });

      expect(dto.normalization_gain_db).toBe(-4.5);
      expect(dto.loudness_status).toBe('analyzed');
      expect(dto.loudness_lufs).toBe(-9.5);
      expect(dto.true_peak_db).toBe(-0.5);
    });

    test('preserves extra metadata and aliases legacy IDs without stripping', () => {
      const raw = {
        track_id: 'legacy-wave-77',
        title: 'Legacy Wave',
        artist: 'Wave Artist',
        album: 'Space Age',
        year: 1978,
        genre: 'Disco',
        custom_meta: { source: 'vinyl' },
      };
      const dto = normalizeTrackDto(raw);
      expect(dto.id).toBe('legacy-wave-77');
      expect(dto.track_id).toBe('legacy-wave-77');
      expect(dto.title).toBe('Legacy Wave');
      expect(dto.artist).toBe('Wave Artist');
      expect(dto.album).toBe('Space Age');
      expect(dto.year).toBe(1978);
      expect(dto.genre).toBe('Disco');
      expect(dto.custom_meta).toEqual({ source: 'vinyl' });
      expect(dto.coverArt).toBe('https://puuk.app/api/cover/legacy-wave-77');
    });

    test('keeps player-specific artist default when source metadata is missing', () => {
      const dto = normalizeTrackDto({ id: 'missing-artist' });
      expect(dto.title).toBe('Unknown Track');
      expect(dto.artist).toBe('My Wave');
    });
  });

  describe('Playback initiation', () => {
    test('handles asynchronous playback rejection without an unhandled promise', async () => {
      const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {});
      defaultPlaybackCoordinator.play.mockRejectedValueOnce(
        Object.assign(new Error('https://puuk.app/api/stream/404?mt=secret'), {
          code: 'ticket_error',
          status: 403,
        }),
      );

      try {
        await act(async () => {
          controller.playTrack({ id: 404, title: 'Rejected Track' });
        });

        expect(errorLog).toHaveBeenCalledWith(
          '[usePlayerController] Playback command failed',
          {
            requestId: expect.stringMatching(/^selection_\d+$/),
            phase: 'start',
            code: 'ticket_error',
            httpStatus: 403,
            source: null,
            nativeIdentity: false,
            offlineOnly: false,
          },
        );
      } finally {
        errorLog.mockRestore();
      }
    });

    test('starts playback before requesting future recommendations', async () => {
      const events = [];
      defaultPlaybackCoordinator.play.mockImplementationOnce(async () => {
        events.push('play');
        return { uri: 'mock://stream' };
      });
      authFetch.mockImplementation(async (path) => {
        if (path.includes('/wave/queue')) events.push('queue');
        return { ok: true, json: async () => [] };
      });
      await act(async () => controller.playTrack({ id: 77 }, { source: 'search' }));
      expect(events).toEqual(['play', 'queue']);
      expect(authFetch.mock.calls.some(([url]) => /history|feedback/.test(url))).toBe(false);
    });
  });


  describe('dismissPlayer', () => {
    it('stops audio playback, clears queue, resets currentTrack, and deactivates lock screen', async () => {
      const list = [
        { id: 101, title: 'Track 101' },
        { id: 102, title: 'Track 102' },
      ];

      await act(async () => {
        controller.playTrackList(list, 0);
      });

      expect(controller.currentTrack).toEqual(
        expect.objectContaining({ id: 101 }),
      );
      expect(controller.upNextQueue).toHaveLength(1);

      await act(async () => {
        await controller.dismissPlayer();
      });

      expect(controller.player.pause).toHaveBeenCalled();
      expect(controller.player.setActiveForLockScreen).toHaveBeenCalledWith(
        false,
      );
      expect(controller.currentTrack).toBeNull();
      expect(controller.upNextQueue).toEqual([]);
      expect(controller.isPlayerVisible).toBe(false);
      expect(defaultPlaybackCoordinator.updateQueue).toHaveBeenCalledWith(
        null,
        [],
      );
    });

    it('keeps player in compact mode (isPlayerVisible remains false) when playing tracks', async () => {
      const list = [
        { id: 201, title: 'Compact Track 1' },
        { id: 202, title: 'Compact Track 2' },
      ];

      expect(controller.isPlayerVisible).toBe(false);

      await act(async () => {
        controller.playTrackList(list, 0);
      });

      expect(controller.currentTrack).toEqual(
        expect.objectContaining({ id: 201 }),
      );
      expect(controller.isPlayerVisible).toBe(false);

      await act(async () => {
        controller.playTrack(list[1]);
      });

      expect(controller.currentTrack).toEqual(
        expect.objectContaining({ id: 202 }),
      );
      expect(controller.isPlayerVisible).toBe(false);
    });

    it('exposes previousTrack and nextTrack for prepared horizontal swipe', async () => {
      const list = [
        { id: 301, title: 'Track 1' },
        { id: 302, title: 'Track 2' },
        { id: 303, title: 'Track 3' },
      ];

      await act(async () => {
        controller.playTrackList(list, 0);
      });

      expect(controller.previousTrack).toBeNull();
      expect(controller.nextTrack).toEqual(
        expect.objectContaining({ id: 302 }),
      );

      await act(async () => {
        await controller.fetchNextTrack();
      });

      expect(controller.currentTrack.id).toBe(302);
      expect(controller.previousTrack).toEqual(
        expect.objectContaining({ id: 301 }),
      );
      expect(controller.nextTrack).toEqual(
        expect.objectContaining({ id: 303 }),
      );

      // Force playPreviousTrack even if seeking or forced
      await act(async () => {
        controller.playPreviousTrack({ force: true });
      });

      expect(controller.currentTrack.id).toBe(301);
      expect(controller.nextTrack).toEqual(
        expect.objectContaining({ id: 302 }),
      );
    });
  });

  describe('Track loudness normalization & Sound Check reactivity', () => {
    test('loadAndPlay passes soundCheck flag to defaultPlaybackCoordinator.play', async () => {
      const track = {
        id: 501,
        title: 'Analyzed Track',
        loudness_status: 'analyzed',
        normalization_gain_db: -5.0,
      };

      await act(async () => {
        controller.playTrack(track);
      });

      expect(defaultPlaybackCoordinator.play).toHaveBeenCalledWith(
        mockPlayerInstance,
        track,
        expect.objectContaining({ soundCheck: true }),
      );
    });

    test('updating soundCheck setting immediately updates player volume for active track', async () => {
      const track = {
        id: 502,
        title: 'Loud Track',
        loudness_status: 'analyzed',
        normalization_gain_db: -6.0,
      };

      await act(async () => {
        controller.playTrack(track);
      });

      // Toggling soundCheck to false sets volume to 1.0
      await act(async () => {
        await updateSetting('soundCheck', false);
      });

      expect(mockPlayerInstance.volume).toBe(1.0);

      // Toggling soundCheck back to true applies attenuation (~0.501)
      await act(async () => {
        await updateSetting('soundCheck', true);
      });

      expect(mockPlayerInstance.volume).toBeCloseTo(0.501187, 4);
    });

    test('refreshes track loudness asynchronously when track is pending', async () => {
      const pendingTrack = {
        id: 503,
        title: 'Pending Track',
        loudness_status: 'pending',
        normalization_gain_db: null,
      };

      authFetch.mockImplementation(async (url) => {
        if (url.includes('/api/tracks/503')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: 503,
              loudness_status: 'analyzed',
              normalization_gain_db: -6.0,
              loudness_lufs: -8.0,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => [] };
      });

      await act(async () => {
        controller.playTrack(pendingTrack);
      });

      expect(mockPlayerInstance.volume).toBeCloseTo(0.501187, 4);
      expect(controller.currentTrack.loudness_status).toBe('analyzed');
      expect(controller.currentTrack.normalization_gain_db).toBe(-6.0);
    });

    test('loudness refresh with numeric ID 0 correctly updates currentTrack and queue', async () => {
      const zeroTrack = {
        id: 0,
        title: 'Zero Pending Track',
        loudness_status: 'pending',
        normalization_gain_db: null,
      };

      authFetch.mockImplementation(async (url) => {
        if (url.includes('/api/tracks/0')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              id: 0,
              loudness_status: 'analyzed',
              normalization_gain_db: -4.0,
              loudness_lufs: -10.0,
            }),
          };
        }
        return { ok: true, status: 200, json: async () => [] };
      });

      await act(async () => {
        controller.playTrack(zeroTrack);
      });

      expect(controller.currentTrack.id).toBe(0);
      expect(controller.currentTrack.loudness_status).toBe('analyzed');
      expect(controller.currentTrack.normalization_gain_db).toBe(-4.0);
    });

    test('queue fetching deduplicates across id and track_id forms including 0 and ignores invalid items', async () => {
      authFetch.mockImplementation(async (url) => {
        if (url.includes('/api/wave/queue')) {
          return {
            ok: true,
            status: 200,
            json: async () => [
              { track_id: 'q-existing', title: 'Updated Existing' },
              { id: 0, title: 'Zero Track Q' },
              null,
              {},
              { id: '' },
              { track_id: 'q-new', title: 'New Track Q' },
            ],
          };
        }
        return { ok: true, status: 200, json: async () => [] };
      });

      await act(async () => {
        controller.playTrack({ id: 'current-playing', title: 'Playing' });
      });

      // Initially set up existing queue with 'q-existing' using id
      await act(async () => {
        controller.playTrackList(
          [
            { id: 'track-start' },
            { id: 'q-existing', title: 'Initial Existing' },
          ],
          0,
        );
      });

      // Now trigger wave queue fetch for recommendations
      await act(async () => {
        controller.playTrack({ id: 'wave-start', title: 'Wave Start' }, { source: 'search' });
      });

      // Wait for fetchQueue promise resolution
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const queueIds = controller.upNextQueue.map((t) => t.id);
      expect(queueIds).toContain('q-existing');
      expect(queueIds).toContain(0);
      expect(queueIds).toContain('q-new');
      expect(queueIds).not.toContain(null);
      expect(queueIds).not.toContain(undefined);
      expect(queueIds).not.toContain('');
    });
  });
});
