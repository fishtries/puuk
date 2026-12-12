import { useCallback, useLayoutEffect, useRef } from 'react';

// Keep the gesture installed across track changes. A completed swipe must
// operate on the queue from the latest commit, including automatic advances.
export function useSwipeAction(action) {
  const latest = useRef(action);
  useLayoutEffect(() => {
    latest.current = action;
  }, [action]);
  return useCallback(() => latest.current(), []);
}
