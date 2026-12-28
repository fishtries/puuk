import {
  saveOfflineCollection,
  removeOfflineCollection,
  releaseRetentionForCleanup,
  reconcileRetention,
  listReasonTracks,
  setRetentionReason,
  listRetentionReasons,
  collectionProgress,
} from '..';
import {
  batchBackgroundDownloads,
  enqueueBackgroundDownload,
  enqueueBackgroundDownloads,
  cancelBackgroundDownload,
} from '../../downloads/runtime';
import { overlayFavorites } from '../runtime';
import { cleanupUnretainedMedia, displayTrack, readPlayableIds, readMediaKey } from '../..';
import { notePlayableChange } from '../../playableFiles';
import { notifyOfflineIndex, ownerKey } from '../../session';

let mockDb,
  mockCurrent = true,
  mockJobs = [],
  mockReady = new Set();
jest.mock('../../storage', () => ({ offlineDatabase: async () => mockDb }));
jest.mock('../../playableFiles', () => ({ notePlayableChange: jest.fn() }));
jest.mock('../../session', () => ({
  ownerKey: (o) => JSON.stringify([o.origin, o.userId]),
  notifyOfflineIndex: jest.fn(),
}));
jest.mock('../../downloads/runtime', () => ({
  batchBackgroundDownloads: jest.fn(work => work()),
  enqueueBackgroundDownload: jest.fn(async () => ({ status: 'queued' })),
  enqueueBackgroundDownloads: jest.fn(),
  cancelBackgroundDownload: jest.fn(async () => true),
}));
jest.mock('../..', () => ({
  excludedDownloads: async (session) => new Set(mockDb.getAllSync(
    'SELECT track_id FROM download_exclusion WHERE owner=?',
    JSON.stringify([session.owner.origin, session.owner.userId]),
  ).map(row => row.track_id)),
  isOfflineSessionCurrent: () => mockCurrent,
  displayTrack: jest.fn((track) =>
    track && track.id != null ? { id: track.id, title: track.title } : null),
  cancellableDownloadJobId: async (_, id) =>
    mockJobs.find(job => job.trackId === id && job.state !== 'ready')?.jobId ?? null,
  readDownloadStates: async () => new Map(mockJobs.map(job => [String(job.trackId), job.state])),
  cleanupUnretainedMedia: jest.fn(async () => true),
  retryMediaCleanup: jest.fn(async () => {}),
  readCollectionPlayableIds: async (_session, ids) => new Set(ids.filter(id => mockReady.has(id))),
  readPlayableIds: jest.fn(async (_session, ids, files) => {
    for (const id of ids) if (mockReady.has(id)) files.rows.set(id, { track_id: id });
  }),
  withMediaKeyReader: work => work(jest.requireMock('../..').readMediaKey),
  readMediaKey: jest.fn(async (_session, id) =>
    mockReady.has(String(id)) ? { trackId: id } : null),
}));
jest.mock('../../outbox/runtime', () => ({
  getRatingOverlay: jest.fn(),
  captureFavoritesSnapshotGuard: () => () => true,
}));
const session = {
  owner: { origin: 'https://test', userId: '1' },
  activationId: 'a',
};
const a = { kind: 'playlist', collectionId: 'a' },
  b = { kind: 'album', collectionId: 'b' };
const one = { id: '1', title: 'one' },
  two = { id: '2', title: 'two' };
