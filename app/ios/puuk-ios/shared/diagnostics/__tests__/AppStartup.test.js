import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

const mockCatalog = [{ id: 'left' }, { id: 0 }, { id: 'right' }, { id: '0' }];
const mockUser = { id: 55 };
const mockPlayer = {
  status: {}, queueControls: {}, history: [], upNextQueue: [],
  currentTrack: { track_id: '0' }, favoriteIds: new Set(), dislikeIds: new Set(),
  restoreSavedWave: jest.fn(async () => true),
  playTrack: jest.fn(() => require('../tabTrace').markTabTrace('play-request')),
};
const mockSession = { owner: { origin: 'https://test.invalid', userId: '55' } };
const mockRestored = jest.fn();
const mockUnsubscribe = jest.fn();

jest.mock('expo-sqlite/kv-store', () => ({ __esModule: true, default: { getItemSync: () => 'baseline' } }));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('react-native-screens/experimental', () => ({ SafeAreaView: 'NativeTabInset' }));
jest.mock('react-native-gesture-handler', () => ({
  Gesture: jest.requireActual('react-native-gesture-handler').Gesture,
  GestureDetector: ({ children }) => children,
  GestureHandlerRootView: 'GestureRoot',
}));
jest.mock('react-native-reanimated', () => {
  const { useRef } = require('react');
  return {
    __esModule: true, default: { View: 'AnimatedView', createAnimatedComponent: Component => Component },
    useSharedValue: value => useRef({ value }).current,
    useAnimatedStyle: fn => fn(), withSpring: v => v, withTiming: v => v,
    runOnJS: fn => fn, interpolate: () => 0, Extrapolation: { CLAMP: 1 }, Easing: { bezier: jest.fn() },
  };
});
jest.mock('../../../components/FullPlayerModal', () => 'FullPlayerModal');
jest.mock('../../../components/fullplayer/MiniPlayerBar', () => 'MiniPlayerBar');
jest.mock('../../../components/fullplayer/GlowTrackBoundary', () => 'GlowTrackBoundary');
jest.mock('../../../features/auth/AppAuthGate', () => 'AppAuthGate');
jest.mock('../../../features/playlists/AddToPlaylistModal', () => 'AddToPlaylistModal');
jest.mock('../../components/TrackContextMenuModal', () => 'TrackContextMenuModal');
jest.mock('../../../features/equalizer/equalizer', () => ({ applyEqualizer: jest.fn() }));
jest.mock('../../../navigation/RootNavigator', () => require('../../../navigation/MainTabs').default);
jest.mock('../../../features/catalog/HomeScreen', () => 'HomeScreen');
jest.mock('../../../features/search/SearchScreen', () => 'SearchScreen');
jest.mock('../../../features/library/LibraryScreen', () => 'LibraryScreen');
jest.mock('../../components/AppHeader', () => ({ __esModule: true, default: 'AppHeader', APP_HEADER_HEIGHT: 64 }));
jest.mock('../../../hooks/usePlayerController', () => () => mockPlayer);
jest.mock('../../api/api', () => ({
  SERVER_URL: 'https://test.invalid',
  restoreLocalSession: async () => ({ user: mockUser, hasUser: true, hasToken: true }),
  verifySession: async () => ({ success: true }),
  addAuthListener: () => () => {}, addSessionListener: () => () => {}, setServerUrl: jest.fn(),
  getAuthSessionGeneration: () => 1,
}));
jest.mock('../../storage/settings', () => ({
  getSettings: () => ({ language: 'en', tabBarStyle: 'fade' }),
  loadSettings: async () => ({}), addSettingsListener: () => () => {},
}));
jest.mock('../../api/sessionRevocation', () => ({ retryPendingLogouts: jest.fn() }));
jest.mock('../../api/apiCache', () => ({
  getCacheDirectory: jest.fn(), TRACKS_PAGE_SIZE: 30,
  fetchTracksPage: async (offset, limit, { onData }) => onData({ items: mockCatalog }),
}));
jest.mock('../../api/genreMixes', () => ({ getGenreCatalog: async () => ({ families: [], styles: [] }) }));
jest.mock('../../../features/search/historyStorage', () => ({ prepareSearchHistory: async () => {} }));
jest.mock('../../../utils/audioCache', () => ({ __esModule: true, default: { init: async () => {} } }));
jest.mock('../../../offline', () => ({
  getOfflineSession: () => mockSession, isOfflineSessionCurrent: s => s === mockSession,
  readCollection: async () => ({ tracks: [mockCatalog[1]] }), saveCollection: async () => {},
  subscribeOfflineIndex: () => () => {},
}));
jest.mock('../../../offline/lyrics', () => ({ startLyricsSync: () => mockUnsubscribe }));
jest.mock('../../../offline/downloads/runtime', () => ({
  startBackgroundDownloads: () => mockUnsubscribe, finishBackgroundDownloadRestore: args => mockRestored(args),
}));
jest.mock('../../../offline/collections/runtime', () => ({ startCollectionSync: () => mockUnsubscribe }));
jest.mock('../../../offline/wave', () => ({ startOfflineWave: () => mockUnsubscribe, createWaveJobOrder: jest.fn() }));
jest.mock('../../../offline/artwork', () => ({ startOfflineArtwork: () => mockUnsubscribe }));
jest.mock('../../../offline/promoteCache', () => ({ prepareCachePromotion: jest.fn() }));

