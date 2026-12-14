import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Modal, StyleSheet, Text } from 'react-native';
import PlaybackSpeedControl from '../PlaybackSpeedControl';

let mockCloseCompletion;

jest.mock('@react-native-community/slider', () => 'SpeedSlider');
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View },
  ReduceMotion: { System: 'system' },
  runOnUI: (fn) => fn,
  runOnJS: (fn) => fn,
  useSharedValue: (value) => ({ value }),
  useAnimatedStyle: (factory) => factory(),
  withSpring: (value) => value,
  withTiming: (value, _config, callback) => {
    if (callback) mockCloseCompletion = callback;
    return value;
  },
}));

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
    const path = rims().find((node) => node.props.d).props.d;
    const xs = [...path.matchAll(/[ML]([\d.]+)/g)].map((match) =>
      Number(match[1]),
    );
    return Math.max(...xs) - Math.min(...xs);
  };
  expect(rims()).toHaveLength(0);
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
  expect(previewWidth).toBeGreaterThan(0);
  await act(async () => slider.props.onSlidingComplete(42));
  expect(reverbChange).toHaveBeenLastCalledWith(42);
  await act(async () => byLabel('Reverb 42%. Turn off').props.onPress());
  expect(reverbChange).toHaveBeenLastCalledWith(0);
  expect(rims()).toHaveLength(0);
  await act(async () => slider.props.onValueChange(100));
  expect(rimWidth()).toBeGreaterThan(previewWidth);
  await act(async () => byLabel('Close audio settings').props.onPress());
  expect(reverbChange).toHaveBeenLastCalledWith(100);
  expect(speedChange).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});
