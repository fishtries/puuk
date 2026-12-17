import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import {
  DeviceEventEmitter,
  RefreshControl,
  ScrollView,
  FlatList,
  StyleSheet,
  TextInput,
  TouchableOpacity,
  UIManager,
  View,
} from 'react-native';
import TabContentPlaceholder from '../../../shared/components/TabContentPlaceholder';
import LibraryTab from '../LibraryScreen';
import { LibraryListeningProvider } from '../LibraryListeningContext';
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

jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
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
      expect(cards.slice(0, 2).map(card => card.props.previewWidth)).toEqual([48, 48]);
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
    const favoritesCard = button('Favorites, 0 tracks');
    expect(favoritesCard.findByProps({ source: require('../../../assets/favorites-cover.jpg') })).toBeDefined();
    const downloadedCard = button('Downloaded, 1 track offline');
    expect(downloadedCard.findByProps({ source: require('../../../assets/downloads-cover.jpg') })).toBeDefined();
    act(() => downloadedCard.props.onPress());
    expect(mockNavigation.navigate).toHaveBeenCalledWith('Downloaded');
    for (const card of [favoritesCard, downloadedCard]) {
      expect(StyleSheet.flatten(card.props.style)).toMatchObject({
        flexDirection: 'row', minHeight: 72, backgroundColor: '#1C1C1E', borderCurve: 'continuous',
      });
      expect(card.findByType('CoverImage').props.previewWidth).toBe(48);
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
    await act(async () => { await list().renderItem({ item: list().data[0] }).props.swipeRemove.onPress(); });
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
