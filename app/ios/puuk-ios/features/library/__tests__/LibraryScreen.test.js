import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import {
  ActionSheetIOS,
  Alert,
  DeviceEventEmitter,
  RefreshControl,
  ScrollView,
  FlatList,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  UIManager,
  View,
} from 'react-native';
import TabContentPlaceholder from '../../../shared/components/TabContentPlaceholder';
import LibraryTab from '../LibraryScreen';
import { LibraryListeningProvider, useLibraryListening } from '../LibraryListeningContext';
import ListeningHistoryScreen from '../ListeningHistoryScreen';
import useDownloaded from '../../downloads/useDownloaded';
import TrackRowMenu from '../../../shared/components/TrackRowMenu';
import { TrackCardContext } from '../../../shared/components/TrackCard';
import {
  fetchCatalogWithCache,
  setCachedCatalog,
  removeCachedCatalog,
} from '../../../shared/api/apiCache';
import { authFetch } from '../../../shared/api/api';
import { MenuView } from '@react-native-menu/menu';
import { GestureDetector } from 'react-native-gesture-handler';
import { runOnJS } from 'react-native-reanimated';

import Constants from 'expo-constants';
import * as Haptics from 'expo-haptics';
import { SymbolView } from 'expo-symbols';
import { presentShareEntity } from '../../../utils/shareLinks';
import {
  defaultLibraryPins,
  insertPin,
  insertPinnedCollection,
  loadPinnedCollections,
  movePin,
  movePinnedCollection,
  removePinnedCollection,
  togglePinInOrder,
  togglePinnedCollection,
} from '../pinnedCollections';

jest.mock('../pinnedCollections', () => {
  const { defaultLibraryPins, insertPin, movePin, togglePinInOrder } = jest.requireActual('../pinnedCollections');
  return {
    defaultLibraryPins,
    insertPin,
    insertPinnedCollection: jest.fn(),
    movePin,
    togglePinInOrder,
    movePinnedCollection: jest.fn(),
    loadPinnedCollections: jest.fn().mockResolvedValue(defaultLibraryPins),
    togglePinnedCollection: jest.fn(),
    removePinnedCollection: jest.fn().mockResolvedValue(defaultLibraryPins),
  };
});
jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Light: 'light' },
}));
jest.mock('../../../utils/shareLinks', () => ({
  ...jest.requireActual('../../../utils/shareLinks'),
  SHARE_LINKS_ENABLED: true,
  presentShareEntity: jest.fn(),
}));
jest.mock('@react-native-menu/menu', () => ({ MenuView: 'MenuView' }));
jest.mock('@react-native-segmented-control/segmented-control', () => 'SegmentedControl');
jest.mock('expo-constants', () => ({ executionEnvironment: 'bare' }));
jest.mock('../../downloads/useDownloaded', () => ({ __esModule: true, default: jest.fn() }));

jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  getAuthSessionGeneration: () => 1,
  authFetch: jest.fn(),
}));

jest.mock('../../../shared/api/apiCache', () => ({
  mergeTracks: jest.requireActual('../../../shared/api/apiCache').mergeTracks,
  fetchCatalogWithCache: jest.fn(),
  setCachedCatalog: jest.fn().mockResolvedValue({}),
  removeCachedCatalog: jest.fn().mockResolvedValue(undefined),
  DEFAULT_TTL_MS: {
    favorites: 30000,
    playlists: 60000,
    history: 30000,
  },
}));

jest.mock('../../../shared/storage/settings', () => ({
  getSettings: jest.fn(() => ({ accentColor: '#FFDAB9' })),
  addSettingsListener: jest.fn(() => () => {}),
}));

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');

jest.mock('react-native-gesture-handler', () => ({
  Gesture: jest.requireActual('react-native-gesture-handler').Gesture,
  GestureDetector: 'GestureDetector',
}));

jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    ReduceMotion: { System: 'system' },
    runOnJS: jest.fn(fn => fn),
    useSharedValue: value => require('react').useRef({ value }).current,
    useAnimatedStyle: fn => fn(),
    withSpring: value => value,
    default: {
      createAnimatedComponent: (Comp) => Comp,
      View,
    },
    FadeInDown: {
      delay: () => ({ duration: () => ({}) }),
    },
    FadeInRight: {
      delay: () => ({ duration: () => ({}) }),
    },
    LinearTransition: {
      springify: () => ({}),
    },
  };
});

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));

function LibraryScreen({ showHistory = false, ...props }) {
  return (
    <LibraryListeningProvider key={props.currentUser?.id} userId={props.currentUser?.id}>
      <LibraryTab {...props} />
      {showHistory && <ListeningHistoryScreen userId={props.currentUser?.id} {...props} />}
    </LibraryListeningProvider>
  );
}

