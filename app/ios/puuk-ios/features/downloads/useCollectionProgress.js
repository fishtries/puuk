import { useEffect, useState } from 'react';
import useAppActive from '../../hooks/useAppActive';
import {
  isOfflineSessionCurrent,
  readPlayableIds,
  refreshPlayableIds,
  subscribeOfflineIndex,
  watchPlayableFiles,
} from '../../offline';
import { getTrackId } from '../../shared/domain/trackAdapter';

const trackEvents = new Set([
  'published',
  'missing',
  'version',
  'download-excluded',
  'download-restored',
]);
// These notifications do not report changes in playable media. A new event
// without a known scope still needs a full reconciliation.
const unrelatedEvents = new Set([
  'transfer-progress',
  'download-state',
  'download-status',
  'budget',
  'cache-cleared',
  'wave-queue',
  'wave-mode',
  'lyrics',
  'cover',
  'rating',
  'rating-overlay',
  'ratings-refreshed',
  'interactions-drained',
  'outbox-settled',
]);

function countOccurrences(tracks) {
  const counts = new Map();
  for (const track of tracks) {
    const id = getTrackId(track);
    if (id === null) continue;
    const key = String(id);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

function sameProgress(previous, next) {
  return (
    previous?.session === next.session &&
    previous.kind === next.kind &&
    previous.collectionId === next.collectionId &&
    previous.ready === next.ready &&
    previous.total === next.total &&
    previous.readyIds.size === next.readyIds.size &&
    [...next.readyIds].every((id) => previous.readyIds.has(id))
  );
}

export default function useCollectionProgress(session, key, tracks, enabled, refreshRef) {
  const { kind, collectionId } = key;
  const [progress, setProgress] = useState(null);
  const appActive = useAppActive();

  useEffect(() => {
    if (!session || !enabled || !appActive) return;
    const counts = countOccurrences(tracks);
    const uniqueIds = [...counts.keys()];
    // The index consumes notifications that arrive before it starts the SQL
    // read. Later notifications stay in this same queue for the next pass.
    const pending = new Set();
    const files = watchPlayableFiles(session, counts, pending);
    let active = true;
    let running = false;
    let receivedDuringRead = false;
    let full = false;
    let snapshot = null;
    let lastPublished = null;
    const current = () => active && isOfflineSessionCurrent(session);

    const refresh = async (id) => {
      if (!current()) return;
      if (id == null) full = true;
      else pending.add(id);
      if (running) {
        receivedDuringRead = true;
        return;
      }
      running = true;
      while (current() && (full || pending.size)) {
        const base = full ? null : snapshot;
        const ids = base ? [...pending] : uniqueIds;
        // Reads can report missing files synchronously. Queue those separately.
        full = false;
        pending.clear();
        receivedDuringRead = false;
        try {
          const { readyIds, changedIds } = base
            ? await refreshPlayableIds(session, base.readyIds, ids, files)
            : { readyIds: await readPlayableIds(session, ids, files) };
          if (!current()) break;

          let ready = base?.ready ?? 0;
          for (const trackId of changedIds ?? readyIds) {
            const wasReady = base?.readyIds.has(trackId) ?? false;
            const nowReady = readyIds.has(trackId);
            if (wasReady === nowReady) continue;
            ready += (nowReady ? 1 : -1) * counts.get(trackId);
          }
          // Keep the latest file checks even if the visible progress is unchanged.
          const next = {
            session,
            kind,
            collectionId,
            readyIds,
            ready,
            total: tracks.length,
          };
          snapshot = next;
          // An exclusion can arrive between two SQL batches. Do not show
          // a completed download until we have applied the queued changes.
          if (ready === tracks.length && (full || pending.size)) continue;
          const previous = lastPublished;
          lastPublished = next;
          if (previous?.readyIds === readyIds || sameProgress(previous, next)) continue;
          // Only the first result can match state from a previous subscription.
          if (previous) setProgress(next);
          else setProgress(state => sameProgress(state, next) ? state : next);
        } catch {
          // Keep the displayed count. The next event must also retry failed IDs.
          snapshot = null;
          if (receivedDuringRead) full = true;
        }
      }
      running = false;
    };

    const unsubscribe = subscribeOfflineIndex((event) => {
      // refresh checks this session again before accepting any changes.
      if (event?.session !== session && !isOfflineSessionCurrent(event?.session))
        return;
      if (event.type === 'collection') {
        if (
          event.kind == null ||
          event.collectionId == null ||
          (event.kind === kind &&
            String(event.collectionId) === String(collectionId))
        )
          void refresh();
      } else if (trackEvents.has(event.type)) {
        const trackId = getTrackId(event.mediaKey?.trackId ?? event.trackId);
        if (trackId != null && !counts.has(String(trackId))) return;
        if (trackId == null || event.type === 'download-restored')
          void refresh();
        else void refresh(String(trackId));
      } else if (!unrelatedEvents.has(event.type)) void refresh();
    });
    if (refreshRef) refreshRef.current = refresh;
    void refresh();
    return () => {
      active = false;
      if (refreshRef) refreshRef.current = null;
      unsubscribe();
      files.close();
    };
  }, [session, kind, collectionId, tracks, enabled, appActive, refreshRef]);

  return enabled &&
    progress &&
    progress.session === session &&
    progress.kind === kind &&
    progress.collectionId === collectionId
    ? progress
    : null;
}
