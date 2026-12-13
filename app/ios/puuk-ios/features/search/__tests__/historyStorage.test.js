import { openDatabaseAsync } from 'expo-sqlite';

const mockCache = 'file:///Library/Caches';
const mockDocument = 'file:///Documents';
const mockExists = jest.fn();
jest.mock('expo-file-system', () => ({
  Paths: { cache: { uri: 'file:///Library/Caches' }, document: 'file:///Documents' },
  File: class {
    constructor(...parts) { this.uri = parts.join('/'); }
    get exists() { return mockExists(this.uri); }
  },
}));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));

const key = 'puuk_cache__library_abc_def__user_17__search-history';
const another = 'puuk_cache__music_123_456__user_18__search-history';
const data = JSON.stringify({ queries: ['local search'], findings: [] });
let legacy;
let cache;
let store;

function database() {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  const db = new DatabaseSync(':memory:');
  return {
    db,
    runAsync: jest.fn(async (sql, ...args) => db.prepare(sql).run(...args)),
    getFirstAsync: async (sql, ...args) => db.prepare(sql).get(...args),
    getAllAsync: async (sql, ...args) => db.prepare(sql).all(...args),
    execAsync: async sql => db.exec(sql),
    closeAsync: jest.fn(async () => {}),
  };
}

beforeEach(() => {
  jest.useFakeTimers();
  legacy = database();
  legacy.db.exec('CREATE TABLE storage (key TEXT PRIMARY KEY NOT NULL, value TEXT)');
  cache = database();
  mockExists.mockReturnValue(true);
  openDatabaseAsync.mockImplementation(async (name, _options, path) => {
    if (path === mockCache && name === 'puuk-search-history.sqlite') return cache;
    if (!path && name === 'ExpoSQLiteStorage') return legacy;
    throw new Error('Unexpected database destination');
  });
  jest.isolateModules(() => { store = require('../historyStorage'); });
});

afterEach(() => {
  cache.db.close();
  legacy.db.close();
  jest.clearAllMocks();
  jest.useRealTimers();
});

test('new searches only use caches and remain scoped to the server and account', async () => {
  mockExists.mockReturnValue(false);
  await Promise.all([store.prepareSearchHistory(), store.setItemAsync(key, data)]);
  expect(openDatabaseAsync).toHaveBeenCalledTimes(1);
  expect(openDatabaseAsync).toHaveBeenCalledWith('puuk-search-history.sqlite', {}, mockCache);
  expect(await store.getItemAsync(key)).toBe(data);
  expect(await store.getItemAsync(another)).toBeNull();
});

test('an unfinished legacy store cannot block new searches or create legacy tables', async () => {
  legacy.db.exec('DROP TABLE storage');
  await store.setItemAsync(key, data);
  expect(await store.getItemAsync(key)).toBe(data);
  expect(legacy.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([]);
  expect(legacy.closeAsync).toHaveBeenCalledTimes(1);
});

test('migrates all accounts even before login and leaves unrelated SQLite data untouched', async () => {
  const insert = legacy.db.prepare('INSERT INTO storage VALUES (?, ?)');
  for (const id of [key, another, 'puuk-tab-trace-experiment-v3', 'other__search-history']) insert.run(id, data);
  await store.prepareSearchHistory();
  expect(mockExists).toHaveBeenCalledWith(mockDocument + '/SQLite/ExpoSQLiteStorage');
  expect(legacy.closeAsync).toHaveBeenCalledTimes(1);
  expect(legacy.db.prepare('SELECT key FROM storage ORDER BY key').all().map(row => row.key))
    .toEqual(['other__search-history', 'puuk-tab-trace-experiment-v3']);
  expect(await store.getItemAsync(key)).toBe(data);
  expect(await store.getItemAsync(another)).toBe(data);
});

test('a failed copy keeps the only copy, and retry after a failed delete preserves newer history', async () => {
  legacy.db.prepare('INSERT INTO storage VALUES (?, ?)').run(key, data);
  cache.runAsync.mockRejectedValueOnce(new Error('disk full'));
  await expect(store.prepareSearchHistory()).rejects.toThrow('disk full');
  expect(legacy.db.prepare('SELECT count(*) AS n FROM storage').get().n).toBe(1);
  legacy.runAsync.mockRejectedValueOnce(new Error('locked'));
  await expect(store.prepareSearchHistory()).rejects.toThrow('locked');
  cache.db.prepare("UPDATE history SET value = 'new' WHERE key = ?").run(key);
  expect(await store.getItemAsync(key)).toBe('new');
  expect(legacy.db.prepare('SELECT count(*) AS n FROM storage').get().n).toBe(0);
});

test('removing a profile also removes its migrated queries while keeping other profiles', async () => {
  for (const id of [key, another]) legacy.db.prepare('INSERT INTO storage VALUES (?, ?)').run(id, data);
  await store.removeItemAsync(key);
  expect(await store.getItemAsync(key)).toBeNull();
  expect(await store.getItemAsync(another)).toBe(data);
  expect(legacy.db.prepare('SELECT count(*) AS n FROM storage WHERE key=?').get(key).n).toBe(0);
});

test('reading never refreshes the 30 day expiration, writing refreshes only the current account', async () => {
  const day = 86400000;
  await store.setItemAsync(key, data);
  await store.setItemAsync(another, data);
  jest.setSystemTime(Date.now() + 29 * day);
  expect(await store.getItemAsync(key)).toBe(data);
  await store.setItemAsync(another, data);
  jest.setSystemTime(Date.now() + day);
  await store.prepareSearchHistory();
  expect(await store.getItemAsync(key)).toBeNull();
  expect(await store.getItemAsync(another)).toBe(data);
});
