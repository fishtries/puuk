import { bindJson, prepareCollection } from '../collectionSnapshot';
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
  enqueueBackgroundDownloads,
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

// Return one ordered JSON array through the native bridge, including for
// a repair of the entire library. Thousands of small row objects are slow
// to construct synchronously inside the collection transaction.
function readReasonIds(db, query, ...args) {
  const row = db.getFirstSync(
    `SELECT json_group_array(track_id) AS ids FROM (${query} ORDER BY track_id)`,
    ...args,
  );
  return JSON.parse(row.ids);
}

function reasonTrackIds(db, owner, kind, id, trackIds) {
  if (trackIds?.length === 0) return [];
  // IN preserves the unique, sorted result even for repeated request IDs.
  const filter = trackIds ? 'AND track_id IN (SELECT value FROM json_each(CAST(? AS TEXT)))' : '';
  return readReasonIds(
    db, `SELECT track_id FROM retention_reason WHERE owner=? AND kind=? AND id=? ${filter}`,
    owner, kind, id, ...(trackIds ? [bindJson(JSON.stringify(trackIds.map(String)))] : []),
  );
}

function reconcile(session, db, owner, ids, files, retained) {
  return batchBackgroundDownloads(
    () => withMediaKeyReader(read => reconcileTracks(session, db, owner, ids, read, files, retained)),
    retained?.includeExcluded ? { requestedBy: session } : undefined,
  );
}

// Only budget cleanup can remove a reason outside the serial queue.
let cleanupRevision = 0;
const REASON_READ_SIZE = 64;

