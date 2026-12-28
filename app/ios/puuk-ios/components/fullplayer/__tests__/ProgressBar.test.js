import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Animated, AppState, Easing } from 'react-native';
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

let timing;
beforeEach(() => {
  timing = jest.spyOn(Animated, 'timing').mockImplementation((value, { toValue }) => ({
    start: () => value.setValue(toValue),
  }));
});
afterEach(() => timing.mockRestore());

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
    playbackProgress: new Animated.Value(0), sliderWidthShared: { value: 100 },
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
    expect(props.playbackProgress.__getValue()).toBe(0.1);
    const stop = jest.spyOn(props.playbackProgress, 'stopAnimation');
    change('inactive');
    change('background');
    expect(stop).toHaveBeenCalled();
    visual.mockClear();
    timing.mockClear();
    withTiming.mockClear();
    withRepeat.mockClear();
    emit({ duration: 200, sourceAttemptId: 'B', currentTime: 0 });
    for (let i = 1; i <= 600; i++) emit({ currentTime: i / 10 });
    expect(getPlaybackSnapshot(player).currentTime).toBe(60);
    expect(transport.sourceAttemptId).toBe('B');
    expect(visual).not.toHaveBeenCalled();
    expect(withTiming).not.toHaveBeenCalled();
    expect(timing).not.toHaveBeenCalled();
    expect(withRepeat).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    change('active');
    expect(props.playbackProgress.__getValue()).toBe(0.3);
    expect(timing).not.toHaveBeenCalled();
    expect(withRepeat).toHaveBeenCalledTimes(1);
    emit({ currentTime: 61 });
    expect(timing).toHaveBeenCalledWith(props.playbackProgress, {
      duration: 100, toValue: 0.305, easing: Easing.linear, useNativeDriver: true, isInteraction: false,
    });
    expect(player.addListener).toHaveBeenCalledTimes(1);
  } finally {
    if (tree) act(() => { tree.unmount(); });
    AppState.currentState = previous;
    AppState.addEventListener = subscribe;
  }
  expect(observers.size).toBe(0);
  expect(remove).toHaveBeenCalledTimes(1);
});

it('drives the visible fill without rendering every position and snaps back after compact lyrics', () => {
  const render = jest.fn();
  let receive;
  const player = {
    currentStatus: { currentTime: 1, duration: 100 },
    addListener: jest.fn((_, fn) => { receive = fn; return { remove: jest.fn() }; }),
  };
  const emit = (time) => act(() => {
    player.currentStatus = { ...player.currentStatus, currentTime: time };
    receive(player.currentStatus);
  });
  function Transport() { usePlaybackState(player); return null; }
  const value = new Animated.Value(0);
  const sliding = { value: false };
  const clock = visible => (
    <>
      <Transport />
      <React.Profiler id="clock" onRender={render}>
        <PlaybackProgressClock player={player} isPlayerVisible={visible}
          isSlidingShared={sliding} playbackProgress={value} />
      </React.Profiler>
    </>
  );
  let renderer;
  act(() => { renderer = TestRenderer.create(clock(true)); });
  try {
    render.mockClear();
    timing.mockClear();
    for (let i = 1; i <= 10; ++i) emit(1 + i / 10);
    emit(2);
    expect(value.__getValue()).toBeCloseTo(0.02);
    expect(timing).toHaveBeenCalledTimes(10);
    expect(render).not.toHaveBeenCalled();
    act(() => renderer.update(clock(false)));
    timing.mockClear();
    for (let i = 1; i <= 600; ++i) emit(2 + i / 10);
    expect(getPlaybackSnapshot(player).currentTime).toBe(62);
    expect(value.__getValue()).toBeCloseTo(0.02);
    act(() => renderer.update(clock(true)));
    expect(value.__getValue()).toBeCloseTo(0.62);
    expect(timing).not.toHaveBeenCalled();
    expect(player.addListener).toHaveBeenCalledTimes(1);
    emit(63);
    expect(timing).toHaveBeenCalledWith(value, expect.objectContaining({ toValue: 0.63, duration: 100 }));
  } finally {
    act(() => renderer.unmount());
  }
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
  const playbackProgress = new Animated.Value(0);
  let renderer;
  act(() => {
    renderer = TestRenderer.create(<PlaybackProgressClock player={player}
      isPlayerVisible isSlidingShared={isSlidingShared} playbackProgress={playbackProgress} />);
  });
  const emit = (currentTime) => {
    player.currentStatus = { currentTime, duration: 100 };
    act(() => { listener(player.currentStatus); });
  };
  emit(0.15);
  expect(playbackProgress.__getValue()).toBeCloseTo(0.0015);
  isSlidingShared.value = true;
  playbackProgress.setValue(0.8);
  emit(0.25);
  expect(playbackProgress.__getValue()).toBe(0.8);
  isSlidingShared.value = false;
  emit(80.1);
  expect(playbackProgress.__getValue()).toBeCloseTo(0.801);
  emit(20.2);
  expect(playbackProgress.__getValue()).toBeCloseTo(0.202);
  act(() => { renderer.unmount(); });
});

