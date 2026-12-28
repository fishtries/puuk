import { AppState } from 'react-native';
import { getCurrentNetworkPolicy, subscribeNetworkPolicy } from '../utils/networkPolicy';
import { addSettingsListener, getSettings } from '../shared/storage/settings';
import { offlineDatabase } from './storage';
import { getOfflineSession, isOfflineSessionCurrent, ownerKey, subscribeOfflineIndex } from './session';

const batchSize = 50;
const retryDelay = 60_000;
const lookupDelay = 10 * 60_000;
const repeatedLookupDelay = 60 * 60_000;
const maxDeferred = 16_384;

// Each asset type has its own single request slot. A slow lyrics lookup must
// not delay cover downloads or audio. New publications jump ahead of repairs.
export function createMediaSync({ getSession, isCurrent, listUnknown, refresh, subscribeIndex,
  subscribeNetwork, getNetwork, subscribeAppState, getAppState }) {
  return function start() {
    let stopped = false;
    let online = getNetwork()?.isConnected !== false;
    const initialState = getAppState?.();
    // iOS may restore the JS runtime for a background transfer.
    let active = initialState !== 'inactive' && initialState !== 'background';
    let connection = 0;
    let controller = new AbortController();
    let busy = false;
    let scanning = false;
    let restartScan = false;
    let cursor = '';
    let timer;
    let retryTimer;
    let retryAt = Infinity;
    let retryScan;
    let resumeRead = false;
    let transientAt;
    let lookupAt;
    let overflowAt;
    let inFlight;
    // Keep only misses. An unresolved provider search and a transport error
    // have separate deadlines, but each audio version gets just one retry.
    const deferred = new Map();
    const publications = new Map();
    const identity = key => JSON.stringify([key.trackId, key.contentVersion]);

    function noteRetry(checkedAt, delay) {
      if (delay === lookupDelay) lookupAt = Math.max(lookupAt ?? 0, checkedAt + delay);
      else transientAt = Math.max(transientAt ?? 0, checkedAt + delay);
    }

    function scheduleRetry() {
      const at = Math.min(transientAt ?? Infinity, lookupAt ?? Infinity, overflowAt ?? Infinity);
      if (at >= retryAt) return;
      clearTimeout(retryTimer);
      retryAt = at;
      retryTimer = setTimeout(() => {
        retryAt = Infinity;
        if (transientAt <= at) transientAt = undefined;
        if (lookupAt <= at) lookupAt = undefined;
        if (restartScan || scanning) resumeRead = true;
        retryScan = overflowAt <= at ? 'overflow' : 'pending';
        if (retryScan === 'overflow') overflowAt = undefined;
        restartScan = true;
        scan();
      }, Math.max(0, at - Date.now()));
    }

    function reset(pause = false) {
      clearTimeout(timer);
      timer = null;
      clearTimeout(retryTimer);
      retryAt = Infinity;
      // Queued publications are newer than the repair cursor. If a priority
      // request was interrupted it must be discoverable on reconnect.
      if (restartScan || publications.size || inFlight?.publication) cursor = '';
      controller.abort();
      controller = new AbortController();
      publications.clear();
      inFlight = null;
      scanning = false;
      restartScan = false;
      retryScan = undefined;
      resumeRead = false;
      // A resumed scan starts after cursor. Preserve deadlines for earlier
      // misses, including entries skipped just before an interruption.
      if (!pause || !cursor) transientAt = lookupAt = overflowAt = undefined;
      if (!pause) deferred.clear();
    }

    async function run() {
      if (busy || stopped || !active || !online) return;
      const session = getSession();
      if (!session || !isCurrent(session)) return;
      const { signal } = controller;
      const current = () => !signal.aborted && isCurrent(session);
      busy = true;
      const seen = new Set();
      let rows = [];
      try {
        while (current() && seen.size < batchSize) {
          let key;
          const fromScan = !publications.size;
          if (!fromScan) {
            const [id, publication] = publications.entries().next().value;
            publications.delete(id);
            key = publication;
          } else {
            // Only new publications bypass the gap between repair batches.
            if (timer != null) break;
            if (restartScan) {
              cursor = '';
              rows = [];
              scanning = true;
              restartScan = false;
            }
            if (!rows.length) {
              if (!scanning) break;
              const limit = Math.min(20, batchSize - seen.size);
              rows = await listUnknown(session, cursor, limit);
              if (!current()) return;
              if (restartScan) continue;
              if (rows.length < limit) scanning = false;
              if (publications.size) continue;
              if (!rows.length) { cursor = ''; break; }
            }
            key = rows.shift();
          }
          const id = identity(key);
          if (seen.has(id)) {
            if (fromScan) cursor = key.cursor ?? key.trackId;
            continue;
          }
          seen.add(id);
          let previous = deferred.get(id);
          // A new connection can resolve transport errors immediately. It
          // cannot change a completed search or the published audio version.
          if (previous?.delay === retryDelay && previous.connection !== connection) previous = undefined;
          if (fromScan) {
            const age = previous && Date.now() - previous.checkedAt;
            const waiting = previous && age >= 0 && age < previous.delay;
            // A read failure or a burst of publications can leave new rows
            // to discover even during a pass restricted to pending retries.
            const skip = previous ? !previous.pending : retryScan === 'pending' && !resumeRead;
            if (waiting || (retryScan && skip)) {
              if (waiting && previous.pending) noteRetry(previous.checkedAt, previous.delay);
              cursor = key.cursor ?? key.trackId;
              continue;
            }
          }
          inFlight = { id, publication: !fromScan };
          let delay;
          try {
            const result = await refresh(session, key, { signal, automatic: true });
            if (result?.state === 'unknown') delay = result.retryLater ? lookupDelay : retryDelay;
          } catch {
            delay = retryDelay;
          }
          if (!current()) return;
          // A provider can succeed without persisting its result (low disk
          // space). Mark this attempt consumed until the overflow pass, so
          // a row still on disk cannot get a third request in that pass.
          if (previous && !delay && overflowAt != null) previous.pending = false;
          else deferred.delete(id);
          if (delay) {
            const checkedAt = Date.now();
            if (deferred.size < maxDeferred) {
              // Two completed misses should not restart the whole library
              // on every foreground or reconnect. A later scan can try again
              // without scheduling another timer. Publications bypass this map.
              const repeated = delay === lookupDelay &&
                (previous?.delay === lookupDelay || previous?.delay === repeatedLookupDelay);
              // A free slot can also belong to a tail entry on its second attempt.
              const pending = !repeated && !previous?.pending && (!fromScan || retryScan !== 'overflow');
              deferred.set(id, { checkedAt, delay: repeated ? repeatedLookupDelay : delay, pending, connection });
              if (pending) noteRetry(checkedAt, delay);
            } else if (!retryScan || !fromScan) {
              // The untracked tail can share one final scan once all of it is due.
              overflowAt = Math.max(overflowAt ?? 0, checkedAt + delay);
            }
          }
          if (fromScan) cursor = key.cursor ?? key.trackId;
          inFlight = null;
        }
        if (rows.length || restartScan) scanning = true;
        if (!scanning) cursor = '';
      } catch {
        if (current()) {
          scanning = false;
          if (!retryScan) {
            resumeRead = true;
            noteRetry(Date.now(), retryDelay);
          }
        }
      } finally {
        busy = false;
        if (current()) {
          if (publications.size || scanning) {
            timer ??= setTimeout(() => {
              timer = null;
              void run();
            }, 1000);
          } else {
            if (retryScan) resumeRead = false;
            retryScan = undefined;
            scheduleRetry();
          }
        } else if (!stopped && (scanning || publications.size)) void run();
      }
    }

    function scan() {
      scanning = true;
      void run();
    }
    const unsubscribeIndex = subscribeIndex(event => {
      if (event.type === 'closed') { reset(); cursor = ''; }
      if (event.type === 'opened') { deferred.clear(); scan(); }
      if (event.type === 'published' && isCurrent(event.session)) {
        const id = identity(event.mediaKey);
        deferred.delete(id);
        if (!online || !active) { cursor = ''; return; }
        if (id === inFlight?.id || publications.has(id)) return;
        if (publications.size < batchSize) publications.set(id, event.mediaKey);
        else {
          restartScan = true;
          if (retryScan) resumeRead = true;
        }
        void run();
      }
    });
    const unsubscribeNetwork = subscribeNetwork(policy => {
      const wasOnline = online;
      online = policy?.isConnected !== false;
      if (wasOnline === online) return;
      if (!online) reset(true);
      else {
        // Continue a partial scan with its existing deadlines. On a fresh
        // pass invalidate old transport failures without walking the map.
        if (!cursor) connection += 1;
        scan();
      }
    });
    const unsubscribeApp = subscribeAppState(state => {
      const wasActive = active;
      active = state === 'active';
      if (active === wasActive) return;
      if (!active) reset(true);
      else scan();
    });
    scan();
    return () => { stopped = true; reset(); unsubscribeIndex(); unsubscribeNetwork(); unsubscribeApp(); };
  };
}

