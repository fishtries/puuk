import { authFetch } from '../../../shared/api/api';
import { saveCollection } from '../..';
import {
  captureFavoritesSnapshotGuard,
  getLocalDislikeIds,
  getRatingOverlay,
  projectFavoriteTracks,
  setLocalRating,
  startOutboxSync,
} from '../runtime';

const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
const ownerA = {
  owner: { origin: 'https://puuk.test', userId: 1 },
  activationId: 'a',
  generation: 1,
};
const ownerB = {
  owner: { ...ownerA.owner, userId: 2 },
  activationId: 'b',
  generation: 2,
};
let mockActive;
let mockNetwork;
let mockDb;
let mockId;
const mockSessionListeners = new Set();
const mockNetworkListeners = new Set();
const mockChanges = [];

jest.mock('../../session', () => ({
  createOfflineId: () => `rating-${++mockId}`,
  getOfflineSession: () => mockActive,
  isOfflineSessionCurrent: (session) => !!session && session === mockActive,
  ownerKey: ({ origin, userId }) => JSON.stringify([origin, userId]),
  subscribeOfflineIndex: (listener) => {
    mockSessionListeners.add(listener);
    return () => mockSessionListeners.delete(listener);
  },
  notifyOfflineIndex: (event) => {
    mockChanges.push(event);
    mockSessionListeners.forEach((listener) => listener(event));
  },
}));
jest.mock('../../../utils/networkPolicy', () => ({
  getCurrentNetworkPolicy: () => ({ isConnected: mockNetwork }),
  subscribeNetworkPolicy: (listener) => {
    mockNetworkListeners.add(listener);
    return () => mockNetworkListeners.delete(listener);
  },
}));
jest.mock('../../storage', () => ({
  offlineDatabase: async () => ({
    runSync: (statement, ...args) => mockDb.prepare(statement).run(...args),
    getFirstSync: (statement, ...args) =>
      mockDb.prepare(statement).get(...args),
    getAllSync: (statement, ...args) => mockDb.prepare(statement).all(...args),
    withTransactionSync: (work) => {
      mockDb.exec('BEGIN');
      try {
        work();
        mockDb.exec('COMMIT');
      } catch (error) {
        mockDb.exec('ROLLBACK');
        throw error;
      }
    },
  }),
}));
jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.test',
  authFetch: jest.fn(),
  getCachedUser: () => mockActive && { id: mockActive.owner.userId },
  getAuthSessionGeneration: () => mockActive?.generation,
}));
jest.mock('../..', () => ({
  displayTrack: (track) => ({ id: track.id, title: track.title }),
  FAVORITES_COLLECTION: { kind: 'favorites', collectionId: 'favorites' },
  saveCollection: jest.fn(),
}));

function activate(session) {
  const previous = mockActive;
  mockActive = null;
  mockSessionListeners.forEach((listener) =>
    listener({ type: 'closed', session: previous }),
  );
  const { origin, userId } = session.owner;
  mockDb
    .prepare('INSERT OR REPLACE INTO activation VALUES (1,?,?)')
    .run(JSON.stringify([origin, userId]), session.activationId);
  mockActive = session;
  mockSessionListeners.forEach((listener) =>
    listener({ type: 'opened', session }),
  );
}

function reconnect() {
  mockNetwork = true;
  mockNetworkListeners.forEach((listener) => listener({ isConnected: true }));
}

async function flush() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

const response = (data) => ({ ok: true, status: 200, json: async () => data });
let stop;
beforeAll(() => {
  mockDb = new DatabaseSync(':memory:');
  mockDb.exec(
    'CREATE TABLE activation (singleton INTEGER PRIMARY KEY, owner TEXT, activation_id TEXT)',
  );
});

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  mockNetwork = false;
  mockId ||= 0;
  mockChanges.length = 0;
  saveCollection.mockResolvedValue(true);
  activate(ownerA);
});