it('uses the measured width and hands the fill to the UI thread during a drag', () => {
  const props = {
    styles, isSlidingShared: { value: false }, playbackProgress: new Animated.Value(0.2),
    sliderWidthShared: { value: 100 }, durationShared: { value: 50 },
  };
  let renderer;
  const style = base => renderer.root.findAll(node => Array.isArray(node.props.style) &&
    node.props.style.includes(base)).at(-1).props.style.at(-1);
  act(() => { renderer = TestRenderer.create(<ProgressBar {...props} />); });
  try {
    const gesture = renderer.root.findByType(GestureDetector).props.gesture;
    const bar = renderer.root.find(node => node.props.style === styles.progressContainer);
    const offset = () => renderer.root.findByType(Animated.View).props.style.at(-1)
      .transform[0].translateX.__getValue();
    const layout = width => act(() => bar.props.onLayout({ nativeEvent: { layout: { width } } }));
    layout(100);
    expect(offset()).toBeCloseTo(-80);
    layout(200);
    expect(offset()).toBeCloseTo(-160);
    expect(style(styles.progressBarFill)).toEqual({ opacity: 0 });
    expect(style(styles.progressThumb)).toEqual({ opacity: 0 });
    act(() => { gesture._onBegin({ x: 150 }); });
    expect(style(styles.progressBarFill)).toEqual({ opacity: 1, transform: [{ translateX: -50 }] });
    expect(style(styles.progressThumb)).toEqual({ opacity: 1, transform: [{ translateX: 150 }] });
    act(() => { gesture._onEnd(); gesture._onFinalize(); });
    expect(style(styles.progressThumb)).toEqual({ opacity: 0 });
    expect(style(styles.progressBarFill)).toEqual({ opacity: 0 });
    expect(offset()).toBeCloseTo(-50);
  } finally {
    act(() => renderer.unmount());
  }
});

it('restores exact progress without a timing animation with Reduce Motion enabled', () => {
  useReducedMotion.mockReturnValueOnce(true);
  const ratio = new Animated.Value(0);
  let tree;
  act(() => {
    tree = TestRenderer.create(<PlaybackProgressClock currentTime={13} duration={20}
      isPlayerVisible isSlidingShared={{ value: false }} playbackProgress={ratio} />);
  });
  expect(ratio.__getValue()).toBeCloseTo(0.65);
  expect(timing).not.toHaveBeenCalled();
  act(() => tree.unmount());
});

it('keeps a scrub gesture attached through state updates and cancels without seeking', () => {
  const seekTo = jest.fn();
  const props = { styles, seekTo, setIsSliding: jest.fn(), duration: 100, isSlidingShared: { value: false },
    sliderWidthShared: { value: 100 }, playbackProgress: new Animated.Value(0),
    durationShared: { value: 100 } };
  let renderer;
  act(() => { renderer = TestRenderer.create(<ProgressBar {...props} currentTime={10} />); });
  const gesture = renderer.root.findByType(GestureDetector).props.gesture;
  act(() => { gesture._onBegin({ x: 25 }); });
  const { runOnJS } = require('react-native-reanimated');
  runOnJS.mockClear();
  act(() => { gesture._onUpdate({ x: 25.2 }); gesture._onUpdate({ x: 25.4 }); });
  expect(runOnJS).not.toHaveBeenCalled();
  expect(props.playbackProgress.__getValue()).toBe(0);
  expect(props.isSlidingShared.value).toBe(true);
  expect(props.setIsSliding.mock.calls).toEqual([[true]]);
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
  expect(props.setIsSliding.mock.calls).toEqual([[true], [false]]);
  expect(props.playbackProgress.__getValue()).toBe(0);
  act(() => { gesture._onBegin({ x: 75 }); });
  act(() => { gesture._onEnd({}, true); gesture._onFinalize({}, true); });
  expect(props.setIsSliding.mock.calls).toEqual([[true], [false], [true], [false]]);
  expect(seekTo).toHaveBeenCalledTimes(1);
  expect(seekTo).toHaveBeenCalledWith(75);
  expect(props.playbackProgress.__getValue()).toBeCloseTo(0.75);
  act(() => { renderer.unmount(); });
});

it('restores the latest position if iOS cancels an active drag after playback pauses', () => {
  const seekTo = jest.fn();
  let receive;
  const player = {
    currentStatus: { currentTime: 10, duration: 100, playing: true },
    addListener: jest.fn((_, fn) => { receive = fn; return { remove: jest.fn() }; }),
  };
  const props = {
    styles, player, seekTo, duration: 100, isSlidingShared: { value: false },
    sliderWidthShared: { value: 100 }, playbackProgress: new Animated.Value(0),
    durationShared: { value: 100 },
  };
  let renderer;
  act(() => {
    renderer = TestRenderer.create(<>
      <PlaybackProgressClock {...props} isPlayerVisible />
      <ProgressBar {...props} />
    </>);
  });
  try {
    const gesture = renderer.root.findByType(GestureDetector).props.gesture;
    act(() => { gesture._onBegin({ x: 20 }); gesture._onUpdate({ x: 80 }); });
    act(() => receive({ currentTime: 12, duration: 100, playing: false }));
    act(() => { gesture._onEnd({}, false); gesture._onFinalize({}, false); });
    expect(props.isSlidingShared.value).toBe(false);
    expect(seekTo).not.toHaveBeenCalled();
    expect(props.playbackProgress.__getValue()).toBeCloseTo(0.12);
  } finally {
    act(() => renderer.unmount());
  }
});