const watcher = () => ({
  session, current: () => mockCurrent, rows: new Map(), watched: new Set(), dirty: new Set(),
});
beforeEach(() => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(
    'CREATE TABLE activation(singleton INTEGER, owner TEXT, activation_id TEXT); CREATE TABLE collection(owner TEXT, kind TEXT, id TEXT, title TEXT, tracks TEXT, updated_at INTEGER, PRIMARY KEY(owner,kind,id));',
  );
  db.exec('CREATE TABLE download_exclusion(owner TEXT, track_id TEXT, cleanup_after INTEGER, PRIMARY KEY(owner,track_id))');
  db.exec(`CREATE TABLE retention_reason (
    owner TEXT NOT NULL, track_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
    track TEXT, PRIMARY KEY(owner, track_id, kind, id)
  );
  CREATE TABLE saved_collection (
    owner TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
    PRIMARY KEY(owner, kind, id)
  );
  CREATE INDEX reason_collection ON retention_reason(owner, kind, id, track_id);`);
  db.prepare('INSERT INTO activation VALUES (1, ?, ?)').run(
    JSON.stringify(['https://test', '1']),
    'a',
  );
  mockDb = {
    execSync: (sql) => db.exec(sql),
    getFirstSync: (sql, ...args) => db.prepare(sql).get(...args),
    getAllSync: (sql, ...args) => db.prepare(sql).all(...args),
    runSync: (sql, ...args) => db.prepare(sql).run(...args),
    withTransactionSync: (work) => {
      db.exec('BEGIN');
      try {
        work();
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    },
  };
  mockCurrent = true;
  mockJobs = [];
  mockReady = new Set();
  jest.clearAllMocks();
  enqueueBackgroundDownloads.mockResolvedValue(false);
});
test('persists ordered repeated tracks, accepts empty success, and rejects invalid response', async () => {
  await saveOfflineCollection(session, a, {
    title: 'A',
    tracks: [one, two, one],
  });
  const read = () =>
    JSON.parse(mockDb.getFirstSync('SELECT tracks FROM collection').tracks).map(
      (t) => t.id,
    );
  expect(read()).toEqual(['1', '2', '1']);
  expect(
    await saveOfflineCollection(session, a, { title: 'A', tracks: [one, {}] }),
  ).toBe(false);
  expect(read()).toEqual(['1', '2', '1']);
  await saveOfflineCollection(session, a, { title: 'A', tracks: [] });
  expect(read()).toEqual([]);
});
test('shared collection and like reasons protect job when one collection is removed', async () => {
  await saveOfflineCollection(session, a, { title: 'A', tracks: [one] });
  await saveOfflineCollection(session, b, { title: 'B', tracks: [one] });
  await setRetentionReason(
    session,
    one,
    { kind: 'like', collectionId: 'local' },
    true,
  );
  mockJobs = [{ trackId: '1', jobId: 'job', state: 'transferring' }];
  await removeOfflineCollection(session, a);
  await removeOfflineCollection(session, b);
  expect(await listRetentionReasons(session, '1')).toEqual([
    { kind: 'like', collectionId: 'local' },
  ]);
  expect(cancelBackgroundDownload).not.toHaveBeenCalled();
  await setRetentionReason(
    session,
    one,
    { kind: 'like', collectionId: 'local' },
    false,
  );
  expect(cancelBackgroundDownload).toHaveBeenCalledWith(session, 'job');
});
test('counts ready immediately after restart and fences changed owner', async () => {
  mockReady.add('1');
  mockJobs = [{ trackId: '2', state: 'transferring' }];
  expect(await collectionProgress(session, [one, two, one])).toMatchObject({
    ready: 2,
    total: 3,
  });
  mockCurrent = false;
  expect(
    await saveOfflineCollection(session, a, { title: 'A', tracks: [one] }),
  ).toBe(false);
  expect(enqueueBackgroundDownload).not.toHaveBeenCalled();
});
test('pending overlay preserves duplicates and does not lose local likes', () => {
  expect(
    overlayFavorites(
      [one, two, one],
      [
        { trackId: '2', rating: 'neutral', state: 'pending' },
        { trackId: '3', rating: 'like', state: 'pending', track: { id: '3' } },
      ],
    ).map((t) => t.id),
  ).toEqual(['1', '1', '3']);
});

test('stale collection response cannot replace a newer snapshot or resurrect a removed selection', async () => {
  await saveOfflineCollection(session, a, { title: 'first', tracks: [one] });
  const oldRevision = mockDb.getFirstSync(
    'SELECT updated_at FROM collection',
  ).updated_at;
  await saveOfflineCollection(session, a, { title: 'new', tracks: [two] });
  expect(
    await saveOfflineCollection(
      session,
      a,
      { title: 'late', tracks: [] },
      {
        expectedUpdatedAt: oldRevision,
        replaceSnapshot: true,
        requireSaved: true,
      },
    ),
  ).toBe(false);
  expect(
    JSON.parse(mockDb.getFirstSync('SELECT tracks FROM collection').tracks)[0]
      .id,
  ).toBe('2');
  await removeOfflineCollection(session, a);
  expect(
    await saveOfflineCollection(
      session,
      a,
      { title: 'late', tracks: [one] },
      {
        expectedUpdatedAt: null,
        replaceSnapshot: true,
        requireSaved: true,
      },
    ),
  ).toBe(false);
});

