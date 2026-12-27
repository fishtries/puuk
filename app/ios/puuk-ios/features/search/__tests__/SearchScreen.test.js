import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, AppState, Dimensions, FlatList, Keyboard, ScrollView, TextInput, TouchableOpacity, Text } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import ArtistPreviewMenu from '../../../shared/components/ArtistPreviewMenu';
import TabContentPlaceholder from '../../../shared/components/TabContentPlaceholder';
import SearchScreen from '../SearchScreen';
import SearchTracksScreen from '../SearchTracksScreen';
import { GenreWaveCapsule } from '../GenreMixScreens';
import { SearchHistoryProvider, useSearchHistory } from '../useSearchHistory';
import * as Storage from '../historyStorage';
import { authFetch, getAuthSessionGeneration } from '../../../shared/api/api';

jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  authFetch: jest.fn(),
  getAuthSessionGeneration: jest.fn().mockReturnValue(1),
}));

jest.mock('../../../shared/storage/settings', () => ({
  getSettings: jest.fn(() => ({ accentColor: '#FFDAB9' })),
  addSettingsListener: jest.fn(() => () => {}),
}));

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 34 }) }));
jest.mock('../historyStorage', () => ({
  getItemAsync: jest.fn().mockResolvedValue(null),
  setItemAsync: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: {
      createAnimatedComponent: (Comp) => Comp,
      View,
    },
    FadeIn: {
      duration: () => ({}),
    },
    FadeOut: {
      duration: () => ({}),
    },
    FadeInDown: {
      duration: () => ({ delay: () => ({}) }),
      delay: () => ({ duration: () => ({}) }),
    },
    FadeInRight: {
      duration: () => ({ delay: () => ({}) }),
      delay: () => ({ duration: () => ({}) }),
    },
    LinearTransition: {
      springify: () => ({}),
    },
  };
});

