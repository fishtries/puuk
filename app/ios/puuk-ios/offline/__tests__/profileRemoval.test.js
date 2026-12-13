import { getCachedAuthToken, loginWithCode, logout, SERVER_URL } from '../../shared/api/api';
import { getCacheKey, getCachedCatalog, setCachedCatalog } from '../../shared/api/apiCache';
import { getItemAsync, setItemAsync } from '../../features/search/historyStorage';
import audioCache from '../../utils/audioCache';
import { offlineCoverFile } from '../artworkFiles';
import { getOfflineSession, ownerKey } from '../session';
import { offlineDatabase, offlineFile } from '../storage';
import { retryMediaCleanup } from '../index';
import { removeLocalProfile } from '../profileRemoval';

const mockFiles = new Map();
const mockKeychain = new Map();
const mockDatabases = [];
const mockLocked = new Set();
let mockNextId = 0;
jest.mock('expo', () => ({
  requireOptionalNativeModule: () => ({ prepareStorage: async () => {} }),
  isRunningInExpoGo: () => false,
}));
jest.mock('expo-crypto', () => ({ randomUUID: () => String(++mockNextId) }));
jest.mock('expo-secure-store', () => ({
  getItemAsync: async key => mockKeychain.get(key),
  setItemAsync: async (key, value) => mockKeychain.set(key, value),
  deleteItemAsync: async key => mockKeychain.delete(key),
}));
jest.mock('../../utils/audioCache', () => ({ clear: jest.fn() }));
jest.mock('expo-file-system/legacy', () => ({}));
jest.mock('expo-file-system', () => {
  class File {
    constructor(...parts) {
      this.uri = parts.map(part => part.uri || part).join('/');
      this.name = this.uri.split('/').pop();
    }
    get exists() { return mockFiles.has(this.uri); }
    write(data) { mockFiles.set(this.uri, data); }
    async text() { return mockFiles.get(this.uri); }
    delete() {
      if (mockLocked.has(this.uri)) throw new Error('in use');
      mockFiles.delete(this.uri);
    }
  }
  class Directory extends File {
    create() { this.write(null); }
    list() {
      return [...mockFiles.keys()].filter(uri => uri.startsWith(this.uri + '/')).map(uri => new File(uri));
    }
  }
  return { File, Directory, Paths: { document: 'file:///Documents', cache: new Directory('file:///Caches') } };
});
jest.mock('expo-sqlite', () => ({
  async openDatabaseAsync() {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const db = new DatabaseSync(':memory:');
    mockDatabases.push(db);
    const sql = {
      execSync: query => db.exec(query),
      getFirstSync: (query, ...values) => db.prepare(query).get(...values),
      getAllSync: (query, ...values) => db.prepare(query).all(...values),
      runSync: (query, ...values) => db.prepare(query).run(...values),
      withTransactionSync(work) {
        db.exec('BEGIN');
        try { work(); db.exec('COMMIT'); }
        catch (error) { db.exec('ROLLBACK'); throw error; }
      },
    };
    const asyncSql = Object.fromEntries(Object.entries(sql).map(([name, fn]) =>
      [name.replace('Sync', 'Async'), async (...args) => fn(...args)]));
    return { ...sql, ...asyncSql };
  },
}));

