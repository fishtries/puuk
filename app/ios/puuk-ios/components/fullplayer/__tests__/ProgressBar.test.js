import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AppState } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { cancelAnimation, useReducedMotion, withRepeat, withTiming } from 'react-native-reanimated';
import { getPlaybackSnapshot, usePlaybackState } from '../../../hooks/playbackStatus';
import ProgressBar, { PlaybackProgressClock } from '../ProgressBar';
import styles from '../playerStyles';

jest.mock('react-native-gesture-handler', () => ({
  GestureDetector: ({ children }) => children,
  Gesture: {
    Pan: () => {
      const gesture = {};
      for (const name of ['onBegin', 'onUpdate', 'onEnd', 'onFinalize']) {
        gesture[name] = (callback) => { gesture[`_${name}`] = callback; return gesture; };
      }
      return gesture;
    },
  },
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  useAnimatedStyle: (fn) => fn(),
  useReducedMotion: jest.fn(() => false),
  useSharedValue: (value) => require('react').useRef({ value }).current,
  cancelAnimation: jest.fn(),
  runOnJS: jest.fn((fn) => fn),
  withRepeat: jest.fn((animation) => animation),
  withTiming: jest.fn((to) => to),
  Easing: { linear: value => value, inOut: fn => fn, sin: value => value },
}));

it('suspends visual updates only, then restores the new track without animating from the old one', () => {
  const previous = AppState.currentState;
  const observers = new Set();
  const subscribe = AppState.addEventListener;
  AppState.addEventListener = (event, listener) => {
    if (event === 'change') observers.add(listener);
    return { remove: () => observers.delete(listener) };
  };
  const change = state => act(() => {
    AppState.currentState = state;
    for (const notify of observers) notify(state);
  });
  let receive;
  const remove = jest.fn();
  const player = {
    currentStatus: { currentTime: 10, duration: 100, sourceAttemptId: 'A' },
    addListener: jest.fn((_, fn) => { receive = fn; return { remove }; }),
  };
  const emit = patch => act(() => {
    player.currentStatus = { ...player.currentStatus, ...patch };
    receive(player.currentStatus);
  });
  let transport;
  function Transport() { transport = usePlaybackState(player); return null; }
  const props = {
    player, styles, duration: 100, isSlidingShared: { value: false },
    slideProgressShared: { value: 0 }, sliderWidthShared: { value: 100 },
    durationShared: { value: 100 },
  };
  let tree;
  const visual = jest.fn();
  try {
    change('active');
    act(() => {
      tree = TestRenderer.create(<>
        <Transport />
        <React.Profiler id="progress" onRender={visual}>
          <PlaybackProgressClock {...props} isPlayerVisible />
          <ProgressBar {...props} isLoading />
        </React.Profiler>
      </>);
    });
    expect(props.slideProgressShared.value).toBe(0.1);
    change('inactive');
    change('background');
    expect(cancelAnimation).toHaveBeenCalledWith(props.slideProgressShared);
    visual.mockClear();
    withTiming.mockClear();
    withRepeat.mockClear();
    emit({ duration: 200, sourceAttemptId: 'B', currentTime: 0 });
    for (let i = 1; i <= 600; i++) emit({ currentTime: i / 10 });
    expect(getPlaybackSnapshot(player).currentTime).toBe(60);
    expect(transport.sourceAttemptId).toBe('B');
    expect(visual).not.toHaveBeenCalled();
    expect(withTiming).not.toHaveBeenCalled();
    expect(withRepeat).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    change('active');
    expect(props.slideProgressShared.value).toBe(0.3);
    expect(withTiming).not.toHaveBeenCalledWith(0.3, expect.anything());
    expect(withRepeat).toHaveBeenCalledTimes(1);
    emit({ currentTime: 61 });
    expect(withTiming).toHaveBeenCalledWith(0.305, expect.objectContaining({ duration: 100 }));
    expect(player.addListener).toHaveBeenCalledTimes(1);
  } finally {
    if (tree) act(() => { tree.unmount(); });
    AppState.currentState = previous;
    AppState.addEventListener = subscribe;
  }
  expect(observers.size).toBe(0);
  expect(remove).toHaveBeenCalledTimes(1);
});

