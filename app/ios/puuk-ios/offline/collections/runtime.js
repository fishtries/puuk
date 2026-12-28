import { invalidateVersionProbe, probeReadyVersions } from './versionProbe';
import { AppState } from 'react-native';
import { getCurrentNetworkPolicy, subscribeNetworkPolicy } from '../../utils/networkPolicy';
import { watchPlayableFiles } from '../playableFiles';
import {
  getOfflineSession,
  isOfflineSessionCurrent,
  readCollection,
  readCollectionHeader,
  FAVORITES_COLLECTION,
  subscribeOfflineIndex,
} from '..';
import {
  getRatingOverlay,
  captureFavoritesSnapshotGuard,
  waitForOutboxDrain,
} from '../outbox/runtime';
import { fetchConditionalJson, fetchFavorites } from '../../shared/api/conditionalJson';
import { subscribeBackgroundDownloadStatus } from '../downloads/runtime';
import {
  saveOfflineCollection,
  reconcileRetention,
  listSavedCollections,
} from '.';

export function overlayFavorites(tracks, ratings) {
  const active = ratings.filter((r) => r.state !== 'failed');
  const byId = new Map(active.map((r) => [String(r.trackId), r]));
  const result = tracks.filter((track) => {
    const r = byId.get(String(track.id));
    return !r || (r.rating === 'like' && r.state !== 'missing');
  });
  const present = new Set(result.map((track) => String(track.id)));
  for (const rating of active) {
    if (
      rating.rating === 'like' &&
      rating.state !== 'missing' &&
      rating.track &&
      !present.has(String(rating.trackId))
    ) {
      result.push(rating.track);
      present.add(String(rating.trackId));
    }
  }
  return result;
}

async function applyFavoritesOverlay(session, files, shared) {
  const guard = captureFavoritesSnapshotGuard(session);
  const overlay = await getRatingOverlay(session);
  if (!guard()) return;
  const receipt = shared?.savedSnapshot;
  let savedSnapshot;
  let snapshot;
  try {
    // A fresh outbox save already has the sanitized JSON for each reason.
    // Verify the stored array before trusting it, even in the same drain.
    if (!overlay.length && receipt?.session === session && receipt.key === FAVORITES_COLLECTION &&
        receipt.tracks === shared.favorites && shared.isCurrent()) {
      const header = await readCollectionHeader(session, FAVORITES_COLLECTION, receipt);
      if (header) {
        savedSnapshot = receipt;
        snapshot = { ...header, tracks: shared.favorites };
      }
    }
    snapshot ??= await readCollection(session, FAVORITES_COLLECTION);
  } catch {
    // An unreadable snapshot must keep its reasons. A missing one can start empty.
    return;
  }
  if (!guard()) return;
  const tracks = snapshot?.tracks || [];
  const saved = await saveOfflineCollection(
    session,
    FAVORITES_COLLECTION,
    {
      title: snapshot?.title || '',
      tracks: overlay.length ? overlayFavorites(tracks, overlay) : tracks,
    },
    {
      snapshotTracks: tracks,
      savedSnapshot,
      expectedUpdatedAt: snapshot?.updatedAt ?? null,
      guard,
      files,
    },
  );
  if (saved) return { tracks, updatedAt: snapshot?.updatedAt };
}

// Recheck externally removed files during very long sessions too. A regular
// feedback receipt with identical ratings need not repair the whole library.
const REPAIR_INTERVAL = 30 * 60 * 1000;

// Only exact wire text is safe to replay. The SQLite projection omits
// content versions and availability, and a track array could be mutated.
const MAX_BODIES = 16;
const MAX_BODY_CHARS = 4 * 1024 * 1024;

