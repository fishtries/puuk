import { authFetch, getAuthSessionGeneration, getCachedUser } from '../../../shared/api/api';
import { clearFavoritesResponse } from '../../../shared/api/conditionalJson';
import { saveCollection } from '../..';
import {
  captureFavoritesSnapshotGuard,
  getLocalDislikeIds,
  getRatingOverlay,
  projectFavoriteTracks,
  recordOutcome,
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
  authFetch: jest.fn(),
  getAuthSessionGeneration: jest.fn(),
  getCachedUser: jest.fn(),
  SERVER_URL: 'https://puuk.test',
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
  mockDb.exec('CREATE TABLE collection (owner TEXT, kind TEXT, id TEXT, tracks TEXT, PRIMARY KEY(owner, kind, id))');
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
  clearFavoritesResponse();
  getAuthSessionGeneration.mockReset();
  getCachedUser.mockReset();
  mockDb.exec(
    'DELETE FROM outbox_entry; DELETE FROM outbox_rating; DELETE FROM outbox_rating_projection; DELETE FROM outbox_rating_snapshot; DELETE FROM collection',
  );
  jest.useRealTimers();
});

afterAll(() => mockDb.close());

test('unchanged playback still checks both ratings and publishes ordered events without duplicate writes', async () => {
  let tracks = [{ id: 'one', title: 'A' }];
  let dislikes = [];
  saveCollection.mockImplementation(async ({ owner }, { kind, collectionId }, data) => {
    mockDb.prepare('INSERT OR REPLACE INTO collection VALUES (?,?,?,?)').run(
      JSON.stringify([owner.origin, owner.userId]), kind, collectionId, JSON.stringify(data.tracks),
    );
    return true;
  });
  authFetch.mockImplementation(async (url, { method, body }) =>
    method === 'PUT'
      ? response({ ...body, status: 'ok' })
      : response(url.endsWith('/favorites') ? tracks : dislikes),
  );
  const play = async id => {
    mockChanges.length = 0;
    authFetch.mockClear();
    await recordOutcome(ownerA, {
      trackId: 'one', playbackId: id, context: 'manual', outcome: 'finish',
      occurredAt: new Date().toISOString(), listenDurationMs: 2000, trackDurationMs: 2000,
    });
    await flush();
    expect(authFetch.mock.calls.map(([url]) => url.replace(ownerA.owner.origin, ''))).toEqual([
      '/api/wave/feedback', '/api/favorites', '/api/dislikes',
    ]);
    expect(mockChanges.map(event => event.type)).toEqual([
      'outbox-settled', 'ratings-refreshed', 'interactions-drained',
    ]);
    expect(mockChanges[1].unchangedPlayback).toBe(mockChanges[2].unchangedPlayback);
    return mockChanges[1].unchangedPlayback;
  };
  stop = startOutboxSync();
  reconnect();
  await flush();
  expect(saveCollection).toHaveBeenCalledTimes(1);
  const guard = captureFavoritesSnapshotGuard(ownerA);
  expect(await play('same')).toBe(true);
  expect(guard()).toBe(false);
  expect(saveCollection).toHaveBeenCalledTimes(1);
  tracks = [{ id: 'one', title: 'New title' }];
  expect(await play('new-metadata')).toBe(false);
  dislikes = ['other'];
  expect(await play('dislike-on-another-device')).toBe(false);
  expect(await getLocalDislikeIds(ownerA)).toEqual(new Set(['other']));
  tracks = [];
  expect(await play('removed-elsewhere')).toBe(false);
  expect(await play('same-again')).toBe(true);
  expect(saveCollection).toHaveBeenCalledTimes(4);
});

test('a large response yields before projection and cannot overwrite a local clear', async () => {
  const tracks = Array.from({ length: 4096 }, (_, i) => ({ id: String(i), title: 'Item ' + i }));
  authFetch.mockImplementation(async url => response(url.endsWith('/favorites') ? tracks : []));
  stop = startOutboxSync();
  reconnect();
  await flush();
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(saveCollection).not.toHaveBeenCalled();
  clearFavoritesResponse();
  await jest.advanceTimersByTimeAsync(10);
  await flush();
  expect(saveCollection).not.toHaveBeenCalled();
  expect(mockChanges.some(event => event.type === 'ratings-refreshed')).toBe(false);
});