const originalFetch = global.fetch;
const userId = '42';
let db;
let session;
let owner;
let proof;
const historyKey = account => getCacheKey('search-history', account.origin, account.userId);
const catalog = account => ({ serverUrl: account.origin, userId: account.userId });
const token = claims => 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
beforeEach(async () => {
  jest.clearAllMocks();
  mockLocked.clear();
  mockFiles.clear();
  mockKeychain.clear();
  audioCache.clear.mockResolvedValue({ failedFiles: 0, skippedFiles: 0 });
  const exp = Math.floor(Date.now() / 1000) + 600;
  const jti = 'session-' + mockNextId;
  proof = token({ jti, exp, aud: 'puuk-logout', scope: 'logout' });
  global.fetch = jest.fn().mockResolvedValueOnce({
    ok: true, headers: { get: () => proof },
    json: async () => ({ user: { id: userId }, access_token: token({ sub: userId, jti, exp }) }),
  }).mockResolvedValue({ status: 204 });
  await loginWithCode('123456');
  session = getOfflineSession();
  owner = ownerKey(session.owner);
  db = await offlineDatabase();
  db.execSync('CREATE TABLE IF NOT EXISTS outbox_entry (owner TEXT PRIMARY KEY, body TEXT)');
  db.runSync("INSERT OR REPLACE INTO outbox_entry VALUES (?, 'pending')", owner);
  global.fetch.mockClear();
});
afterEach(async () => {
  await logout();
  global.fetch = originalFetch;
});
afterAll(() => mockDatabases.forEach(db => db.close()));

test('only the confirmed account loses its files, searches, catalog and pending writes, even offline', async () => {
  const accounts = [session.owner, { origin: 'https://other.invalid', userId }, { origin: SERVER_URL, userId: '43' }];
  const media = accounts.map((_, i) => 'media/a' + i + '.mp3');
  for (const [i, account] of accounts.entries()) {
    const key = ownerKey(account);
    db.runSync("INSERT OR REPLACE INTO outbox_entry VALUES (?, 'pending')", key);
    db.runSync("INSERT OR REPLACE INTO media VALUES (?, 'track', 'v', ?, 5, 'audio/mpeg', NULL, 1)", key, media[i]);
    offlineFile(media[i]).write('music');
    offlineCoverFile(account, 'track').write('cover');
    await setItemAsync(historyKey(account), 'query');
    await setCachedCatalog('history', ['song'], catalog(account));
  }
  global.fetch.mockRejectedValueOnce(new Error('offline'));
  expect(await removeLocalProfile(session)).toEqual({ status: 'removed', logout: 'pending' });
  expect(getOfflineSession()).toBeNull();
  expect(getCachedAuthToken()).toBeNull();
  expect(db.getFirstSync('SELECT * FROM activation')).toBeUndefined();
  expect(audioCache.clear).toHaveBeenCalledWith(session.owner);
  expect(global.fetch).toHaveBeenCalledTimes(1);
  expect(global.fetch.mock.calls[0][0]).toBe(SERVER_URL + '/api/auth/logout');
  expect(JSON.parse(mockKeychain.get('puuk_auth_session_v1'))).toEqual({
    revoked: true, pendingLogouts: [{ origin: SERVER_URL, proof }],
  });
  for (const [i, account] of accounts.entries()) {
    const kept = i > 0;
    for (const table of ['outbox_entry', 'media']) {
      expect(Boolean(db.getFirstSync('SELECT 1 FROM ' + table + ' WHERE owner=?', ownerKey(account)))).toBe(kept);
    }
    expect(offlineFile(media[i]).exists).toBe(kept);
    expect(offlineCoverFile(account, 'track').exists).toBe(kept);
    expect(await getItemAsync(historyKey(account))).toBe(kept ? 'query' : null);
    expect(Boolean(await getCachedCatalog('history', catalog(account)))).toBe(kept);
  }
});

test('an old prompt cannot delete a new session, including another login to the same account', async () => {
  expect(await removeLocalProfile({ ...session, activationId: 'previous' })).toEqual({ status: 'changed' });
  const request = removeLocalProfile(session);
  db.runSync("UPDATE activation SET activation_id='new'");
  expect(await request).toEqual({ status: 'changed' });
  expect(getOfflineSession()).toBe(session);
  expect(db.getFirstSync('SELECT * FROM outbox_entry WHERE owner=?', owner).body).toBe('pending');
  expect(global.fetch).not.toHaveBeenCalled();
});

