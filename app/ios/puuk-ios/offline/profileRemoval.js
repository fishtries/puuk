import { logout, SERVER_URL } from '../shared/api/api';
import { clearProfileCatalog, getCacheKey } from '../shared/api/apiCache';
import { removeItemAsync } from '../features/search/historyStorage';
import audioCache from '../utils/audioCache';
import { offlineCoverFile } from './artworkFiles';
import { finishProfileCleanup } from './index';
import { isOfflineSessionCurrent, ownerKey } from './session';
import { offlineDatabase } from './storage';

// Several features create their tables on first use. Never drop a shared
// table, delete the whole directory or use a user ID without its server.
const profileTables = [
  'collection', 'collection_revision', 'saved_collection', 'retention_reason',
  'job', 'media', 'lyrics', 'track_version', 'track_version_revision',
  'download_exclusion', 'media_cleanup_pending', 'media_superseded_pending',
  'wave_state', 'wave_openings', 'wave_reserve', 'offline_wave_plan', 'genre_projection',
  'outbox_entry', 'outbox_rating', 'outbox_rating_projection', 'outbox_rating_snapshot',
  'outbox_cooldown', 'activation',
];

function removeRows(db, session) {
  const owner = ownerKey(session.owner);
  let status = 'changed';
  db.execSync('PRAGMA secure_delete = ON');
  db.withTransactionSync(() => {
    const active = db.getFirstSync('SELECT owner, activation_id FROM activation WHERE singleton=1');
    if (active?.owner !== owner || active.activation_id !== session.activationId) return;
    // A transfer can still be writing to a staging path outside SQLite.
    if (db.getFirstSync(
      "SELECT 1 FROM job WHERE owner=? AND state IN ('transferring','verifying') LIMIT 1", owner,
    )) {
      status = 'busy';
      return;
    }

    db.runSync('CREATE TABLE IF NOT EXISTS media_cleanup (path TEXT PRIMARY KEY, owner TEXT NOT NULL)');
    db.runSync(`INSERT OR IGNORE INTO media_cleanup (path, owner)
      SELECT path, owner FROM media WHERE owner=?
      UNION ALL SELECT staging_path, owner FROM job WHERE owner=? AND staging_path IS NOT NULL
      UNION ALL SELECT final_path, owner FROM job WHERE owner=? AND final_path IS NOT NULL`,
      owner, owner, owner);
    // Refuse ambiguous paths before deleting anything, even with a damaged index.
    const shared = db.getFirstSync(`SELECT 1 FROM media_cleanup WHERE owner=? AND path IN (
      SELECT path FROM media WHERE owner<>?
      UNION ALL SELECT staging_path FROM job WHERE owner<>?
      UNION ALL SELECT final_path FROM job WHERE owner<>?
    ) LIMIT 1`, owner, owner, owner, owner);
    if (shared) throw new Error('Offline file has multiple owners');
    const tracks = db.getAllSync(`SELECT track_id FROM media WHERE owner=?
      UNION SELECT track_id FROM track_version WHERE owner=?
      UNION SELECT track_id FROM job WHERE owner=?`, owner, owner, owner);
    for (const { track_id: id } of tracks) {
      const cover = offlineCoverFile(session.owner, id);
      db.runSync('INSERT OR IGNORE INTO media_cleanup VALUES (?, ?)', 'covers/' + cover.name, owner);
    }
    const tables = new Set(db.getAllSync("SELECT name FROM sqlite_master WHERE type='table'").map(row => row.name));
    for (const table of profileTables) {
      if (tables.has(table)) db.runSync('DELETE FROM ' + table + ' WHERE owner=?', owner);
    }
    status = 'removed';
  });
  return status;
}

export async function removeLocalProfile(session) {
  if (!isOfflineSessionCurrent(session)) return { status: 'changed' };
  const db = await offlineDatabase();
  if (!isOfflineSessionCurrent(session) || session.owner.origin !== SERVER_URL) return { status: 'changed' };
  const status = removeRows(db, session);
  if (status !== 'removed') return { status };

  // No await between checking the activation, committing and closing access.
  // The existing logout path also preserves pending server revocations.
  const signedOut = logout();
  const { origin, userId } = session.owner;
  const [exit, audio, history, catalog, files] = await Promise.allSettled([
    signedOut,
    audioCache.clear(session.owner),
    removeItemAsync(getCacheKey('search-history', origin, userId)),
    Promise.resolve().then(() => clearProfileCatalog({ serverUrl: origin, userId })),
    finishProfileCleanup(db, session),
  ]);
  const incomplete = [exit, audio, history, catalog, files].some(result => result.status === 'rejected') ||
    audio.value.failedFiles || audio.value.skippedFiles || catalog.value.failedFiles ||
    files.value.pending || files.value.busy;
  return {
    status: incomplete ? 'partial' : 'removed',
    logout: exit.status === 'fulfilled' ? exit.value : 'storageFailed',
  };
}
