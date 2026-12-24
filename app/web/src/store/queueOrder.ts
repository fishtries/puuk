import type { Track } from '../types/track';
import { trackRowKey } from '../utils/trackRowKey';

export function shuffledTracks(tracks: Track[]) {
  const order = [...tracks];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  // A successful click should visibly change the queue even with just two tracks.
  if (order.every((t, i) => t === tracks[i])) order.reverse();
  return order;
}

// Restore only unplayed entries. Keep updated track metadata, preserve newly
// queued songs and never recreate tracks the listener removed during shuffle.
export function restoreOrder(remaining: Track[], original: string[]) {
  const positions = new Map<string, number[]>();
  original.forEach((key, i) => {
    const entries = positions.get(key) ?? [];
    entries.push(i);
    positions.set(key, entries);
  });
  return remaining
    .map((track, i) => ({
      track,
      position: track.queuedNext ? -1 : (positions.get(trackRowKey(track))?.shift() ?? original.length + i),
    }))
    .sort((a, b) => a.position - b.position)
    .map((entry) => entry.track);
}