test('active transfers block removal before logout or any data loss', async () => {
  db.runSync(`INSERT INTO job (id, owner, activation_id, track_id, reason, state, transport, schedule_state)
    VALUES ('active', ?, ?, 'track', 'test', 'transferring', 'background', 'active')`, owner, session.activationId);
  try {
    expect(await removeLocalProfile(session)).toEqual({ status: 'busy' });
    expect(getOfflineSession()).toBe(session);
    expect(db.getFirstSync('SELECT * FROM outbox_entry WHERE owner=?', owner).body).toBe('pending');
    expect(audioCache.clear).not.toHaveBeenCalled();
  } finally { db.runSync("DELETE FROM job WHERE id='active'"); }
});

test('failure in a late table rolls back the activation and all preceding deletes', async () => {
  db.runSync("INSERT INTO collection VALUES (?, 'test', 'one', 'title', '[]', 1)", owner);
  db.execSync("CREATE TRIGGER blocked BEFORE DELETE ON outbox_entry BEGIN SELECT RAISE(ABORT, 'locked'); END");
  try {
    await expect(removeLocalProfile(session)).rejects.toThrow('locked');
    expect(getOfflineSession()).toBe(session);
    expect(db.getFirstSync('SELECT owner FROM activation').owner).toBe(owner);
    expect(db.getFirstSync('SELECT * FROM collection WHERE owner=?', owner).title).toBe('title');
    expect(global.fetch).not.toHaveBeenCalled();
  } finally { db.execSync('DROP TRIGGER blocked'); }
});

test('a stale file path cannot unlink media belonging to another profile', async () => {
  const path = 'media/a1.mp3';
  const other = ownerKey({ origin: 'https://other.invalid', userId });
  db.runSync("INSERT OR REPLACE INTO media VALUES (?, 'track', 'v', ?, 5, 'audio/mpeg', NULL, 1)", other, path);
  offlineFile(path).write('music');
  db.runSync(`INSERT INTO job (id, owner, activation_id, track_id, reason, state, transport, schedule_state, final_path)
    VALUES ('stale', ?, ?, 'track', 'test', 'ready', 'background', 'ready', ?)`, owner, session.activationId, path);
  try {
    await expect(removeLocalProfile(session)).rejects.toThrow('multiple owners');
    expect(offlineFile(path).exists).toBe(true);
    expect(getOfflineSession()).toBe(session);
    expect(global.fetch).not.toHaveBeenCalled();
  } finally { db.runSync("DELETE FROM job WHERE id='stale'"); }
});

test('an undeletable file is reported and the journal permits a later retry', async () => {
  const path = 'media/b.mp3';
  const file = offlineFile(path);
  file.write('audio');
  mockLocked.add(file.uri);
  db.runSync("INSERT INTO media VALUES (?, 'busy', 'v', ?, 5, 'audio/mpeg', NULL, 1)", owner, path);
  expect(await removeLocalProfile(session)).toEqual({ status: 'partial', logout: 'revoked' });
  expect(db.getFirstSync('SELECT owner FROM media_cleanup WHERE path=?', path).owner).toBe(owner);
  expect(file.exists).toBe(true);
  mockLocked.clear();
  const { openOfflineSession, persistOfflineActivation } = require('../session');
  const next = { ...session, activationId: 'next' };
  await persistOfflineActivation(next);
  await openOfflineSession(next, Date.now() + 30000, () => true, jest.fn());
  await retryMediaCleanup(next);
  expect(file.exists).toBe(false);
  expect(db.getFirstSync('SELECT owner FROM media_cleanup WHERE path=?', path)).toBeUndefined();
});

test('a failed cache cleanup still signs out and explicitly reports incomplete removal', async () => {
  audioCache.clear.mockRejectedValueOnce(new Error('disk full'));
  await setItemAsync(historyKey(session.owner), 'query');
  expect(await removeLocalProfile(session)).toEqual({ status: 'partial', logout: 'revoked' });
  expect(await getItemAsync(historyKey(session.owner))).toBeNull();
  expect(getCachedAuthToken()).toBeNull();
  expect(getOfflineSession()).toBeNull();
});
