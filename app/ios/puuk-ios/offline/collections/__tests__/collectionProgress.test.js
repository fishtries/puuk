import { collectionProgress } from '..';
import { watchPlayableFiles } from '../..';
import { notePlayableChange } from '../../playableFiles';

const session = { owner: 'me', activationId: 'one' };
const mockFiles = new Map();
const mockCheck = jest.fn();
let mockDb;
jest.mock('../../downloads/runtime', () => ({}));
jest.mock('../../budget', () => ({}));
jest.mock('../../session', () => ({
  isOfflineSessionCurrent: () => true,
  ownerKey: (owner) => owner,
  notifyOfflineIndex: jest.fn(),
}));
jest.mock('../../storage', () => ({
  offlineDatabase: async () => mockDb,
  offlineFile: (path) => ({
    uri: path,
    exists: mockFiles.has(path),
    size: mockFiles.get(path),
    delete: () => mockFiles.delete(path),
  }),
}));
jest.mock('expo', () => ({
  requireOptionalNativeModule: () => ({ mediaMismatches: mockCheck }),
}));

let db, files;
const ids = Array.from({ length: 260 }, (_, i) => String(i));
const progress = () => collectionProgress(session, [...ids, '0'], files);
const queries = (table) =>
  mockDb.getAllSync.mock.calls.filter(([sql]) => sql.includes('FROM ' + table));
const version = (id, desired) => {
  mockDb.runSync(
    'INSERT OR REPLACE INTO track_version VALUES (?, ?, ?)',
    'me',
    id,
    desired,
  );
  notePlayableChange(id);
};

beforeEach(() => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE media (owner, track_id, path, bytes, version, verified_at);
    CREATE TABLE track_version (owner, track_id, desired_version, PRIMARY KEY(owner, track_id));
    CREATE TABLE download_exclusion (owner, track_id);
    CREATE TABLE job (owner, activation_id, track_id, transport, version, state,
      schedule_state, operation_id, staging_path, final_path, verified);
  `);
  mockDb = {
    getAllSync: jest.fn((sql, ...args) => db.prepare(sql).all(...args)),
    runSync: (sql, ...args) => db.prepare(sql).run(...args),
    withTransactionSync: (work) => work(),
  };
  mockFiles.clear();
  mockCheck
    .mockReset()
    .mockImplementation(async (paths, bytes) =>
      paths.flatMap((path, i) => (mockFiles.get(path) === bytes[i] ? [] : [i])),
    );
  for (const id of ids) {
    mockFiles.set(id, 512);
    mockDb.runSync(
      "INSERT INTO media VALUES ('me', ?, ?, 512, 'a', 1)",
      id,
      id,
    );
    mockDb.runSync(
      `INSERT INTO job (owner, activation_id, track_id, transport, version, state, schedule_state)
      VALUES ('me', 'one', ?, 'background', 'a', 'ready', 'ready')`,
      id,
    );
  }
  files = watchPlayableFiles(session, new Set(ids));
});

afterEach(() => {
  files.close();
  db.close();
});

test('checks every file on each listen without rereading healthy rows or hiding external changes', async () => {
  expect((await progress()).ready).toBe(261);
  mockDb.getAllSync.mockClear();
  mockCheck.mockClear();
  expect((await progress()).ready).toBe(261);
  expect(mockCheck.mock.calls.map(([paths]) => paths.length)).toEqual([256, 4]);
  expect(mockDb.getAllSync).not.toHaveBeenCalled();
  mockCheck.mockClear();
  mockFiles.delete('0');
  mockFiles.set('259', 1);
  const lost = await progress();
  expect(lost.ready).toBe(258);
  expect(
    lost.tracks.filter((t) => t.state === 'queued').map((t) => t.trackId),
  ).toEqual(['0', '259', '0']);
  expect(mockCheck.mock.calls).toHaveLength(2);
  expect(queries('job').map((args) => args.slice(3))).toEqual([['0', '259']]);
  db.exec("UPDATE job SET schedule_state='network' WHERE track_id='0'");
  mockDb.getAllSync.mockClear();
  const waiting = await progress();
  expect(waiting.tracks[0].state).toBe('network');
  expect(waiting.tracks.at(-1).state).toBe('network');
  expect(queries('media m')).toHaveLength(0);
  mockFiles.set('0', 1024);
  db.exec("INSERT INTO media VALUES ('me', '0', '0', 1024, 'a', 2)");
  notePlayableChange('0');
  expect((await progress()).ready).toBe(260);
});

test('an older ready job cannot mask a reservation for a missing version or its rollback', async () => {
  await progress();
  version('0', 'b');
  const waiting = await progress();
  expect(waiting.ready).toBe(259);
  expect(waiting.tracks[0].state).toBe('queued');
  expect(waiting.tracks.at(-1).state).toBe('queued');
  version('0', 'a');
  expect((await progress()).ready).toBe(261);
});

test('resolves version rollback during native verification, including an obsolete mismatch', async () => {
  await progress();
  db.exec("INSERT INTO media VALUES ('me', '0', 'new', 512, 'b', 2)");
  mockFiles.set('new', 512);
  version('0', 'b');
  await progress();
  expect(files.rows.get('0').path).toBe('new');
  mockCheck.mockImplementation(async (paths) => {
    const changed = paths.indexOf('new');
    if (changed < 0) return [];
    version('0', 'a');
    return [changed];
  });
  expect((await progress()).ready).toBe(261);
  expect(files.rows.get('0').path).toBe('0');
  expect(mockFiles.has('new')).toBe(true);
});

test('closing the view during native verification prevents cleanup and further reads', async () => {
  await progress();
  mockDb.getAllSync.mockClear();
  mockCheck.mockImplementationOnce(async () => {
    files.close();
    return [0];
  });
  await progress();
  expect(files.rows.size).toBe(0);
  expect(mockDb.getAllSync).not.toHaveBeenCalled();
});
