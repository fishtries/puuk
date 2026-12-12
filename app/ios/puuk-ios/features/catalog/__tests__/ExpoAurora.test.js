import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { createRenderer } from '../aurora/renderer';
import ExpoAurora from '../aurora/ExpoAurora';

jest.mock('expo-gl', () => ({ GLView: 'GLView' }));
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
      tree = TestRenderer.create(<ExpoAurora index={0} onFailure={fail} />);
    });
    const gl = {};
    act(() => tree.root.findByType('GLView').props.onContextCreate(gl));
    act(() => frames[0](200));
    act(() => frames[1](216));
    act(() => tree.update(<ExpoAurora index={4} isPlaying onFailure={fail} />));
    act(() => frames[2](232));
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(createRenderer).toHaveBeenCalledWith(gl, 0);
    expect(render.mock.calls).toEqual([[0, 0, false], [16, 0, false], [32, 4, true]]);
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
    expect(render).toHaveBeenLastCalledWith(32, 0, false);

    act(() => tree.update(<ExpoAurora index={0} paused frameIntervalMs={32} onReady={onReady} onFailure={fail} />));
    expect(cancel).toHaveBeenCalledWith(4);

    // Resuming after a long pause continues from the exact paused timestamp without jumping
    act(() => tree.update(<ExpoAurora index={2} paused={false} isPlaying frameIntervalMs={32} onReady={onReady} onFailure={fail} />));
    act(() => frames[4](5132));
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenLastCalledWith(32, 2, true);
    act(() => frames[5](5164));
    expect(render).toHaveBeenLastCalledWith(64, 2, true);
    act(() => tree.unmount());
  } finally {
    jest.restoreAllMocks();
  }
});
