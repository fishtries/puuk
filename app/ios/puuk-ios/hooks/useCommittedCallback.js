import { useCallback, useLayoutEffect, useRef } from 'react';

// Keep event handlers stable without exposing callbacks from an unfinished render.
// Optional handlers must still disappear when their action becomes unavailable.
export function useCommittedCallback(action) {
  const latest = useRef(action);
  useLayoutEffect(() => {
    latest.current = action;
  }, [action]);
  const run = useCallback((...args) => latest.current?.(...args), []);
  return action && run;
}
