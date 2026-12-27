import { useCallback, useSyncExternalStore } from 'react';
import useAppActive from './useAppActive';

const EMPTY = Object.freeze({ currentTime: 0, duration: 0, playing: false });
const stores = new WeakMap();
const noopSubscribe = () => () => {};
const emptySnapshot = () => EMPTY;
const identity = (position) => position;

// Compare shared values only once. The reverse pass only needs new fields.
function hasTransportChange(from, to) {
  for (const key in from) {
    if (key !== 'currentTime' && key !== 'currentOffsetFromLive' &&
        Object.hasOwn(from, key) && !Object.is(from[key], to[key])) return true;
  }
  for (const key in to) {
    if (!Object.hasOwn(from, key) && key !== 'currentTime' && key !== 'currentOffsetFromLive' &&
        Object.hasOwn(to, key) && to[key] !== undefined) return true;
  }
  return false;
}

// One native subscription per player. React's transport consumers observe
// semantic changes; progress consumers observe exact audio
// positions. Snapshots stay cached between notifications (useSyncExternalStore).
function getStore(player) {
  let store = stores.get(player);
  if (store) return store;
  let latest = player.currentStatus || EMPTY;
  let state = latest;
  // Keep the exact native event in the background. Materialize a position
  // snapshot only for an active indicator or its first render on return.
  let position;
  let positionDirty = true;
  const readPosition = () => {
    if (!positionDirty) return position;
    const currentTime = latest.currentTime || 0;
    const duration = latest.duration || 0;
    if (!position || position.currentTime !== currentTime || position.duration !== duration) {
      position = { currentTime, duration };
    }
    positionDirty = false;
    return position;
  };
  let subscription;
  const stateListeners = new Set();
  const positionListeners = new Set();
  const snapshotListeners = new Set();
  const receive = (event) => {
    const previous = latest;
    latest = event;
    const stateChanged = hasTransportChange(previous, event);
    positionDirty = true;
    const previousPosition = position;
    const positionChanged = positionListeners.size && readPosition() !== previousPosition;
    if (stateChanged) state = event;
    if (stateChanged) for (const listener of stateListeners) listener();
    if (positionChanged) for (const listener of positionListeners) listener();
    for (const listener of snapshotListeners) listener(event);
  };
  const subscribe = (listeners, listener) => {
    if (!subscription) {
      subscription = player.addListener('playbackStatusUpdate', receive);
      // Catch changes between render and subscription, including a remount.
      const current = player.currentStatus;
      if (current) receive(current);
    }
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (stateListeners.size === 0 && positionListeners.size === 0 && snapshotListeners.size === 0) {
        subscription?.remove();
        subscription = undefined;
      }
    };
  };
  store = {
    state: () => state,
    position: readPosition,
    latest: () => latest,
    subscribeState: listener => subscribe(stateListeners, listener),
    subscribePosition: listener => subscribe(positionListeners, listener),
    subscribeSnapshot: listener => subscribe(snapshotListeners, listener),
  };
  stores.set(player, store);
  return store;
}

export function getPlaybackSnapshot(player) {
  return player ? getStore(player).latest() : EMPTY;
}

export function subscribePlaybackSnapshot(player, listener) {
  const store = getStore(player);
  const unsubscribe = store.subscribeSnapshot(listener);
  listener(store.latest());
  return unsubscribe;
}

export function usePlaybackState(player) {
  const store = player ? getStore(player) : null;
  return useSyncExternalStore(store?.subscribeState || noopSubscribe, store?.state || emptySnapshot);
}

export function usePlaybackPosition(player, enabled = true, select = identity) {
  const active = useAppActive();
  const store = player && enabled ? getStore(player) : null;
  const snapshot = useCallback(() => select(store?.position() ?? EMPTY), [select, store]);
  // Keep the current frame for the app switcher. The transport subscription
  // keeps the store fresh, so the first render on return has the latest time.
  return useSyncExternalStore(active && store ? store.subscribePosition : noopSubscribe, snapshot);
}

const seconds = position => Math.floor(position.currentTime);

export function usePlaybackSecond(player) {
  return usePlaybackPosition(player, true, seconds);
}