// Newest downloads first, including those completed by iOS while JS was asleep.
async function listPublished(session, after, limit, lyrics) {
  const db = await offlineDatabase();
  if (!isOfflineSessionCurrent(session)) return [];
  // Keep the first cursor's upper bound on every page. Only this scan
  // should use media_recent, never the point lookups for playback.
  const rows = await db.getAllAsync(
    `SELECT m.track_id, m.version, m.verified_at FROM media m
     JOIN track_version v ON v.owner=m.owner AND v.track_id=m.track_id AND v.desired_version=m.version
     JOIN activation a ON a.singleton=1 AND a.owner=m.owner AND a.activation_id=?
     WHERE m.owner=? AND (m.verified_at, m.track_id) < (?, ?)
       AND m.verified_at < ${Number.MAX_SAFE_INTEGER}
       AND NOT EXISTS (SELECT 1 FROM download_exclusion e WHERE e.owner=m.owner AND e.track_id=m.track_id)
       ${lyrics ? `AND NOT EXISTS (
         SELECT 1 FROM lyrics l
         WHERE l.owner=m.owner AND l.track_id=m.track_id AND l.version=m.version
           AND CASE WHEN json_valid(l.result) THEN json_extract(l.result, '$.state') IS NOT 'unknown' ELSE 0 END
       )` : ''}
     ORDER BY m.verified_at DESC, m.track_id DESC LIMIT ?`,
    session.activationId, ownerKey(session.owner), after?.time ?? Number.MAX_SAFE_INTEGER, after?.id ?? '', limit,
  );
  return isOfflineSessionCurrent(session) ? rows.map(row => ({
    owner: session.owner, trackId: row.track_id, contentVersion: row.version,
    cursor: { time: row.verified_at, id: row.track_id },
  })) : [];
}

export function startMediaSync(refresh, { lyrics = false } = {}) {
  const network = () => {
    const policy = getCurrentNetworkPolicy();
    return policy?.type === 'cellular' && getSettings().allowCellularDownloads === false
      ? { isConnected: false } : policy;
  };
  return createMediaSync({
    getSession: getOfflineSession, isCurrent: isOfflineSessionCurrent,
    getAppState: () => AppState.currentState,
    listUnknown: (session, after, limit) => listPublished(session, after, limit, lyrics),
    refresh, subscribeIndex: subscribeOfflineIndex, getNetwork: network,
    subscribeNetwork: listener => {
      const unsubscribe = subscribeNetworkPolicy(() => listener(network()));
      const settings = addSettingsListener(({ key }) => {
        if (key === 'allowCellularDownloads') listener(network());
      });
      return () => { unsubscribe(); settings(); };
    },
    subscribeAppState: listener => {
      const subscription = AppState.addEventListener('change', listener);
      return () => subscription.remove();
    },
  })();
}
