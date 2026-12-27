import { isRunningInExpoGo, requireOptionalNativeModule } from 'expo';
import { openDatabaseAsync } from 'expo-sqlite';

const mockCreate = jest.fn();
jest.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
jest.mock('expo', () => ({
  requireOptionalNativeModule: jest.fn(), isRunningInExpoGo: jest.fn(),
}));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('expo-file-system', () => ({
  Paths: { document: 'file:///Documents', cache: 'file:///Library/Caches' },
  Directory: class {
    constructor(...parts) { this.uri = parts.map(p => p.uri || p).join('/'); }
    create() { mockCreate(this.uri); }
  },
}));

let storage;
let native;
beforeEach(() => {
  jest.clearAllMocks();
  isRunningInExpoGo.mockReturnValue(false);
  native = { prepareStorage: jest.fn().mockResolvedValue() };
  requireOptionalNativeModule.mockReturnValue(native);
  openDatabaseAsync.mockResolvedValue({
    execAsync: jest.fn(), getFirstAsync: jest.fn().mockResolvedValue({ user_version: 1 }),
  });
  jest.isolateModules(() => { storage = require('../storage'); });
});

test('opening the offline index and activation waits for a single protection check', async () => {
  let ready;
  native.prepareStorage.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
  const first = storage.prepareOfflineStorage();
  const second = storage.offlineDatabase();
  expect(openDatabaseAsync).not.toHaveBeenCalled();
  expect(native.prepareStorage).toHaveBeenCalledTimes(1);
  expect(mockCreate).not.toHaveBeenCalled();
  ready();
  await Promise.all([first, second]);
  expect(openDatabaseAsync).toHaveBeenCalledWith('index.sqlite', {}, 'file:///Documents/puuk-offline');
});

test('a failed attempt cannot write to an unprotected index or silently fall back to cache', async () => {
  native.prepareStorage.mockRejectedValueOnce(new Error('protection failed'));
  await expect(storage.offlineDatabase()).rejects.toMatchObject({
    message: 'protection failed', code: 'ERR_OFFLINE_STORAGE',
  });
  expect(openDatabaseAsync).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
  await storage.offlineDatabase();
  expect(native.prepareStorage).toHaveBeenCalledTimes(2);
  expect(openDatabaseAsync).toHaveBeenCalledTimes(1);
});

test('missing native module in a standalone app fails closed', async () => {
  requireOptionalNativeModule.mockReturnValue(null);
  await expect(storage.offlineDatabase()).rejects.toThrow('protection unavailable');
  expect(mockCreate).not.toHaveBeenCalled();
  expect(openDatabaseAsync).not.toHaveBeenCalled();
});

test('Expo Go keeps the existing development index when native modules are absent', async () => {
  isRunningInExpoGo.mockReturnValue(true);
  requireOptionalNativeModule.mockReturnValue(null);
  await storage.offlineDatabase();
  expect(mockCreate).toHaveBeenCalledWith('file:///Documents/puuk-offline');
  expect(openDatabaseAsync).toHaveBeenCalledWith('index.sqlite', {}, 'file:///Documents/puuk-offline');
});

test('an optional index build can fail without blocking offline access', async () => {
  const db = {
    getFirstAsync: async () => ({ user_version: 1 }),
    execAsync: jest.fn(async sql => {
      if (sql.includes('CREATE INDEX')) throw Error('SQLITE_FULL');
    }),
  };
  openDatabaseAsync.mockResolvedValue(db);
  expect(await storage.offlineDatabase()).toBe(db);
  expect(db.execAsync.mock.calls.some(([sql]) => sql.includes('CREATE INDEX'))).toBe(true);
});

test('the offline index still rejects a failed required migration', async () => {
  openDatabaseAsync.mockResolvedValue({
    getFirstAsync: async () => ({ user_version: 1 }),
    execAsync: async sql => {
      if (sql.includes('CREATE TABLE')) throw Error('SQLITE_FULL');
    },
  });
  await expect(storage.offlineDatabase()).rejects.toThrow('SQLITE_FULL');
});

