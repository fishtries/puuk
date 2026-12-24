import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, Modal, StyleSheet, Text } from 'react-native';
import { cancelAnimation, ReduceMotion, withRepeat } from 'react-native-reanimated';
import PlaybackSpeedControl from '../PlaybackSpeedControl';
import { DEFAULT_REVERB_SETTINGS } from '../../../utils/reverb';

let mockCloseCompletion;

jest.mock('@react-native-community/slider', () => 'SpeedSlider');
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View, createAnimatedComponent: (component) => component },
  Easing: { linear: (value) => value },
  withRepeat: jest.fn((animation) => animation),
  cancelAnimation: jest.fn(),
  useDerivedValue: (fn) => ({ value: fn() }),
  useAnimatedProps: (fn) => fn(),
  ReduceMotion: { System: 'system', Never: 'never' },
  runOnUI: (fn) => fn,
  runOnJS: (fn) => fn,
  useSharedValue: (value) => require('react').useRef({ value }).current,
  useAnimatedStyle: (factory) => factory(),
  withSpring: (value) => value,
  withTiming: (value, _config, callback) => {
    if (callback) mockCloseCompletion = callback;
    return value;
  },
}));

beforeEach(() => {
  jest.clearAllMocks();
});

function motionListener() {
  return AccessibilityInfo.addEventListener.mock.calls.find(
    ([event]) => event === 'reduceMotionChanged',
  )[1];
}

test('opens speed control, changes speed while dragging, resets and closes', async () => {
  const onChange = jest.fn();
  const onVisibilityChange = jest.fn();
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <PlaybackSpeedControl
        rate={0.85}
        onChange={onChange}
        onVisibilityChange={onVisibilityChange}
      />,
      {
        createNodeMock: () => ({
          measureInWindow: (callback) => callback(150, 600, 44, 44),
        }),
      },
    );
  });
  renderer.root.findByProps({ collapsable: false }).instance.measureInWindow = (
    callback,
  ) => callback(150, 600, 44, 44);
  const button = (label) =>
    renderer.root.findAll((node) => node.props.accessibilityLabel === label)[0];
  await act(async () =>
    button('Playback speed 0.85×').props.onPress(),
  );
  expect(renderer.root.findByType(Modal).props.visible).toBe(true);
  await act(async () => renderer.root.findByType(Modal).props.onShow());
  expect(onVisibilityChange).toHaveBeenLastCalledWith(true);
  await act(async () =>
    renderer.root
      .findByProps({ accessibilityLabel: 'Playback speed' })
      .props.onValueChange(1.125),
  );
  expect(onChange).toHaveBeenLastCalledWith(1.125, { commit: false });
  const slider = renderer.root.findByProps({
    accessibilityLabel: 'Playback speed',
  });
  expect(slider.props.minimumValue).toBe(0.75);
  expect(slider.props.maximumValue).toBe(1.5);
  expect(slider.props.step).toBe(0.005);
  expect(slider.props.accessibilityValue.text).toBe('1.125×');
  await act(async () => slider.props.onSlidingComplete(1.125));
  expect(onChange).toHaveBeenLastCalledWith(1.125);
  await act(async () => button('Decrease speed by 0.005').props.onPress());
  expect(onChange).toHaveBeenLastCalledWith(1.12);
  await act(async () => button('Increase speed by 0.005').props.onPress());
  expect(onChange).toHaveBeenLastCalledWith(1.125);
  await act(async () =>
    button('Speed 1.125×. Reset to 1×').props.onPress(),
  );
  expect(onChange).toHaveBeenLastCalledWith(1);
  await act(async () =>
    renderer.root
      .findByProps({ accessibilityLabel: 'Playback speed' })
      .props.onValueChange(0.755),
  );
  await act(async () => button('Close audio settings').props.onPress());
  expect(onChange).toHaveBeenLastCalledWith(0.755);
  expect(renderer.root.findAllByType(Modal)).toHaveLength(1);
  await act(async () => mockCloseCompletion(true));
  expect(renderer.root.findAllByType(Modal)).toHaveLength(0);
  expect(onVisibilityChange).toHaveBeenLastCalledWith(false);
  await act(async () => renderer.unmount());
});

test('places the popover below a button near the top of the screen', async () => {
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <PlaybackSpeedControl rate={1} onChange={jest.fn()} />,
    );
  });
  renderer.root.findByProps({ collapsable: false }).instance.measureInWindow = (
    callback,
  ) => callback(270, 80, 44, 44);
  await act(async () => {
    renderer.root
      .findAll(
        (node) =>
          node.props.accessibilityLabel === 'Playback speed 1×',
      )[0]
      .props.onPress();
  });
  const reverbSlider = renderer.root
    .findByType(Modal)
    .findAllByType('SpeedSlider')[1];
  expect(reverbSlider.props).toMatchObject({
    accessibilityLabel: 'Reverb',
    disabled: true,
  });
  expect(
    renderer.root.findAllByProps({
      children: 'Reverb requires a newer build of puuk.',
    }).length,
  ).toBeGreaterThan(0);
  const panel = renderer.root.findByProps({ accessibilityViewIsModal: true });
  expect(panel.props.style[1].top).toBe(132);
  await act(async () => renderer.unmount());
});

