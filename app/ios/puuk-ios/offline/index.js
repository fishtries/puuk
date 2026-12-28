import {
  hasActiveMediaTransfer, hasCacheReservation, noteOfflineMediaMove, withStorageAdmission,
} from './budget';
import { offlineCoverFile } from './artworkFiles';
import { nextCollectionRevision } from './collectionRevision';
import { bindJson, prepareCollection } from './collectionSnapshot';
import { getTrackId } from '../shared/domain/trackAdapter';
import { measureTabTraceSync } from '../shared/diagnostics/tabTrace';
import { getOfflineRootUri, offlineDatabase, offlineFile } from './storage';
import { needsScheduleRead, retainedCollections, scheduledJob, versionRevisions } from './schema';
import {
  MEDIA_BATCH_SIZE, mediaFileChecker, notePlayableChange, recheckPlayableFiles, watchPlayableFiles,
} from './playableFiles';
import {
  createOfflineId,
  getOfflineSession as getCurrentSession,
  isOfflineSessionCurrent,
  notifyOfflineIndex,
  ownerKey,
} from './session';

export { getOfflineRootUri, watchPlayableFiles };
export {
  getOfflineSession,
  isOfflineSessionCurrent,
  openOfflineSession,
  subscribeOfflineIndex,
} from './session';

export const LAST_PLAYED_COLLECTION = Object.freeze({
  kind: 'internal',
  collectionId: 'last-played',
});
export const FAVORITES_COLLECTION = Object.freeze({
  kind: 'favorites',
  collectionId: 'favorites',
});

const SHA256 = /^[a-f0-9]{64}$/;
const MAX_OBJECT_BYTES = 1024 * 1024 * 1024;
const leases = new Map();
const foregroundOperations = new Set();

async function withOfflineIndex(session, fallback, action) {
  if (!isOfflineSessionCurrent(session)) return fallback;
  const db = await offlineDatabase();
  return isOfflineSessionCurrent(session)
    ? action(db, ownerKey(session.owner))
    : fallback;
}

// A second file may change while a native size check is outstanding.
function notifyTrackChange(event) {
  notePlayableChange(event.mediaKey?.trackId ?? event.trackId);
  notifyOfflineIndex(event);
}

const keyMatches = (session, key) =>
  session &&
  key?.owner &&
  ownerKey(session.owner) === ownerKey(key.owner) &&
  SHA256.test(key.contentVersion);
const mediaKey = (session, trackId, contentVersion) => ({
  owner: session.owner,
  trackId,
  contentVersion,
});

// Catalog DTOs can contain permission URLs. Store display data only.
export function displayTrack(track) {
  const id = getTrackId(track);
  if (id === null) return null;
  const {
    title,
    artist,
    artists,
    artist_id,
    album,
    album_id,
    album_artists,
    duration,
    cover_color,
    loudness_status,
    normalization_gain_db,
    explicit,
    playlist_entry_id,
  } = track;
  return {
    id,
    title,
    artist,
    artists,
    artist_id,
    album,
    album_id,
    album_artists,
    duration,
    ...(typeof cover_color === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(cover_color)
      ? { cover_color }
      : {}),
    loudness_status,
    normalization_gain_db,
    explicit,
    ...(Number.isSafeInteger(playlist_entry_id) ? { playlist_entry_id } : {}),
  };
}

// SQLite may accept JSON in a BLOB and iOS may truncate TEXT at a raw NUL.
// Check the stored value before crossing the native boundary in either reader.
const collectionText = "typeof(tracks)='text' AND instr(tracks, char(0))=0";

export function readCollection(session, { kind, collectionId }) {
  return withOfflineIndex(session, null, (db, owner) => measureTabTraceSync('collections.read-snapshot', () => {
    const row = db.getFirstSync(
      `SELECT title, updated_at, CASE WHEN ${collectionText} THEN tracks END AS tracks
       FROM collection WHERE owner=? AND kind=? AND id=?`,
      owner,
      kind,
      String(collectionId),
    );
    if (!row) return row;
    const tracks = JSON.parse(row.tracks);
    if (!Array.isArray(tracks)) throw new SyntaxError('Invalid collection tracks');
    return { title: row.title, tracks, updatedAt: row.updated_at };
  }));
}

// A refresh only needs the title and revision. Validate the snapshot without
// copying every track into JS or treating a damaged collection as missing.
export function readCollectionHeader(session, { kind, collectionId }, expected) {
  return withOfflineIndex(session, null, (db, owner) => {
    if (expected) {
      // This exact JSON was serialized before the write. A different, missing
      // or damaged value requires the regular validating read.
      return db.getFirstAsync(
        `SELECT title, updated_at AS updatedAt FROM collection
         WHERE owner=? AND kind=? AND id=? AND updated_at=? AND tracks=CAST(? AS TEXT)`,
        owner, kind, String(collectionId), expected.updatedAt, expected.snapshot,
      );
    }
    const row = db.getFirstSync(
      `SELECT title, updated_at, CASE WHEN ${collectionText} AND json_valid(tracks)
         THEN json_type(tracks)='array' ELSE 0 END AS valid
       FROM collection WHERE owner=? AND kind=? AND id=?`,
      owner, kind, String(collectionId),
    );
    if (row && !row.valid) throw new SyntaxError('Invalid collection tracks');
    return row && { title: row.title, updatedAt: row.updated_at };
  });
}

export function saveCollection(
  session,
  key,
  { title, tracks },
  { captureRetention = false, guard = () => true, projection } = {},
) {
  return withOfflineIndex(session, false, async (db, owner) => {
    const { kind, collectionId } = key;
    const current = () => isOfflineSessionCurrent(session) && guard();
    if (!current()) return false;
    // The outbox can supply a private sanitized projection of this exact
    // response. Keep the full write, revision and notification on resume.
    const reuse = captureRetention && key === FAVORITES_COLLECTION && projection;
    const prepared = reuse || await prepareCollection(tracks, tracks, {
      normalize: displayTrack,
      current,
    });
    if (!prepared || !current()) return false;
    const snapshot = reuse ? prepared.snapshot : bindJson(prepared.snapshot);
    let updatedAt;
    db.withTransactionSync(() => {
      updatedAt = nextCollectionRevision(db, owner, kind, String(collectionId));
      db.runSync(
        'INSERT OR REPLACE INTO collection VALUES (?, ?, ?, ?, CAST(? AS TEXT), ?)',
        owner, kind, String(collectionId), title, snapshot, updatedAt,
      );
    });
    notifyOfflineIndex({
      type: 'collection', session, kind, collectionId,
      ...(captureRetention && key === FAVORITES_COLLECTION && { ratingsPending: true }),
    });
    // Only the drain serving this refresh holds the pre-serialized reasons.
    return captureRetention ? { session, key, tracks, updatedAt, ...prepared, snapshot } : true;
  });
}


// A monotonic token fences delayed metadata probes, including an A → B → A change.
function bumpVersionRevision(db, owner, trackId) {
  db.runSync(`INSERT INTO track_version_revision VALUES (?, ?, 1)
    ON CONFLICT(owner,track_id) DO UPDATE SET revision=revision+1`, owner, trackId);
}

function readDesiredVersion(db, owner, id) {
  const row = db.getFirstSync(
    `SELECT v.desired_version AS version, COALESCE(r.revision, 0) AS revision
     FROM track_version v LEFT JOIN track_version_revision r USING (owner, track_id)
     WHERE v.owner=? AND v.track_id=?`,
    owner, id,
  );
  return row?.version ? row : null;
}

