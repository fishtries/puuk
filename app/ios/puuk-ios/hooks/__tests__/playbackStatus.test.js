import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { getPlaybackSnapshot, usePlaybackPosition, usePlaybackSecond, usePlaybackState } from '../playbackStatus';

function nativePlayer() {
  const callbacks = new Set();
  const player = {
    currentStatus: { currentTime: 0, duration: 100, playing: true, isLoaded: true,
      nativeEvent: 'progress', sourceAttemptId: 'A' },
    removals: 0,
    addListener: jest.fn((_name, cb) => {
      callbacks.add(cb);
      return { remove: () => { callbacks.delete(cb); player.removals++; } };
    }),
    emit: patch => {
      player.currentStatus = { ...player.currentStatus, ...patch };
      for (const cb of callbacks) cb(player.currentStatus);
    },
  };
  return player;
}

test('one native subscription isolates exact positions from transport renders and preserves semantic events', () => {
  const player = nativePlayer();
  let state, position, stateRenders = 0, positionRenders = 0;
  function State() { state = usePlaybackState(player); stateRenders++; return null; }
  function Position() { position = usePlaybackPosition(player); positionRenders++; return null; }
  let second, secondRenders = 0;
  function Seconds() { second = usePlaybackSecond(player); secondRenders++; return null; }
  let renderer;
  act(() => { renderer = TestRenderer.create(<><State /><Position /><Seconds /></>); });
  expect(player.addListener).toHaveBeenCalledTimes(1);
  const initialRenders = stateRenders;
  const initialSecondRenders = secondRenders;
  const initialPositionRenders = positionRenders;
  for (let i = 1; i <= 9; i++) {
    act(() => { player.emit({ currentTime: i / 10 }); });
  }
  expect(stateRenders).toBe(initialRenders);
  expect(positionRenders).toBe(initialPositionRenders + 9);
  expect(state.currentTime).toBe(0);
  expect(position.currentTime).toBe(0.9);
  expect(getPlaybackSnapshot(player).currentTime).toBe(0.9);
  act(() => { player.emit({ currentTime: 1 }); });
  expect(stateRenders).toBe(initialRenders);
  expect(secondRenders).toBe(initialSecondRenders + 1);
  expect(second).toBe(1);
  act(() => { player.emit({ playing: false, currentTime: 1.05 }); });
  expect(state.playing).toBe(false);
  act(() => { player.emit({ currentTime: 0.2, nativeEvent: 'seekIntent' }); });
  expect(state.currentTime).toBe(0.2);
  expect(position.currentTime).toBe(0.2);
  act(() => { player.emit({ sourceAttemptId: 'B', duration: 200, currentTime: 0 }); });
  expect(state.sourceAttemptId).toBe('B');
  expect(position).toEqual({ currentTime: 0, duration: 200 });
  act(() => { player.emit({ didJustFinish: true, currentTime: 200 }); });
  expect(state.didJustFinish).toBe(true);
  act(() => { player.emit({ error: { message: 'test' } }); });
  expect(state.error.message).toBe('test');
  act(() => { renderer.unmount(); });
  expect(player.removals).toBe(1);
});

test('transport compares added and removed fields with Object.is and ignores only position updates', () => {
  const player = nativePlayer();
  const inherited = jest.fn(() => 'unexpected');
  Object.setPrototypeOf(player.currentStatus,
    Object.defineProperty({}, 'inherited', { enumerable: true, get: inherited }));
  let state;
  function Observer() { state = usePlaybackState(player); return null; }
  let renderer;
  act(() => { renderer = TestRenderer.create(<Observer />); });
  const initial = state;
  act(() => player.emit({ currentOffsetFromLive: 5, currentTime: 1, missing: undefined }));
  expect(state).toBe(initial);
  expect(inherited).not.toHaveBeenCalled();
  act(() => player.emit({ value: NaN, other: 0 }));
  const snapshot = state;
  expect(snapshot).not.toBe(initial);
  act(() => player.emit({ value: NaN, currentOffsetFromLive: 7 }));
  expect(state).toBe(snapshot);
  act(() => player.emit({ other: -0 }));
  expect(state.other).toBe(-0);
  player.currentStatus = { ...player.currentStatus };
  delete player.currentStatus.value;
  act(() => player.emit({}));
  expect(state).not.toHaveProperty('value');
  act(() => { renderer.unmount(); });
});

test('a transport-only subscription defers progress snapshots until an indicator returns', () => {
  let receive, position, timeReads = 0, statusReads = 0, playingReads = 0;
  const initial = { currentTime: 0, duration: 180, playing: true };
  const player = {
    get currentStatus() { statusReads++; return initial; },
    addListener: (_name, callback) => { receive = callback; return { remove() {} }; },
  };
  function Player({ visible }) {
    usePlaybackState(player);
    position = usePlaybackPosition(player, visible);
    return null;
  }
  let renderer;
  act(() => { renderer = TestRenderer.create(<Player visible={false} />); });
  act(() => {
    for (let tick = 1; tick <= 1000; tick++) {
      receive({
        duration: 180,
        get playing() { playingReads++; return true; },
        get currentTime() { timeReads++; return tick / 10; },
      });
    }
  });
  expect(timeReads).toBe(0);
  expect(playingReads).toBeLessThanOrEqual(2000);
  expect(statusReads).toBe(2); // Initial render and the subscription race check.
  act(() => { renderer.update(<Player visible />); });
  expect(position).toEqual({ currentTime: 100, duration: 180 });
  expect(timeReads).toBe(1);
  const snapshot = position;
  act(() => receive({ ...initial, currentTime: 100, playing: false }));
  expect(position).toBe(snapshot);
  act(() => receive({ ...initial, currentTime: 100, duration: 190 }));
  expect(position).toEqual({ currentTime: 100, duration: 190 });
  act(() => { renderer.unmount(); });
});

test('hidden progress unsubscribes, resumes at the latest position, and switches players without stale snapshots', () => {
  const first = nativePlayer();
  const second = nativePlayer();
  second.currentStatus = { ...second.currentStatus, currentTime: 25 };
  let position;
  function Position({ player, visible }) {
    position = usePlaybackPosition(player, visible);
    return null;
  }
  let renderer;
  act(() => { renderer = TestRenderer.create(<Position player={first} visible />); });
  act(() => { renderer.update(<Position player={first} visible={false} />); });
  expect(first.removals).toBe(1);
  first.emit({ currentTime: 12.5 });
  act(() => { renderer.update(<Position player={first} visible />); });
  expect(position.currentTime).toBe(12.5);
  act(() => { renderer.update(<Position player={second} visible />); });
  expect(position.currentTime).toBe(25);
  act(() => { first.emit({ currentTime: 50 }); });
  expect(position.currentTime).toBe(25);
  act(() => { renderer.unmount(); });
  expect(second.removals).toBe(1);
});