test('highlights the icon-only button when reverb is enabled at 1×', async () => {
  const onChange = jest.fn();
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <PlaybackSpeedControl
        rate={1}
        onChange={onChange}
        reverbControl={{ mix: 35, onChange }}
      />,
    );
  });
  const button = () =>
    renderer.root.findByProps({ accessibilityLabel: 'Playback speed 1×' });
  const background = () => {
    const { style } = button().props;
    return StyleSheet.flatten(typeof style === 'function' ? style({ pressed: false }) : style)
      .backgroundColor;
  };
  expect(button().findAllByType(Text)).toHaveLength(0);
  expect(background()).toBe('rgba(255,255,255,0.15)');

  await act(async () => {
    renderer.update(
      <PlaybackSpeedControl
        rate={1}
        onChange={onChange}
        reverbControl={{ mix: 0, onChange }}
      />,
    );
  });
  expect(background()).toBeUndefined();
  await act(async () => renderer.unmount());
});

test('reverb slider previews, commits, resets and closes independently of speed', async () => {
  const speedChange = jest.fn();
  const reverbChange = jest.fn();
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <PlaybackSpeedControl
        rate={0.85}
        onChange={speedChange}
        reverbControl={{ mix: 0, onChange: reverbChange }}
      />,
    );
  });
  renderer.root.findByProps({ collapsable: false }).instance.measureInWindow = (
    callback,
  ) => callback(150, 80, 44, 44);
  const byLabel = (label) =>
    renderer.root.findByProps({ accessibilityLabel: label });
  await act(async () =>
    byLabel('Playback speed 0.85×').props.onPress(),
  );
  const slider = byLabel('Reverb');
  const visual = renderer.root.findByProps({ testID: 'reverb-visualizer' });
  const rims = () => visual.findAllByProps({ testID: 'reverb-chamber-rim' });
  const rimWidth = () => {
    const path = rims().find((node) => node.props.animatedProps).props.animatedProps.d;
    const xs = [...path.matchAll(/[ML]([\d.]+)/g)].map((match) =>
      Number(match[1]),
    );
    return Math.max(...xs) - Math.min(...xs);
  };
  const mutedWidth = rimWidth();
  expect(mutedWidth).toBeGreaterThan(0);
  expect(slider.props).toMatchObject({
    minimumValue: 0,
    maximumValue: 100,
    step: 1,
    value: 0,
  });
  await act(async () => slider.props.onValueChange(42));
  expect(reverbChange).toHaveBeenLastCalledWith(42, { commit: false });
  expect(slider.props.accessibilityValue.text).toBe('42%');
  const previewWidth = rimWidth();
  expect(previewWidth).toBeGreaterThan(mutedWidth);
  await act(async () => slider.props.onSlidingComplete(42));
  expect(reverbChange).toHaveBeenLastCalledWith(42);
  await act(async () => byLabel('Reverb 42%. Turn off').props.onPress());
  expect(reverbChange).toHaveBeenLastCalledWith(0);
  expect(rimWidth()).toBeCloseTo(mutedWidth);
  await act(async () => slider.props.onValueChange(100));
  expect(rimWidth()).toBeGreaterThan(previewWidth);
  await act(async () => byLabel('Close audio settings').props.onPress());
  expect(reverbChange).toHaveBeenLastCalledWith(100);
  expect(speedChange).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

async function openReverbControl(props = {}) {
  const reverbControl = {
    mix: 35,
    settings: DEFAULT_REVERB_SETTINGS,
    onChange: jest.fn(),
    onSettingsChange: jest.fn(),
    ...props,
  };
  const speed = jest.fn();
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <PlaybackSpeedControl rate={1} onChange={speed} reverbControl={reverbControl} />,
    );
  });
  renderer.root.findByProps({ collapsable: false }).instance.measureInWindow = (
    callback,
  ) => callback(240, 500, 44, 44);
  const byLabel = (label) => renderer.root.findByProps({ accessibilityLabel: label });
  const press = (label) => act(async () => byLabel(label).props.onPress());
  await press('Playback speed 1×');
  return { renderer, byLabel, press, speed, ...reverbControl };
}