export function captureDesiredVersion(session, trackId) {
  return withOfflineIndex(session, null, (db, owner) => {
    versionRevisions.ensure(db);
    return readDesiredVersion(db, owner, String(trackId));
  });
}

export function confirmDesiredVersion(session, trackId, expected, version) {
  if (!SHA256.test(version) || !expected || version === expected.version) return Promise.resolve(false);
  return withOfflineIndex(session, false, (db, owner) => {
    const id = String(trackId);
    let changed = false;
    retainedCollections.ensure(db);
    versionRevisions.ensure(db);
    db.withTransactionSync(() => {
      const current = readDesiredVersion(db, owner, id);
      const retained = db.getFirstSync('SELECT 1 FROM retention_reason WHERE owner=? AND track_id=? LIMIT 1', owner, id);
      if (!retained || !current || current.version !== expected.version || current.revision !== expected.revision) return;
      db.runSync('UPDATE track_version SET desired_version=? WHERE owner=? AND track_id=?', version, owner, id);
      bumpVersionRevision(db, owner, id);
      changed = true;
    });
    if (changed) notifyTrackChange({ type: 'version', session, trackId: id });
    return changed;
  });
}

const exclusion = (db, owner, id) => db.getFirstSync(
  'SELECT cleanup_after FROM download_exclusion WHERE owner=? AND track_id=?', owner, String(id),
);

const cleanupTimers = new WeakMap();
function scheduleDownloadCleanup(session, deadline) {
  const pending = cleanupTimers.get(session);
  if (pending && pending.deadline <= deadline) return;
  if (pending) clearTimeout(pending.timer);
  const timer = setTimeout(() => {
    cleanupTimers.delete(session);
    void retryMediaCleanup(session).catch(() => {});
  }, Math.max(0, deadline - Date.now()));
  cleanupTimers.set(session, { deadline, timer });
}

export function excludedDownloads(session) {
  return withOfflineIndex(session, new Set(), (db, owner) => new Set(db.getAllSync(
    'SELECT track_id FROM download_exclusion WHERE owner=?', owner,
  ).map(row => row.track_id)));
}

export function removeDownloadedTrack(session, trackId) {
  return withOfflineIndex(session, null, (db, owner) => {
    const id = String(trackId);
    if (!findMedia(db, owner, id)) return null;
    // Keep the bytes through the notice so Undo works in airplane mode, too.
    const deadline = Date.now() + 6500;
    db.withTransactionSync(() => {
      db.runSync('INSERT OR REPLACE INTO download_exclusion VALUES (?,?,?)', owner, id, deadline);
      db.runSync('CREATE TABLE IF NOT EXISTS media_cleanup_pending (owner TEXT NOT NULL, track_id TEXT NOT NULL, PRIMARY KEY(owner,track_id))');
      db.runSync('INSERT OR IGNORE INTO media_cleanup_pending VALUES (?,?)', owner, id);
    });
    notifyTrackChange({ type: 'download-excluded', session, trackId: id });
    scheduleDownloadCleanup(session, deadline);
    return () => withOfflineIndex(session, false, (currentDb, currentOwner) => {
      const undone = currentDb.runSync(
        'DELETE FROM download_exclusion WHERE owner=? AND track_id=? AND cleanup_after=?', currentOwner, id, deadline,
      ).changes;
      if (undone) {
        currentDb.runSync('DELETE FROM media_cleanup_pending WHERE owner=? AND track_id=?', currentOwner, id);
        notifyTrackChange({ type: 'download-restored', session, trackId: id });
      }
      return !!undone;
    });
  });
}

// File checks never need the stored track JSON. Read the exclusion in the
// same statement as the file, including for a pinned, older version.
const mediaFields = 'm.track_id, m.owner, m.path, m.version, m.bytes';
const visibleMedia = `NOT EXISTS (
  SELECT 1 FROM download_exclusion e WHERE e.owner=m.owner AND e.track_id=m.track_id
)`;
const currentMedia = `FROM media m LEFT JOIN track_version v USING (owner, track_id)
  WHERE m.owner=? AND m.track_id=? AND ${visibleMedia}
    AND (v.desired_version IS NULL OR m.version=v.desired_version)
  ORDER BY m.verified_at DESC LIMIT 1`;
const mediaLookup = `SELECT ${mediaFields} ${currentMedia}`;
const versionLookup = `SELECT ${mediaFields}, v.desired_version,
  (SELECT revision FROM track_version_revision r WHERE r.owner=m.owner AND r.track_id=m.track_id) AS revision
  ${currentMedia}`;

function findMedia(db, owner, trackId, contentVersion) {
  if (!contentVersion) return db.getFirstSync(mediaLookup, owner, trackId);
  return db.getFirstSync(
    `SELECT ${mediaFields} FROM media m
     WHERE m.owner=? AND m.track_id=? AND m.version=? AND ${visibleMedia}`,
    owner,
    trackId,
    contentVersion,
  );
}

// Reuse the statement for one pass, always binding the current owner and ID.
function prepareMediaLookup(query, schema) {
  let statement;
  function close() {
    const current = statement;
    statement = null;
    current?.finalizeSync();
  }
  function find(db, owner, trackId) {
    try {
      if (!statement) {
        schema?.ensure(db);
        statement = db.prepareSync(query);
      }
      // Consume LIMIT 1 to completion so no cursor spans a network request or yield.
      return statement.executeSync(owner, trackId).getAllSync()[0];
    } catch (error) {
      close();
      throw error;
    }
  }
  return { find, close };
}

// The probe queue closes this reader when it drains.
export function createReadyVersionReader() {
  const { find, close } = prepareMediaLookup(versionLookup, versionRevisions);
  function capture(session, trackId, files) {
    return withOfflineIndex(session, null, (db, owner) => {
      const row = find(db, owner, String(trackId));
      // Only trust the exact path already verified in this refresh. The
      // watcher also invalidates A → B → A replacements and reservations.
      const checked = row && files?.session === session && files.current() &&
        !files.dirty.has(row.track_id) && files.rows.get(row.track_id);
      const verified = checked && checked.path === row.path && checked.bytes === row.bytes &&
        row.desired_version === row.version;
      // Missing files still need cleanup, even without a desired version.
      if ((!verified && !verifiedMedia(db, session, row)) || !row.desired_version) return null;
      return {
        media: mediaKey(session, row.track_id, row.version),
        expected: { version: row.desired_version, revision: row.revision || 0 },
      };
    });
  }
  return { capture, close };
}

function removeMissing(db, session, row, expected) {
  let removed = false;
  db.withTransactionSync(() => {
    // A delayed recording review must not remove a replacement with the same SHA.
    if (expected) {
      const current = readDesiredVersion(db, row.owner, row.track_id);
      if (current?.version !== row.version || current.version !== expected.version ||
          current.revision !== expected.revision) return;
    }
    db.runSync('CREATE TABLE IF NOT EXISTS media_cleanup (path TEXT PRIMARY KEY, owner TEXT NOT NULL)');
    db.runSync('INSERT OR IGNORE INTO media_cleanup VALUES (?,?)', row.path, row.owner);
    db.runSync('DELETE FROM media WHERE path=?', row.path);
    db.runSync(
      `UPDATE job SET state='queued', schedule_state='queued', operation_id=NULL, staging_path=NULL, final_path=NULL, verified=NULL
      WHERE owner=? AND activation_id=? AND track_id=? AND version=? AND state='ready'`,
      row.owner,
      session.activationId,
      row.track_id,
      row.version,
    );
    removed = true;
  });
  if (!removed) return false;
  notifyTrackChange({
    type: 'missing',
    session,
    mediaKey: mediaKey(session, row.track_id, row.version),
  });
  void retryMediaCleanupFiles(session).catch(() => {});
  return true;
}

