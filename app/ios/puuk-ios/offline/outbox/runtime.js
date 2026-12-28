import { AppState } from 'react-native';
import { authFetch } from '../../shared/api/api';
import { fetchOutboxFavorites } from '../../shared/api/conditionalJson';
import { bindJson, prepareCollection } from '../collectionSnapshot';
import { getTrackId } from '../../shared/domain/trackAdapter';
import {
  getCurrentNetworkPolicy,
  subscribeNetworkPolicy,
} from '../../utils/networkPolicy';
import { displayTrack, FAVORITES_COLLECTION, saveCollection } from '..';
import {
  createOfflineId,
  getOfflineSession,
  isOfflineSessionCurrent,
  notifyOfflineIndex,
  ownerKey,
  subscribeOfflineIndex,
} from '../session';
import { offlineDatabase } from '../storage';
import {
  createOfflineOutbox,
  createOutboxTransport,
  createSQLiteOutboxStorage,
} from '.';

async function transaction(session, work) {
  const checkSession = () => {
    if (!isOfflineSessionCurrent(session))
      throw new Error('Offline outbox session changed');
  };
  const db = await offlineDatabase();
  checkSession();
  let result;
  db.withTransactionSync(() => {
    const activation = db.getFirstSync(
      'SELECT * FROM activation WHERE singleton=1',
    );
    if (
      activation?.owner !== ownerKey(session.owner) ||
      activation.activation_id !== session.activationId
    )
      throw new Error('Offline outbox activation changed');
    result = work(db);
  });
  checkSession();
  return result;
}

const outbox = createOfflineOutbox({
  storage: createSQLiteOutboxStorage({ transaction }),
  send: createOutboxTransport({ authFetch }),
  isSessionCurrent: isOfflineSessionCurrent,
  createId: createOfflineId,
});

const RETRY_REFRESH_MS = 5000;
const REFRESH_TIMEOUT_MS = 10000;
let run;
let stopSync;
let favoritesSnapshotRevision = 0;

const LARGE_LIST = 4096;
const online = () => getCurrentNetworkPolicy()?.isConnected !== false;
const current = (job) => run === job && isOfflineSessionCurrent(job.session);
const notify = (job, event) => {
  if (current(job)) notifyOfflineIndex({ ...event, session: job.session });
};

export const getRatingOverlay = (session, trackId) => outbox.listRatingOverlay(session, trackId);

export function overlayFavoriteTracks(tracks, ratings) {
  const byId = new Map();
  for (const track of tracks) byId.set(String(getTrackId(track)), track);
  for (const { trackId, rating, track, state } of ratings) {
    if (state === 'failed') continue;
    if (rating !== 'like' || state === 'missing') byId.delete(trackId);
    else if (!byId.has(trackId) && track) byId.set(trackId, track);
  }
  const result = [];
  for (const track of byId.values()) result.push(track.is_liked ? track : { ...track, is_liked: true });
  return result;
}

// Only rating events carry enough information to update a visible favorites list.
export function favoritesAfterRatingEvent(tracks, event) {
  if (event.type === 'rating') return overlayFavoriteTracks(tracks, [event.entry]);
  if (event.type === 'rating-overlay') return overlayFavoriteTracks(tracks, event.overlay);
  if (event.type === 'ratings-refreshed') return overlayFavoriteTracks(event.favorites, event.overlay);
  return tracks;
}

export async function projectFavoriteTracks(session, tracks) {
  return overlayFavoriteTracks(tracks, await getRatingOverlay(session));
}

export function captureFavoritesSnapshotGuard(session) {
  const revision = favoritesSnapshotRevision;
  return () =>
    isOfflineSessionCurrent(session) && revision === favoritesSnapshotRevision;
}

export function overlayDislikeIds(dislikes, ratings) {
  const ids = new Set([...dislikes].map(String));
  for (const { trackId, rating, state } of ratings) {
    if (state === 'failed') continue;
    if (state !== 'missing' && rating === 'dislike') ids.add(trackId);
    else ids.delete(trackId);
  }
  return ids;
}

export function overlayFavoriteIds(ids, ratings) {
  const favorites = new Set(ids);
  for (const { trackId, rating, state } of ratings) {
    if (state === 'failed') continue;
    if (state !== 'missing' && rating === 'like') favorites.add(trackId);
    else favorites.delete(trackId);
  }
  return favorites;
}

export async function getLocalRatingIds(session) {
  const [snapshot, ratings] = await Promise.all([
    outbox.readRatingSnapshot(session),
    getRatingOverlay(session),
  ]);
  const favorites = overlayFavoriteIds(snapshot?.favoriteIds, ratings);
  return { favorites, dislikes: overlayDislikeIds(snapshot?.dislikes || [], ratings) };
}

