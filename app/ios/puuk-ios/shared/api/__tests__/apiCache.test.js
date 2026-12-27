const mockFs = new Map();

function mockNormalizeUri(uri) {
  return uri.replace(/\/+/g, '/').replace(':/', '://');
}

class MockDirectory {
  constructor(...parts) {
    this.uri = mockNormalizeUri(
      parts.map((p) => (p && p.uri ? p.uri : String(p))).join('/'),
    );
    this.name = this.uri.split('/').pop() || '';
  }

  get exists() {
    return mockFs.has(this.uri) && mockFs.get(this.uri).isDir;
  }

  create({ intermediates } = {}) {
    mockFs.set(this.uri, { isDir: true });
  }

  moveSync(parent) {
    const target = new MockDirectory(parent, this.name);
    if (!parent.exists || target.exists) throw new Error('Invalid destination');
    for (const [path, entry] of [...mockFs]) {
      if (path === this.uri || path.startsWith(this.uri + '/')) {
        mockFs.set(target.uri + path.slice(this.uri.length), entry);
        mockFs.delete(path);
      }
    }
    this.uri = target.uri;
  }

  delete() {
    for (const key of Array.from(mockFs.keys())) {
      if (key === this.uri || key.startsWith(this.uri + '/')) {
        mockFs.delete(key);
      }
    }
  }

  list() {
    const results = [];
    const prefix = this.uri.endsWith('/') ? this.uri : this.uri + '/';
    for (const [key, val] of mockFs.entries()) {
      if (key.startsWith(prefix) && key !== this.uri) {
        const rest = key.slice(prefix.length);
        if (!rest.includes('/')) {
          if (val.isDir) {
            results.push(new MockDirectory(key));
          } else {
            results.push(new MockFile(key));
          }
        }
      }
    }
    return results;
  }
}

class MockFile {
  constructor(...parts) {
    this.uri = mockNormalizeUri(
      parts.map((p) => (p && p.uri ? p.uri : String(p))).join('/'),
    );
    this.name = this.uri.split('/').pop() || '';
  }

  get exists() {
    return mockFs.has(this.uri) && !mockFs.get(this.uri).isDir;
  }

  write(content) {
    mockFs.set(this.uri, {
      content: String(content),
      size: Buffer.byteLength(String(content)),
      isDir: false,
    });
  }

  async text() {
    const entry = mockFs.get(this.uri);
    if (!entry) throw new Error('File not found');
    return entry.content;
  }

  delete() {
    mockFs.delete(this.uri);
  }

  async move(dest) {
    const entry = mockFs.get(this.uri);
    if (!entry) throw new Error('Source file does not exist');
    mockFs.set(dest.uri, entry);
    mockFs.delete(this.uri);
    this.uri = dest.uri;
  }
}

jest.mock('expo-file-system', () => {
  return {
    Directory: function (...args) {
      return new MockDirectory(...args);
    },
    File: function (...args) {
      return new MockFile(...args);
    },
    Paths: {
      document: 'file://mock/documents',
      cache: 'file://mock/cache',
    },
  };
});

jest.mock('../api', () => {
  return {
    SERVER_URL: 'https://web.puuk.fun',
    authFetch: jest.fn(),
    getCachedUser: jest.fn(),
    getAuthSessionGeneration: () => 1,
    getSavedUser: jest.fn().mockResolvedValue({ id: 10, username: 'tester' }),
  };
});

import {
  getCachedCatalog,
  setCachedCatalog,
  removeCachedCatalog,
  clearCatalogCache,
  clearProfileCatalog,
  invalidateArtistCreditsCache,
  fetchCatalogWithCache,
  resetMemoryCache,
  getCacheFile,
  getCacheKey,
  deriveCacheKeyFromEndpoint,
  TRACKS_PAGE_SIZE,
  mergeTracks,
  fetchTracksPage,
  CATALOG_CACHE_VERSION,
  normalizeServerUrl,
  hashString,
} from '../apiCache';
import { authFetch, getCachedUser, SERVER_URL } from '../api';
import { fetchFavorites } from '../conditionalJson';
import * as trackAdapter from '../../domain/trackAdapter';
import { Paths } from 'expo-file-system';