describe('SearchScreen - Stage 8 Slice 4 track normalization & identity', () => {
  const mockNavigation = {
    navigate: jest.fn(),
    addListener: () => () => {},
  };

  beforeEach(() => {
    jest.clearAllMocks();
    authFetch.mockReset();
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('only portraits crossing the viewport change on scroll, including after search and rotation', async () => {
    const previousState = AppState.currentState;
    const window = Dimensions.get('window');
    const motion = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const families = ['First', 'Second'].map((name_en, i) => ({ id: name_en, name_en, track_count: 2 - i }));
    const commits = jest.fn();
    let tree;
    try {
      AppState.currentState = 'active';
      Dimensions.set({ window: { ...window, width: 390, height: 600 } });
      await act(async () => {
        tree = TestRenderer.create(
          <React.Profiler id="search" onRender={commits}>
            <SearchScreen navigation={mockNavigation} genreCatalog={{ families }} />
          </React.Profiler>,
        );
      });
      const scrollView = () => tree.root.findByType(ScrollView).props;
      const scroll = y => act(() => scrollView().onScroll({ nativeEvent: { contentOffset: { y } } }));
      const layout = (y, height) => ({ nativeEvent: { layout: { y, height } } });
      const grid = () => tree.root.findByProps({ testID: 'genre-family-grid' });
      const measure = () => act(() => {
        grid().props.onLayout(layout(20, 800));
        tree.root.findByProps({ accessibilityLabel: 'First' }).props.onLayout(layout(0, 80));
        tree.root.findByProps({ accessibilityLabel: 'Second' }).props.onLayout(layout(680, 80));
      });
      const active = () => tree.root.findAllByType(GenreWaveCapsule)
        .filter(node => node.props.isActive).map(node => node.props.item.id);
      expect(scrollView().scrollEventThrottle).toBe(100);
      measure();
      expect(active()).toEqual(['First']);
      commits.mockClear();
      scroll(-0.25);
      scroll(99.75);
      expect(commits).not.toHaveBeenCalled();
      scroll(100);
      expect(active()).toEqual([]);
      scroll(100.25);
      expect(active()).toEqual(['Second']);
      const input = tree.root.findByType(TextInput);
      act(() => input.props.onFocus());
      commits.mockClear();
      scroll(0);
      expect(commits).not.toHaveBeenCalled();
      act(() => input.props.onChangeText('test'));
      commits.mockClear();
      scroll(130);
      expect(commits).not.toHaveBeenCalled();
      await act(async () => { tree.root.findByProps({ accessibilityLabel: 'Cancel' }).props.onPress(); });
      measure();
      expect(active()).toEqual(['Second']);
      act(() => Dimensions.set({ window: { ...window, width: 640, height: 570 } }));
      expect(active()).toEqual([]);
      act(() => grid().props.onLayout(layout(19.75, 800)));
      expect(active()).toEqual(['Second']);
    } finally {
      act(() => tree?.unmount());
      AppState.currentState = previousState;
      Dimensions.set({ window });
      motion.mockRestore();
    }
  });

  test('switching accounts hides the previous history during restore and ignores stale edits', async () => {
    let current;
    let resolveNext;
    const Probe = () => {
      current = useSearchHistory();
      return null;
    };
    const account = id => (
      <SearchHistoryProvider userId={id} serverUrl="https://puuk.app">
        <Probe />
      </SearchHistoryProvider>
    );
    Storage.getItemAsync
      .mockResolvedValueOnce(JSON.stringify({ queries: ['Jungle'] }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveNext = resolve; }));
    let renderer;
    await act(async () => { renderer = TestRenderer.create(account(1)); });
    try {
      const previous = current;
      expect(previous.history.queries).toEqual(['Jungle']);
      await act(async () => { renderer.update(account(2)); });
      expect(current.isRestoring).toBe(true);
      expect(current.history).toEqual({ queries: [], findings: [] });
      await act(async () => {
        previous.save('Old profile');
        resolveNext(JSON.stringify({ queries: ['Ambient'] }));
      });
      expect(Storage.setItemAsync).not.toHaveBeenCalled();
      expect(current.history.queries).toEqual(['Ambient']);
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('a queued edit cannot recreate deleted searches after logout', async () => {
    let history;
    let finishRead;
    function Probe() { history = useSearchHistory(); return null; }
    Storage.getItemAsync.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchHistoryProvider userId={1} serverUrl="https://puuk.app"><Probe /></SearchHistoryProvider>,
      );
    });
    try {
      history.save('Unfinished');
      getAuthSessionGeneration.mockReturnValue(2);
      await act(async () => finishRead(JSON.stringify({ queries: ['Private'] })));
      expect(Storage.setItemAsync).not.toHaveBeenCalled();
      expect(history.history.queries).toEqual([]);
    } finally {
      getAuthSessionGeneration.mockReturnValue(1);
      act(() => renderer.unmount());
    }
  });

  test('keeps search available while history is restoring and clears the placeholder on read failure', async () => {
    let reject;
    Storage.getItemAsync.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchHistoryProvider userId={1} serverUrl="https://puuk.app">
          <SearchScreen navigation={mockNavigation} />
        </SearchHistoryProvider>,
      );
    });
    try {
      expect(renderer.root.findAllByType(TextInput)).toHaveLength(1);
      expect(renderer.root.findAllByType(TabContentPlaceholder)).toHaveLength(0);
      act(() => renderer.root.findByType(TextInput).props.onFocus());
      expect(renderer.root.findAllByType(TabContentPlaceholder)).toHaveLength(1);
      await act(async () => reject(new Error('Read failed')));
      expect(renderer.root.findAllByType(TabContentPlaceholder)).toHaveLength(0);
      expect(renderer.root.findAllByProps({ testID: 'search-history-empty' }).length).toBeGreaterThan(0);
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('Clear after a result menu keeps history through delayed keyboard dismissal until Cancel', async () => {
    Storage.getItemAsync.mockResolvedValueOnce(JSON.stringify({ queries: ['Jungle'] }));
    const events = {};
    const listeners = jest.spyOn(Keyboard, 'addListener').mockImplementation((name, callback) => {
      events[name] = callback;
      return { remove: jest.fn() };
    });
    let tree;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <SearchHistoryProvider userId={1} serverUrl="https://puuk.app">
            <SearchScreen navigation={mockNavigation} />
          </SearchHistoryProvider>,
        );
      });
      const input = tree.root.findByType(TextInput);
      const has = children => tree.root.findAllByProps({ children }).length > 0;
      const clear = () => tree.root.findByProps({ accessibilityLabel: 'Clear search' }).props.onPress();
      act(() => {
        input.props.onFocus();
        input.props.onChangeText('love');
        input.props.onBlur();
      });
      act(clear);
      expect(input.instance.focus).toHaveBeenCalled();
      expect(has('Search history')).toBe(true);
      // The menu can dismiss after Clear without sending a fresh focus event.
      act(() => {
        jest.advanceTimersByTime(900);
        events.keyboardDidHide();
        input.props.onBlur();
      });
      expect(has('Search history')).toBe(true);
      expect(has('Genre Mixes')).toBe(false);
      expect(tree.root.findByProps({ accessibilityLabel: 'Cancel' })).toBeTruthy();
      act(() => input.props.onFocus());
      act(() => {
        input.props.onBlur();
        events.keyboardDidHide();
      });
      expect(has('Search history')).toBe(true);
      act(() => tree.root.findByProps({ accessibilityLabel: 'Cancel' }).props.onPress());
      expect(has('Genre Mixes')).toBe(true);
      expect(has('Search history')).toBe(false);
    } finally {
      listeners.mockRestore();
      act(() => tree.unmount());
    }
  });

  test('typing activates search and leaving the tab resets empty history to genres', async () => {
    const listeners = new Map();
    const navigation = {
      ...mockNavigation,
      addListener: (event, callback) => {
        listeners.set(event, callback);
        return () => listeners.delete(event);
      },
    };
    let tree;
    await act(async () => { tree = TestRenderer.create(<SearchScreen navigation={navigation} />); });
    try {
      const input = tree.root.findByType(TextInput);
      act(() => input.props.onChangeText('love'));
      act(() => input.props.onChangeText(''));
      expect(tree.root.findByProps({ testID: 'search-history-empty' })).toBeTruthy();
      expect(tree.root.findByProps({ accessibilityLabel: 'Cancel' })).toBeTruthy();
      act(() => listeners.get('blur')());
      act(() => listeners.get('focus')());
      expect(tree.root.findAllByProps({ testID: 'search-history-empty' })).toHaveLength(0);
      expect(tree.root.findAllByProps({ accessibilityLabel: 'Cancel' })).toHaveLength(0);
      expect(tree.root.findAllByProps({ children: 'Genre Mixes' }).length).toBeGreaterThan(0);
    } finally {
      act(() => tree.unmount());
    }
  });

  test('shows search history immediately on empty focus, hides it while typing, and returns to genres on cancel', async () => {
    Storage.getItemAsync.mockResolvedValueOnce(JSON.stringify({ queries: ['Jungle'], findings: [
      { type: 'artist', item: { id: 8, name: 'Portishead' } },
    ] }));
    const hideKeyboard = jest.spyOn(Keyboard, 'dismiss');
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchHistoryProvider userId={1} serverUrl="https://puuk.app">
          <SearchScreen navigation={mockNavigation} />
        </SearchHistoryProvider>,
      );
    });
    const input = renderer.root.findByType(TextInput);
    try {
      // Idle (unfocused, empty): shows genre grid, hides history and Cancel
      expect(renderer.root.findAllByProps({ children: 'Genre Mixes' }).length).toBeGreaterThan(0);
      expect(renderer.root.findAllByProps({ children: 'Search history' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ children: 'Recent finds' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ accessibilityLabel: 'Cancel' })).toHaveLength(0);

      // Focus on empty field: opens history & recent findings immediately
      act(() => input.props.onFocus());
      expect(renderer.root.findAllByProps({ children: 'Genre Mixes' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ children: 'Search history' }).length).toBeGreaterThan(0);
      expect(renderer.root.findAllByProps({ children: 'Recent finds' }).length).toBeGreaterThan(0);
      expect(renderer.root.findAllByProps({ accessibilityLabel: 'Cancel' }).length).toBeGreaterThan(0);

      // Typing a query: hides history so live results own the viewport
      act(() => input.props.onChangeText('j'));
      expect(renderer.root.findAllByProps({ children: 'Search history' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ children: 'Recent finds' })).toHaveLength(0);

      // Clearing query while focused: returns directly to history
      act(() => renderer.root.findByProps({ accessibilityLabel: 'Clear search' }).props.onPress());
      expect(renderer.root.findAllByProps({ children: 'Search history' }).length).toBeGreaterThan(0);
      expect(renderer.root.findAllByProps({ children: 'Recent finds' }).length).toBeGreaterThan(0);

      // Pressing Cancel: dismisses keyboard and returns to genre grid
      act(() => renderer.root.findByProps({ accessibilityLabel: 'Cancel' }).props.onPress());
      expect(hideKeyboard).toHaveBeenCalled();
      expect(renderer.root.findAllByProps({ children: 'Genre Mixes' }).length).toBeGreaterThan(0);
      expect(renderer.root.findAllByProps({ children: 'Search history' })).toHaveLength(0);
      expect(renderer.root.findAllByProps({ accessibilityLabel: 'Cancel' })).toHaveLength(0);
    } finally {
      hideKeyboard.mockRestore();
      act(() => renderer.unmount());
    }
  });

  test('does not show empty state when only genre styles match the query', async () => {
    const style = { kind: 'style', id: 'jungle', name_ru: 'Джангл', name_en: 'Jungle', aliases: ['джангл'], parent_id: 'electronic', track_count: 2 };
    authFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ tracks: [], albums: [], artists: [] }),
    });
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchHistoryProvider userId={1} serverUrl="https://puuk.app">
          <SearchScreen navigation={mockNavigation}
            genreCatalog={{ version: 'v1', families: [], styles: [style], memberships: {} }} />
        </SearchHistoryProvider>,
      );
    });
    const input = renderer.root.findByType(TextInput);
    await act(async () => {
      input.props.onChangeText('джангл');
      jest.advanceTimersByTime(400);
    });
    expect(renderer.root.findAllByProps({ testID: 'genre-style-results' }).length).toBeGreaterThan(0);
    expect(renderer.root.findAllByProps({ testID: 'empty-state' })).toHaveLength(0);
    act(() => renderer.unmount());
  });

  test('uses the supplied shared genre catalog for direct style matches without fetching it', async () => {
    const style = { kind: 'style', id: 'jungle', name_ru: 'Джангл', name_en: 'Jungle', aliases: ['джангл'], parent_id: 'electronic', track_count: 2 };
    const onOpenGenre = jest.fn();
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchHistoryProvider userId={1} serverUrl="https://puuk.app">
          <SearchScreen navigation={mockNavigation} onOpenGenre={onOpenGenre}
            genreCatalog={{ version: 'v1', families: [], styles: [style], memberships: {} }} />
        </SearchHistoryProvider>,
      );
    });
    const input = renderer.root.findByType(TextInput);
    act(() => input.props.onChangeText('джангл'));
    const result = renderer.root.findByProps({ accessibilityLabel: 'Jungle' });
    expect(result.findAllByProps({ children: style.track_count })).toHaveLength(0);
    act(() => result.props.onPress());
    expect(onOpenGenre).toHaveBeenCalledWith(style);
    expect(authFetch).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  test('replays a saved query and previews three tracks before the albums without promoting a tied result', async () => {
    Storage.getItemAsync.mockResolvedValueOnce(JSON.stringify({ queries: ['Portishead'], findings: [] }));
    const tracks = Array.from({ length: 5 }, (_, index) => ({ id: `t-${index}`, title: `Song ${index}`, artist: 'Portishead' }));
    authFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        tracks,
        albums: [{ id: 1, title: 'Portishead' }],
        artists: [{ id: 'band', name: 'Portishead' }],
        best_match: null,
      }),
    });
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchHistoryProvider userId={1} serverUrl="https://puuk.app">
          <SearchScreen navigation={mockNavigation} />
        </SearchHistoryProvider>,
      );
    });
    const button = (label) => renderer.root.findAllByType(TouchableOpacity)
      .find(({ props }) => props.accessibilityLabel === label);
    const input = renderer.root.findByType(TextInput);
    const hideKeyboard = jest.spyOn(Keyboard, 'dismiss');
    try {
      expect(button('Search again for Portishead')).toBeUndefined();
      act(() => input.props.onFocus());
      await act(async () => button('Search again for Portishead').props.onPress());
      expect(hideKeyboard).toHaveBeenCalled();
      expect(input.props.value).toBe('Portishead');
      expect(renderer.root.findAllByProps({ children: 'Top result' })).toHaveLength(0);
      expect(renderer.root.findAllByType(Text)
        .filter(({ props }) => ['Tracks', 'Albums', 'Artists'].includes(props.children))
        .map(({ props }) => props.children)).toEqual(['Tracks', 'Albums', 'Artists']);
      expect(renderer.root.findAllByType(Text)
        .filter(({ props }) => typeof props.children === 'string' && props.children.startsWith('Song '))
        .map(({ props }) => props.children)).toEqual(['Song 0', 'Song 1', 'Song 2']);
      await act(async () => renderer.root.findAllByType(TouchableOpacity)
        .find(({ props }) => props.children?.[0]?.props?.children === 'All tracks').props.onPress());
      expect(mockNavigation.navigate).toHaveBeenCalledWith('SearchTracks', { query: 'Portishead' });
      expect(input.props.value).toBe('Portishead');

      await act(async () => renderer.root.findByProps({ testID: 'album-card-1' }).props.onPress());
      await act(async () => button('Clear search').props.onPress());
      expect(renderer.root.findAllByProps({ children: 'Recent finds' }).length).toBeGreaterThan(0);
      const [storageKey, stored] = Storage.setItemAsync.mock.calls.at(-1);
      expect(storageKey).toContain('user_1');
      expect(JSON.parse(stored)).toMatchObject({
        queries: ['Portishead'], findings: [{ type: 'album', item: { id: 1 } }],
      });

      await act(async () => button('Clear search history').props.onPress());
      expect(button('Search again for Portishead')).toBeUndefined();
      expect(JSON.parse(Storage.setItemAsync.mock.calls.at(-1)[1])).toMatchObject({
        queries: [], findings: [{ type: 'album', item: { id: 1 } }],
      });

      await act(async () => button('Clear recent finds').props.onPress());
      expect(button('Clear recent finds')).toBeUndefined();
      expect(JSON.parse(Storage.setItemAsync.mock.calls.at(-1)[1])).toEqual({
        queries: [], findings: [],
      });
    } finally {
      hideKeyboard.mockRestore();
      act(() => renderer.unmount());
    }
  });

  test('keeps the first page and retries the same offset when loading more tracks fails', async () => {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ tracks: [{ id: 'a' }], next_offset: 1 }) })
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ tracks: [{ id: 'b' }], next_offset: null }) });
    let renderer;
    await act(async () => { renderer = TestRenderer.create(<SearchTracksScreen route={{ params: { query: 'Тень' } }} />); });
    const list = () => renderer.root.findByType(FlatList).props;
    try {
      await act(async () => list().onEndReached());
      expect(list().data.map(({ id }) => id)).toEqual(['a']);
      await act(async () => renderer.root.findAllByType(TouchableOpacity)
        .find(({ props }) => props.children?.props?.children === 'Try again').props.onPress());
      expect(list().data.map(({ id }) => id)).toEqual(['a', 'b']);
      expect(authFetch.mock.calls.map(([url]) => url)).toEqual(
        [0, 1, 1].map((offset) => `/api/search/tracks?q=${encodeURIComponent('Тень')}&offset=${offset}`),
      );
    } finally {
      act(() => renderer.unmount());
    }
  });

  test('track rows keep their keys and call the latest player after a history update', async () => {
    const tracks = [{ track_id: 0, title: 'Zero', artist: 'A' }, { id: 'one', title: 'One', artist: 'A' }];
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ tracks, next_offset: null }) });
    const initial = jest.fn();
    const latest = jest.fn();
    const screen = play => (
      <SearchHistoryProvider userId={1} serverUrl="https://puuk.app">
        <SearchTracksScreen route={{ params: { query: 'A' } }} currentTrack={{ id: 'one' }} isPlaying onPlayTrack={play} />
      </SearchHistoryProvider>
    );
    let tree;
    await act(async () => { tree = TestRenderer.create(screen(initial)); });
    try {
      const list = () => tree.root.findByType(FlatList).props;
      const before = list();
      expect(before.data.map(before.keyExtractor)).toEqual(['0', 'one']);
      await act(async () => { tree.update(screen(latest)); });
      const button = tree.root.findAllByType(TouchableOpacity)
        .find(node => node.props.accessibilityLabel === 'Play Zero by A');
      await act(async () => { button.props.onPress(); });
      expect(initial).not.toHaveBeenCalled();
      expect(latest).toHaveBeenCalledWith(before.data[0], { source: 'search' });
      expect(JSON.parse(Storage.setItemAsync.mock.calls.at(-1)[1]).queries).toEqual(['A']);
      expect(list().data).toBe(before.data);
      expect(list().keyExtractor).toBe(before.keyExtractor);
      expect(list().renderItem).toBe(before.renderItem);
    } finally {
      act(() => tree.unmount());
    }
  });

  test('фокусирует поле только при повторном тапе и сохраняет запрос при возврате из альбома', async () => {
    const listeners = new Map();
    let focused = false;
    const navigation = {
      ...mockNavigation,
      isFocused: () => focused,
      addListener: (event, callback) => {
        listeners.set(event, callback);
        return () => listeners.delete(event);
      },
    };
    authFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ albums: [{ id: 1, title: 'Dummy', artist: 'Portishead' }] }),
    });
    let renderer;
    await act(async () => { renderer = TestRenderer.create(<SearchScreen navigation={navigation} />); });
    const input = renderer.root.findByType(TextInput);
    try {
      act(() => {
        listeners.get('tabPress')();
        focused = true;
        listeners.get('focus')?.();
        jest.advanceTimersByTime(500);
      });
      expect(input.instance.focus).not.toHaveBeenCalled();
      act(() => listeners.get('tabPress')());
      expect(input.instance.focus).toHaveBeenCalledTimes(1);

      act(() => input.props.onChangeText('port'));
      await act(async () => { jest.advanceTimersByTime(400); });
      const album = () => renderer.root.findByProps({ testID: 'album-card-1' });
      act(() => {
        album().props.onPress();
        focused = false;
        listeners.get('blur')();
        focused = true;
        listeners.get('focus')?.();
        jest.advanceTimersByTime(500);
      });
      expect(navigation.navigate).toHaveBeenCalledWith('Album', expect.objectContaining({ albumId: 1 }));
      expect(input.instance.blur).toHaveBeenCalled();
      expect(input.instance.focus).toHaveBeenCalledTimes(1);
      expect(input.props.value).toBe('port');
      expect(album()).toBeDefined();
    } finally {
      act(() => renderer.unmount());
    }
    expect(listeners.size).toBe(0);
  });

  test('нормализует legacy track_id, сохраняет все поля и генерирует fallback coverArt', async () => {
    const onPlayTrack = jest.fn();
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        tracks: [
          {
            track_id: 'legacy-search-99',
            title: 'Legacy Search Track',
            artist: 'Search Artist',
            album: 'Search Album',
            bpm: 124,
            year: 2021,
            custom_field: 'preserved_val',
          },
        ],
        albums: [],
        artists: [],
      }),
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchScreen navigation={mockNavigation} onPlayTrack={onPlayTrack} />,
      );
    });

    // Enter search query
    const input = renderer.root.findByType(TextInput);
    await act(async () => {
      input.props.onChangeText('legacy');
      jest.advanceTimersByTime(400); // 350ms debounce
    });

    // Verify rendered track
    expect(
      renderer.root.findAll((n) => n.props.children === 'Legacy Search Track')
        .length,
    ).toBeGreaterThan(0);
    expect(renderer.root.findAllByType(Text).some(({ props }) =>
      React.Children.toArray(props.children).includes('Search Album'),
    )).toBe(false);

    // Verify fallback coverArt
    const coverImage = renderer.root.findByProps({
      source: 'https://puuk.app/api/cover/legacy-search-99',
    });
    expect(coverImage).toBeDefined();

    // Verify onPlayTrack receives canonical track with preserved fields
    const trackRowTouchable = renderer.root.findAllByType(TouchableOpacity).find(
      node => node.props.accessibilityLabel === 'Play Legacy Search Track by Search Artist',
    );
    await act(async () => {
      trackRowTouchable.props.onPress();
    });

    expect(onPlayTrack).toHaveBeenCalledTimes(1);
    const playedTrack = onPlayTrack.mock.calls[0][0];
    expect(playedTrack.id).toBe('legacy-search-99');
    expect(playedTrack.track_id).toBe('legacy-search-99');
    expect(playedTrack.album).toBe('Search Album');
    expect(playedTrack.bpm).toBe(124);
    expect(playedTrack.year).toBe(2021);
    expect(playedTrack.custom_field).toBe('preserved_val');
    expect(playedTrack.coverArt).toBe(
      'https://puuk.app/api/cover/legacy-search-99',
    );
  });

  test('корректно формирует fallback coverArt для трека с числовым ID 0', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [
        {
          id: 0,
          title: 'Zero Search Track',
          artist: 'Zero Artist',
        },
      ],
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchScreen navigation={mockNavigation} />,
      );
    });

    const input = renderer.root.findByType(TextInput);
    await act(async () => {
      input.props.onChangeText('zero');
      jest.advanceTimersByTime(400);
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Zero Search Track')
        .length,
    ).toBeGreaterThan(0);
    const coverImage = renderer.root.findByProps({
      source: 'https://puuk.app/api/cover/0',
    });
    expect(coverImage).toBeDefined();
  });

  test('отсутствующие ID не считаются играющими при невалидном currentTrack, а совпадающие ID подсвечиваются', async () => {
    authFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        tracks: [
          {
            id: 'search-playing',
            title: 'Playing Search Song',
            artist: 'Artist',
          },
          { id: 'search-other', title: 'Other Search Song', artist: 'Artist' },
        ],
        albums: [],
        artists: [],
      }),
    });

    // 1. С невалидным currentTrack ({ id: null })
    let rendererInvalid;
    await act(async () => {
      rendererInvalid = TestRenderer.create(
        <SearchScreen
          navigation={mockNavigation}
          currentTrack={{ id: null }}
          isPlaying={true}
        />,
      );
    });

    const inputInvalid = rendererInvalid.root.findByType(TextInput);
    await act(async () => {
      inputInvalid.props.onChangeText('song');
      jest.advanceTimersByTime(400);
    });

    // Ни один трек не должен показывать иконку громкости (активного воспроизведения)
    const volumeIconsInvalid = rendererInvalid.root.findAll(
      (n) => n.type === Ionicons && n.props.name === 'volume-high',
    );
    expect(volumeIconsInvalid).toHaveLength(0);

    // Ни один трек не должен иметь цвет подсвеченного заголовка
    const titleInvalid = rendererInvalid.root.findByProps({
      children: 'Playing Search Song',
    });
    expect(titleInvalid.props.style).not.toContainEqual(
      expect.objectContaining({ color: '#FFDAB9' }),
    );

    // 2. С валидным currentTrack в форме track_id, совпадающим с canonical id
    let rendererPlaying;
    await act(async () => {
      rendererPlaying = TestRenderer.create(
        <SearchScreen
          navigation={mockNavigation}
          currentTrack={{ track_id: 'search-playing' }}
          isPlaying={true}
        />,
      );
    });

    const inputPlaying = rendererPlaying.root.findByType(TextInput);
    await act(async () => {
      inputPlaying.props.onChangeText('song');
      jest.advanceTimersByTime(400);
    });

    // Статус воспроизведения передаётся цветом названия и состоянием кнопки.
    const volumeIconsValid = rendererPlaying.root.findAll(
      (n) => n.type === Ionicons && n.props.name === 'volume-high',
    );
    expect(volumeIconsValid).toHaveLength(0);

    // Заголовок играющего трека подсвечен
    const titlePlaying = rendererPlaying.root.findByProps({
      children: 'Playing Search Song',
    });
    expect(titlePlaying.props.style).toContainEqual(
      expect.objectContaining({ color: '#FFDAB9' }),
    );

    // Неиграющий трек не подсвечен
    const titleOther = rendererPlaying.root.findByProps({
      children: 'Other Search Song',
    });
    expect(titleOther.props.style).not.toContainEqual(
      expect.objectContaining({ color: '#FFDAB9' }),
    );
  });

  test('игнорирует записи без валидного идентификатора в результатах поиска', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        tracks: [
          null,
          {},
          { id: '' },
          { id: '   ' },
          { id: 'valid-search-1', title: 'Only Valid Track' },
        ],
        albums: [],
        artists: [],
      }),
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchScreen navigation={mockNavigation} />,
      );
    });

    const input = renderer.root.findByType(TextInput);
    await act(async () => {
      input.props.onChangeText('valid');
      jest.advanceTimersByTime(400);
    });

    const validNode = renderer.root.findByProps({
      children: 'Only Valid Track',
    });
    expect(validNode).toBeDefined();

    const trackCovers = renderer.root.findAllByType('CoverImage');
    expect(trackCovers).toHaveLength(1);
  });

  test('предпросмотр исполнителя есть в недавних находках, лучшем результате и горизонтальной ленте', async () => {
    const artist = { id: 'art_echo', name: 'Echo' };
    Storage.getItemAsync.mockResolvedValueOnce(JSON.stringify({ findings: [{ type: 'artist', item: artist }] }));
    authFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ artists: [artist, { id: 'art_echoes', name: 'Echoes' }] }),
    });
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <SearchHistoryProvider userId={1} serverUrl="https://puuk.app">
          <SearchScreen navigation={mockNavigation} />
        </SearchHistoryProvider>,
      );
    });
    const input = renderer.root.findByType(TextInput);
    const previews = () => renderer.root.findAllByType(ArtistPreviewMenu).map(node => node.props.artist.id);
    act(() => {
      input.props.onFocus();
    });
    expect(previews()).toEqual(['art_echo']);
    act(() => {
      input.props.onChangeText('Echo');
      input.props.onBlur();
    });
    await act(async () => { jest.advanceTimersByTime(400); });
    expect(previews()).toEqual(['art_echo', 'art_echoes']);
    expect(mockNavigation.navigate).not.toHaveBeenCalled();
    act(() => renderer.unmount());
  });

  test('переходит в ArtistDetail по stable artist_id вместо повторного поиска, сохраняя запрос и результаты', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        artists: [{ id: 'art_123', artist_id: 'art_123', name: 'Artist A', track_count: 2 }],
        albums: [],
        tracks: [],
      }),
    });
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(<SearchScreen navigation={mockNavigation} />);
    });
    const input = renderer.root.findByType(TextInput);
    await act(async () => {
      input.props.onChangeText('artist');
      jest.advanceTimersByTime(400);
    });
    const artistCard = renderer.root.findAllByProps({ activeOpacity: 0.7 })[0];
    await act(async () => artistCard.props.onPress());

    // Проверяем навигацию с artistId (контракт 6.2)
    expect(mockNavigation.navigate).toHaveBeenCalledWith('ArtistDetail', { artistId: 'art_123' });
    // Повторный поиск запрещён: authFetch вызван ровно 1 раз
    expect(authFetch).toHaveBeenCalledTimes(1);
    // Запрос в строке поиска и результаты сохранились
    expect(renderer.root.findByType(TextInput).props.value).toBe('artist');
    expect(renderer.root.findAllByProps({ children: 'Artist A' }).length).toBeGreaterThan(0);
  });

  test('устаревший ответ не может перезаписать более новый поисковый запрос (debounce & cancellation)', async () => {
    let resolveFirst;
    const firstPromise = new Promise((resolve) => {
      resolveFirst = resolve;
    });

    let resolveSecond;
    const secondPromise = new Promise((resolve) => {
      resolveSecond = resolve;
    });

    authFetch
      .mockImplementationOnce(() => firstPromise)
      .mockImplementationOnce(() => secondPromise);

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(<SearchScreen navigation={mockNavigation} />);
    });

    const input = renderer.root.findByType(TextInput);

    // 1. Вводим первый запрос "art"
    await act(async () => {
      input.props.onChangeText('art');
      jest.advanceTimersByTime(400);
    });
    expect(authFetch).toHaveBeenCalledTimes(1);
    expect(authFetch.mock.calls[0][0]).toContain('q=art');

    // 2. Вводим второй запрос "radio"
    await act(async () => {
      input.props.onChangeText('radio');
      jest.advanceTimersByTime(400);
    });
    expect(authFetch).toHaveBeenCalledTimes(2);
    expect(authFetch.mock.calls[1][0]).toContain('q=radio');

    // 3. Второй (актуальный) запрос завершается раньше первого
    await act(async () => {
      resolveSecond({
        ok: true,
        status: 200,
        json: async () => ({
          artists: [{ id: 'art_radio', artist_id: 'art_radio', name: 'Radiohead', track_count: 50 }],
          albums: [],
          tracks: [],
        }),
      });
    });

    expect(renderer.root.findAllByProps({ children: 'Radiohead' }).length).toBeGreaterThan(0);

    // 4. Первый (устаревший) запрос завершается позже
    await act(async () => {
      resolveFirst({
        ok: true,
        status: 200,
        json: async () => ({
          artists: [{ id: 'art_stale', artist_id: 'art_stale', name: 'Stale Artist', track_count: 1 }],
          albums: [],
          tracks: [],
        }),
      });
    });

    // Устаревший ответ не должен перезаписать результаты более нового запроса
    expect(renderer.root.findAllByProps({ children: 'Stale Artist' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ children: 'Radiohead' }).length).toBeGreaterThan(0);
  });

  test('очистка поиска отменяет устаревший ответ и не даёт ему отрисовать результаты', async () => {
    let resolveSearch;
    const pendingPromise = new Promise((resolve) => {
      resolveSearch = resolve;
    });

    authFetch.mockImplementationOnce(() => pendingPromise);

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(<SearchScreen navigation={mockNavigation} />);
    });

    const input = renderer.root.findByType(TextInput);
    await act(async () => {
      input.props.onChangeText('slow');
      jest.advanceTimersByTime(400);
    });
    expect(authFetch).toHaveBeenCalledTimes(1);

    // Очищаем поиск кнопкой сброса
    const clearBtn = renderer.root.findByProps({ accessibilityLabel: 'Clear search' });
    await act(async () => {
      clearBtn.props.onPress();
    });

    // Теперь медленный ответ возвращается
    await act(async () => {
      resolveSearch({
        ok: true,
        status: 200,
        json: async () => ({
          artists: [{ id: 'art_slow', artist_id: 'art_slow', name: 'Slow Artist', track_count: 1 }],
          albums: [],
          tracks: [],
        }),
      });
    });

    // Поздний ответ не должен закрыть историю после очистки.
    expect(renderer.root.findAllByProps({ children: 'Slow Artist' })).toHaveLength(0);
    expect(renderer.root.findAllByProps({ children: 'Genre Mixes' })).toHaveLength(0);
    expect(renderer.root.findByProps({ testID: 'search-history-empty' })).toBeTruthy();
    act(() => renderer.unmount());
  });

  test('чётко разделяет пустое состояние и состояние ошибки с возможностью повтора', async () => {
    // 1. Пустой результат
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        artists: [],
        albums: [],
        tracks: [],
      }),
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(<SearchScreen navigation={mockNavigation} />);
    });

    const input = renderer.root.findByType(TextInput);
    await act(async () => {
      input.props.onChangeText('unknown');
      jest.advanceTimersByTime(400);
    });

    expect(renderer.root.findAllByProps({ testID: 'empty-state' }).length).toBeGreaterThan(0);
    expect(renderer.root.findAllByProps({ children: 'No results found' }).length).toBeGreaterThan(0);
    expect(renderer.root.findAllByProps({ testID: 'error-state' })).toHaveLength(0);

    // 2. Ошибка сервера (HTTP 500)
    authFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
    });

    await act(async () => {
      input.props.onChangeText('error-query');
      jest.advanceTimersByTime(400);
    });

    expect(renderer.root.findAllByProps({ testID: 'error-state' }).length).toBeGreaterThan(0);
    expect(renderer.root.findAllByProps({ children: 'Search unavailable' }).length).toBeGreaterThan(0);
    expect(renderer.root.findAllByProps({ testID: 'empty-state' })).toHaveLength(0);

    // 3. Повтор поиска (Try again)
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        artists: [{ id: 'art_recovered', artist_id: 'art_recovered', name: 'Recovered Artist', track_count: 3 }],
        albums: [],
        tracks: [],
      }),
    });

    const retryBtn = renderer.root.findByProps({ accessibilityLabel: 'Retry search' });
    await act(async () => {
      retryBtn.props.onPress();
    });

    expect(renderer.root.findAllByProps({ testID: 'error-state' }).length).toBe(0);
    expect(renderer.root.findAllByProps({ children: 'Recovered Artist' }).length).toBeGreaterThan(0);
  });

  test('содержит доступные подписи (accessibility) и стили для обрезки длинных имён', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        artists: [
          {
            id: 'art_long',
            artist_id: 'art_long',
            name: 'A Very Long Artist Name That Should Ellipsize Cleanly Without Overlapping Layout',
            track_count: 10,
          },
        ],
        albums: [
          {
            id: 'alb_long',
            title: 'A Very Long Album Title That Exceeds Container Width',
            artist: 'Album Artist',
            coverArt: 'https://puuk.app/cover.jpg',
          },
        ],
        tracks: [
          {
            id: 'trk_long',
            title: 'A Very Long Track Title That Should Truncate',
            artist: 'Track Artist',
          },
        ],
      }),
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(<SearchScreen navigation={mockNavigation} />);
    });

    const input = renderer.root.findByType(TextInput);
    expect(input.props.accessibilityLabel).toBe('Search music');

    await act(async () => {
      input.props.onChangeText('long');
      jest.advanceTimersByTime(400);
    });

    // ArtistCard
    const artistCard = renderer.root.findByProps({ testID: 'artist-card-art_long' });
    expect(artistCard.props.accessibilityRole).toBe('button');
    expect(artistCard.props.accessibilityLabel).toContain('A Very Long Artist Name');
    expect(artistCard.findAllByProps({ children: '10 tracks' })).toHaveLength(0);
    expect(artistCard.props.accessibilityLabel).not.toContain('10 tracks');

    const artistNameText = renderer.root.findByProps({
      children: 'A Very Long Artist Name That Should Ellipsize Cleanly Without Overlapping Layout',
    });
    expect(artistNameText.props.numberOfLines).toBe(1);
    expect(artistNameText.props.ellipsizeMode).toBe('tail');

    // AlbumCard
    const albumCard = renderer.root.findByProps({ testID: 'album-card-alb_long' });
    expect(albumCard.findByType('CoverImage').props.previewWidth).toBe(126);
    expect(albumCard.props.accessibilityRole).toBe('button');
    expect(albumCard.props.accessibilityLabel).toBe('Album A Very Long Album Title That Exceeds Container Width by Album Artist');

    const albumTitleText = renderer.root.findByProps({
      children: 'A Very Long Album Title That Exceeds Container Width',
    });
    expect(albumTitleText.props.numberOfLines).toBe(1);
    expect(albumTitleText.props.ellipsizeMode).toBe('tail');

    // TrackRow
    const trackTitleText = renderer.root.findByProps({
      children: 'A Very Long Track Title That Should Truncate',
    });
    expect(trackTitleText.props.numberOfLines).toBe(1);
    expect(trackTitleText.props.ellipsizeMode).toBe('tail');

    // Clear button
    const clearBtn = renderer.root.findByProps({ accessibilityLabel: 'Clear search' });
    expect(clearBtn.props.accessibilityRole).toBe('button');
  });
});