function matchesFile(file, bytes) {
  return file.exists && file.size === bytes;
}

export function markMissing(session, key, _reason, expected) {
  if (!keyMatches(session, key)) return Promise.resolve(false);
  return withOfflineIndex(session, false, (db, owner) => {
    const row = findMedia(db, owner, String(key.trackId), key.contentVersion);
    if (!row) return false;
    if (expected) versionRevisions.ensure(db);
    return removeMissing(db, session, row, expected);
  });
}

function verifiedMedia(db, session, row) {
  if (!row) return null;
  const file = offlineFile(row.path);
  if (matchesFile(file, row.bytes)) return file;
  removeMissing(db, session, row);
  return null;
}

export function acquirePlayable(session, trackId, contentVersion) {
  return withOfflineIndex(session, null, (db, owner) => {
    const row = findMedia(db, owner, String(trackId), contentVersion);
    const file = verifiedMedia(db, session, row);
    if (!file) return null;
    leases.set(file.uri, (leases.get(file.uri) || 0) + 1);
    let released = false;
    return {
      uri: file.uri,
      mediaKey: mediaKey(session, row.track_id, row.version),
      release() {
        if (released) return;
        released = true;
        const count = leases.get(file.uri);
        if (count === 1) leases.delete(file.uri);
        else leases.set(file.uri, count - 1);
        if (count === 1) void retryMediaCleanup(session).catch(() => {});
      },
    };
  });
}

async function checkedMediaKey(find, session, trackId, contentVersion) {
  const key = await withOfflineIndex(session, null, (db, owner) => {
    const row = find(db, owner, String(trackId), contentVersion);
    return verifiedMedia(db, session, row) ? mediaKey(session, row.track_id, row.version) : null;
  });
  return isOfflineSessionCurrent(session) ? key : null;
}

export function readMediaKey(session, trackId, contentVersion) {
  return checkedMediaKey(findMedia, session, trackId, contentVersion);
}

export async function withMediaKeyReader(work) {
  const { find, close } = prepareMediaLookup(mediaLookup);
  const read = (session, trackId, contentVersion) => contentVersion
    ? readMediaKey(session, trackId, contentVersion)
    : checkedMediaKey(find, session, trackId);
  try {
    return await work(read);
  } finally {
    close();
  }
}

const uniqueTrackIds = ids => new Set(ids.filter(id => id != null).map(String));

function playableRows(db, owner, batch) {
  const rows = db.getAllSync(
    `SELECT ${mediaFields} FROM media m
     LEFT JOIN track_version USING (owner, track_id)
     WHERE m.owner=? AND m.track_id IN (${batch.map(() => '?').join(',')})
       AND ${visibleMedia}
       AND (desired_version IS NULL OR m.version=desired_version)
     ORDER BY m.verified_at DESC`, owner, ...batch,
  );
  const seen = new Set();
  return rows.filter(row => {
    if (seen.has(row.track_id)) return false;
    seen.add(row.track_id);
    return true;
  });
}

// Check only the displayed collection or reserve, yielding between batches on large libraries.
export async function readPlayableIds(session, trackIds, files, { queue = false } = {}) {
  if (files && (!files.current() || !isOfflineSessionCurrent(session))) return new Set();
  files?.rows.clear();
  files?.dirty.clear();
  const ids = uniqueTrackIds(trackIds);
  return files ? readProgressIds(session, ids, files) : readSelectedIds(session, ids, undefined, queue);
}

function rememberFile(files, row) {
  if (!files) return;
  const entry = { track_id: row.track_id, path: row.path, bytes: row.bytes };
  if (files.includeVersion) entry.version = row.version;
  files.rows.set(row.track_id, entry);
}

const queueTime = () => globalThis.performance?.now?.() ?? Date.now();

async function readSelectedIds(session, selected, files, queue = false) {
  const ids = [...selected];
  const ready = new Set();
  const batchSize = 32;
  let sliceStart = queue && ids.length > batchSize ? queueTime() : 0;
  for (let start = 0; start < ids.length; start += batchSize) {
    // Let quick queue reads share a turn. Keep a hard cap if the clock stalls.
    if (start && (!queue || start % (2 * batchSize) === 0 || queueTime() - sliceStart >= 1)) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (queue) sliceStart = queueTime();
    }
    if (!isOfflineSessionCurrent(session) || (files && !files.current())) return new Set();
    const batch = ids.slice(start, start + batchSize);
    await withOfflineIndex(session, null, (db, owner) => {
      if (files && !files.current()) return;
      for (const row of playableRows(db, owner, batch)) {
        if (verifiedMedia(db, session, row)) {
          ready.add(row.track_id);
          rememberFile(files, row);
        }
      }
    });
  }
  return isOfflineSessionCurrent(session) && (!files || files.current()) ? ready : new Set();
}

// A whole library can be thousands of files. Re-read the index and check
// individual files only for uncertain results or concurrent version changes.
export async function readCollectionPlayableIds(session, trackIds, files) {
  if (!files) return readProgressIds(session, uniqueTrackIds(trackIds));
  // A live library keeps only verified file records. Check them all again
  // even when only a playback event prompted the refresh.
  const { dirty, rows } = files;
  if (!files.initialized) {
    await readPlayableIds(session, trackIds, files);
    files.initialized = true;
  } else {
    await recheckPlayableFiles(files, dirty);
  }
  // A native batch can overlap publication, reservation or an undo. Drain
  // only their IDs, without rescanning all the successfully checked paths.
  while (files.current() && dirty.size) {
    const changed = new Set(dirty);
    dirty.clear();
    for (const id of changed) rows.delete(id);
    await readProgressIds(session, changed, files);
  }
  return files.current() ? new Set(rows.keys()) : new Set();
}

async function readProgressIds(session, ids, files) {
  const check = ids.size >= 32 && mediaFileChecker();
  if (!check) return readSelectedIds(session, ids, files);
  const ready = new Set();
  const all = [...ids];
  // Open playlists already queue concurrent changes in the hook. A one-shot
  // library read needs its own watcher until all native batches have returned.
  const watcher = files ?? watchPlayableFiles(session, ids);
  const retry = files ? new Set() : watcher.dirty;
  try {
    for (let start = 0; start < all.length; start += MEDIA_BATCH_SIZE) {
      if (!watcher.current()) return new Set();
      const batch = all.slice(start, start + MEDIA_BATCH_SIZE);
      const rows = await withOfflineIndex(session, null, (db, owner) =>
        watcher.current() ? playableRows(db, owner, batch) : null,
      );
      if (!rows || !watcher.current()) return new Set();
      if (!rows.length) {
        if (start + MEDIA_BATCH_SIZE < all.length) await new Promise(resolve => setTimeout(resolve, 0));
        continue;
      }
      const invalid = await check(rows);
      if (!watcher.current()) return new Set();
      if (!invalid) {
        for (const id of batch) retry.add(id);
        continue;
      }
      for (const row of rows) {
        ready.add(row.track_id);
        rememberFile(files, row);
      }
      for (const row of invalid) retry.add(row.track_id);
    }
    // A reservation can finish while the previous group is being looked up.
    while (retry.size && watcher.current()) {
      const dirty = [...retry];
      retry.clear();
      for (const id of dirty) {
        ready.delete(id);
        files?.rows.delete(id);
      }
      for (const id of await readSelectedIds(session, dirty, files)) ready.add(id);
    }
    return watcher.current() ? ready : new Set();
  } finally {
    if (!files) watcher.close();
  }
}