afterEach(() => {
  stop?.();
  stop = null;
  mockDb.exec(
    'DELETE FROM outbox_entry; DELETE FROM outbox_rating; DELETE FROM outbox_rating_projection; DELETE FROM outbox_rating_snapshot',
  );
  jest.useRealTimers();
});

afterAll(() => mockDb.close());

test('startup reads the durable overlay and reconnect drains before publishing the refresh', async () => {
  const track = { id: 'one', title: 'Favorite' };
  const local = await setLocalRating(ownerA, track, 'like');
  const isSnapshotCurrent = captureFavoritesSnapshotGuard(ownerA);
  stop = startOutboxSync();
  await flush();
  expect(authFetch).not.toHaveBeenCalled();
  expect(mockChanges).toContainEqual(
    expect.objectContaining({
      type: 'rating-overlay',
      overlay: [expect.objectContaining({ rating: 'like', track })],
    }),
  );
  expect(await projectFavoriteTracks(ownerA, [])).toEqual([
    { ...track, is_liked: true },
  ]);

  authFetch.mockImplementation(async (url, { method, body }) =>
    method === 'PUT'
      ? response({ ...body, status: 'ok', track_id: 'one', applied: true })
      : response(url.endsWith('/favorites') ? [track] : ['other']),
  );
  reconnect();
  await flush();
  expect(
    authFetch.mock.calls.map(([url]) => url.replace(ownerA.owner.origin, '')),
  ).toEqual(['/api/tracks/one/rating', '/api/favorites', '/api/dislikes']);
  expect(authFetch.mock.calls[0][1].body.operation_id).toBe(local.operationId);
  expect(saveCollection).toHaveBeenCalledWith(ownerA, expect.anything(), {
    title: 'Favorites',
    tracks: [track],
  }, { captureRetention: true, guard: expect.any(Function) });
  expect(mockChanges.slice(-3).map(({ type }) => type)).toEqual([
    'outbox-settled',
    'ratings-refreshed',
    'interactions-drained',
  ]);
  expect(await getRatingOverlay(ownerA)).toEqual([]);
  expect(isSnapshotCurrent()).toBe(false);
  expect(await getLocalDislikeIds(ownerA)).toEqual(new Set(['other']));
});

test('a new rating during a GET survives the stale snapshot and schedules another drain', async () => {
  const track = { id: 'one', title: 'Favorite' };
  await setLocalRating(ownerA, track, 'like');
  let favoriteResponse;
  let serverRating = 'neutral';
  authFetch.mockImplementation(async (url, { method, body }) => {
    if (method === 'PUT') {
      serverRating = body.rating;
      return response({
        ...body,
        status: 'ok',
        track_id: 'one',
        applied: true,
      });
    }
    if (url.endsWith('/dislikes'))
      return response(serverRating === 'dislike' ? ['one'] : []);
    if (!favoriteResponse)
      return new Promise((resolve) => {
        favoriteResponse = resolve;
      });
    return response([]);
  });
  stop = startOutboxSync();
  reconnect();
  await flush();
  const local = await setLocalRating(ownerA, track, 'dislike');
  expect(await projectFavoriteTracks(ownerA, [track])).toEqual([]);
  favoriteResponse(response([track]));
  await flush();
  const refreshes = mockChanges.filter(
    ({ type }) => type === 'ratings-refreshed',
  );
  expect(refreshes[0].overlay).toMatchObject([
    { operationId: local.operationId, state: 'pending', rating: 'dislike' },
  ]);
  expect(refreshes[1]).toMatchObject({
    favorites: [],
    dislikes: ['one'],
    overlay: [],
  });
  expect(serverRating).toBe('dislike');
});

