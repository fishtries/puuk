let mockShareEnabled = false;
const mockPresentShare = jest.fn();
jest.mock('../../../utils/shareLinks', () => ({
  get SHARE_LINKS_ENABLED() { return mockShareEnabled; },
  presentShareEntity: (...args) => mockPresentShare(...args),
}));
import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import FullPlayerModal from '../../FullPlayerModal';
import PlaybackSpeedControl from '../PlaybackSpeedControl';
import { MenuView } from '@react-native-menu/menu';
import styles from '../playerStyles';
import PlayerHeader, { isNativeMenuAvailable } from '../PlayerHeader';
import { ActionSheetIOS, ActivityIndicator, Alert, TouchableOpacity, Text } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import Constants from 'expo-constants';
import * as api from '../../../shared/api/api';
import wordLyrics from '../lyrics/__tests__/fixtures/word_lyrics_synthetic.json';

jest.mock('@expo/vector-icons', () => ({
  Ionicons: 'Ionicons',
}));

jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(),
  ImpactFeedbackStyle: { Light: 'light' },
}));

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('../lyrics/AppleLyricsView', () => 'AppleLyricsView');
jest.mock('../QueuePanel', () => {
  const React = require('react');
  return React.memo(props => React.createElement('QueuePanel', props));
});
jest.mock('../PlayerControls', () => 'PlayerControls');
jest.mock('../ChasingArrowsIcon', () => 'ChasingArrowsIcon');
jest.mock('../ProgressBar', () => ({ __esModule: true, default: 'ProgressBar', PlaybackProgressClock: 'PlaybackProgressClock' }));
jest.mock('../AmbientBackground', () => 'AmbientBackground');

jest.mock('@react-native-menu/menu', () => {
  const { View } = require('react-native');
  return {
    MenuView: (props) => <View testID="native-menu-view" {...props} />,
  };
});

jest.mock('react-native-safe-area-context', () => ({
  SafeAreaInsetsContext: require('react').createContext({ top: 47, bottom: 34 }),
  initialWindowMetrics: {
    insets: { top: 47, bottom: 34, left: 0, right: 0 },
  },
}));

jest.mock('react-native-gesture-handler', () => {
  const { View } = require('react-native');
  return {
    GestureDetector: ({ children }) => <View>{children}</View>,
    GestureHandlerRootView: ({ children }) => <View>{children}</View>,
    Gesture: {
      Simultaneous: () => ({}),
      Race: (...gestures) => gestures,
      Pan: () => {
        const gesture = {
          enabled: () => gesture,
          activeOffsetY: () => gesture,
          activeOffsetX: () => gesture,
          failOffsetX: () => gesture,
          failOffsetY: () => gesture,
          onStart: () => gesture,
          onUpdate: () => gesture,
          onEnd: () => gesture,
          onFinalize: () => gesture,
        };
        return gesture;
      },
    },
  };
});

jest.mock('react-native-reanimated', () => {
  const { View, Text } = require('react-native');
  const createChain = () => {
    const chain = {
      springify: () => chain,
      damping: () => chain,
      stiffness: () => chain,
      duration: () => chain,
      easing: () => chain,
    };
    return chain;
  };
  return {
    __esModule: true,
    default: {
      createAnimatedComponent: (Comp) => Comp,
      View,
      Text,
    },
    useSharedValue: (init) => require('react').useRef({ value: init }).current,
    useAnimatedReaction: jest.fn(),
    useAnimatedStyle: (fn) => {
      const style = require('react').useRef({}).current;
      return Object.assign(style, fn());
    },
    withSpring: (to) => to,
    withTiming: jest.fn((to) => to),
    withSequence: (...args) => args[0],
    cancelAnimation: jest.fn(),
    runOnJS: (fn) => fn,
    runOnUI: (fn) => fn,
    interpolate: () => 1,
    Extrapolation: { CLAMP: 'clamp' },
    ReduceMotion: { System: 'system' },
    Easing: {
      bezier: () => () => {},
      out: (easing) => easing,
      back: () => (value) => value,
      cubic: (value) => value ** 3,
    },
    FadeIn: { duration: () => ({}) },
    FadeOut: { duration: () => ({}) },
    LinearTransition: createChain(),
  };
});