async function fetchSavedCollection(key, previous, cache, current) {
  const resource = key.kind === 'album' ? 'albums' : 'playlists';
  const path = `/api/${resource}/${encodeURIComponent(key.collectionId)}`;
  const prior = previous.get(path);
  previous.delete(path);
  const { response, validator, notModified } = await fetchConditionalJson(
    path,
    { retry: 0, headers: { 'Cache-Control': 'no-cache', 'X-Puuk-Revalidate': '1' } },
    prior?.validator,
  );
  if (!notModified && !response.ok) return;
  if (!validator) return response.json();
  const text = notModified ? prior.text : await response.text();
  if (!current()) return;
  const data = JSON.parse(text);
  if (Array.isArray(data?.tracks) && cache.bodies.size < MAX_BODIES && text.length <= cache.remaining) {
    cache.bodies.set(path, { validator, text });
    cache.remaining -= text.length;
  }
  return data;
}

// Version probes are bounded to three requests and can outlive this refresh.
// Keep one watcher until the final queued capture, or invalidate it on stop.
function watchRefresh(session, open) {
  const watched = new Set();
  const watcher = watchPlayableFiles(session, watched);
  let readers = 1;
  function close() {
    watcher.close();
    watched.clear();
    open.delete(close);
  }
  open.add(close);
  return {
    ...watcher,
    session,
    watched,
    retain() { readers++; },
    release() {
      readers--;
      if (readers === 0) close();
    },
  };
}

