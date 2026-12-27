import { nextCollectionRevision } from '../collectionRevision';
import { notePlayableChange } from '../playableFiles';
import { measureTabTraceSync } from '../../shared/diagnostics/tabTrace';
import { getTrackId } from '../../shared/domain/trackAdapter';
import {
  displayTrack,
  excludedDownloads,
  isOfflineSessionCurrent,
  readCollectionHeader,
  withMediaKeyReader,
  readCollectionPlayableIds,
  readPlayableIds,
  readDownloadStates,
  cancellableDownloadJobId,
  cleanupUnretainedMedia,
  retryMediaCleanup,
} from '..';
import { ownerKey, notifyOfflineIndex } from '../session';
import { offlineDatabase } from '../storage';
import { retainedCollections } from '../schema';
import {
  batchBackgroundDownloads,
  enqueueBackgroundDownload,
  cancelBackgroundDownload,
} from '../downloads/runtime';

// One queue serializes reason changes and their scheduler side effects in this process.
let tail = Promise.resolve();
const serial = (work) => {
  const result = tail.then(work, work);
  tail = result.catch(() => {});
  return result;
};
const identity = (key) => [String(key.kind), String(key.collectionId)];
async function database(session) {
  if (!isOfflineSessionCurrent(session)) return null;
  const db = await offlineDatabase();
  if (!isOfflineSessionCurrent(session)) return null;
  retainedCollections.ensure(db);
  const active = db.getFirstSync('SELECT * FROM activation WHERE singleton=1');
  return active?.owner === ownerKey(session.owner) &&
    active.activation_id === session.activationId
    ? db
    : null;
}
const idOf = (track) => {
  const id = getTrackId(track);
  return id == null ? null : String(id);
};

function reasonTrackIds(db, owner, kind, id) {
  return db.getAllSync(
    'SELECT track_id FROM retention_reason WHERE owner=? AND kind=? AND id=? ORDER BY track_id',
    owner, kind, id,
  ).map(row => row.track_id);
}

function reconcile(session, db, owner, ids, files) {
  return batchBackgroundDownloads(() =>
    withMediaKeyReader(read => reconcileTracks(session, db, owner, ids, read, files)),
  );
}

// Only budget cleanup can remove a reason outside the serial queue.
let cleanupRevision = 0;
const REASON_READ_SIZE = 64;

function readReasons(db, owner, ids) {
  // Keep the first reason in primary-key order, without loading every copy
  // of a track shared by multiple playlists.
  const rows = ids.length === 1
    ? db.getAllSync(
      'SELECT * FROM retention_reason WHERE owner=? AND track_id=? ORDER BY kind, id LIMIT 1',
      owner, ids[0],
    )
    : db.getAllSync(
      `WITH requested(track_id) AS (VALUES ${ids.map(() => '(?)').join(',')})
       SELECT r.track_id, r.kind, r.id, r.track FROM requested
       JOIN retention_reason r ON r.rowid=(
         SELECT rowid FROM retention_reason WHERE owner=? AND track_id=requested.track_id
         ORDER BY kind, id LIMIT 1
       )`,
      ...ids, owner,
    );
  return new Map(rows.map(row => [row.track_id, row]));
}

