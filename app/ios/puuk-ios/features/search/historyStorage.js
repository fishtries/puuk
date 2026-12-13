import { File, Paths } from 'expo-file-system';
import { openDatabaseAsync } from 'expo-sqlite';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const LEGACY_NAME = 'ExpoSQLiteStorage';
let connection;

// The old Expo KV database also contains unrelated preferences. Only migrate
// Puuk search keys. A restart between the two commits must preserve newer data.
async function migrateLegacyHistory(db) {
  const file = new File(Paths.document, 'SQLite', LEGACY_NAME);
  if (!file.exists) return;
  const legacy = await openDatabaseAsync(LEGACY_NAME, { useNewConnection: true });
  try {
    // An interrupted first launch of Expo's KV store can leave an empty file.
    const table = await legacy.getFirstAsync(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'storage'",
    );
    if (!table) return;
    const entries = await legacy.getAllAsync(
      "SELECT key, value FROM storage WHERE key GLOB 'puuk_cache__*__search-history'",
    );
    if (!entries.length) return;
    await legacy.execAsync('PRAGMA secure_delete = ON');
    for (const { key, value } of entries) {
      if (value != null) {
        await db.runAsync(
          'INSERT OR IGNORE INTO history (key, value, updated) VALUES (?, ?, ?)',
          key, value, Date.now(),
        );
      }
      await legacy.runAsync('DELETE FROM storage WHERE key = ? AND value IS ?', key, value);
    }
    await legacy.execAsync('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    await legacy.closeAsync();
  }
}

async function openHistory() {
  const db = await openDatabaseAsync('puuk-search-history.sqlite', {}, Paths.cache.uri);
  try {
    await db.execAsync(
      'PRAGMA secure_delete = ON; CREATE TABLE IF NOT EXISTS history (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated INTEGER NOT NULL)',
    );
    await migrateLegacyHistory(db);
    return db;
  } catch (error) {
    await db.closeAsync();
    throw error;
  }
}

function database() {
  if (!connection) {
    connection = openHistory().catch(error => {
      connection = null;
      throw error;
    });
  }
  return connection;
}

export async function prepareSearchHistory() {
  const db = await database();
  await db.runAsync('DELETE FROM history WHERE updated <= ?', Date.now() - RETENTION_MS);
  return db;
}

export async function getItemAsync(key) {
  const db = await prepareSearchHistory();
  const entry = await db.getFirstAsync('SELECT value FROM history WHERE key = ?', key);
  return entry?.value ?? null;
}

export async function setItemAsync(key, value) {
  const db = await database();
  await db.runAsync(
    'INSERT OR REPLACE INTO history (key, value, updated) VALUES (?, ?, ?)',
    key, value, Date.now(),
  );
}

export async function removeItemAsync(key) {
  const db = await database();
  await db.runAsync('DELETE FROM history WHERE key = ?', key);
}