// A progress update must also notice files deleted or truncated outside Puuk.
// Recheck their size, but load SQLite rows only for changes or suspect paths.
export async function refreshPlayableIds(session, previous, trackIds, files) {
  const changedIds = uniqueTrackIds(trackIds);
  const active = () => isOfflineSessionCurrent(session) && files.current();
  if (!active()) return { readyIds: new Set(), changedIds };
  for (const id of files.dirty) changedIds.add(id);
  await recheckPlayableFiles(files, changedIds);
  if (!active()) return { readyIds: new Set(), changedIds };
  // A reservation or a restore in another collection may have completed
  // while the file checks were on the native queue.
  for (const id of files.dirty) changedIds.add(id);
  files.dirty.clear();
  for (const id of changedIds) files.rows.delete(id);
  const selected = await readProgressIds(session, changedIds, files);
  if (!active()) return { readyIds: new Set(), changedIds };
  let readyIds = previous;
  for (const id of changedIds) {
    if (selected.has(id) === previous.has(id)) continue;
    if (readyIds === previous) readyIds = new Set(previous);
    if (selected.has(id)) readyIds.add(id);
    else readyIds.delete(id);
  }
  return { readyIds, changedIds };
}

function indexedMedia(db, owner) {
  return db.getAllAsync(
    `SELECT m.* FROM media m JOIN track_version v ON v.owner=m.owner AND
     v.track_id=m.track_id AND v.desired_version=m.version WHERE m.owner=?
     AND NOT EXISTS (SELECT 1 FROM download_exclusion e WHERE e.owner=m.owner AND e.track_id=m.track_id)
     ORDER BY m.verified_at DESC, m.track_id`, owner,
  );
}

const mediaTrack = row => (row.track && JSON.parse(row.track)) || { id: row.track_id };

// Rank the published rows first. Wave verifies only the proposed queue against
// the filesystem, then acquirePlayable checks the selected file again at play.
export function listIndexedTracks(session) {
  return withOfflineIndex(session, [], async (db, owner) => {
    const rows = await indexedMedia(db, owner);
    return isOfflineSessionCurrent(session) ? rows.map(mediaTrack) : [];
  });
}

export function listPlayableTracks(session) {
  return withOfflineIndex(session, [], async (db, owner) => {
    const rows = await indexedMedia(db, owner);
    const tracks = [];
    let sliceStart = Date.now();
    for (const row of rows) {
      if (Date.now() - sliceStart >= 6) {
        await new Promise(resolve => setTimeout(resolve, 0));
        sliceStart = Date.now();
      }
      if (!isOfflineSessionCurrent(session)) return [];
      if (matchesFile(offlineFile(row.path), row.bytes)) {
        tracks.push(mediaTrack(row));
      } else if (db.getFirstSync('SELECT 1 FROM media WHERE path=?', row.path)) {
        // A publication or cleanup may have replaced this row since the snapshot.
        removeMissing(db, session, row);
      }
    }
    return tracks;
  });
}

export function readLyrics(session, key) {
  const unknown = { state: 'unknown' };
  if (!keyMatches(session, key)) return Promise.resolve(unknown);
  return withOfflineIndex(session, unknown, (db, owner) => {
    const row = db.getFirstSync(
      'SELECT result FROM lyrics WHERE owner=? AND track_id=? AND version=?',
      owner,
      String(key.trackId),
      key.contentVersion,
    );
    return row ? JSON.parse(row.result) : unknown;
  });
}

export function saveLyricsResult(session, key, result) {
  if (
    !keyMatches(session, key) ||
    !['ready', 'absent', 'unknown'].includes(result?.state) ||
    (result.state === 'ready' && !result.payload)
  )
    return Promise.resolve(false);
  return withOfflineIndex(session, false, (db, owner) => {
    const previous = db.getFirstSync(
      'SELECT result FROM lyrics WHERE owner=? AND track_id=? AND version=?',
      owner,
      String(key.trackId),
      key.contentVersion,
    );
    if (
      result.state === 'unknown' &&
      previous &&
      JSON.parse(previous.result).state !== 'unknown'
    )
      return false;
    db.runSync(
      'INSERT OR REPLACE INTO lyrics VALUES (?, ?, ?, ?)',
      owner,
      String(key.trackId),
      key.contentVersion,
      JSON.stringify(result),
    );
    notifyOfflineIndex({ type: 'lyrics', session, mediaKey: key });
    return true;
  });
}

const findJob = (db, session, owner, jobId) =>
  db.getFirstSync(
    'SELECT * FROM job WHERE id=? AND owner=? AND activation_id=?',
    jobId,
    owner,
    session.activationId,
  );

const downloadTrackJson = track =>
  track && typeof track === 'object' ? JSON.stringify(displayTrack(track)) : null;

// The same defaults and sanitized display data as a freshly inserted job.
function initialDownloadSchedule(jobId, trackId, reason, json) {
  return {
    jobId, trackId, reason, track: json ? JSON.parse(json) : null,
    state: 'queued', attempt: 0, nextAttemptAt: 0, operationId: null, handledOperation: null,
  };
}
// A new background job can replace a removed row without changing the count.
// Only an insertion or requeue invalidates the scheduler's membership snapshot.
let queueRevision = 0;
export const downloadQueueRevision = () => queueRevision;

// Collection reconciliation can prove that a short run of files is missing.
// Only unchanged queued rows and new jobs qualify. An ambiguous or mixed
// batch falls back to the existing per-track path, including cancellation,
// version changes and reactivation of completed jobs.
export function queueMissingDownloads(session, entries, eligible, { includeSchedule = false } = {}) {
  if (!Array.isArray(entries) || entries.length < 2 || entries.length > 64 ||
      typeof eligible !== 'function') return Promise.resolve(null);
  return withOfflineIndex(session, null, (db, owner) => {
    const ids = [];
    for (const { track, reason } of entries) {
      const id = getTrackId(track);
      if (id == null || typeof reason !== 'string' || reason === 'foreground-favorites') return null;
      ids.push(String(id));
    }
    if (new Set(ids).size !== ids.length) return null;
    const args = ids.map(() => '?').join(',');
    const active = db.getFirstSync('SELECT owner, activation_id FROM activation WHERE singleton=1');
    if (active?.owner !== owner || active.activation_id !== session.activationId ||
        db.getFirstSync(`SELECT 1 FROM download_exclusion WHERE owner=? AND track_id IN (${args}) LIMIT 1`,
          owner, ...ids)) return null;
    const existing = new Map(db.getAllSync(
      `SELECT id, track_id, track, state, schedule_state, operation_id FROM job
       WHERE owner=? AND activation_id=? AND transport='background' AND track_id IN (${args})`,
      owner, session.activationId, ...ids,
    ).map(row => [row.track_id, row]));
    const pending = [];
    const jobs = [];
    for (let i = 0; i < ids.length; i++) {
      const trackId = ids[i];
      const { track, reason } = entries[i];
      const json = downloadTrackJson(track);
      const row = existing.get(trackId);
      if (row && (row.state !== 'queued' || row.operation_id != null ||
          !['queued', 'network', 'space', 'retry'].includes(row.schedule_state) ||
          (json !== null && json !== row.track))) return null;
      const jobId = row?.id ?? createOfflineId();
      if (!row) pending.push([jobId, owner, session.activationId, trackId, reason, json]);
      jobs.push(includeSchedule && !row
        ? initialDownloadSchedule(jobId, trackId, reason, json)
        : { jobId, trackId });
    }
    // The scheduler may have waited for other mutations. Revalidate after
    // that await, with no further yield before the single atomic statement.
    if (!isOfflineSessionCurrent(session) || !eligible()) return null;
    if (pending.length) {
      db.runSync(
        `INSERT INTO job (id, owner, activation_id, track_id, reason, transport, track)
         VALUES ${pending.map(() => "(?,?,?,?,?,'background',?)").join(',')}`,
        ...pending.flat(),
      );
      queueRevision++;
    }
    return jobs;
  });
}

