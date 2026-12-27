import { Directory, Paths } from 'expo-file-system';
import { getInfoAsync } from 'expo-file-system/legacy';
import { measureTabTraceSync } from '../shared/diagnostics/tabTrace';
import { getOfflineRootUri, offlineDatabase, offlineFile } from './storage';
import {
  getOfflineSession,
  isOfflineSessionCurrent,
  ownerKey,
  notifyOfflineIndex,
} from './session';
import {
  DEFAULT_OFFLINE_BUDGET_BYTES,
  OFFLINE_DISK_MARGIN_BYTES,
} from './policy';

let tail = Promise.resolve();
let cache;
let reclaimWave;
let nativeProgress = new Map();
let nativeBytes = 0;
let mediaRevision = 0;
const reservations = new Map();

const sizeOf = (file) =>
  file?.exists ? Math.max(0, Number(file.size) || 0) : 0;
const fileSizes = (dir) => {
  const files = new Map();
  // The SDK reports null size for a directory. The children are individually counted.
  if (dir.exists && typeof dir.list === 'function') {
    for (const file of dir.list()) {
      if (file instanceof Directory) {
        for (const [uri, bytes] of fileSizes(file)) files.set(uri, bytes);
      } else files.set(file.uri, sizeOf(file));
    }
  }
  return files;
};
const sum = (values) => [...values].reduce((total, bytes) => total + bytes, 0);

export function noteOfflineMediaMove() {
  mediaRevision += 1;
}

export function setBudgetCache(cacheAdapter) {
  cache = cacheAdapter;
}
export function setWaveBudgetReclaimer(reclaim) {
  reclaimWave = reclaim;
}

export function updateNativeTransferProgress(transfers) {
  nativeProgress = new Map(
    transfers
      .filter(
        ({ receipt, contentLength }) =>
          !receipt && Number.isSafeInteger(contentLength) && contentLength > 0,
      )
      .map(({ operationId, bytesReceived, contentLength }) => [
        operationId,
        Math.min(contentLength, Math.max(0, Number(bytesReceived) || 0)),
      ]),
  );
  nativeBytes = sum(nativeProgress.values());
}

function transferRows(db) {
  return db.getAllSync(
    `SELECT operation_id, staging_path, final_path, expected_bytes
     FROM job WHERE state IN ('transferring','verifying')`,
  );
}

async function directoryBytes(root, folder) {
  const { requireOptionalNativeModule } = require('expo');
  const native = requireOptionalNativeModule('PuukBackgroundDownloads');
  if (native?.offlineDirectoryBytes) {
    try {
      const bytes = await native.offlineDirectoryBytes(folder);
      if (Number.isSafeInteger(bytes) && bytes >= 0) return bytes;
    } catch { /* A nested directory or a race needs the recursive scan. */ }
  }
  const info = await getInfoAsync(new Directory(root, folder).uri);
  return info.exists ? info.size : 0;
}

async function inventory(db, session, operation, trackProgress = false, stagingPaths) {
  const root = getOfflineRootUri();
  const coverBytes = await directoryBytes(root, 'covers');
  while (isOfflineSessionCurrent(session)) {
    const revision = mediaRevision;
    const mediaBytes = await directoryBytes(root, 'media');
    // A file can move to media while native code scans it. Retry before
    // reading the current transfer rows so the published file is still charged.
    if (revision !== mediaRevision) continue;
    if (!isOfflineSessionCurrent(session)) break;
    return measureTabTraceSync(operation, () => accountStorage(db, root, mediaBytes, coverBytes, trackProgress, stagingPaths));
  }
  return null;
}