describe('LibraryScreen', () => {
  const mounted = [];
  function renderLibrary(element) {
    const renderer = TestRenderer.create(element);
    mounted.push(renderer);
    return renderer;
  }

  afterEach(async () => {
    await act(async () => {
      for (const renderer of mounted.splice(0)) renderer.unmount();
    });
  });

  const mockNavigation = {
    navigate: jest.fn(),
  };

  const sampleFavorites = [
    {
      id: 'fav-1',
      title: 'Favorite Song 1',
      artist: 'Artist 1',
      coverArt: 'https://puuk.app/api/cover/fav-1',
    },
  ];

  const samplePlaylists = [
    {
      id: 'pl-1',
      name: 'Chill Vibes',
      track_count: 5,
      coverArt: 'https://puuk.app/api/cover/pl-1',
    },
  ];

  const sampleHistory = [
    {
      id: 'hist-1',
      title: 'Recent Song 1',
      artist: 'Artist 2',
      played_at: new Date().toISOString(),
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    useDownloaded.mockReturnValue(null);
  });

  describe('favorites synchronization', () => {
    const sessions = require('../../../offline/session');
    const index = require('../../../offline');
    const outbox = require('../../../offline/outbox/runtime');
    const owner = { origin: 'https://puuk.app', userId: '1' };
    const cached = [{ id: 'old-preview' }];
    const saved = [{ id: 'saved' }];
    const requests = () => fetchCatalogWithCache.mock.calls.filter(([path]) => path === '/api/favorites');
    let session, snapshot, drain, overlay, listening, renderer;
    function Probe() {
      listening = useLibraryListening();
      return null;
    }
    async function open() {
      await act(async () => {
        renderer = renderLibrary(
          <LibraryListeningProvider userId={1}>
            <LibraryTab navigation={mockNavigation} currentUser={{ id: 1 }} />
            <Probe />
          </LibraryListeningProvider>,
        );
      });
    }
    beforeEach(() => {
      session = { owner, activationId: 'initial' };
      jest.spyOn(sessions, 'getOfflineSession').mockImplementation(() => session);
      jest.spyOn(sessions, 'isOfflineSessionCurrent').mockImplementation(value => value === session);
      snapshot = jest.spyOn(index, 'readCollection').mockResolvedValue(null);
      drain = jest.spyOn(outbox, 'waitForOutboxDrain').mockResolvedValue(undefined);
      overlay = jest.spyOn(outbox, 'getRatingOverlay').mockResolvedValue([]);
      authFetch.mockImplementation(async () => ({ ok: true, json: async () => [] }));
      fetchCatalogWithCache.mockImplementation(async (path, { onData }) => {
        if (path === '/api/favorites') await onData(cached, { fromCache: true });
      });
    });
    afterEach(() => jest.restoreAllMocks());

    it('reuses the confirmed favorites only until an edit, overlay or session change', async () => {
      await open();
      const read = jest.fn(() => [{ id: 'one', title: 'Original' }]);
      const bodyKey = {};
      const send = (changes = {}) => act(async () => {
        sessions.notifyOfflineIndex({
          type: 'ratings-refreshed', session, bodyKey, overlay: [], unchangedPlayback: true,
          get favorites() { return read(); },
          ...changes,
        });
      });
      try {
        await send();
        const first = listening.favorites;
        expect(first[0].title).toBe('Original');
        await send();
        expect(read).toHaveBeenCalledTimes(1);
        expect(listening.favorites).toBe(first);
        await act(async () => { listening.setFavorites(saved); });
        await send();
        expect(listening.favorites).toEqual(first);
        expect(read).toHaveBeenCalledTimes(2);
        await send({ overlay: [{ trackId: 'one', rating: 'neutral' }] });
        expect(listening.favorites).toHaveLength(0);
        await send();
        expect(listening.favorites).toEqual(first);
        session = { owner, activationId: 'new-session' };
        await send();
        expect(read).toHaveBeenCalledTimes(5);
        read.mockReturnValue([{ id: 'one', title: 'Edited' }]);
        await send({ bodyKey: {} });
        expect(listening.favorites[0].title).toBe('Edited');
        await send({ bodyKey: undefined });
        await send({ bodyKey: undefined });
        expect(read).toHaveBeenCalledTimes(8);
      } finally {
        await act(async () => renderer.unmount());
      }
    });

    it('projects normalized drain tracks with the latest overlay and still requests a manual refresh', async () => {
      drain.mockResolvedValue({
        isCurrent: () => true, favorites: [{ track_id: 0 }, { id: 'removed' }],
      });
      overlay.mockResolvedValueOnce([
        { trackId: 'removed', rating: 'neutral' },
        { trackId: 'pending', rating: 'like', track: { id: 'pending' } },
      ]);
      await open();
      expect(listening.favorites).toMatchObject([
        { id: 0, coverArt: owner.origin + '/api/cover/0' }, { id: 'pending' },
      ]);
      expect(requests()).toHaveLength(0);
      let finish;
      fetchCatalogWithCache.mockImplementation(async (path, { onData }) => {
        if (path !== '/api/favorites') return;
        await onData(cached, { fromCache: true, savedAt: 999 });
        await new Promise(resolve => { finish = resolve; });
        await onData([{ id: 'manual' }], { fromCache: false });
      });
      await act(async () => { renderer.root.findByType(RefreshControl).props.onRefresh(); });
      expect(requests()).toHaveLength(1);
      expect(requests()[0][1].forceRefresh).toBe(true);
      expect(listening.favorites[0].id).toBe(0);
      await act(async () => { finish(); });
      expect(listening.favorites).toEqual([{ id: 'manual' }]);
    });

    it.each([
      [saved, 99, saved],
      [saved, 100, saved],
      [[], 99, []],
      [saved, undefined, saved],
      [saved, 101, cached],
    ])('compares SQLite %j with cached favorites saved at %s', async (tracks, savedAt, expected) => {
      snapshot.mockResolvedValue({ tracks, updatedAt: 100 });
      drain.mockRejectedValue(new Error('Offline'));
      fetchCatalogWithCache.mockImplementation(async (path, { onData }) => {
        if (path === '/api/favorites') await onData(cached, { fromCache: true, savedAt });
      });
      await open();
      expect(requests()).toHaveLength(1);
      expect(listening.favorites).toEqual(expected);
    });

    it('keeps the catalog fallback when SQLite is unavailable and the drain is stale', async () => {
      snapshot.mockRejectedValue(new Error('Bad snapshot'));
      drain.mockResolvedValue({ isCurrent: () => false, favorites: saved });
      await open();
      expect(listening.favorites).toEqual(cached);
    });

    it('does not let a delayed cache projection replace a network response', async () => {
      let release;
      overlay.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      fetchCatalogWithCache.mockImplementation(async (path, { onData }) => {
        if (path !== '/api/favorites') return;
        onData(cached, { fromCache: true });
        await onData(saved, { fromCache: false });
      });
      await open();
      expect(listening.favorites).toEqual(saved);
      await act(async () => { release([]); });
      expect(listening.favorites).toEqual(saved);
    });

    it('discards a network response if the outbox refreshed while it was pending', async () => {
      let valid = true;
      jest.spyOn(outbox, 'captureFavoritesSnapshotGuard').mockImplementation(() => () => valid);
      fetchCatalogWithCache.mockResolvedValue(undefined);
      await open();
      await act(async () => {
        listening.setFavorites(saved);
        valid = false;
        await requests()[0][1].onData(cached, { fromCache: false });
      });
      expect(listening.favorites).toEqual(saved);
    });

    it('keeps a rating refresh that finished before the library could join the drain', async () => {
      let release, generation = 1;
      jest.spyOn(outbox, 'captureFavoritesSnapshotGuard').mockImplementation(() => {
        const at = generation;
        return () => at === generation;
      });
      snapshot.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      await open();
      await act(async () => {
        generation++;
        listening.setFavorites(saved);
        release({ tracks: [], updatedAt: 100 });
      });
      expect(listening.favorites).toEqual(saved);
    });

    it.each([{ userId: 'other' }, { origin: 'https://other.test' }])(
      'never reads favorites under a different profile %j',
      async mismatch => {
        session = { owner: { ...owner, ...mismatch } };
        await open();
        expect(snapshot).not.toHaveBeenCalled();
        expect(drain).not.toHaveBeenCalled();
        expect(requests()).toHaveLength(0);
      },
    );

    it.each(['revision', 'session'])('discards a drain superseded during its overlay read by a new %s', async change => {
      let release, valid = true;
      drain.mockResolvedValue({ isCurrent: () => valid, favorites: cached });
      overlay.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
      await open();
      await act(async () => {
        if (change === 'session') session = { owner, activationId: 'next' };
        else valid = false;
        listening.setFavorites(saved);
        release([]);
      });
      expect(listening.favorites).toEqual(saved);
      if (change === 'session') expect(requests()).toHaveLength(0);
    });
  });

  it('shows the search input and placeholder before starting the first library load', async () => {
    const currentUser = { id: 1 };
    const screen = canLoad => (
      <LibraryScreen navigation={mockNavigation} currentUser={currentUser} canLoad={canLoad} />
    );
    let renderer;
    await act(async () => { renderer = renderLibrary(screen(false)); });
    expect(renderer.root.findAllByType(TextInput)).toHaveLength(1);
    expect(renderer.root.findAllByType(TabContentPlaceholder)).toHaveLength(1);
    const featured = renderer.root.findByProps({ testID: 'library-featured-placeholder' });
    expect(StyleSheet.flatten(featured.props.style)).toMatchObject({ flexDirection: 'row', gap: 12 });
    expect(featured.props.children.map(card => card.props.style.height)).toEqual([72, 72]);
    const grid = renderer.root.findByProps({ testID: 'library-grid-placeholder' });
    expect(grid.props.children.map(card => card.props.style.aspectRatio)).toEqual([1, 1]);
    expect(fetchCatalogWithCache).not.toHaveBeenCalled();
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    fetchCatalogWithCache.mockReturnValue(pending);
    let finishAlbums;
    authFetch.mockImplementation((path) => path === '/api/albums/saved'
      ? new Promise(resolve => { finishAlbums = resolve; })
      : Promise.resolve({ status: 404 }));
    await act(async () => { renderer.update(screen(true)); });
    expect(fetchCatalogWithCache).toHaveBeenCalled();
    // Artists have resolved while albums are pending. The real header is
    // already visible, so only the saved grid should have placeholders.
    expect(renderer.root.findByType(TabContentPlaceholder).props.library).toBe('grid');
    expect(renderer.root.findAllByProps({ testID: 'library-featured-placeholder' })).toHaveLength(0);
    expect(renderer.root.findByProps({ testID: 'library-grid-placeholder' })).toBeTruthy();
    await act(async () => finishAlbums({ ok: true, json: async () => [{ id: 1, title: 'First album' }] }));
    expect(renderer.root.findByType(FlatList).props.data[0].title).toBe('First album');
    expect(renderer.root.findAllByType(TabContentPlaceholder)).toHaveLength(0);
    await act(async () => finish());
  });

  it('sizes cover requests from the width available to both grid columns', async () => {
    authFetch.mockImplementation(async path => ({
      ok: true, json: async () => path === '/api/albums/saved'
        ? [{ id: 'album', title: 'Album', coverArt: '/api/cover/album' }] : [],
    }));
    fetchCatalogWithCache.mockImplementation(async (endpoint, { onData }) => {
      onData(endpoint === '/api/playlists' ? samplePlaylists : endpoint === '/api/favorites' ? sampleFavorites : []);
    });
    let renderer;
    await act(async () => {
      renderer = renderLibrary(<LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />);
    });
    const container = renderer.root.findByType(LibraryTab).findAllByType(View)[0];
    for (const [width, side] of [[390, 169], [432, 190]]) {
      act(() => container.props.onLayout({ nativeEvent: { layout: { width } } }));
      const cards = renderer.root.findAllByType('CoverImage');
      expect(cards.slice(0, 2).map(card => card.props.previewWidth)).toEqual([60, 60]);
      expect(cards.length).toBeGreaterThan(2);
      for (const card of cards.slice(2)) expect(card.props.previewWidth).toBe(side);
    }
  });

  it('filters the two-column collection and sorts it by date or name', async () => {
    authFetch.mockImplementation(async (path) => ({
      ok: true,
      json: async () => path === '/api/artists/saved'
        ? [{ id: 'singer', name: 'Singer', saved_at: '2026-12-02 20:00:00' }] : [
        { id: 'pl-1', title: 'After Hours', saved_at: '2026-11-30 20:00:00' },
        { id: 2, title: 'Blue' },
      ],
    }));
    fetchCatalogWithCache.mockImplementation(async (endpoint, { onData }) => {
      onData(endpoint === '/api/playlists'
        ? [{ ...samplePlaylists[0], created_at: '2026-12-01 20:00:00' }]
        : []);
    });
    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });
    const list = () => renderer.root.findByType(FlatList).props;
    const keys = () => list().data.map((item) => item.key);
    const initial = list();
    const favoritesCard = () => renderer.root.findAllByType(MenuView)
      .find(({ props }) => props.puukPreview?.title === 'Favorites');
    expect(list().numColumns).toBe(2);
    expect(keys()).toEqual(['artist-singer', 'playlist-pl-1', 'album-pl-1', 'album-2']);
    expect(favoritesCard()).toBeDefined();

    const sortMenu = () => renderer.root.findAllByType(MenuView)
      .find(({ props }) => props.actions?.some(({ id }) => id === 'librarySortByDate'));
    expect(sortMenu().props.shouldOpenOnLongPress).toBe(false);
    expect(sortMenu().props.actions.map(({ title, state }) => [title, state]))
      .toEqual([['By date', 'on'], ['By name', 'off']]);
    act(() => sortMenu().props.onPressAction({ nativeEvent: { event: 'librarySortByName' } }));
    expect(keys()).toEqual(['album-pl-1', 'album-2', 'playlist-pl-1', 'artist-singer']);
    expect(list().renderItem).toBe(initial.renderItem);
    expect(list().keyExtractor).toBe(initial.keyExtractor);
    expect(sortMenu().props.actions.map(({ state }) => state)).toEqual(['off', 'on']);
    expect(sortMenu().findAllByType(View).some(({ props }) => props.accessibilityLabel === 'Sort library, By name')).toBe(true);

    const filter = (label) => renderer.root.findAllByType(TouchableOpacity)
      .find(({ props }) => props.accessibilityLabel === label);
    expect(filter('All').props.accessibilityState.selected).toBe(true);
    act(() => filter('Albums').props.onPress());
    expect(keys()).toEqual(['album-pl-1', 'album-2']);
    expect(filter('Albums').props.accessibilityState.selected).toBe(true);
    expect(filter('Playlists').props.children.props.children).toBe('Playlists');
    act(() => filter('Playlists').props.onPress());
    expect(keys()).toEqual(['playlist-pl-1']);
    act(() => filter('Artists').props.onPress());
    expect(keys()).toEqual(['artist-singer']);
    const singer = renderer.root.findAllByType(MenuView).find(({ props }) => props.puukPreview?.title === 'Singer');
    act(() => singer.props.onPressAction({ nativeEvent: { event: 'open' } }));
    expect(mockNavigation.navigate).toHaveBeenCalledWith('ArtistDetail', { artistId: 'singer' });
    favoritesCard().props.onPressAction({ nativeEvent: { event: 'open' } });
    expect(mockNavigation.navigate).toHaveBeenCalledWith('Playlist', {
      playlistId: 'favorites',
      playlistName: 'Favorites',
    });
  });

  describe('local pins', () => {
    const artistId = 'art_' + 'a'.repeat(32);
    const screen = id => <LibraryScreen navigation={mockNavigation} currentUser={{ id }} />;
    let renderer;
    const keys = () => renderer.root.findByType(FlatList).props.data.map(item => item.key);
    const shortcuts = () => renderer.root.findByProps({ testID: 'library-featured' });
    const shortcutTitles = () => shortcuts().findAllByType(MenuView).map(node => node.props.puukPreview.title);
    const menu = title => renderer.root.findAllByType(MenuView).find(node => node.props.puukPreview?.title === title);
    const select = (title, event) => act(async () => {
      const card = menu(title);
      expect(card.props.actions.map(action => action.id)).toContain(event);
      card.props.onPressAction({ nativeEvent: { event } });
    });
    const filter = label => act(() => renderer.root.findAllByType(TouchableOpacity)
      .find(node => node.props.accessibilityLabel === label).props.onPress());
    const sort = event => act(() => renderer.root.findAllByType(MenuView)
      .find(node => node.props.shouldOpenOnLongPress === false).props.onPressAction({ nativeEvent: { event } }));
    const viewport = () => renderer.root.findByProps({ testID: 'library-viewport' });
    const source = key => renderer.root.findByProps({ testID: key });
    const panHandlers = () => renderer.root.findAllByType(GestureDetector)
      .find(node => node.props.gesture.handlers.onTouchesDown).props.gesture.handlers;
    function startDrag(index, height = 660) {
      viewport().props.onLayout({ nativeEvent: { layout: { width: 388, height } } });
      const cells = renderer.root.findAll(node => node.type === View && node.props.testID?.startsWith('pin-cell-'));
      cells.forEach((node, i) => {
        const layout = { x: (i % 2) * 180, y: Math.floor(i / 2) * 84, width: 180, height: 72 };
        node.props.onLayout({ nativeEvent: { layout } });
      });
      const saved = typeof index === 'string';
      const cell = saved ? source('saved-cell-' + index) : cells[index];
      const point = saved ? { x: 110, y: 340 } : { x: 104 + index % 2 * 180, y: 44 + Math.floor(index / 2) * 84 };
      if (viewport().props.puukLibraryViewport) {
        const itemKey = cell.findByType(MenuView).props.puukLibraryKey;
        expect(itemKey).toBeTruthy();
        const send = (phase, position) => viewport().props.onPuukLibraryDrag({
          nativeEvent: { phase, itemKey, ...position },
        });
        act(() => send('begin', point));
        return {
          onUpdate: position => send('move', position),
          onFinalize: (position, ok) => send(ok ? 'drop' : 'cancel', position),
        };
      }
      const pan = panHandlers();
      act(() => {
        viewport().props.onTouchStartCapture();
        cell.props.onTouchStartCapture();
        pan.onTouchesDown({ changedTouches: [point], numberOfTouches: 1 }, { fail: jest.fn() });
        pan.onStart(point);
      });
      return pan;
    }

    beforeEach(() => {
      let state = [...defaultLibraryPins];
      togglePinnedCollection.mockImplementation(async (_, key) => {
        state = togglePinInOrder(state, key);
        return state;
      });
      insertPinnedCollection.mockImplementation(async (_, key, beforeKey) => {
        state = insertPin(state, key, beforeKey);
        return state;
      });
      removePinnedCollection.mockImplementation(async (_, key) => {
        state = state.filter(pin => pin !== key);
        return state;
      });
      movePinnedCollection.mockImplementation(async (_, key, target) => {
        state = movePin(state, key, target);
        return state;
      });
      authFetch.mockImplementation(async path => ({
        ok: true,
        json: async () => path === '/api/artists/saved'
          ? [{id: 'other', name:'A artist'}, {id: artistId, name:'Z artist'}]
          : [{id: 1, title:'A album'}, {id: 2, title:'Z album'}],
      }));
      fetchCatalogWithCache.mockImplementation(async (path, { onData }) => {
        onData(path === '/api/playlists'
          ? [{id: 1, name:'A list', coverArt: '/api/cover/1'}, {id: 2, name:'Z list', is_saved:false}] : []);
      });
    });

    it('previews a drag across both columns and rows, then saves only the dropped position', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      await select('A list', 'pin');
      await select('Z list', 'pin');
      const saved = keys();
      const pan = startDrag(3);
      const drop = { x: 104, y: 44 };
      act(() => pan.onUpdate(drop));
      expect(movePinnedCollection).not.toHaveBeenCalled();
      const firstCell = shortcuts().findByProps({ testID: 'pin-cell-favorites' });
      expect(StyleSheet.flatten(firstCell.props.style).transform[0]).toEqual({ translateX: 180 });
      await act(async () => pan.onFinalize(drop, true));
      expect(movePinnedCollection).toHaveBeenCalledTimes(1);
      expect(movePinnedCollection).toHaveBeenCalledWith(
        { serverUrl: 'https://puuk.app', userId: 1 }, 'playlist-1', 'favorites',
      );
      const expected = ['A list', 'Favorites', 'Downloaded', 'Z list'];
      expect(shortcutTitles()).toEqual(expected);
      expect(keys()).toEqual(saved);
      filter('Playlists');
      sort('librarySortByName');
      expect(shortcutTitles()).toEqual(expected);
      expect(keys()).toEqual([]);
      expect(mockNavigation.navigate).not.toHaveBeenCalled();
    });

    it('cancels an interrupted drag or one invalidated by a change to the grid', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const pan = startDrag(0);
      const drop = { x: 284, y: 44 };
      act(() => pan.onUpdate(drop));
      act(() => pan.onFinalize(drop, false));
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
      const next = startDrag(1);
      await select('A list', 'pin');
      act(() => next.onFinalize({ x: 104, y: 44 }, true));
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded', 'A list']);
      expect(movePinnedCollection).not.toHaveBeenCalled();
    });

    afterEach(() => { Constants.executionEnvironment = 'bare'; });

    it('hands the whole hold to UIKit and accepts only the current local drag', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      expect(renderer.root.findAllByType(GestureDetector)).toHaveLength(0);
      expect(menu('Favorites').props.puukLibraryKey).toBe('favorites');
      const playlist = menu('A list');
      expect(playlist.props.puukLibraryKey).toBe('playlist-1');
      expect(playlist.props.puukDragUrl).toBeUndefined();
      act(() => playlist.props.onOpenMenu());
      expect(renderer.root.findAllByProps({ testID: 'pin-drop-target' })).toHaveLength(0);
      const drag = startDrag('playlist-1');
      expect(viewport().props.puukLibraryCanUnpin).toBe(false);
      expect(viewport().props.puukLibraryRows).toEqual([86, 176]);
      expect(renderer.root.findAll(node => node.type === View && node.props.testID === 'pin-drop-target')).toHaveLength(1);
      const target = { x: 110, y: 45 };
      act(() => viewport().props.onPuukLibraryDrag({
        nativeEvent: { phase: 'drop', itemKey: 'playlist-2', ...target },
      }));
      expect(insertPinnedCollection).not.toHaveBeenCalled();
      await act(async () => drag.onFinalize(target, true));
      act(() => drag.onFinalize(target, false));
      expect(insertPinnedCollection).toHaveBeenCalledTimes(1);
      expect(shortcutTitles()).toEqual(['A list', 'Favorites', 'Downloaded']);
      expect(viewport().props.puukLibraryRows).toEqual([]);
      expect(mockNavigation.navigate).not.toHaveBeenCalled();
    });

    it('returns a pinned playlist to its sorted Saved position on drop, once', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      filter('Playlists');
      sort('librarySortByName');
      const saved = keys();
      await select('A list', 'pin');
      expect(keys()).not.toContain('playlist-1');
      const drag = startDrag(2);
      expect(viewport().props.puukLibraryCanUnpin).toBe(true);
      const target = () => StyleSheet.flatten(source('unpin-drop-target').props.style);
      const inactive = target().borderColor;
      const point = { x: 211, y: 310 };
      act(() => drag.onUpdate(point));
      expect(target().borderColor).not.toBe(inactive);
      expect(removePinnedCollection).not.toHaveBeenCalled();
      expect(keys()).not.toContain('playlist-1');
      await act(async () => drag.onFinalize(point, true));
      act(() => drag.onFinalize(point, true));
      expect(removePinnedCollection).toHaveBeenCalledTimes(1);
      expect(removePinnedCollection).toHaveBeenCalledWith({ serverUrl: 'https://puuk.app', userId: 1 }, 'playlist-1');
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
      expect(keys()).toEqual(saved);
      expect(viewport().props.puukLibraryCanUnpin).toBe(false);
      expect(renderer.root.findAllByProps({ testID: 'unpin-drop-target' })).toHaveLength(0);
      expect(mockNavigation.navigate).not.toHaveBeenCalled();
    });

    it.each(['bare', 'storeClient'])('allows dragging the last built-in out and back in %s', async environment => {
      Constants.executionEnvironment = environment;
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const saved = { x: 88, y: 220 };
      const first = startDrag(0);
      await act(async () => first.onFinalize(saved, true));
      expect(source('pin-cell-downloaded')).toBeTruthy();
      expect(keys()).toContain('favorites');
      const last = startDrag(0);
      await act(async () => last.onFinalize(saved, true));
      expect(renderer.root.findAllByProps({ testID: 'library-featured' })).toHaveLength(0);
      expect(keys().slice(0, 2)).toEqual(['favorites', 'downloaded']);
      const back = startDrag('favorites');
      await act(async () => back.onFinalize({ x: 115, y: 44 }, true));
      expect(source('pin-cell-favorites')).toBeTruthy();
      expect(keys()).not.toContain('favorites');
      expect(keys()).toContain('downloaded');
    });

    it('ignores cancelled, out-of-bounds and tab bar drops, and lets the user return to a pin', async () => {
      await act(async () => {
        renderer = renderLibrary(<LibraryScreen currentUser={{ id: 1 }} bottomInset={72} navigation={mockNavigation} />);
      });
      const saved = { x: 63, y: 252 };
      for (const [point, ok] of [[saved, false], [{ x: 62, y: 590 }, true], [{ x: -5, y: 233 }, true], [{ x: 56, y: -11 }, true]]) {
        const drag = startDrag(0);
        act(() => drag.onUpdate(saved));
        act(() => drag.onFinalize(point, ok));
      }
      const drag = startDrag(0);
      act(() => drag.onUpdate(saved));
      await act(async () => drag.onFinalize({ x: 275, y: 46 }, true));
      expect(removePinnedCollection).not.toHaveBeenCalled();
      expect(shortcutTitles()).toEqual(['Downloaded', 'Favorites']);
    });

    it('restores the pinned card when saving a drag to Saved fails', async () => {
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      try {
        await act(async () => { renderer = renderLibrary(screen(1)); });
        const saved = keys();
        removePinnedCollection.mockRejectedValueOnce(new Error('disk full'));
        const drag = startDrag(1);
        await act(async () => drag.onFinalize({ x: 111, y: 387 }, true));
        expect(alert).toHaveBeenCalledWith('Could not save');
        expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
        expect(keys()).toEqual(saved);
      } finally {
        alert.mockRestore();
      }
    });

    it('sends only slot changes in the Expo Go fallback, then uses the exact drop', async () => {
      Constants.executionEnvironment = 'storeClient';
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const pan = startDrag(0);
      runOnJS.mockClear();
      act(() => {
        for (let i = 0; i < 120; i++) pan.onUpdate({ x: 104 + i / 10, y: 55 });
      });
      expect(runOnJS).toHaveBeenCalledTimes(1);
      act(() => pan.onUpdate({ x: 280, y: 55 }));
      expect(runOnJS).toHaveBeenCalledTimes(2);
      // Ignore repeated motion outside the grid, but still allow re-entry on release.
      act(() => {
        pan.onUpdate({ x: 280, y: 220 });
        pan.onUpdate({ x: 280, y: 230 });
      });
      expect(runOnJS).toHaveBeenCalledTimes(3);
      await act(async () => pan.onFinalize({ x: 280, y: 55 }, true));
      expect(movePinnedCollection).toHaveBeenCalledWith(expect.anything(), 'favorites', 'downloaded');
    });

    it('scrolls near the visible edge above the player and stops on cancellation', async () => {
      loadPinnedCollections.mockResolvedValueOnce([
        'favorites', 'downloaded', 'playlist-1', 'playlist-2', 'album-1', 'album-2',
      ]);
      await act(async () => {
        renderer = renderLibrary(<LibraryScreen currentUser={{ id: 1 }} bottomInset={50} navigation={mockNavigation} />);
      });
      const list = renderer.root.findByType(FlatList);
      const scroll = jest.spyOn(list.instance, 'scrollToOffset').mockImplementation(() => {});
      jest.useFakeTimers();
      try {
        const pan = startDrag(0, 190);
        const position = { x: 104, y: 116 };
        act(() => pan.onUpdate(position));
        act(() => { jest.advanceTimersByTime(100); });
        expect(scroll).toHaveBeenCalledWith({ offset: expect.any(Number), animated: false });
        expect(scroll.mock.calls.at(-1)[0].offset).toBeGreaterThan(0);
        act(() => pan.onFinalize(position, false));
        scroll.mockClear();
        act(() => { jest.advanceTimersByTime(100); });
        expect(scroll).not.toHaveBeenCalled();
        expect(movePinnedCollection).not.toHaveBeenCalled();
      } finally {
        scroll.mockRestore();
        jest.useRealTimers();
      }
    });

    it('keeps two fast drops visible while writing and ignores pending writes after switching accounts', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const writes = [];
      movePinnedCollection.mockImplementation(() => new Promise(resolve => writes.push(resolve)));
      const drop = { x: 284, y: 44 };
      const first = startDrag(0);
      act(() => first.onFinalize(drop, true));
      expect(shortcutTitles()).toEqual(['Downloaded', 'Favorites']);
      const second = startDrag(0);
      act(() => second.onFinalize(drop, true));
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
      await act(async () => writes[0](['downloaded', 'favorites']));
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
      loadPinnedCollections.mockResolvedValueOnce(['playlist-2', 'downloaded']);
      await act(async () => renderer.update(screen(2)));
      await act(async () => writes[1](['favorites', 'downloaded']));
      expect(shortcutTitles()).toEqual(['Z list', 'Downloaded']);
    });

    it('moves a built-in into the odd final row and restores the previous order if saving fails', async () => {
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      try {
        await act(async () => { renderer = renderLibrary(screen(1)); });
        await select('A list', 'pin');
        const pan = startDrag(1);
        await act(async () => pan.onFinalize({ x: 284, y: 128 }, true));
        expect(shortcutTitles()).toEqual(['Favorites', 'A list', 'Downloaded']);
        movePinnedCollection.mockRejectedValueOnce(new Error('disk full'));
        loadPinnedCollections.mockResolvedValueOnce(['favorites', 'playlist-1', 'downloaded']);
        const retry = startDrag(0);
        await act(async () => retry.onFinalize({ x: 284, y: 44 }, true));
        expect(alert).toHaveBeenCalledWith('Could not save');
        expect(shortcutTitles()).toEqual(['Favorites', 'A list', 'Downloaded']);
      } finally {
        alert.mockRestore();
      }
    });

    it('moves pins through the card menu and accessibility actions without a separate handle', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const card = () => menu('Favorites').findByType(TouchableOpacity);
      expect(shortcuts().findAllByProps({ testID: 'pin-handle-favorites' })).toHaveLength(0);
      expect(card().props.accessibilityValue.text).toBe('1 of 2');
      expect(card().props.accessibilityActions.map(a => a.name)).toEqual(['menu_actions', 'pinLater']);
      await select('Favorites', 'pinLater');
      expect(shortcutTitles()).toEqual(['Downloaded', 'Favorites']);
      expect(card().props.accessibilityValue.text).toBe('2 of 2');
      await act(async () => card().props.onAccessibilityAction({ nativeEvent: { actionName: 'pinEarlier' } }));
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
      await select('Downloaded', 'unpin');
      expect(menu('Favorites').props.actions.map(a => a.id)).toEqual(['open', 'unpin']);
    });

    it('leaves immediate swipes for the list in Expo Go', async () => {
      Constants.executionEnvironment = 'storeClient';
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const time = jest.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        const pan = panHandlers();
        const manager = { fail: jest.fn(), activate: jest.fn() };
        const touch = y => ({ numberOfTouches: 1, changedTouches: [{ x: 90, y }] });
        source('pin-cell-favorites').props.onTouchStartCapture();
        pan.onTouchesDown(touch(46), manager);
        pan.onTouchesMove(touch(63), manager);
        expect(manager.fail).toHaveBeenCalledTimes(1);
        pan.onTouchesDown(touch(46), manager);
        time.mockReturnValue(1240);
        pan.onTouchesMove(touch(48), manager);
        expect(manager.activate).not.toHaveBeenCalled();
        pan.onTouchesMove(touch(60), manager);
        expect(manager.activate).toHaveBeenCalledTimes(1);
      } finally {
        time.mockRestore();
      }
    });

    it('pins a saved card at its exact drop position, including the final free slot', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      filter('Playlists');
      const pan = startDrag('playlist-1');
      const position = { x: 285, y: 44 };
      act(() => pan.onUpdate(position));
      expect(StyleSheet.flatten(source('pin-cell-downloaded').props.style).transform)
        .toEqual([{ translateX: -180 }, { translateY: 84 }]);
      expect(keys()).toContain('playlist-1');
      expect(insertPinnedCollection).not.toHaveBeenCalled();
      await act(async () => pan.onFinalize(position, true));
      expect(shortcutTitles()).toEqual(['Favorites', 'A list', 'Downloaded']);
      expect(keys()).toEqual(['playlist-2']);
      expect(insertPinnedCollection).toHaveBeenCalledWith(
        { serverUrl: 'https://puuk.app', userId: 1 }, 'playlist-1', 'downloaded',
      );
      const next = startDrag('playlist-2');
      await act(async () => next.onFinalize({ x: 282, y: 130 }, true));
      expect(shortcutTitles()).toEqual(['Favorites', 'A list', 'Downloaded', 'Z list']);
      expect(keys()).toEqual([]);
      expect(mockNavigation.navigate).not.toHaveBeenCalled();
    });

    it('reveals an empty drop target, cancels outside it, and restores a built-in by dropping it', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      await select('Favorites', 'unpin');
      await select('Downloaded', 'unpin');
      const first = startDrag('favorites');
      expect(source('pin-drop-target')).toBeTruthy();
      act(() => first.onUpdate({ x: 52, y: 50 }));
      act(() => first.onFinalize({ x: 52, y: 242 }, true));
      expect(renderer.root.findAllByProps({ testID: 'library-featured' })).toHaveLength(0);
      expect(insertPinnedCollection).not.toHaveBeenCalled();
      const retry = startDrag('downloaded');
      await act(async () => retry.onFinalize({ x: 295, y: 42 }, true));
      expect(shortcutTitles()).toEqual(['Downloaded']);
      expect(keys()).not.toContain('downloaded');
      expect(keys()).toContain('favorites');
    });

    it('restores Saved and the original pins when writing a new drop fails', async () => {
      const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
      try {
        await act(async () => { renderer = renderLibrary(screen(1)); });
        const saved = keys();
        insertPinnedCollection.mockRejectedValueOnce(new Error('disk full'));
        const drag = startDrag('playlist-1');
        await act(async () => drag.onFinalize({ x: 100, y: 46 }, true));
        expect(alert).toHaveBeenCalledWith('Could not save');
        expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
        expect(keys()).toEqual(saved);
        expect(renderer.root.findAllByProps({ testID: 'pin-drop-target' })).toHaveLength(0);
      } finally {
        alert.mockRestore();
      }
    });

    it('cancels a drop if the dragged item is no longer in the saved grid', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const drag = startDrag('album-1');
      filter('Playlists');
      expect(renderer.root.findAllByProps({ testID: 'pin-drop-target' })).toHaveLength(0);
      act(() => drag.onFinalize({ x: 100, y: 46 }, true));
      expect(insertPinnedCollection).not.toHaveBeenCalled();
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
    });

    it('moves pinned items out of Saved across all filters and sorts and returns them on unpin', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const cases = [
        ['Albums', 'Z album', 'album-2'],
        ['Artists', 'Z artist', 'artist-' + artistId],
        ['Playlists', 'Z list', 'playlist-2'],
      ];
      const initialKeys = keys();
      const remaining = [...initialKeys];
      const expected = ['Favorites', 'Downloaded'];
      expect(shortcutTitles()).toEqual(expected);
      const hasPin = title => menu(title).findAllByType(SymbolView).some(node => node.props.name === 'pin.fill');
      for (const [, title, key] of cases) {
        expect(hasPin(title)).toBe(false);
        await select(title, 'pin');
        expected.splice(2, 0, title);
        expect(shortcutTitles()).toEqual(expected);
        remaining.splice(remaining.indexOf(key), 1);
        expect(keys()).toEqual(remaining);
        expect(StyleSheet.flatten(menu(title).findByType(TouchableOpacity).props.style))
          .toMatchObject({ flexDirection: 'row', minHeight: 72 });
        expect(hasPin(title)).toBe(true);
        const pinIcon = menu(title)
          .findAllByType(SymbolView)
          .find(node => node.props.name === 'pin.fill');
        expect(pinIcon.props.tintColor).toBe('#FFDAB9');
        expect(menu(title).findByType(TouchableOpacity).props.accessibilityLabel).toContain('Pinned');
      }
      expect(Haptics.impactAsync).toHaveBeenCalledTimes(3);
      expect(StyleSheet.flatten(shortcuts().props.style)).toMatchObject({ flexWrap: 'wrap' });
      for (const mode of ['librarySortByName', 'librarySortByDate']) {
        sort(mode);
        expect(keys()).toEqual(remaining);
        for (const [label, , key] of cases) {
          filter(label);
          expect(keys()).toHaveLength(1);
          expect(keys()).not.toContain(key);
          expect(shortcutTitles()).toEqual(expected);
        }
        filter('All');
      }
      for (const [label, title, key] of cases) {
        filter(label);
        await select(title, 'unpin');
        expected.splice(expected.indexOf(title), 1);
        expect(shortcutTitles()).toEqual(expected);
        expect(keys()[1]).toBe(key);
        expect(hasPin(title)).toBe(false);
      }
      filter('All');
      expect(keys()).toEqual(initialKeys);
    });

    it('opens and unpins a playlist from its only card, restoring the full grid cover', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      await select('A list', 'pin');
      const matches = () => renderer.root.findAllByType(MenuView)
        .filter(node => node.props.puukPreview?.title === 'A list');
      expect(matches()).toHaveLength(1);
      const shortcut = menu('A list');
      expect(shortcut.findByType('CoverImage').props.previewWidth).toBe(60);
      const title = shortcut.findAllByType(Text).find(node => node.props.children === 'A list');
      expect(title.props.numberOfLines).toBe(2);
      expect(title.props.adjustsFontSizeToFit).toBeFalsy();
      act(() => shortcut.findByType(TouchableOpacity).props.onPress());
      expect(mockNavigation.navigate).toHaveBeenCalledWith('Playlist', { playlistId: 1, playlistName: 'A list' });
      await select('A list', 'unpin');
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
      expect(matches()).toHaveLength(1);
      expect(menu('A list').findByType('CoverImage').props.previewWidth).toBeGreaterThan(60);
      expect(menu('A list').props.actions.map(action => action.id)).toContain('pin');
    });

    it('unpins both built-ins into Saved and restores either from Playlists or search', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const actions = title => menu(title).props.actions.map(action => action.id);
      expect(actions('Favorites')).toEqual(['open', 'unpin', 'pinLater']);
      expect(actions('Downloaded')).toEqual(['open', 'unpin', 'pinEarlier']);
      await select('Favorites', 'unpin');
      expect(shortcutTitles()).toEqual(['Downloaded']);
      expect(keys()[0]).toBe('favorites');
      await select('Downloaded', 'unpin');
      expect(renderer.root.findAllByProps({ testID: 'library-featured' })).toHaveLength(0);
      expect(keys().slice(0, 2)).toEqual(['favorites', 'downloaded']);
      expect(actions('Favorites')).toEqual(['open', 'pin']);
      expect(actions('Downloaded')).toEqual(['open', 'pin']);
      await select('Favorites', 'open');
      expect(mockNavigation.navigate).toHaveBeenCalledWith('Playlist', {
        playlistId: 'favorites', playlistName: 'Favorites',
      });
      await select('Downloaded', 'open');
      expect(mockNavigation.navigate).toHaveBeenCalledWith('Downloaded');

      filter('Playlists');
      sort('librarySortByName');
      expect(keys()).toEqual(['playlist-1', 'downloaded', 'favorites', 'playlist-2']);
      await select('Downloaded', 'pin');
      expect(keys()).not.toContain('downloaded');
      expect(shortcutTitles()).toEqual(['Downloaded']);
      filter('Albums');
      expect(keys()).toEqual(['album-1', 'album-2']);
      const search = term => act(() => renderer.root.findByType(TextInput).props.onChangeText(term));
      search('favorites');
      const hits = () => renderer.root.findAllByType(MenuView)
        .filter(node => node.props.puukPreview?.title === 'Favorites');
      expect(hits()).toHaveLength(1);
      await select('Favorites', 'pin');
      expect(hits()).toHaveLength(1);
      expect(actions('Favorites')).toEqual(['open', 'unpin']);
      search('');
      expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
      filter('All');
      expect(keys()).not.toContain('favorites');
      expect(keys()).not.toContain('downloaded');
    });

    it('shows where all pinned albums went and clears that message on unpin', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      filter('Albums');
      await select('A album', 'pin');
      await select('Z album', 'pin');
      expect(keys()).toEqual([]);
      const message = () => renderer.root.findAllByProps({ children: 'All items in this section are pinned above' });
      expect(message().length).toBeGreaterThan(0);
      await select('A album', 'unpin');
      expect(message()).toHaveLength(0);
      expect(keys()).toEqual(['album-1']);
    });

    it('preserves sharing when a canonical link is available', async () => {
      await act(async () => { renderer = renderLibrary(screen(1)); });
      await select('Z album', 'pin');
      await select('Z artist', 'pin');
      await select('Z album','share');
      await select('Z artist','share');
      expect(presentShareEntity).toHaveBeenCalledWith('https://web.puuk.fun/album/2');
      expect(presentShareEntity).toHaveBeenCalledWith('https://web.puuk.fun/artist/' + artistId);
      expect(menu('A artist').props.actions.map(action => action.id)).toEqual(['open','pin']);
    });

    it('offers pinning in fallback sheets and marks only playlist deletion destructive', async () => {
      Constants.executionEnvironment = 'storeClient';
      const sheet = jest.spyOn(ActionSheetIOS,'showActionSheetWithOptions').mockImplementation(() => {});
      const alert = jest.spyOn(Alert,'alert').mockImplementation(() => {});
      try {
        await act(async () => { renderer = renderLibrary(screen(1)); });
        for (const title of ['Z album','Z artist','Z list']) {
          renderer.root.findAllByType(TouchableOpacity).find(node => node.props.accessibilityLabel?.startsWith(title)).props.onLongPress();
          const [config, choose] = sheet.mock.calls.at(-1);
          expect(config.options).toContain('Pin');
          if (title === 'Z list') {
            expect(config.options[config.destructiveButtonIndex]).toBe('Delete Playlist');
            choose(config.destructiveButtonIndex);
            expect(alert).toHaveBeenCalled();
          } else {
            expect(config.destructiveButtonIndex).toBeUndefined();
            expect(config.options).toContain('Share');
          }
          await act(async () => choose(config.options.indexOf('Pin')));
          expect(shortcuts().findAllByType(TouchableOpacity)[2].props.accessibilityLabel)
            .toContain(`${title}, Pinned`);
        }
        expect(togglePinnedCollection).toHaveBeenCalledTimes(3);
      } finally {
        Constants.executionEnvironment = 'bare';
        alert.mockRestore();
        sheet.mockRestore();
      }
    });

    it('discards earlier pin loads after switching account and server', async () => {
      let finish;
      loadPinnedCollections.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
        .mockResolvedValueOnce(['downloaded', 'playlist-2']);
      await act(async () => { renderer = renderLibrary(screen(1)); });
      await act(async () => renderer.update(screen(2)));
      await act(async () => finish(['album-2']));
      expect(shortcutTitles()).toEqual(['Downloaded', 'Z list']);
      expect(keys()).toContain('favorites');
      const api = require('../../../shared/api/api');
      const previous = api.SERVER_URL;
      try {
        api.SERVER_URL = 'https://other.test';
        await act(async () => renderer.update(screen(2)));
        expect(loadPinnedCollections).toHaveBeenLastCalledWith({ serverUrl:api.SERVER_URL, userId:2 });
        expect(shortcutTitles()).toEqual(['Favorites', 'Downloaded']);
        expect(keys()).not.toContain('favorites');
      } finally {
        api.SERVER_URL = previous;
      }
    });

    it('shows localized fallback labels and a Pinned subtitle when an album has no artist', async () => {
      const { getSettings } = require('../../../shared/storage/settings');
      const original = getSettings.getMockImplementation();
      getSettings.mockImplementation(() => ({ ...original(), language: 'ru' }));
      authFetch.mockImplementation(async path => ({
        ok: true,
        json: async () => path === '/api/artists/saved'
          ? []
          : [{ id: 9, title: 'Unknown Album' }],
      }));
      fetchCatalogWithCache.mockImplementation(async (path, { onData }) => {
        onData([]);
      });
      loadPinnedCollections.mockResolvedValueOnce(['album-9']);
      try {
        await act(async () => { renderer = renderLibrary(screen(1)); });
        const card = menu('Неизвестный альбом');
        expect(card.findByType(TouchableOpacity).props.accessibilityLabel)
          .toBe('Неизвестный альбом, Закреплено');
        expect(
          card
            .findAllByType(Text)
            .map(node => node.props.children)
            .filter(text => typeof text === 'string'),
        ).toEqual(['Неизвестный альбом', 'Закреплено']);
      } finally {
        getSettings.mockImplementation(original);
      }
    });

    it('removes the stored pin when a pinned playlist is deleted', async () => {
      const alert = jest.spyOn(Alert, 'alert').mockImplementation((_t, _m, buttons) => {
        buttons.find(btn => btn.style === 'destructive')?.onPress();
      });
      loadPinnedCollections
        .mockResolvedValueOnce(['playlist-1'])
        .mockResolvedValueOnce([]);
      try {
        await act(async () => { renderer = renderLibrary(screen(1)); });
        expect(shortcutTitles()).toContain('A list');
        await select('A list', 'delete');
        expect(renderer.root.findAllByProps({ testID: 'library-featured' })).toHaveLength(0);
        expect(removePinnedCollection).toHaveBeenCalledWith(
          { serverUrl: 'https://puuk.app', userId: 1 },
          'playlist-1',
        );
      } finally {
        alert.mockRestore();
      }
    });

    it('keeps pinned collections first with pin indicator in library search results', async () => {
      loadPinnedCollections.mockResolvedValueOnce(['album-2']);
      await act(async () => { renderer = renderLibrary(screen(1)); });
      const searchInput = renderer.root.findByType(TextInput);
      await act(async () => { searchInput.props.onChangeText('album'); });
      const cards = renderer.root.findAllByType(MenuView)
        .filter(node => node.props.puukPreview?.title?.includes('album'));
      expect(cards.map(node => node.props.puukPreview.title)).toEqual(['Z album', 'A album']);
      expect(cards.every(card => card.props.puukLibraryKey == null)).toBe(true);
      expect(cards[0].findAllByType(SymbolView).some(node => node.props.name === 'pin.fill')).toBe(true);
      expect(cards[1].findAllByType(SymbolView).some(node => node.props.name === 'pin.fill')).toBe(false);
      await act(async () => { renderer.unmount(); });
    });
  });

  it('uses the native filter with full labels when the iOS view is available', async () => {
    const nativeControl = jest.spyOn(UIManager, 'hasViewManagerConfig')
      .mockImplementation(name => name === 'RNCSegmentedControl');
    authFetch.mockResolvedValue({ ok: true, json: async () => [] });
    fetchCatalogWithCache.mockImplementation(async (endpoint, { onData }) => {
      onData(endpoint === '/api/playlists' ? samplePlaylists : []);
    });
    try {
      let renderer;
      await act(async () => {
        renderer = renderLibrary(<LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />);
      });
      const segments = () => renderer.root.findByType('SegmentedControl').props;
      expect(segments().values).toEqual(['All', 'Albums', 'Playlists', 'Artists']);
      act(() => segments().onChange({ nativeEvent: { selectedSegmentIndex: 2 } }));
      expect(segments().selectedIndex).toBe(2);
      expect(renderer.root.findByType(FlatList).props.data.map(({ type }) => type)).toEqual(['playlist']);
    } finally {
      nativeControl.mockRestore();
    }
  });

  it('finds collections across browse filters and plays tracks from local and unopened collections', async () => {
    jest.useFakeTimers();
    try {
      const offlineTrack = { id: 'local', title: 'Echo (live)', artist: 'A' };
      useDownloaded.mockReturnValue({ collections: [{
        tracks: [offlineTrack], progress: { tracks: [{ trackId: 'local', state: 'ready' }] },
      }] });
      fetchCatalogWithCache.mockImplementation(async (path, { onData }) => {
        if (path === '/api/playlists') onData([{ id: 2, name: 'Echo mix' }]);
        else if (path === '/api/favorites') onData([offlineTrack]);
        else onData([{ id: 'history', title: 'Echo history only' }]);
      });
      authFetch.mockImplementation(async (path) => ({
        ok: true, json: async () => path === '/api/albums/saved'
          ? [{ id: 1, title: 'Echo album' }]
          : { tracks: [offlineTrack, { id: 'remote', title: 'Echoes' }], next_offset: null },
      }));
      const onPlayTrack = jest.fn();
      let renderer;
      await act(async () => {
        renderer = renderLibrary(<LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} onPlayTrack={onPlayTrack} />);
      });
      const list = () => renderer.root.findByType(FlatList).props;
      const input = renderer.root.findByType(TextInput);
      const buttons = () => renderer.root.findAllByType(TouchableOpacity);
      act(() => buttons().find(({ props }) => props.children?.props?.children === 'Albums').props.onPress());
      act(() => input.props.onChangeText('  ECHO '));
      expect(list().data.find((row) => row.type === 'pair').pair.map((item) => item.key)).toEqual(['album-1', 'playlist-2']);
      expect(list().data.filter((row) => row.type === 'track').map((row) => row.track.id)).toEqual(['local']);
      await act(async () => { jest.advanceTimersByTime(250); });
      expect(authFetch).toHaveBeenCalledWith('/api/library/search/tracks?q=echo&offset=0', expect.anything());
      expect(list().data.filter((row) => row.type === 'track').map((row) => row.track.id)).toEqual(['local', 'remote']);
      const playlist = renderer.root.findAllByType(MenuView).find(({ props }) => props.puukPreview?.title === 'Echo mix');
      act(() => playlist.props.onPressAction({ nativeEvent: { event: 'open' } }));
      expect(mockNavigation.navigate).toHaveBeenCalledWith('Playlist', { playlistId: 2, playlistName: 'Echo mix' });
      const remote = renderer.root.findAllByType(TrackRowMenu).find(({ props }) => props.track.id === 'remote');
      act(() => remote.props.onPress());
      expect(onPlayTrack).toHaveBeenCalledWith(expect.objectContaining({ id: 'remote', title: 'Echoes' }));
      act(() => input.props.onChangeText(''));
      expect(renderer.root.findByType(TextInput)).toBe(input);
      expect(list().data.map((item) => item.key)).toEqual(['album-1']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('ignores a superseded request and retries a failed next page without losing matches', async () => {
    jest.useFakeTimers();
    try {
      let finishFirst;
      let firstSignal;
      let nextPageAttempts = 0;
      fetchCatalogWithCache.mockImplementation(async (_, { onData }) => onData([]));
      authFetch.mockImplementation(async (path, { signal }) => {
        if (path === '/api/albums/saved') return { ok: true, json: async () => [] };
        if (path.includes('q=first')) {
          firstSignal = signal;
          return new Promise((resolve) => { finishFirst = resolve; });
        }
        if (path.includes('offset=1') && nextPageAttempts++ === 0) return { ok: false };
        return { ok: true, json: async () => path.includes('offset=1')
          ? { tracks: [{ id: 'b' }], next_offset: null }
          : { tracks: [{ id: 'a' }], next_offset: 1 } };
      });
      let renderer;
      await act(async () => {
        renderer = renderLibrary(<LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />);
      });
      const input = renderer.root.findByType(TextInput);
      const advance = async () => act(async () => { jest.advanceTimersByTime(250); });
      const ids = () => renderer.root.findByType(FlatList).props.data.filter((row) => row.type === 'track').map((row) => row.track.id);
      const press = (label) => act(() => renderer.root.findAllByType(TouchableOpacity)
        .find(({ props }) => props.children?.props?.children === label).props.onPress());
      act(() => input.props.onChangeText('first'));
      await advance();
      act(() => input.props.onChangeText('second'));
      expect(firstSignal.aborted).toBe(true);
      await advance();
      await act(async () => finishFirst({ ok: true, json: async () => ({ tracks: [{ id: 'old' }] }) }));
      expect(ids()).toEqual(['a']);
      press('Show more tracks');
      await advance();
      expect(ids()).toEqual(['a']);
      press('Retry');
      await advance();
      expect(ids()).toEqual(['a', 'b']);
    } finally {
      jest.useRealTimers();
    }
  });

  it('renders two compact featured buttons and no duplicate recent history strip', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => [] });
    fetchCatalogWithCache.mockImplementation(async (endpoint, { onData }) => {
      onData(endpoint === '/api/history' ? sampleHistory : []);
    });
    const ready = { trackId: 'offline-one', state: 'ready' };
    const offlineCover = 'https://puuk.app/api/cover/offline-one';
    useDownloaded.mockReturnValue({
      collections: [
        {
          progress: { tracks: [{ trackId: 'pending', state: 'queued' }, ready] },
          tracks: [{ coverArt: 'https://puuk.app/api/cover/pending' }, { coverArt: offlineCover }],
        },
        { progress: { tracks: [ready] } },
      ],
    });
    let renderer;
    await act(async () => {
      renderer = renderLibrary(<LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />);
    });
    const buttons = () => renderer.root.findAllByType(TouchableOpacity);
    const button = (label) => buttons().find(({ props }) => props.accessibilityLabel === label);
    expect(renderer.root.findAllByType(ScrollView).some(({ props }) => props.horizontal)).toBe(false);
    expect(button('All history')).toBeUndefined();
    expect(renderer.root.findAllByProps({ children: 'Recent Song 1' })).toHaveLength(0);
    const favoritesCard = button('Favorites, Pinned, 0 tracks');
    expect(favoritesCard.findByProps({ source: require('../../../assets/favorites-cover.jpg') })).toBeDefined();
    const downloadedCard = button('Downloaded, Pinned, 1 track offline');
    expect(downloadedCard.findByProps({ source: require('../../../assets/downloads-cover.jpg') })).toBeDefined();
    act(() => downloadedCard.props.onPress());
    expect(mockNavigation.navigate).toHaveBeenCalledWith('Downloaded');
    for (const card of [favoritesCard, downloadedCard]) {
      expect(StyleSheet.flatten(card.props.style)).toMatchObject({
        flexDirection: 'row', minHeight: 72, backgroundColor: '#1C1C1E', borderCurve: 'continuous',
      });
      expect(card.findByType('CoverImage').props.previewWidth).toBe(60);
    }
    act(() => favoritesCard.props.onPress());
    expect(mockNavigation.navigate).toHaveBeenCalledWith('Playlist', {
      playlistId: 'favorites', playlistName: 'Favorites',
    });
  });

  it('показывает кэшированные данные мгновенно (SWR) без зависания на индикаторе загрузки', async () => {
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/favorites' && options?.onData) {
        options.onData(sampleFavorites);
      }
      if (endpoint === '/api/playlists' && options?.onData) {
        options.onData(samplePlaylists);
      }
      if (endpoint === '/api/history' && options?.onData) {
        options.onData(sampleHistory);
      }
      return { data: [], fromCache: true, isStale: false };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen
          navigation={mockNavigation}
          currentUser={{ id: 1, name: 'Alice' }}
        />,
      );
    });

    // Индикатор загрузки не должен отображаться, так как кэшированные данные уже доступны
    const indicators = renderer.root.findAllByType(TabContentPlaceholder);
    expect(indicators).toHaveLength(0);

    // Проверяем наличие текста из кэша
    const playlistNodes = renderer.root.findAll(
      (node) => node.props.children === 'Chill Vibes',
    );
    expect(playlistNodes.length).toBeGreaterThan(0);

    const playlistMenu = renderer.root
      .findAllByType(MenuView)
      .find(({ props }) => props.puukPreview?.title === 'Chill Vibes');
    expect(playlistMenu.props.puukPreview.subtitle).toBe('5 tracks');
    expect(playlistMenu.props.actions.map(({ id }) => id)).toEqual([
      'open',
      'pin',
      'edit',
      'delete',
    ]);
    playlistMenu.props.onPressAction({ nativeEvent: { event: 'open' } });
    expect(mockNavigation.navigate).toHaveBeenCalledWith('Playlist', {
      playlistId: 'pl-1',
      playlistName: 'Chill Vibes',
    });
    playlistMenu.props.onPressAction({ nativeEvent: { event: 'edit' } });
    expect(mockNavigation.navigate).toHaveBeenCalledWith('PlaylistEdit', {
      playlistId: 'pl-1',
      playlistName: 'Chill Vibes',
    });

    const historyNodes = renderer.root.findAll(
      (node) => node.props.children === 'Recent Song 1',
    );
    expect(historyNodes).toHaveLength(0);
  });

  it('обновляет состояние при поступлении свежих данных по сети', async () => {
    let historyCallback;
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/history') {
        historyCallback = options.onData;
        options.onData([
          { id: 'hist-initial', title: 'Cached Song', artist: 'Artist' },
        ]);
      }
      return { data: [], fromCache: true, isStale: true };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen showHistory navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Cached Song').length,
    ).toBeGreaterThan(0);

    // Приходят свежие данные по сети
    await act(async () => {
      if (historyCallback) {
        historyCallback([
          { id: 'hist-fresh', title: 'Network Fresh Song', artist: 'Artist' },
        ]);
      }
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Cached Song').length,
    ).toBe(0);
    expect(
      renderer.root.findAll((n) => n.props.children === 'Network Fresh Song')
        .length,
    ).toBeGreaterThan(0);
  });

  it('частичный сбой одного ресурса (/api/history) не ломает отображение остальных (Promise.allSettled)', async () => {
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/favorites') {
        if (options?.onData) options.onData(sampleFavorites);
        return { data: sampleFavorites };
      }
      if (endpoint === '/api/playlists') {
        if (options?.onData) options.onData(samplePlaylists);
        return { data: samplePlaylists };
      }
      if (endpoint === '/api/history') {
        throw new Error('500 Internal Server Error in history');
      }
      return { data: [] };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    // Экран не должен зависнуть на ActivityIndicator
    const indicators = renderer.root.findAllByType(TabContentPlaceholder);
    expect(indicators).toHaveLength(0);

    // Плейлисты и избранное должны успешно отрендериться
    expect(
      renderer.root.findAll((n) => n.props.children === 'Chill Vibes').length,
    ).toBeGreaterThan(0);
    expect(
      renderer.root.findAll((n) => n.props.children === 'Favorites').length,
    ).toBeGreaterThan(0);
  });

  it('refreshes only shared history on hide and undo while the library is covered', async () => {
    const currentUser = { id: 17 };
    const pending = [];
    fetchCatalogWithCache.mockImplementation((endpoint, options) => {
      if (endpoint === '/api/history') return new Promise(resolve => {
        pending.push({ ...options, resolve });
      });
      options.onData([]);
      return Promise.resolve();
    });
    authFetch.mockImplementation(async () => ({ ok: true, json: async () => [] }));
    function HistoryProbe() {
      return <Text testID="history-fallback">{useLibraryListening().history.map(track => track.id).join(',')}</Text>;
    }
    const screen = active => (
      <LibraryListeningProvider userId={17}>
        <LibraryTab navigation={mockNavigation} currentUser={currentUser} isActive={active} />
        <HistoryProbe />
      </LibraryListeningProvider>
    );
    let renderer;
    await act(async () => { renderer = renderLibrary(screen(true)); });
    await act(async () => renderer.update(screen(false)));
    const playlists = fetchCatalogWithCache.mock.calls.find(([url]) => url === '/api/playlists')[1];
    fetchCatalogWithCache.mockClear();
    authFetch.mockClear();
    const visibility = (userId, visible) =>
      DeviceEventEmitter.emit('PUUK_HISTORY_CHANGED', { userId, item: { history_id: 8 }, visible });
    await act(async () => visibility(99, false));
    expect(fetchCatalogWithCache).not.toHaveBeenCalled();
    await act(async () => visibility(17, false));
    await act(async () => visibility(17, true));
    expect(fetchCatalogWithCache.mock.calls.map(([url]) => url)).toEqual(['/api/history', '/api/history']);
    expect(authFetch).not.toHaveBeenCalled();
    expect(playlists.signal.aborted).toBe(false);
    const [initial, hide, undo] = pending;
    expect(initial.signal.aborted).toBe(true);
    expect(hide.signal.aborted).toBe(true);
    expect(undo).toMatchObject({ forceRefresh: true, userId: 17, key: 'history' });
    // Reopening the tab while the undo is in flight should share its fresh result.
    await act(async () => renderer.update(screen(true)));
    expect(pending).toHaveLength(3);
    expect(undo.signal.aborted).toBe(false);
    await act(async () => {
      undo.onData(sampleHistory);
      undo.resolve();
      hide.onData([]);
      hide.resolve();
      initial.onData([]);
      initial.resolve();
    });
    expect(renderer.root.findByProps({ testID: 'history-fallback' }).props.children).toBe('hist-1');
  });

  it('pull-to-refresh передаёт forceRefresh=true во все 3 вызова fetchCatalogWithCache', async () => {
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (options?.onData) options.onData([]);
      return { data: [] };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    fetchCatalogWithCache.mockClear();

    // Находим RefreshControl и вызываем onRefresh
    const refreshControl = renderer.root.findByType(RefreshControl);
    expect(refreshControl).toBeDefined();

    await act(async () => {
      refreshControl.props.onRefresh();
    });

    expect(fetchCatalogWithCache).toHaveBeenCalledTimes(3);
    expect(fetchCatalogWithCache).toHaveBeenCalledWith(
      '/api/favorites',
      expect.objectContaining({ forceRefresh: true, userId: 1 }),
    );
    expect(fetchCatalogWithCache).toHaveBeenCalledWith(
      '/api/playlists',
      expect.objectContaining({ forceRefresh: true, userId: 1 }),
    );
    expect(fetchCatalogWithCache).toHaveBeenCalledWith(
      '/api/history',
      expect.objectContaining({ forceRefresh: true, userId: 1 }),
    );
  });

  it('при смене пользователя активные запросы отменяются и списки очищаются', async () => {
    let capturedUser1Signal;
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (options.userId === 1) {
        capturedUser1Signal = options.signal;
        return new Promise(() => {}); // in flight
      }
      if (options.userId === 2) {
        if (endpoint === '/api/playlists' && options?.onData) {
          options.onData([{ id: 'pl-user2', name: 'User 2 Playlist' }]);
        }
        return { data: [] };
      }
      return { data: [] };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    expect(capturedUser1Signal).toBeDefined();
    expect(capturedUser1Signal.aborted).toBe(false);

    // Смена пользователя на User 2
    await act(async () => {
      renderer.update(
        <LibraryScreen navigation={mockNavigation} currentUser={{ id: 2 }} />,
      );
    });

    // Запрос User 1 должен быть отменен
    expect(capturedUser1Signal.aborted).toBe(true);

    // В интерфейсе должны быть данные User 2
    expect(
      renderer.root.findAll((n) => n.props.children === 'User 2 Playlist')
        .length,
    ).toBeGreaterThan(0);
  });

  it('при logout (currentUser=null) списки очищаются и запросы не выполняются', async () => {
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (options?.onData) options.onData(samplePlaylists);
      return { data: samplePlaylists };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Chill Vibes').length,
    ).toBeGreaterThan(0);

    fetchCatalogWithCache.mockClear();

    // Logout
    await act(async () => {
      renderer.update(
        <LibraryScreen navigation={mockNavigation} currentUser={null} />,
      );
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Chill Vibes').length,
    ).toBe(0);
    expect(fetchCatalogWithCache).not.toHaveBeenCalled();
  });

  it('убирает сердце в истории после снятия лайка и обновляет кэш избранного', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => [] });
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/favorites' && options?.onData) {
        options.onData([sampleHistory[0]]);
      }
      if (endpoint === '/api/history' && options?.onData) {
        options.onData(sampleHistory);
      }
      if (endpoint === '/api/history/plays') {
        options.onData({ items: [{ ...sampleHistory[0], history_id: 1 }], next_cursor: null });
      }
      return { data: [] };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen showHistory navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Recent Song 1').length,
    ).toBeGreaterThan(0);

    const like = (label) => renderer.root.findAllByType(TouchableOpacity)
      .find(({ props }) => props.accessibilityLabel === label);
    await act(async () => { await like('Remove from Favorites').props.onPress(); });
    expect(like('Remove from Favorites')).toBeUndefined();
    expect(like('Add to Favorites')).toBeUndefined();

    expect(setCachedCatalog).toHaveBeenCalledWith(
      'favorites',
      expect.any(Array),
      expect.objectContaining({ userId: 1 }),
    );
    expect(authFetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/tracks/'),
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('undo from a previous history screen restores only the removed play on the reopened screen', async () => {
    const plays = [2, 1].map(history_id => ({ ...sampleHistory[0], history_id }));
    let visible = true;
    fetchCatalogWithCache.mockImplementation(async (endpoint, { onData }) => {
      if (endpoint === '/api/history/plays') onData({ items: visible ? plays : plays.slice(1), next_cursor: null });
    });
    authFetch.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/history/plays/2') visible = options.body.visible;
      return { ok: true, json: async () => [] };
    });
    const showUndo = jest.fn();
    const render = opened => (
      <TrackCardContext.Provider value={{ showUndo }}>
        <LibraryScreen showHistory={opened} navigation={mockNavigation} currentUser={{ id: 1 }} />
      </TrackCardContext.Provider>
    );
    let renderer;
    await act(async () => { renderer = renderLibrary(render(true)); });
    const list = () => renderer.root.findByType(ListeningHistoryScreen).findByType(FlatList).props;
    const ids = () => list().data.map(row => row.history_id);
    const row = renderer.root.findByType(ListeningHistoryScreen)
      .find(node => node.props.swipeRemove && node.props.track?.history_id === 2);
    await act(async () => { await row.props.swipeRemove.onPress(); });
    expect(ids()).toEqual([1]);
    expect(showUndo).toHaveBeenCalledWith('historyEntryRemoved', expect.any(Function));
    await act(async () => { renderer.update(render(false)); });
    await act(async () => { renderer.update(render(true)); });
    expect(ids()).toEqual([1]);
    await act(async () => { await showUndo.mock.calls[0][1](); });
    expect(ids()).toEqual([2, 1]);
  });

  it('loads older plays including repeats and retries the failed page without replacing the list', async () => {
    const cursor = { before_time: '2026-01-02T00:00:00+00:00', before_id: 2 };
    const first = { ...sampleHistory[0], history_id: 2 };
    fetchCatalogWithCache.mockImplementation(async (endpoint, { onData }) => {
      if (endpoint === '/api/history/plays') onData({ items: [first], next_cursor: cursor });
    });
    authFetch.mockResolvedValueOnce({ ok: false }).mockResolvedValueOnce({
      ok: true, json: async () => ({ items: [{ ...first, history_id: 1 }], next_cursor: null }),
    });
    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryListeningProvider userId={1}><ListeningHistoryScreen userId={1} /></LibraryListeningProvider>,
      );
    });
    const list = () => renderer.root.findByType(FlatList).props;
    await act(async () => { list().onEndReached(); });
    expect(list().data).toEqual([first]);
    const retry = renderer.root.findAllByType(TouchableOpacity)
      .find(({ props }) => props.children?.props?.children === 'Retry');
    await act(async () => { await retry.props.onPress(); });
    expect(list().data.map(list().keyExtractor)).toEqual(['2', '1']);
    const [url] = authFetch.mock.calls[0];
    expect(new URL(url, 'https://puuk.app').searchParams.get('before_time')).toBe(cursor.before_time);
    expect(authFetch.mock.calls[1][0]).toBe(url);
    act(() => { list().onEndReached(); });
    expect(authFetch).toHaveBeenCalledTimes(2);
  });

  it('updates elapsed time on the same history entry without re-keying the row', async () => {
    jest.useFakeTimers();
    try {
      const entry = { ...sampleHistory[0], history_id: 0, played_at: new Date().toISOString() };
      fetchCatalogWithCache.mockImplementation(async (endpoint, { onData }) => {
        if (endpoint === '/api/history/plays') onData({ items: [entry], next_cursor: null });
      });
      const screen = () => (
        <LibraryListeningProvider userId={1}><ListeningHistoryScreen userId={1} /></LibraryListeningProvider>
      );
      let renderer;
      await act(async () => { renderer = renderLibrary(screen()); });
      const list = () => renderer.root.findByType(FlatList).props;
      const before = list();
      expect(before.data.map(before.keyExtractor)).toEqual(['0']);
      expect(renderer.root.findAllByProps({ meta: 'Just now' }).length).toBeGreaterThan(0);
      jest.setSystemTime(Date.now() + 61000);
      await act(async () => { renderer.update(screen()); });
      expect(renderer.root.findAllByProps({ meta: '1m ago' }).length).toBeGreaterThan(0);
      expect(list().data).toBe(before.data);
      expect(list().keyExtractor).toBe(before.keyExtractor);
      expect(list().renderItem).toBe(before.renderItem);
    } finally {
      jest.useRealTimers();
    }
  });

  it('shares an older history label only within the same local day and language', async () => {
    const { getSettings } = require('../../../shared/storage/settings');
    const original = getSettings.getMockImplementation();
    const times = [new Date(2020, 0, 3, 13), new Date(2020, 0, 3, 1), new Date(2020, 0, 2, 23)];
    const items = times.map((date, index) => ({
      ...sampleHistory[0], history_id: index, played_at: date.toISOString(),
    }));
    fetchCatalogWithCache.mockImplementation(async (endpoint, { onData }) => {
      if (endpoint === '/api/history/plays') onData({ items, next_cursor: null });
    });
    const screen = () => (
      <LibraryListeningProvider userId={1}><ListeningHistoryScreen userId={1} /></LibraryListeningProvider>
    );
    const expected = language => times.map(date =>
      date.toLocaleDateString(language, { day: 'numeric', month: 'short' }));
    const format = jest.spyOn(Date.prototype, 'toLocaleDateString');
    let renderer;
    try {
      for (const language of ['en', 'ru']) {
        getSettings.mockImplementation(() => ({ ...original(), language }));
        await act(async () => {
          if (renderer) renderer.update(screen());
          else renderer = renderLibrary(screen());
        });
        const { data, renderItem } = renderer.root.findByType(FlatList).props;
        const labels = expected(language);
        format.mockClear();
        expect(data.map(item => renderItem({ item }).props.meta)).toEqual(labels);
        expect(format).toHaveBeenCalledTimes(2);
      }
    } finally {
      if (renderer) act(() => renderer.unmount());
      format.mockRestore();
      getSettings.mockImplementation(original);
    }
  });

  it('событие PUUK_TRACK_DELETED удаляет трек из списков и обновляет кэш', async () => {
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/favorites' && options?.onData) {
        options.onData(sampleFavorites);
      }
      if (endpoint === '/api/history' && options?.onData) {
        options.onData(sampleHistory);
      }
      return { data: [] };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen showHistory navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Recent Song 1').length,
    ).toBeGreaterThan(0);

    // Генерируем событие удаления трека
    await act(async () => {
      DeviceEventEmitter.emit('PUUK_TRACK_DELETED', { id: 'hist-1' });
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Recent Song 1').length,
    ).toBe(0);
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'history',
      [],
      expect.objectContaining({ userId: 1 }),
    );
  });

  it('событие PUUK_TRACK_UPDATED обновляет метаданные трека в списках и кэше', async () => {
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/history' && options?.onData) {
        options.onData(sampleHistory);
      }
      return { data: [] };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen showHistory navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Recent Song 1').length,
    ).toBeGreaterThan(0);

    // Генерируем событие обновления трека
    await act(async () => {
      DeviceEventEmitter.emit('PUUK_TRACK_UPDATED', {
        id: 'hist-1',
        title: 'Renamed Song',
      });
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Renamed Song').length,
    ).toBeGreaterThan(0);
    expect(setCachedCatalog).toHaveBeenCalledWith(
      'history',
      expect.arrayContaining([
        expect.objectContaining({ id: 'hist-1', title: 'Renamed Song' }),
      ]),
      expect.objectContaining({ userId: 1 }),
    );
  });

  it('нормализует legacy track_id, сохраняет все поля и генерирует fallback coverArt', async () => {
    let historyTransform;
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/history') {
        historyTransform = options.transform;
        const rawTracks = [
          {
            track_id: 'legacy-hist-99',
            title: 'Vintage Track',
            artist: 'Vintage Artist',
            album: 'Cassette Master',
            year: 1989,
            genre: 'Retrowave',
            duration: 240,
            played_at: new Date().toISOString(),
          },
        ];
        const transformed = options.transform(rawTracks);
        if (options.onData) options.onData(transformed);
      }
      return { data: [] };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen showHistory navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    // Check transformation
    expect(historyTransform).toBeDefined();
    const rawSingle = [
      {
        track_id: 'sample-raw-1',
        title: 'Raw Title',
        album: 'Preserved Album',
        year: 2020,
      },
    ];
    const transformed = historyTransform(rawSingle);
    expect(transformed[0].id).toBe('sample-raw-1');
    expect(transformed[0].track_id).toBe('sample-raw-1');
    expect(transformed[0].album).toBe('Preserved Album');
    expect(transformed[0].year).toBe(2020);
    expect(transformed[0].coverArt).toBe(
      'https://puuk.app/api/cover/sample-raw-1',
    );

    // Check rendered elements
    expect(
      renderer.root.findAll((n) => n.props.children === 'Vintage Track').length,
    ).toBeGreaterThan(0);
    const coverImage = renderer.root.findByProps({
      source: 'https://puuk.app/api/cover/legacy-hist-99',
    });
    expect(coverImage).toBeDefined();
  });

  it('корректно формирует fallback coverArt для трека с числовым ID 0', async () => {
    fetchCatalogWithCache.mockImplementation(async (endpoint, options) => {
      if (endpoint === '/api/history') {
        const rawTracks = [
          {
            id: 0,
            title: 'Zero ID Track',
            artist: 'Zero Artist',
            played_at: new Date().toISOString(),
          },
        ];
        const transformed = options.transform
          ? options.transform(rawTracks)
          : rawTracks;
        if (options.onData) options.onData(transformed);
      }
      return { data: [] };
    });

    let renderer;
    await act(async () => {
      renderer = renderLibrary(
        <LibraryScreen showHistory navigation={mockNavigation} currentUser={{ id: 1 }} />,
      );
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Zero ID Track').length,
    ).toBeGreaterThan(0);
    const coverImage = renderer.root.findByProps({
      source: 'https://puuk.app/api/cover/0',
    });
    expect(coverImage).toBeDefined();
  });
});