export async function getLocalDislikeIds(session) {
  const { dislikes, ratings } = await outbox.readDislikeState(session);
  return overlayDislikeIds(dislikes || [], ratings);
}

async function fetchRatings(job) {
  const { session, controller } = job;
  const request = new AbortController();
  let timer;
  let cancel;
  try {
    const timeout = new Promise((_, reject) => {
      cancel = () => {
        request.abort();
        reject(new Error('Rating refresh aborted'));
      };
      controller.signal.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(cancel, REFRESH_TIMEOUT_MS);
    });
    if (controller.signal.aborted) cancel();
    const options = { signal: request.signal, retry: 0, timeout: REFRESH_TIMEOUT_MS };
    const readDislikes = async () => {
      const response = await authFetch(session.owner.origin + '/api/dislikes', options);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    };
    const snapshot = (data) => {
      if (!Array.isArray(data)) throw new Error('Invalid rating snapshot');
      return data;
    };
    return await Promise.race([
      Promise.all([
        fetchOutboxFavorites(session.owner, options),
        readDislikes().then(snapshot),
      ]),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', cancel);
    request.abort();
  }
}

// A feedback receipt does not say whether another device edited the library.
// Compare both durable projections after the GETs, including ordering and track
// metadata. A 304 by itself is insufficient if a local snapshot was replaced.
async function matchesSavedRatings(job, body, previous, favoriteIds, dislikes) {
  const { session } = job;
  let snapshot = previous?.snapshot;
  if (snapshot == null) {
    // Compare the full display snapshot, without building a second map of
    // retention reasons. The stored snapshot is independent of membership.
    const prepared = await prepareCollection([], body.tracks, {
      normalize: displayTrack, current: () => current(job) && body.isCurrent(),
    });
    if (!prepared || !current(job)) return false;
    snapshot = bindJson(prepared.snapshot);
  }
  const { kind, collectionId } = FAVORITES_COLLECTION;
  const ids = previous?.ids ?? bindJson(JSON.stringify(favoriteIds));
  const blocked = bindJson(JSON.stringify(dislikes));
  // Let the UI run between encoding the full response and publishing it.
  // Read both database rows after yielding, so a local edit wins the race.
  if (!previous && favoriteIds.length >= LARGE_LIST) {
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!current(job) || !body.isCurrent()) return false;
  }
  const matches = await transaction(session, (db) => Boolean(db.getFirstSync(
    `SELECT 1 FROM collection c JOIN outbox_rating_snapshot r USING (owner)
     WHERE c.owner=? AND c.kind=? AND c.id=? AND c.tracks=CAST(? AS TEXT)
       AND r.favorites=CAST(? AS TEXT) AND r.dislikes=CAST(? AS TEXT)`,
    ownerKey(session.owner), kind, collectionId, snapshot, ids, blocked,
  )));
  if (matches && !previous) rememberProjection(job, body.key, snapshot, ids, favoriteIds);
  return matches;
}

// Never retain a track array or a mutable receipt from a drain. Protect the
// serialized projection from edits to an event or a collection's byte buffer.
function rememberProjection(job, bodyKey, snapshot, ids, favoriteIds, receipt) {
  job.projection = bodyKey && snapshot?.length + 2 * ids.length <= 2 * 1024 * 1024
    ? { bodyKey, snapshot: snapshot.slice(), ids, favoriteIds: favoriteIds.slice() }
    : null;
  if (job.projection && receipt?.uniqueSnapshot && favoriteIds.length >= 256 &&
      snapshot.length + 2 * ids.length + 4 * favoriteIds.length <= 2 * 1024 * 1024) {
    // Preserve only UTF-16 boundaries into the private display JSON. A 304
    // can rebuild the same lookup without another DTO pass or a second cache.
    const lengths = new Uint32Array(favoriteIds.length);
    let i = 0;
    for (const text of receipt.byId.values()) lengths[i++] = text.length;
    job.projection.lengths = lengths;
  }
}

async function reuseProjection(previous, current) {
  const { snapshot, lengths, favoriteIds } = previous;
  let text = snapshot;
  if (typeof text !== 'string') {
    try {
      text = new globalThis.TextDecoder('utf-8', { fatal: true }).decode(snapshot);
    } catch {
      return;
    }
  }
  const byId = new Map();
  let position = 1;
  for (let i = 0; i < lengths.length; i++) {
    if (i % 1024 === 0) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!current()) return;
    }
    const end = position + lengths[i];
    byId.set(favoriteIds[i], text.slice(position, end));
    position = end + 1;
  }
  if (position !== text.length) return;
  return { snapshot: snapshot.slice(), byId, uniqueSnapshot: true };
}

