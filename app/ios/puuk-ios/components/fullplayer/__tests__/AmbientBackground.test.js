import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AppState, StyleSheet } from 'react-native';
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
const mockWithRepeat = jest.fn((anim) => anim);
const mockWithSequence = jest.fn((...anims) => anims[0]);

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
    withRepeat: (anim, count, reverse) => mockWithRepeat(anim, count, reverse),
    withSequence: (...anims) => mockWithSequence(...anims),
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

describe('distorted cover background', () => {
  beforeEach(() => { jest.clearAllMocks(); });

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
      for (let i = 0; i < 3; i++) {
        expect(mockWithSequence).toHaveBeenLastCalledWith(1, 0);
        expect(mockWithRepeat).toHaveBeenLastCalledWith(0, -1, true);
        jest.clearAllMocks();
        await change('inactive');
        await change('background');
        expect(mockCancelAnimation).toHaveBeenCalledTimes(1);
        expect(mockWithRepeat).not.toHaveBeenCalled();
        await change('active');
      }
      expect(mockWithSequence).toHaveBeenCalledTimes(1);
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
      await act(async () => { renderer.update(screen(b)); });
      expect(fades()).toHaveLength(0);
      await act(async () => { jest.advanceTimersByTime(650); });
      expect(fades()).toHaveLength(1);
      expect(photos(renderer)[0].props.source).toBe(b.coverArt);
      await act(async () => { photos(renderer)[0].props.onLoad(); });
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