test('restores a large collection in batches and preserves repeated entries across batches', async () => {
  const tracks = Array.from({ length: 513 }, (_, index) => ({ id: index, title: String(index) }));
  tracks.push({ id: 0, title: 'Updated' });
  mockReady = new Set(tracks.map(track => String(track.id)));
  const write = jest.spyOn(mockDb, 'runSync');
  const reads = jest.spyOn(mockDb, 'getAllSync');
  await saveOfflineCollection(session, a, { title: 'Favorites', tracks }, { includeExcluded: true });
  expect(displayTrack).toHaveBeenCalledTimes(tracks.length);
  expect(readMediaKey).toHaveBeenCalledTimes(513);
  expect(reads.mock.calls.filter(([sql]) => sql.includes('FROM retention_reason') && sql.includes('LIMIT 1'))).toHaveLength(9);
  expect(reads.mock.calls.filter(([sql]) => sql.includes('DELETE FROM download_exclusion'))).toHaveLength(3);
  const retained = mockDb.getAllSync('SELECT track_id, track FROM retention_reason');
  expect(retained).toHaveLength(513);
  expect(JSON.parse(retained.find(row => row.track_id === '0').track).title).toBe('Updated');
  expect(JSON.parse(mockDb.getFirstSync('SELECT tracks FROM collection').tracks)).toEqual(tracks);
  expect(write.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO retention_reason'))).toHaveLength(3);
});

test.each([true, false])('large unique snapshots store exact display JSON, native JSONB enabled=%s', async binary => {
  let available = false;
  try {
    available = mockDb.getFirstSync("SELECT json(value) AS doc FROM jsonb_each('[{}]')").doc === '{}';
  } catch { /* also exercise the fallback on older SQLite versions */ }
  const query = mockDb.getFirstSync;
  const probe = jest.fn();
  mockDb.getFirstSync = (sql, ...args) => {
    if (sql.includes('jsonb_each')) {
      probe();
      if (!binary) throw new Error('no such table: jsonb_each');
    }
    return query(sql, ...args);
  };
  const tracks = Array.from({ length: 520 }, (_, i) => ({
    id: 't-' + i,
    title: 'Трек «' + i + '» 🎧\t "test"\n\u0000',
    stream_url: '/private',
  }));
  mockReady = new Set(tracks.map(t => t.id));
  const write = jest.spyOn(mockDb, 'runSync');
  await saveOfflineCollection(session, a, { title: 'Big', tracks }, { files: watcher() });
  const inserted = write.mock.calls.filter(([sql]) => sql.startsWith('INSERT INTO retention_reason'));
  expect(inserted).toHaveLength(1);
  expect(inserted[0][0]).toContain(binary && available ? 'jsonb_each(' : 'json_each(');
  const expected = tracks.map(({ id, title }) => JSON.stringify({ id, title }));
  const saved = mockDb.getAllSync('SELECT track FROM retention_reason ORDER BY rowid');
  expect(saved.map(row => row.track)).toEqual(expected);
  expect(mockDb.getFirstSync('SELECT tracks FROM collection').tracks).toBe('[' + expected.join(',') + ']');
  expect(mockDb.getFirstSync("SELECT count(*) AS n FROM retention_reason WHERE typeof(track) <> 'text'").n).toBe(0);
  const changed = [...tracks].reverse();
  changed[1] = { ...changed[1], title: 'Новое название 🎸' };
  await saveOfflineCollection(session, a, { title: 'New', tracks: changed }, { files: watcher() });
  expect(probe).toHaveBeenCalledTimes(1);
  expect(JSON.parse(mockDb.getFirstSync('SELECT track FROM retention_reason WHERE track_id=?', changed[1].id).track))
    .toEqual({ id: changed[1].id, title: changed[1].title });
  write.mockClear();
  tracks[0] = { ...tracks[0], id: 'юникод' };
  await saveOfflineCollection(session, a, { title: 'Other', tracks }, { files: watcher() });
  expect(write.mock.calls.some(([sql]) => /jsonb?_each/.test(sql))).toBe(false);
  expect(await listReasonTracks(session, a)).toContain('юникод');
  expect(await listReasonTracks(session, a)).not.toContain('t-0');
});

test('an explicit download can seed a missing snapshot without overwriting a newer one', async () => {
  const options = { replaceSnapshot: false, initializeSnapshot: true, snapshotTracks: [one] };
  await saveOfflineCollection(session, a, { title: 'Favorites', tracks: [one, two] }, options);
  const read = () => mockDb.getFirstSync('SELECT tracks, updated_at FROM collection');
  expect(JSON.parse(read().tracks)).toEqual([one]);
  expect(enqueueBackgroundDownload).toHaveBeenCalledWith(session, two, 'playlist:a');

  await saveOfflineCollection(session, a, { title: 'Updated', tracks: [two] });
  const newer = read();
  await saveOfflineCollection(session, a, { title: 'Favorites', tracks: [one, two] }, options);
  expect(read()).toEqual(newer);
});

test('equal snapshots advance the revision and still recover a lost file', async () => {
  const collection = { title: 'A', tracks: [one, two] };
  const revision = () => mockDb.getFirstSync('SELECT updated_at FROM collection').updated_at;
  mockReady = new Set(['1', '2']);
  await saveOfflineCollection(session, a, collection);
  const before = revision();
  mockReady.delete('2');
  const options = { expectedUpdatedAt: before, replaceSnapshot: true, requireSaved: true };
  expect(await saveOfflineCollection(session, a, collection, options)).toBe(true);
  expect(revision()).toBeGreaterThan(before);
  expect(await saveOfflineCollection(session, a, collection, options)).toBe(false);
  expect(notifyOfflineIndex).toHaveBeenCalledTimes(2);
  expect(notifyOfflineIndex).toHaveBeenLastCalledWith({
    type: 'collection', session, ...a, snapshotChanged: true,
  });
  expect(enqueueBackgroundDownload).toHaveBeenCalledTimes(1);
  expect(enqueueBackgroundDownload).toHaveBeenCalledWith(session, two, 'playlist:a');
});

test('one refresh shares verified paths, still repairs changed files and cleans released tracks', async () => {
  mockReady = new Set(['1', '2']);
  const files = { rows: new Map(), watched: new Set(), dirty: new Set() };
  await saveOfflineCollection(session, a, { tracks: [one, two] }, { files });
  await saveOfflineCollection(session, b, { tracks: [two] }, { files });
  await reconcileRetention(session, { files });
  expect(readPlayableIds.mock.calls).toEqual([[session, ['1', '2'], expect.anything()]]);
  expect(readMediaKey).not.toHaveBeenCalled();
  mockReady.delete('2');
  files.dirty.add('2');
  await reconcileRetention(session, { files });
  expect(readPlayableIds).toHaveBeenLastCalledWith(session, ['2'], expect.anything());
  expect(enqueueBackgroundDownload).toHaveBeenCalledWith(session, two, 'album:b');
  await saveOfflineCollection(session, a, { tracks: [] }, { files });
  expect(cleanupUnretainedMedia).toHaveBeenCalledWith(session, '1');
  expect(cleanupUnretainedMedia).not.toHaveBeenCalledWith(session, '2');
});

test('a replacement arriving during a batch makes the current media row authoritative', async () => {
  const files = { rows: new Map(), watched: new Set(), dirty: new Set() };
  readPlayableIds.mockImplementationOnce(async (_, ids, batch) => {
    files.dirty.add('1');
    for (const id of ids) batch.rows.set(id, { track_id: id });
  });
  await saveOfflineCollection(session, a, { tracks: [one, two] }, { files });
  expect(readMediaKey.mock.calls).toEqual([[session, '1']]);
  expect(enqueueBackgroundDownload).toHaveBeenCalledTimes(1);
  expect(enqueueBackgroundDownload).toHaveBeenCalledWith(session, one, 'playlist:a');
  enqueueBackgroundDownload.mockClear();
  await reconcileRetention(session, { trackId: '2' });
  expect(enqueueBackgroundDownload.mock.calls).toEqual([[session, two, 'playlist:a']]);
});

test('one refresh shares clean misses but retries jobs and checks a later publication or removal', async () => {
  const files = watcher();
  const collection = { tracks: [one, two] };
  await saveOfflineCollection(session, a, collection, { files });
  await saveOfflineCollection(session, b, collection, { files });
  await reconcileRetention(session, { files });
  expect(readPlayableIds).toHaveBeenCalledTimes(1);
  expect(readPlayableIds.mock.calls[0][2].includeVersion).toBe(true);
  expect(readMediaKey).not.toHaveBeenCalled();
  expect(enqueueBackgroundDownload.mock.calls.map(([, track]) => track.id)).toEqual(['1', '2', '1', '2', '1', '2']);

  enqueueBackgroundDownload.mockClear();
  mockReady.add('1');
  files.dirty.add('1');
  await reconcileRetention(session, { files });
  expect(readPlayableIds).toHaveBeenLastCalledWith(session, ['1'], expect.anything());
  expect(enqueueBackgroundDownload.mock.calls).toEqual([[session, two, 'album:b']]);
  mockReady.delete('1');
  files.dirty.add('1');
  await reconcileRetention(session, { files });
  expect(readPlayableIds).toHaveBeenCalledTimes(3);
  expect(enqueueBackgroundDownload).toHaveBeenCalledWith(session, one, 'album:b');
  await reconcileRetention(session, { files: watcher() });
  expect(readPlayableIds).toHaveBeenLastCalledWith(session, ['1', '2'], expect.anything());
});

test('batches consecutive clean misses while preserving priority, ordering and the final duplicate', async () => {
  const files = watcher();
  await saveOfflineCollection(session, b, { tracks: [two] });
  enqueueBackgroundDownload.mockClear();
  readMediaKey.mockClear();
  mockReady.add('4');
  mockDb.runSync("INSERT INTO download_exclusion VALUES (?,'3',0)", ownerKey(session.owner));
  const tracks = Array.from({ length: 134 }, (_, index) => ({ id: String(index), title: String(index) }));
  const last = { id: '0', title: 'Last' };
  enqueueBackgroundDownloads.mockImplementation(async (_, entries, eligible) => eligible());
  await saveOfflineCollection(session, a, { tracks: [...tracks, last] }, { files });
  const groups = enqueueBackgroundDownloads.mock.calls.map(([, entries]) => entries);
  expect(groups.map(group => group.length)).toEqual([3, 59, 64, 6]);
  expect(groups.flat()).toEqual(tracks.filter(t => !['3', '4'].includes(t.id)).map(track => {
    if (track.id === '0') return { track: last, reason: 'playlist:a' };
    if (track.id === '2') return { track: two, reason: 'album:b' };
    return { track, reason: 'playlist:a' };
  }));
  expect(enqueueBackgroundDownload).not.toHaveBeenCalled();
  expect(readMediaKey).not.toHaveBeenCalled();
});

test('a publication while waiting for the scheduler rechecks even the first miss', async () => {
  const files = watcher();
  enqueueBackgroundDownloads.mockImplementationOnce(async (_, entries, eligible) => {
    expect(eligible()).toBe(true);
    mockReady.add('1');
    files.dirty.add('1');
    expect(eligible()).toBe(false);
    return false;
  });
  await saveOfflineCollection(session, a, { tracks: [one, two] }, { files });
  expect(enqueueBackgroundDownloads).toHaveBeenCalledTimes(1);
  expect(readMediaKey.mock.calls).toEqual([[session, '1']]);
  expect(enqueueBackgroundDownload.mock.calls).toEqual([[session, two, 'playlist:a']]);
});

test('a reason released while waiting for the scheduler invalidates the whole group', async () => {
  const files = watcher();
  const three = { id: '3' };
  enqueueBackgroundDownloads.mockImplementationOnce(async (_, entries, eligible) => {
    await releaseRetentionForCleanup(session, '1', a);
    expect(eligible()).toBe(false);
    return false;
  });
  await saveOfflineCollection(session, a, { tracks: [one, two, three] }, { files });
  expect(enqueueBackgroundDownloads).toHaveBeenCalledTimes(1);
  expect(cleanupUnretainedMedia.mock.calls).toEqual([[session, '1']]);
  expect(enqueueBackgroundDownload.mock.calls).toEqual([
    [session, two, 'playlist:a'], [session, three, 'playlist:a'],
  ]);
});

test('a closed watcher falls back to individual reads while a changed session stops the batch', async () => {
  const files = watcher();
  enqueueBackgroundDownloads.mockImplementationOnce(async (_, entries, eligible) => {
    files.current = () => false;
    mockReady.add('2');
    return eligible();
  });
  await saveOfflineCollection(session, a, { tracks: [one, two] }, { files });
  expect(readMediaKey.mock.calls).toEqual([[session, '1'], [session, '2']]);
  expect(enqueueBackgroundDownload.mock.calls).toEqual([[session, one, 'playlist:a']]);
  mockReady.clear();
  enqueueBackgroundDownload.mockClear();
  enqueueBackgroundDownloads.mockImplementationOnce(async (_, entries, eligible) => {
    mockCurrent = false;
    expect(eligible()).toBe(false);
    return false;
  });
  expect(await saveOfflineCollection(session, a, { tracks: [one, two] }, { files: watcher() })).toBe(false);
  expect(enqueueBackgroundDownload).not.toHaveBeenCalled();
});

test('a publication after a batch miss invalidates it before enqueue', async () => {
  const files = watcher();
  enqueueBackgroundDownload.mockImplementationOnce(async () => {
    mockReady.add('2');
    files.dirty.add('2');
  });
  await saveOfflineCollection(session, a, { tracks: [one, two] }, { files });
  expect(readMediaKey.mock.calls).toEqual([[session, '2']]);
  expect(enqueueBackgroundDownload.mock.calls).toEqual([[session, one, 'playlist:a']]);
});

test('a failed batch discards partial rows and leaves no clean misses for another consumer', async () => {
  const files = watcher();
  mockReady.add('2');
  readPlayableIds.mockImplementationOnce(async (_, ids, batch) => {
    batch.rows.set('1', { track_id: '1' });
    throw new Error('batch unavailable');
  });
  await saveOfflineCollection(session, a, { tracks: [one, two] }, { files });
  expect(files.checking).toBeNull();
  expect(files.rows.size).toBe(0);
  expect([...files.dirty]).toEqual(['1', '2']);
  expect(readMediaKey.mock.calls).toEqual([[session, '1'], [session, '2']]);
  expect(enqueueBackgroundDownload.mock.calls).toEqual([[session, one, 'playlist:a']]);
  await reconcileRetention(session, { files });
  expect(readPlayableIds).toHaveBeenCalledTimes(2);
  expect(files.dirty.size).toBe(0);
  expect([...files.rows.keys()]).toEqual(['2']);
});

test('a watcher closed in flight cannot report stale ready rows or misses', async () => {
  const files = watcher();
  mockReady.add('2');
  readPlayableIds.mockImplementationOnce(async (_, ids, batch) => {
    batch.rows.set('1', { track_id: '1' });
    files.current = () => false;
    files.watched.clear();
  });
  await saveOfflineCollection(session, a, { tracks: [one, two] }, { files });
  expect(files.rows.size).toBe(0);
  expect(readMediaKey.mock.calls).toEqual([[session, '1'], [session, '2']]);
  expect(enqueueBackgroundDownload.mock.calls).toEqual([[session, one, 'playlist:a']]);
});

test('final repair ignores ready paths from a closed watcher or an earlier activation', async () => {
  const files = watcher();
  mockReady.add('1');
  await saveOfflineCollection(session, a, { tracks: [one] }, { files });
  mockReady.clear();
  await reconcileRetention(session, { files: { ...files, current: () => false } });
  await reconcileRetention(session, { files: { ...files, session: { ...session, activationId: 'previous' } } });
  expect(readMediaKey.mock.calls).toEqual([[session, '1'], [session, '1']]);
  expect(enqueueBackgroundDownload.mock.calls).toEqual([
    [session, one, 'playlist:a'], [session, one, 'playlist:a'],
  ]);
});

test('ready rows skip reason reads unless cleanup removed a reason during the batch', async () => {
  const reads = jest.spyOn(mockDb, 'getAllSync');
  const reasonReads = () => reads.mock.calls.filter(([sql]) => sql.includes('FROM retention_reason') && sql.includes('LIMIT 1'));
  mockReady = new Set(['1', '2']);
  const collection = { tracks: [one, two] };
  await saveOfflineCollection(session, a, collection, { files: watcher() });
  expect(reasonReads()).toHaveLength(0);
  readPlayableIds.mockImplementationOnce(async (_, ids, batch) => {
    for (const id of ids) batch.rows.set(id, { track_id: id });
    await releaseRetentionForCleanup(session, '2', a);
  });
  await saveOfflineCollection(session, a, collection, { files: watcher() });
  expect(reasonReads()).toHaveLength(1);
  expect(cleanupUnretainedMedia.mock.calls).toEqual([[session, '2']]);
});

test('a local overlay validates the separate snapshot and can change only reasons', async () => {
  await saveOfflineCollection(session, a, { title: 'A', tracks: [one] });
  const read = () => mockDb.getFirstSync('SELECT * FROM collection');
  const before = read();
  const options = { expectedUpdatedAt: before.updated_at, snapshotTracks: [one] };
  const collection = { title: 'B', tracks: [two] };
  expect(await saveOfflineCollection(session, a, collection, { ...options, snapshotTracks: [{}] })).toBe(false);
  expect(await saveOfflineCollection(session, a, collection, { ...options, guard: () => false })).toBe(false);
  expect(await listRetentionReasons(session, '1')).toEqual([a]);
  expect(notifyOfflineIndex).toHaveBeenCalledTimes(1);
  expect(await saveOfflineCollection(session, a, collection, options)).toBe(true);
  expect(read()).toEqual(before);
  expect(await listRetentionReasons(session, '1')).toEqual([]);
  expect(await listRetentionReasons(session, '2')).toEqual([a]);
  expect(notifyOfflineIndex).toHaveBeenLastCalledWith({
    type: 'collection', session, ...a, snapshotChanged: false,
  });
});

test('an unchanged overlay skips reason writes but repairs lost, changed and truncated metadata', async () => {
  const files = watcher();
  const tracks = [one, two, { ...one, title: 'Final' }];
  mockReady.add('1');
  mockReady.add('2');
  await saveOfflineCollection(session, a, { tracks }, { files });
  const saved = mockDb.getFirstSync('SELECT * FROM collection');
  const options = { files, expectedUpdatedAt: saved.updated_at, snapshotTracks: tracks };
  mockDb.execSync(`CREATE TABLE writes(track_id TEXT);
    CREATE TRIGGER record_insert AFTER INSERT ON retention_reason BEGIN INSERT INTO writes VALUES (NEW.track_id); END;
    CREATE TRIGGER record_update AFTER UPDATE ON retention_reason BEGIN INSERT INTO writes VALUES (NEW.track_id); END;`);
  const reasonWrites = () => mockDb.getAllSync('SELECT * FROM writes').map(row => row.track_id);
  expect(await saveOfflineCollection(session, a, { tracks }, options)).toBe(true);
  expect(reasonWrites()).toHaveLength(0);
  await releaseRetentionForCleanup(session, '2', a);
  await saveOfflineCollection(session, a, { tracks }, options);
  expect(reasonWrites()).toEqual(['2']);
  expect(await listReasonTracks(session, a)).toEqual(['1', '2']);
  const changed = { ...two, title: 'Changed' };
  await saveOfflineCollection(session, a, { tracks: [tracks[2], changed] }, options);
  expect(reasonWrites()).toEqual(['2', '2']);
  const read = () => mockDb.getFirstSync("SELECT track FROM retention_reason WHERE track_id='2'").track;
  expect(JSON.parse(read())).toEqual(changed);
  mockDb.runSync("UPDATE retention_reason SET track=track||char(0)||'bad' WHERE track_id='2'");
  mockDb.execSync('DELETE FROM writes');
  await saveOfflineCollection(session, a, { tracks: [tracks[2], changed] }, options);
  expect(reasonWrites()).toEqual(['2']);
  expect(read()).toBe(JSON.stringify(changed));
  expect(mockDb.getFirstSync('SELECT * FROM collection')).toEqual(saved);
});

test.each(['guard', 'session', 'revision'])('rechecks %s after yielding during large snapshot preparation', async change => {
  const tracks = Array.from({ length: 1025 }, (_, id) => ({ id, title: String(id) }));
  let valid = true;
  const pending = saveOfflineCollection(session, a, { tracks }, {
    expectedUpdatedAt: null, replaceSnapshot: true, guard: () => valid,
  });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(displayTrack.mock.calls.length).toBeGreaterThan(0);
  expect(displayTrack.mock.calls.length).toBeLessThan(tracks.length);
  expect(mockDb.getFirstSync('SELECT * FROM collection')).toBeUndefined();
  if (change === 'guard') valid = false;
  if (change === 'session') mockCurrent = false;
  if (change === 'revision') {
    mockDb.runSync("INSERT INTO collection VALUES (?, 'playlist', 'a', 'Newer', '[]', 77)", ownerKey(session.owner));
  }
  expect(await pending).toBe(false);
  expect(mockDb.getFirstSync('SELECT * FROM retention_reason')).toBeUndefined();
  expect(mockDb.getFirstSync('SELECT * FROM saved_collection')).toBeUndefined();
  expect(notifyOfflineIndex).not.toHaveBeenCalled();
  expect(enqueueBackgroundDownload).not.toHaveBeenCalled();
});

test('restoring exclusions respects owner and input order, including repeats and ID zero', async () => {
  const tracks = [two, { id: 0 }, one, two];
  const owner = ownerKey(session.owner);
  for (const id of ['0', '2', '3']) mockDb.runSync('INSERT INTO download_exclusion VALUES (?,?,0)', owner, id);
  mockDb.runSync("INSERT INTO download_exclusion VALUES ('other','2',0)");
  await saveOfflineCollection(session, a, { tracks });
  expect(readMediaKey.mock.calls.map(([, id]) => id)).toEqual(['1']);
  expect(notePlayableChange).not.toHaveBeenCalled();
  readMediaKey.mockClear();
  await saveOfflineCollection(session, a, { tracks }, { includeExcluded: true });
  expect(notePlayableChange.mock.calls).toEqual([['2'], ['0']]);
  expect(readMediaKey.mock.calls.map(([, id]) => id)).toEqual(['0', '1', '2']);
  expect(mockDb.getAllSync('SELECT owner, track_id FROM download_exclusion ORDER BY owner')).toEqual([
    { owner, track_id: '3' }, { owner: 'other', track_id: '2' },
  ]);
});

test('release during reconciliation is visible before the next track, even for shared reasons', async () => {
  await saveOfflineCollection(session, b, { tracks: [two] });
  mockJobs = [{ trackId: '3', jobId: 'j3', state: 'transferring' }];
  enqueueBackgroundDownload.mockClear();
  enqueueBackgroundDownload.mockImplementationOnce(async () => {
    await releaseRetentionForCleanup(session, '2', b);
    await releaseRetentionForCleanup(session, '3', a);
  });
  await saveOfflineCollection(session, a, { tracks: [one, two, { id: '3' }] });
  expect(enqueueBackgroundDownload.mock.calls).toEqual([
    [session, one, 'playlist:a'], [session, two, 'playlist:a'],
  ]);
  expect(cancelBackgroundDownload).toHaveBeenCalledWith(session, 'j3');
  expect(cleanupUnretainedMedia).toHaveBeenCalledWith(session, '3');
});

test('a late write failure rolls back the snapshot, reasons, revision and exclusions together', async () => {
  await saveOfflineCollection(session, a, { tracks: [one] });
  const read = () => mockDb.getFirstSync('SELECT * FROM collection');
  const before = read();
  mockDb.runSync("INSERT INTO download_exclusion VALUES (?,'2',0)", ownerKey(session.owner));
  mockDb.execSync(`CREATE TRIGGER reject_insert BEFORE INSERT ON retention_reason
    WHEN NEW.track_id='2' BEGIN SELECT RAISE(ABORT, 'write failed'); END;`);
  await expect(saveOfflineCollection(session, a, { tracks: [two] }, { includeExcluded: true }))
    .rejects.toThrow('write failed');
  expect(read()).toEqual(before);
  expect(mockDb.getFirstSync('SELECT revision FROM collection_revision').revision).toBe(before.updated_at);
  expect(mockDb.getFirstSync('SELECT track_id FROM download_exclusion').track_id).toBe('2');
  expect(await listRetentionReasons(session, '1')).toEqual([a]);
  expect(await listRetentionReasons(session, '2')).toEqual([]);
  expect(notifyOfflineIndex).toHaveBeenCalledTimes(1);
});

test('only final per-ID changes touch reasons, even when a duplicate changed before the final entry', async () => {
  const tracks = [one, two, { id: 1, title: 'last' }];
  const options = { snapshotTracks: tracks.slice() };
  await saveOfflineCollection(session, a, { tracks }, options);
  expect(displayTrack).toHaveBeenCalledTimes(tracks.length);
  mockDb.execSync(`CREATE TABLE writes(kind TEXT, track_id TEXT);
    CREATE TRIGGER record_insert AFTER INSERT ON retention_reason BEGIN INSERT INTO writes VALUES ('insert',NEW.track_id); END;
    CREATE TRIGGER record_update AFTER UPDATE ON retention_reason BEGIN INSERT INTO writes VALUES ('update',NEW.track_id); END;
    CREATE TRIGGER record_delete AFTER DELETE ON retention_reason BEGIN INSERT INTO writes VALUES ('delete',OLD.track_id); END;`);
  const writes = () => mockDb.getAllSync('SELECT * FROM writes ORDER BY track_id');
  const read = () => JSON.parse(mockDb.getFirstSync('SELECT tracks FROM collection').tracks);
  await saveOfflineCollection(session, a, { tracks: [{ ...one, title: 'changed' }, two, tracks[2]] });
  expect(read()[0].title).toBe('changed');
  expect(writes()).toEqual([]);
  await saveOfflineCollection(session, a, { tracks: [one, { id: '3' }] }, options);
  expect(read()).toEqual(tracks);
  expect(writes()).toEqual([
    { kind: 'update', track_id: '1' },
    { kind: 'delete', track_id: '2' },
    { kind: 'insert', track_id: '3' },
  ]);
});

test('shared reasons preserve queue order on initial save, refresh, recovery and removal', async () => {
  const ten = { id: '10' };
  await saveOfflineCollection(session, b, { tracks: [two] });
  const queue = () => enqueueBackgroundDownload.mock.calls.map(([, track, reason]) => [track.id, reason]);
  enqueueBackgroundDownload.mockClear();
  const tracks = [two, ten, one, two];
  await saveOfflineCollection(session, a, { tracks });
  expect(queue()).toEqual([['2', 'album:b'], ['10', 'playlist:a'], ['1', 'playlist:a']]);
  expect(await listReasonTracks(session, a)).toEqual(['1', '10', '2']);
  const expected = [['1', 'playlist:a'], ['10', 'playlist:a'], ['2', 'album:b']];
  enqueueBackgroundDownload.mockClear();
  await saveOfflineCollection(session, a, { tracks });
  expect(queue()).toEqual(expected);
  enqueueBackgroundDownload.mockClear();
  await reconcileRetention(session);
  expect(queue()).toEqual(expected);
  enqueueBackgroundDownload.mockClear();
  await removeOfflineCollection(session, a);
  expect(queue()).toEqual([['2', 'album:b']]);
  expect(cleanupUnretainedMedia.mock.calls.map(([, id]) => id)).toEqual(['1', '10']);
});

test('a session change interrupts the current batch before touching another track', async () => {
  enqueueBackgroundDownload.mockImplementationOnce(async () => { mockCurrent = false; });
  expect(await saveOfflineCollection(session, a, { tracks: [one, two] })).toBe(false);
  expect(readMediaKey.mock.calls).toEqual([[session, '1']]);
  expect(enqueueBackgroundDownload.mock.calls).toEqual([[session, one, 'playlist:a']]);
});

test('a malformed duplicate cannot be hidden by a valid final entry in a local overlay', async () => {
  await saveOfflineCollection(session, a, { tracks: [one] });
  const before = mockDb.getFirstSync('SELECT * FROM collection');
  const invalid = { ...two };
  invalid.title = invalid;
  await expect(saveOfflineCollection(session, a, { tracks: [invalid, two] }, {
    snapshotTracks: [one], expectedUpdatedAt: before.updated_at,
  })).rejects.toThrow();
  expect(mockDb.getFirstSync('SELECT * FROM collection')).toEqual(before);
  expect(await listReasonTracks(session, a)).toEqual(['1']);
  expect(notifyOfflineIndex).toHaveBeenCalledTimes(1);
});

test('a filtered reason read preserves owner, kind, collection, unique IDs and SQL order', async () => {
  const owner = ownerKey(session.owner);
  const add = (key, kind = a.kind, group = a.collectionId, user = owner) =>
    mockDb.runSync('INSERT INTO retention_reason VALUES (?,?,?,?,NULL)', user, key, kind, group);
  for (const id of ['2', '10', '1', 'отзыв "x"']) add(id);
  add('outside', a.kind, a.collectionId, 'another-owner');
  add('other-group', a.kind, 'other');
  add('other-kind', 'other');
  const requested = [2, 'отзыв "x"', 'missing', 'other-kind', 'outside', 'other-group', '10', '2'];
  expect(await listReasonTracks(session, a)).toEqual(['1', '10', '2', 'отзыв "x"']);
  expect(await listReasonTracks(session, a, requested)).toEqual(['10', '2', 'отзыв "x"']);
  expect(await listReasonTracks(session, a, [])).toEqual([]);
  mockDb.execSync('DROP INDEX reason_collection');
  const many = Array.from({ length: 4096 }, (_, i) => 'unrelated-' + i);
  expect(await listReasonTracks(session, a, [...many, ...requested])).toEqual(['10', '2', 'отзыв "x"']);
  expect(await listReasonTracks({ ...session, activationId: 'expired' }, a, requested)).toEqual([]);
  mockCurrent = false;
  expect(await listReasonTracks(session, a, requested)).toEqual([]);
});

test('only a user download can wake a paused batch when a collection is restored', async () => {
  await saveOfflineCollection(session, a, { tracks: [one] }, { includeExcluded: true });
  expect(batchBackgroundDownloads.mock.lastCall[1]?.requestedBy).toBe(session);
  await saveOfflineCollection(session, a, { tracks: [one] });
  expect(batchBackgroundDownloads.mock.lastCall[1]?.requestedBy).toBeUndefined();
  await reconcileRetention(session);
  expect(batchBackgroundDownloads.mock.lastCall[1]?.requestedBy).toBeUndefined();
});