async function refreshRatings(job, feedbackOnly) {
  const { session } = job;
  // Only operations that had settled before the GETs may be reconciled by their results.
  const before = await getRatingOverlay(session);
  if (!current(job)) return;
  const [body, dislikes] = await fetchRatings(job);
  const checkBody = () => {
    if (!body.isCurrent()) throw new Error('Favorites edited during refresh');
  };
  checkBody();
  if (!body.key && !Array.isArray(body.tracks)) throw new Error('Invalid rating snapshot');
  if (!dislikes.every((id) => typeof id === 'string' || typeof id === 'number'))
    throw new Error('Invalid dislike snapshot');
  if (!current(job)) return;
  const reconciled = before.filter((rating) => rating.state !== 'pending');
  const previous = body.key && body.key === job.projection?.bodyKey ? job.projection : null;
  // After a large full response, separate parsing from projecting track IDs.
  if (!previous && body.tracks.length >= LARGE_LIST) {
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!current(job)) return;
    checkBody();
  }
  const favoriteIds = previous
    ? previous.favoriteIds.slice()
    : body.tracks.map(track => String(getTrackId(track)));
  const unchanged = feedbackOnly && job.hasRefreshed && !before.length &&
    await matchesSavedRatings(job, body, previous, favoriteIds, dislikes);
  if (!current(job)) return;
  checkBody();
  // Persist the authoritative base. Readers reapply the durable overlay even after restart.
  favoritesSnapshotRevision += 1;
  const validSnapshot = captureFavoritesSnapshotGuard(session);
  const isCurrent = () => validSnapshot() && body.isCurrent();
  let savedSnapshot;
  if (!unchanged) {
    const guard = () => current(job) && isCurrent();
    const projection = previous?.lengths && await reuseProjection(previous, guard);
    if (!current(job)) return;
    checkBody();
    savedSnapshot = await saveCollection(session, FAVORITES_COLLECTION, {
      title: 'Favorites',
      tracks: body.tracks,
    }, { captureRetention: true, guard, ...(projection && { projection }) });
    if (!current(job)) return;
    checkBody();
    if (!savedSnapshot) throw new Error('Could not save rating snapshot');
    const ids = await outbox.reconcileRatings(session, reconciled, favoriteIds, dislikes);
    if (!current(job)) return;
    if (!projection) rememberProjection(job, body.key, savedSnapshot.snapshot, ids, favoriteIds, savedSnapshot);
  }
  // A rating commit during SQLite reconciliation also belongs in this projection.
  const ratings = await getRatingOverlay(session);
  if (!current(job)) return;
  checkBody();
  const unchangedPlayback = Boolean(unchanged && !ratings.length);
  job.hasRefreshed = true;
  notifyOfflineIndex({
    type: 'ratings-refreshed',
    session,
    unchangedPlayback,
    bodyKey: body.key,
    get favorites() { return body.tracks; },
    favoriteIds,
    dislikes,
    overlay: ratings,
    reconciled: new Set(reconciled.map((entry) => entry.operationId)),
  });
  // Keep version hints for the collection pass sharing this drain. The
  // durable display DTO deliberately does not contain content_version.
  return { unchangedPlayback, isCurrent, get favorites() { return body.tracks; }, savedSnapshot };
}

function schedule(job, dueAt) {
  if (!current(job)) return;
  clearTimeout(job.timer);
  if (!online()) return;
  job.timer = setTimeout(
    () => drain(job),
    Math.min(Math.max(0, dueAt - Date.now()), 2 ** 31 - 1),
  );
}

