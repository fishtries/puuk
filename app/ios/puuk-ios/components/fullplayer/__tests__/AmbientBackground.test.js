import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, Animated, AppState, Easing, StyleSheet } from 'react-native';
import AmbientBackground from '../AmbientBackground';
import playerStyles from '../playerStyles';

jest.mock('expo-linear-gradient', () => {
  const React = require('react');
  const { View } = require('react-native');
  return {
    LinearGradient: (props) => (
      <View testID="ambient-linear-gradient" {...props} />
    ),
  };
});

const mockCancelAnimation = jest.fn();
const mockWithTiming = jest.fn((to, config, cb) => {
  if (typeof cb === 'function') cb(true);
  return to;
});
const mockReducedMotion = jest.fn(() => false);

jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  return {
    __esModule: true,
    default: {
      View: (props) => <View {...props} />,
    },
    useSharedValue: (init) => require('react').useRef({ value: init }).current,
    useAnimatedStyle: (fn) => fn(),
    withTiming: (to, config, cb) => mockWithTiming(to, config, cb),
    useReducedMotion: () => mockReducedMotion(),
    cancelAnimation: (val) => mockCancelAnimation(val),
    runOnJS: (fn) => fn,
    interpolate: (val, input, output) => {
      if (val <= input[0]) return output[0];
      if (val >= input[1]) return output[1];
      return (
        output[0] +
        ((val - input[0]) / (input[1] - input[0])) * (output[1] - output[0])
      );
    },
    Extrapolation: { CLAMP: 'clamp' },
    Easing: {
      bezier: () => () => {},
    },
    ReduceMotion: {
      System: 'system',
    },
  };
});

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');

const { Dimensions } = require('react-native');
const track = id => ({ id, coverArt: `/api/cover/${id}`, cover_version: 2 });
const a = track('a');
const b = track('b');
const c = track('c');
const screen = (currentTrack, nextTrack, props) => <AmbientBackground
  currentTrack={currentTrack} nextTrack={nextTrack} color="#5599ff" nextColor="#5599ff"
  isPlaying isPlayerVisible {...props}
/>;
const fades = () => mockWithTiming.mock.calls.filter(([, config]) => config.duration === 650);
const photos = renderer => renderer.root.findAllByType('CoverImage');

const driftTransforms = renderer => renderer.root.findAllByType(Animated.View)
  .map(view => StyleSheet.flatten(view.props.style).transform);