it('updates exact progress without parent renders and leaves scrubbing in control', () => {
  let listener;
  const player = {
    currentStatus: { currentTime: 0, duration: 100 },
    addListener: (_name, callback) => {
      listener = callback;
      return { remove: jest.fn() };
    },
  };
  const isSlidingShared = { value: false };
  const slideProgressShared = { value: 0 };
  let renderer;
  act(() => {
    renderer = TestRenderer.create(<PlaybackProgressClock player={player}
      isPlayerVisible isSlidingShared={isSlidingShared} slideProgressShared={slideProgressShared} />);
  });
  const emit = (currentTime) => {
    player.currentStatus = { currentTime, duration: 100 };
    act(() => { listener(player.currentStatus); });
  };
  emit(0.15);
  expect(slideProgressShared.value).toBeCloseTo(0.0015);
  isSlidingShared.value = true;
  slideProgressShared.value = 0.8;
  emit(0.25);
  expect(slideProgressShared.value).toBe(0.8);
  isSlidingShared.value = false;
  emit(80.1);
  expect(slideProgressShared.value).toBeCloseTo(0.801);
  emit(20.2);
  expect(slideProgressShared.value).toBeCloseTo(0.202);
  act(() => { renderer.unmount(); });
});

it('keeps a scrub gesture attached through state updates and cancels without seeking', () => {
  const seekTo = jest.fn();
  const props = { styles, seekTo, duration: 100, isSlidingShared: { value: false },
    sliderWidthShared: { value: 100 }, slideProgressShared: { value: 0 },
    durationShared: { value: 100 } };
  let renderer;
  act(() => { renderer = TestRenderer.create(<ProgressBar {...props} currentTime={10} />); });
  const gesture = renderer.root.findByType(GestureDetector).props.gesture;
  act(() => { gesture._onBegin({ x: 25 }); });
  const { runOnJS } = require('react-native-reanimated');
  runOnJS.mockClear();
  act(() => { gesture._onUpdate({ x: 25.2 }); gesture._onUpdate({ x: 25.4 }); });
  expect(runOnJS).not.toHaveBeenCalled();
  expect(props.slideProgressShared.value).toBeCloseTo(0.254);
  expect(props.isSlidingShared.value).toBe(true);
  expect(renderer.root.findByType(GestureDetector).props.gesture).toBe(gesture);
  act(() => { renderer.update(<ProgressBar {...props} currentTime={10.1} isLoading />); });
  expect(renderer.root.findByType(GestureDetector).props.gesture).toBe(gesture);
  const loadingBar = renderer.root.findByProps({ accessibilityLabel: 'Loading track' });
  expect(loadingBar.props.style).toContain(styles.progressBarBackground);
  expect(loadingBar.props.accessibilityState).toEqual({ busy: true });
  expect(withRepeat).toHaveBeenCalledWith(0.6, -1, true);

  withRepeat.mockClear();
  cancelAnimation.mockClear();
  useReducedMotion.mockReturnValueOnce(true);
  act(() => { renderer.update(<ProgressBar {...props} currentTime={10.2} isLoading />); });
  expect(renderer.root.findByProps({ accessibilityLabel: 'Loading track' }).props.style)
    .toContain(styles.progressBarLoading);
  expect(cancelAnimation).toHaveBeenCalled();
  expect(withRepeat).not.toHaveBeenCalled();

  act(() => { renderer.update(<ProgressBar {...props} currentTime={10.1} />); });
  expect(renderer.root.findAllByProps({ accessibilityLabel: 'Loading track' })).toHaveLength(0);
  act(() => { gesture._onUpdate({ x: 75 }); });
  act(() => { gesture._onFinalize(); });
  expect(props.isSlidingShared.value).toBe(false);
  expect(seekTo).not.toHaveBeenCalled();
  act(() => { gesture._onBegin({ x: 75 }); });
  act(() => { gesture._onEnd(); gesture._onFinalize(); });
  expect(seekTo).toHaveBeenCalledTimes(1);
  expect(seekTo).toHaveBeenCalledWith(75);
  act(() => { renderer.unmount(); });
});
