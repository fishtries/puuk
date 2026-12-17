import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { PixelRatio } from 'react-native';
import { createRenderer } from '../aurora/renderer';
import ExpoAurora from '../aurora/ExpoAurora';

let mockFrame;
const mockGLContext = jest.fn();
jest.mock('expo-gl', () => ({
  GLView: 'GLView',
  getWorkletContext: id => mockGLContext(id),
}));
jest.mock('react-native-reanimated', () => {
  const React = require('react');
  return {
    useSharedValue: initial => React.useRef({ value: initial }).current,
    useFrameCallback: callback => React.useEffect(() => {
      mockFrame = callback;
      return () => { mockFrame = null; };
    }, [callback]),
  };
});
jest.mock('react-native-worklets', () => ({
  scheduleOnRN: (fn, ...args) => fn(...args),
}));
jest.mock('../aurora/renderer', () => ({ createRenderer: jest.fn() }));

test('Expo Go advances the shader clock across mood changes and stops on unmount', () => {
  const render = jest.fn();
  const fail = jest.fn();
  const frames = [];
  createRenderer.mockReturnValue(render);
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
  const cancel = jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(() => {});
  let tree;
  try {
    act(() => {
      tree = TestRenderer.create(<ExpoAurora index={0} loading onFailure={fail} />);
    });
    const gl = {};
    act(() => tree.root.findByType('GLView').props.onContextCreate(gl));
    act(() => frames[0](200));
    act(() => frames[1](216));
    act(() => tree.update(<ExpoAurora index={4} isPlaying onFailure={fail} />));
    act(() => frames[2](232));
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(createRenderer).toHaveBeenCalledWith(gl, 0);
    expect(render.mock.calls).toEqual([
      [0, 0, false, true, undefined], [16, 0, false, true, undefined], [32, 4, true, false, undefined],
    ]);
    expect(fail).not.toHaveBeenCalled();
    act(() => tree.unmount());
    expect(cancel).toHaveBeenCalledWith(4);
  } finally {
    jest.restoreAllMocks();
  }
});

test('disables MSAA, preserves clock across pause/resume, and paces frames via frameIntervalMs', () => {
  const render = jest.fn();
  const fail = jest.fn();
  const onReady = jest.fn();
  const frames = [];
  createRenderer.mockReset();
  createRenderer.mockReturnValue(render);
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
  const cancel = jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(() => {});
  let tree;
  try {
    act(() => {
      tree = TestRenderer.create(
        <ExpoAurora index={0} paused={false} frameIntervalMs={32} onReady={onReady} onFailure={fail} />,
      );
    });
    const glView = tree.root.findByType('GLView');
    expect(glView.props.msaaSamples).toBe(0);
    jest.spyOn(PixelRatio, 'get').mockReturnValue(3);
    const viewport = { width: 585, height: 1140 };
    act(() => glView.props.onLayout({ nativeEvent: { layout: { width: 195, height: 380 } } }));
    const gl = {};
    act(() => glView.props.onContextCreate(gl));
    act(() => frames[0](100));
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledTimes(1);

    // Next 60Hz tick (16ms later) is skipped under 32ms frame pacing
    act(() => frames[1](116));
    expect(render).toHaveBeenCalledTimes(1);
    // 32ms after last render draws normally
    act(() => frames[2](132));
    expect(render).toHaveBeenCalledTimes(2);
    expect(render).toHaveBeenLastCalledWith(32, 0, false, false, viewport);

    act(() => tree.update(<ExpoAurora index={0} paused frameIntervalMs={32} onReady={onReady} onFailure={fail} />));
    expect(cancel).toHaveBeenCalledWith(4);

    // Resuming after a long pause continues from the exact paused timestamp without jumping
    act(() => tree.update(<ExpoAurora index={2} paused={false} isPlaying frameIntervalMs={32} onReady={onReady} onFailure={fail} />));
    act(() => frames[4](5132));
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenLastCalledWith(32, 2, true, false, viewport);
    act(() => frames[5](5164));
    expect(render).toHaveBeenLastCalledWith(64, 2, true, false, viewport);

    // A 300ms JS stall advances only one bounded step, with no catch-up burst.
    act(() => frames[6](5464));
    expect(render).toHaveBeenLastCalledWith(64 + 1000 / 30, 2, true, false, viewport);
    act(() => frames[7](5480));
    expect(render).toHaveBeenCalledTimes(5);
    act(() => frames[8](5496));
    expect(render).toHaveBeenLastCalledWith(64 + 1000 / 30 + 32, 2, true, false, viewport);
    expect(createRenderer).toHaveBeenCalledTimes(1);
    act(() => tree.unmount());
  } finally {
    jest.restoreAllMocks();
  }
});


