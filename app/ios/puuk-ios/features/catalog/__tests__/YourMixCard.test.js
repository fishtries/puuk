import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, AppState, Text } from 'react-native';
import * as settings from '../../../shared/storage/settings';
import YourMixCard from '../YourMixCard';

jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn, ...args) => fn(...args),
}));

jest.mock('react-native-reanimated', () => {
  const { View, Text } = require('react-native');
  return {
    __esModule: true,
    default: {
      createAnimatedComponent: (Comp) => Comp,
      View,
      Text,
    },
    FadeIn: { duration: () => ({}) },
    FadeOut: { duration: () => ({}) },
    FadeOutUp: { duration: () => ({}) },
    FadeInDown: {
      delay: () => ({ duration: () => ({}) }),
      duration: () => ({
        springify: () => ({}),
      }),
    },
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
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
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

  test('an unlisted track family colors the same GL surface and yields to a pill preview', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const start = jest.fn();
    const play = jest.fn();
    const card = trackMoodId => (
      <YourMixCard trackMoodId={trackMoodId} onPress={start} onPlayGenre={play} />
    );
    let tree;
    await act(async () => { tree = TestRenderer.create(card('jazz')); });
    const wave = () => tree.root.findByProps({ testID: 'your-mix-aurora-motion' });
    const surface = wave();
    expect(surface.props.index).toBe(10);
    expect(tree.root.findAllByProps({ testID: 'mood-jazz' })).toHaveLength(0);
    await act(async () => tree.root.findByProps({ testID: 'your-mix-card' }).props.onPress());
    expect(start).toHaveBeenCalledTimes(1);
    expect(play).not.toHaveBeenCalled();
    const preview = () => tree.root.findByProps({ testID: 'mood-pop' }).props.onPress();
    act(preview);
    expect(wave().props.index).toBe(3);
    act(() => tree.update(card('rock')));
    expect(wave().props.index).toBe(3);
    act(preview);
    expect(wave().props.index).toBe(6);
    act(() => tree.update(card(null)));
    expect(wave()).toBe(surface);
    expect(wave().props.index).toBe(0);
    act(() => tree.unmount());
  });

  test('shows the genre and matching style without restarting the surface or the title', async () => {
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    jest.spyOn(settings, 'getSettings').mockReturnValue({ language: 'ru' });
    const play = jest.fn();
    const card = style => <YourMixCard trackMoodId="hip-hop" trackStyle={style} onPlayGenre={play} />;
    let tree;
    await act(async () => { tree = TestRenderer.create(card('Cloud Rap')); });
    const subtitle = () => tree.root.findByProps({ testID: 'your-mix-subtitle' }).props.children;
    const surface = () => tree.root.findByProps({ testID: 'your-mix-aurora-motion' });
    const title = () => tree.root.findAllByType(Text).find(t => t.props.children === 'your mix');
    const original = surface();
    const heading = title();
    expect(subtitle()).toBe('Хип-хоп · Cloud Rap');
    act(() => tree.update(card('Trap')));
    expect(subtitle()).toBe('Хип-хоп · Trap');
    expect(surface()).toBe(original);
    expect(title()).toBe(heading);
    const preview = () => tree.root.findByProps({ testID: 'mood-pop' }).props.onPress();
    act(preview);
    expect(subtitle()).toBe('Поп');
    act(preview);
    expect(subtitle()).toBe('Хип-хоп · Trap');
    act(() => tree.update(card(null)));
    expect(subtitle()).toBe('Хип-хоп');
    act(() => tree.update(<YourMixCard />));
    expect(subtitle()).toBe('на основе твоих вкусов');
    act(() => tree.unmount());
  });

  test('renders "your mix" title text matching web design and sketch', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<YourMixCard onPress={() => {}} />);
    });

    const root = renderer.root;
    const texts = root.findAllByType(Text);
    const hasTitle = texts.some((t) => t.props.children === 'your mix');
    expect(hasTitle).toBe(true);
  });

  test('does not render "tap to play" or "playing" pills for clean sketch look', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(<YourMixCard onPress={() => {}} />);
    });

    const root = renderer.root;
    const texts = root.findAllByType(Text);
    const hasPillText = texts.some(
      (t) =>
        t.props.children === 'tap to play' || t.props.children === 'playing',
    );
    expect(hasPillText).toBe(false);
  });

  test('shows pending playback immediately and shares a rapid double tap', async () => {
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
    await act(async () => finish());
    expect(button.props.disabled).toBe(false);
  });


  test.each(['electronic', 'hip-hop', 'pop', 'ambient', 'latin'])(
    'selects %s without starting playback, then toggles back to your mix',
    async id => {
      const play = jest.fn();
      const start = jest.fn();
      let tree;
      await act(async () => {
        tree = TestRenderer.create(<YourMixCard onPress={start} onPlayGenre={play} />);
      });
      const pill = () => tree.root.findByProps({ testID: `mood-${id}` });
      const hero = () => tree.root.findByProps({ testID: 'your-mix-card' });
      act(() => pill().props.onPress());
      expect(pill().props.accessibilityState.selected).toBe(true);
      expect(play).not.toHaveBeenCalled();
      await act(async () => hero().props.onPress());
      expect(play).toHaveBeenCalledWith({ kind: 'family', id });
      expect(start).not.toHaveBeenCalled();
      act(() => pill().props.onPress());
      expect(pill().props.accessibilityState.selected).toBe(false);
      await act(async () => hero().props.onPress());
      expect(start).toHaveBeenCalledTimes(1);
      act(() => tree.unmount());
    },
  );

  test('keeps a personalized genre playable across ranking changes and clears it when unavailable', async () => {
    const play = jest.fn();
    const rock = { id: 'rock', name_en: 'Rock', kind: 'family' };
    const defaults = ['electronic', 'hip-hop', 'pop', 'ambient', 'latin'].map(id => ({ id }));
    const render = rankedMoods => (
      <YourMixCard onPress={jest.fn()} onPlayGenre={play} rankedMoods={rankedMoods} />
    );
    let tree;
    await act(async () => { tree = TestRenderer.create(render([rock, ...defaults])); });
    const rockPill = () => tree.root.findByProps({ testID: 'mood-rock' });
    expect(rockPill().props.accessibilityLabel).toBe('Rock');
    expect(tree.root.findAllByProps({ testID: 'mood-latin' })).toHaveLength(0);
    act(() => rockPill().props.onPress());
    act(() => tree.update(render([...defaults, rock])));
    expect(rockPill().props.accessibilityState.selected).toBe(true);
    await act(async () => tree.root.findByProps({ testID: 'your-mix-card' }).props.onPress());
    expect(play).toHaveBeenCalledWith({ kind: 'family', id: 'rock' });
    act(() => tree.update(render([])));
    expect(tree.root.findAllByProps({ testID: 'mood-rock' })).toHaveLength(0);
    expect(tree.root.findAllByType(Text).some(node => node.props.children === 'your mix')).toBe(true);
    act(() => tree.unmount());
  });
});
