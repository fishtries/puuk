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

test('disables MSAA and pauses/resumes frame loop without recreating the GL renderer', () => {
  const render = jest.fn();
  const fail = jest.fn();
  const frames = [];
  createRenderer.mockReset();
  createRenderer.mockReturnValue(render);
  jest.spyOn(global, 'requestAnimationFrame').mockImplementation(callback => frames.push(callback));
  const cancel = jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(() => {});
  let tree;
  try {
    act(() => {
      tree = TestRenderer.create(<ExpoAurora index={0} paused={false} onFailure={fail} />);
    });
    const glView = tree.root.findByType('GLView');
    expect(glView.props.msaaSamples).toBe(0);
    const gl = {};
    act(() => glView.props.onContextCreate(gl));
    act(() => frames[0](100));
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenCalledTimes(1);

    act(() => tree.update(<ExpoAurora index={0} paused onFailure={fail} />));
    expect(cancel).toHaveBeenCalledWith(2);
    expect(frames).toHaveLength(2);

    act(() => tree.update(<ExpoAurora index={2} paused={false} isPlaying onFailure={fail} />));
    expect(frames).toHaveLength(3);
    act(() => frames[2](600));
    expect(createRenderer).toHaveBeenCalledTimes(1);
    expect(render).toHaveBeenLastCalledWith(500, 2, true);
    act(() => tree.unmount());
  } finally {
    jest.restoreAllMocks();
  }
});