test('a large untagged response still compares metadata, repeated IDs and order before reuse', async () => {
  let tracks = Array.from({ length: 4300 }, (_, i) => ({ id: String(i % 4230), title: 'Track ' + i }));
  saveCollection.mockImplementation(async ({ owner }, { kind, collectionId }, { tracks }) => {
    mockDb.prepare('INSERT OR REPLACE INTO collection VALUES (?,?,?,?)').run(
      JSON.stringify([owner.origin, owner.userId]), kind, collectionId, JSON.stringify(tracks),
    );
    return true;
  });
  authFetch.mockImplementation(async (url, { method, body }) =>
    method === 'PUT' ? response({ ...body, status: 'ok' })
      : response(url.endsWith('/favorites') ? tracks : []));
  const play = async id => {
    mockChanges.length = 0;
    await recordOutcome(ownerA, {
      trackId: 'one', playbackId: id, context: 'manual', outcome: 'finish',
      occurredAt: new Date().toISOString(), listenDurationMs: 2000, trackDurationMs: 2000,
    });
    await flush();
    await jest.advanceTimersByTimeAsync(80);
    await flush();
    const refreshed = mockChanges.find(event => event.type === 'ratings-refreshed');
    expect(refreshed.favoriteIds).toEqual(tracks.map(t => t.id));
    return refreshed.unchangedPlayback;
  };
  stop = startOutboxSync();
  reconnect();
  await flush();
  await jest.advanceTimersByTimeAsync(10);
  expect(saveCollection).toHaveBeenCalledTimes(1);
  expect(await play('repeat-large')).toBe(true);
  tracks = tracks.slice();
  tracks[0] = { ...tracks[0], title: 'Изменение 🎧' };
  expect(await play('rename-first-duplicate')).toBe(false);
  tracks.reverse();
  expect(await play('reorder-large')).toBe(false);
  expect(await play('exact-again')).toBe(true);
  expect(saveCollection).toHaveBeenCalledTimes(3);
});

test('a 304 defers the full list but still repairs either SQLite row and honors fresh metadata', async () => {
  getAuthSessionGeneration.mockReturnValue(1);
  getCachedUser.mockReturnValue({ id: 1 });
  const tag = 'W/"' + '7'.repeat(64) + '"';
  let tracks = [{ id: 'one', title: 'Трек 🎶' }, { id: 'two', title: 'B' }];
  let full = true;
  const parse = jest.spyOn(JSON, 'parse');
  saveCollection.mockImplementation(async ({ owner }, { kind, collectionId }, data) => {
    const snapshot = JSON.stringify(data.tracks);
    mockDb.prepare('INSERT OR REPLACE INTO collection VALUES (?,?,?,?)').run(
      JSON.stringify([owner.origin, owner.userId]), kind, collectionId, snapshot,
    );
    return { snapshot };
  });
  authFetch.mockImplementation(async (url, { method, body, headers }) => {
    if (method === 'PUT') return response({ ...body, status: 'ok' });
    if (url.endsWith('/dislikes')) return response([]);
    const status = full || headers?.['If-None-Match'] !== tag ? 200 : 304;
    full = false;
    return { ok: status === 200, status, headers: { get: () => tag }, text: async () => JSON.stringify(tracks) };
  });
  const play = async playbackId => {
    mockChanges.length = 0;
    await recordOutcome(ownerA, {
      trackId: 'one', playbackId, context: 'manual', outcome: 'finish',
      occurredAt: new Date().toISOString(), listenDurationMs: 2000, trackDurationMs: 2000,
    });
    await flush();
    return mockChanges.find(event => event.type === 'ratings-refreshed');
  };
  try {
    stop = startOutboxSync();
    reconnect();
    await flush();
    const first = mockChanges.find(event => event.type === 'ratings-refreshed');
    first.favorites[0].title = 'changed by a consumer';
    first.favoriteIds.reverse();
    parse.mockClear();
    const same = await play('confirmed');
    expect(same.unchangedPlayback).toBe(true);
    expect(same.bodyKey).toBeDefined();
    expect(same.bodyKey).toBe(first.bodyKey);
    expect(same.favoriteIds).toEqual(['one', 'two']);
    const wire = JSON.stringify(tracks);
    expect(parse.mock.calls.filter(([data]) => data === wire)).toHaveLength(0);
    expect(same.favorites).toEqual(tracks);
    expect(same.favorites).toBe(same.favorites);
    expect(parse.mock.calls.filter(([data]) => data === wire)).toHaveLength(1);
    expect(saveCollection).toHaveBeenCalledTimes(1);
    mockDb.exec("UPDATE collection SET tracks='[]'");
    expect((await play('local-edit')).unchangedPlayback).toBe(false);
    mockDb.exec("UPDATE outbox_rating_snapshot SET favorites='[]'");
    expect((await play('lost-ids')).unchangedPlayback).toBe(false);
    expect((await play('repaired')).unchangedPlayback).toBe(true);
    full = true;
    tracks = [{ ...tracks[0], title: 'Новый' }, tracks[1]];
    const edited = await play('remote-edit');
    expect(edited.unchangedPlayback).toBe(false);
    expect(edited.bodyKey).not.toBe(same.bodyKey);
    expect(edited.favorites).toEqual(tracks);
    expect(saveCollection).toHaveBeenCalledTimes(4);
  } finally {
    parse.mockRestore();
  }
});