test('an owner switch cancels the old request, keeps its overlay private and honors durable activation', async () => {
  const track = { id: 'one', title: 'Favorite' };
  await setLocalRating(ownerA, track, 'like');
  let oldResponse;
  authFetch.mockImplementation(async (_url, { method, body }) => {
    if (method !== 'PUT') return response([]);
    return new Promise((resolve) => {
      oldResponse = () =>
        resolve(
          response({ ...body, status: 'ok', track_id: 'one', applied: true }),
        );
    });
  });
  stop = startOutboxSync();
  reconnect();
  await flush();
  const oldSignal = authFetch.mock.calls[0][1].signal;
  activate(ownerB);
  await flush();
  expect(oldSignal.aborted).toBe(true);
  oldResponse();
  await flush();
  expect(await getRatingOverlay(ownerB)).toEqual([]);
  await expect(getRatingOverlay(ownerA)).rejects.toThrow('session changed');
  expect(
    mockChanges.filter(
      ({ type, session }) => type === 'ratings-refreshed' && session === ownerA,
    ),
  ).toEqual([]);
  mockDb.exec("UPDATE activation SET activation_id='revoked'");
  await expect(setLocalRating(ownerB, track, 'like')).rejects.toThrow(
    'activation changed',
  );
});

jest.mock('../../collections', () => ({
  listSavedCollections: jest.fn().mockResolvedValue([]),
  saveOfflineCollection: jest.fn().mockResolvedValue(true),
  reconcileRetention: jest.fn().mockResolvedValue(true),
}));
jest.mock('../../downloads/runtime', () => ({
  subscribeBackgroundDownloadStatus: () => () => {},
}));
jest.mock('../../collections/versionProbe', () => ({
  invalidateVersionProbe: jest.fn(), probeReadyVersions: jest.fn(),
}));

test('integrated reconnect shares the fresh Favorites GET after the PUT completes', async () => {
  const { startCollectionSync } = require('../../collections/runtime');
  const { saveOfflineCollection } = require('../../collections');
  const { probeReadyVersions } = require('../../collections/versionProbe');
  require('../..').getOfflineSession = () => mockActive;
  require('../..').isOfflineSessionCurrent = session => session === mockActive;
  let saved;
  require('../..').readCollection = async () => saved;
  require('../..').readCollectionHeader = async () => null;
  require('../..').subscribeOfflineIndex = listener => {
    mockSessionListeners.add(listener);
    return () => mockSessionListeners.delete(listener);
  };
  const track = { id: 'one', title: 'One' };
  const remote = { ...track, content_version: 'b'.repeat(64) };
  await setLocalRating(ownerA, track, 'like');
  stop = startOutboxSync();
  const stopCollections = startCollectionSync();
  try {
    const beforeTag = 'W/"' + 'a'.repeat(64) + '"';
    const afterTag = 'W/"' + 'b'.repeat(64) + '"';
    const snapshot = (data, tag) => ({
      ...response(data), headers: { get: () => tag }, text: async () => JSON.stringify(data),
    });
    authFetch.mockImplementation(async () => snapshot([], beforeTag));
    await flush();
    expect(authFetch).not.toHaveBeenCalled();
    // Simulate an existing conditional response from a previous online read.
    await require('../../../shared/api/conditionalJson').fetchFavorites(ownerA.owner, {});
    saveCollection.mockImplementation(async (_session, _key, data) => {
      saved = { ...data, tracks: data.tracks.map(require('../..').displayTrack), updatedAt: 100 };
      return true;
    });
    authFetch.mockClear();
    saveOfflineCollection.mockClear();
    probeReadyVersions.mockClear();
    let releasePut;
    authFetch.mockImplementation(async (url, { method, body, headers }) => {
      if (method === 'PUT') {
        await new Promise(resolve => { releasePut = resolve; });
        return response({ ...body, status: 'ok', track_id: 'one', applied: true });
      }
      if (url.endsWith('/dislikes')) return response(['other']);
      if (headers?.['If-None-Match'] === afterTag)
        return { status: 304, ok: false, headers: { get: () => afterTag } };
      return snapshot([remote], afterTag);
    });
    reconnect();
    await flush();
    const before = authFetch.mock.calls.map(([url, options]) => [url, options.method || 'GET']);
    releasePut();
    await flush();
    expect(before.filter(([url, method]) => url.endsWith('/favorites') && method === 'GET')).toEqual([]);
    const favorites = authFetch.mock.calls.filter(([url]) => url.endsWith('/favorites'));
    expect(favorites.map(([, options]) => options.headers['If-None-Match'])).toEqual([beforeTag]);
    expect(await getRatingOverlay(ownerA)).toEqual([]);
    expect(await getLocalDislikeIds(ownerA)).toEqual(new Set(['other']));
    expect(saveOfflineCollection).toHaveBeenCalledWith(
      ownerA, expect.anything(), expect.objectContaining({ tracks: [track] }),
      expect.objectContaining({ snapshotTracks: [track], expectedUpdatedAt: 100 }),
    );
    expect(saveOfflineCollection).toHaveBeenCalledTimes(1);
    expect(probeReadyVersions).toHaveBeenCalledWith(
      ownerA, [remote], expect.objectContaining({ session: ownerA }), { fresh: true },
    );
  } finally {
    stopCollections();
  }
});