export function queueDownload(session, trackId, reason, track, { includeSchedule = false } = {}) {
  return withOfflineIndex(session, null, (db, owner) => {
    const id = String(trackId);
    const transport =
      reason === 'foreground-favorites' ? 'foreground' : 'background';
    if (transport === 'foreground') {
      const restored = db.runSync('DELETE FROM download_exclusion WHERE owner=? AND track_id=?', owner, id).changes;
      if (restored) notifyTrackChange({ type: 'download-restored', session, trackId: id });
    } else if (!db.getFirstSync(
      `SELECT 1 FROM activation WHERE singleton=1 AND owner=? AND activation_id=?
       AND NOT EXISTS (SELECT 1 FROM download_exclusion WHERE owner=? AND track_id=?)`,
      owner, session.activationId, owner, id,
    )) return null;
    const lookup = () => db.getFirstSync(
      `SELECT id, state, operation_id, track_id, track, schedule_state, attempt, next_attempt_at,
              handled_operation, reason FROM job
       WHERE owner=? AND activation_id=? AND track_id=? AND transport=?`,
      owner, session.activationId, id, transport,
    );
    const json = downloadTrackJson(track);
    let job = lookup();
    if (!job) {
      const jobId = createOfflineId();
      const source = typeof reason === 'string' ? reason : JSON.stringify(reason ?? null);
      const inserted = db.runSync(
        `INSERT OR IGNORE INTO job (id, owner, activation_id, track_id, reason, transport, track)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        jobId, owner, session.activationId, id, source, transport, json,
      );
      if (inserted.changes) {
        if (transport === 'background') queueRevision++;
        if (!includeSchedule) return { jobId };
        return { jobId, schedule: initialDownloadSchedule(jobId, id, source, json) };
      }
      job = lookup();
      if (!job) return null;
    }
    if (job.state === 'ready') {
      const changed = db.runSync(
        `UPDATE job SET state='queued', schedule_state='queued', operation_id=NULL, staging_path=NULL, final_path=NULL, verified=NULL
         WHERE id=? AND state='ready'
         AND (EXISTS (SELECT 1 FROM track_version v WHERE v.owner=job.owner AND v.track_id=job.track_id AND v.desired_version<>job.version)
         OR NOT EXISTS (SELECT 1 FROM media m WHERE m.owner=job.owner AND m.track_id=job.track_id AND m.version=job.version))`,
        job.id,
      );
      if (changed.changes) {
        if (transport === 'background') queueRevision++;
        job = lookup();
      }
    }
    if (json !== null && job.state === 'queued' && job.track !== json) {
      db.runSync("UPDATE job SET track=? WHERE id=? AND state='queued'", json, job.id);
      job.track = json;
    }
    return includeSchedule ? { jobId: job.id, schedule: downloadJob(job) } : { jobId: job.id };
  });
}

export function reserveTransfer(session, jobId, descriptor, { localCopy = false } = {}) {
  const {
    trackId,
    contentLength,
    contentVersion,
    track,
    mime = 'audio/mpeg',
  } = descriptor;
  if (
    !SHA256.test(contentVersion) ||
    !Number.isSafeInteger(contentLength) ||
    contentLength <= 0 ||
    contentLength > MAX_OBJECT_BYTES
  )
    return Promise.resolve(null);
  const owner = session && ownerKey(session.owner);
  const eligible = (db) => {
    const job = findJob(db, session, owner, jobId);
    return job?.track_id === String(trackId) && !exclusion(db, owner, trackId) &&
      ['queued', 'ready'].includes(job.state) && job.schedule_state !== 'cancelled';
  };
  const inspect = (db) => {
    if (hasCacheReservation(session.owner, trackId, contentVersion) ||
        hasActiveMediaTransfer(db, session.owner, trackId, contentVersion))
      return { waitingForTransfer: true };
    const existing = findMedia(db, owner, String(trackId), contentVersion);
    if (!existing || !matchesFile(offlineFile(existing.path), contentLength)) return null;
    versionRevisions.ensure(db);
    db.withTransactionSync(() => {
      bumpVersionRevision(db, owner, String(trackId));
      db.runSync('INSERT OR REPLACE INTO track_version VALUES (?, ?, ?)', owner, String(trackId), contentVersion);
      db.runSync("UPDATE job SET state='ready', schedule_state='ready', version=? WHERE id=?", contentVersion, jobId);
    });
    notePlayableChange(trackId);
    return { mediaKey: mediaKey(session, String(trackId), contentVersion) };
  };
  return withOfflineIndex(session, null, (db) => {
    if (!eligible(db)) return null;
    const job = findJob(db, session, owner, jobId);
    return withStorageAdmission(session, contentLength, () => {
    const operationId = createOfflineId();
    const stagingPath = `staging/${operationId}.part`;
    const finalPath = `media/${operationId}.mp3`;
    versionRevisions.ensure(db);
    db.withTransactionSync(() => {
      bumpVersionRevision(db, owner, job.track_id);
      db.runSync(
        'INSERT OR REPLACE INTO track_version VALUES (?, ?, ?)',
        owner,
        job.track_id,
        contentVersion,
      );
      db.runSync(
        `UPDATE job SET operation_id=?, staging_path=?, final_path=?, version=?, expected_bytes=?, mime=?,
        track=?, state='transferring', verified=NULL, native_session_id=NULL, native_task_id=NULL WHERE id=?`,
        operationId,
        stagingPath,
        finalPath,
        contentVersion,
        contentLength,
        mime,
        JSON.stringify(track ? displayTrack(track) : null),
        jobId,
      );
    });
    notePlayableChange(job.track_id);
    if (job.transport === 'foreground') foregroundOperations.add(operationId);
    return {
      jobId,
      operationId,
      stagingPath,
      stagingUri: offlineFile(stagingPath).uri,
    };
    }, { trackId, background: job.transport === 'background', allowEviction: !localCopy, eligible, inspect });
  });
}

export function attachNativeTask(
  session,
  jobId,
  operationId,
  { nativeSessionId, nativeTaskId },
) {
  return withOfflineIndex(session, false, (db, owner) =>
    Boolean(
      db.runSync(
        `UPDATE job SET native_session_id=?, native_task_id=? WHERE id=? AND operation_id=? AND owner=?
      AND activation_id=? AND state='transferring'`,
        String(nativeSessionId),
        String(nativeTaskId),
        jobId,
        operationId,
        owner,
        session.activationId,
      ).changes,
    ),
  );
}

function finishPublication(db, session, job) {
  const desired = db.getFirstSync(
    'SELECT desired_version FROM track_version WHERE owner=? AND track_id=?',
    job.owner,
    job.track_id,
  );
  if (desired?.desired_version !== job.version) return null;

  const stage = offlineFile(job.staging_path);
  const final = offlineFile(job.final_path);
  const existing = findMedia(db, job.owner, job.track_id, job.version);
  const alreadyReady =
    existing && matchesFile(offlineFile(existing.path), job.expected_bytes);
  if (!alreadyReady && !final.exists) {
    if (!matchesFile(stage, job.expected_bytes)) return null;
    // SDK 58 same-volume moveSync uses the native rename without yielding to JS.
    stage.moveSync(final, { overwrite: false });
    noteOfflineMediaMove();
  }
  if (!alreadyReady && !matchesFile(final, job.expected_bytes)) return null;
  db.withTransactionSync(() => {
    if (!alreadyReady) {
      db.runSync(
        'INSERT OR REPLACE INTO media VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        job.owner,
        job.track_id,
        job.version,
        job.final_path,
        job.expected_bytes,
        job.mime,
        job.track,
        Date.now(),
      );
    }
    db.runSync(
      "UPDATE job SET state='ready', schedule_state='ready' WHERE id=? AND operation_id=?",
      job.id,
      job.operation_id,
    );
  });
  try {
    if (alreadyReady && stage.exists) stage.delete();
  } catch {
    /* The published file is independent of staging. */
  }
  foregroundOperations.delete(job.operation_id);
  const key = mediaKey(session, job.track_id, job.version);
  notifyTrackChange({ type: 'published', session, mediaKey: key });
  void pruneSupersededMedia(session, job.track_id).then(() => retryMediaCleanupFiles(session)).catch(() => {});
  void retryMediaCleanup(session).catch(() => {});
  return key;
}

export function publishVerifiedDownload(
  session,
  { jobId, operationId, receipt },
) {
  return withOfflineIndex(session, null, (db, owner) => {
    const job = findJob(db, session, owner, jobId);
    if (
      !job ||
      job.operation_id !== operationId ||
      job.schedule_state === 'cancelled' ||
      receipt?.stagingPath !== job.staging_path ||
      receipt.status !== 200 ||
      receipt.bytes !== job.expected_bytes ||
      receipt.sha256 !== job.version
    )
      return null;
    if (job.state === 'ready') {
      const existing = findMedia(db, owner, job.track_id, job.version);
      return existing &&
        matchesFile(offlineFile(existing.path), job.expected_bytes)
        ? mediaKey(session, job.track_id, job.version)
        : null;
    }
    if (job.state !== 'transferring' && job.state !== 'verifying') return null;
    if (
      job.state === 'transferring' &&
      !matchesFile(offlineFile(job.staging_path), job.expected_bytes)
    )
      return null;
    // Durable verification receipt precedes file rename. A restart can finish either side of it.
    db.runSync(
      "UPDATE job SET state='verifying', verified=1 WHERE id=?",
      jobId,
    );
    return finishPublication(db, session, job);
  });
}

export function resetTransfer(session, jobId, operationId) {
  const foreground = foregroundOperations.delete(operationId);
  if (foreground && !isOfflineSessionCurrent(session)) {
    const active = getCurrentSession();
    if (active) {
      void reapInactiveTransfers(active, [], { foregroundOnly: true }).catch(() => {});
    }
  }
  return withOfflineIndex(session, false, (db, owner) => {
    const job = findJob(db, session, owner, jobId);
    if (
      !job ||
      job.operation_id !== operationId ||
      !['transferring', 'verifying'].includes(job.state)
    )
      return false;
    for (const path of [job.staging_path, job.final_path]) {
      const file = offlineFile(path);
      if (file.exists && !leases.has(file.uri)) file.delete();
    }
    db.runSync(
      `UPDATE job SET state='queued', operation_id=NULL, staging_path=NULL, final_path=NULL,
      verified=NULL, native_session_id=NULL, native_task_id=NULL WHERE id=?`,
      jobId,
    );
    // Releasing a transfer that just hit ENOSPC must not defeat its own backoff.
    notifyOfflineIndex({
      type: 'budget', session, releasedTrackId: job.track_id,
      checkSpace: job.schedule_state !== 'space',
    });
    void retryMediaCleanup(session).catch(() => {});
    return true;
  });
}

export async function reconcileTransfers(
  session,
  {
    receipts = [],
    tasks = [],
    foregroundOnly = false,
    backgroundOnly = false,
  } = {},
) {
  for (const completion of receipts)
    await publishVerifiedDownload(session, completion);
  const jobs = await withOfflineIndex(session, [], (db, owner) =>
    db.getAllSync(
      `SELECT id, owner, operation_id, transport, schedule_state, verified FROM job
       WHERE owner=? AND activation_id=? AND state IN ('transferring','verifying')`,
      owner,
      session.activationId,
    ),
  );
  for (const job of jobs) {
    if (foregroundOnly && job.transport !== 'foreground') continue;
    if (backgroundOnly && job.transport !== 'background') continue;
    if (
      tasks.some(
        (task) =>
          task.jobId === job.id && task.operationId === job.operation_id,
      )
    )
      continue;
    if (
      job.schedule_state !== 'cancelled' && job.verified &&
      (await withOfflineIndex(session, null, (db) => {
        const current = findJob(db, session, job.owner, job.id);
        return current?.state === 'verifying' &&
          current.operation_id === job.operation_id
          ? finishPublication(db, session, current)
          : null;
      }))
    )
      continue;
    await resetTransfer(session, job.id, job.operation_id);
  }
}

// S2 calls this only after reconciling native tasks. Stale activations can
// never publish, and an in-process S1 writer keeps its own operation pinned.
export async function reapInactiveTransfers(session, liveOperations, { foregroundOnly = false } = {}) {
  const stillCurrent = () => session ? isOfflineSessionCurrent(session) : !getCurrentSession();
  if (!stillCurrent()) return;
  const db = await offlineDatabase();
  if (!stillCurrent()) return;
  const live = new Set(liveOperations);
  const rows = db.getAllSync(
    `SELECT id, operation_id, transport, staging_path, final_path FROM job
     WHERE state IN ('transferring','verifying') AND (? IS NULL OR activation_id<>? OR owner<>?)`,
    session?.activationId ?? null, session?.activationId ?? null, session ? ownerKey(session.owner) : '',
  );
  for (const row of rows) {
    if (foregroundOnly && row.transport !== 'foreground') continue;
    if (live.has(row.operation_id) || foregroundOperations.has(row.operation_id)) continue;
    try {
      for (const path of [row.staging_path, row.final_path]) {
        if (!path || db.getFirstSync('SELECT 1 FROM media WHERE path=?', path)) continue;
        const file = offlineFile(path);
        if (file.exists && !leases.has(file.uri)) file.delete();
      }
      db.runSync(`UPDATE job SET state='queued', schedule_state='cancelled', operation_id=NULL,
        staging_path=NULL, final_path=NULL, verified=NULL, native_session_id=NULL, native_task_id=NULL
        WHERE id=? AND operation_id=?`, row.id, row.operation_id);
    } catch { /* A failed cleanup stays charged for a later reconciliation. */ }
  }
}

// Collection rows need only the scheduler state, including for a single changed track.
export async function readDownloadStates(session, ids) {
  const unique = [...new Set(ids.filter(id => id != null))];
  const states = new Map();
  for (let start = 0; start < unique.length; start += 256) {
    const batch = unique.slice(start, start + 256);
    await withOfflineIndex(session, null, (db, owner) => {
      const rows = db.getAllSync(
        `SELECT track_id, schedule_state FROM job WHERE owner=? AND activation_id=?
         AND transport='background' AND track_id IN (${batch.map(() => '?').join(',')})`,
        owner, session.activationId, ...batch,
      );
      for (const row of rows) states.set(row.track_id, row.schedule_state);
    });
  }
  return states;
}

function downloadJob(row, parseTrack) {
  return {
    jobId: row.id,
    operationId: row.operation_id,
    trackId: row.track_id,
    track: row.track ? (parseTrack ? parseTrack(row.track, row.id) : JSON.parse(row.track)) : null,
    state: row.schedule_state,
    attempt: row.attempt,
    nextAttemptAt: row.next_attempt_at,
    handledOperation: row.handled_operation,
    reason: row.reason,
  };
}

export function readDownloadJob(session, jobId) {
  if (typeof jobId !== 'string') return Promise.resolve(null);
  return withOfflineIndex(session, null, (db, owner) => {
    const row = findJob(db, session, owner, jobId);
    return row?.transport === 'background' ? downloadJob(row) : null;
  });
}

export function cancellableDownloadJobId(session, trackId) {
  return withOfflineIndex(session, null, (db, owner) => db.getFirstSync(
    `SELECT id FROM job WHERE owner=? AND activation_id=? AND track_id=?
     AND transport='background' AND schedule_state<>'ready'`,
    owner, session.activationId, String(trackId),
  )?.id ?? null);
}

export function listDownloadJobs(session, {
  parseScheduledTrack, skipReady, deferIdleTracks, deferWaitingTracks,
} = {}) {
  // A missing file requeues its job in SQLite before notifying the scheduler.
  // Keep the journal intact and still pass damaged records to the JS parser:
  // SQLite may accept a JSON blob or ignore text after an embedded NUL.
  const damaged = `(track IS NOT NULL AND
    (typeof(track)<>'text' OR instr(track, char(0))<>0 OR NOT json_valid(track)))`;
  const filter = skipReady ? `AND (schedule_state<>'ready' OR ${damaged})` : '';
  // Keep queue positions, deadlines and operations even when skipping
  // display data. Retry and admission fetch the selected track by ID.
  // Always pass damaged values through to the normal parser.
  const required = deferWaitingTracks ? `(${scheduledJob}) AND ${needsScheduleRead}` : scheduledJob;
  const display = deferIdleTracks
    ? `CASE WHEN (${required}) OR ${damaged} THEN track END AS track`
    : 'track';
  const sql = `SELECT id, operation_id, track_id, ${display}, schedule_state, attempt, next_attempt_at,
                      handled_operation, reason FROM job
               WHERE owner=? AND activation_id=? AND transport='background' ${filter}`;
  return withOfflineIndex(session, [], (db, owner) => measureTabTraceSync('downloads.read-jobs', () => {
    if (skipReady && deferIdleTracks && db.prepareSync) {
      // Expo can return SQLite columns directly. Avoid building an intermediate
      // object for each queued track on a full restore or foreground refresh.
      const statement = db.prepareSync(sql);
      try {
        if (statement.executeForRawResultSync) {
          const rows = statement.executeForRawResultSync(owner, session.activationId).getAllSync();
          return rows.map(row => downloadJob({
            id: row[0], operation_id: row[1], track_id: row[2], track: row[3],
            schedule_state: row[4], attempt: row[5], next_attempt_at: row[6],
            handled_operation: row[7], reason: row[8],
          }, parseScheduledTrack));
        }
      } finally {
        statement.finalizeSync();
      }
    }
    return db.getAllSync(sql, owner, session.activationId).map(row => downloadJob(row, parseScheduledTrack));
  }));
}

// An attached task advanced in the same scheduler. Check membership and
// reload all exceptional states. Ordinary queued rows stay in memory and the
// next candidate is read again by ID immediately before admission.
export function readDownloadOperations(
  session,
  expectedCount,
  { parseScheduledTrack } = {},
) {
  return withOfflineIndex(session, null, (db, owner) => {
    const scope = `owner=? AND activation_id=? AND transport='background' AND ${scheduledJob}`;
    const { count } = db.getFirstSync(
      `SELECT count(*) AS count FROM job WHERE ${scope}`, owner, session.activationId,
    );
    if (count !== expectedCount) return null;
    return db.getAllSync(
      `SELECT id, operation_id, track_id, track, schedule_state, attempt, next_attempt_at,
              handled_operation, reason FROM job WHERE ${scope}
       AND ${needsScheduleRead}=1`,
      owner, session.activationId,
    ).map(row => downloadJob(row, parseScheduledTrack));
  });
}

// A blocked network can pause a whole imported collection at once. Match
// both job and track IDs so SQLite can seek directly into this activation.
// The typeof check keeps SQLite from walking every owner's NULL operation IDs.
export function pauseQueuedDownloads(session, jobs, at, blocked) {
  return withOfflineIndex(session, null, (db, owner) => {
    if (!blocked()) return null;
    const params = jobs.map(() => '?').join(',');
    const rows = db.getAllSync(
      `UPDATE job SET schedule_state='network', next_attempt_at=?
       WHERE owner=? AND activation_id=? AND transport='background'
         AND track_id IN (${params}) AND id IN (${params})
         AND state='queued' AND schedule_state='queued' AND typeof(operation_id)='null' AND next_attempt_at<=?
         AND EXISTS (SELECT 1 FROM activation WHERE singleton=1 AND owner=? AND activation_id=?)
       RETURNING id`,
      at, owner, session.activationId, ...jobs.map(job => job.trackId), ...jobs.map(job => job.jobId),
      at, owner, session.activationId,
    );
    return new Set(rows.map(row => row.id));
  });
}

export function saveDownloadSchedule(
  session,
  { jobId, state, attempt, nextAttemptAt, handledOperation },
) {
  return withOfflineIndex(session, false, (db, owner) => {
    let changed = false;
    db.withTransactionSync(() => {
      if (state === 'cancelled') {
        const job = findJob(db, session, owner, jobId);
        if (!job || job.state === 'ready') return;
        const exists = (name) => db.getFirstSync(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name,
        );
        if (exists('retention_reason') && db.getFirstSync(
          'SELECT 1 FROM retention_reason WHERE owner=? AND track_id=? LIMIT 1', owner, job.track_id,
        )) return;
        if (exists('outbox_rating') && db.getFirstSync(
          "SELECT 1 FROM outbox_rating WHERE owner=? AND track_id=? AND rating='like' AND state='pending'", owner, job.track_id,
        )) return;
      }
      changed = Boolean(db.runSync(
        `UPDATE job SET schedule_state=?, attempt=?, next_attempt_at=?, handled_operation=?
         WHERE id=? AND owner=? AND activation_id=? AND transport='background'`,
        state, attempt, nextAttemptAt, handledOperation ?? null, jobId, owner, session.activationId,
      ).changes);
    });
    if (changed && state === 'queued') queueRevision++;
    return changed;
  });
}

// Once the desired version is published, retire older copies, deferring leased files.
export function pruneSupersededMedia(session, trackId) {
  return withOfflineIndex(session, false, (db, owner) => {
    db.runSync('CREATE TABLE IF NOT EXISTS media_cleanup (path TEXT PRIMARY KEY, owner TEXT NOT NULL)');
    db.runSync('CREATE TABLE IF NOT EXISTS media_superseded_pending (owner TEXT NOT NULL, track_id TEXT NOT NULL, PRIMARY KEY(owner,track_id))');
    let pending = false;
    db.withTransactionSync(() => {
      const desired = db.getFirstSync('SELECT desired_version FROM track_version WHERE owner=? AND track_id=?', owner, String(trackId));
      if (!desired || !findMedia(db, owner, String(trackId), desired.desired_version)) return;
      const rows = db.getAllSync('SELECT path FROM media WHERE owner=? AND track_id=? AND version<>?', owner, String(trackId), desired.desired_version);
      for (const row of rows) {
        if (leases.has(offlineFile(row.path).uri)) { pending = true; continue; }
        db.runSync('INSERT OR IGNORE INTO media_cleanup VALUES (?,?)', row.path, owner);
        db.runSync('DELETE FROM media WHERE owner=? AND path=?', owner, row.path);
      }
      if (pending) db.runSync('INSERT OR IGNORE INTO media_superseded_pending VALUES (?,?)', owner, String(trackId));
      else db.runSync('DELETE FROM media_superseded_pending WHERE owner=? AND track_id=?', owner, String(trackId));
    });
    return true;
  });
}

// S3 may call this only after its own durable reason has been removed. A tombstone
// is committed before unlink so a crash can finish cleanup without reusing a path.
export function cleanupUnretainedMedia(session, trackId) {
  return withOfflineIndex(session, false, (db, owner) => {
    db.runSync(`CREATE TABLE IF NOT EXISTS media_cleanup (
      path TEXT PRIMARY KEY, owner TEXT NOT NULL
    )`);
    db.runSync('CREATE TABLE IF NOT EXISTS media_cleanup_pending (owner TEXT NOT NULL, track_id TEXT NOT NULL, PRIMARY KEY(owner,track_id))');
    db.runSync('INSERT OR IGNORE INTO media_cleanup_pending VALUES (?,?)', owner, String(trackId));
    let allowed = false;
    db.withTransactionSync(() => {
      const exists = (name) => db.getFirstSync("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", name);
      const removed = exclusion(db, owner, trackId);
      if (removed && removed.cleanup_after > Date.now()) {
        scheduleDownloadCleanup(session, removed.cleanup_after);
        return;
      }
      if (!removed && exists('retention_reason') && db.getFirstSync('SELECT 1 FROM retention_reason WHERE owner=? AND track_id=? LIMIT 1', owner, String(trackId))) return;
      if (!removed && exists('outbox_rating') && db.getFirstSync("SELECT 1 FROM outbox_rating WHERE owner=? AND track_id=? AND rating='like' AND state='pending'", owner, String(trackId))) return;
      // A foreground save and any in-flight publisher independently own their files.
      if (db.getFirstSync("SELECT 1 FROM job WHERE owner=? AND track_id=? AND ((transport='foreground' AND state='queued') OR state IN ('transferring','verifying')) LIMIT 1", owner, String(trackId))) return;
      const rows = db.getAllSync('SELECT path FROM media WHERE owner=? AND track_id=?', owner, String(trackId));
      if (rows.some((row) => leases.has(offlineFile(row.path).uri))) return;
      for (const row of rows) db.runSync('INSERT OR IGNORE INTO media_cleanup VALUES (?,?)', row.path, owner);
      db.runSync('DELETE FROM media WHERE owner=? AND track_id=?', owner, String(trackId));
      db.runSync('DELETE FROM lyrics WHERE owner=? AND track_id=?', owner, String(trackId));
      const cover = offlineCoverFile(session.owner, String(trackId));
      db.runSync('INSERT OR IGNORE INTO media_cleanup VALUES (?,?)', `covers/${cover.uri.split('/').pop()}`, owner);
      db.runSync('DELETE FROM media_cleanup_pending WHERE owner=? AND track_id=?', owner, String(trackId));
      allowed = true;
    });
    if (allowed) {
      for (const row of db.getAllSync('SELECT path FROM media_cleanup WHERE owner=?', owner)) {
        try {
          const file = offlineFile(row.path);
          if (leases.has(file.uri)) continue;
          if (file.exists) file.delete();
          db.runSync('DELETE FROM media_cleanup WHERE path=? AND owner=?', row.path, owner);
        } catch { /* Retry this unique path on the next cleanup. */ }
      }
      notifyTrackChange({ type: 'missing', session, trackId: String(trackId) });
    }
    return allowed;
  });
}

export async function retryMediaCleanup(session) {
  const pending = await withOfflineIndex(session, [], (db, owner) => {
    db.runSync('CREATE TABLE IF NOT EXISTS media_cleanup_pending (owner TEXT NOT NULL, track_id TEXT NOT NULL, PRIMARY KEY(owner,track_id))');
    db.runSync('CREATE TABLE IF NOT EXISTS media_superseded_pending (owner TEXT NOT NULL, track_id TEXT NOT NULL, PRIMARY KEY(owner,track_id))');
    db.runSync('CREATE TABLE IF NOT EXISTS media_cleanup (path TEXT PRIMARY KEY, owner TEXT NOT NULL)');
    cleanupMediaFiles(db, owner, session);
    return { removed: db.getAllSync('SELECT track_id FROM media_cleanup_pending WHERE owner=?', owner).map((row) => row.track_id), superseded: db.getAllSync('SELECT track_id FROM media_superseded_pending WHERE owner=?', owner).map((row) => row.track_id) };
  });
  if (!pending || Array.isArray(pending)) return;
  for (const id of pending.removed) await cleanupUnretainedMedia(session, id);
  for (const id of pending.superseded) await pruneSupersededMedia(session, id);
  if (pending.superseded.length) await retryMediaCleanupFiles(session);
}

async function retryMediaCleanupFiles(session) {
  return withOfflineIndex(session, false, (db, owner) => {
    cleanupMediaFiles(db, owner, session);
    return true;
  });
}

function cleanupMediaFiles(db, owner, session) {
  let freed = false;
  for (const row of db.getAllSync('SELECT path FROM media_cleanup WHERE owner=?', owner)) {
    try {
      const file = offlineFile(row.path);
      if (leases.has(file.uri)) continue;
      if (file.exists) {
        file.delete();
        freed = true;
      }
      db.runSync('DELETE FROM media_cleanup WHERE path=? AND owner=?', row.path, owner);
    } catch { /* Leave the tombstone for a later retry. */ }
  }
  if (freed && isOfflineSessionCurrent(session)) notifyOfflineIndex({ type: 'budget', session });
}

// The session is closed synchronously after the removal transaction. Reuse
// the normal lease checks and leave any failed unlinks in the retry journal.
export async function finishProfileCleanup(db, session) {
  const owner = ownerKey(session.owner);
  cleanupMediaFiles(db, owner, session);
  const pending = db.getFirstSync('SELECT count(*) AS n FROM media_cleanup WHERE owner=?', owner).n;
  const checkpoint = await db.getFirstAsync('PRAGMA wal_checkpoint(TRUNCATE)');
  return { pending, busy: Boolean(checkpoint?.busy) };
}