async function reconcileTracks(session, db, owner, ids, readMediaKey, files) {
  // Most operations below resume as microtasks around synchronous SQLite/file reads.
  // Give queued touches a turn while restoring a large library.
  const excluded = await excludedDownloads(session);
  const all = Array.isArray(ids) ? ids : [...ids];
  if (files) {
    // The remote snapshots, local overlay and final repair pass can overlap.
    // Only reuse verified paths for this one refresh, never across activations.
    const check = all.filter(id => !excluded.has(id) &&
      (!files.rows.has(id) || files.dirty.has(id)));
    if (check.length) {
      for (const id of check) {
        files.watched.add(id);
        files.rows.delete(id);
        files.dirty.delete(id);
      }
      files.checking = new Set(check);
      try {
        // readPlayableIds clears the supplied batch. Keep previously checked
        // collections and concurrent invalidations in the outer watcher.
        const batch = { current: files.current, rows: new Map(), dirty: new Set() };
        await readPlayableIds(session, check, batch);
        for (const [id, row] of batch.rows) files.rows.set(id, row);
      } finally {
        files.checking = null;
      }
    }
  }
  let reasons, revision, end = 0;
  let sliceStarted = Date.now();
  for (let i = 0; i < all.length; i++) {
    const id = all[i];
    if (Date.now() - sliceStarted >= 6) {
      await new Promise(resolve => setTimeout(resolve, 0));
      sliceStarted = Date.now();
    }
    if (!isOfflineSessionCurrent(session)) return;
    if (excluded.has(id)) continue;
    if (i >= end || revision !== cleanupRevision) {
      end = i + REASON_READ_SIZE;
      reasons = readReasons(db, owner, all.slice(i, end).filter(key => !excluded.has(key)));
      revision = cleanupRevision;
    }
    const reason = reasons.get(id);
    if (reason) {
      if (files?.rows.has(id) && !files.dirty.has(id)) continue;
      if (!(await readMediaKey(session, id))) {
        await enqueueBackgroundDownload(
          session,
          reason.track ? JSON.parse(reason.track) : id,
          `${reason.kind}:${reason.id}`,
        );
      }
    } else {
      const jobId = await cancellableDownloadJobId(session, id);
      if (jobId && isOfflineSessionCurrent(session))
        await cancelBackgroundDownload(session, jobId);
      if (isOfflineSessionCurrent(session))
        await cleanupUnretainedMedia(session, id);
    }
  }
}

// The favorites overlay can return the same entries in a new array.
function sameTracks(tracks, snapshot) {
  if (tracks === snapshot) return true;
  if (tracks.length !== snapshot.length) return false;
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i] == null || tracks[i] !== snapshot[i]) return false;
  }
  return true;
}

// Two parameters per track, plus the shared collection key, stay below 999.
const REASON_WRITE_SIZE = 256;

function removeReasons(db, owner, kind, id, previous, retained) {
  if (!previous.length) return;
  const removed = retained ? previous.filter(trackId => !retained.has(trackId)) : previous;
  if (removed.length === previous.length) {
    db.runSync('DELETE FROM retention_reason WHERE owner=? AND kind=? AND id=?', owner, kind, id);
    return;
  }
  for (let i = 0; i < removed.length; i += REASON_WRITE_SIZE) {
    const batch = removed.slice(i, i + REASON_WRITE_SIZE);
    db.runSync(
      `DELETE FROM retention_reason WHERE owner=? AND kind=? AND id=?
       AND track_id IN (${batch.map(() => '?').join(',')})`,
      owner, kind, id, ...batch,
    );
  }
}

function restoreExcluded(db, owner, batch) {
  const rows = db.getAllSync(
    `DELETE FROM download_exclusion WHERE owner=?
     AND track_id IN (${batch.map(() => '?').join(',')}) RETURNING track_id`,
    owner, ...batch,
  );
  if (!rows.length) return;
  // RETURNING does not guarantee input order.
  const restored = new Set(rows.map(row => row.track_id));
  for (const trackId of batch) if (restored.has(trackId)) notePlayableChange(trackId);
}

function writeReasons(db, owner, kind, id, tracks, includeExcluded) {
  const ids = [...tracks.keys()];
  if (includeExcluded) {
    for (let i = 0; i < ids.length; i += REASON_WRITE_SIZE)
      restoreExcluded(db, owner, ids.slice(i, i + REASON_WRITE_SIZE));
  }
  for (let i = 0; i < ids.length; i += REASON_WRITE_SIZE) {
    const batch = ids.slice(i, i + REASON_WRITE_SIZE);
    db.runSync(
      `INSERT INTO retention_reason (owner, track_id, kind, id, track)
       SELECT ?, column1, ?, ?, column2 FROM (VALUES ${batch.map(() => '(?,?)').join(',')}) WHERE true
       ON CONFLICT(owner, track_id, kind, id) DO UPDATE SET track=excluded.track
       WHERE retention_reason.track IS NOT excluded.track`,
      owner, kind, id, ...batch.flatMap(trackId => [trackId, JSON.stringify(tracks.get(trackId))]),
    );
  }
}