test('a failed outbox refresh does not prevent the independent collection request', async () => {
  const { startCollectionSync } = require('../../collections/runtime');
  const index = require('../..');
  index.getOfflineSession = () => mockActive;
  index.isOfflineSessionCurrent = session => session === mockActive;
  index.readCollection = async () => null;
  index.readCollectionHeader = async () => null;
  index.subscribeOfflineIndex = require('../../session').subscribeOfflineIndex;
  const track = { id: 'one', title: 'Fallback' };
  authFetch.mockImplementation(async url => {
    if (url.endsWith('/dislikes')) return { ok: false, status: 503 };
    return response([track]);
  });
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const stopCollections = startCollectionSync();
  stop = startOutboxSync();
  try {
    await flush();
    reconnect();
    await flush();
    expect(authFetch.mock.calls.filter(([url]) => url.endsWith('/favorites'))).toHaveLength(2);
    expect(require('../../collections').saveOfflineCollection).toHaveBeenCalledWith(
      ownerA, expect.anything(), expect.objectContaining({ tracks: [track] }),
      expect.objectContaining({ snapshotTracks: [track], replaceSnapshot: true }),
    );
  } finally {
    stopCollections();
    warn.mockRestore();
  }
});

test('a failed shared overlay still refreshes playlists and leaves local repair due', async () => {
  const { startCollectionSync } = require('../../collections/runtime');
  const { reconcileRetention, saveOfflineCollection, listSavedCollections } = require('../../collections');
  const { notifyOfflineIndex, subscribeOfflineIndex } = require('../../session');
  const index = require('../..');
  index.getOfflineSession = () => mockActive;
  index.isOfflineSessionCurrent = session => session === mockActive;
  index.readCollection = async () => ({ tracks: [{ id: 'one' }], updatedAt: 1 });
  index.readCollectionHeader = async () => null;
  index.subscribeOfflineIndex = subscribeOfflineIndex;
  const playlist = { kind: 'playlist', collectionId: 'other' };
  authFetch.mockImplementation(async url =>
    response(url.endsWith('/playlists/other') ? { tracks: [{ id: 'two' }] } : []));
  stop = startOutboxSync();
  const stopCollections = startCollectionSync();
  try {
    await flush();
    listSavedCollections.mockResolvedValueOnce([playlist]);
    saveOfflineCollection.mockClear().mockRejectedValueOnce(new Error('overlay failed'));
    reconnect();
    await flush();
    expect(saveOfflineCollection).toHaveBeenCalledWith(ownerA, playlist,
      expect.objectContaining({ tracks: [{ id: 'two' }] }), expect.anything());
    reconcileRetention.mockClear();
    notifyOfflineIndex({ session: ownerA, type: 'ratings-refreshed', unchangedPlayback: true });
    await flush();
    expect(reconcileRetention).toHaveBeenCalledTimes(1);
  } finally {
    stopCollections();
  }
});

