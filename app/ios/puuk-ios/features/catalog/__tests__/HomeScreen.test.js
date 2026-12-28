import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { DeviceEventEmitter, StyleSheet, Text } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import HomeScreen from '../HomeScreen';
import YourMixCard from '../YourMixCard';
import { useRecentlyListened } from '../useRecentlyListened';
import { LibraryListeningProvider, useLibraryListening } from '../../library/LibraryListeningContext';
import useDownloaded from '../../downloads/useDownloaded';
import { fetchCatalogWithCache } from '../../../shared/api/apiCache';
import { useHomeVault } from '../useHomeVault';
import { getTrackAuroraHint } from '../../../shared/api/genreMixes';

jest.mock('../../../shared/api/genreMixes', () => ({
  getTrackAuroraHint: jest.fn(async () => null),
}));

jest.mock('../useRecentlyListened', () => ({
  useRecentlyListened: jest.fn(() => ({
    history: [],
    tracks: [],
    isLoading: false,
    refresh: jest.fn(),
  })),
}));

jest.mock('../../downloads/useDownloaded', () => ({ __esModule: true, default: jest.fn() }));

jest.mock('../../../shared/api/apiCache', () => ({
  ...jest.requireActual('../../../shared/api/apiCache'),
  fetchCatalogWithCache: jest.fn(),
}));

jest.mock('../useHomeVault', () => ({
  useHomeVault: jest.fn(() => ({
    tracks: [],
    isLoading: false,
    refresh: jest.fn(),
  })),
}));

jest.mock('../YourMixCard', () => {
  const { View } = require('react-native');
  return jest.fn((props) => <View {...props} testID="mock-your-mix-card" />);
});

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');

jest.mock('react-native-reanimated', () => {
  const { View, Text } = require('react-native');
  return {
    __esModule: true,
    default: {
      createAnimatedComponent: (Comp) => Comp,
      View,
      Text,
    },
    useSharedValue: (init) => ({ value: init }),
    useAnimatedStyle: (fn) => fn(),
    useReducedMotion: () => false,
    withSpring: (to) => to,
    withTiming: (to) => to,
    FadeInDown: {
      delay: () => ({
        duration: () => ({}),
      }),
    },
    FadeInRight: {
      delay: () => ({
        duration: () => ({}),
      }),
    },
  };
});

jest.mock('expo-haptics', () => ({
  selectionAsync: jest.fn().mockResolvedValue(undefined),
  impactAsync: jest.fn().mockResolvedValue(undefined),
  ImpactFeedbackStyle: { Medium: 'medium' },
}));