// The caller supplies only a complete successful response. Duplicates remain in the snapshot,
// while retention is deduplicated by track ID.
export function saveOfflineCollection(
  session,
  key,
  { title, tracks },
  {
    selected = true,
    includeExcluded = false,
    snapshotTracks = tracks,
    expectedUpdatedAt,
    replaceSnapshot = expectedUpdatedAt === undefined,
    initializeSnapshot = false,
    requireSaved = false,
    guard = () => true,
    files,
  } = {},
) {
  return serial(async () => {
    if (!Array.isArray(tracks) || !Array.isArray(snapshotTracks)) return false;
    const normalized = tracks.map(displayTrack);
    const snapshot = sameTracks(tracks, snapshotTracks) ? normalized : snapshotTracks.map(displayTrack);
    if (normalized.some((t) => !t) || (snapshot !== normalized && snapshot.some((t) => !t))) return false;
    const db = await database(session);
    if (!db) return false;
    const owner = ownerKey(session.owner),
      [kind, id] = identity(key);
    if (expectedUpdatedAt !== undefined) {
      const current = db.getFirstSync(
        'SELECT updated_at FROM collection WHERE owner=? AND kind=? AND id=?',
        owner,
        kind,
        id,
      );
      if ((current?.updated_at ?? null) !== expectedUpdatedAt) return false;
    }
    if (!guard() || !isOfflineSessionCurrent(session)) return false;
    if (
      requireSaved &&
      !db.getFirstSync(
        'SELECT 1 FROM saved_collection WHERE owner=? AND kind=? AND id=?',
        owner,
        kind,
        id,
      )
    )
      return false;
    const snapshotChanged = replaceSnapshot || (initializeSnapshot && !db.getFirstSync(
      'SELECT 1 FROM collection WHERE owner=? AND kind=? AND id=?',
      owner,
      kind,
      id,
    ));
    let affected;
    measureTabTraceSync('collections.write-snapshot-and-reasons', () => db.withTransactionSync(() => {
      const old = reasonTrackIds(db, owner, kind, id);
      if (snapshotChanged)
        db.runSync(
          'INSERT OR REPLACE INTO collection VALUES (?, ?, ?, ?, ?, ?)',
          owner,
          kind,
          id,
          title || '',
          JSON.stringify(snapshot),
          nextCollectionRevision(db, owner, kind, id),
        );
      // The first occurrence determines scheduling order and the last supplies
      // display data. Only keep serialized JSON for the current batch.
      const byId = new Map();
      affected = new Set(old);
      for (const track of normalized) {
        const trackId = idOf(track);
        affected.add(trackId);
        if (!selected) continue;
        // A malformed duplicate must still abort the entire write.
        if (byId.has(trackId)) JSON.stringify(byId.get(trackId));
        byId.set(trackId, track);
      }
      removeReasons(db, owner, kind, id, old, selected ? byId : null);
      if (selected) {
        db.runSync(
          'INSERT OR IGNORE INTO saved_collection VALUES (?, ?, ?)',
          owner,
          kind,
          id,
        );
        writeReasons(db, owner, kind, id, byId, includeExcluded);
      } else
        db.runSync(
          'DELETE FROM saved_collection WHERE owner=? AND kind=? AND id=?',
          owner,
          kind,
          id,
        );
    }));
    notifyOfflineIndex({
      type: 'collection',
      session,
      kind,
      collectionId: id,
      snapshotChanged,
    });
    await reconcile(session, db, owner, affected, files);
    return isOfflineSessionCurrent(session);
  });
}

export function removeOfflineCollection(session, key) {
  return serial(async () => {
    const db = await database(session);
    if (!db) return false;
    const owner = ownerKey(session.owner),
      [kind, id] = identity(key);
    const old = reasonTrackIds(db, owner, kind, id);
    db.withTransactionSync(() => {
      db.runSync(
        'DELETE FROM retention_reason WHERE owner=? AND kind=? AND id=?',
        owner,
        kind,
        id,
      );
      db.runSync(
        'DELETE FROM saved_collection WHERE owner=? AND kind=? AND id=?',
        owner,
        kind,
        id,
      );
      db.runSync(
        'DELETE FROM collection WHERE owner=? AND kind=? AND id=?',
        owner,
        kind,
        id,
      );
    });
    notifyOfflineIndex({ type: 'collection', session, kind, collectionId: id });
    await reconcile(session, db, owner, new Set(old));
    return isOfflineSessionCurrent(session);
  });
}

