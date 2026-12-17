import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, ActivityIndicator, AppState, Dimensions, StyleSheet, Text } from 'react-native';
import * as Haptics from 'expo-haptics';
import { PlaybackLoadingContext } from '../../../shared/components/TrackCard';
import * as settings from '../../../shared/storage/settings';
import YourMixCard from '../YourMixCard';

jest.mock('@expo/ui/community/menu', () => ({ MenuView: 'NativeMenu' }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Icon' }));

jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn, ...args) => fn(...args),
}));

jest.mock('react-native-reanimated', () => {
  const { View, Text } = require('react-native');
  const transition = direction => ({
    duration: ms => ({
      direction, ms,
      delay(value) { this.delayMs = value; return this; },
      easing(value) { this.curve = value; return this; },
      withInitialValues(value) { this.from = value; return this; },
      withTargetValues(value) { this.to = value; return this; },
    }),
  });
  return {
    __esModule: true,
    default: {
      createAnimatedComponent: (Comp) => Comp,
      View,
      Text,
    },
    Easing: { bezier: (...points) => points, inOut: fn => fn, sin: Math.sin },
    LinearTransition: transition('layout'),
    FadeOutUp: transition('out-up'),
    FadeInDown: transition('in-from-below'),
  };
});

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

jest.mock('expo-haptics', () => ({
  impactAsync: jest.fn(() => Promise.resolve()),
  ImpactFeedbackStyle: {
    Light: 'light',
    Medium: 'medium',
    Heavy: 'heavy',
  },
}));

jest.mock('expo-linear-gradient', () => {
  const { View } = require('react-native');
  return {
    LinearGradient: (props) => <View {...props} testID="linear-gradient" />,
  };
});