function accountStorage(db, root, mediaBytes, coverBytes, trackProgress, stagingPaths) {
  const staging = measureTabTraceSync('budget.staging-files', () => fileSizes(new Directory(root, 'staging')));
  if (stagingPaths) {
    for (const uri of staging.keys()) {
      const path = uri.match(/\/(staging\/[a-f0-9-]+\.part)$/)?.[1];
      if (path) stagingPaths.push(path);
    }
  }
  const lyricsBytes = measureTabTraceSync('budget.lyrics-bytes', () => db.getFirstSync(
    'SELECT coalesce(sum(length(CAST(result AS BLOB))), 0) AS bytes FROM lyrics',
  ).bytes);
  const ordinary = measureTabTraceSync('budget.audio-cache-files', () => cache?.files() || new Map());
  // The downloads and settings screens show live counts between inventories.
  const live = trackProgress ? [] : null;
  const knownOperations = live && new Set();
  let transferBytes = sum(staging.values()) + nativeBytes;
  let cacheBytes = sum(ordinary.values());
  let reservedBytes = 0;
  for (const row of transferRows(db)) {
    const stage = offlineFile(row.staging_path);
    const final = offlineFile(row.final_path);
    const stagedBytes = staging.get(stage.uri) ?? sizeOf(stage);
    const finalBytes = sizeOf(final);
    const progress = nativeProgress.get(row.operation_id) || 0;
    // URLSession progress can briefly describe the file just moved into staging.
    if (stagedBytes || finalBytes) transferBytes -= progress;
    if (!staging.has(stage.uri)) transferBytes += stagedBytes;
    if (finalBytes) {
      mediaBytes -= finalBytes;
      transferBytes += finalBytes;
    }
    if (live) {
      knownOperations.add(row.operation_id);
      const baseline = stagedBytes + finalBytes || progress;
      live.push(() => (sizeOf(stage) + sizeOf(final) || nativeProgress.get(row.operation_id) || 0) - baseline);
    }
    const written = Math.max(stagedBytes, finalBytes) || progress;
    reservedBytes += Math.max(0, row.expected_bytes - written);
  }
  for (const reservation of reservations.values()) {
    const files = new Map(reservation.files.map((file) => [file.uri, file]));
    let written = 0;
    for (const [uri, file] of files) {
      const bytes = ordinary.get(uri) ?? sizeOf(file);
      if (ordinary.has(uri)) cacheBytes -= bytes;
      written += bytes;
    }
    const observed = written || reservation.progress;
    if (live) {
      live.push(() => (sum(reservation.files.map(sizeOf)) || reservation.progress) - observed);
    }
    transferBytes += observed;
    reservedBytes += Math.max(0, reservation.bytes - observed);
  }

  const usedBytes =
    mediaBytes + lyricsBytes + coverBytes + cacheBytes + transferBytes;
  const limitBytes =
    require('../shared/storage/settings').getSettings()?.offlineBudgetBytes ??
    DEFAULT_OFFLINE_BUDGET_BYTES;
  const freeBytes = measureTabTraceSync('budget.free-disk-space', () => Number(Paths.availableDiskSpace));
  const availableDiskBytes = Number.isFinite(freeBytes)
    ? Math.max(0, freeBytes)
    : 0;
  const accountedBytes = usedBytes + reservedBytes;
  const budgetAvailableBytes = Math.max(0, limitBytes - accountedBytes);
  const diskAvailableBytes = Math.max(
    0,
    availableDiskBytes - reservedBytes - OFFLINE_DISK_MARGIN_BYTES,
  );
  return {
    ...(live && { readProgressUsedBytes: progressReader(usedBytes, live, knownOperations) }),
    limitBytes,
    usedBytes,
    accountedBytes,
    availableDiskBytes,
    reservedBytes,
    mediaBytes,
    lyricsBytes,
    coverBytes,
    cacheBytes,
    transferBytes,
    overLimitBytes: Math.max(0, accountedBytes - limitBytes),
    availableBytes: Math.min(budgetAvailableBytes, diskAvailableBytes),
    budgetAvailableBytes,
    diskAvailableBytes,
  };
}

// The transfer deltas are valid only against the inventory that captured them.
// A changed reservation or an unaccounted native task requires a fresh inventory.
function progressReader(usedBytes, deltas, operations) {
  const revision = mediaRevision;
  const activeReservations = [...reservations.entries()];
  const knownTransfers = () => [...nativeProgress.keys()].every(id => operations.has(id));
  if (!knownTransfers()) return () => null;
  return () => {
    if (revision !== mediaRevision || !knownTransfers() || reservations.size !== activeReservations.length ||
        activeReservations.some(([key, item]) => reservations.get(key) !== item)) return null;
    return usedBytes + sum(deltas.map(delta => delta()));
  };
}

// Join simultaneous display reads only until the first directory scan starts.
// Files can change during that scan, even without an index notification.
const displayReads = new WeakMap();
const progressReads = new WeakMap();

export async function readStorageBudget(session = getOfflineSession(), { trackProgress = false } = {}) {
  if (!isOfflineSessionCurrent(session)) return null;
  const pending = trackProgress ? progressReads : displayReads;
  let read = pending.get(session);
  if (!read) {
    read = offlineDatabase()
      .finally(() => pending.delete(session))
      .then(db => readDisplayBudget(db, session, trackProgress));
    pending.set(session, read);
  }
  const budget = await read;
  return budget && isOfflineSessionCurrent(session) ? { ...budget } : null;
}

async function readDisplayBudget(db, session, trackProgress) {
  if (!isOfflineSessionCurrent(session)) return null;
  const budget = await inventory(db, session, 'budget.read', trackProgress);
  if (!budget || !isOfflineSessionCurrent(session)) return null;
  const { waitingForSpace, waitingForNetwork } = db.getFirstSync(
    `SELECT count(*) FILTER (WHERE schedule_state='space') AS waitingForSpace,
            count(*) FILTER (WHERE schedule_state='network') AS waitingForNetwork
     FROM job WHERE owner=? AND activation_id=? AND schedule_state IN ('space','network')`,
    ownerKey(session.owner),
    session.activationId,
  );
  return {
    ...budget,
    waitingForSpace,
    waitingForNetwork,
    pauseReason:
      budget.overLimitBytes || waitingForSpace
        ? 'space'
        : waitingForNetwork
          ? 'network'
          : null,
  };
}

