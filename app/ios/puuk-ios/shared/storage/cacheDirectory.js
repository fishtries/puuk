import { Directory, Paths } from 'expo-file-system';

// Only these two directories contain entirely replaceable data. In particular,
// the offline library, its outbox and the SQLite directory stay in Documents.
export function migrateDocumentCache(name) {
  if (name !== 'audio-cache' && name !== 'catalog-cache') throw new Error('Unknown cache');
  const target = new Directory(Paths.cache, name);
  try {
    const old = new Directory(Paths.document, name);
    if (old.uri === target.uri || !old.exists) return target;
    if (target.exists) {
      // A downgrade may have recreated the old cache. Mixing snapshots could
      // restore entries cleared by this version or replace newer data.
      old.delete();
    } else {
      // One rename on the same volume, before any reader or writer can start.
      // Expo changes old.uri on success, so never delete old after the move.
      const parent = new Directory(Paths.cache);
      if (!parent.exists) parent.create({ intermediates: true, idempotent: true });
      old.moveSync(parent, { overwrite: false });
    }
  } catch {
    // Keep serving from Caches. Retry legacy cleanup on the next launch.
    console.warn('[Storage] Could not migrate ' + name);
  }
  return target;
}