test('a queued session opening survives failure in the previous repair', async () => {
  const { startCollectionSync } = require('../../collections/runtime');
  const { reconcileRetention } = require('../../collections');
  const index = require('../..');
  index.getOfflineSession = () => mockActive;
  index.isOfflineSessionCurrent = session => session === mockActive;
  index.readCollection = async () => ({ tracks: [], updatedAt: 1 });
  index.subscribeOfflineIndex = require('../../session').subscribeOfflineIndex;
  let rejectRepair;
  reconcileRetention.mockImplementationOnce(() => new Promise((_, reject) => { rejectRepair = reject; }));
  const stopCollections = startCollectionSync();
  try {
    await flush();
    activate(ownerB);
    rejectRepair(new Error('previous database closed'));
    await flush();
    expect(reconcileRetention.mock.calls.map(([session]) => session)).toEqual([ownerA, ownerB]);
  } finally {
    stopCollections();
  }
});

test('unchanged playback defers repair, while missing files, ratings, network switches and long sessions still repair', async () => {
  const { startCollectionSync } = require('../../collections/runtime');
  const { reconcileRetention, saveOfflineCollection } = require('../../collections');
  const { probeReadyVersions, invalidateVersionProbe } = require('../../collections/versionProbe');
  const { notifyOfflineIndex, subscribeOfflineIndex } = require('../../session');
  const index = require('../..');
  index.getOfflineSession = () => mockActive;
  index.isOfflineSessionCurrent = session => session === mockActive;
  index.readCollection = async () => ({ tracks: [{ id: 'one' }], updatedAt: 1 });
  index.readCollectionHeader = async () => null;
  index.subscribeOfflineIndex = subscribeOfflineIndex;
  authFetch.mockResolvedValue(response([]));
  const emit = async event => {
    notifyOfflineIndex({ session: ownerA, ...event });
    await flush();
  };
  const same = { type: 'ratings-refreshed', unchangedPlayback: true };
  const stopCollections = startCollectionSync();
  stop = startOutboxSync();
  try {
    await flush();
    reconnect();
    await flush();
    expect(probeReadyVersions).toHaveBeenCalledTimes(1);
    for (const fn of [authFetch, probeReadyVersions, saveOfflineCollection, reconcileRetention])
      fn.mockClear();
    await emit(same);
    expect(reconcileRetention).not.toHaveBeenCalled();
    expect(saveOfflineCollection).not.toHaveBeenCalled();
    jest.setSystemTime(Date.now() + 30 * 60_000);
    await emit(same);
    expect(reconcileRetention).toHaveBeenCalledTimes(1);
    await emit({ type: 'missing', mediaKey: { trackId: 'one' } });
    expect(invalidateVersionProbe).toHaveBeenCalledWith(ownerA, 'one');
    expect(reconcileRetention).toHaveBeenLastCalledWith(ownerA, { trackId: 'one' });
    await emit({ type: 'rating' });
    expect(reconcileRetention).toHaveBeenCalledTimes(3);
    mockNetworkListeners.forEach(listener => listener({ isConnected: true, type: 'cellular' }));
    await flush();
    expect(reconcileRetention).toHaveBeenCalledTimes(4);
    expect(probeReadyVersions).not.toHaveBeenCalled();
    expect(authFetch).not.toHaveBeenCalled();
  } finally {
    stopCollections();
  }
});