describe('YourMixCard', () => {
  const initialAppState = AppState.currentState;
  const caption = tree => tree.root.findByProps({ testID: 'your-mix-subtitle' })
    .findAllByType(Text).map(node => node.props.children).join(' ');
  beforeEach(() => {
    jest.clearAllMocks();
    AppState.currentState = 'active';
  });

  afterEach(() => {
    AppState.currentState = initialAppState;
    jest.restoreAllMocks();
  });

  test('animates only on the active home screen with motion enabled', async () => {
    let setMotion;
    let setAppState;
    const removeMotion = jest.fn();
    const removeAppState = jest.fn();
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation((_, cb) => {
      setMotion = cb;
      return { remove: removeMotion };
    });
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, cb) => {
      setAppState = cb;
      return { remove: removeAppState };
    });
    let renderer;
    await act(async () => { renderer = TestRenderer.create(<YourMixCard isVisible={false} />); });
    const animating = () => renderer.root.findAllByProps({ testID: 'your-mix-aurora-motion' }).length > 0;
    act(() => setAppState('active'));
    expect(animating()).toBe(false);
    act(() => renderer.update(<YourMixCard isVisible />));
    expect(animating()).toBe(true);
    act(() => setMotion(true));
    expect(animating()).toBe(false);
    act(() => setMotion(false));
    expect(animating()).toBe(true);
    act(() => setAppState('background'));
    expect(animating()).toBe(false);
    act(() => setAppState('active'));
    expect(animating()).toBe(true);
    act(() => renderer.update(<YourMixCard isVisible={false} />));
    expect(animating()).toBe(false);
    act(() => renderer.unmount());
    expect(removeMotion).toHaveBeenCalled();
    expect(removeAppState).toHaveBeenCalled();
  });

  test('a ready surface pauses in place while the hero is offscreen and releases in background', async () => {
    let setAppState;
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, cb) => {
      setAppState = cb;
      return { remove: jest.fn() };
    });
    let tree;
    await act(async () => { tree = TestRenderer.create(<YourMixCard />); });
    act(() => setAppState('active'));
    const part = name => tree.root.findByProps({ testID: 'your-mix-' + name });
    const surface = part('aurora-motion');
    act(() => surface.props.onReady());
    act(() => tree.update(<YourMixCard paused />));
    expect(surface.props.paused).toBe(true);
    act(() => tree.update(<YourMixCard isVisible={false} trackMoodId="rock" />));
    expect(part('aurora-motion')).toBe(surface);
    expect(surface.props.paused).toBe(true);
    expect(part('genre').props.entering).toBeUndefined();
    act(() => tree.update(<YourMixCard trackMoodId="rock" />));
    expect(part('aurora-motion')).toBe(surface);
    expect(surface.props).toMatchObject({ paused: false, index: 6 });
    act(() => setAppState('inactive'));
    expect(surface.props.paused).toBe(true);
    act(() => setAppState('background'));
    expect(tree.root.findAllByProps({ testID: 'your-mix-aurora-motion' })).toHaveLength(0);
    act(() => tree.unmount());
  });

  test.each([
    [430, 932, 86, 58],
    [390, 844, 86, 58],
    [390, 844, 96, 72],
    [375, 667, 52, 58],
    [320, 568, 74, 72],
  ])('leaves a visible shelf on %i × %i with and without the player', async (width, height, tabs, playingTabs) => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width, height, scale: 3, fontScale: 1 });
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    let tree;
    await act(async () => { tree = TestRenderer.create(<YourMixCard bottomInset={tabs} />); });
    const part = name => tree.root.findByProps({ testID: 'your-mix-' + name });
    const artwork = () => StyleSheet.flatten(part('artwork').props.style);
    const surface = part('aurora-motion');
    const checkLayout = (bar, player) => {
      const wave = artwork().height;
      expect(wave).toBeLessThanOrEqual(Math.round(height * 0.69));
      expect(height - wave - bar - player).toBeGreaterThanOrEqual(height >= 844 ? 140 : 96);
      expect(wave).toBeGreaterThan(height * 0.5);
      expect(artwork().justifyContent).toBe('center');
    };
    checkLayout(tabs, 0);
    expect(tree.root.findAllByProps({ testID: 'your-mix-scroll-hint' })).toHaveLength(0);
    const gradient = tree.root.findByProps({ testID: 'linear-gradient' });
    expect(gradient.props.colors.at(-1)).toBe('#000000');
    expect(gradient.props.locations.at(-1)).toBe(1);
    expect(gradient.props.locations.at(-2)).toBeGreaterThanOrEqual(0.95);
    act(() => tree.update(<YourMixCard bottomInset={playingTabs} miniPlayerHeight={98} />));
    checkLayout(playingTabs, 98);
    expect(part('aurora-motion')).toBe(surface);
    act(() => tree.unmount());
  });

  test('only plays your mix, even with legacy mood props and a detected subgenre', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'ru' });
    const start = jest.fn();
    const play = jest.fn();
    const rock = { id: 'rock', kind: 'family', name_en: 'Rock' };
    let tree;
    await act(async () => {
      tree = TestRenderer.create(
        <YourMixCard
          onPress={start}
          onPlayGenre={play}
          rankedMoods={[rock]}
          playingGenre={rock}
          genreStyles={[{ id: 'punk', parent_id: 'rock', name_en: 'Punk', track_count: 7 }]}
          trackMoodId="rock"
          trackStyle="Pop Rock"
        />,
      );
    });
    const button = tree.root.findByProps({ testID: 'your-mix-card' });
    expect(tree.root.findAllByType(Text).map(node => node.props.children))
      .toEqual(['your mix', 'Рок', '·', 'Pop Rock']);
    expect(tree.root.findAllByProps({ testID: 'your-mix-moods' })).toHaveLength(0);
    expect(tree.root.findAllByType('NativeMenu')).toHaveLength(0);
    expect(tree.root.findByProps({ testID: 'your-mix-subtitle-row' }).props.pointerEvents).toBe('none');
    expect(button.props.accessibilityValue.text).toBe('Рок · Pop Rock');
    await act(async () => button.props.onPress());
    expect(start).toHaveBeenCalledTimes(1);
    expect(Haptics.impactAsync).toHaveBeenCalledWith(Haptics.ImpactFeedbackStyle.Medium);
    expect(play).not.toHaveBeenCalled();
    act(() => tree.unmount());
  });

  test('keeps the aurora clear behind the title and shadows only the lettering', async () => {
    let tree;
    await act(async () => {
      tree = TestRenderer.create(<YourMixCard trackMoodId="latin" trackStyle="Salsa" />);
    });
    const { colors, locations } = tree.root.findByProps({ testID: 'linear-gradient' }).props;
    expect(colors).toHaveLength(locations.length);
    const start = locations.findLastIndex(stop => stop <= 0.30);
    const end = locations.findIndex(stop => stop >= 0.80);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    for (const color of colors.slice(start, end + 1)) expect(color).toBe('rgba(0, 0, 0, 0)');
    const labels = tree.root.findAllByType(Text);
    expect(labels).toHaveLength(4);
    for (const node of labels) {
      const title = node.props.children === 'your mix';
      expect(StyleSheet.flatten(node.props.style)).toMatchObject({
        textShadowColor: 'rgba(0, 0, 0, 0.42)',
        textShadowOffset: { width: 0, height: title ? 2 : 1 },
        textShadowRadius: title ? 12 : 6,
      });
    }
    act(() => tree.unmount());
  });

  test('shows the genre and matching style without restarting the surface or the title', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'ru' });
    const card = (style, family = 'hip-hop') => <YourMixCard trackMoodId={family} trackStyle={style} />;
    let tree;
    await act(async () => { tree = TestRenderer.create(card('Cloud Rap')); });
    const subtitle = () => caption(tree);
    const surface = () => tree.root.findByProps({ testID: 'your-mix-aurora-motion' });
    const title = () => tree.root.findAllByType(Text).find(t => t.props.children === 'your mix');
    const row = () => tree.root.findByProps({ testID: 'your-mix-subtitle-row' });
    const original = surface();
    const heading = title();
    const genre = () => tree.root.findByProps({ testID: 'your-mix-genre' });
    const divider = () => tree.root.findByProps({ testID: 'your-mix-divider' });
    const style = () => tree.root.findByProps({ testID: 'your-mix-subgenre' });
    const container = row();
    const label = genre();
    const dot = divider();
    const first = style();
    expect(dot.props.entering).toBe(first.props.entering);
    expect(dot.props.exiting).toBe(first.props.exiting);
    expect(container.props.entering).toBeUndefined();
    expect(first.props.entering).toMatchObject({
      direction: 'in-from-below', ms: 360, delayMs: 40, from: { transform: [{ translateY: 20 }] },
    });
    expect(first.props.exiting).toMatchObject({
      direction: 'out-up', ms: 320, to: { transform: [{ translateY: -20 }] },
    });
    expect(subtitle()).toBe('Хип-хоп · Cloud Rap');
    act(() => tree.update(card('Trap')));
    expect(subtitle()).toBe('Хип-хоп · Trap');
    expect(row()).toBe(container);
    expect(genre()).toBe(label);
    expect(divider()).toBe(dot);
    expect(style()).not.toBe(first);
    const second = style();
    const slideIn = second.props.entering;
    act(() => tree.update(card('Trap')));
    expect(style()).toBe(second);
    expect(surface()).toBe(original);
    expect(title()).toBe(heading);
    expect(surface().props.index).toBe(2);
    act(() => tree.update(card('Pop Rock', 'rock')));
    expect(subtitle()).toBe('Рок · Pop Rock');
    expect(surface().props.index).toBe(6);
    expect(genre()).not.toBe(label);
    expect(genre().props.entering).toBe(slideIn);
    expect(title()).toBe(heading);
    act(() => tree.update(card('РОК', 'rock')));
    expect(subtitle()).toBe('Рок');
    act(() => tree.update(card(null)));
    expect(subtitle()).toBe('Хип-хоп');
    act(() => tree.update(<YourMixCard />));
    expect(subtitle()).toBe('на основе твоих вкусов');
    expect(surface().props.index).toBe(0);
    expect(surface()).toBe(original);
    act(() => tree.unmount());
  });

  test('reduced motion updates localized mix labels without sliding them', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'ru' });
    let tree;
    await act(async () => {
      tree = TestRenderer.create(<YourMixCard trackMoodId="rock" />);
    });
    act(() => tree.update(<YourMixCard trackMoodId="electronic" trackStyle="Джангл" />));
    expect(tree.root.findAllByProps({ testID: 'your-mix-aurora-motion' })).toHaveLength(0);
    for (const testID of ['your-mix-genre', 'your-mix-subgenre', 'your-mix-subtitle', 'your-mix-divider']) {
      const part = tree.root.findByProps({ testID });
      expect(part.props.layout).toBeUndefined();
      expect(part.props.entering).toBeUndefined();
      expect(part.props.exiting).toBeUndefined();
    }
    expect(caption(tree)).toBe('Электроника · Джангл');
    act(() => tree.unmount());
  });

  test('shows pending playback immediately and shares a rapid double tap', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(true);
    let finish;
    const onPress = jest.fn(() => new Promise(resolve => { finish = resolve; }));
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<YourMixCard onPress={onPress} />);
    });
    const button = renderer.root.findByProps({ testID: 'your-mix-card' });
    act(() => {
      button.props.onPress();
      button.props.onPress();
    });
    expect(onPress).toHaveBeenCalledTimes(1);
    expect(button.props.accessibilityState.busy).toBe(true);
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(1);
    await act(async () => finish());
    expect(button.props.disabled).toBe(false);
    expect(renderer.root.findAllByType(ActivityIndicator)).toHaveLength(0);
    act(() => renderer.unmount());
  });

  test('the live aurora shows a pending start and buffering without a separate spinner or remount', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    let finish;
    const start = () => new Promise(resolve => { finish = resolve; });
    const card = loading => (
      <PlaybackLoadingContext.Provider value={loading}>
        <YourMixCard onPress={start} />
      </PlaybackLoadingContext.Provider>
    );
    let tree;
    await act(async () => { tree = TestRenderer.create(card(false)); });
    const wave = () => tree.root.findByProps({ testID: 'your-mix-aurora-motion' });
    const surface = wave();
    const button = tree.root.findByProps({ testID: 'your-mix-card' });
    act(() => surface.props.onReady());
    expect(wave().props.loading).toBe(false);
    act(() => { button.props.onPress(); });
    expect(wave().props.loading).toBe(true);
    expect(tree.root.findAllByType(ActivityIndicator)).toHaveLength(0);
    act(() => tree.update(card(true)));
    await act(async () => finish());
    expect(wave().props.loading).toBe(true);
    expect(button.props.accessibilityState).toEqual({ busy: true, disabled: false });
    act(() => tree.update(card(false)));
    expect(wave().props.loading).toBe(false);
    expect(button.props.accessibilityState.busy).toBe(false);
    expect(wave()).toBe(surface);
    act(() => tree.unmount());
  });
});