test.each([200, 304])('a local clear during a %s waits for a fresh GET before publishing', async status => {
  getAuthSessionGeneration.mockReturnValue(1);
  getCachedUser.mockReturnValue({ id: 1 });
  const headers = { get: () => 'W/"' + 'a'.repeat(64) + '"' };
  const full = tracks => ({ ok: true, status: 200, headers, text: async () => JSON.stringify(tracks) });
  const old = full([{ id: 'one', title: 'Deleted' }]);
  let finish, requests = 0;
  authFetch.mockImplementation(async (url, { method, body }) => {
    if (method === 'PUT') return response({ ...body, status: 'ok' });
    if (url.endsWith('/dislikes')) return response([]);
    requests++;
    if (requests === 1) return old;
    if (requests === 2) return new Promise(resolve => {
      finish = () => resolve(status === 304 ? { status, headers } : old);
    });
    return full([]);
  });
  stop = startOutboxSync();
  reconnect();
  await flush();
  mockChanges.length = 0;
  await recordOutcome(ownerA, {
    trackId: 'one', playbackId: 'clear-' + status, context: 'manual', outcome: 'finish',
    occurredAt: new Date().toISOString(), listenDurationMs: 2000, trackDurationMs: 2000,
  });
  await flush();
  clearFavoritesResponse({ userId: 1, serverUrl: ownerA.owner.origin });
  finish();
  await flush();
  jest.advanceTimersByTime(5000);
  await flush();
  const refreshes = mockChanges.filter(event => event.type === 'ratings-refreshed');
  expect(refreshes.map(event => event.favorites)).toEqual([[]]);
  expect(mockChanges.filter(event => event.type === 'interactions-drained')).toHaveLength(1);
  expect(requests).toBe(3);
  expect(saveCollection).toHaveBeenCalledTimes(2);
});

test('a single-track rating check returns only its active overlay', async () => {
  await setLocalRating(ownerA, { id: 'one' }, 'like');
  await setLocalRating(ownerA, { id: 'two' }, 'dislike');
  expect(await getRatingOverlay(ownerA, 'two')).toEqual([expect.objectContaining({
    trackId: 'two', rating: 'dislike',
  })]);
  expect(await getRatingOverlay(ownerA, 'three')).toEqual([]);
});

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

test('Wave reads only dislikes and the current rating overlay, without opening favorite or track payloads', async () => {
  expect(await getLocalDislikeIds(ownerA)).toEqual(new Set());
  const key = JSON.stringify([ownerA.owner.origin, ownerA.owner.userId]);
  mockDb
    .prepare('INSERT INTO outbox_rating_snapshot VALUES (?,?,?)')
    .run(key, 'broken favorite list', JSON.stringify([1, 'kept', 'liked', 'missing', 'failed']));
  await setLocalRating(ownerA, { id: 'added' }, 'dislike');
  await setLocalRating(ownerA, { id: 'liked' }, 'like');
  await setLocalRating(ownerA, { id: 'missing' }, 'dislike');
  await setLocalRating(ownerA, { id: 'failed' }, 'neutral');
  mockDb.exec(`
    UPDATE outbox_rating SET state=track_id WHERE track_id IN ('missing', 'failed');
    DELETE FROM outbox_rating_projection WHERE track_id='added';
    UPDATE outbox_rating_projection SET track='broken track';
  `);
  expect(await getLocalDislikeIds(ownerA)).toEqual(new Set(['1', 'kept', 'failed', 'added']));
  mockDb.exec("UPDATE outbox_rating_snapshot SET dislikes='invalid'");
  await expect(getLocalDislikeIds(ownerA)).rejects.toThrow();
  activate(ownerB);
  expect(await getLocalDislikeIds(ownerB)).toEqual(new Set());
  await expect(getLocalDislikeIds(ownerA)).rejects.toThrow('session changed');
  mockDb.exec("UPDATE activation SET activation_id='revoked'");
  await expect(getLocalDislikeIds(ownerB)).rejects.toThrow('activation changed');
});