async function drainAttempt(job) {
  if (!current(job) || job.draining || !online()) return;
  job.draining = true;
  let dueAt = null;
  let snapshot;
  try {
    do {
      job.requested = false;
      const result = await outbox.drain(job.session);
      if (!current(job) || ['paused', 'unauthorized'].includes(result.state))
        return;
      dueAt = result.nextDueAt;
      if (result.settled.length)
        notify(job, { type: 'outbox-settled', settled: result.settled });
      const changed = result.settled.some(
        ({ kind, state }) =>
          (kind === 'rating' || kind === 'feedback') &&
          ['synced', 'missing'].includes(state),
      );
      const rating = result.settled.some(({ kind }) => kind === 'rating');
      job.refresh ||= changed || rating;
      job.fullRefresh ||= rating || result.settled.some(
        ({ kind, state }) => kind === 'feedback' && state === 'missing',
      );
      job.refreshWave ||= changed;
      if (
        job.refresh &&
        !job.requested &&
        Date.now() >= job.refreshDueAt &&
        !(dueAt != null && dueAt <= Date.now())
      ) {
        const refreshWave = job.refreshWave;
        const fullRefresh = job.fullRefresh;
        job.refresh = false;
        job.refreshWave = false;
        job.fullRefresh = false;
        try {
          snapshot = await refreshRatings(job, !fullRefresh);
          job.refreshFailures = 0;
          job.refreshDueAt = 0;
          if (refreshWave)
            notify(job, {
              type: 'interactions-drained',
              settled: result.settled,
              unchangedPlayback: snapshot?.unchangedPlayback,
            });
        } catch (error) {
          job.refresh = true;
          job.fullRefresh ||= fullRefresh;
          job.refreshWave ||= refreshWave;
          job.refreshDueAt =
            Date.now() +
            Math.min(300000, RETRY_REFRESH_MS * 2 ** job.refreshFailures);
          if (current(job) && job.refreshFailures === 0)
            console.warn('[Outbox] Could not refresh ratings:', error.message);
          job.refreshFailures = Math.min(job.refreshFailures + 1, 6);
        }
      }
    } while (job.requested && current(job) && online());
  } catch (error) {
    if (current(job)) console.warn('[Outbox] Could not drain:', error.message);
    dueAt = Date.now() + RETRY_REFRESH_MS;
  } finally {
    job.draining = false;
  }
  if (job.refresh)
    dueAt = Math.min(
      dueAt ?? Infinity,
      job.refreshDueAt || Date.now() + RETRY_REFRESH_MS,
    );
  if (dueAt != null) schedule(job, dueAt);
  if (!job.refresh && current(job)) return snapshot;
}

function drain(job) {
  if (!current(job) || !online()) return Promise.resolve();
  if (job.drainPromise) return job.drainPromise;
  const promise = drainAttempt(job);
  job.drainPromise = promise;
  promise.finally(() => {
    if (job.drainPromise === promise) job.drainPromise = null;
  });
  return promise;
}

// Wait for one bounded drain attempt, including any work already in flight.
export async function waitForOutboxDrain(session) {
  const job = run;
  if (!job || job.session !== session || !current(job) || !online()) return;
  if (!job.drainPromise) requestDrain(job);
  return job.drainPromise;
}

function requestDrain(job, refresh = false) {
  if (!job || !current(job)) return;
  job.requested = true;
  job.refresh ||= refresh;
  job.fullRefresh ||= refresh;
  job.refreshWave ||= refresh;
  if (refresh) job.refreshDueAt = 0;
  clearTimeout(job.timer);
  void drain(job);
}

export function startOutboxSync() {
  stopSync?.();
  function close() {
    if (!run) return;
    clearTimeout(run.timer);
    run.controller.abort();
    outbox.cancelDrain(run.session);
    run = null;
  }
  function open(session) {
    if (!session || run?.session === session) return;
    close();
    const job = {
      session,
      controller: new AbortController(),
      refreshDueAt: 0,
      refreshFailures: 0,
    };
    run = job;
    Promise.all([getRatingOverlay(session), outbox.readRatingSnapshot(session)])
      .then(([overlay, snapshot]) => {
        if (!job.hasRefreshed)
          notify(job, { type: 'rating-overlay', overlay, snapshot });
      })
      .catch((error) => {
        if (current(job))
          console.warn('[Outbox] Could not load ratings:', error.message);
      });
    requestDrain(job, true);
  }
  const unsubSession = subscribeOfflineIndex(({ type, session }) => {
    if (type === 'closed' && run?.session === session) close();
    if (type === 'opened') open(session);
  });
  let connected = online();
  const unsubNetwork = subscribeNetworkPolicy((policy) => {
    const reconnect = !connected;
    connected = policy?.isConnected !== false;
    if (connected) requestDrain(run, reconnect || Boolean(run?.refresh));
    else if (run) clearTimeout(run.timer);
  });
  const appState = AppState.addEventListener('change', (state) => {
    if (state === 'active') requestDrain(run, true);
  });
  function stop() {
    if (stopSync !== stop) return;
    stopSync = null;
    unsubSession();
    unsubNetwork();
    appState.remove();
    close();
  }
  stopSync = stop;
  open(getOfflineSession());
  return stop;
}

export async function setLocalRating(session, track, rating) {
  const dto = displayTrack(track);
  if (!dto) throw new Error('Invalid offline rating track');
  const trackId = String(dto.id);
  const result = await outbox.setRating(session, trackId, rating, dto);
  if (isOfflineSessionCurrent(session))
    notifyOfflineIndex({
      type: 'rating',
      session,
      entry: { ...result, trackId, track: dto },
    });
  requestDrain(run);
  return result;
}

export async function recordStarted(session, play) {
  await outbox.recordStarted(session, play);
  requestDrain(run);
}

export async function recordOutcome(session, play) {
  await outbox.recordOutcome(session, play);
  requestDrain(run);
}
