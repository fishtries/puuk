import { useCommittedCallback } from './useCommittedCallback';

// Keep the gesture installed across track changes. A completed swipe must
// operate on the queue from the latest commit, including automatic advances.
export function useSwipeAction(action) {
  return useCommittedCallback(() => action());
}
