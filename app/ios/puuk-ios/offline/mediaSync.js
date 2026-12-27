import { AppState } from 'react-native';
import { getCurrentNetworkPolicy, subscribeNetworkPolicy } from '../utils/networkPolicy';
import { addSettingsListener, getSettings } from '../shared/storage/settings';
import { offlineDatabase } from './storage';
import { getOfflineSession, isOfflineSessionCurrent, ownerKey, subscribeOfflineIndex } from './session';

const batchSize = 50;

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
    let controller = new AbortController();
    let busy = false;
    let scanning = false;
    let restartScan = false;
    let cursor = '';
    let timer;
    let retryTimer;
    let retry = false;
    let retried = false;
    let inFlight;
    const publications = new Map();
    const identity = key => JSON.stringify([key.trackId, key.contentVersion]);

    function reset() {
      clearTimeout(timer);
      timer = null;
      clearTimeout(retryTimer);
      // Queued publications are newer than the repair cursor. If a priority
      // request was interrupted it must be discoverable on reconnect.
      if (restartScan || publications.size || inFlight?.publication) cursor = '';
      controller.abort();
      controller = new AbortController();
      publications.clear();
      inFlight = null;
      scanning = false;
      restartScan = false;
      retry = retried = false;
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
          inFlight = { id, publication: !fromScan };
          try {
            const result = await refresh(session, key, { signal });
            if (current() && result?.state === 'unknown') retry = true;
          } catch {
            if (current()) retry = true;
          }
          if (!current()) return;
          if (fromScan) cursor = key.cursor ?? key.trackId;
          inFlight = null;
        }
        if (rows.length || restartScan) scanning = true;
        if (!scanning) cursor = '';
      } catch {
        if (current()) { scanning = false; retry = true; }
      } finally {
        busy = false;
        if (current()) {
          if (publications.size || scanning) {
            timer ??= setTimeout(() => {
              timer = null;
              void run();
            }, 1000);
          } else if (retry && !retried) {
            retried = true;
            retryTimer = setTimeout(scan, 60000);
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
      if (event.type === 'opened') scan();
      if (event.type === 'published' && isCurrent(event.session)) {
        if (!online || !active) { cursor = ''; return; }
        const id = identity(event.mediaKey);
        if (id === inFlight?.id || publications.has(id)) return;
        if (publications.size < batchSize) publications.set(id, event.mediaKey);
        else restartScan = true;
        void run();
      }
    });
    const unsubscribeNetwork = subscribeNetwork(policy => {
      const wasOnline = online;
      online = policy?.isConnected !== false;
      if (!online) reset();
      else if (!wasOnline) scan();
    });
    const unsubscribeApp = subscribeAppState(state => {
      const wasActive = active;
      active = state === 'active';
      if (active === wasActive) return;
      if (!active) reset();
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