export async function refreshSavedCollection(session, key, collection) {
  const snapshot = await readCollectionHeader(session, key);
  if (!snapshot) return false;
  return saveOfflineCollection(session, key, collection, {
    requireSaved: true,
    replaceSnapshot: true,
    expectedUpdatedAt: snapshot.updatedAt,
  });
}

export function setRetentionReason(session, track, reason, enabled) {
  return serial(async () => {
    const db = await database(session),
      trackId = idOf(track);
    if (!db || trackId == null) return false;
    const owner = ownerKey(session.owner),
      [kind, id] = identity(reason);
    if (enabled)
      db.runSync(
        'INSERT OR REPLACE INTO retention_reason VALUES (?, ?, ?, ?, ?)',
        owner,
        trackId,
        kind,
        id,
        JSON.stringify(displayTrack(track)),
      );
    else
      db.runSync(
        'DELETE FROM retention_reason WHERE owner=? AND track_id=? AND kind=? AND id=?',
        owner,
        trackId,
        kind,
        id,
      );
    await reconcile(session, db, owner, [trackId]);
    return isOfflineSessionCurrent(session);
  });
}

// Budget admission can run inside the download scheduler. Commit the reason
// without waiting on that scheduler's mutation queue.
export async function releaseRetentionForCleanup(session, trackId, reason) {
  const db = await database(session);
  if (!db) return false;
  const result = db.runSync('DELETE FROM retention_reason WHERE owner=? AND track_id=? AND kind=? AND id=?',
    ownerKey(session.owner), String(trackId), ...identity(reason));
  if (result.changes) cleanupRevision++;
  return true;
}

export async function listReasonTracks(session, reason) {
  const db = await database(session);
  if (!db) return [];
  return reasonTrackIds(db, ownerKey(session.owner), ...identity(reason));
}

export async function listRetentionReasons(session, trackId) {
  const db = await database(session);
  if (!db) return [];
  return db
    .getAllSync(
      'SELECT kind, id FROM retention_reason WHERE owner=? AND track_id=? ORDER BY kind, id',
      ownerKey(session.owner),
      String(trackId),
    )
    .map((r) => ({ kind: r.kind, collectionId: r.id }));
}
export async function isCollectionSaved(session, key) {
  const db = await database(session);
  if (!db) return false;
  return !!db.getFirstSync(
    'SELECT 1 FROM saved_collection WHERE owner=? AND kind=? AND id=?',
    ownerKey(session.owner),
    ...identity(key),
  );
}
export async function collectionProgress(session, tracks) {
  const ids = tracks.map(idOf);
  const [jobStates, ready] = await Promise.all([
    readDownloadStates(session, ids), readCollectionPlayableIds(session, ids),
  ]);
  const states = ids.map(trackId => ({
    trackId,
    state: ready.has(trackId) ? 'ready' : jobStates.get(trackId) || 'queued',
  }));
  return {
    total: states.length,
    ready: states.filter((item) => item.state === 'ready').length,
    tracks: states,
  };
}
export function reconcileRetention(session, { files, trackId } = {}) {
  return serial(async () => {
    const db = await database(session);
    if (!db) return false;
    const owner = ownerKey(session.owner);
    if (trackId != null) {
      await reconcile(session, db, owner, [String(trackId)]);
      return isOfflineSessionCurrent(session);
    }
    await retryMediaCleanup(session);
    if (!isOfflineSessionCurrent(session)) return false;
    const ids = db
      .getAllSync(
        'SELECT DISTINCT track_id FROM retention_reason WHERE owner=? ORDER BY track_id',
        owner,
      )
      .map((r) => r.track_id);
    // Removed tracks were handled by saveOfflineCollection. Every ID here
    // still has a reason and only needs a readiness/repair check.
    const remaining = files
      ? ids.filter(id => !files.rows.has(id) || files.dirty.has(id))
      : ids;
    if (remaining.length) await reconcile(session, db, owner, remaining, files);
    return isOfflineSessionCurrent(session);
  });
}

export async function listSavedCollections(session) {
  const db = await database(session);
  if (!db) return [];
  return db
    .getAllSync(
      'SELECT kind, id FROM saved_collection WHERE owner=? ORDER BY kind, id',
      ownerKey(session.owner),
    )
    .map((row) => ({ kind: row.kind, collectionId: row.id }));
}