function readReasons(db, owner, ids, retained) {
  // When this collection sorts first, a shared track cannot have a higher
  // priority reason. Its exact saved JSON is available until a cleanup.
  if (retained) {
    retained.first ??= !db.getFirstSync(
      'SELECT 1 FROM retention_reason WHERE owner=? AND (kind,id)<(?,?) LIMIT 1',
      owner, retained.kind, retained.id,
    );
    if (retained.first && ids.every(id => retained.byId.has(id))) {
      return new Map(ids.map(id => [id, {
        kind: retained.kind, id: retained.id, track: retained.byId.get(id),
      }]));
    }
  }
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

function usableFiles(session, files) {
  return files && (!files.session || files.session === session) && (!files.current || files.current());
}

function watchedMiss(files, id) {
  return files.watched.has(id) && !files.checking?.has(id) &&
    !files.dirty.has(id) && !files.rows.has(id);
}

// Only group consecutive misses inside the current reason window. A removal,
// an uncertain file or a malformed row must keep its place in the original
// sequence of scheduler actions.
function pendingEntries(files, all, start, end, reasons) {
  const entries = [];
  for (let i = start; i < end; i++) {
    const id = all[i];
    const reason = reasons.get(id);
    if (!reason?.track || !watchedMiss(files, id)) break;
    let track;
    try {
      track = JSON.parse(reason.track);
    } catch {
      break;
    }
    if (!track || typeof track !== 'object' || idOf(track) !== id) break;
    entries.push({ track, reason: `${reason.kind}:${reason.id}` });
  }
  return entries;
}

async function reconcileTracks(session, db, owner, ids, readMediaKey, files, retained) {
  // Most operations below resume as microtasks around synchronous SQLite/file reads.
  // Give queued touches a turn while restoring a large library.
  const committedRevision = cleanupRevision;
  // A large synchronous commit may already have used this JS turn. Let
  // touches through before the file checks. A cleanup while yielding must
  // still invalidate the hints from that commit.
  if (retained && retained.byId.size >= REASON_WRITE_SIZE) {
    await new Promise(resolve => setTimeout(resolve, 0));
    if (!isOfflineSessionCurrent(session)) return;
  }
  const excluded = await excludedDownloads(session);
  const all = Array.isArray(ids) ? ids : [...ids];
  if (!usableFiles(session, files)) files = null;
  if (files) {
    // The remote snapshots, local overlay and final repair pass can overlap.
    // A watched miss is also usable until this refresh ends. A publish, restore
    // or version change invalidates it even while a native check is in flight.
    const watchMisses = files.session === session && files.current;
    const check = all.filter(id => !excluded.has(id) &&
      (files.dirty.has(id) || (!files.rows.has(id) &&
        (!watchMisses || !files.watched.has(id) || files.checking?.has(id)))));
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
        const batch = { current: files.current, rows: new Map(), dirty: new Set(), includeVersion: true };
        await readPlayableIds(session, check, batch);
        if (!files.current || files.current()) {
          for (const [id, row] of batch.rows) files.rows.set(id, row);
        }
      } catch {
        // Partial results prove neither presence nor absence. Use the normal
        // per-track checks below and let the next pass retry this batch.
        for (const id of check) files.dirty.add(id);
      } finally {
        files.checking = null;
      }
    }
  }
  let reasons, revision, end = 0, singleUntil = 0;
  let sliceStarted = Date.now();
  for (let i = 0; i < all.length; i++) {
    const id = all[i];
    if (Date.now() - sliceStarted >= 6) {
      await new Promise(resolve => setTimeout(resolve, 0));
      sliceStarted = Date.now();
    }
    if (!isOfflineSessionCurrent(session)) return;
    if (excluded.has(id)) continue;
    // A selected track has at least one reason from the transaction above.
    // A removed track still needs the full lookup, even if its file is ready.
    const clean = files && !files.dirty.has(id) && (!files.current || files.current());
    const ready = clean && files.rows.has(id);
    const saved = committedRevision === cleanupRevision ? retained : null;
    if (ready && saved?.byId.has(id)) continue;
    if (i >= end || revision !== cleanupRevision) {
      end = Math.min(i + REASON_READ_SIZE, all.length);
      const ids = all.slice(i, end).filter(key => !excluded.has(key));
      reasons = readReasons(db, owner, ids, files?.session === session ? saved : null);
      revision = cleanupRevision;
    }
    const reason = reasons.get(id);
    if (reason) {
      if (ready) continue;
      const missing = clean && files.session === session && files.current && watchedMiss(files, id);
      if (missing && i >= singleUntil && i + 1 < end) {
        const entries = pendingEntries(files, all, i, end, reasons);
        if (entries.length > 1) {
          const batch = all.slice(i, i + entries.length);
          const eligible = () => revision === cleanupRevision &&
            isOfflineSessionCurrent(session) && files.current() && batch.every(key => watchedMiss(files, key));
          if (await enqueueBackgroundDownloads(session, entries, eligible)) {
            i += entries.length - 1;
          } else {
            // No entry was committed. Recheck the first one as well, since
            // the scheduler may have waited behind a publication or cleanup.
            singleUntil = i + entries.length;
            i--;
          }
          continue;
        }
      }
      if (missing || !(await readMediaKey(session, id))) {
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

// jsonb_each avoids converting each object back to text just to read its
// ID. Older SQLite builds still use json_each. Keep persisted track JSON
// as TEXT in both cases and probe once per open connection.
const supportsBinary = new WeakMap();
function canReadBinary(db) {
  if (!supportsBinary.has(db)) {
    try {
      supportsBinary.set(db, db.getFirstSync("SELECT json(value) AS doc FROM jsonb_each('[{}]')").doc === '{}');
    } catch {
      supportsBinary.set(db, false);
    }
  }
  return supportsBinary.get(db);
}

function writeReasons(db, owner, kind, id, tracks, includeExcluded, fromSnapshot) {
  // A large, exact display snapshot with unique string IDs can stay in
  // SQLite. Overlays, duplicate occurrences and key conversions use the
  // canonical per-ID map below so that the last metadata always wins.
  if (fromSnapshot && !includeExcluded && tracks.size >= REASON_WRITE_SIZE) {
    const binary = canReadBinary(db);
    db.runSync(
      `INSERT INTO retention_reason (owner, track_id, kind, id, track)
       SELECT c.owner, json_extract(item.value,'$.id'), c.kind, c.id, ${binary ? 'json(item.value)' : 'item.value'}
       FROM collection c, ${binary ? 'jsonb_each' : 'json_each'}(c.tracks) item
       WHERE c.owner=? AND c.kind=? AND c.id=?
       ON CONFLICT(owner, track_id, kind, id) DO UPDATE SET track=excluded.track
       WHERE retention_reason.track IS NOT excluded.track`,
      owner, kind, id,
    );
    return;
  }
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
      owner, kind, id, ...batch.flatMap(trackId => [trackId, tracks.get(trackId)]),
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
    savedSnapshot,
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
    if (!isOfflineSessionCurrent(session) || !guard()) return false;
    // Only reuse display JSON from this exact save. The DB revision and
    // activation are checked again below, even when preparation is skipped.
    const reuse = savedSnapshot && savedSnapshot.session === session && savedSnapshot.key === key &&
      savedSnapshot.updatedAt === expectedUpdatedAt && savedSnapshot.tracks === tracks &&
      tracks === snapshotTracks && selected && !includeExcluded && !replaceSnapshot && !initializeSnapshot;
    const prepared = reuse ? savedSnapshot : await prepareCollection(tracks, snapshotTracks, {
      normalize: displayTrack,
      current: () => isOfflineSessionCurrent(session) && guard(),
      selected,
      writeSnapshot: replaceSnapshot || initializeSnapshot,
    });
    if (!prepared) return false;
    if (reuse && tracks.length >= REASON_WRITE_SIZE)
      await new Promise(resolve => setTimeout(resolve, 0));
    const { byId, snapshot } = prepared;
    // A yield during preparation can allow logout or a newer snapshot to win.
    // Check the activation, revision and caller's guard after the last await.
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
    const bound = snapshotChanged && bindJson(snapshot);
    let affected;
    measureTabTraceSync('collections.write-snapshot-and-reasons', () => db.withTransactionSync(() => {
      const old = reasonTrackIds(db, owner, kind, id);
      if (snapshotChanged)
        db.runSync(
          'INSERT OR REPLACE INTO collection VALUES (?, ?, ?, ?, CAST(? AS TEXT), ?)',
          owner,
          kind,
          id,
          title || '',
          bound,
          nextCollectionRevision(db, owner, kind, id),
        );
      // On first save the ordered keys already contain each track once.
      if (!old.length) affected = [...byId.keys()];
      else {
        affected = new Set(old);
        for (const trackId of byId.keys()) affected.add(trackId);
      }
      removeReasons(db, owner, kind, id, old, selected ? byId : null);
      if (selected) {
        db.runSync(
          'INSERT OR IGNORE INTO saved_collection VALUES (?, ?, ?)',
          owner,
          kind,
          id,
        );
        writeReasons(db, owner, kind, id, byId, includeExcluded,
          (snapshotChanged || reuse) && prepared.uniqueSnapshot);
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
    // Only an explicit album or playlist download restores excluded tracks.
    const retained = selected ? { byId, kind, id, includeExcluded } : null;
    await reconcile(session, db, owner, affected, files, retained);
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

export async function listReasonTracks(session, reason, trackIds) {
  const db = await database(session);
  if (!db) return [];
  return reasonTrackIds(db, ownerKey(session.owner), ...identity(reason), trackIds);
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
export async function collectionProgress(session, tracks, files) {
  const ids = tracks.map(idOf);
  const ready = await readCollectionPlayableIds(session, ids, files);
  if (files && !files.current()) return { ready: 0, total: 0, tracks: [] };
  // Verification can requeue a lost file. Read the current scheduler state
  // afterwards, and only for rows that did not pass the file check.
  const jobStates = await readDownloadStates(session, ids.filter(id => !ready.has(id)));
  const states = ids.map(trackId => {
    if (ready.has(trackId)) return { trackId, state: 'ready' };
    // A previously completed job may refer to an older desired version.
    const state = jobStates.get(trackId);
    return { trackId, state: state && state !== 'ready' ? state : 'queued' };
  });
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
    const ids = readReasonIds(db, 'SELECT DISTINCT track_id FROM retention_reason WHERE owner=?', owner);
    // Removed tracks were handled by saveOfflineCollection. Every ID here
    // still has a reason and only needs a readiness/repair check.
    const remaining = usableFiles(session, files)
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