export function budgetMediaKey(owner, trackId, version) {
  return JSON.stringify([
    owner.origin,
    String(owner.userId),
    String(trackId),
    version,
  ]);
}

export function hasActiveMediaTransfer(db, owner, trackId, version) {
  return !!db.getFirstSync(
    "SELECT 1 FROM job WHERE owner=? AND track_id=? AND version=? AND state IN ('transferring','verifying') LIMIT 1",
    ownerKey(owner),
    String(trackId),
    version,
  );
}

function cleanupCompletedStaging(db, stagingPaths) {
  let removed = false;
  // Successful publication moves the .part file away. Only check files
  // seen in this inventory, even when thousands of old rows retain paths.
  for (let start = 0; start < stagingPaths.length; start += 256) {
    const batch = stagingPaths.slice(start, start + 256);
    for (const { staging_path: path } of db.getAllSync(
      `SELECT staging_path FROM job WHERE state='ready'
       AND staging_path IN (${batch.map(() => '?').join(',')})`, ...batch,
    )) {
      try {
        const file = offlineFile(path);
        if (file.exists) {
          file.delete();
          removed = true;
        }
      } catch {
        /* Leave space charged until cleanup can be retried. */
      }
    }
  }
  return removed;
}

// All admissions, including the ordinary cache, go through this process-wide
// queue. The final eligibility check and commit must be synchronous.
export function withStorageAdmission(
  session,
  bytes,
  commit,
  {
    background = false,
    trackId,
    reclaim = true,
    allowEviction = true,
    eligible = () => true,
    inspect = () => null,
  } = {},
) {
  const result = tail.then(async () => {
    if (!isOfflineSessionCurrent(session)) return null;
    const db = await offlineDatabase();
    const allowed = () => isOfflineSessionCurrent(session) && eligible(db);
    if (!allowed()) return null;
    const existing = inspect(db);
    if (existing) return existing;
    const readBudget = stagingPaths => inventory(
      db, session, bytes === 0 ? 'budget.enforce-limit' : 'budget.reserve-space', false, stagingPaths,
    );
    const fits = (state) => state && (
      bytes > 0
        ? bytes <= state.availableBytes
        : state.overLimitBytes === 0 &&
            state.availableDiskBytes >=
              state.reservedBytes + OFFLINE_DISK_MARGIN_BYTES
    );
    const stagingPaths = [];
    let state = await readBudget(stagingPaths);
    if (!state || !allowed()) return null;
    const ready = inspect(db);
    if (ready) return ready;
    if (fits(state)) return commit(db);
    if (!allowEviction) return null;
    if (cleanupCompletedStaging(db, stagingPaths)) state = await readBudget();
    if (!state || !allowed()) return null;
    if (cache && state.cacheBytes > 0 && !fits(state) && cache.canEvict?.() !== false) {
      const shortage = Math.max(
        0,
        state.accountedBytes + bytes - state.limitBytes,
        bytes +
          state.reservedBytes +
          OFFLINE_DISK_MARGIN_BYTES -
          state.availableDiskBytes,
      );
      await cache.evict((freedBytes) => freedBytes >= shortage);
      state = await readBudget();
    }
    if (reclaim && reclaimWave && allowed() && !fits(state)) {
      await reclaimWave(session, async () => {
        state = await readBudget();
        return !allowed() || fits(state);
      }, { background, trackId });
    }
    if (!allowed()) return null;
    return inspect(db) || (fits(state) ? commit(db) : null);
  });
  tail = result.catch(() => {});
  return result;
}

export function reserveCacheTransfer(
  session,
  owner,
  trackId,
  version,
  bytes,
  eligible,
) {
  const key = budgetMediaKey(owner, trackId, version);
  return withStorageAdmission(
    session,
    bytes,
    () => {
      const reservation = {
        bytes,
        files: [],
        progress: 0,
        lastProgressEvent: 0,
      };
      reservations.set(key, reservation);
      return {
        setFiles(...files) {
          reservation.files = files;
        },
        recordProgress(written) {
          if (reservations.get(key) !== reservation) return;
          reservation.progress = Math.max(
            reservation.progress,
            Math.min(bytes, written),
          );
          const now = Date.now();
          if (
            now - reservation.lastProgressEvent >= 1000 &&
            isOfflineSessionCurrent(session)
          ) {
            reservation.lastProgressEvent = now;
            notifyOfflineIndex({ type: 'transfer-progress', session });
          }
        },
        release() {
          if (reservations.get(key) !== reservation) return;
          reservations.delete(key);
          if (isOfflineSessionCurrent(session))
            notifyOfflineIndex({ type: 'budget', session, releasedTrackId: String(trackId) });
        },
      };
    },
    {
      reclaim: false,
      eligible: (db) =>
        eligible() &&
        !reservations.has(key) &&
        !hasActiveMediaTransfer(db, owner, trackId, version),
    },
  );
}

export const hasCacheReservation = (owner, trackId, version) =>
  reservations.has(budgetMediaKey(owner, trackId, version));

export function enforceStorageBudget(session = getOfflineSession()) {
  return withStorageAdmission(session, 0, () => true);
}