describe('FullPlayerModal - Native Pop-up button & swapped order', () => {
  const mockTrack = {
    id: 'track-42',
    title: 'Bohemian Rhapsody',
    artist: 'Queen',
    coverArt: 'https://puuk.app/cover.jpg',
  };

  it('gives each detector its own gesture, including controls and the footer', async () => {
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(<FullPlayerModal isPlayerVisible currentTrack={mockTrack} />);
    });
    const controls = renderer.root.findByType('PlayerControls');
    const gestures = renderer.root.findAllByType(GestureDetector).map(node => node.props.gesture);
    gestures.push(controls.props.bottomSwipeGesture);
    expect(new Set(gestures).size).toBe(gestures.length);
    act(() => { renderer.unmount(); });
  });

  it('moves the existing cover into the queue without fading its parent or replacing the image', async () => {
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(<FullPlayerModal isPlayerVisible currentTrack={mockTrack} />);
    });
    const cover = renderer.root.findByType('CoverImage');
    const queue = renderer.root.findByType('QueuePanel');
    await act(async () => {
      queue.props.onCoverLayout({ x: 0, y: 23, width: 54, height: 54 });
      renderer.root.findByType('PlayerControls').props.onToggleQueue();
    });
    expect(renderer.root.findAllByType('CoverImage')).toHaveLength(1);
    expect(renderer.root.findByType('CoverImage')).toBe(cover);
    let parent = cover.parent;
    while (parent && parent.props.pointerEvents !== 'none') parent = parent.parent;
    expect(parent).toBeTruthy();
    expect(require('react-native').StyleSheet.flatten(parent.props.style).opacity).toBeUndefined();
    const imageContainer = renderer.root.find((node) => node.props.accessibilityRole === 'image');
    const imageStyle = require('react-native').StyleSheet.flatten(imageContainer.props.style);
    const scale = imageStyle.transform.find((transform) => transform.scale !== undefined).scale;
    const imageWidth = require('react-native').StyleSheet.flatten(styles.artContainer).width;
    expect(scale).toBeCloseTo(54 / imageWidth);
    expect(imageStyle.opacity).toBe(1);
    await act(async () => renderer.root.findByType('PlayerControls').props.onToggleQueue());
    expect(renderer.root.findByType('CoverImage')).toBe(cover);
    await act(async () => renderer.unmount());
  });

  it('does not give the empty player a track ID for background or lyrics requests', async () => {
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <FullPlayerModal isPlayerVisible={true} currentTrack={null} />,
      );
    });
    expect(renderer.root.findByType('AmbientBackground').props.color).toBeUndefined();
    expect(renderer.root.findByType('AppleLyricsView').props.currentTrack.id).toBeUndefined();
    await act(async () => renderer.unmount());
  });

  it('uses one online word-only result for the lyrics control and panel', async () => {
    const fetch = jest.spyOn(api, 'authFetch').mockImplementation(async path => ({
      ok: true, json: async () => path.endsWith('/lyrics') ? { lyrics: null, wordLyrics } : {},
    }));
    let renderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(
          <FullPlayerModal isPlayerVisible currentTrack={{ ...mockTrack, id: wordLyrics.trackId, has_lyrics: false }} />,
        );
      });
      const controls = () => renderer.root.findByType('PlayerControls').props;
      const lyrics = () => renderer.root.findByType('AppleLyricsView').props;
      expect(controls().hasLyrics).toBe(true);
      await act(async () => controls().onToggleLyrics());
      expect(lyrics().isLyricsView).toBe(true);
      expect(lyrics().lyricsResult).toMatchObject({ state: 'ready', payload: { wordLyrics } });
      expect(fetch.mock.calls.filter(([path]) => path.endsWith('/lyrics'))).toHaveLength(1);
    } finally {
      if (renderer) await act(async () => renderer.unmount());
      fetch.mockRestore();
    }
  });

  it('runs the exact progress clock only while the lyrics controls include a progress bar', async () => {
    const fetch = jest.spyOn(api, 'authFetch').mockResolvedValue({
      ok: true, json: async () => ({ lyrics: '[00:01.00]First line' }),
    });
    let renderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(<FullPlayerModal isPlayerVisible currentTrack={mockTrack} />);
      });
      const clockVisible = () => renderer.root.findByType('PlaybackProgressClock').props.isPlayerVisible;
      const compact = value => renderer.root.findByType('AppleLyricsView').props.onLyricsCompactChange(value);
      await act(async () => renderer.root.findByType('PlayerControls').props.onToggleLyrics());
      expect(clockVisible()).toBe(true);
      const controls = () => renderer.root.findByType('PlayerControls').props;
      const lyrics = () => renderer.root.findByType('AppleLyricsView').props;
      act(() => controls().setIsSliding(true));
      expect(lyrics().isControlsInteractionActive).toBe(true);
      act(() => controls().setIsSliding(false));
      expect(lyrics().isControlsInteractionActive).toBe(false);
      act(() => compact(true));
      expect(clockVisible()).toBe(false);
      act(() => compact(false));
      expect(clockVisible()).toBe(true);
    } finally {
      if (renderer) await act(async () => renderer.unmount());
      fetch.mockRestore();
    }
  });

  it('starts the lyrics morph and rotation in the press handler, including when switching from queue', async () => {
    const { withTiming } = require('react-native-reanimated');
    const fetch = jest.spyOn(api, 'authFetch').mockResolvedValue({
      ok: true, json: async () => ({ lyrics: '[00:01.00]First line' }),
    });
    let renderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(<FullPlayerModal isPlayerVisible currentTrack={mockTrack} />);
      });
      const controls = () => renderer.root.findByType('PlayerControls').props;
      const lyrics = () => renderer.root.findByType('AppleLyricsView').props;
      const headerOpacity = () => require('react-native').StyleSheet.flatten(
        renderer.root.findByType(PlayerHeader).parent.props.style,
      ).opacity;
      const open = async () => {
        withTiming.mockClear();
        await act(async () => {
          controls().onToggleLyrics();
          expect(withTiming).toHaveBeenCalledWith(1, expect.objectContaining({ duration: 750 }));
          expect(withTiming).toHaveBeenCalledWith(360, expect.objectContaining({ duration: 850 }));
        });
        expect(controls().isQueueVisible).toBe(false);
        expect(lyrics().isLyricsView).toBe(true);
        expect(headerOpacity()).toBe(0);
      };
      const hiddenQueue = renderer.root.findByType('QueuePanel').props;
      await open();
      expect(renderer.root.findByType('QueuePanel').props).toBe(hiddenQueue);
      await act(async () => lyrics().onCloseLyrics());
      expect(lyrics().isLyricsView).toBe(false);
      expect(headerOpacity()).toBe(1);
      await open();
      await act(async () => controls().onToggleQueue());
      expect(controls().isQueueVisible).toBe(true);
      expect(lyrics().isLyricsView).toBe(false);
      expect(headerOpacity()).toBe(0);
      await open();
      await act(async () => controls().onToggleLyrics());
      expect(lyrics().isLyricsView).toBe(false);
    } finally {
      if (renderer) await act(async () => renderer.unmount());
      fetch.mockRestore();
    }
  });

  it('shows play as soon as the coordinator accepts pause, before the audio status updates', async () => {
    let renderer;
    const props = { currentTrack: mockTrack, isPlayerVisible: true, isPlaying: true };
    await act(async () => {
      renderer = TestRenderer.create(
        <FullPlayerModal {...props} currentPlayback={{ intent: 'play', status: 'playing' }} />,
      );
    });
    const controls = () => renderer.root.findByType('PlayerControls').props;
    expect(controls().isPlaying).toBe(true);
    await act(async () => renderer.update(
      <FullPlayerModal {...props} currentPlayback={{ intent: 'pause', status: 'paused' }} />,
    ));
    expect(controls().isPlaying).toBe(false);
    await act(async () => renderer.update(
      <FullPlayerModal {...props} isPlaying={false} currentPlayback={{ intent: 'play', status: 'starting' }} />,
    ));
    expect(controls().isPlaying).toBe(true);
    await act(async () => renderer.unmount());
  });

  it('renders the speed control between the loading badge and menu', async () => {
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <FullPlayerModal
          isPlayerVisible={true}
          currentTrack={mockTrack}
          isPlaying={true}
          currentTime={15}
          duration={354}
          isLoading={true}
          onPlaybackRateChange={jest.fn()}
        />,
      );
    });

    const root = renderer.root;
    // Find the header right container
    const headerRight = root.find(
      (n) => n.props?.style === styles.topHeaderRight,
    );
    expect(headerRight).toBeTruthy();

    const children = React.Children.toArray(headerRight.props.children);
    expect(children.map(child => child.type)).toEqual([PlaybackSpeedControl, MenuView]);
  });

  it('forwards current-track loading to the timeline controls', async () => {
    const props = {
      isPlayerVisible: true,
      currentTrack: mockTrack,
      isPlaying: true,
      isLoading: false,
    };
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <FullPlayerModal {...props} isLoading={true} currentPlayback={{ status: 'starting' }} />,
      );
    });
    expect(renderer.root.findByType('PlayerControls').props.isLoading).toBe(true);
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(0);

    await act(async () => {
      renderer.update(
        <FullPlayerModal {...props} currentPlayback={{ status: 'starting' }} />,
      );
    });
    expect(renderer.root.findByType('PlayerControls').props.isLoading).toBe(false);
    await act(async () => renderer.unmount());
  });

  it('configures native MenuView as a pop-up button and handles action callbacks', async () => {
    const onAddToPlaylist = jest.fn();
    const onEditTrack = jest.fn();

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <FullPlayerModal
          isPlayerVisible={true}
          currentTrack={mockTrack}
          isPlaying={true}
          currentTime={15}
          duration={354}
          onAddToPlaylist={onAddToPlaylist}
          onEditTrack={onEditTrack}
          isLoading={false}
        />,
      );
    });

    const root = renderer.root;
    const menuView = root.findByProps({ testID: 'native-menu-view' });
    expect(menuView).toBeTruthy();

    // Verify pop-up button configuration (shouldOpenOnLongPress = false => primary action popup)
    expect(menuView.props.shouldOpenOnLongPress).toBe(false);
    expect(menuView.props.title).toBeUndefined();
    expect(menuView.props.actions).toEqual([
      {
        id: 'add_to_playlist',
        title: 'Add to Playlist',
        image: 'add-to-playlist',
      },
      { id: 'edit_track', title: 'Edit Track', image: 'pencil' },
    ]);

    // Select "Add to Playlist"
    act(() => {
      menuView.props.onPressAction({
        nativeEvent: { event: 'add_to_playlist' },
      });
    });
    expect(onAddToPlaylist).toHaveBeenCalledWith(mockTrack);

    // Select "Edit Track"
    act(() => {
      menuView.props.onPressAction({ nativeEvent: { event: 'edit_track' } });
    });
    expect(onEditTrack).toHaveBeenCalledWith(mockTrack);
  });

  it('shows the actual Wave anchor and the change in position for the playing track', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    const track = { ...mockTrack, wave_trace: {
      action: 'after_reserve', source: 'alternate', anchor_title: 'Anchor',
      mix_position: 5, server_position: 1, start_position: 2,
    } };
    let renderer;
    try {
      await act(async () => {
        renderer = TestRenderer.create(<FullPlayerModal currentTrack={track} isPlayerVisible />);
      });
      const menu = renderer.root.findByProps({ testID: 'native-menu-view' });
      expect(menu.props.actions).toContainEqual(expect.objectContaining({ id: 'wave_trace' }));
      act(() => menu.props.onPressAction({ nativeEvent: { event: 'wave_trace' } }));
      const [title, message] = alert.mock.lastCall;
      expect(title).toBe(mockTrack.title);
      expect(message).toContain('after an offline track had already started');
      expect(message).toContain('Reference track: Anchor');
      expect(message).toContain('#5 in the mix → #1 in the server response → #2 after sorting on iOS');
    } finally {
      if (renderer) await act(async () => renderer.unmount());
      alert.mockRestore();
    }
  });

  it('does not have layout sliding animation on topHeaderRight so badge appears in place with fade', async () => {
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <FullPlayerModal
          isPlayerVisible={true}
          currentTrack={mockTrack}
          isPlaying={true}
          currentTime={15}
          duration={354}
          isLoading={true}
        />,
      );
    });

    const root = renderer.root;
    const headerRight = root.find(
      (n) => n.props?.style === styles.topHeaderRight,
    );
    expect(headerRight).toBeTruthy();
    // topHeaderRight should be a standard View without layout spring transitions
    expect(headerRight.props.layout).toBeUndefined();
  });

  it('provides ActionSheet fallback in PlayerHeader when native menu is unavailable', () => {
    const handleMenuAction = jest.fn();
    const showActionSheetSpy = jest
      .spyOn(ActionSheetIOS, 'showActionSheetWithOptions')
      .mockImplementation((opts, cb) => {
        cb(1); // Select first action: "Add to Playlist"
      });

    // Mock NODE_ENV to simulate non-test environment where native menu is missing
    const origEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    Constants.appOwnership = 'expo';

    try {
      expect(isNativeMenuAvailable()).toBe(false);

      let renderer;
      act(() => {
        renderer = TestRenderer.create(
          <PlayerHeader
            styles={styles}
            handleClose={jest.fn()}
            displayTitle="Bohemian Rhapsody"
            handleMenuAction={handleMenuAction}
            menuActions={[
              { id: 'add_to_playlist', title: 'Add to Playlist' },
              { id: 'edit_track', title: 'Edit Track' },
            ]}
          />,
        );
      });

      const root = renderer.root;
      // In fallback mode, a TouchableOpacity is rendered instead of native MenuView
      const buttons = root.findAllByType(TouchableOpacity);
      const menuButton = buttons.find(
        (b) => b.props.accessibilityLabel === 'Track options',
      );
      expect(menuButton).toBeTruthy();

      // Trigger fallback press
      act(() => {
        menuButton.props.onPress();
      });

      expect(showActionSheetSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          options: ['Cancel', 'Add to Playlist', 'Edit Track'],
          cancelButtonIndex: 0,
        }),
        expect.any(Function),
      );
      expect(showActionSheetSpy.mock.calls[0][0].title).toBeUndefined();
      expect(handleMenuAction).toHaveBeenCalledWith({
        nativeEvent: { event: 'add_to_playlist' },
      });
    } finally {
      process.env.NODE_ENV = origEnv;
      delete Constants.appOwnership;
      showActionSheetSpy.mockRestore();
    }
  });

  describe('artist navigation control (contracts 3.4 & 6.2)', () => {
    const artistTrack = {
      id: 'trk-100',
      title: 'Paranoid Android',
      artist: 'Radiohead',
      artist_id: 'art_radiohead_123',
    };

    it('renders accessible tappable artist control with touch target >= 44pt and VoiceOver label', async () => {
      const onArtistPressMock = jest.fn();
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <FullPlayerModal
            isPlayerVisible={true}
            currentTrack={artistTrack}
            isPlaying={true}
            currentTime={30}
            duration={383}
            onArtistPress={onArtistPressMock}
          />,
        );
      });

      const root = renderer.root;
      const artistButton = root.findByProps({ testID: 'player-artist-button' });
      expect(artistButton).toBeTruthy();
      expect(artistButton.props.accessibilityRole).toBe('button');
      expect(artistButton.props.accessibilityLabel).toBe('Artist page for Radiohead');
      expect(artistButton.props.hitSlop.top).toBeGreaterThanOrEqual(8);
      expect(artistButton.props.hitSlop.bottom).toBeGreaterThanOrEqual(8);
      expect(artistButton.props.hitSlop.left).toBeGreaterThanOrEqual(8);
      expect(artistButton.props.hitSlop.right).toBeGreaterThanOrEqual(8);
      expect(artistButton.props.style.minHeight).toBeUndefined();

      const artistText = artistButton.findByType(Text);
      expect(artistText.props.children).toBe('Radiohead');
      expect(artistText.props.numberOfLines).toBe(1);
      expect(artistText.props.ellipsizeMode).toBe('tail');
    });

    it('selecting an artist in the menu navigates by stable artistId without altering playback or queue', async () => {
      const onArtistPressMock = jest.fn();
      const togglePlayPauseMock = jest.fn();
      const fetchNextTrackMock = jest.fn();
      const playPreviousTrackMock = jest.fn();

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <FullPlayerModal
            isPlayerVisible={true}
            currentTrack={artistTrack}
            isPlaying={true}
            currentTime={30}
            duration={383}
            togglePlayPause={togglePlayPauseMock}
            fetchNextTrack={fetchNextTrackMock}
            playPreviousTrack={playPreviousTrackMock}
            onArtistPress={onArtistPressMock}
          />,
        );
      });

      const root = renderer.root;
      const artistMenu = root.findAllByType(MenuView).find(
        (menu) => menu.props.actions.some((action) => action.id === 'artist:art_radiohead_123'),
      );

      act(() => {
        artistMenu.props.onPressAction({ nativeEvent: { event: 'artist:art_radiohead_123' } });
      });

      expect(onArtistPressMock).toHaveBeenCalledTimes(1);
      expect(onArtistPressMock).toHaveBeenCalledWith('art_radiohead_123');

      // Playback and queue controls must be completely untouched
      expect(togglePlayPauseMock).not.toHaveBeenCalled();
      expect(fetchNextTrackMock).not.toHaveBeenCalled();
      expect(playPreviousTrackMock).not.toHaveBeenCalled();
    });

    it('does not render tappable button when artist_id is missing', async () => {
      const trackWithoutArtistId = {
        id: 'trk-101',
        title: 'Various Song',
        artist: 'Various Artists',
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <FullPlayerModal
            isPlayerVisible={true}
            currentTrack={trackWithoutArtistId}
            isPlaying={true}
            currentTime={10}
            duration={200}
            onArtistPress={jest.fn()}
          />,
        );
      });

      const root = renderer.root;
      expect(root.findAllByProps({ testID: 'player-artist-button' })).toHaveLength(0);

      const texts = root.findAllByType(Text);
      const plainArtistText = texts.find((t) => t.props.children === 'Various Artists');
      expect(plainArtistText).toBeTruthy();
      expect(plainArtistText.props.numberOfLines).toBe(1);
      expect(plainArtistText.props.ellipsizeMode).toBe('tail');
    });

    it('does not render tappable button when onArtistPress is not provided', async () => {
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <FullPlayerModal
            isPlayerVisible={true}
            currentTrack={artistTrack}
            isPlaying={true}
            currentTime={10}
            duration={200}
          />,
        );
      });

      const root = renderer.root;
      expect(root.findAllByProps({ testID: 'player-artist-button' })).toHaveLength(0);
    });

    it('keeps long artist names on one line beside the playback rate badge', async () => {
      const longArtistTrack = {
        id: 'trk-102',
        title: 'Epic Journey',
        artist: 'A Very Long Symphony Orchestra Featuring Multiple Guest Soloists And Ensemble Collaborators',
        artist_id: 'art_long_456',
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <FullPlayerModal
            isPlayerVisible={true}
            currentTrack={longArtistTrack}
            isPlaying={true}
            currentTime={0}
            duration={600}
            onArtistPress={jest.fn()}
            playbackRate={0.8}
          />,
        );
      });

      const root = renderer.root;
      const artistButton = root.findByProps({ testID: 'player-artist-button' });
      expect(artistButton).toBeTruthy();
      const text = artistButton.findByType(Text);
      expect(text.props.numberOfLines).toBe(1);
      expect(text.props.ellipsizeMode).toBe('tail');
      const rate = root.findAllByType(Text).find(
        (node) => node.props.accessibilityLabel === 'Playback speed 0.8×',
      );
      expect(rate?.props.children).toBe('0.8×');
    });
  });
});

describe('S4 outgoing Share menu integration', () => {
  afterEach(() => { mockShareEnabled = false; mockPresentShare.mockReset(); });
  test.each([false, true])('share build capability=%s preserves Dislike and its callback', async enabled => {
    mockShareEnabled = enabled;
    const track = { id: '11111111-1111-4111-8111-111111111111', title: 'Fixture', artist: 'Fixture' };
    const dislike = jest.fn();
    let renderer;
    await act(async () => { renderer = TestRenderer.create(<FullPlayerModal isPlayerVisible currentTrack={track} onToggleDislike={dislike} />); });
    const menu = renderer.root.findByProps({ testID: 'native-menu-view' });
    expect(menu.props.actions.some(a => a.id === 'share')).toBe(enabled);
    expect(menu.props.actions.some(a => a.id === 'dislike')).toBe(true);
    await act(async () => { menu.props.onPressAction({ nativeEvent: { event: 'dislike' } }); });
    expect(dislike).toHaveBeenCalledWith(track);
    if (enabled) { await act(async () => { menu.props.onPressAction({ nativeEvent: { event: 'share' } }); }); expect(mockPresentShare).toHaveBeenCalledWith(track, 'track'); }
    await act(async () => renderer.unmount());
  });
});