describe('utils/apiCache - Local catalog cache & SWR', () => {
  beforeEach(async () => {
    jest.clearAllMocks();
    getCachedUser.mockReset();
    mockFs.clear();
    resetMemoryCache();
  });

  it.each(['preview', 'ordinary', 'forced', 'edit'])('isolates the %s catalog read from rating writes', async mode => {
    getCachedUser.mockReturnValue({ id: 10 });
    const owner = { origin: SERVER_URL, userId: 10 };
    const path = '/api/favorites';
    const options = { key: 'favorites', userId: 10, serverUrl: SERVER_URL };
    const response = id => ({
      ok: true, status: 200, text: async () => JSON.stringify([{ id }]),
      json: async () => [{ id }],
    });
    let release;
    authFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    if (mode === 'ordinary' || mode === 'forced') authFetch.mockResolvedValueOnce(response('new'));
    const outbox = fetchFavorites(owner, {}, SERVER_URL + path, 'outbox');
    const catalog = fetchCatalogWithCache(path, {
      ...options, favoritesPreview: mode !== 'ordinary', forceRefresh: mode === 'forced',
    });
    await Promise.resolve();
    if (mode === 'edit') await setCachedCatalog('favorites', [{ id: 'edited' }], options);
    release(response('initial'));
    if (mode === 'edit') await expect(catalog).rejects.toMatchObject({ name: 'AbortError' });
    else expect((await catalog).data).toEqual([{ id: mode === 'preview' ? 'initial' : 'new' }]);
    expect(await outbox).toEqual([{ id: 'initial' }]);
    expect(authFetch).toHaveBeenCalledTimes(['preview', 'edit'].includes(mode) ? 1 : 2);
    const cached = await getCachedCatalog('favorites', options);
    expect(cached.data).toEqual([{ id: mode === 'edit' ? 'edited' : mode === 'preview' ? 'initial' : 'new' }]);
  });

  it.each(['forced refresh', 'local edit', 'cancel'])('does not publish a late home preview after %s', async cause => {
    getCachedUser.mockReturnValue({ id: 10 });
    const path = '/api/favorites';
    const owner = { origin: SERVER_URL, userId: 10 };
    const options = { key: 'favorites', userId: 10, serverUrl: SERVER_URL, favoritesPreview: true };
    const controller = new AbortController();
    const onData = jest.fn();
    const fresh = [{ id: 'after' }];
    let release;
    authFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const outbox = fetchFavorites(owner, {}, SERVER_URL + path, 'outbox');
    const shelf = fetchCatalogWithCache(path, { ...options, signal: controller.signal, onData });
    await Promise.resolve();
    expect(authFetch).toHaveBeenCalledTimes(1);
    if (cause === 'cancel') controller.abort();
    if (cause === 'forced refresh') {
      authFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => fresh });
      await fetchCatalogWithCache(path, { ...options, forceRefresh: true });
    }
    if (cause === 'local edit') await setCachedCatalog('favorites', fresh, options);
    release({ ok: true, status: 200, text: async () => '[{"id":"before"}]' });
    await expect(shelf).rejects.toMatchObject({ name: 'AbortError' });
    expect(await outbox).toEqual([{ id: 'before' }]);
    expect(onData).not.toHaveBeenCalled();
    const file = getCacheFile(getCacheKey('favorites', SERVER_URL, 10));
    if (cause === 'cancel') expect(file.exists).toBe(false);
    else expect(JSON.parse(await file.text()).data).toEqual(fresh);
  });

  it('publishes a successful first Home read when a later outbox refresh failed', async () => {
    getCachedUser.mockReturnValue({ id: 10 });
    const owner = { origin: SERVER_URL, userId: 10 };
    const path = '/api/favorites';
    const onData = jest.fn();
    const options = { key: 'favorites', userId: 10, serverUrl: SERVER_URL, favoritesPreview: true, onData };
    const fresh = [{ id: 'saved' }];
    let release;
    authFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    const shelf = fetchCatalogWithCache(path, options);
    await Promise.resolve();
    authFetch.mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(fetchFavorites(owner, {}, SERVER_URL + path, 'outbox')).rejects.toMatchObject({ status: 503 });
    release({ ok: true, status: 200, json: async () => fresh });
    expect((await shelf).data).toEqual(fresh);
    expect(onData).toHaveBeenCalledWith(fresh, { fromCache: false, isStale: false });
    expect((await getCachedCatalog('favorites', options)).data).toEqual(fresh);
    expect(authFetch).toHaveBeenCalledTimes(2);
  });

  it.each(['write', 'move'])('preserves a local edit during a delayed preview file %s', async phase => {
    getCachedUser.mockReturnValue({ id: 10 });
    const options = { key: 'favorites', userId: 10, serverUrl: SERVER_URL, favoritesPreview: true };
    const onData = jest.fn();
    const original = MockFile.prototype[phase];
    let started;
    const writing = new Promise(resolve => { started = resolve; });
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    const delayed = jest.spyOn(MockFile.prototype, phase).mockImplementationOnce(async function (value) {
      started();
      await pending;
      return original.call(this, value);
    });
    try {
      authFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => [{ id: 'old' }] });
      const shelf = fetchCatalogWithCache('/api/favorites', { ...options, onData });
      await writing;
      const data = [{ id: 'edited' }];
      const edit = setCachedCatalog('favorites', data, options);
      await Promise.resolve();
      finish();
      await expect(shelf).rejects.toMatchObject({ name: 'AbortError' });
      await edit;
      expect(onData).not.toHaveBeenCalled();
      expect((await getCachedCatalog('favorites', options)).data).toEqual(data);
      const file = getCacheFile(getCacheKey('favorites', SERVER_URL, 10));
      expect(JSON.parse(await file.text()).data).toEqual(data);
    } finally {
      finish();
      delayed.mockRestore();
    }
  });

  it('revalidates the original favorites through a catalog refresh and keeps tags off disk', async () => {
    const owner = { origin: SERVER_URL, userId: 10 };
    const key = 'favorites';
    const path = '/api/favorites';
    const tag = 'W/"' + 'a'.repeat(64) + '"';
    const raw = [{ id: 'song', title: 'Original' }];
    const profile = { serverUrl: SERVER_URL, userId: 10 };
    const options = { ...profile, key, validate: Array.isArray };
    const headers = { get: () => tag };
    const full = { status: 200, ok: true, headers, text: async () => JSON.stringify(raw) };
    const hit = { status: 304, ok: false, headers };
    getCachedUser.mockReturnValue({ id: 10 });
    authFetch.mockResolvedValueOnce(full).mockResolvedValueOnce(hit).mockResolvedValueOnce(hit);
    await fetchFavorites(owner, { retry: 0 }, SERVER_URL + path);
    const first = await fetchCatalogWithCache(path, {
      ...options,
      transform: tracks => {
        tracks[0].title = 'Projection';
        return tracks;
      },
    });
    expect(first.data[0].title).toBe('Projection');
    expect(authFetch.mock.calls[1][1].headers['If-None-Match']).toBe(tag);
    expect((await fetchCatalogWithCache(path, options)).fromCache).toBe(true);
    expect(authFetch).toHaveBeenCalledTimes(2);
    const onFreshData = jest.fn();
    const next = await fetchCatalogWithCache(path, { ...options, forceRefresh: true, onFreshData });
    expect(next).toEqual({ data: raw, fromCache: false, isStale: false });
    expect(onFreshData).toHaveBeenCalledWith(raw);
    expect(authFetch.mock.calls[2][1].headers['If-None-Match']).toBe(tag);
    const file = getCacheFile(getCacheKey(key, SERVER_URL, 10));
    expect(JSON.parse(await file.text()).data).toEqual(raw);
    expect(await file.text()).not.toContain('a'.repeat(64));
    clearProfileCatalog({ ...profile, serverUrl: 'https://other.test' });
    await clearCatalogCache({ userId: 99 });
    await removeCachedCatalog(key, { ...profile, userId: 99 });
    authFetch.mockResolvedValueOnce(hit);
    expect(await fetchFavorites(owner)).toEqual(raw);
    expect(authFetch.mock.calls.at(-1)[1].headers['If-None-Match']).toBe(tag);
    for (const clear of [
      () => removeCachedCatalog(key, profile), () => clearProfileCatalog(profile),
      resetMemoryCache, () => clearCatalogCache(),
    ]) {
      await clear();
      authFetch.mockResolvedValueOnce(full);
      await fetchFavorites(owner);
      expect(authFetch.mock.calls.at(-1)[1].headers['If-None-Match']).toBeUndefined();
    }
  });

  it('deletes only one profile and prevents late reads from restoring deleted history', async () => {
    const profile = { serverUrl: 'https://one.test', userId: 10 };
    const other = { ...profile, userId: 11 };
    const secondServer = { ...profile, serverUrl: 'https://two.test' };
    for (const owner of [profile, other, secondServer]) await setCachedCatalog('history', ['song'], owner);
    resetMemoryCache();
    const previous = MockFile.prototype.text;
    let resume;
    jest.spyOn(MockFile.prototype, 'text').mockImplementationOnce(async function () {
      const saved = previous.call(this);
      await new Promise(resolve => { resume = resolve; });
      return saved;
    });
    const reading = getCachedCatalog('history', profile);
    expect(clearProfileCatalog(profile)).toEqual({ failedFiles: 0 });
    resume();
    expect(await reading).toBeNull();
    expect(await getCachedCatalog('history', profile)).toBeNull();
    for (const owner of [other, secondServer]) {
      expect((await getCachedCatalog('history', owner)).data).toEqual(['song']);
    }
    MockFile.prototype.text.mockRestore();
  });

  it('moves cached history on launch before any read and leaves the offline outbox intact', async () => {
    const previous = new MockDirectory(Paths.document, 'catalog-cache');
    previous.create();
    const key = 'recently-listened-v1-limit-100';
    const serverUrl = 'https://web.puuk.fun';
    const name = getCacheKey(key, serverUrl, 10) + '.json';
    const history = { version: 1, savedAt: Date.now(), serverUrl, userId: 10, data: [{ id: 'song' }] };
    new MockFile(previous, name).write(JSON.stringify(history));
    const outbox = new MockFile(Paths.document, 'puuk-offline/index.sqlite');
    outbox.write('pending actions');
    let launched;
    jest.isolateModules(() => { launched = require('../apiCache'); });
    expect(launched.getCacheDirectory().uri).toBe('file://mock/cache/catalog-cache');
    expect(previous.exists).toBe(false);
    expect(await launched.getCachedCatalog(key, { serverUrl, userId: 10 })).toMatchObject(history);
    expect(await launched.getCachedCatalog(key, { serverUrl, userId: 11 })).toBeNull();
    await launched.clearCatalogCache();
    expect(await launched.getCachedCatalog(key, { serverUrl, userId: 10 })).toBeNull();
    expect(await outbox.text()).toBe('pending actions');
  });

  it('retries legacy cleanup without replacing the active cache after an interrupted downgrade', async () => {
    const previous = new MockDirectory(Paths.document, 'catalog-cache');
    previous.create();
    const current = new MockDirectory(Paths.cache, 'catalog-cache');
    current.create();
    const oldFile = new MockFile(previous, 'same.json');
    oldFile.write('older');
    const freshFile = new MockFile(current, 'same.json');
    freshFile.write('newer');
    const remove = jest.spyOn(MockDirectory.prototype, 'delete').mockImplementationOnce(() => { throw new Error('locked'); });
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      jest.isolateModules(() => { require('../apiCache').getCacheDirectory(); });
      expect(previous.exists).toBe(true);
      jest.isolateModules(() => { require('../apiCache').getCacheDirectory(); });
      expect(previous.exists).toBe(false);
      expect(await freshFile.text()).toBe('newer');
    } finally {
      remove.mockRestore();
      warn.mockRestore();
    }
  });

  describe('запись и чтение валидного кэша', () => {
    it('saves and reads valid catalog cache from memory and disk', async () => {
      const tracks = [
        { id: '1', title: 'Song 1' },
        { id: '2', title: 'Song 2' },
      ];
      await setCachedCatalog('tracks', tracks, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect([...mockFs.keys()].every(path => path.startsWith('file://mock/cache/catalog-cache'))).toBe(true);

      // Immediate read (from memory)
      const cachedMem = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(cachedMem).not.toBeNull();
      expect(cachedMem.data).toEqual(tracks);
      expect(cachedMem.version).toBe(CATALOG_CACHE_VERSION);
      expect(cachedMem.isStale).toBe(false);

      // Clear memory cache to force reading from mock filesystem
      resetMemoryCache();

      const cachedDisk = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(cachedDisk).not.toBeNull();
      expect(cachedDisk.data).toEqual(tracks);
      expect(cachedDisk.isStale).toBe(false);
    });
  });

  describe('истёкший кэш всё равно доступен как stale', () => {
    it('returns expired cache marked with isStale: true instead of null', async () => {
      const albums = [{ id: 'a1', title: 'Album 1' }];
      const oldTime = Date.now() - 100000; // 100s ago

      await setCachedCatalog('albums', albums, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        savedAt: oldTime,
      });

      // TTL is 50s
      const result = await getCachedCatalog('albums', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        ttlMs: 50000,
      });

      expect(result).not.toBeNull();
      expect(result.data).toEqual(albums);
      expect(result.isStale).toBe(true);
    });
  });

  describe('повреждённый JSON удаляется и возвращает null', () => {
    it('gracefully handles corrupted JSON on disk, deletes corrupted file, and returns null', async () => {
      const cacheKey = getCacheKey('tracks', 'https://web.puuk.fun', 10);
      const file = getCacheFile(cacheKey);
      file.write('{ invalid json here !!! ');

      expect(file.exists).toBe(true);

      const result = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(result).toBeNull();
      expect(file.exists).toBe(false); // Cleaned up
    });
  });

  describe('разделение данных по serverUrl и user id', () => {
    it('isolates cache between different servers', async () => {
      await setCachedCatalog('tracks', [{ id: 'srv1' }], {
        userId: 10,
        serverUrl: 'https://server1.com',
      });
      await setCachedCatalog('tracks', [{ id: 'srv2' }], {
        userId: 10,
        serverUrl: 'https://server2.com',
      });

      const res1 = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://server1.com',
      });
      const res2 = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://server2.com',
      });

      expect(res1.data).toEqual([{ id: 'srv1' }]);
      expect(res2.data).toEqual([{ id: 'srv2' }]);
    });

    it('isolates cache between different user accounts', async () => {
      await setCachedCatalog('playlists', [{ name: 'User 10 List' }], {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      await setCachedCatalog('playlists', [{ name: 'User 20 List' }], {
        userId: 20,
        serverUrl: 'https://web.puuk.fun',
      });

      const resUser10 = await getCachedCatalog('playlists', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      const resUser20 = await getCachedCatalog('playlists', {
        userId: 20,
        serverUrl: 'https://web.puuk.fun',
      });

      expect(resUser10.data).toEqual([{ name: 'User 10 List' }]);
      expect(resUser20.data).toEqual([{ name: 'User 20 List' }]);
    });
  });

  describe('очистка одного ключа и полная очистка', () => {
    it('removes specific cache key while preserving others', async () => {
      await setCachedCatalog('tracks', [{ id: '1' }], {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      await setCachedCatalog('albums', [{ id: 'a1' }], {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });

      await removeCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });

      expect(
        await getCachedCatalog('tracks', {
          userId: 10,
          serverUrl: 'https://web.puuk.fun',
        }),
      ).toBeNull();
      expect(
        await getCachedCatalog('albums', {
          userId: 10,
          serverUrl: 'https://web.puuk.fun',
        }),
      ).not.toBeNull();
    });

    it('clears all cache for a specific user when userId is provided', async () => {
      await setCachedCatalog('tracks', [{ id: 'u1' }], {
        userId: 1,
        serverUrl: 'https://web.puuk.fun',
      });
      await setCachedCatalog('tracks', [{ id: 'u2' }], {
        userId: 2,
        serverUrl: 'https://web.puuk.fun',
      });

      await clearCatalogCache({ userId: 1 });

      expect(
        await getCachedCatalog('tracks', {
          userId: 1,
          serverUrl: 'https://web.puuk.fun',
        }),
      ).toBeNull();
      expect(
        await getCachedCatalog('tracks', {
          userId: 2,
          serverUrl: 'https://web.puuk.fun',
        }),
      ).not.toBeNull();
    });

    it('completely clears all catalog cache when no userId is specified', async () => {
      await setCachedCatalog('tracks', [{ id: '1' }], {
        userId: 1,
        serverUrl: 'https://web.puuk.fun',
      });
      await setCachedCatalog('albums', [{ id: '2' }], {
        userId: 2,
        serverUrl: 'https://web.puuk.fun',
      });

      await clearCatalogCache();

      expect(
        await getCachedCatalog('tracks', {
          userId: 1,
          serverUrl: 'https://web.puuk.fun',
        }),
      ).toBeNull();
      expect(
        await getCachedCatalog('albums', {
          userId: 2,
          serverUrl: 'https://web.puuk.fun',
        }),
      ).toBeNull();
    });
  });

  describe('stale-while-revalidate & deduplication', () => {
    it('deduplicates parallel calls for the same resource to a single network request', async () => {
      authFetch.mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 20));
        return {
          ok: true,
          status: 200,
          json: async () => [{ id: 'shared', title: 'Shared Song' }],
        };
      });

      const onData1 = jest.fn();
      const onData2 = jest.fn();

      const [res1, res2] = await Promise.all([
        fetchCatalogWithCache('/api/tracks', {
          key: 'tracks',
          userId: 10,
          serverUrl: 'https://web.puuk.fun',
          onData: onData1,
        }),
        fetchCatalogWithCache('/api/tracks', {
          key: 'tracks',
          userId: 10,
          serverUrl: 'https://web.puuk.fun',
          onData: onData2,
        }),
      ]);

      expect(res1.data).toEqual([{ id: 'shared', title: 'Shared Song' }]);
      expect(res2.data).toEqual([{ id: 'shared', title: 'Shared Song' }]);
      // Single network fetch executed!
      expect(authFetch).toHaveBeenCalledTimes(1);

      // Both callers received onData callback with fresh data!
      expect(onData1).toHaveBeenCalledWith(
        [{ id: 'shared', title: 'Shared Song' }],
        { fromCache: false, isStale: false },
      );
      expect(onData2).toHaveBeenCalledWith(
        [{ id: 'shared', title: 'Shared Song' }],
        { fromCache: false, isStale: false },
      );

      // The result is actually saved in cache and readable without network request
      const cachedEntry = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(cachedEntry).not.toBeNull();
      expect(cachedEntry.data).toEqual([
        { id: 'shared', title: 'Shared Song' },
      ]);
      expect(cachedEntry.isStale).toBe(false);
    });

    it('caller with aborted signal aborts immediately without breaking shared network request', async () => {
      let resolveFetch;
      authFetch.mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveFetch = r;
          }),
      );

      const controller = new AbortController();

      const req1 = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });

      const req2 = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        signal: controller.signal,
      });

      // Abort caller 2 before network finishes
      controller.abort();

      await expect(req2).rejects.toThrow('Aborted');

      // Caller 1 continues and completes successfully
      resolveFetch({
        ok: true,
        status: 200,
        json: async () => [{ id: 'ok-1', title: 'Success' }],
      });

      const res1 = await req1;
      expect(res1.data).toEqual([{ id: 'ok-1', title: 'Success' }]);
    });

    it('forceRefresh does not delete a newer inFlightRequests promise', async () => {
      let resolveReq1;
      const promise1 = new Promise((r) => {
        resolveReq1 = r;
      });
      authFetch.mockImplementationOnce(() => promise1);

      // Start Request 1
      const req1 = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });

      // Start Request 2 with forceRefresh
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ id: 'fresh-2' }],
      });
      const req2 = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      // Now resolve Req 1 afterwards
      resolveReq1({
        ok: true,
        status: 200,
        json: async () => [{ id: 'slow-1' }],
      });

      await Promise.all([req1, req2]);

      // Cache stores fresh-2
      const cached = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(cached.data).toEqual([{ id: 'fresh-2' }]);
    });

    it('immediately yields cached data, fetches fresh in background, and preserves stale on network failure', async () => {
      const staleTracks = [{ id: 'stale-1', title: 'Old Song' }];
      await setCachedCatalog('tracks', staleTracks, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        savedAt: Date.now() - 200000, // expired
      });

      // Network fails
      authFetch.mockRejectedValueOnce(new TypeError('Network request failed'));

      const onDataCalls = [];
      const result = await fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        ttlMs: 1000,
        onData: (data, meta) => onDataCalls.push({ data, meta }),
      });

      // Callback received cached data immediately
      expect(onDataCalls.length).toBe(1);
      expect(onDataCalls[0].data).toEqual(staleTracks);
      expect(onDataCalls[0].meta.fromCache).toBe(true);
      expect(onDataCalls[0].meta.isStale).toBe(true);

      // Stale data was preserved
      expect(result.data).toEqual(staleTracks);
      expect(result.isStale).toBe(true);
      expect(result.fromCache).toBe(true);
      expect(result.error).toBeTruthy();
    });

    it('does not overwrite newer cache entry with a slower, superseded response', async () => {
      let resolveSlow;
      const slowPromise = new Promise((r) => {
        resolveSlow = r;
      });

      // Request 1 is slow
      authFetch.mockImplementationOnce(() => slowPromise);

      const req1 = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      // Request 2 starts later and finishes quickly with fresh data
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ id: 'fresh-req-2', title: 'Fresh Version' }],
      });

      const req2 = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      await req2;

      const cacheAfterReq2 = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(cacheAfterReq2.data).toEqual([
        { id: 'fresh-req-2', title: 'Fresh Version' },
      ]);

      // Now resolve the older slow request 1
      resolveSlow({
        ok: true,
        status: 200,
        json: async () => [
          { id: 'stale-req-1', title: 'Old Outdated Version' },
        ],
      });

      await req1;

      // Must NOT have overwritten fresh-req-2!
      const finalCache = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(finalCache.data).toEqual([
        { id: 'fresh-req-2', title: 'Fresh Version' },
      ]);
    });

    it('does not cache 401 unauthorized response', async () => {
      authFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
      });

      await expect(
        fetchCatalogWithCache('/api/tracks', {
          key: 'tracks',
          userId: 10,
          serverUrl: 'https://web.puuk.fun',
          forceRefresh: true,
        }),
      ).rejects.toThrow('HTTP 401');

      const cached = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(cached).toBeNull();
    });
  });

  describe('интеграционные сценарии UI каталога (App.js & HomeScreen)', () => {
    it('UI появляется из локального кэша до завершения сети и затем обновляется', async () => {
      const cached = [{ id: '1', title: 'Cached Song' }];
      await setCachedCatalog('tracks', cached, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });

      let resolveNetwork;
      const networkPromise = new Promise((r) => {
        resolveNetwork = r;
      });
      authFetch.mockImplementationOnce(() => networkPromise);

      const uiUpdates = [];
      const fetchTask = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
        onData: (data, meta) => uiUpdates.push({ data, meta }),
      });

      // Let microtasks tick for local cache read
      await new Promise((r) => setTimeout(r, 10));

      // UI receives cached tracks immediately, before network promise resolves!
      expect(uiUpdates.length).toBe(1);
      expect(uiUpdates[0].data).toEqual(cached);
      expect(uiUpdates[0].meta.fromCache).toBe(true);

      // Now network resolves
      resolveNetwork({
        ok: true,
        status: 200,
        json: async () => [{ id: '1', title: 'Fresh Song' }],
      });
      await fetchTask;

      expect(uiUpdates.length).toBe(2);
      expect(uiUpdates[1].data).toEqual([{ id: '1', title: 'Fresh Song' }]);
      expect(uiUpdates[1].meta.fromCache).toBe(false);
    });

    it('ошибка сети не очищает уже показанный каталог', async () => {
      const cached = [{ id: '1', title: 'Song 1' }];
      await setCachedCatalog('tracks', cached, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });

      authFetch.mockRejectedValueOnce(new TypeError('Network request failed'));

      let uiTracks = null;
      const res = await fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
        onData: (data) => {
          uiTracks = data;
        },
      });

      // Stale tracks remain on screen
      expect(uiTracks).toEqual(cached);
      expect(res.data).toEqual(cached);
      expect(res.isStale).toBe(true);
    });

    it('смена пользователя не показывает старый каталог', async () => {
      await setCachedCatalog('tracks', [{ id: 'u1-song' }], {
        userId: 1,
        serverUrl: 'https://web.puuk.fun',
      });

      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ id: 'u2-song' }],
      });

      let uiTracks = null;
      // User 2 logs in and fetches tracks
      await fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 2,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
        onData: (data) => {
          uiTracks = data;
        },
      });

      // Must not show user 1's tracks!
      expect(uiTracks).toEqual([{ id: 'u2-song' }]);
      expect(uiTracks).not.toEqual([{ id: 'u1-song' }]);
    });

    it('validates network response data before caching when validate option is provided', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ error: 'malformed payload' }),
      });

      const onError = jest.fn();
      await expect(
        fetchCatalogWithCache('/api/history', {
          key: 'history_test_validate',
          userId: 1,
          serverUrl: 'https://puuk.app',
          validate: (data) => Array.isArray(data),
          onError,
        }),
      ).rejects.toThrow('Validation failed for response data');

      expect(onError).toHaveBeenCalled();
      const cached = await getCachedCatalog('history_test_validate', {
        userId: 1,
        serverUrl: 'https://puuk.app',
      });
      expect(cached).toBeNull();
    });

    it('falls back to stale cache with error if network response fails validate', async () => {
      await setCachedCatalog('history_test_validate', [{ id: 1 }], {
        userId: 1,
        serverUrl: 'https://puuk.app',
      });

      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ error: 'malformed' }),
      });

      const result = await fetchCatalogWithCache('/api/history', {
        key: 'history_test_validate',
        userId: 1,
        serverUrl: 'https://puuk.app',
        forceRefresh: true,
        validate: (data) => Array.isArray(data),
      });

      expect(result.fromCache).toBe(true);
      expect(result.isStale).toBe(true);
      expect(result.data).toEqual([{ id: 1 }]);
      expect(result.error).toBeTruthy();
    });
  });

  describe('mergeTracks - Дедупликация и сохранение порядка', () => {
    it('объединяет страницы без дубликатов по track.id с сохранением порядка', () => {
      const page1 = [
        { id: '1', title: 'Song 1' },
        { id: '2', title: 'Song 2' },
      ];
      const page2 = [
        { id: '2', title: 'Song 2 (updated)' },
        { id: '3', title: 'Song 3' },
      ];

      const merged = mergeTracks(page1, page2);
      expect(merged).toHaveLength(3);
      expect(merged.map((t) => t.id)).toEqual(['1', '2', '3']);
      expect(merged[1].title).toBe('Song 2 (updated)');
    });

    it('корректно обрабатывает пустые списки или элементы без id', () => {
      expect(mergeTracks([], [])).toEqual([]);
      expect(
        mergeTracks([{ id: '1' }], [null, undefined, {}, { id: '2' }]),
      ).toEqual([{ id: '1' }, { id: '2' }]);
    });

    it('merge id vs track_id duplicate replacement with preserved order', () => {
      const page1 = [
        { id: 'track-100', title: 'Initial by id' },
        { id: 'track-200', title: 'Keep unmodified' },
      ];
      const page2 = [
        {
          track_id: 'track-100',
          title: 'Replaced by legacy track_id',
          album: 'Updated Album',
        },
      ];
      const merged = mergeTracks(page1, page2);
      expect(merged).toHaveLength(2);
      expect(merged[0]).toEqual({
        track_id: 'track-100',
        title: 'Replaced by legacy track_id',
        album: 'Updated Album',
      });
      expect(merged[1].id).toBe('track-200');

      // Inverse: initial track_id replaced by id
      const page3 = [{ track_id: 'track-300', title: 'Legacy Initial' }];
      const page4 = [{ id: 'track-300', title: 'Canonical Replacement' }];
      const mergedInv = mergeTracks(page3, page4);
      expect(mergedInv).toHaveLength(1);
      expect(mergedInv[0]).toEqual({
        id: 'track-300',
        title: 'Canonical Replacement',
      });
    });

    it('merge track_id 0 and deduplicates with id 0', () => {
      const page1 = [{ track_id: 0, title: 'Zero Track Initial' }];
      const page2 = [
        { id: 0, title: 'Zero Track Replaced' },
        { track_id: 'next-1', title: 'Next Track' },
      ];
      const merged = mergeTracks(page1, page2);
      expect(merged).toHaveLength(2);
      expect(merged[0]).toEqual({ id: 0, title: 'Zero Track Replaced' });
      expect(merged[1]).toEqual({ track_id: 'next-1', title: 'Next Track' });
    });

    it('missing identity ignored across both current and incoming lists', () => {
      const current = [
        null,
        undefined,
        {},
        { id: '' },
        { id: '   ' },
        { track_id: null },
        { id: 'valid-current', title: 'Valid 1' },
      ];
      const incoming = [
        null,
        {},
        { id: null, track_id: undefined },
        { id: '   ' },
        { track_id: 'valid-incoming', title: 'Valid 2' },
      ];
      const merged = mergeTracks(current, incoming);
      expect(merged).toEqual([
        { id: 'valid-current', title: 'Valid 1' },
        { track_id: 'valid-incoming', title: 'Valid 2' },
      ]);
    });
  });

  describe('fetchTracksPage & кэширование страниц', () => {
    it('нормализует каждую строку один раз на страницу сети или кэша', async () => {
      const rows = Array.from({ length: 30 }, (_, id) => ({ id }));
      const owner = { userId: 10, onData: jest.fn(), onNetworkReady: jest.fn() };
      const response = { ok: true, json: async () => rows };
      const normalize = jest.spyOn(trackAdapter, 'normalizeTrack');
      try {
        authFetch.mockResolvedValueOnce(response);
        await fetchTracksPage(0, 30, owner);
        expect(normalize).toHaveBeenCalledTimes(30);

        normalize.mockClear();
        await fetchTracksPage(0, 30, owner);
        expect(normalize).toHaveBeenCalledTimes(30);
        expect(authFetch).toHaveBeenCalledTimes(1);
        expect(owner.onNetworkReady).toHaveBeenCalledTimes(1);
        expect(owner.onNetworkReady).toHaveBeenCalledWith();

        normalize.mockClear();
        authFetch.mockResolvedValueOnce(response);
        await fetchTracksPage(0, 30, { ...owner, ttlMs: -1 });
        expect(normalize).toHaveBeenCalledTimes(60);
        expect(owner.onData).toHaveBeenCalledTimes(4);
        expect(owner.onNetworkReady).toHaveBeenCalledTimes(2);
      } finally {
        normalize.mockRestore();
      }
    });

    it('проверяет идентификаторы старого кэша до запроса даже без обработчиков', async () => {
      await setCachedCatalog('tracks_page_0', [{ id: '\ud800' }], { userId: 10, savedAt: 0 });
      await expect(fetchTracksPage(0, 30, { userId: 10 })).rejects.toThrow(URIError);
      expect(authFetch).not.toHaveBeenCalled();
    });

    it('повторно проверяет данные, если обработчик onNetworkSuccess меняет страницу', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true, json: async () => [{ id: 'before' }],
      });
      const onData = jest.fn();
      const result = await fetchTracksPage(0, 30, {
        userId: 10,
        onData,
        onNetworkSuccess(page) {
          page.items = [null, { track_id: ' after ' }];
        },
      });
      expect(onData.mock.calls[0][0].items[0].id).toBe('before');
      expect(result.data.items).toMatchObject([
        { id: 'after', track_id: 'after', title: 'Unknown Track' },
      ]);
    });

    it('при общем сетевом запросе сохраняет независимость подписчиков и разделение пользователей', async () => {
      authFetch
        .mockResolvedValueOnce({ ok: true, json: async () => [{ id: 'same', is_liked: true }] })
        .mockResolvedValueOnce({ ok: true, json: async () => [{ id: 'same', is_liked: false }] });
      const onNetworkReady = jest.fn();
      const owner = { userId: 10, onNetworkReady };
      const [first, second, other] = await Promise.all([
        fetchTracksPage(0, 30, owner),
        fetchTracksPage(0, 30, {
          ...owner,
          onData: (page) => { page.items[0].is_liked = false; },
        }),
        fetchTracksPage(0, 30, { userId: 11 }),
      ]);
      expect(authFetch).toHaveBeenCalledTimes(2);
      expect(onNetworkReady).toHaveBeenCalledTimes(1);
      expect(second.data.items[0].is_liked).toBe(true);
      second.data.items[0].is_liked = false;
      expect(first.data.items[0].is_liked).toBe(true);
      expect(other.data.items[0].is_liked).toBe(false);
    });

    it('сохраняет порядок SWR и изолирует треки и исполнителей у каждого получателя', async () => {
      const owner = { userId: 10, serverUrl: 'https://one.test' };
      const row = {
        track_id: 0, artist_id: 'a', artist: 'Artist',
        album_artists: [{ id: 'b', name: 'Album Artist' }],
      };
      await setCachedCatalog('tracks_page_0', [null, { ...row, is_liked: false }], {
        ...owner, savedAt: 0,
      });
      authFetch.mockResolvedValueOnce({
        ok: true, json: async () => ({ items: [{ ...row, is_liked: true }] }),
      });

      const calls = [];
      const receive = (label, page) => {
        const track = page.items[0];
        calls.push([label, page.offset, track.is_liked, track.artists[0].name, track.album_artists[0].name]);
        page.offset = 100;
        track.is_liked = null;
        track.artists[0].name = 'changed';
        track.album_artists[0].name = 'changed';
        page.items.pop();
      };
      const result = await fetchTracksPage(0, 1, {
        ...owner,
        onData: (page, meta) => receive(meta, page),
        onCachedData: (page) => receive('cached', page),
        onFreshData: (page) => receive('fresh', page),
        onNetworkSuccess: () => calls.push('success'),
      });

      const stale = [0, false, 'Artist', 'Album Artist'];
      const fresh = [0, true, 'Artist', 'Album Artist'];
      expect(calls).toEqual([
        [{ fromCache: true, isStale: true }, ...stale],
        ['cached', ...stale],
        [{ fromCache: false, isStale: false }, ...fresh],
        ['fresh', ...fresh],
        'success',
      ]);
      expect(result.data).toMatchObject({
        offset: 0, hasMore: true,
        items: [{ id: 0, coverArt: 'https://one.test/api/cover/0', is_liked: true }],
      });
      const cached = await getCachedCatalog('tracks_page_0', owner);
      expect(cached.data).toEqual(result.data);
      receive('result', result.data);
      expect(cached.data.items[0]).toMatchObject({
        is_liked: true,
        artists: [{ name: 'Artist' }],
        album_artists: [{ name: 'Album Artist' }],
      });
    });

    it('при ошибке обновления сохраняет метаданные старой страницы и заново проверяет записи следующего запроса', async () => {
      const owner = { userId: 10, serverUrl: 'https://one.test' };
      const old = {
        page: 7, offset: 45, hasMore: false, custom: 'preserved',
        items: [
          null, {}, { id: ' ' },
          { id: ' ', track_id: ' x/y ', artist: 'A', artist_id: 'a', artists: [], artists_revision: -1 },
        ],
      };
      await setCachedCatalog('tracks_page_0', old, { ...owner, savedAt: 0 });
      const failure = new Error('offline');
      authFetch.mockRejectedValueOnce(failure);
      const result = await fetchTracksPage(0, 1, {
        ...owner,
        onData: (page) => { page.items[0].title = 'changed'; },
      });
      expect(result).toMatchObject({
        fromCache: true, isStale: true, error: failure,
        data: {
          ...old,
          items: [{
            id: 'x/y', track_id: 'x/y', title: 'Unknown Track',
            coverArt: 'https://one.test/api/cover/x%2Fy', artists: [], artists_revision: 0,
          }],
        },
      });

      old.items[3].track_id = 'another';
      const next = await fetchTracksPage(0, 1, { ...owner, ttlMs: Infinity });
      expect(next.data.items[0].id).toBe('another');
      expect(result.data.items[0].id).toBe('x/y');
    });

    it('первый запрос использует limit=30&offset=0 и формирует правильную структуру страницы', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          { id: 't-1', title: 'Track 1' },
          { id: 't-2', title: 'Track 2' },
        ],
      });

      const res = await fetchTracksPage(0, 30, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      expect(authFetch).toHaveBeenCalledWith(
        '/api/tracks?limit=30&offset=0',
        expect.anything(),
      );

      expect(res.data).toEqual({
        page: 0,
        limit: 30,
        offset: 0,
        items: [
          {
            artists: [], artists_revision: 0, album_artists: [], album_artists_revision: 0,
            id: 't-1',
            track_id: 't-1',
            title: 'Track 1',
            artist: 'Unknown Artist',
            coverArt: 'https://web.puuk.fun/api/cover/t-1',
          },
          {
            artists: [], artists_revision: 0, album_artists: [], album_artists_revision: 0,
            id: 't-2',
            track_id: 't-2',
            title: 'Track 2',
            artist: 'Unknown Artist',
            coverArt: 'https://web.puuk.fun/api/cover/t-2',
          },
        ],
        hasMore: false, // 2 items < 30
      });
    });

    it('страницы кэшируются независимо (tracks_page_0 vs tracks_page_30)', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ id: 'p0-track' }],
      });
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ id: 'p30-track' }],
      });

      await fetchTracksPage(0, 30, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });
      await fetchTracksPage(30, 30, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      const cachePage0 = await getCachedCatalog('tracks_page_0', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      const cachePage30 = await getCachedCatalog('tracks_page_30', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });

      expect(cachePage0).not.toBeNull();
      expect(cachePage30).not.toBeNull();
      expect(cachePage0.data.items[0].id).toBe('p0-track');
      expect(cachePage30.data.items[0].id).toBe('p30-track');
    });

    it('fetchTracksPage корректно прокидывает onFreshData и onCachedData с нормализацией', async () => {
      const onFreshData = jest.fn();
      const onCachedData = jest.fn();

      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ id: 'fd-1', title: 'Fresh Callback Track' }],
      });

      await fetchTracksPage(0, 30, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
        onFreshData,
        onCachedData,
      });

      expect(onFreshData).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 0,
          limit: 30,
          offset: 0,
          items: [expect.objectContaining({ id: 'fd-1' })],
        }),
      );
    });

    it('onData устаревшего forceRefresh запроса не вызывается после завершения более нового запроса', async () => {
      let resolveOldReq;
      const oldReqPromise = new Promise((r) => {
        resolveOldReq = r;
      });
      authFetch.mockImplementationOnce(() => oldReqPromise);

      const oldOnData = jest.fn();
      const req1 = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
        onData: oldOnData,
      });

      // Newer request starts and finishes
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ id: 'new-fresh-data' }],
      });
      const newOnData = jest.fn();
      const req2 = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
        onData: newOnData,
      });

      await req2;
      expect(newOnData).toHaveBeenCalledWith([{ id: 'new-fresh-data' }], {
        fromCache: false,
        isStale: false,
      });

      // Now resolve the old slow request
      resolveOldReq({
        ok: true,
        status: 200,
        json: async () => [{ id: 'old-stale-data' }],
      });

      await req1;

      // The old request's onData must NOT have been called with the stale data!
      expect(oldOnData).not.toHaveBeenCalledWith(
        [{ id: 'old-stale-data' }],
        expect.anything(),
      );
    });

    it('устаревший forceRefresh не удаляет snapshot, записанный более новым запросом', async () => {
      let resolveOldReq;
      const oldReqPromise = new Promise((resolve) => {
        resolveOldReq = resolve;
      });
      authFetch.mockImplementationOnce(() => oldReqPromise);

      const oldRequest = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [{ id: 'newer-track' }],
      });
      await fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      resolveOldReq({
        ok: true,
        status: 200,
        json: async () => [{ id: 'older-track' }],
      });
      await oldRequest;

      const cached = await getCachedCatalog('tracks', {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
      });
      expect(cached?.data).toEqual([{ id: 'newer-track' }]);
    });

    it('нормализует legacy track_id и сохраняет все поля трека при пагинации каталога', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          {
            track_id: 'legacy-uuid-99',
            title: 'Legacy Song',
            artist: 'Legacy Artist',
            album: 'Vintage LP',
            year: 1982,
            genre: 'Synthpop',
            bpm: 120,
            duration: 215.5,
            file_path: 'vintage/song.mp3',
            custom_metadata: { source: 'tape' },
          },
        ],
      });

      const res = await fetchTracksPage(0, 30, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      expect(res.data.items).toHaveLength(1);
      const item = res.data.items[0];
      expect(item.id).toBe('legacy-uuid-99');
      expect(item.track_id).toBe('legacy-uuid-99');
      expect(item.title).toBe('Legacy Song');
      expect(item.artist).toBe('Legacy Artist');
      expect(item.album).toBe('Vintage LP');
      expect(item.year).toBe(1982);
      expect(item.genre).toBe('Synthpop');
      expect(item.bpm).toBe(120);
      expect(item.duration).toBe(215.5);
      expect(item.file_path).toBe('vintage/song.mp3');
      expect(item.custom_metadata).toEqual({ source: 'tape' });
      expect(item.coverArt).toBe(
        'https://web.puuk.fun/api/cover/legacy-uuid-99',
      );
    });

    it('корректно формирует fallback coverArt для трека с числовым id 0', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          { id: 0, title: 'Zero Track', artist: 'Zero Artist' },
        ],
      });

      const res = await fetchTracksPage(0, 30, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      expect(res.data.items).toHaveLength(1);
      const item = res.data.items[0];
      expect(item.id).toBe(0);
      expect(item.track_id).toBe(0);
      expect(item.coverArt).toBe('https://web.puuk.fun/api/cover/0');
    });

    it('игнорирует записи без валидного идентификатора при формировании страницы каталога', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          { id: 'valid-item-1', title: 'Good Track' },
          null,
          {},
          { id: '' },
          { id: '   ' },
          { track_id: 'valid-item-2', title: 'Good Legacy Track' },
        ],
      });

      const res = await fetchTracksPage(0, 30, {
        userId: 10,
        serverUrl: 'https://web.puuk.fun',
        forceRefresh: true,
      });

      expect(res.data.items).toHaveLength(2);
      expect(res.data.items[0].id).toBe('valid-item-1');
      expect(res.data.items[1].id).toBe('valid-item-2');
    });

    it('deriveCacheKeyFromEndpoint формирует безопасные ключи с query-параметрами', () => {
      expect(deriveCacheKeyFromEndpoint('/api/tracks?limit=30&offset=0')).toBe(
        'tracks_limit_30_offset_0',
      );
      expect(deriveCacheKeyFromEndpoint('/api/tracks?limit=30&offset=30')).toBe(
        'tracks_limit_30_offset_30',
      );
      expect(deriveCacheKeyFromEndpoint('/api/albums')).toBe('albums');
    });
  });

  describe('защита от коллизий и нормализация serverUrl в getCacheKey', () => {
    it('нормализует serverUrl (trailing slashes, регистр, пробелы)', () => {
      expect(normalizeServerUrl('  https://FOO.bar/  ')).toBe(
        'https://foo.bar',
      );
      expect(normalizeServerUrl('http://192.168.1.100:8000///')).toBe(
        'http://192.168.1.100:8000',
      );
      expect(normalizeServerUrl('')).toBe('');
      expect(normalizeServerUrl(null)).toBe('');
    });

    it('практически исключает коллизии для похожих URL (https://foo.bar vs https://foo/bar)', () => {
      const key1 = getCacheKey('tracks', 'https://foo.bar', 1);
      const key2 = getCacheKey('tracks', 'https://foo/bar', 1);

      expect(key1).not.toBe(key2);
      expect(key1).toContain('foo_bar');
      expect(key2).toContain('foo_bar');
      // Хэши должны различаться
      expect(hashString('https://foo.bar')).not.toBe(
        hashString('https://foo/bar'),
      );
    });

    it('изолирует кэш при смене порта или протокола сервера', () => {
      const keyHttp = getCacheKey('tracks', 'http://puuk.fun:8000', 1);
      const keyHttps = getCacheKey('tracks', 'https://puuk.fun:8000', 1);
      const keyAltPort = getCacheKey('tracks', 'http://puuk.fun:3000', 1);

      expect(keyHttp).not.toBe(keyHttps);
      expect(keyHttp).not.toBe(keyAltPort);
    });
  });

  describe('отмена in-flight запросов при clearCatalogCache / logout и защита от сохранения stale snapshot', () => {
    it('clearCatalogCache({ userId }) отменяет активный in-flight запрос и не даёт ему записать snapshot на диск', async () => {
      let resolveNetwork;
      authFetch.mockImplementation((endpoint, options) => {
        return new Promise((resolve, reject) => {
          if (options?.signal?.aborted) {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            return reject(err);
          }
          if (options?.signal) {
            options.signal.addEventListener(
              'abort',
              () => {
                const err = new Error('Aborted');
                err.name = 'AbortError';
                reject(err);
              },
              { once: true },
            );
          }
          resolveNetwork = () => {
            resolve({
              ok: true,
              status: 200,
              json: async () => [
                { id: 'stale-user1-track', title: 'Should Not Persist' },
              ],
            });
          };
        });
      });

      const onData = jest.fn();
      // Стартуем сетевой запрос для User 1
      const fetchPromise = fetchCatalogWithCache('/api/tracks', {
        key: 'tracks',
        userId: 1,
        serverUrl: 'https://puuk.app',
        onData,
      });

      // Даём промису перейти от чтения кэша к сетевому запросу
      await new Promise((r) => setImmediate(r));

      // Пользователь делает logout
      await clearCatalogCache({ userId: 1 });

      // Позже старый сетевой ответ пытается разрешиться
      if (resolveNetwork) resolveNetwork();

      try {
        await fetchPromise;
      } catch (err) {
        expect(err.name).toBe('AbortError');
      }

      // 1. onData не должен был вызваться с результатами старого запроса
      expect(onData).not.toHaveBeenCalled();

      // 2. Кэш User 1 на диске и в памяти должен быть чистым (не восстановлен старым запросом!)
      const cached = await getCachedCatalog('tracks', {
        userId: 1,
        serverUrl: 'https://puuk.app',
      });
      expect(cached).toBeNull();
    });

    it('полный clearCatalogCache() отменяет все активные in-flight запросы', async () => {
      let abortedSignalsCount = 0;
      authFetch.mockImplementation((endpoint, options) => {
        if (options?.signal) {
          options.signal.addEventListener(
            'abort',
            () => {
              abortedSignalsCount += 1;
            },
            { once: true },
          );
        }
        return new Promise(() => {}); // hang
      });

      // Запускаем два параллельных запроса для разных ключей
      fetchCatalogWithCache('/api/favorites', { key: 'favorites', userId: 1 });
      fetchCatalogWithCache('/api/playlists', { key: 'playlists', userId: 1 });

      // Даём промисам перейти от чтения кэша к сетевым запросам
      await new Promise((r) => setImmediate(r));

      // Вызываем полный clear
      await clearCatalogCache();

      // Оба in-flight запроса должны быть отменены
      expect(abortedSignalsCount).toBe(2);
    });

    it('защищает от race condition: если clearCatalogCache({ userId }) происходит во время асинхронного перемещения файла snapshot, файл удаляется с диска', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          { id: 'late-race-user-track', title: 'Late User Race' },
        ],
      });

      const originalMove = MockFile.prototype.move;
      MockFile.prototype.move = async function (dest) {
        // Симулируем logout конкретного пользователя во время файлового I/O
        await clearCatalogCache({ userId: 1 });
        return originalMove.call(this, dest);
      };

      const onData = jest.fn();
      try {
        await fetchCatalogWithCache('/api/tracks', {
          key: 'tracks',
          userId: 1,
          serverUrl: 'https://puuk.app',
          onData,
        });
      } finally {
        MockFile.prototype.move = originalMove;
      }

      // 1. onData не должен был вызваться
      expect(onData).not.toHaveBeenCalled();

      // 2. Файл кэша не должен остаться на диске или в памяти
      const cached = await getCachedCatalog('tracks', {
        userId: 1,
        serverUrl: 'https://puuk.app',
      });
      expect(cached).toBeNull();
    });

    it('защищает от race condition: если полный clearCatalogCache() происходит во время асинхронного перемещения файла snapshot, файл удаляется с диска', async () => {
      authFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => [
          { id: 'late-race-global-track', title: 'Late Global Race' },
        ],
      });

      const originalMove = MockFile.prototype.move;
      MockFile.prototype.move = async function (dest) {
        // Симулируем полный сброс кэша прямо во время записи
        await clearCatalogCache();
        return originalMove.call(this, dest);
      };

      const onData = jest.fn();
      try {
        await fetchCatalogWithCache('/api/tracks', {
          key: 'tracks',
          userId: 1,
          serverUrl: 'https://puuk.app',
          onData,
        });
      } finally {
        MockFile.prototype.move = originalMove;
      }

      expect(onData).not.toHaveBeenCalled();

      const cached = await getCachedCatalog('tracks', {
        userId: 1,
        serverUrl: 'https://puuk.app',
      });
      expect(cached).toBeNull();
    });
  });
});


it('invalidates only the active user and server namespace', async () => {
  await setCachedCatalog('tracks', ['old'], { serverUrl: 'https://one', userId: 1 });
  await setCachedCatalog('tracks', ['other server'], { serverUrl: 'https://two', userId: 1 });
  await setCachedCatalog('tracks', ['other user'], { serverUrl: 'https://one', userId: 2 });
  await invalidateArtistCreditsCache({ serverUrl: 'https://one', userId: 1 });
  expect(await getCachedCatalog('tracks', { serverUrl: 'https://one', userId: 1 })).toBeNull();
  expect((await getCachedCatalog('tracks', { serverUrl: 'https://two', userId: 1 })).data).toEqual(['other server']);
  expect((await getCachedCatalog('tracks', { serverUrl: 'https://one', userId: 2 })).data).toEqual(['other user']);
});