test('a saved playlist 304 still repairs local state, preserving order, duplicates and audio hints', async () => {
  await getRatingOverlay(ownerA);
  const { startCollectionSync } = require('../../collections/runtime');
  const collections = require('../../collections');
  const { probeReadyVersions } = require('../../collections/versionProbe');
  const index = require('../..');
  index.getOfflineSession = () => mockActive;
  index.isOfflineSessionCurrent = session => session === mockActive;
  index.readCollection = async () => ({ tracks: [], updatedAt: 1 });
  index.readCollectionHeader = async () => ({ title: 'Local', updatedAt: 3 });
  index.subscribeOfflineIndex = require('../../session').subscribeOfflineIndex;
  const app = jest.spyOn(require('react-native').AppState, 'addEventListener')
    .mockClear().mockReturnValue({ remove() {} });
  const key = { kind: 'playlist', collectionId: '1' };
  const album = { kind: 'album', collectionId: '1' };
  collections.listSavedCollections.mockResolvedValue([key, album]);
  let tag = 'W/"' + '1'.repeat(64) + '"';
  const original = { id: 't', title: 'Трек', content_version: 'a'.repeat(64), audio_unavailable: false };
  let tracks = [{ ...original, playlist_entry_id: 3 }, { ...original, playlist_entry_id: 5 }];
  const sent = [];
  const albumTags = [];
  let denied = false;
  authFetch.mockImplementation(async (path, { headers }) => {
    if (!path.endsWith('/playlists/1')) {
      if (path.endsWith('/albums/1')) albumTags.push(headers?.['If-None-Match']);
      return response(path.endsWith('/albums/1') ? { tracks: [] } : []);
    }
    const match = headers?.['If-None-Match'];
    sent.push(match);
    if (denied) return { ok: false, status: 403 };
    const etag = { get: () => tag };
    if (tag === match) return { status: 304, headers: etag, ok: false };
    return {
      ok: true, status: 200, headers: etag,
      text: async () => JSON.stringify({ playlist: { name: 'Remote' }, tracks }),
    };
  });
  const stopCollections = startCollectionSync();
  const saved = () => collections.saveOfflineCollection.mock.calls.filter(([, item]) => item === key);
  const resume = async () => {
    app.mock.calls[0][1]('active');
    await flush();
  };
  try {
    await flush();
    reconnect();
    await flush();
    expect(sent).toEqual([undefined]);
    const first = saved()[0][2];
    expect(first.tracks).toEqual(tracks);
    first.tracks[0].title = 'Consumer edited a response';
    await resume();
    expect(sent).toEqual([undefined, tag]);
    expect(saved()[1]).toEqual([ownerA, key, { title: 'Remote', tracks },
      expect.objectContaining({ requireSaved: true, expectedUpdatedAt: 3, replaceSnapshot: true })]);
    expect(probeReadyVersions).toHaveBeenCalledWith(
      ownerA, tracks, expect.objectContaining({ session: ownerA }), { fresh: true },
    );
    tracks = tracks.slice().reverse().map(item => ({ ...item, audio_unavailable: true, content_version: null }));
    tag = 'W/"' + '2'.repeat(64) + '"';
    await resume();
    expect(saved()[2][2].tracks).toEqual(tracks);
    expect(probeReadyVersions).toHaveBeenCalledWith(
      ownerA, tracks, expect.objectContaining({ session: ownerA }), { fresh: true },
    );
    denied = true;
    await resume();
    expect(sent.at(-1)).toBe(tag);
    expect(saved()).toHaveLength(3);
    denied = false;
    await resume();
    expect(sent.at(-1)).toBeUndefined();
    expect(saved()).toHaveLength(4);
    activate(ownerB);
    await flush();
    expect(sent.at(-1)).toBeUndefined();
    expect(saved()[4][0]).toBe(ownerB);
    expect(albumTags).toEqual(Array(6).fill(undefined));
    const oversized = { ...original, title: 'a'.repeat(4 * 1024 * 1024) };
    tracks = [oversized];
    tag = 'W/"' + '3'.repeat(64) + '"';
    await resume();
    await resume();
    expect(sent.at(-1)).toBeUndefined();
    expect(saved().at(-1)[2].tracks[0].title).toHaveLength(4 * 1024 * 1024);
  } finally {
    stopCollections();
    collections.listSavedCollections.mockResolvedValue([]);
    app.mockRestore();
  }
});
