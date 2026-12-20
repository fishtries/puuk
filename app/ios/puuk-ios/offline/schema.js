// Older databases create these tables only when the feature is first used.
// If creating them at open fails, playback and activation can still proceed.
// Retry before any transaction that needs the tables, so a rollback cannot
// undo their creation after we've marked the database ready.
function featureTables(sql) {
  const deferred = new WeakSet();
  return {
    sql,
    defer(db) { deferred.add(db); },
    ensure(db) {
      if (!deferred.has(db)) return;
      db.execSync(sql);
      deferred.delete(db);
    },
  };
}

export const versionRevisions = featureTables(`CREATE TABLE IF NOT EXISTS track_version_revision (
  owner TEXT NOT NULL, track_id TEXT NOT NULL, revision INTEGER NOT NULL,
  PRIMARY KEY(owner, track_id)
)`);

export const retainedCollections = featureTables(`CREATE TABLE IF NOT EXISTS retention_reason (
  owner TEXT NOT NULL, track_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
  track TEXT, PRIMARY KEY(owner, track_id, kind, id)
);
CREATE TABLE IF NOT EXISTS saved_collection (
  owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
  PRIMARY KEY(owner, kind, id)
)`);