// Like a diagnostic build, enable tracing before the modules initialize.
const saved = process.env.EXPO_PUBLIC_TAB_TRACE;
process.env.EXPO_PUBLIC_TAB_TRACE = 'true';
const App = require('../../../App').default;
const { tabTraceReport } = require('../tabTrace');
if (saved === undefined) delete process.env.EXPO_PUBLIC_TAB_TRACE;
else process.env.EXPO_PUBLIC_TAB_TRACE = saved;

test('startup keeps subscriptions ahead of restore and shares one catalog lookup between both neighbors', async () => {
  jest.useFakeTimers({ doNotFake: ['performance'] });
  const scan = jest.spyOn(mockCatalog, 'findIndex');
  let tree;
  try {
    await act(async () => { tree = TestRenderer.create(<App />); });
    expect(mockRestored).toHaveBeenCalledWith({ clearOrphans: false });
    expect(mockPlayer.restoreSavedWave).toHaveBeenCalledWith(mockSession, mockCatalog[1]);
    expect(scan).toHaveBeenCalledTimes(1);
    const mini = () => tree.root.findByType('MiniPlayerBar').props;
    expect(mini().previousTrack).toBe(mockCatalog[0]);
    expect(mini().nextTrack).toBe(mockCatalog[2]);

    await act(async () => { jest.advanceTimersByTime(64); });
    tree.root.findByProps({ testID: 'tab-bar-wrapper' }).props.onTouchStartCapture({ nativeEvent: { timestamp: 50 } });
    tree.root.findByType('HomeScreen').props.onPlayTrack(mockCatalog[1]);
    expect(mockPlayer.playTrack).toHaveBeenCalledWith(mockCatalog[1]);
    const events = JSON.parse(tabTraceReport()).events.map(event => event.name);
    const subscribed = ['lyrics', 'downloads', 'collections', 'wave', 'artwork'].map(name => name + '-subscribed');
    const milestones = [...subscribed, 'session-restore', 'session-restored', 'route-commit',
      'js-frame-after-commit', 'home-content-commit', 'tab-touch-down', 'play-request'];
    expect(events.filter(event => milestones.includes(event))).toEqual(milestones);

    mockPlayer.nextTrack = { id: 'queue' };
    await act(async () => { tree.update(<App />); });
    expect(mini().previousTrack).toBe(mockCatalog[0]);
    expect(mini().nextTrack).toBe(mockPlayer.nextTrack);
    mockPlayer.previousTrack = { id: 'history' };
    mockPlayer.currentTrack = { id: 'new' };
    await act(async () => { tree.update(<App />); });
    expect(mini().previousTrack).toBe(mockPlayer.previousTrack);
    expect(scan).toHaveBeenCalledTimes(1);
    mockPlayer.nextTrack = mockPlayer.previousTrack = null;
    await act(async () => { tree.update(<App />); });
    expect(mini().nextTrack).toBeNull();
    expect(mini().previousTrack).toBeNull();
    expect(scan).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => { tree?.unmount(); });
    scan.mockRestore();
    jest.useRealTimers();
  }
  expect(mockUnsubscribe).toHaveBeenCalledTimes(5);
});