test('four room sliders adjust the spinning mesh, preview, save and reset independently of mix', async () => {
  const { renderer, byLabel, press, onSettingsChange, onChange, speed } = await openReverbControl();
  const rim = () => renderer.root.findByProps({ testID: 'reverb-chamber-rim' }).props;
  expect(withRepeat).toHaveBeenCalledWith(Math.PI * 2, -1, false, undefined, ReduceMotion.Never);
  expect(renderer.root.findAllByType('SpeedSlider')).toHaveLength(2);
  await press('Reverb settings');
  expect(renderer.root.findAllByType('SpeedSlider')).toHaveLength(6);
  expect(byLabel('Reverb settings').props.accessibilityState.expanded).toBe(true);
  expect(byLabel('Reset reverb settings').props.disabled).toBe(true);
  let current = DEFAULT_REVERB_SETTINGS;
  for (const [label, key, value, text] of [
    ['Room size', 'roomSize', 85, '85%'],
    ['Decay time', 'decayTenths', 30, '3.0 s'],
    ['Brightness', 'brightness', 95, '95%'],
    ['Pre-delay', 'preDelayMs', 80, '80 ms'],
  ]) {
    const before = rim();
    current = { ...current, [key]: value };
    await act(async () => byLabel(label).props.onValueChange(value));
    expect(byLabel(label).props.accessibilityValue.text).toBe(text);
    expect(onSettingsChange).toHaveBeenLastCalledWith(current, { commit: false });
    if (key === 'brightness') expect(rim().strokeOpacity).toBeGreaterThan(before.strokeOpacity);
    else expect(rim().animatedProps.d).not.toBe(before.animatedProps.d);
    await act(async () => byLabel(label).props.onSlidingComplete(value));
    expect(onSettingsChange).toHaveBeenLastCalledWith(current);
  }
  expect(withRepeat).toHaveBeenCalledTimes(1);
  await press('Reset reverb settings');
  expect(onSettingsChange).toHaveBeenLastCalledWith(DEFAULT_REVERB_SETTINGS);
  expect(byLabel('Decay time').props.accessibilityValue.text).toBe('0.9 s');
  await act(async () => byLabel('Room size').props.onValueChange(20));
  await press('Close audio settings');
  expect(onSettingsChange).toHaveBeenLastCalledWith({ ...DEFAULT_REVERB_SETTINGS, roomSize: 20 });
  expect(onChange).not.toHaveBeenCalled();
  expect(speed).not.toHaveBeenCalled();
  await act(async () => mockCloseCompletion(true));
  expect(cancelAnimation).toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

test('a static room remains adjustable with reduced motion and a track switch saves the last preview', async () => {
  AccessibilityInfo.isReduceMotionEnabled.mockResolvedValueOnce(true);
  const { renderer, press, byLabel, onSettingsChange } = await openReverbControl({ mix: 0 });
  try {
    await press('Reverb settings');
    await act(async () => byLabel('Pre-delay').props.onValueChange(44));
    expect(renderer.root.findByProps({ testID: 'reverb-chamber-rim' }).props.animatedProps.d).toContain('M');
    expect(withRepeat).not.toHaveBeenCalled();
  } finally {
    await act(async () => renderer.unmount());
  }
  expect(onSettingsChange).toHaveBeenLastCalledWith({ ...DEFAULT_REVERB_SETTINGS, preDelayMs: 44 });
});

test('changing Reduce Motion stops the zero-mix room and reopening reads the current setting', async () => {
  const remove = jest.fn();
  AccessibilityInfo.addEventListener.mockReturnValueOnce({ remove }).mockReturnValueOnce({ remove });
  const { renderer, press } = await openReverbControl({ mix: 0 });
  const changed = motionListener();
  expect(withRepeat).toHaveBeenCalledTimes(1);
  await act(async () => changed(true));
  expect(cancelAnimation).toHaveBeenCalledTimes(1);
  await act(async () => changed(false));
  expect(withRepeat).toHaveBeenCalledTimes(2);
  await press('Close audio settings');
  await act(async () => mockCloseCompletion(true));
  expect(remove).toHaveBeenCalledTimes(1);
  expect(cancelAnimation).toHaveBeenCalledTimes(2);
  AccessibilityInfo.isReduceMotionEnabled.mockResolvedValueOnce(true);
  await press('Playback speed 1×');
  expect(AccessibilityInfo.isReduceMotionEnabled).toHaveBeenCalledTimes(2);
  expect(withRepeat).toHaveBeenCalledTimes(2);
  await act(async () => renderer.unmount());
  expect(remove).toHaveBeenCalledTimes(2);
});

test('a late initial motion preference cannot override a newer accessibility event', async () => {
  let resolve;
  AccessibilityInfo.isReduceMotionEnabled.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const { renderer } = await openReverbControl();
  expect(withRepeat).not.toHaveBeenCalled();
  const changed = motionListener();
  await act(async () => changed(true));
  await act(async () => resolve(false));
  expect(withRepeat).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

test.each([
  [{ unavailable: true }, true, 'Reverb is unavailable for this track.'],
  [{ onSettingsChange: null }, false, 'Update puuk to adjust the reverb settings.'],
])('unavailable controls and older builds explain limits without exposing inert sliders', async (props, disabled, hint) => {
  const { renderer, byLabel } = await openReverbControl(props);
  expect(renderer.root.findAllByType('SpeedSlider')).toHaveLength(2);
  expect(byLabel('Reverb').props.disabled).toBe(disabled);
  expect(renderer.root.findAllByProps({ children: hint }).length).toBeGreaterThan(0);
  await act(async () => renderer.unmount());
});