describe('distorted cover background', () => {
  let timing, loop, stop;
  beforeEach(() => {
    jest.clearAllMocks();
    timing = jest.spyOn(Animated, 'timing').mockImplementation(() => ({ start: jest.fn() }));
    loop = jest.spyOn(Animated, 'loop').mockImplementation(() => ({ start: jest.fn() }));
    stop = jest.spyOn(Animated.Value.prototype, 'stopAnimation');
    jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    mockReducedMotion.mockReturnValue(false);
  });

  it('sends the complete out-and-back drift to one non-interactive native loop', async () => {
    let renderer;
    try {
      await act(async () => { renderer = TestRenderer.create(screen(a, b)); });
      await act(async () => photos(renderer)[0].props.onLoad());
      expect(timing).toHaveBeenCalledTimes(1);
      const [phase, config] = timing.mock.calls[0];
      expect(config).toMatchObject({
        duration: 23000, toValue: 1, useNativeDriver: true, isInteraction: false,
      });
      expect(loop).toHaveBeenCalledWith(timing.mock.results[0].value);
      expect(loop.mock.results[0].value.start).toHaveBeenCalledTimes(1);
      const curve = Easing.bezier(0.42, 0, 0.58, 1);
      for (const t of [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1]) {
        expect(config.easing(t / 2)).toBeCloseTo(curve(t));
        expect(config.easing(0.5 + t / 2)).toBeCloseTo(1 - curve(t));
      }
      const { width, height } = Dimensions.get('window');
      const [{ translateX }, { translateY }] = driftTransforms(renderer)[0];
      for (const t of [0, 0.3, 1]) {
        await act(async () => phase.setValue(t));
        expect(translateX.__getValue()).toBeCloseTo(width * 0.035 * t);
        expect(translateY.__getValue()).toBeCloseTo(-height * 0.025 * t);
      }
    } finally {
      await act(async () => renderer?.unmount());
    }
  });

  it('returns to rest over 1200ms, ignores stale callbacks and never loops while paused', async () => {
    let renderer;
    try {
      await act(async () => { renderer = TestRenderer.create(screen(a, b, { isPlaying: false })); });
      await act(async () => photos(renderer)[0].props.onLoad());
      expect(timing).not.toHaveBeenCalled();
      await act(async () => renderer.update(screen(a, b)));
      const phase = timing.mock.calls[0][0];
      await act(async () => renderer.update(screen(a, b, { isPlaying: false })));
      expect(timing).toHaveBeenLastCalledWith(phase, expect.objectContaining({
        toValue: 0, duration: 1200, useNativeDriver: true, isInteraction: false,
      }));
      const stalePause = timing.mock.results.at(-1).value.start.mock.calls[0][0];
      await act(async () => renderer.update(screen(a, b)));
      expect(timing).toHaveBeenLastCalledWith(phase, expect.objectContaining({ toValue: 1, duration: 11500 }));
      const staleLeg = timing.mock.results.at(-1).value.start.mock.calls[0][0];
      await act(async () => renderer.update(screen(a, b, { isPlaying: false })));
      stalePause({ finished: true });
      staleLeg({ finished: true });
      expect(loop).toHaveBeenCalledTimes(1);
      timing.mock.results.at(-1).value.start.mock.calls[0][0]({ finished: true });
      await act(async () => renderer.update(screen(a, b)));
      expect(loop).toHaveBeenCalledTimes(2);
      expect(timing).toHaveBeenLastCalledWith(phase, expect.objectContaining({ toValue: 1, duration: 23000 }));
    } finally {
      await act(async () => renderer?.unmount());
    }
  });

  it('honors reduced motion at launch and live changes, including a late startup reply', async () => {
    mockReducedMotion.mockReturnValue(true);
    let renderer, change, finishRead;
    const remove = jest.fn();
    AccessibilityInfo.isReduceMotionEnabled.mockReturnValue(new Promise(resolve => { finishRead = resolve; }));
    jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation((event, handler) => {
      if (event === 'reduceMotionChanged') change = handler;
      return { remove };
    });
    try {
      await act(async () => { renderer = TestRenderer.create(screen(a)); });
      await act(async () => photos(renderer)[0].props.onLoad());
      expect(timing).not.toHaveBeenCalled();
      await act(async () => change(false));
      expect(loop).toHaveBeenCalledTimes(1);
      const phase = timing.mock.calls[0][0];
      await act(async () => phase.setValue(0.5));
      await act(async () => change(true));
      expect(stop).toHaveBeenCalled();
      expect(phase.__getValue()).toBe(0);
      await act(async () => finishRead(false));
      expect(loop).toHaveBeenCalledTimes(1);
      await act(async () => change(false));
      expect(loop).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => renderer?.unmount());
      expect(remove).toHaveBeenCalled();
    }
  });

  it('stops the drift offscreen and resumes with both endpoints after each interruption', async () => {
    const initial = AppState.currentState;
    const listeners = new Set();
    const subscribe = AppState.addEventListener;
    AppState.addEventListener = (_, listener) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    };
    const change = state => act(() => {
      AppState.currentState = state;
      for (const listener of listeners) listener(state);
    });
    let renderer;
    try {
      AppState.currentState = 'active';
      await act(async () => { renderer = TestRenderer.create(screen(a)); });
      await act(async () => photos(renderer)[0].props.onLoad());
      const phase = timing.mock.calls[0][0];
      for (let i = 0; i < 3; i++) {
        await act(async () => phase.setValue(0.4));
        jest.clearAllMocks();
        await change('inactive');
        await change('background');
        expect(stop).toHaveBeenCalledTimes(1);
        expect(timing).not.toHaveBeenCalled();
        await change('active');
        expect(phase.__getValue()).toBe(0.4);
        expect(timing).toHaveBeenLastCalledWith(phase, expect.objectContaining({
          toValue: 1, duration: 11500, useNativeDriver: true, isInteraction: false,
        }));
        expect(loop).not.toHaveBeenCalled();
        timing.mock.results[0].value.start.mock.calls[0][0]({ finished: true });
        expect(timing).toHaveBeenLastCalledWith(phase, expect.objectContaining({ toValue: 0, duration: 23000 }));
        expect(loop).toHaveBeenCalledTimes(1);
      }
    } finally {
      await act(async () => renderer?.unmount());
      AppState.addEventListener = subscribe;
      AppState.currentState = initial;
    }
  });

  it('uses one thumbnail per track and keeps the rotated crop over the whole player throughout the drift', async () => {
    let renderer;
    await act(async () => { renderer = TestRenderer.create(screen(a, b)); });
    const covers = photos(renderer);
    expect(covers.map(image => image.props.source)).toEqual([a.coverArt, b.coverArt]);
    expect(covers[0].props.version).toBe(a.cover_version);
    const outer = renderer.root.findAll(n => n.type === 'View')[0];
    expect(outer.props).toMatchObject({
      pointerEvents: 'none', accessibilityElementsHidden: true, importantForAccessibility: 'no-hide-descendants',
    });
    const fill = { position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 };
    expect(StyleSheet.flatten(playerStyles.container)).toMatchObject(fill);
    for (const cover of covers) {
      let parent = cover.parent;
      while (parent) {
        if (parent.type === 'View') expect(StyleSheet.flatten(parent.props.style)).toMatchObject(fill);
        parent = parent.parent;
      }
    }
    const { width, height, scale } = Dimensions.get('window');
    const style = covers[0].props.style;
    expect(style.width * scale).toBeCloseTo(128);
    expect(style.height * scale).toBeCloseTo(128);
    expect(covers[0].props.blurRadius).toBeGreaterThan(0);
    const { translateX, translateY, rotate, scaleX, scaleY } = Object.assign({}, ...style.transform);
    expect(scaleX).toBeLessThan(0);
    expect(Math.abs(scaleX)).toBeGreaterThan(scaleY);
    const angle = parseFloat(rotate) * Math.PI / 180;
    for (const drift of [0, 1]) {
      for (const x of [-width / 2, width / 2]) {
        for (const y of [-height / 2, height / 2]) {
          const dx = x - translateX - drift * width * 0.035;
          const dy = y - translateY + drift * height * 0.025;
          expect(Math.abs((dx * Math.cos(angle) + dy * Math.sin(angle)) / scaleX)).toBeLessThan(style.width / 2);
          expect(Math.abs((-dx * Math.sin(angle) + dy * Math.cos(angle)) / scaleY)).toBeLessThan(style.height / 2);
        }
      }
    }
    expect(StyleSheet.flatten(renderer.root.findByProps({ testID: 'ambient-linear-gradient' }).props.style)).toMatchObject(fill);
  });

  it('moves only the current photo until the prepared layer starts its crossfade', async () => {
    let renderer, finish;
    const drift = () => driftTransforms(renderer);
    const original = mockWithTiming.getMockImplementation();
    mockWithTiming.mockImplementation((to, config, callback) => {
      if (config.duration === 650) finish = callback;
      return to;
    });
    try {
      await act(async () => { renderer = TestRenderer.create(screen(a, b)); });
      await act(async () => photos(renderer)[0].props.onLoad());
      const prepared = photos(renderer)[1];
      await act(async () => prepared.props.onLoad());
      expect(drift()).toEqual([expect.any(Array), undefined]);
      await act(async () => renderer.update(screen(b, c)));
      const [outgoing, incoming] = drift();
      expect(outgoing).toEqual(expect.any(Array));
      expect(incoming).toBe(outgoing);
      expect(loop).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
      await act(async () => finish(true));
      expect(photos(renderer)[0]).toBe(prepared);
      expect(drift()).toEqual([expect.any(Array), undefined]);
      expect(timing).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
    } finally {
      mockWithTiming.mockImplementation(original);
      if (renderer) await act(async () => renderer.unmount());
    }
  });

  it('waits for a visible photo and stops on a failed cover until the image recovers', async () => {
    let renderer;
    try {
      await act(async () => { renderer = TestRenderer.create(screen(a, b)); });
      const [current, prepared] = photos(renderer);
      await act(async () => prepared.props.onLoad());
      await act(async () => current.props.onError());
      expect(timing).not.toHaveBeenCalled();
      await act(async () => current.props.onLoad());
      expect(loop).toHaveBeenCalledTimes(1);
      const phase = timing.mock.calls[0][0];
      await act(async () => current.props.onError());
      expect(stop).toHaveBeenCalledTimes(1);
      expect(timing).toHaveBeenCalledTimes(1);
      await act(async () => current.props.onLoad());
      expect(timing).toHaveBeenLastCalledWith(phase, expect.objectContaining({ toValue: 1, duration: 11500 }));
    } finally {
      await act(async () => renderer?.unmount());
    }
  });

  it('does not run a drift loop for a tint with only an invisible standby photo', async () => {
    let renderer;
    try {
      await act(async () => { renderer = TestRenderer.create(screen({ id: 'blank' }, b)); });
      expect(loop).not.toHaveBeenCalled();
      await act(async () => photos(renderer)[0].props.onLoad());
      expect(loop).not.toHaveBeenCalled();
      await act(async () => renderer.update(screen(b, c)));
      expect(loop).toHaveBeenCalledTimes(1);
    } finally {
      if (renderer) await act(async () => renderer.unmount());
    }
  });

  it('promotes the prepared photo without remounting when two tracks share an accent', async () => {
    let renderer;
    await act(async () => { renderer = TestRenderer.create(screen(a, b)); });
    const prepared = photos(renderer)[1];
    await act(async () => { prepared.props.onLoad(); });
    expect(fades()).toHaveLength(0);
    await act(async () => { renderer.update(screen(b, c)); });
    expect(fades()).toHaveLength(1);
    expect(photos(renderer)[0]).toBe(prepared);
    expect(photos(renderer)[1].props.source).toBe(c.coverArt);
  });

  it('waits for a cold preview and ignores late events for a skipped track', async () => {
    let renderer;
    await act(async () => { renderer = TestRenderer.create(screen(a)); });
    await act(async () => { renderer.update(screen(b)); });
    const late = photos(renderer)[1].props.onLoad;
    await act(async () => { renderer.update(screen(c)); });
    await act(async () => { late(); });
    expect(fades()).toHaveLength(0);
    await act(async () => { photos(renderer)[1].props.onLoad(); });
    expect(fades()).toHaveLength(1);
    expect(photos(renderer).map(photo => photo.props.source)).toEqual([c.coverArt]);
  });

  it('shows the tint on error and can reveal a recovered offline preview', async () => {
    let renderer;
    await act(async () => { renderer = TestRenderer.create(screen(a)); });
    await act(async () => { renderer.update(screen(b)); });
    const failed = photos(renderer)[1];
    await act(async () => { failed.props.onError(); });
    expect(fades()).toHaveLength(1);
    expect(photos(renderer)[0]).toBe(failed);
    await act(async () => { failed.props.onLoad(); });
    expect(mockWithTiming).toHaveBeenCalledWith(0.68, expect.objectContaining({ duration: 300 }), undefined);
    await act(async () => { renderer.update(screen({ id: 'no-cover' })); });
    expect(photos(renderer)).toHaveLength(0);
  });

  it('moves on from an unresponsive source and fades in its photo if it arrives later', async () => {
    jest.useFakeTimers();
    let renderer;
    try {
      await act(async () => { renderer = TestRenderer.create(screen(a)); });
      await act(async () => photos(renderer)[0].props.onLoad());
      await act(async () => { renderer.update(screen(b)); });
      expect(fades()).toHaveLength(0);
      expect(stop).not.toHaveBeenCalled();
      await act(async () => { jest.advanceTimersByTime(650); });
      expect(fades()).toHaveLength(1);
      expect(stop).toHaveBeenCalled();
      expect(photos(renderer)[0].props.source).toBe(b.coverArt);
      await act(async () => { photos(renderer)[0].props.onLoad(); });
      expect(timing).toHaveBeenCalledTimes(2);
      expect(mockWithTiming).toHaveBeenCalledWith(0.68, expect.objectContaining({ duration: 300 }), undefined);
    } finally {
      await act(async () => { renderer?.unmount(); });
      jest.useRealTimers();
    }
  });

  it('prepares an edited cover again and releases the standby photo when hidden', async () => {
    let renderer;
    await act(async () => { renderer = TestRenderer.create(screen(a, b)); });
    const original = photos(renderer)[0];
    await act(async () => { renderer.update(screen({ ...a, cover_version: 3 }, b)); });
    const revised = photos(renderer)[1];
    expect(revised.props.version).toBe(3);
    await act(async () => { revised.props.onLoad(); });
    expect(photos(renderer)[0]).not.toBe(original);
    await act(async () => { renderer.update(screen(a, b, { isPlayerVisible: false })); });
    expect(photos(renderer)).toHaveLength(1);
    expect(mockCancelAnimation).toHaveBeenCalled();
  });
});
