import { Directory, File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';
import { needsScheduleRead, retainedCollections, scheduledJob, versionRevisions } from './schema';

// Expo's document directory is fixed for this runtime. Recompute on the next
// launch so an iOS container move never reuses a previous absolute path.
let rootUri;
export function getOfflineRootUri() {
  return rootUri ??= new Directory(Paths.document, 'puuk-offline').uri;
}
export const offlineFile = (path) => {
  if (!/^(?:(?:staging|media)\/[a-f0-9-]+\.(?:part|mp3)|covers\/[a-f0-9]{64}\.jpg)$/.test(path)) {
    throw new Error('Invalid offline file path');
  }
  return new File(getOfflineRootUri(), path);
};

// This root also contains offline activations and pending user actions.
// Never relocate it to purgeable storage. Both startup paths share the
// native check and a failed check can be retried.
let protection;
export function prepareOfflineStorage() {
  const { isRunningInExpoGo, requireOptionalNativeModule } = require('expo');
  if (Platform.OS !== 'ios' || isRunningInExpoGo()) return Promise.resolve(false);
  if (!protection) {
    protection = (async () => {
      const native = requireOptionalNativeModule('PuukBackgroundDownloads');
      if (!native?.prepareStorage) throw new Error('Offline storage protection unavailable');
      await native.prepareStorage();
      return true;
    })().catch(error => {
      protection = null;
      throw Object.assign(new Error(error?.message || 'Offline storage protection failed'), {
        code: 'ERR_OFFLINE_STORAGE',
      });
    });
  }
  return protection;
}

let connection;
export function offlineDatabase() {
  if (!connection) {
    connection = (async () => {
      const root = new Directory(getOfflineRootUri());
      if (!await prepareOfflineStorage()) {
        // Expo Go and non-iOS hosts do not load the app's custom iOS module.
        root.create({ intermediates: true, idempotent: true });
        for (const name of ['staging', 'media']) {
          new Directory(root, name).create({ intermediates: true, idempotent: true });
        }
      }
      const { openDatabaseAsync } = require('expo-sqlite');
      const db = await openDatabaseAsync('index.sqlite', {}, root.uri);
      await db.execAsync(
        'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;',
      );
      const { user_version: version } = await db.getFirstAsync(
        'PRAGMA user_version',
      );
      if (version > 1) throw new Error('Unsupported offline index version');
      if (version === 0)
        await db.withTransactionAsync(() =>
          db.execAsync(`
        CREATE TABLE activation (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
          owner TEXT NOT NULL, activation_id TEXT NOT NULL
        );
        CREATE TABLE collection (
          owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
          title TEXT NOT NULL, tracks TEXT NOT NULL, updated_at INTEGER NOT NULL,
          PRIMARY KEY (owner, kind, id)
        );
        CREATE TABLE track_version (
          owner TEXT NOT NULL, track_id TEXT NOT NULL, desired_version TEXT NOT NULL,
          PRIMARY KEY (owner, track_id)
        );
        CREATE TABLE media (
          owner TEXT NOT NULL, track_id TEXT NOT NULL, version TEXT NOT NULL,
          path TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL, mime TEXT NOT NULL,
          track TEXT, verified_at INTEGER NOT NULL,
          PRIMARY KEY (owner, track_id, version)
        );
        CREATE TABLE lyrics (
          owner TEXT NOT NULL, track_id TEXT NOT NULL, version TEXT NOT NULL, result TEXT NOT NULL,
          PRIMARY KEY (owner, track_id, version)
        );
        CREATE TABLE job (
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, activation_id TEXT NOT NULL, track_id TEXT NOT NULL,
          reason TEXT NOT NULL, operation_id TEXT UNIQUE, staging_path TEXT, final_path TEXT,
          version TEXT, expected_bytes INTEGER, mime TEXT, track TEXT, verified INTEGER,
          native_session_id TEXT, native_task_id TEXT,
          state TEXT NOT NULL DEFAULT 'queued', transport TEXT NOT NULL,
          schedule_state TEXT NOT NULL DEFAULT 'queued', attempt INTEGER NOT NULL DEFAULT 0,
          next_attempt_at INTEGER NOT NULL DEFAULT 0, handled_operation TEXT,
          UNIQUE (owner, activation_id, track_id, transport)
        );
        PRAGMA user_version = 1;
      `),
        );
      await db.execAsync(`CREATE TABLE IF NOT EXISTS download_exclusion (
        owner TEXT NOT NULL, track_id TEXT NOT NULL, cleanup_after INTEGER NOT NULL,
        PRIMARY KEY(owner, track_id)
      )`);
      try {
        await db.execAsync(`${versionRevisions.sql}; ${retainedCollections.sql}`);
      } catch {
        versionRevisions.defer(db);
        retainedCollections.defer(db);
        return db;
      }
      // Build once, off the JS thread. A failed index build (e.g. low disk
      // space) must leave existing downloads accessible via the primary keys.
      try {
        await db.execAsync(`CREATE INDEX IF NOT EXISTS reason_collection
          ON retention_reason(owner, kind, id, track_id);
        CREATE INDEX IF NOT EXISTS job_transfers ON job(owner, activation_id)
          WHERE state IN ('transferring','verifying');
        CREATE INDEX IF NOT EXISTS job_schedule ON job(owner, activation_id, ${needsScheduleRead})
          WHERE transport='background' AND ${scheduledJob};
        CREATE INDEX IF NOT EXISTS media_recent
          ON media(owner, verified_at, track_id)
          WHERE verified_at < ${Number.MAX_SAFE_INTEGER};
        -- Keep budget's byte sum exact without reading every lyrics payload on each admission.
        CREATE INDEX IF NOT EXISTS lyrics_size ON lyrics(length(CAST(result AS BLOB)))`);
      } catch { /* Retry on the next open. */ }
      return db;
    })().catch((error) => {
      connection = null;
      throw error;
    });
  }
  return connection;
}