let running;
export function startCollectionSync() {
  if (running) return () => {};
  let stopped = false,
    requested = false,
    busy = false,
    needsNetwork = false;
  let connected = getCurrentNetworkPolicy()?.isConnected !== false;
  let lastRepair = -Infinity;
  let bodies = new Map();
  let files;
  const watchers = new Set();
  const refresh = async (networkRefresh = false) => {
    needsNetwork ||= networkRefresh;
    requested = true;
    if (busy) return;
    busy = true;
    try {
      while (!stopped && requested) {
        files?.release();
        files = null;
        requested = false;
        const fetchRemote = needsNetwork && connected;
        needsNetwork = false;
        const session = getOfflineSession();
        if (!session) continue;
        lastRepair = -Infinity;
        files = watchRefresh(session, watchers);
        let sharedFavorites = false;
        let favoritesReady = false;
        if (fetchRemote) {
          // Let the outbox receive the same activation/reconnect event even
          // when this listener happens to run first.
          await Promise.resolve();
          const snapshot = await waitForOutboxDrain(session);
          if (stopped || !isOfflineSessionCurrent(session)) continue;
          sharedFavorites = Boolean(snapshot?.isCurrent());
          if (sharedFavorites) {
            // Apply the authoritative base before slow playlist requests. A
            // later rating commit will request a fresh overlay below.
            if (connected) needsNetwork = false;
            requested = needsNetwork;
            // A failed overlay must not starve the remaining saved playlists.
            const applied = await applyFavoritesOverlay(session, files, snapshot).catch(() => null);
            if (stopped || !isOfflineSessionCurrent(session)) continue;
            favoritesReady = Boolean(applied);
            if (applied && connected) {
              const revision = snapshot.savedSnapshot?.updatedAt;
              const fresh = snapshot.isCurrent() && (revision == null || applied.updatedAt === revision);
              probeReadyVersions(session, fresh ? snapshot.favorites : applied.tracks, files, { fresh });
            }
          }
          const keys = [
            ...(sharedFavorites ? [] : [FAVORITES_COLLECTION]),
            ...(await listSavedCollections(session)).filter(
              (key) => key.kind === 'album' || key.kind === 'playlist',
            ),
          ];
          // Drop unsaved or failed collections on every pass. Even a 304
          // must still repair local state and check the latest version hints.
          const previous = bodies;
          bodies = new Map();
          const cache = { bodies, remaining: MAX_BODY_CHARS };
          for (const key of keys) {
            if (stopped || !connected || !isOfflineSessionCurrent(session)) break;
            try {
              const before = await readCollectionHeader(session, key);
              const guard =
                key === FAVORITES_COLLECTION
                  ? captureFavoritesSnapshotGuard(session)
                  : () => true;
              let data;
              if (key === FAVORITES_COLLECTION) {
                data = await fetchFavorites(session.owner, { retry: 0 });
              } else {
                data = await fetchSavedCollection(
                  key, previous, cache, () => !stopped && isOfflineSessionCurrent(session),
                );
              }
              const tracks = key === FAVORITES_COLLECTION ? data : data?.tracks;
              if (
                !Array.isArray(tracks) ||
                stopped ||
                !isOfflineSessionCurrent(session)
              )
                continue;
              const overlay =
                key === FAVORITES_COLLECTION
                  ? await getRatingOverlay(session)
                  : [];
              if (stopped || !isOfflineSessionCurrent(session) || !guard())
                break;
              const saved = await saveOfflineCollection(
                session,
                key,
                {
                  title:
                    data?.album?.title ||
                    data?.playlist?.name ||
                    before?.title ||
                    '',
                  tracks: overlay.length ? overlayFavorites(tracks, overlay) : tracks,
                },
                {
                  snapshotTracks: tracks,
                  expectedUpdatedAt: before?.updatedAt ?? null,
                  replaceSnapshot: true,
                  requireSaved: key !== FAVORITES_COLLECTION,
                  guard,
                  files,
                },
              );
              if (saved && !stopped && isOfflineSessionCurrent(session))
                probeReadyVersions(session, tracks, files, { fresh: guard() });
            } catch {
              /* A damaged snapshot or failed request only affects this collection. */
            }
          }
        }
        if (stopped || !isOfflineSessionCurrent(session)) continue;
        // This read includes all rating and overlay events delivered during
        // the drain, including commits made while playlists were in flight.
        if (!sharedFavorites || requested) {
          requested = needsNetwork;
          favoritesReady = Boolean(await applyFavoritesOverlay(session, files).catch(() => null));
        }
        if (stopped || !isOfflineSessionCurrent(session)) continue;
        const repaired = await reconcileRetention(session, { files });
        if (repaired && favoritesReady && isOfflineSessionCurrent(session)) lastRepair = Date.now();
      }
    } finally {
      files?.release();
      files = null;
      busy = false;
      // An exception can exit the loop with another activation already queued.
      if (!stopped && requested) void refresh().catch(() => {});
    }
  };
  const unsub = subscribeOfflineIndex((event) => {
    if (event.type === 'closed' || event.type === 'opened') bodies.clear();
    if (event.type === 'closed') for (const close of watchers) close();
    if (event.type === 'opened') lastRepair = -Infinity;
    if (['missing', 'published', 'version'].includes(event.type)) {
      const id = event.mediaKey?.trackId ?? event.trackId;
      if (id != null && isOfflineSessionCurrent(event.session)) {
        invalidateVersionProbe(event.session, id);
        if (event.type === 'missing' && event.mediaKey && !files?.checking?.has(String(id)))
          void reconcileRetention(event.session, { trackId: id }).catch(() => {});
      }
    }
    const elapsed = Date.now() - lastRepair;
    if (!busy && event.type === 'ratings-refreshed' && event.unchangedPlayback &&
        elapsed >= 0 && elapsed < REPAIR_INTERVAL) return;
    if (
      ['opened', 'rating', 'rating-overlay', 'ratings-refreshed'].includes(
        event.type,
      )
    )
      void refresh(event.type === 'opened').catch(() => {});
  });
  const downloadStatus = subscribeBackgroundDownloadStatus(() => {
    void refresh().catch(() => {});
  });
  const network = subscribeNetworkPolicy((policy) => {
    const reconnect = !connected && policy?.isConnected !== false;
    connected = policy?.isConnected !== false;
    // A new transport is not a new catalog. Repair local files on a switch,
    // but only refetch saved collections and probe versions on reconnect.
    if (connected) void refresh(reconnect).catch(() => {});
  });
  const app = AppState.addEventListener('change', (state) => {
    if (state === 'active') void refresh(true).catch(() => {});
  });
  running = () => {
    stopped = true;
    bodies.clear();
    for (const close of watchers) close();
    unsub();
    network();
    downloadStatus();
    app.remove();
    running = null;
  };
  void refresh(true).catch(() => {});
  return running;
}