test('existing version 1 downloads and saved collections survive opening and reopening', async () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const raw = new DatabaseSync(':memory:');
  const open = async () => {
    jest.isolateModules(() => { storage = require('../storage'); });
    await storage.offlineDatabase();
  };
  openDatabaseAsync.mockResolvedValue({
    getFirstAsync: async sql => raw.prepare(sql).get(),
    execAsync: async sql => raw.exec(sql),
    withTransactionAsync: async work => work(),
  });
  try {
    await open();
    raw.exec(`
      DROP TABLE track_version_revision;
      DROP INDEX reason_collection;
      DROP INDEX media_recent;
      INSERT INTO media VALUES ('me','7','v','media/ff.mp3',512,'audio/mpeg',NULL,42);
      INSERT INTO retention_reason VALUES ('me','7','album','3',NULL);
      INSERT INTO saved_collection VALUES ('me','album','3');
    `);
    await open();
    raw.exec("INSERT INTO track_version_revision VALUES ('me','7',17)");
    await open();
    expect(raw.prepare('PRAGMA user_version').get().user_version).toBe(1);
    expect(raw.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok');
    expect(raw.prepare(`
      SELECT path, revision, kind, id FROM media
      JOIN track_version_revision USING(owner,track_id)
      JOIN retention_reason USING(owner,track_id)
      JOIN saved_collection USING(owner,kind,id)
    `).all()).toEqual([{ path: 'media/ff.mp3', revision: 17, kind: 'album', id: '3' }]);
    expect(raw.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('media_recent','reason_collection')").get().n).toBe(2);
  } finally {
    raw.close();
  }
});

test('lyrics byte accounting stays exact during upgrade, replacement, removal and low storage', async () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const raw = new DatabaseSync(':memory:');
  const open = async () => {
    jest.isolateModules(() => { storage = require('../storage'); });
    await storage.offlineDatabase();
  };
  openDatabaseAsync.mockResolvedValue({
    getFirstAsync: async sql => raw.prepare(sql).get(),
    execAsync: async sql => raw.exec(sql),
    withTransactionAsync: async work => work(),
  });
  const sum = 'SELECT coalesce(sum(length(CAST(result AS BLOB))), 0) AS bytes FROM lyrics';
  const bytes = () => raw.prepare(sum).get().bytes;
  try {
    await open();
    raw.exec('DROP INDEX IF EXISTS lyrics_size');
    const row = JSON.stringify({ state: 'ready', payload: { lyrics: 'окно 🌊' } });
    const insert = raw.prepare('INSERT OR REPLACE INTO lyrics VALUES (?, ?, ?, ?)');
    insert.run('me', '7', 'v', row);
    insert.run('other', '7', 'v', new Uint8Array([255, 0, 128]));
    raw.exec('VACUUM');
    const pages = raw.prepare('PRAGMA page_count').get().page_count;
    raw.exec(`PRAGMA max_page_count=${pages}`);
    await open();
    expect(bytes()).toBe(Buffer.byteLength(row) + 3);
    expect(raw.prepare("SELECT 1 FROM sqlite_schema WHERE name='lyrics_size'").get()).toBeUndefined();
    raw.exec(`PRAGMA max_page_count=${pages + 8}`);
    await open();
    expect(raw.prepare('EXPLAIN QUERY PLAN ' + sum).all().some(step => step.detail.includes('lyrics_size'))).toBe(true);
    expect(bytes()).toBe(Buffer.byteLength(row) + 3);
    insert.run('me', '7', 'v', '{}');
    expect(bytes()).toBe(5);
    raw.exec("DELETE FROM lyrics WHERE owner='other'");
    expect(bytes()).toBe(2);
    raw.exec('DELETE FROM lyrics');
    expect(bytes()).toBe(0);
  } finally {
    raw.close();
  }
});

test('an old database can still play media when creating previously lazy tables hits SQLITE_FULL', async () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const raw = new DatabaseSync(':memory:');
  const db = {
    getFirstAsync: async sql => raw.prepare(sql).get(),
    execAsync: async sql => raw.exec(sql),
    execSync: jest.fn(sql => raw.exec(sql)),
    withTransactionAsync: async work => work(),
  };
  openDatabaseAsync.mockResolvedValue(db);
  try {
    await storage.offlineDatabase();
    raw.exec(`
      DROP TABLE track_version_revision;
      DROP TABLE retention_reason;
      DROP TABLE saved_collection;
      DROP INDEX media_recent;
      INSERT INTO activation VALUES (1,'me','current');
      INSERT INTO media VALUES ('me','7','v','media/ff.mp3',512,'audio/mpeg',NULL,42);
      VACUUM;
    `);
    const pages = raw.prepare('PRAGMA page_count').get().page_count;
    raw.exec(`PRAGMA max_page_count=${pages}`);
    let schema;
    jest.isolateModules(() => {
      storage = require('../storage');
      schema = require('../schema');
    });
    expect(await storage.offlineDatabase()).toBe(db);
    expect(raw.prepare('SELECT path FROM media JOIN activation USING(owner)').get().path).toBe('media/ff.mp3');
    expect(() => schema.retainedCollections.ensure(db)).toThrow(/full/i);
    expect(() => schema.versionRevisions.ensure(db)).toThrow(/full/i);
    raw.exec(`PRAGMA max_page_count=${pages + 12}`);
    db.execSync.mockClear();
    for (let i = 0; i < 2; i++) {
      schema.retainedCollections.ensure(db);
      schema.versionRevisions.ensure(db);
    }
    expect(db.execSync).toHaveBeenCalledTimes(2);
    expect(raw.prepare(`SELECT count(*) n FROM sqlite_schema WHERE name IN
      ('track_version_revision','retention_reason','saved_collection')`).get().n).toBe(3);
    expect(raw.prepare('PRAGMA integrity_check').get().integrity_check).toBe('ok');
  } finally {
    raw.close();
  }
});