test('UI frames survive track and mood changes without a JS frame loop', () => {
  const render = jest.fn();
  const onReady = jest.fn();
  const uiGL = {};
  const raf = jest.spyOn(global, 'requestAnimationFrame').mockImplementation(() => 1);
  createRenderer.mockReset().mockReturnValue(render);
  mockGLContext.mockReturnValue(uiGL);
  let tree;
  try {
    act(() => {
      tree = TestRenderer.create(<ExpoAurora index={0} onReady={onReady} frameIntervalMs={32} />);
    });
    const glView = tree.root.findByType('GLView');
    expect(glView.props.enableExperimentalWorkletSupport).toBe(true);
    jest.spyOn(PixelRatio, 'get').mockReturnValue(2);
    const resize = height => act(() => glView.props.onLayout({
      nativeEvent: { layout: { width: 195, height } },
    }));
    resize(380.5);
    act(() => glView.props.onContextCreate({ contextId: 7 }));
    const firstCallback = mockFrame;
    act(() => mockFrame({ timestamp: 100, timeSincePreviousFrame: null }));
    act(() => mockFrame({ timestamp: 116, timeSincePreviousFrame: 16 }));
    resize(331.5);
    act(() => tree.update(<ExpoAurora index={4} onReady={onReady} frameIntervalMs={32} isPlaying loading />));
    expect(mockFrame).toBe(firstCallback);
    act(() => mockFrame({ timestamp: 132, timeSincePreviousFrame: 16 }));
    act(() => tree.update(<ExpoAurora index={4} paused onReady={onReady} />));
    expect(mockFrame).toBeNull();
    resize(0);
    act(() => tree.update(<ExpoAurora index={4} onReady={onReady} />));
    act(() => mockFrame({ timestamp: 5132, timeSincePreviousFrame: null }));
    expect(mockGLContext).toHaveBeenCalledWith(7);
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(createRenderer).toHaveBeenCalledWith(uiGL, 0);
    expect(render.mock.calls).toEqual([
      [0, 0, false, false, { width: 390, height: 761 }],
      [32, 4, true, true, { width: 390, height: 663 }],
      [32, 4, false, false, { width: 390, height: 663 }],
    ]);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(raf).not.toHaveBeenCalled();
  } finally {
    act(() => tree.unmount());
    jest.restoreAllMocks();
  }
  expect(mockFrame).toBeNull();
});

test('a short load on a skipped UI tick reaches exactly one rendered frame', () => {
  const render = jest.fn();
  createRenderer.mockReset().mockReturnValue(render);
  mockGLContext.mockReturnValue({});
  const scene = loading => <ExpoAurora index={0} frameIntervalMs={32} loading={loading} />;
  let tree;
  try {
    act(() => { tree = TestRenderer.create(scene(false)); });
    act(() => tree.root.findByType('GLView').props.onContextCreate({ contextId: 8 }));
    act(() => mockFrame({ timestamp: 100, timeSincePreviousFrame: null }));
    act(() => tree.update(scene(true)));
    act(() => mockFrame({ timestamp: 116, timeSincePreviousFrame: 16 }));
    act(() => tree.update(scene(false)));
    act(() => mockFrame({ timestamp: 132, timeSincePreviousFrame: 16 }));
    act(() => mockFrame({ timestamp: 164, timeSincePreviousFrame: 32 }));
    expect(render.mock.calls.map(call => call[3])).toEqual([false, true, false]);
    expect(createRenderer).toHaveBeenCalledTimes(1);
  } finally {
    act(() => tree.unmount());
  }
});

test('missing worklet context switches to a single JS loop on the same surface', () => {
  const jsGL = { contextId: 9 };
  const render = jest.fn();
  const frames = [];
  mockGLContext.mockReturnValue(undefined);
  createRenderer.mockReset().mockReturnValue(render);
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
  jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(() => {});
  let tree;
  try {
    act(() => { tree = TestRenderer.create(<ExpoAurora index={3} isPlaying />); });
    act(() => tree.root.findByType('GLView').props.onContextCreate(jsGL));
    act(() => mockFrame({ timestamp: 100, timeSincePreviousFrame: null }));
    expect(mockFrame).toBeNull();
    expect(frames).toHaveLength(1);
    act(() => frames[0](132));
    expect(createRenderer).toHaveBeenCalledWith(jsGL, 3);
    expect(render.mock.calls).toEqual([[0, 3, true, false, undefined]]);
  } finally {
    act(() => tree.unmount());
    jest.restoreAllMocks();
  }
});