describe('HomeScreen', () => {
  const mockRecentTracks = [
    {
      id: 'rec-1',
      title: 'BANG',
      artist: 'lil yappa',
      coverArt: 'https://puuk.app/rec1.jpg',
    },
    {
      id: 'rec-2',
      title: 'Midnight Telemetry',
      artist: 'Kiasmos',
      coverArt: 'https://puuk.app/rec2.jpg',
    },
  ];

  const mockVaultTracks = [
    {
      id: 'vault-1',
      title: 'selected ambient works',
      artist: 'aphex twin',
      coverArt: 'https://puuk.app/v1.jpg',
    },
    {
      id: 'vault-2',
      title: 'infinity',
      artist: 'wilkinson',
      coverArt: 'https://puuk.app/v2.jpg',
    },
  ];

  const mockGenreMixes = [
    {
      id: 'genre-rock',
      genre: 'Rock',
      title: 'Rock for you',
      tracks: [{ id: 'tr-1', title: 'Rock Song', artist: 'Rocker' }],
    },
    {
      id: 'genre-ambient',
      genre: 'Ambient',
      title: 'Ambient for you',
      tracks: [{ id: 'tr-2', title: 'Space Wind', artist: 'Sky' }],
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
    useRecentlyListened.mockReturnValue({
      history: [],
      tracks: [],
      isLoading: false,
      refresh: jest.fn(),
    });
    useHomeVault.mockReturnValue({
      tracks: [],
      isLoading: false,
      refresh: jest.fn(),
    });
  });

  test('updates the wave only when the track family changes and keeps it on pause', () => {
    const genreCatalog = {
      families: [{ id: 'rock' }, { id: 'ambient' }],
      styles: [{ id: 'punk', parent_id: 'rock' }, { id: 'new-age', parent_id: 'ambient' }],
      memberships: { 1: ['punk'], 2: ['punk'], 3: ['new-age'] },
    };
    const screen = (id, playing = true) => (
      <HomeScreen genreCatalog={genreCatalog} currentTrack={{ id }} isPlaying={playing} bottomInset={72} miniPlayerHeight={98} />
    );
    let tree;
    act(() => { tree = TestRenderer.create(screen(1)); });
    const mood = () => YourMixCard.mock.lastCall[0].trackMoodId;
    expect(mood()).toBe('rock');
    expect(YourMixCard.mock.lastCall[0].bottomInset).toBe(170);
    expect(YourMixCard.mock.lastCall[0].genreStyles).toBe(genreCatalog.styles);
    const initialRenders = YourMixCard.mock.calls.length;
    act(() => tree.update(screen(2)));
    act(() => tree.update(screen(2, false)));
    expect(YourMixCard).toHaveBeenCalledTimes(initialRenders);
    act(() => tree.update(screen(3)));
    expect(mood()).toBe('ambient');
    act(() => tree.update(screen(4)));
    expect(mood()).toBeNull();
    act(() => tree.unmount());
  });

  test('untagged skips keep the last color until the current audio analysis arrives', async () => {
    const user = { id: 1 };
    const screen = (track, props) => <HomeScreen currentTrack={track} currentUser={user} {...props} />;
    const mood = () => YourMixCard.mock.lastCall[0].trackMoodId;
    const requests = {};
    getTrackAuroraHint.mockImplementation((id, signal) =>
      new Promise(resolve => { requests[id] = { resolve, signal }; }),
    );
    let tree;
    const style = () => YourMixCard.mock.lastCall[0].trackStyle;
    act(() => { tree = TestRenderer.create(screen({ id: 1, aurora_family: 'hip-hop', aurora_style: 'Cloud Rap' })); });
    expect(mood()).toBe('hip-hop');
    expect(style()).toBe('Cloud Rap');
    expect(getTrackAuroraHint).not.toHaveBeenCalled();
    act(() => tree.update(screen({ id: 2 })));
    act(() => tree.update(screen({ track_id: 3 })));
    expect(mood()).toBe('hip-hop');
    expect(requests[2].signal.aborted).toBe(true);
    await act(async () => requests[3].resolve({ aurora_family: 'rock', aurora_style: 'Pop Rock' }));
    expect(mood()).toBe('rock');
    expect(style()).toBe('Pop Rock');
    await act(async () => requests[2].resolve({ aurora_family: 'electronic', aurora_style: 'House' }));
    expect(mood()).toBe('rock');
    expect(style()).toBe('Pop Rock');
    act(() => tree.update(screen({ id: 3 }, { isPlaying: false })));
    expect(getTrackAuroraHint).toHaveBeenCalledTimes(2);
    expect(mood()).toBe('rock');
    act(() => tree.update(screen({ id: 4 }, { isVisible: false })));
    expect(getTrackAuroraHint).toHaveBeenCalledTimes(2);
    act(() => tree.update(screen({ id: 4 }, { genreOffline: true })));
    expect(getTrackAuroraHint).toHaveBeenCalledTimes(2);
    act(() => tree.update(screen({ id: 4 }, { currentUser: { id: 2 } })));
    expect(mood()).toBeNull();
    await act(async () => requests[4].resolve({ aurora_family: 'invalid' }));
    expect(mood()).toBeNull();
    act(() => tree.unmount());
    getTrackAuroraHint.mockResolvedValue(null);
  });

  test('reuses the wave card on playback updates and updates its visibility', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<HomeScreen genreMixes={[]} />);
    });
    const initialRenders = YourMixCard.mock.calls.length;
    expect(initialRenders).toBeGreaterThan(0);

    act(() => {
      renderer.update(
        <HomeScreen
          genreMixes={[]}
          currentTrack={mockRecentTracks[0]}
          isPlaying
        />,
      );
    });
    expect(YourMixCard).toHaveBeenCalledTimes(initialRenders);

    act(() => {
      renderer.update(
        <HomeScreen
          genreMixes={[]}
          currentTrack={mockRecentTracks[0]}
          isPlaying
          isVisible={false}
        />,
      );
    });
    expect(YourMixCard.mock.lastCall[0].isVisible).toBe(false);
    act(() => renderer.unmount());
  });

  test('orders curated, vault, and recent shelves without pinned collections', () => {
    useRecentlyListened.mockReturnValue({
      history: mockRecentTracks,
      tracks: mockRecentTracks,
      isLoading: false,
      refresh: jest.fn(),
    });
    useHomeVault.mockReturnValue({
      tracks: mockVaultTracks,
      isLoading: false,
      refresh: jest.fn(),
    });

    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <HomeScreen
          tracks={[{ id: 'cat-1', title: 'Old Catalog Track', artist: 'Someone' }]}
          genreMixes={mockGenreMixes}
          isPlaying={false}
          currentTrack={null}
          onStartWave={() => {}}
        />,
      );
    });

    const root = renderer.root;
    expect(root.findByType(YourMixCard)).toBeTruthy();

    const texts = root.findAllByType(Text).map((t) => t.props.children);
    // Removed legacy sections
    expect(texts).not.toContain('Tracks');
    expect(texts).not.toContain('Genre Mixes');
    expect(texts).not.toContain('Old Catalog Track');

    // Present new sections in exact order
    const recentlyIdx = texts.indexOf('recently listened');
    const curatedIdx = texts.indexOf('curated for you');
    const vaultIdx = texts.indexOf('from the vault');

    expect(curatedIdx).toBeGreaterThanOrEqual(0);
    expect(vaultIdx).toBeGreaterThan(curatedIdx);
    expect(recentlyIdx).toBeGreaterThan(vaultIdx);
    expect(texts).not.toContain('pinned');
    expect(texts).not.toContain('bot imports');

    expect(texts).toContain('give it another spin');
    expect(texts).toContain('handpicked for your taste');
    expect(texts).toContain("haven't played in a while");
    expect(texts).toContain('rock mix');
    expect(texts).toContain('ambient mix');
    expect(texts).toContain('selected ambient works');
    expect(texts).toContain('infinity');
  });

  test('shows the listener’s credited artist independently of the curated and vault shelves', () => {
    const artist = { id: 'artist-7', name: 'Artist from the profile' };
    const history = [{ id: 'heard', artists: [artist] }];
    useRecentlyListened.mockReturnValue({ history, tracks: [], isLoading: false });
    useHomeVault.mockReturnValue({ tracks: mockVaultTracks, isLoading: false });
    const screen = dislikes => (
      <HomeScreen currentUser={{ id: 1 }} genreMixes={mockGenreMixes} moodRatings={{ dislikes }} />
    );
    let renderer;
    act(() => { renderer = TestRenderer.create(screen(new Set())); });
    expect(YourMixCard.mock.lastCall[0]).toMatchObject({ artistId: artist.id, artistName: artist.name });
    act(() => renderer.update(screen(new Set(['heard']))));
    expect(YourMixCard.mock.lastCall[0].artistId).toBeUndefined();
    act(() => renderer.unmount());
  });

  test('passes onStartWave callback to YourMixCard', () => {
    const onStartWaveMock = jest.fn();
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <HomeScreen
          genreMixes={[]}
          isPlaying={false}
          currentTrack={null}
          onStartWave={onStartWaveMock}
        />,
      );
    });

    const card = renderer.root.findByType(YourMixCard);
    act(() => {
      card.props.onPress();
    });

    expect(onStartWaveMock).toHaveBeenCalledTimes(1);
  });

  test('listens to PUUK_SCROLL_TO_TOP_HOME event safely', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <HomeScreen genreMixes={[]} isPlaying={false} currentTrack={null} />,
      );
    });

    expect(() => {
      act(() => {
        DeviceEventEmitter.emit('PUUK_SCROLL_TO_TOP_HOME');
      });
    }).not.toThrow();

    expect(() => {
      act(() => {
        renderer.unmount();
      });
    }).not.toThrow();
  });

  test.each([0, 20, 59])('dims the wave behind the header with a %i pt inset', top => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <SafeAreaInsetsContext.Provider value={{ top }}>
          <HomeScreen genreMixes={[]} />
        </SafeAreaInsetsContext.Provider>,
      );
    });
    const scrim = renderer.root.findByProps({ testID: 'home-header-scrim' });
    expect(scrim.props.pointerEvents).toBe('none');
    const { height, opacity } = StyleSheet.flatten(scrim.props.style);
    expect(height).toBe(top + 84);
    expect(opacity.__getValue()).toBeCloseTo(0.25);
    const { colors, locations } = scrim.findByType(LinearGradient).props;
    expect(locations).toEqual([0, 0.35, 0.65, 0.88, 1]);
    expect(colors.at(-1)).toBe('transparent');
    act(() => renderer.unmount());
  });

  test('tapping recently listened and vault cards calls onPlayTrack and onPressEllipsis', () => {
    const onPlayTrack = jest.fn();
    const onPressEllipsis = jest.fn();

    useRecentlyListened.mockReturnValue({
      history: [mockRecentTracks[0]],
      tracks: [mockRecentTracks[0]],
      isLoading: false,
      refresh: jest.fn(),
    });
    useHomeVault.mockReturnValue({
      tracks: [mockVaultTracks[0]],
      isLoading: false,
      refresh: jest.fn(),
    });

    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <HomeScreen
          genreMixes={[]}
          isPlaying={false}
          currentTrack={null}
          onPlayTrack={onPlayTrack}
          onPressEllipsis={onPressEllipsis}
        />,
      );
    });

    const root = renderer.root;
    act(() => {
      root.findByProps({ testID: 'recently-listened-card-rec-1' }).props.onPress();
    });
    expect(onPlayTrack).toHaveBeenCalledWith(mockRecentTracks[0]);

    act(() => {
      root
        .findByProps({ testID: 'recently-listened-ellipsis-rec-1' })
        .props.onPress({ stopPropagation: jest.fn() });
    });
    expect(onPressEllipsis).toHaveBeenCalledWith(mockRecentTracks[0]);

    act(() => {
      root.findByProps({ testID: 'from-the-vault-card-vault-1' }).props.onPress();
    });
    expect(onPlayTrack).toHaveBeenCalledWith(mockVaultTracks[0]);

    act(() => {
      root
        .findByProps({ testID: 'from-the-vault-ellipsis-vault-1' })
        .props.onPress({ stopPropagation: jest.fn() });
    });
    expect(onPressEllipsis).toHaveBeenCalledWith(mockVaultTracks[0]);
  });

  test('shares favorites with history before Library mounts without loading pinned counts', async () => {
    const navigation = { navigate: jest.fn() };
    const favorites = [{ id: 'old', title: 'Old favorite' }];
    useRecentlyListened.mockReturnValue({ history: mockRecentTracks, tracks: mockRecentTracks });
    let listening;
    function Reader() {
      listening = useLibraryListening();
      return null;
    }
    let tree;
    await act(async () => {
      tree = TestRenderer.create(
        <LibraryListeningProvider userId={7}>
          <HomeScreen navigation={navigation} currentUser={{ id: 7 }} />
          <Reader />
        </LibraryListeningProvider>,
      );
    });
    expect(useDownloaded).not.toHaveBeenCalled();
    expect(fetchCatalogWithCache).toHaveBeenCalledTimes(1);
    expect(fetchCatalogWithCache).toHaveBeenCalledWith('/api/favorites', expect.objectContaining({
      userId: 7, favoritesPreview: true,
    }));
    const { onData, signal } = fetchCatalogWithCache.mock.calls[0][1];
    await act(async () => onData(favorites));
    expect(listening.favorites[0]).toMatchObject(favorites[0]);
    expect(useHomeVault.mock.lastCall[0].favorites).toBe(listening.favorites);
    act(() => tree.root.findByProps({ accessibilityLabel: 'All history' }).props.onPress());
    expect(navigation.navigate).toHaveBeenCalledWith('ListeningHistory');
    act(() => { listening.setFavorites([]); });
    await act(async () => onData(favorites));
    expect(useHomeVault.mock.lastCall[0].favorites).toEqual([]);
    act(() => tree.unmount());
    expect(signal.aborted).toBe(true);
  });

  test('scroll visibility updates YourMixCard without re-rendering HomeScreen', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<HomeScreen genreMixes={[]} isVisible />);
    });

    const initialHookCalls = useRecentlyListened.mock.calls.length;
    const scrollView = renderer.root.find(
      (node) => typeof node.props.onScroll === 'function',
    );
    const heroWrapper = renderer.root.find(
      (node) => typeof node.props.onLayout === 'function',
    );

    const measure = height => act(() => {
      heroWrapper.props.onLayout({ nativeEvent: { layout: { height, y: 0 } } });
    });
    const scroll = y => act(() => {
      scrollView.props.onScroll({ nativeEvent: { contentOffset: { y } } });
    });
    const paused = () => YourMixCard.mock.lastCall[0].paused;
    measure(844);
    scroll(843);
    expect(paused()).toBe(false);
    scroll(844);
    expect(YourMixCard.mock.lastCall[0].isVisible).toBe(true);
    expect(paused()).toBe(true);
    scroll(800);
    expect(paused()).toBe(false);
    // The mini-player can appear or disappear without another scroll event.
    measure(844 - 98);
    expect(paused()).toBe(true);
    measure(844);
    expect(paused()).toBe(false);
    expect(useRecentlyListened).toHaveBeenCalledTimes(initialHookCalls);
    act(() => renderer.unmount());
  });

  test('keeps YourMixCard stable when mood ratings update without changing mood order', () => {
    const catalog = {
      families: [
        { id: 'electronic', track_count: 10 },
        { id: 'pop', track_count: 10 },
      ],
      styles: [{ id: 'synth', parent_id: 'electronic' }],
      memberships: { '1': ['synth'] },
    };
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <HomeScreen
          genreMixes={[]}
          genreCatalog={catalog}
          moodRatings={{ favorites: new Set(['1']), dislikes: new Set() }}
        />,
      );
    });
    const rendersAfterMount = YourMixCard.mock.calls.length;

    act(() => {
      renderer.update(
        <HomeScreen
          genreMixes={[]}
          genreCatalog={catalog}
          moodRatings={{ favorites: new Set(['1', '999']), dislikes: new Set() }}
        />,
      );
    });
    expect(YourMixCard).toHaveBeenCalledTimes(rendersAfterMount);
    act(() => renderer.unmount());
  });

  test('keeps YourMixCard mounted and defers resume during player collapse transition', () => {
    jest.useFakeTimers();
    let renderer;
    try {
      act(() => {
        renderer = TestRenderer.create(<HomeScreen genreMixes={[]} isVisible isCovered={false} />);
      });
      expect(YourMixCard.mock.lastCall[0].isVisible).toBe(true);
      expect(YourMixCard.mock.lastCall[0].paused).toBe(false);

      // Opening full player pauses aurora without unmounting GLView
      act(() => {
        renderer.update(<HomeScreen genreMixes={[]} isVisible isCovered />);
      });
      expect(YourMixCard.mock.lastCall[0].isVisible).toBe(true);
      expect(YourMixCard.mock.lastCall[0].paused).toBe(true);

      // Collapsing full player keeps aurora paused during the 260ms slide transition
      act(() => {
        renderer.update(<HomeScreen genreMixes={[]} isVisible isCovered={false} />);
      });
      expect(YourMixCard.mock.lastCall[0].isVisible).toBe(true);
      expect(YourMixCard.mock.lastCall[0].paused).toBe(true);

      // Resumes smoothly once the collapse animation settles
      act(() => {
        jest.advanceTimersByTime(300);
      });
      expect(YourMixCard.mock.lastCall[0].paused).toBe(false);
      act(() => renderer.unmount());
    } finally {
      jest.useRealTimers();
    }
  });
});
