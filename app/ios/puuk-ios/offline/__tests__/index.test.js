import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import useCollectionProgress from '../../features/downloads/useCollectionProgress';
import { AppState } from 'react-native';
import { File, Paths } from 'expo-file-system';
import { getInfoAsync } from 'expo-file-system/legacy';
import { getSettings, updateSetting } from '../../shared/storage/settings';
import {
  enforceStorageBudget, readStorageBudget, setBudgetCache, updateNativeTransferProgress,
} from '../budget';
import { readOfflineWaveStatus, readVibeExclusions, readWaveQueue, saveWaveQueue, selectLocalWaveTracks, startOfflineWave, WAVE_REASON } from '../wave';
import { listRetentionReasons, reconcileRetention, refreshSavedCollection, saveOfflineCollection, setRetentionReason } from '../collections';
import { recordStarted, setLocalRating } from '../outbox/runtime';
import { offlineDatabase, offlineFile } from '../storage';
import { startOfflineArtwork, getOfflineCoverUri } from '../artwork';
import { startLyricsSync, readSelectedLyrics } from '../lyrics';
import { parseLyricsResult } from '../lyrics/provider';
import { localGenreCatalog, localGenrePage, saveGenreProjection } from '../genreMixes';
import { readWavePlan } from '../wavePlan';
import { fetch as downloadFetch } from 'expo/fetch';
import { mediaDelivery } from '../../shared/api/media';
import { saveFavoriteOffline } from '../foreground';
import { PlaybackCoordinator } from '../../utils/playbackCoordinator';
import {
  acquirePlayable,
  captureDesiredVersion,
  createReadyVersionReader,
  confirmDesiredVersion,
  excludedDownloads,
  removeDownloadedTrack,
  cleanupUnretainedMedia,
  attachNativeTask,
  FAVORITES_COLLECTION,
  getOfflineSession,
  listDownloadJobs,
  readDownloadJob,
  cancellableDownloadJobId,
  markMissing,
  publishVerifiedDownload,
  queueDownload,
  readCollection,
  readCollectionHeader,
  readCollectionPlayableIds,
  readLyrics,
  readMediaKey,
  withMediaKeyReader,
  readPlayableIds,
  refreshPlayableIds,
  watchPlayableFiles,
  reconcileTransfers,
  reserveTransfer,
  retryMediaCleanup,
  saveCollection,
  saveDownloadSchedule,
  saveLyricsResult,
} from '..';
import {
  closeOfflineSession,
  notifyOfflineIndex,
  openOfflineSession,
  ownerKey,
  persistOfflineActivation,
  revokeOfflineActivation,
  subscribeOfflineIndex,
} from '../session';

const mockFiles = new Map();
let mockFileCreations = 0;
let mockNextId = 0;
let mockMediaMismatches;
let mockDirectoryBytes;
let mockHasOfflineCover;
let mockFailMediaCommit = false;
let mockReopenDatabase;
let mockDisposeDatabase;

jest.mock('expo/fetch', () => ({ fetch: jest.fn() }));
jest.mock('expo', () => ({
  ...jest.requireActual('expo'),
  requireOptionalNativeModule: name => name === 'PuukBackgroundDownloads'
    ? { prepareStorage: async () => {}, mediaMismatches: mockMediaMismatches, offlineDirectoryBytes: mockDirectoryBytes, hasOfflineCover: mockHasOfflineCover }
    : jest.requireActual('expo').requireOptionalNativeModule(name),
}));

jest.mock('expo-crypto', () => ({
  randomUUID: () => (++mockNextId).toString(16),
}));
jest.mock('expo-file-system/legacy', () => ({
  getInfoAsync: jest.fn(async (uri) => {
    const prefix = uri.replace(/\/$/, '') + '/';
    const size = [...mockFiles].reduce(
      (total, [path, bytes]) => path.startsWith(prefix) ? total + bytes : total,
      0,
    );
    return { exists: true, isDirectory: true, size };
  }),
}));
jest.mock('expo-file-system', () => {
  const join = (...parts) => parts.map((p) => p?.uri || p).join('/');
  return {
    FileMode: { WriteOnly: 'w' },
    Paths: {
      document: `file:///test-${process.pid}`,
      availableDiskSpace: 2 ** 31,
    },
    Directory: class {
      constructor(...parts) {
        this.uri = join(...parts);
      }
      create() {}
      get exists() { return true; }
      list() {
        return [...mockFiles.keys()]
          .filter(uri => uri.startsWith(this.uri + '/') && !uri.slice(this.uri.length + 1).includes('/'))
          .map(uri => new (jest.requireMock('expo-file-system').File)(uri));
      }
    },
    File: class {
      constructor(...parts) {
        mockFileCreations += 1;
        this.uri = join(...parts);
      }
      create() {
        mockFiles.set(this.uri, 0);
      }
      writeSync(data) { mockFiles.set(this.uri, data.byteLength); }
      open() {
        return {
          close() {},
          writeBytes: async (bytes) =>
            mockFiles.set(this.uri, this.size + bytes.byteLength),
        };
      }
      get name() { return this.uri.split('/').pop(); }
      get exists() {
        return mockFiles.has(this.uri);
      }
      get size() {
        return mockFiles.get(this.uri);
      }
      delete() {
        mockFiles.delete(this.uri);
      }
      moveSync(destination) {
        if (mockFiles.has(destination.uri)) throw Error('File already exists');
        mockFiles.set(destination.uri, this.size);
        this.delete();
        this.uri = destination.uri;
      }
    },
  };
});

jest.mock('expo-sqlite', () => ({
  async openDatabaseAsync() {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    const fs = process.getBuiltinModule('node:fs');
    const { join } = process.getBuiltinModule('node:path');
    const { tmpdir } = process.getBuiltinModule('node:os');
    const directory = fs.mkdtempSync(join(tmpdir(), 'puuk-offline-jest-'));
    const path = join(directory, 'index.sqlite');
    let db = new DatabaseSync(path);
    mockReopenDatabase = () => {
      db.close();
      db = new DatabaseSync(path);
    };
    mockDisposeDatabase = () => {
      db.close();
      fs.rmSync(directory, { recursive: true, force: true });
    };
    const transaction = (work) => {
      db.exec('BEGIN');
      try {
        work();
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    };
    return {
      withTransactionSync: transaction,
      async withTransactionAsync(work) {
        transaction(work);
      },
      async execAsync(sql) {
        db.exec(sql);
      },
      async getAllAsync(sql, ...params) {
        return db.prepare(sql).all(...params);
      },
      async getFirstAsync(sql, ...params) {
        return db.prepare(sql).get(...params) || null;
      },
      async runAsync(sql, ...params) {
        return db.prepare(sql).run(...params);
      },
      execSync: (sql) => db.exec(sql),
      prepareSync(sql) {
        const statement = db.prepare(sql);
        return {
          executeSync: jest.fn((...params) => ({ getAllSync: () => statement.all(...params) })),
          finalizeSync: jest.fn(() => statement.close?.()),
        };
      },
      getFirstSync: (sql, ...params) => db.prepare(sql).get(...params) || null,
      getAllSync: (sql, ...params) => db.prepare(sql).all(...params),
      runSync(sql, ...params) {
        if (
          mockFailMediaCommit &&
          sql.startsWith('INSERT OR REPLACE INTO media')
        ) {
          mockFailMediaCommit = false;
          throw Error('Injected failure after rename');
        }
        return db.prepare(sql).run(...params);
      },
    };
  },
}));

const version = 'a'.repeat(64);
const track = {
  id: '17',
  title: 'Test song',
  artist: 'Test artist',
  stream_url: 'https://example.test/private?mt=secret',
};
const owner = { origin: 'https://first.test', userId: '10' };

async function login(activationId, user = owner, generation = 1) {
  closeOfflineSession();
  const session = { owner: user, activationId, generation };
  await persistOfflineActivation(session);
  expect(
    await openOfflineSession(
      session,
      Date.now() + 60_000,
      () => true,
      jest.fn(),
    ),
  ).toBe(true);
  return getOfflineSession();
}
async function reserve(
  session,
  reason = 'foreground-favorites',
  targetVersion = version,
) {
  const { jobId } = await queueDownload(session, track.id, reason);
  const attempt = await reserveTransfer(session, jobId, {
    trackId: track.id,
    track,
    contentVersion: targetVersion,
    contentLength: 512,
  });
  mockFiles.set(attempt.stagingUri, 512);
  return {
    ...attempt,
    receipt: {
      status: 200,
      bytes: 512,
      sha256: targetVersion,
      stagingPath: attempt.stagingPath,
    },
  };
}

afterEach(() => {
  mockMediaMismatches = undefined;
  mockDirectoryBytes = undefined;
  closeOfflineSession();
});
afterAll(() => mockDisposeDatabase?.());

test('opens a saved favorite and version-bound lyrics after restoring the same activation', async () => {
  const session = await login('a');
  await saveCollection(session, FAVORITES_COLLECTION, {
    title: 'Favorites',
    tracks: [track, track],
  });
  const transfer = await reserve(session);
  const key = await publishVerifiedDownload(session, transfer);
  expect(key).toEqual({ owner, trackId: track.id, contentVersion: version });
  await saveLyricsResult(session, key, {
    state: 'ready',
    payload: { lyrics: '[00:00]Line' },
  });
  await saveLyricsResult(session, key, { state: 'unknown' });

  closeOfflineSession();
  expect(await acquirePlayable(session, track.id)).toBeNull();
  const restored = { ...session, generation: 2 };
  expect(
    await openOfflineSession(
      restored,
      Date.now() + 60_000,
      () => true,
      jest.fn(),
    ),
  ).toBe(true);
  const snapshot = await readCollection(restored, FAVORITES_COLLECTION);
  expect(snapshot.tracks.map(({ id }) => id)).toEqual([track.id, track.id]);
  expect(JSON.stringify(snapshot)).not.toContain('secret');
  const playable = await acquirePlayable(restored, snapshot.tracks[0].id);
  expect(playable.uri).toMatch(/^file:.*\/media\//);
  expect(await readLyrics(restored, playable.mediaKey)).toMatchObject({
    state: 'ready',
  });
  playable.release();
  mockFiles.delete(playable.uri);
  expect(await acquirePlayable(restored, track.id)).toBeNull();
  const db = await offlineDatabase();
  expect(db.getFirstSync(
    'SELECT track_id, state FROM job WHERE activation_id=? AND id=?',
    restored.activationId, transfer.jobId,
  )).toMatchObject({ track_id: track.id, state: 'queued' });
});

test('fences old operations across owners and repeated login to the same account', async () => {
  const first = await login('first');
  const transfer = await reserve(first, 'native');
  const other = await login(
    'other',
    { ...owner, origin: 'https://second.test' },
    2,
  );
  expect(await readCollection(other, FAVORITES_COLLECTION)).toBeNull();
  expect(await publishVerifiedDownload(other, transfer)).toBeNull();
  const sameOwner = await login('again', owner, 3);
  expect(await publishVerifiedDownload(first, transfer)).toBeNull();
  expect(await publishVerifiedDownload(sameOwner, transfer)).toBeNull();
  expect(
    await attachNativeTask(first, transfer.jobId, transfer.operationId, {
      nativeSessionId: 's',
      nativeTaskId: 't',
    }),
  ).toBe(false);
  await revokeOfflineActivation(sameOwner);
  closeOfflineSession();
  expect(
    await openOfflineSession(
      sameOwner,
      Date.now() + 60_000,
      () => true,
      jest.fn(),
    ),
  ).toBe(false);
});

test('validates the receipt and reconciles interrupted native work separately from foreground saves', async () => {
  const session = await login('jobs', { ...owner, userId: '82' });
  const foreground = await reserve(session);
  const native = await reserve(session, 'native', 'b'.repeat(64));
  expect(
    await publishVerifiedDownload(session, {
      ...native,
      receipt: { ...native.receipt, status: 206 },
    }),
  ).toBeNull();
  await saveDownloadSchedule(session, {
    jobId: native.jobId,
    state: 'retry',
    attempt: 1,
    nextAttemptAt: 5,
    handledOperation: native.operationId,
  });
  await reconcileTransfers(session, { backgroundOnly: true });
  expect(mockFiles.has(foreground.stagingUri)).toBe(true);
  expect(mockFiles.has(native.stagingUri)).toBe(false);
  expect(await listDownloadJobs(session)).toEqual([
    expect.objectContaining({
      jobId: native.jobId,
      state: 'retry',
      attempt: 1,
      handledOperation: native.operationId,
    }),
  ]);
  const { readDownloadStates } = require('..');
  expect(await readDownloadStates(session, [track.id])).toEqual(new Map([[String(track.id), 'retry']]));
  expect(await readDownloadStates(session, ['unrelated'])).toEqual(new Map());
  expect(await publishVerifiedDownload(session, native)).toBeNull();
  expect(await publishVerifiedDownload(session, foreground)).toBeNull();
});

test('cancelled scheduling fences a failed publication journal and preserves other saved audio', async () => {
  const session = await login('cancel-native', { ...owner, userId: '83' });
  const foreground = await reserve(session);
  expect(await publishVerifiedDownload(session, foreground)).not.toBeNull();
  const native = await reserve(session, 'native', 'b'.repeat(64));
  mockFailMediaCommit = true;
  await expect(publishVerifiedDownload(session, native)).rejects.toThrow(
    'Injected failure after rename',
  );
  expect(
    await saveDownloadSchedule(session, {
      jobId: native.jobId,
      state: 'cancelled',
      attempt: 0,
      nextAttemptAt: 0,
    }),
  ).toBe(true);
  expect(await publishVerifiedDownload(session, native)).toBeNull();
  await reconcileTransfers(session, { backgroundOnly: true });
  expect(await listDownloadJobs(session)).toEqual([
    expect.objectContaining({
      jobId: native.jobId,
      state: 'cancelled',
      operationId: null,
    }),
  ]);
  const playable = await acquirePlayable(session, track.id, version);
  expect(playable).not.toBeNull();
  playable.release();
});

test('Favorites data reaches native play before ticket, cache proof, or artwork requests', async () => {
  const session = await login('play', { ...owner, userId: 'play' });
  await saveCollection(session, FAVORITES_COLLECTION, {
    title: 'Favorites',
    tracks: [track],
  });
  await publishVerifiedDownload(session, await reserve(session));

  const resolveMedia = jest.fn(async () => ({
    uri: 'https://first.test/api/stream/17',
    headers: {},
    delivery: 'direct',
    usableUntil: Infinity,
    reuseUntil: Infinity,
  }));
  const cache = {
    getCachedUri: jest.fn(() => null),
    prepareTrack: jest.fn(async () => {}),
  };
  const coordinator = new PlaybackCoordinator({
    serverUrl: owner.origin,
    resolveMedia,
    cache,
    scheduler: { addListener: () => () => {}, cancelAll() {} },
  });
  const player = { replace: jest.fn(), play: jest.fn(), pause: jest.fn() };
  const artwork = jest.spyOn(coordinator, 'updateLockScreenMetadata');
  try {
    const snapshot = await readCollection(session, FAVORITES_COLLECTION);
    const direct = await coordinator.play(player, snapshot.tracks[0]);
    expect(direct.isLocal).toBe(true);
    expect(resolveMedia).not.toHaveBeenCalled();
    expect(cache.prepareTrack).not.toHaveBeenCalled();
    expect(artwork).not.toHaveBeenCalled();
    expect(player.replace).toHaveBeenCalledWith({ uri: direct.uri });
    expect(player.play).toHaveBeenCalled();

    mockFiles.delete(direct.uri);
    coordinator.cancelCurrent('dismiss', player);
    const fallback = await coordinator.play(player, snapshot.tracks[0], {
      cacheCurrent: false,
    });
    expect(fallback.isLocal).toBe(false);
    expect(resolveMedia).toHaveBeenCalledTimes(1);
    expect(cache.prepareTrack).toHaveBeenCalledTimes(1);
  } finally {
    coordinator.destroy();
  }
});

test('recovers when the asset was renamed before the SQLite publication committed', async () => {
  const session = await login('interrupted', {
    ...owner,
    userId: 'interrupted',
  });
  const transfer = await reserve(session);
  mockFailMediaCommit = true;
  await expect(publishVerifiedDownload(session, transfer)).rejects.toThrow(
    'Injected failure after rename',
  );
  expect(mockFiles.has(transfer.stagingUri)).toBe(false);
  expect(await acquirePlayable(session, track.id)).toBeNull();

  closeOfflineSession();
  const restored = { ...session, generation: 2 };
  await openOfflineSession(
    restored,
    Date.now() + 60_000,
    () => true,
    jest.fn(),
  );
  await reconcileTransfers(restored, { foregroundOnly: true });
  const playable = await acquirePlayable(restored, track.id);
  expect(playable?.mediaKey.contentVersion).toBe(version);
  playable.release();
});

test('foreground direct GET binds the ticket and publishes only the verified downloaded bytes', async () => {
  const originalAppState = AppState.currentState;
  AppState.currentState = 'active';
  const session = await login('foreground', { ...owner, userId: 'foreground' });
  const song = { ...track, id: '5d280213-cab5-451c-9730-323f459e9a28' };
  const uri = `${owner.origin}/api/stream/${song.id}?mt=a.b.c`;
  const contentVersion =
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const resolver = jest.spyOn(mediaDelivery, 'resolve').mockResolvedValue({
    uri,
    trackId: song.id,
    legacy: false,
    contentVersion,
    contentLength: 3,
    downloadBinding: 'if-match',
  });
  const response = (lastByte) => ({
    status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: jest
          .fn()
          .mockResolvedValueOnce({
            value: Uint8Array.of(97, 98, lastByte),
            done: false,
          })
          .mockResolvedValueOnce({ done: true }),
        cancel: jest.fn(async () => {}),
      }),
    },
  });
  downloadFetch
    .mockResolvedValueOnce(response(100))
    .mockResolvedValueOnce(response(99));
  try {
    await expect(saveFavoriteOffline(session, song)).resolves.toBeNull();
    expect(await acquirePlayable(session, song.id)).toBeNull();
    await expect(saveFavoriteOffline(session, song)).resolves.toMatchObject({
      contentVersion,
    });
    expect(downloadFetch).toHaveBeenCalledWith(
      uri,
      expect.objectContaining({
        credentials: 'omit',
        redirect: 'error',
        headers: {
          'If-Match': `"sha256-${contentVersion}"`,
          'Accept-Encoding': 'identity',
        },
      }),
    );
    const playable = await acquirePlayable(session, song.id);
    expect(playable?.mediaKey.contentVersion).toBe(contentVersion);
    playable.release();
  } finally {
    resolver.mockRestore();
    AppState.currentState = originalAppState;
  }
});

test('cancellation checks durable retention and pending like in the same transaction', async () => {
  const { offlineDatabase } = require('../storage');
  const db = await offlineDatabase();
  await db.execAsync(`CREATE TABLE IF NOT EXISTS retention_reason (owner TEXT, track_id TEXT, kind TEXT, id TEXT, track TEXT, PRIMARY KEY(owner,track_id,kind,id));
    CREATE TABLE IF NOT EXISTS outbox_rating (owner TEXT, track_id TEXT, operation_id TEXT, rating TEXT, revision INTEGER, state TEXT, PRIMARY KEY(owner,track_id));`);
  const session = await login('cancel-guard');
  const ownerId = JSON.stringify([owner.origin, owner.userId]);
  const { jobId } = await queueDownload(session, track.id, 'playlist:a');
  const cancel = () =>
    saveDownloadSchedule(session, {
      jobId,
      state: 'cancelled',
      attempt: 0,
      nextAttemptAt: 0,
    });
  db.runSync(
    'INSERT OR REPLACE INTO retention_reason VALUES (?,?,?,?,?)',
    ownerId,
    track.id,
    'playlist',
    'a',
    null,
  );
  expect(await cancel()).toBe(false);
  db.runSync(
    'DELETE FROM retention_reason WHERE owner=? AND track_id=?',
    ownerId,
    track.id,
  );
  db.runSync(
    'INSERT OR REPLACE INTO outbox_rating VALUES (?,?,?,?,?,?)',
    ownerId,
    track.id,
    'op',
    'like',
    1,
    'pending',
  );
  expect(await cancel()).toBe(false);
  db.runSync(
    'DELETE FROM outbox_rating WHERE owner=? AND track_id=?',
    ownerId,
    track.id,
  );
  expect(await cancel()).toBe(true);
  db.runSync(
    'INSERT OR REPLACE INTO outbox_rating VALUES (?,?,?,?,?,?)',
    ownerId,
    track.id,
    'op2',
    'like',
    2,
    'pending',
  );
  expect(
    (await listDownloadJobs(session)).find((job) => job.jobId === jobId).state,
  ).toBe('cancelled');
});

test('cleanup protects a player lease and durable pending like', async () => {
  const { offlineDatabase } = require('../storage');
  const db = await offlineDatabase();
  await db.execAsync(
    `CREATE TABLE IF NOT EXISTS outbox_rating (owner TEXT, track_id TEXT, operation_id TEXT, rating TEXT, revision INTEGER, state TEXT, PRIMARY KEY(owner,track_id));`,
  );
  const user = { origin: 'https://cleanup.test', userId: '99' };
  const ownerId = JSON.stringify([user.origin, user.userId]);
  const session = await login('cleanup', user);
  const transfer = await reserve(session, 'playlist:test');
  await publishVerifiedDownload(session, transfer);
  const playable = await acquirePlayable(session, track.id);
  expect(await cleanupUnretainedMedia(session, track.id)).toBe(false);
  playable.release();
  db.runSync(
    'INSERT INTO outbox_rating VALUES (?,?,?,?,?,?)',
    ownerId,
    track.id,
    'op',
    'like',
    1,
    'pending',
  );
  expect(await cleanupUnretainedMedia(session, track.id)).toBe(false);
  const stillPlayable = await acquirePlayable(session, track.id);
  expect(stillPlayable).not.toBeNull();
  stillPlayable.release();
  db.runSync(
    'DELETE FROM outbox_rating WHERE owner=? AND track_id=?',
    ownerId,
    track.id,
  );
  expect(await cleanupUnretainedMedia(session, track.id)).toBe(true);
  expect(await acquirePlayable(session, track.id)).toBeNull();
});

test('a changed desired version does not count an old file as ready and requeues its ready job', async () => {
  const { offlineDatabase } = require('../storage');
  const db = await offlineDatabase();
  const user = { origin: 'https://version.test', userId: '2' };
  const ownerId = JSON.stringify([user.origin, user.userId]);
  const session = await login('desired-version', user);
  const transfer = await reserve(session, 'playlist:test');
  await publishVerifiedDownload(session, transfer);
  expect(await readPlayableIds(session, [track.id])).toEqual(new Set([track.id]));
  db.runSync(
    'UPDATE track_version SET desired_version=? WHERE owner=? AND track_id=?',
    'b'.repeat(64),
    ownerId,
    track.id,
  );
  expect(await acquirePlayable(session, track.id)).toBeNull();
  expect(await readPlayableIds(session, [track.id])).toEqual(new Set());
  const { jobId } = await queueDownload(session, track.id, 'playlist:test');
  expect(
    (await listDownloadJobs(session)).find((job) => job.jobId === jobId).state,
  ).toBe('queued');
});

test('version confirmation fences delayed probes and requeues the ready job', async () => {
  const db = await offlineDatabase();
  const user = { origin: 'https://probe.test', userId: 'probe' };
  const session = await login('probe-version', user);
  const transfer = await reserve(session, 'playlist:probe');
  await publishVerifiedDownload(session, transfer);
  db.runSync(
    'INSERT OR REPLACE INTO retention_reason VALUES (?,?,?,?,?)',
    JSON.stringify([user.origin, user.userId]),
    track.id,
    'playlist',
    'probe',
    null,
  );
  const expected = await captureDesiredVersion(session, track.id);
  const lease = await acquirePlayable(session, track.id);
  expect(
    await confirmDesiredVersion(session, track.id, expected, 'b'.repeat(64)),
  ).toBe(true);
  expect(
    await confirmDesiredVersion(session, track.id, expected, 'c'.repeat(64)),
  ).toBe(false);
  expect(await readMediaKey(session, track.id)).toBeNull();
  expect(mockFiles.has(lease.uri)).toBe(true);
  const { jobId } = await queueDownload(session, track.id, 'playlist:probe');
  expect(
    (await listDownloadJobs(session)).find((job) => job.jobId === jobId).state,
  ).toBe('queued');
  lease.release();
});

test('one file lookup reads the revision and fences a delayed response across A → B → A', async () => {
  const session = await login('revision', { ...owner, userId: 'revision' });
  const db = await offlineDatabase();
  const media = await publishTrack(session, track);
  await saveOfflineCollection(session, FAVORITES_COLLECTION, { tracks: [track] });
  await new Promise(resolve => setImmediate(resolve));
  const prepare = jest.spyOn(db, 'prepareSync');
  const read = jest.spyOn(db, 'getFirstSync');
  const reader = createReadyVersionReader();
  try {
    const first = await reader.capture(session, Number(track.id));
    expect(first.media).toEqual(media);
    expect(read).not.toHaveBeenCalled();
    const statement = prepare.mock.results[0].value;
    expect(statement.executeSync).toHaveBeenCalledTimes(1);
    expect(await readMediaKey(session, track.id)).toEqual(media);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.results[0].value).not.toHaveProperty('track');

    const b = 'b'.repeat(64);
    expect(await confirmDesiredVersion(session, track.id, first.expected, b)).toBe(true);
    expect(await reader.capture(session, track.id)).toBeNull();
    expect(await readMediaKey(session, track.id, version)).toEqual(media);
    const next = await captureDesiredVersion(session, track.id);
    expect(await confirmDesiredVersion(session, track.id, next, version)).toBe(true);
    expect(await confirmDesiredVersion(session, track.id, first.expected, b)).toBe(false);
    expect(await markMissing(session, media, 'recording_mismatch', first.expected)).toBe(false);
    expect(await reader.capture(session, track.id)).toEqual({
      media, expected: { version, revision: first.expected.revision + 2 },
    });
    const current = await captureDesiredVersion(session, track.id);
    expect(await markMissing(session, media, 'recording_mismatch', current)).toBe(true);
    expect(await readMediaKey(session, track.id)).toBeNull();
    closeOfflineSession();
    expect(await reader.capture(session, track.id)).toBeNull();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(statement.executeSync).toHaveBeenCalledTimes(3);
  } finally {
    reader.close();
    read.mockRestore();
    prepare.mockRestore();
  }
});

test('legacy versions respect owner exclusions and still repair files without a desired version', async () => {
  const session = await login('legacy', { ...owner, userId: 'legacy' });
  const id = ownerKey(session.owner);
  const db = await offlineDatabase();
  const media = await publishTrack(session, track);
  const reader = createReadyVersionReader();
  try {
    db.runSync('DELETE FROM track_version_revision WHERE owner=?', id);
    db.runSync('INSERT INTO download_exclusion VALUES (?,?,0)', ownerKey({ ...owner, userId: 'other' }), track.id);
    expect(await reader.capture(session, track.id)).toEqual({ media, expected: { version, revision: 0 } });
    db.runSync('INSERT INTO download_exclusion VALUES (?,?,0)', id, track.id);
    expect(await reader.capture(session, track.id)).toBeNull();
    expect(await readMediaKey(session, track.id, version)).toBeNull();
    db.runSync('DELETE FROM download_exclusion WHERE owner=?', id);
    db.runSync('DELETE FROM track_version WHERE owner=?', id);
    expect(await reader.capture(session, track.id)).toBeNull();
    expect(await readMediaKey(session, track.id)).toEqual(media);
    const { path } = db.getFirstSync('SELECT path FROM media WHERE owner=?', id);
    mockFiles.set(offlineFile(path).uri, 1);
    expect(await reader.capture(session, track.id)).toBeNull();
    expect(db.getFirstSync('SELECT path FROM media WHERE owner=?', id)).toBeNull();
    expect(await listDownloadJobs(session)).toEqual([expect.objectContaining({ state: 'queued' })]);
  } finally {
    reader.close();
  }
});

test('a failed version read frees the statement and the next track can still be checked', async () => {
  const session = await login('reader-retry', { ...owner, userId: 'reader-retry' });
  const db = await offlineDatabase();
  const media = await publishTrack(session, track);
  const finalizeSync = jest.fn();
  const prepare = jest.spyOn(db, 'prepareSync').mockReturnValueOnce({
    executeSync: () => ({ getAllSync() { throw Error('SQLITE_BUSY'); } }),
    finalizeSync,
  });
  const reader = createReadyVersionReader();
  try {
    await expect(reader.capture(session, track.id)).rejects.toThrow('SQLITE_BUSY');
    expect(finalizeSync).toHaveBeenCalledTimes(1);
    expect((await reader.capture(session, track.id)).media).toEqual(media);
    expect(prepare).toHaveBeenCalledTimes(2);
    reader.close();
    expect(prepare.mock.results[1].value.finalizeSync).toHaveBeenCalledTimes(1);
  } finally {
    reader.close();
    prepare.mockRestore();
  }
});

test('one retention pass reuses the query and checks the latest version, exclusions and file each time', async () => {
  const session = await login('retention-reader', { ...owner, userId: 'retention-reader' });
  const db = await offlineDatabase();
  const media = await publishTrack(session, track);
  const id = ownerKey(session.owner);
  const prepare = jest.spyOn(db, 'prepareSync');
  try {
    await withMediaKeyReader(async read => {
      expect(await read(session, track.id)).toEqual(media);
      db.runSync('UPDATE track_version SET desired_version=? WHERE owner=?', 'b'.repeat(64), id);
      expect(await read(session, track.id)).toBeNull();
      expect(await read(session, track.id, version)).toEqual(media);
      db.runSync('UPDATE track_version SET desired_version=? WHERE owner=?', version, id);
      db.runSync('INSERT INTO download_exclusion VALUES (?,?,0)', id, track.id);
      expect(await read(session, track.id)).toBeNull();
      expect(await read(session, track.id, version)).toBeNull();
      db.runSync('DELETE FROM download_exclusion WHERE owner=?', id);
      expect(await read(session, track.id)).toEqual(media);
      const { path } = db.getFirstSync('SELECT path FROM media WHERE owner=?', id);
      mockFiles.delete(offlineFile(path).uri);
      expect(await read(session, track.id)).toBeNull();
    });
    expect(prepare).toHaveBeenCalledTimes(1);
    const statement = prepare.mock.results[0].value;
    expect(statement.executeSync).toHaveBeenCalledTimes(5);
    expect(statement.finalizeSync).toHaveBeenCalledTimes(1);
    expect(await listDownloadJobs(session)).toEqual([expect.objectContaining({ state: 'queued' })]);
  } finally {
    prepare.mockRestore();
  }
});

test('retention closes its reader on failure and never prepares for a closed session', async () => {
  const session = await login('retention-failure', { ...owner, userId: 'retention-failure' });
  const db = await offlineDatabase();
  const prepare = jest.spyOn(db, 'prepareSync');
  try {
    await expect(withMediaKeyReader(async read => {
      expect(await read(session, track.id)).toBeNull();
      throw Error('scheduler failed');
    })).rejects.toThrow('scheduler failed');
    expect(prepare.mock.results[0].value.finalizeSync).toHaveBeenCalledTimes(1);
    closeOfflineSession();
    expect(await withMediaKeyReader(read => read(session, track.id))).toBeNull();
    expect(prepare).toHaveBeenCalledTimes(1);
  } finally {
    prepare.mockRestore();
  }
});

test('collection refresh accepts a text snapshot with an escaped NUL in a track title', async () => {
  const session = await login('header', { ...owner, userId: 'header' });
  const key = { kind: 'playlist', collectionId: 7 };
  expect(await readCollectionHeader(session, key)).toBeNull();
  await publishTrack(session, track);
  const song = { ...track, title: 'Before\u0000After' };
  await saveOfflineCollection(session, key, { title: 'First', tracks: [song, song] });
  const before = await readCollection(session, key);
  expect(before.tracks[0].title).toBe(song.title);
  expect(await readCollectionHeader(session, key)).toEqual({ title: 'First', updatedAt: before.updatedAt });
  expect(await refreshSavedCollection(session, key, { title: 'Second', tracks: [track] })).toBe(true);
  const after = await readCollectionHeader(session, key);
  expect(after.title).toBe('Second');
  expect(after.updatedAt).toBeGreaterThan(before.updatedAt);
  expect(await refreshSavedCollection(session, key, { tracks: [] })).toBe(true);
  expect(await readMediaKey(session, track.id)).toBeNull();
});

test.each(['CAST(tracks AS BLOB)', "tracks || char(0) || 'broken'", "'[{'", "'null'", "'false'", "'0'", "'{}'", "'\"\"'"])(
  'refresh preserves a damaged snapshot, its retention reason and the local file for %s',
  async expression => {
    const session = await login('damaged', { ...owner, userId: 'damaged-' + expression });
    const db = await offlineDatabase();
    const key = { kind: 'playlist', collectionId: 'damaged' };
    const user = ownerKey(session.owner);
    await publishTrack(session, track);
    await saveOfflineCollection(session, key, { title: 'Offline', tracks: [track] });
    const lease = await acquirePlayable(session, track.id);
    lease.release();
    db.runSync(`UPDATE collection SET tracks=${expression} WHERE owner=?`, user);
    const stored = () => db.getFirstSync(
      'SELECT title, updated_at, typeof(tracks) AS type, hex(tracks) AS bytes FROM collection WHERE owner=?',
      user,
    );
    const before = stored();
    await expect(readCollection(session, key)).rejects.toThrow(SyntaxError);
    await expect(refreshSavedCollection(session, key, { title: 'Remote', tracks: [] })).rejects.toThrow(SyntaxError);
    expect(stored()).toEqual(before);
    expect(await listRetentionReasons(session, track.id)).toEqual([key]);
    await retryMediaCleanup(session);
    expect(mockFiles.get(lease.uri)).toBe(512);
    expect(await readMediaKey(session, track.id)).toEqual(lease.mediaKey);
  },
);

async function runCollectionSync() {
  const { startCollectionSync } = require('../collections/runtime');
  const collections = require('../collections');
  const original = collections.reconcileRetention;
  let finished;
  const done = new Promise(resolve => { finished = resolve; });
  const reconcile = jest.spyOn(collections, 'reconcileRetention').mockImplementationOnce(current => {
    const result = original(current);
    finished(result);
    return result;
  });
  const stop = startCollectionSync();
  try {
    await done;
    expect(reconcile).toHaveBeenCalledTimes(1);
  } finally {
    stop();
    reconcile.mockRestore();
  }
}

test.each([true, false])('large SQLite text preserves display JSON on both save paths (encoder %s)', async encoded => {
  const original = globalThis.TextEncoder;
  globalThis.TextEncoder = encoded ? process.getBuiltinModule('node:util').TextEncoder : undefined;
  try {
    await checkLargeSnapshot(encoded);
  } finally {
    globalThis.TextEncoder = original;
  }
});

async function checkLargeSnapshot(encoded) {
  const session = await login('unicode', { ...owner, userId: 'unicode' });
  const db = await offlineDatabase();
  const title = 'Й 漢字 👩🏽‍💻 🎵 e\u0301 " test\n\0'.repeat(2800);
  const items = [{ id: 'unicode', title, url: 'secret' }];
  const receipt = await saveCollection(session, FAVORITES_COLLECTION, {
    title: 'One', tracks: items,
  }, { captureRetention: true });
  expect(ArrayBuffer.isView(receipt.snapshot)).toBe(encoded);
  expect(await readCollectionHeader(session, FAVORITES_COLLECTION, receipt)).toMatchObject({ title: 'One' });
  const playlist = { kind: 'playlist', collectionId: 'unicode' };
  await saveOfflineCollection(session, playlist, { title: 'Two', tracks: items });
  const expected = [{ id: 'unicode', title }];
  for (const key of [FAVORITES_COLLECTION, playlist]) {
    expect((await readCollection(session, key)).tracks).toEqual(expected);
    const stored = db.getFirstSync('SELECT typeof(tracks) AS type, tracks FROM collection WHERE owner=? AND kind=?',
      ownerKey(session.owner), key.kind);
    expect(stored).toEqual({ type: 'text', tracks: JSON.stringify(expected) });
  }
  db.runSync("UPDATE collection SET tracks='[]' WHERE owner=?", ownerKey(session.owner));
  expect(await readCollectionHeader(session, FAVORITES_COLLECTION, receipt)).toBeFalsy();
}

test('only an outbox favorites save announces the pending rating reconciliation', async () => {
  const session = await login('pending', { ...owner, userId: 'pending' });
  const markers = [];
  const stop = subscribeOfflineIndex(event => {
    if (event.type === 'collection') markers.push(event.ratingsPending);
  });
  try {
    const data = { title: 'Example', tracks: [track] };
    await saveCollection(session, FAVORITES_COLLECTION, data, { captureRetention: true });
    await saveCollection(session, FAVORITES_COLLECTION, data);
    await saveCollection(session, { kind: 'playlist', collectionId: 'mix' }, data, { captureRetention: true });
    expect(markers).toEqual([true, undefined, undefined]);
  } finally {
    stop();
  }
});

test('a shared drain reuses one sanitized projection, including duplicate and legacy IDs', async () => {
  const session = await login('first-save', { ...owner, userId: 'first-save' });
  const favorites = [
    { ...track, title: 'Первая 🎧', content_version: version },
    { track_id: 0, title: 'Ноль' },
    { ...track, title: 'Последняя "копия"\n' },
  ];
  const savedSnapshot = await saveCollection(session, FAVORITES_COLLECTION, {
    title: 'Favorites', tracks: favorites,
  }, { captureRetention: true });
  const wait = jest.spyOn(require('../outbox/runtime'), 'waitForOutboxDrain')
    .mockResolvedValue({ favorites, savedSnapshot, isCurrent: () => true });
  const fullRead = jest.spyOn(require('..'), 'readCollection');
  const normalize = jest.spyOn(require('..'), 'displayTrack');
  try {
    await runCollectionSync();
    expect(fullRead).not.toHaveBeenCalled();
    expect(normalize).not.toHaveBeenCalled();
  } finally {
    normalize.mockRestore();
    fullRead.mockRestore();
    wait.mockRestore();
  }
  const snapshot = await readCollection(session, FAVORITES_COLLECTION);
  expect(snapshot.tracks.map(item => item.id)).toEqual([track.id, 0, track.id]);
  expect(snapshot.tracks.map(item => item.title)).toEqual(favorites.map(item => item.title));
  const db = await offlineDatabase();
  const reasons = db.getAllSync(
    'SELECT track FROM retention_reason WHERE owner=? ORDER BY track_id',
    ownerKey(session.owner),
  );
  expect(reasons.map(row => JSON.parse(row.track))).toEqual(snapshot.tracks.slice(1));
  expect(JSON.stringify([snapshot, reasons])).not.toMatch(/secret|content_version/);
});

test.each(['overlay', 'newer', 'replaced', 'damaged'])(
  'a shared drain reads the authoritative favorites on %s',
  async scenario => {
    const userId = 'shared-' + scenario;
    const session = await login(userId, { ...owner, userId });
    const other = { id: 'other', title: 'Later' };
    const favorites = [track];
    if (scenario === 'damaged')
      await saveOfflineCollection(session, FAVORITES_COLLECTION, { title: '', tracks: [other] });
    const savedSnapshot = await saveCollection(session, FAVORITES_COLLECTION, {
      title: 'Favorites', tracks: favorites,
    }, { captureRetention: true });
    if (scenario === 'newer')
      await saveCollection(session, FAVORITES_COLLECTION, { title: '', tracks: [other] });
    if (scenario === 'replaced' || scenario === 'damaged') {
      const db = await offlineDatabase();
      db.runSync(
        'UPDATE collection SET tracks=? WHERE owner=? AND kind=?',
        scenario === 'damaged' ? 'null' : JSON.stringify([other]),
        ownerKey(session.owner), FAVORITES_COLLECTION.kind,
      );
    }
    const runtime = require('../outbox/runtime');
    const wait = jest.spyOn(runtime, 'waitForOutboxDrain')
      .mockResolvedValue({ favorites, savedSnapshot, isCurrent: () => true });
    const ratings = jest.spyOn(runtime, 'getRatingOverlay').mockResolvedValue(scenario === 'overlay'
      ? [
          { trackId: track.id, rating: 'dislike', state: 'pending' },
          { trackId: other.id, track: other, rating: 'like', state: 'pending' },
        ]
      : []);
    try {
      await runCollectionSync();
      expect(await listRetentionReasons(session, other.id)).toEqual([FAVORITES_COLLECTION]);
      expect(await listRetentionReasons(session, track.id)).toEqual([]);
    } finally {
      wait.mockRestore();
      ratings.mockRestore();
    }
  },
);

test('a cancelled outbox save yields and leaves the previous snapshot unchanged', async () => {
  const session = await login('cancel-save', { ...owner, userId: 'cancel-save' });
  await saveCollection(session, FAVORITES_COLLECTION, { title: 'Old', tracks: [track] });
  const old = await readCollection(session, FAVORITES_COLLECTION);
  let current = true;
  const saving = saveCollection(session, FAVORITES_COLLECTION, {
    title: 'New', tracks: Array(2100).fill(track),
  }, { captureRetention: true, guard: () => current });
  setTimeout(() => { current = false; }, 0);
  await expect(saving).resolves.toBe(false);
  expect(await readCollection(session, FAVORITES_COLLECTION)).toEqual(old);
});

test.each([
  [FAVORITES_COLLECTION, 'CAST(tracks AS BLOB)'],
  [FAVORITES_COLLECTION, "'null'"],
  [FAVORITES_COLLECTION, "'false'"],
  [{ kind: 'playlist', collectionId: 'damaged' }, 'CAST(tracks AS BLOB)'],
])('sync preserves unreadable %j with %s and updates other playlists', async (damaged, expression) => {
  const session = await login('damaged-sync', { ...owner, userId: 'damaged-sync-' + damaged.kind + expression });
  const playlist = { kind: 'playlist', collectionId: 'other' };
  await publishTrack(session, track);
  await saveOfflineCollection(session, damaged, { title: 'Library', tracks: [track] });
  await saveOfflineCollection(session, playlist, { title: 'Old', tracks: [] });
  const db = await offlineDatabase();
  db.runSync(
    `UPDATE collection SET tracks=${expression} WHERE owner=? AND kind=? AND id=?`,
    ownerKey(session.owner), damaged.kind, damaged.collectionId,
  );
  const fetch = jest.spyOn(require('../../shared/api/api'), 'authFetch').mockImplementation(async path => ({
    ok: true,
    json: async () => path === '/api/favorites' ? [] : { playlist: { name: 'Updated' }, tracks: [] },
  }));
  try {
    await runCollectionSync();
    await expect(readCollectionHeader(session, damaged)).rejects.toThrow(SyntaxError);
    expect(await listRetentionReasons(session, track.id)).toEqual([damaged]);
    expect(await readMediaKey(session, track.id)).not.toBeNull();
    expect(await readCollection(session, playlist)).toMatchObject({ title: 'Updated', tracks: [] });
  } finally {
    fetch.mockRestore();
  }
});

test('refresh keeps a newer playlist and applies late local likes to the fresh favorites snapshot', async () => {
  const session = await login('refresh', { ...owner, userId: 'refresh' });
  const playlist = { kind: 'playlist', collectionId: 'shared' };
  const liked = { id: 'later', title: 'Added while syncing' };
  await saveOfflineCollection(session, FAVORITES_COLLECTION, { title: 'Library', tracks: [] });
  await saveOfflineCollection(session, playlist, { title: 'Old', tracks: [] });
  const updates = [];
  const stopEvents = subscribeOfflineIndex(event => {
    if (event.type === 'collection' && event.kind === 'favorites') updates.push(event.snapshotChanged);
  });
  const ratings = jest.spyOn(require('../outbox/runtime'), 'getRatingOverlay')
    .mockResolvedValueOnce([])
    .mockResolvedValue([{ trackId: liked.id, track: liked, rating: 'like', state: 'pending' }]);
  const fetch = jest.spyOn(require('../../shared/api/api'), 'authFetch').mockImplementation(async path => {
    if (path === '/api/favorites') return { ok: true, json: async () => [track, track] };
    if (path === '/api/playlists/shared') {
      await saveOfflineCollection(session, playlist, { title: 'Newer', tracks: [] });
      return { ok: true, json: async () => ({ playlist: { name: 'Stale' }, tracks: [track] }) };
    }
    return { ok: false };
  });
  try {
    await runCollectionSync();
    expect(updates).toEqual([true, false]);
    expect(await readCollection(session, playlist)).toMatchObject({ title: 'Newer', tracks: [] });
    const snapshot = await readCollection(session, FAVORITES_COLLECTION);
    expect(snapshot.title).toBe('Library');
    expect(snapshot.tracks.map(item => item.id)).toEqual([track.id, track.id]);
    expect(await listRetentionReasons(session, liked.id)).toEqual([FAVORITES_COLLECTION]);
  } finally {
    stopEvents();
    fetch.mockRestore();
    ratings.mockRestore();
  }
});

test('deferred cleanup retries when the player releases its lease', async () => {
  const session = await login('lease-retry', {
    origin: 'https://lease.test',
    userId: '1',
  });
  await publishVerifiedDownload(
    session,
    await reserve(session, 'playlist:lease'),
  );
  const lease = await acquirePlayable(session, track.id);
  expect(await cleanupUnretainedMedia(session, track.id)).toBe(false);
  lease.release();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  expect(mockFiles.has(lease.uri)).toBe(false);
});

test.each(['throws', 'returns false', 'is deferred', 'is missing'])('invalidated media keeps its bytes when native unload %s', async (failure) => {
  const session = await login('missing-' + failure, { ...owner, userId: 'missing-' + failure });
  const before = await readStorageBudget(session);
  const key = await publishTrack(session, track);
  const coordinator = new PlaybackCoordinator({
    serverUrl: owner.origin,
    cache: {},
    scheduler: { addListener: () => () => {}, cancelAll() {} },
  });
  const replace = jest.fn();
  const player = { replace, play: jest.fn(), pause: jest.fn() };
  try {
    const { isLocal, uri } = await coordinator.play(player, track);
    expect(isLocal).toBe(true);
    expect(await markMissing(session, key, 'native_source_failed')).toBe(true);
    expect(await acquirePlayable(session, track.id)).toBeNull();
    if (failure === 'throws') replace.mockImplementationOnce(() => { throw Error('native busy'); });
    if (failure === 'returns false') replace.mockReturnValueOnce(false);
    if (failure === 'is deferred') replace.mockRejectedValueOnce(Error('native busy'));
    if (failure === 'is missing') delete player.replace;
    coordinator.cancelCurrent('dismiss', player);
    await retryMediaCleanup(session);
    expect(mockFiles.has(uri)).toBe(true);
    expect((await readStorageBudget(session)).accountedBytes).toBe(before.accountedBytes + 512);

    player.replace = replace;
    coordinator.cancelCurrent('dismiss', player);
    await new Promise(resolve => setImmediate(resolve));
    expect(mockFiles.has(uri)).toBe(false);
    expect((await readStorageBudget(session)).accountedBytes).toBe(before.accountedBytes);
  } finally {
    player.replace = replace;
    coordinator.destroy();
  }
});

test('startup retention reconciliation retires an invalidated file after a failed delete', async () => {
  const session = await login('missing-restart', { ...owner, userId: 'missing-restart' });
  const before = await readStorageBudget(session);
  const key = await publishTrack(session, track);
  const lease = await acquirePlayable(session, track.id);
  const deleteFile = File.prototype.delete;
  const remove = jest.spyOn(File.prototype, 'delete').mockImplementation(function () {
    if (this.uri === lease.uri) throw Error('temporary delete failure');
    return deleteFile.call(this);
  });
  try {
    expect(await markMissing(session, key, 'native_source_failed')).toBe(true);
    lease.release();
    await retryMediaCleanup(session);
    expect(remove.mock.instances.some(file => file.uri === lease.uri)).toBe(true);
    expect(mockFiles.has(lease.uri)).toBe(true);
  } finally {
    lease.release();
    remove.mockRestore();
  }
  closeOfflineSession();
  mockReopenDatabase();
  const restored = await login(session.activationId, session.owner, 2);
  expect(await acquirePlayable(restored, track.id)).toBeNull();
  expect(await reconcileRetention(restored)).toBe(true);
  expect(mockFiles.has(lease.uri)).toBe(false);
  expect((await readStorageBudget(restored)).accountedBytes).toBe(before.accountedBytes);
});

test('deferred cleanup waits for publication and retries after transfer reset', async () => {
  const { resetTransfer } = require('..');
  const session = await login('transfer-retry', {
    origin: 'https://transfer.test',
    userId: '1',
  });
  await publishVerifiedDownload(
    session,
    await reserve(session, 'playlist:transfer'),
  );
  const lease = await acquirePlayable(session, track.id);
  lease.release();
  const next = await reserve(session, 'playlist:transfer', 'b'.repeat(64));
  expect(await cleanupUnretainedMedia(session, track.id)).toBe(false);
  expect(mockFiles.has(lease.uri)).toBe(true);
  await resetTransfer(session, next.jobId, next.operationId);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  expect(mockFiles.has(lease.uri)).toBe(false);
});

test('a durable pending like after cancellation is reconciled on a fresh activation', async () => {
  const { offlineDatabase } = require('../storage');
  const {
    saveOfflineCollection,
    reconcileRetention,
  } = require('../collections');
  const { overlayFavorites } = require('../collections/runtime');
  const downloads = require('../downloads/runtime');
  const enqueue = jest
    .spyOn(downloads, 'enqueueBackgroundDownload')
    .mockResolvedValue({ status: 'queued', jobId: 'new' });
  const db = await offlineDatabase();
  const user = { origin: 'https://like-restart.test', userId: '1' };
  const first = await login('like-before-restart', user);
  const { jobId } = await queueDownload(first, track.id, 'wave');
  expect(
    await saveDownloadSchedule(first, {
      jobId,
      state: 'cancelled',
      attempt: 0,
      nextAttemptAt: 0,
    }),
  ).toBe(true);
  await db.execAsync(
    'CREATE TABLE IF NOT EXISTS outbox_rating (owner TEXT, track_id TEXT, operation_id TEXT, rating TEXT, revision INTEGER, state TEXT, PRIMARY KEY(owner,track_id))',
  );
  db.runSync(
    'INSERT OR REPLACE INTO outbox_rating VALUES (?,?,?,?,?,?)',
    JSON.stringify([user.origin, user.userId]),
    track.id,
    'new-like',
    'like',
    1,
    'pending',
  );
  const restored = await login('like-after-restart', user, 2);
  const tracks = overlayFavorites(
    [],
    [{ trackId: track.id, track, rating: 'like', state: 'pending' }],
  );
  expect(
    await saveOfflineCollection(
      restored,
      FAVORITES_COLLECTION,
      { title: 'Favorites', tracks },
      { snapshotTracks: [], replaceSnapshot: true },
    ),
  ).toBe(true);
  await reconcileRetention(restored);
  expect(enqueue).toHaveBeenCalledWith(
    restored,
    expect.objectContaining({ id: track.id }),
    'favorites:favorites',
  );
  enqueue.mockRestore();
});

test('publishing a replacement defers deletion of the old version until its lease ends', async () => {
  const session = await login('replacement-lease', {
    origin: 'https://replacement.test',
    userId: '1',
  });
  await publishVerifiedDownload(
    session,
    await reserve(session, 'playlist:replacement'),
  );
  const old = await acquirePlayable(session, track.id);
  const replacement = await reserve(
    session,
    'playlist:replacement',
    'b'.repeat(64),
  );
  await publishVerifiedDownload(session, replacement);
  await new Promise((resolve) => setImmediate(resolve));
  expect(mockFiles.has(old.uri)).toBe(true);
  old.release();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  expect(mockFiles.has(old.uri)).toBe(false);
  const current = await acquirePlayable(session, track.id);
  expect(current.mediaKey.contentVersion).toBe('b'.repeat(64));
  current.release();
});

async function reserveSized(session, dto, contentLength, reason = 'wave:reserve') {
  const { jobId } = await queueDownload(session, dto.id, reason, dto);
  return reserveTransfer(session, jobId, { trackId: dto.id, track: dto, contentVersion: version, contentLength });
}

async function publishTrack(session, dto, bytes = 512, reason) {
  const transfer = await reserveSized(session, dto, bytes, reason);
  mockFiles.set(transfer.stagingUri, bytes);
  return publishVerifiedDownload(session, {
    ...transfer,
    receipt: { status: 200, stagingPath: transfer.stagingPath, bytes, sha256: version },
  });
}

test('reconnect repairs previously published Wave audio, then a cold offline start reads the cover and timed lyrics', async () => {
  const api = require('../../shared/api/api');
  const network = require('../../utils/networkPolicy');
  const user = { origin: 'https://repair.test', userId: '10' };
  const session = await login('repair', user);
  const song = { id: '81b947ab-8313-416c-8cdb-14528b303043', title: 'Cached' };
  const other = { id: '31b947ab-8313-416c-8cdb-14528b303043', title: 'No lyrics' };
  await publishTrack(session, song);
  await publishTrack(session, other);
  await saveWaveQueue(session, { current: { id: 'past' }, history: [], future: [other, song] });
  const url = user.origin + '/api/cover/' + song.id;
  let online = false;
  const listeners = new Set();
  const get = jest.spyOn(network, 'getCurrentNetworkPolicy').mockImplementation(() => ({ isConnected: online }));
  const subscribe = jest.spyOn(network, 'subscribeNetworkPolicy').mockImplementation(fn => {
    listeners.add(fn);
    return () => listeners.delete(fn);
  });
  const fetch = jest.spyOn(api, 'authFetch').mockImplementation(async path => {
    if (path.includes('/cover/')) return {
      ok: true, headers: { get: name => name === 'content-type' ? 'image/jpeg' : null },
      arrayBuffer: async () => new Uint8Array([255, 216, 255, 217]).buffer,
    };
    return { ok: true, json: async () => path.endsWith('/lyrics')
      ? path.includes(song.id) ? { syncedLyrics: '[00:01.25]Hello' } : { lyricsStatus: 'empty' }
      : { content_version: version } };
  });
  mockHasOfflineCover = jest.fn(name => (mockFiles.get(Paths.document + '/puuk-offline/covers/' + name) ?? 0) > 0);
  const artwork = startOfflineArtwork();
  const lyrics = startLyricsSync();
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(fetch).not.toHaveBeenCalled();
    online = true;
    listeners.forEach(fn => fn(get()));
    await new Promise(resolve => setImmediate(resolve));
    const cover = getOfflineCoverUri(url);
    expect(mockHasOfflineCover).toHaveBeenCalledWith(cover.split('/').pop());
    expect(cover).toMatch(/^file:.*covers.*jpg$/);
    online = false;
    listeners.forEach(fn => fn(get()));
    mockFiles.set(cover, 0);
    expect(getOfflineCoverUri(url)).toBeNull();
    fetch.mockClear();
    online = true;
    listeners.forEach(fn => fn(get()));
    await new Promise(resolve => setImmediate(resolve));
    expect(getOfflineCoverUri(url)).toBe(cover);
    const covers = fetch.mock.calls.map(([path]) => path).filter(path => path.includes('/cover/'));
    expect(covers).toEqual([`/api/cover/${song.id}?size=512`]);
    online = false;
    listeners.forEach(fn => fn(get()));
    closeOfflineSession();
    mockReopenDatabase();
    const restored = await login('repair', user, 2);
    fetch.mockClear();
    const { tracks } = await selectLocalWaveTracks(restored, {});
    expect(tracks[0].id).toBe(song.id);
    expect(getOfflineCoverUri(url)).toMatch(/^file:.*covers.*jpg$/);
    const result = await readSelectedLyrics(restored, song.id, version);
    expect(parseLyricsResult(result, song.id).lines[0]).toMatchObject({ time: 1.25, text: 'Hello' });
    expect((await readSelectedLyrics(restored, other.id)).state).toBe('unknown');
    expect(fetch).not.toHaveBeenCalled();
    await login('different', { ...user, userId: '11' });
    expect(getOfflineCoverUri(url)).toBeNull();
  } finally {
    mockHasOfflineCover = undefined;
    artwork(); lyrics();
    fetch.mockRestore(); get.mockRestore(); subscribe.mockRestore();
  }
});

test('v2 restores a pending page and manual copies in one owner-scoped snapshot, then clears it on legacy start', async () => {
  const user = { ...owner, userId: 'vibe-queue' };
  const session = await login('v2', user);
  const current = { id: 'A', vibeSessionId: 'flow', stream_url: 'secret' };
  const manual = { id: 'M', queueOrigin: 'manual' };
  const automatic = { id: 'B', vibeSessionId: 'flow', wave_trace: { source: 'other', anchor_id: 'seed' } };
  const vibe = {
    session_id: 'flow', vibe: 'other', cursor: 'cursor-1',
    pending: { request_id: 'request', cursor: 'cursor-1', events: [{ event_id: 'old' }] },
    events: [{ event_id: 'later' }], removedIds: ['removed'],
  };
  await saveWaveQueue(session, { current, future: [manual, manual, automatic], history: [], vibe });
  closeOfflineSession();
  mockReopenDatabase();
  const restored = await login('v2', user, 2);
  const saved = await readWaveQueue(restored);
  expect(saved.vibe).toEqual(vibe);
  expect(saved.current).toEqual({ id: 'A', vibeSessionId: 'flow' });
  expect(saved.future).toEqual([manual, manual, automatic]);
  expect(saved.reserve).toEqual(saved.future);
  const db = await offlineDatabase();
  db.execSync("CREATE TEMP TRIGGER fail_reserve BEFORE INSERT ON wave_reserve BEGIN SELECT RAISE(ABORT, 'full'); END;");
  try {
    await expect(saveWaveQueue(restored, {
      current: automatic, history: [current], future: [], vibe: { ...vibe, cursor: 'cursor-2', pending: null },
    })).rejects.toThrow('full');
    expect(await readWaveQueue(restored)).toEqual(saved);
  } finally {
    db.execSync('DROP TRIGGER fail_reserve');
  }
  await saveWaveQueue(restored, { current, future: saved.future, history: [] });
  expect((await readWaveQueue(restored)).vibe).toBeUndefined();
  const other = await login('v2-other', { ...user, userId: 'other-vibe' }, 3);
  expect(await readWaveQueue(other)).toBeNull();
});

test('v2 discovery exclusions include unsynced plays, likes and saved music, but never unheard Wave downloads', async () => {
  const session = await login('discovery', { ...owner, userId: 'vibe-exclusions' });
  await setLocalRating(session, { id: 'liked' }, 'like');
  await setLocalRating(session, { id: 'disliked' }, 'dislike');
  await recordStarted(session, {
    trackId: 'heard', playbackId: 'play', context: 'manual', occurredAt: '2026-12-27T16:10:00Z',
  });
  await setRetentionReason(session, { id: 'unheard' }, WAVE_REASON, true);
  await setRetentionReason(session, { id: 'saved' }, { kind: 'playlist', collectionId: 'mine' }, true);
  expect(await readVibeExclusions(session, true)).toEqual(new Set(['liked', 'disliked', 'heard', 'saved']));
  expect(await readVibeExclusions(session, false)).toEqual(new Set(['disliked']));
});

test('the last synced recommendations lead the offline queue before the neighbour plan arrives', async () => {
  const session = await login('ranked', { ...owner, userId: 'ranked' });
  const [a, b, c, library] = ['a', 'b', 'c', 'library'].map(id => ({ id, artist: id }));
  for (const song of [library, a, b, c]) await publishTrack(session, song);
  await saveWaveQueue(session, { current: { id: 'last' }, future: [b, c, a], history: [] });
  const { tracks } = await selectLocalWaveTracks(session, {});
  expect(tracks.map(track => track.id)).toEqual(['b', 'c', 'a', 'library']);
});

test('a saved Wave keeps manual occurrences in order across an offline transition', async () => {
  const session = await login('repeat', { ...owner, userId: 'local-repeat' });
  const [current, a, b, extra] = ['playing', 'a', 'b', 'extra'].map(id => ({ id, artist: id }));
  for (const song of [current, a, b, extra]) await publishTrack(session, song);
  const future = [
    a, { id: 'unavailable' }, { ...current, queueOrigin: 'manual' }, b, { ...a, queueOrigin: 'manual' },
  ];
  await saveWaveQueue(session, { current, history: [], future });
  const saved = await readWaveQueue(session);
  const { tracks } = await selectLocalWaveTracks(session, saved);
  expect(tracks.map(track => track.id)).toEqual(['a', 'playing', 'b', 'a', 'extra']);
  expect(tracks.filter(track => track.queueOrigin === 'manual').map(track => track.id))
    .toEqual(['playing', 'a']);
});

test('offline removal keeps the other queued copy and blocks automatic re-adds', async () => {
  const session = await login('remove-copy', { ...owner, userId: 'local-keep' });
  const [current, copy, other, deleted] = ['now', 'copy', 'other', 'deleted'].map(id => ({ id }));
  for (const song of [current, copy, other, deleted]) await publishTrack(session, song);
  const removedIds = new Set([copy.id, deleted.id]);
  const future = [{ ...copy, queueOrigin: 'manual' }, other];
  const local = await selectLocalWaveTracks(session, { current, future, removedIds });
  expect(local.tracks).toEqual(future);
  const remaining = await selectLocalWaveTracks(session, { current: other, removedIds });
  expect(remaining.tracks.map(track => track.id)).toEqual(['now']);
});

test('Wave checks a bounded batch of files and fills holes from the remaining ranking', async () => {
  const session = await login('fast-start', { ...owner, userId: 'batch' });
  const songs = Array.from({ length: 40 }, (_, i) => ({ id: 'song-' + i }));
  for (const song of songs) await publishTrack(session, song);
  await new Promise(resolve => setImmediate(resolve));
  const missing = await acquirePlayable(session, songs[0].id);
  missing.release();
  mockFiles.delete(missing.uri);
  const reads = jest.spyOn(File.prototype, 'exists', 'get');
  try {
    const { tracks } = await selectLocalWaveTracks(session, { current: { id: 'previous' }, future: songs.slice(0, 12) });
    expect(tracks).toHaveLength(12);
    expect(tracks[0].id).toBe(songs[1].id);
    expect(tracks.some(item => item.id === songs[0].id)).toBe(false);
    expect(reads.mock.calls.length).toBeLessThan(songs.length);
  } finally {
    reads.mockRestore();
  }
});

test('removing a retained track and undoing offline restores the same bytes across collections', async () => {
  const session = await login('remove-download');
  const dto = { id: 'shared-download' };
  await publishTrack(session, dto);
  const reasons = [FAVORITES_COLLECTION, { kind: 'playlist', collectionId: 'road' }];
  for (const reason of reasons) await setRetentionReason(session, dto, reason, true);
  const original = await readMediaKey(session, dto.id);
  jest.useFakeTimers();
  try {
    const undo = await removeDownloadedTrack(session, dto.id);
    expect(await readPlayableIds(session, [dto.id])).toEqual(new Set());
    expect(await queueDownload(session, dto.id, 'background-retry')).toBeNull();
    await retryMediaCleanup(session);
    expect(await undo()).toBe(true);
    expect(await readMediaKey(session, dto.id)).toEqual(original);
    expect(await listRetentionReasons(session, dto.id)).toEqual(reasons);
    await removeDownloadedTrack(session, dto.id);
    await jest.advanceTimersByTimeAsync(7000);
    expect(await excludedDownloads(session)).toEqual(new Set([dto.id]));
    expect(await readMediaKey(session, dto.id)).toBeNull();
    const db = await offlineDatabase();
    expect(db.getFirstSync('SELECT count(*) AS total FROM media WHERE track_id=?', dto.id).total).toBe(0);
  } finally { jest.useRealTimers(); }
});

test('aggregate admission serializes two requests for the last bytes and counts partial progress once', async () => {
  const { resetTransfer } = require('..');
  const settings = getSettings();
  const session = await login('budget-race', { origin: 'https://budget.test', userId: '11' });
  const before = await readStorageBudget(session);
  await updateSetting('offlineBudgetBytes', before.accountedBytes + 100);
  try {
    const pair = await Promise.all(['race-a', 'race-b'].map(id => reserveSized(session, { id }, 100)));
    expect(pair.filter(Boolean)).toHaveLength(1);
    const reservation = pair.find(Boolean);
    const admitted = await readStorageBudget(session, { trackProgress: true });
    expect(admitted.accountedBytes).toBe(before.accountedBytes + 100);
    expect(admitted.reservedBytes - before.reservedBytes).toBe(100);

    updateNativeTransferProgress([{ operationId: reservation.operationId, bytesReceived: 40, contentLength: 100 }]);
    const partial = await readStorageBudget(session);
    expect(admitted.readProgressUsedBytes()).toBe(partial.usedBytes);
    expect(partial.transferBytes - before.transferBytes).toBe(40);
    expect(partial.reservedBytes - before.reservedBytes).toBe(60);
    expect(partial.accountedBytes).toBe(admitted.accountedBytes);

    mockFiles.set(reservation.stagingUri, 40);
    const staged = await readStorageBudget(session);
    expect(admitted.readProgressUsedBytes()).toBe(staged.usedBytes);
    expect(staged.transferBytes).toBe(partial.transferBytes);
    expect(staged.accountedBytes).toBe(admitted.accountedBytes);
    updateNativeTransferProgress([]);
    await resetTransfer(session, reservation.jobId, reservation.operationId);
    expect((await readStorageBudget(session)).accountedBytes).toBe(before.accountedBytes);
  } finally {
    updateNativeTransferProgress([]);
    await updateSetting('offlineBudgetBytes', settings.offlineBudgetBytes);
  }
});

test('physical space and in-process preload reservations constrain admission independently of the user limit', async () => {
  const { reserveCacheTransfer } = require('../budget');
  const { resetTransfer } = require('..');
  const session = await login('disk-limit', { origin: 'https://disk.test', userId: '11' });
  const originalFree = Paths.availableDiskSpace;
  const before = await readStorageBudget(session);
  Paths.availableDiskSpace = originalFree - before.diskAvailableBytes + 100;
  let cached;
  try {
    cached = await reserveCacheTransfer(session, session.owner, 'dedup', version, 75, () => true);
    expect(cached).toBeTruthy();
    const baseline = await readStorageBudget(session, { trackProgress: true });
    cached.recordProgress(20);
    const partial = await readStorageBudget(session);
    expect(baseline.readProgressUsedBytes()).toBe(partial.usedBytes);
    expect(partial.transferBytes - before.transferBytes).toBe(20);
    expect(partial.reservedBytes - before.reservedBytes).toBe(55);
    const file = new (require('expo-file-system').File)('file:///ordinary/cache-test.part');
    mockFiles.set(file.uri, 20);
    cached.setFiles(file, new (require('expo-file-system').File)('file:///ordinary/cache-test.mp3'));
    expect((await readStorageBudget(session)).accountedBytes).toBe(partial.accountedBytes);
    mockFiles.delete(file.uri);
    expect(await reserveSized(session, { id: 'dedup' }, 75)).toEqual({ waitingForTransfer: true });
    expect(await reserveSized(session, { id: 'new-track' }, 50)).toBeNull();
    cached.release();
    expect(baseline.readProgressUsedBytes()).toBeNull();
    const admitted = await reserveSized(session, { id: 'new-track' }, 50);
    expect(admitted).toBeTruthy();
    await resetTransfer(session, admitted.jobId, admitted.operationId);
  } finally {
    cached?.release();
    Paths.availableDiskSpace = originalFree;
  }
});

test('limit pressure removes ordinary cache, played and far Wave through retention while preserving shared tracks and leases', async () => {
  const settings = getSettings();
  const session = await login('wave-budget-policy', { origin: 'https://pressure.test', userId: '11' });
  const played = { id: 'played', duration: 120 };
  const far = { id: 'far', duration: 120 };
  const near = { id: 'shared', duration: 120 };
  const current = { id: 'active', duration: 120 };
  for (const dto of [played, far, near, current]) {
    await publishTrack(session, dto);
    await setRetentionReason(session, dto, WAVE_REASON, true);
  }
  await setRetentionReason(session, near, { kind: 'playlist', collectionId: 'saved' }, true);
  const active = await acquirePlayable(session, current.id);
  const lease = await acquirePlayable(session, played.id);
  await saveWaveQueue(session, { current, future: [near, far], history: [played] });
  const ordinary = new Map([['file:///cache/ordinary', 200]]);
  const order = [];
  setBudgetCache({
    files: () => ordinary,
    evict: () => {
      if (ordinary.size) order.push('cache');
      ordinary.clear();
    },
  });
  const stop = startOfflineWave();
  try {
    const before = await readStorageBudget(session);
    await updateSetting('offlineBudgetBytes', before.accountedBytes - 200 - 3 * 512);
    await enforceStorageBudget(session);
    expect(order[0]).toBe('cache');
    expect(await readMediaKey(session, far.id)).toBeNull();
    expect(await readMediaKey(session, near.id)).not.toBeNull();
    expect(await readMediaKey(session, current.id)).not.toBeNull();
    expect(await readMediaKey(session, played.id)).not.toBeNull();
    expect(await listRetentionReasons(session, played.id)).toEqual([]);
    expect((await readStorageBudget(session)).pauseReason).toBe('space');
    const next = { id: 'waiting' };
    const { jobId } = await queueDownload(session, next.id, 'playlist:saved');
    await saveDownloadSchedule(session, { jobId, state: 'space', attempt: 0, nextAttemptAt: 1000 });
    expect((await readStorageBudget(session)).waitingForSpace).toBe(1);

    lease.release();
    await new Promise(resolve => setImmediate(resolve));
    expect(await readMediaKey(session, played.id)).toBeNull();
    await updateSetting('offlineBudgetBytes', before.accountedBytes + 1000);
    expect((await readStorageBudget(session)).overLimitBytes).toBe(0);
    const reopened = await reserveSized(session, next, 50, 'playlist:saved');
    expect(reopened).toHaveProperty('operationId');
    await require('..').resetTransfer(session, reopened.jobId, reopened.operationId);
  } finally {
    stop();
    setBudgetCache(undefined);
    active.release();
    lease.release();
    await updateSetting('offlineBudgetBytes', settings.offlineBudgetBytes);
  }
});

test('collection readiness batches repeated ids and read-only checks leave cleanup idle', async () => {
  const session = await login('batch-ready', { origin: 'https://batch.test', userId: '1' });
  await publishTrack(session, track);
  await new Promise(resolve => setImmediate(resolve));
  const db = await offlineDatabase();
  const reads = jest.spyOn(db, 'getAllSync');
  try {
    const ids = [track.id, ...Array.from({length: 32}, (_, i) => `missing-${i}`), track.id];
    expect(await readPlayableIds(session, ids)).toEqual(new Set([track.id]));
    expect(reads.mock.calls.filter(([sql]) => sql.includes('FROM media m'))).toHaveLength(2);
    expect(await readMediaKey(session, track.id)).toMatchObject({ trackId: track.id });
    await new Promise(resolve => setImmediate(resolve));
    expect(reads.mock.calls.some(([sql]) => sql.includes('media_cleanup'))).toBe(false);
  } finally {
    reads.mockRestore();
  }
});

test('only a quick playback queue can share two verification batches in one turn', async () => {
  const session = await login('queue-turns', { ...owner, userId: 'queue-turns' });
  await publishTrack(session, track);
  await new Promise(resolve => setImmediate(resolve));
  const ids = [track.id, ...Array.from({ length: 95 }, (_, i) => `not-saved-${i}`)];
  const db = await offlineDatabase();
  const reads = jest.spyOn(db, 'getAllSync');
  const timer = jest.spyOn(globalThis, 'setTimeout');
  const now = jest.spyOn(globalThis.performance, 'now').mockReturnValue(0);
  const yields = () => timer.mock.calls.filter(([, ms]) => ms === 0).length;
  const batches = () => reads.mock.calls.filter(([sql]) => sql.includes('FROM media m')).length;
  const queue = () => readPlayableIds(session, ids, undefined, { queue: true });
  try {
    expect(await queue()).toEqual(new Set([track.id]));
    expect(batches()).toBe(3);
    expect(yields()).toBe(1);
    timer.mockClear();
    expect(await readPlayableIds(session, ids)).toEqual(new Set([track.id]));
    expect(yields()).toBe(2);
    timer.mockClear();
    now.mockReturnValueOnce(0).mockReturnValue(1);
    expect(await queue()).toEqual(new Set([track.id]));
    expect(yields()).toBe(2);
    reads.mockClear();
    setTimeout(() => closeOfflineSession(), 0);
    expect(await queue()).toEqual(new Set());
    expect(batches()).toBe(2);
  } finally {
    now.mockRestore();
    timer.mockRestore();
    reads.mockRestore();
  }
});

// Exercise the real hook, index and reentrant missing notification together.
async function renderProgress(session, tracks) {
  const key = { kind: 'playlist', collectionId: 'progress-view' };
  let progress, renderer;
  const commits = [];
  function Probe() {
    progress = useCollectionProgress(session, key, tracks, true);
    React.useLayoutEffect(() => {
      if (progress) commits.push(progress.readyIds);
    });
    return null;
  }
  await act(async () => { renderer = TestRenderer.create(<Probe />); });
  return {
    current: () => progress,
    commits,
    close: () => act(async () => renderer.unmount()),
  };
}

test.each(['deleted', 'truncated'])('progress detects a %s file when another track finishes', async loss => {
  const session = await login(loss, { ...owner, userId: loss });
  const a = { id: 'a' }, b = { id: 'b' }, c = { id: 0 };
  await publishTrack(session, a);
  await publishTrack(session, b);
  const file = await acquirePlayable(session, a.id);
  file.release();
  const view = await renderProgress(session, [a, { track_id: 'a' }, b, c, { id: '0' }]);
  try {
    const original = view.current();
    expect(original).toMatchObject({ ready: 3, total: 5, readyIds: new Set(['a', 'b']) });
    if (loss === 'deleted') mockFiles.delete(file.uri);
    else mockFiles.set(file.uri, 100);
    await act(async () => { await publishTrack(session, c); });
    expect(original.readyIds).toEqual(new Set(['a', 'b']));
    expect(view.current()).toMatchObject({ ready: 3, total: 5, readyIds: new Set(['0', 'b']) });
    const db = await offlineDatabase();
    expect(db.getFirstSync(
      "SELECT state, schedule_state FROM job WHERE activation_id=? AND track_id='a'", session.activationId,
    )).toEqual({ state: 'queued', schedule_state: 'queued' });
    await act(async () => { await publishTrack(session, a); });
    expect(view.current()).toMatchObject({ ready: 5, readyIds: new Set(['0', 'b', 'a']) });
  } finally {
    await view.close();
  }
});

test('refresh also picks up a changed target version and a restore by another collection', async () => {
  const session = await login('silent', { ...owner, userId: 'silent' });
  const other = { id: 'other' };
  await publishTrack(session, track);
  await publishTrack(session, other);
  const view = await renderProgress(session, [track, other, { id: 'next' }]);
  try {
    expect(view.current().ready).toBe(2);
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    await act(async () => { await removeDownloadedTrack(session, other.id); });
    expect(view.current().readyIds).toEqual(new Set([track.id]));
    await act(async () => {
      await reserve(session, 'wave:reserve', 'b'.repeat(64));
      await saveOfflineCollection(session, { kind: 'playlist', collectionId: 'other' },
        { tracks: [other], title: 'Other' }, { includeExcluded: true });
      await publishTrack(session, { id: 'next' });
    });
    expect(view.current().readyIds).toEqual(new Set(['other', 'next']));
  } finally {
    jest.useRealTimers();
    await view.close();
  }
});

test('concurrent publication and removal never report a fully downloaded playlist', async () => {
  const session = await login('exchange', { ...owner, userId: 'exchange' });
  const a = { id: 'a' }, b = { id: 'b' };
  await publishTrack(session, a);
  const view = await renderProgress(session, [a, b]);
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'performance'] });
  try {
    const transfer = await reserveSized(session, b, 512);
    mockFiles.set(transfer.stagingUri, 512);
    mockMediaMismatches = jest.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 1));
      return [];
    });
    await act(async () => {
      await Promise.all([
        publishVerifiedDownload(session, {
          ...transfer,
          receipt: { status: 200, stagingPath: transfer.stagingPath, bytes: 512, sha256: version },
        }),
        removeDownloadedTrack(session, a.id),
      ]);
    });
    await act(async () => { await jest.advanceTimersByTimeAsync(10); });
    expect(view.commits).toEqual([new Set(['a']), new Set(['b'])]);
  } finally {
    jest.useRealTimers();
    await view.close();
  }
});

test.each([false, true])('a burst reads each ID once and retries a failed merged query (failure %s)', async fail => {
  const session = await login('burst', { ...owner, userId: 'burst-' + fail });
  const tracks = [{ id: 'a' }, { id: 'b' }];
  const view = await renderProgress(session, tracks);
  const db = await offlineDatabase();
  const reads = jest.spyOn(db, 'getAllSync');
  try {
    if (fail) reads.mockImplementationOnce(() => { throw new Error('temporary read error'); });
    await act(async () => {
      for (const trackId of ['a', 'b', 'a', 'b']) {
        notifyOfflineIndex({ session, type: 'published', mediaKey: { trackId } });
      }
    });
    const queries = reads.mock.calls.filter(([sql]) => sql.includes('FROM media m'));
    expect(queries.map(args => args.slice(2))).toEqual(fail ? [['a', 'b'], ['a', 'b']] : [['a', 'b']]);
    expect(view.commits).toEqual([new Set()]);
  } finally {
    reads.mockRestore();
    await view.close();
  }
});

test('closing the watcher during SQLite open cancels verification and cleanup', async () => {
  const session = await login('closed-view', { ...owner, userId: 'closed-view' });
  const other = { id: 'other' };
  await publishTrack(session, track);
  await publishTrack(session, other);
  const old = await acquirePlayable(session, other.id);
  old.release();
  mockFiles.delete(old.uri);
  const ids = [track.id, other.id];
  const files = watchPlayableFiles(session, new Set(ids));
  const pending = readPlayableIds(session, ids, files);
  files.close();
  expect(await pending).toEqual(new Set());
  expect(files.rows.size).toBe(0);
  const db = await offlineDatabase();
  expect(db.getFirstSync(
    'SELECT state FROM job WHERE activation_id=? AND track_id=?', session.activationId, other.id,
  )).toEqual({ state: 'ready' });
});

test('large collections recheck silent version changes and real losses in the same batch', async () => {
  const session = await login('view-change', { ...owner, userId: 'view-change' });
  const other = { id: 'other' };
  await publishTrack(session, track);
  await publishTrack(session, other);
  const old = await acquirePlayable(session, other.id);
  old.release();
  const ids = [track.id, other.id, ...Array.from({ length: 30 }, (_, i) => String(i + 100))];
  mockMediaMismatches = jest.fn(async paths => {
    mockFiles.delete(old.uri);
    await reserve(session, 'wave:reserve', 'b'.repeat(64));
    return paths.flatMap((path, i) => offlineFile(path).uri === old.uri ? [i] : []);
  });
  expect(await readCollectionPlayableIds(session, ids)).toEqual(new Set());
  expect(mockMediaMismatches).toHaveBeenCalledTimes(1);
  const db = await offlineDatabase();
  expect(db.getFirstSync(
    'SELECT state FROM job WHERE activation_id=? AND track_id=?', session.activationId, other.id,
  )).toEqual({ state: 'queued' });
});

test('a failed or invalid native library batch falls back to verified Expo files', async () => {
  const session = await login('read-failed', { ...owner, userId: 'read-failed' });
  await publishTrack(session, track);
  const ids = Array.from({ length: 32 }, (_, i) => String(i));
  mockMediaMismatches = jest.fn().mockRejectedValueOnce(new Error('io')).mockResolvedValueOnce(['bad']);
  expect(await readCollectionPlayableIds(session, ids)).toEqual(new Set([track.id]));
  const lease = await acquirePlayable(session, track.id);
  lease.release();
  mockFiles.set(lease.uri, 1);
  expect(await readCollectionPlayableIds(session, ids)).toEqual(new Set());
  expect(mockMediaMismatches).toHaveBeenCalledTimes(2);
});

test('native recheck uses bounded batches and reads SQLite only for supplied and suspect IDs', async () => {
  const session = await login('batches', { ...owner, userId: 'batches' });
  const ids = Array.from({ length: 301 }, (_, i) => String(i));
  const files = watchPlayableFiles(session, new Set(ids));
  const db = await offlineDatabase();
  const key = JSON.stringify([session.owner.origin, session.owner.userId]);
  const reads = jest.spyOn(db, 'getAllSync');
  try {
    for (const id of ids) {
      const path = 'media/abc-' + id + '.mp3';
      db.runSync('INSERT INTO media VALUES (?,?,?,?,?,?,?,?)',
        key, id, version, path, 512, 'audio/mpeg', null, 1);
      mockFiles.set(offlineFile(path).uri, 512);
    }
    mockMediaMismatches = jest.fn(async (paths, bytes) => {
      return paths.flatMap((path, i) => mockFiles.get(offlineFile(path).uri) === bytes[i] ? [] : [i]);
    });
    const before = await readPlayableIds(session, ids.slice(1), files);
    expect(before.size).toBe(300);
    expect(mockMediaMismatches.mock.calls.map(([paths]) => paths.length)).toEqual([256, 44]);
    expect(reads.mock.calls.filter(([sql]) => sql.includes('FROM media m'))).toHaveLength(2);
    reads.mockClear();
    mockMediaMismatches.mockClear();
    mockFiles.delete(offlineFile('media/abc-260.mp3').uri);
    const next = await refreshPlayableIds(session, before, [0, '0', null], files);
    expect(mockMediaMismatches.mock.calls.map(([paths, bytes]) => [paths.length, bytes.length]))
      .toEqual([[256, 256], [44, 44]]);
    const media = reads.mock.calls.filter(([sql]) => sql.includes('FROM media m'));
    expect(media.map(([, , ...batch]) => batch)).toEqual([['0', '260']]);
    expect(next.changedIds).toEqual(new Set(['0', '260']));
    expect(next.readyIds).toEqual(new Set(ids.filter(id => id !== '260')));
    expect(before.has('260')).toBe(true);
    expect(before.has('0')).toBe(false);
  } finally {
    files.close();
    reads.mockRestore();
  }
});

test('a native batch of new files leaves a concurrent exclusion queued for the hook', async () => {
  const session = await login('new-files', { ...owner, userId: 'new-files' });
  const fresh = Array.from({ length: 32 }, (_, i) => ({ id: String(i) }));
  const old = { id: 'old' };
  await publishTrack(session, old);
  mockMediaMismatches = jest.fn(async () => []);
  const view = await renderProgress(session, [old, ...fresh]);
  jest.useFakeTimers({ doNotFake: ['setImmediate', 'performance'] });
  try {
    expect(view.current().ready).toBe(1);
    const db = await offlineDatabase();
    const key = JSON.stringify([session.owner.origin, session.owner.userId]);
    mockMediaMismatches.mockImplementation(async paths => {
      if (paths.length === fresh.length) {
        mockMediaMismatches.mockResolvedValue([]);
        await removeDownloadedTrack(session, old.id);
      }
      return [];
    });
    await act(async () => {
      for (const { id } of fresh) {
        const path = 'media/def-' + id + '.mp3';
        db.runSync('INSERT INTO media VALUES (?,?,?,?,?,?,?,?)',
          key, id, version, path, 512, 'audio/mpeg', null, 1);
        mockFiles.set(offlineFile(path).uri, 512);
        notifyOfflineIndex({ session, type: 'published', mediaKey: { trackId: id } });
      }
    });
    expect(view.commits).toEqual([new Set([old.id]), new Set(fresh.map(item => item.id))]);
  } finally {
    jest.useRealTimers();
    await view.close();
  }
});

test('closing a large view during native verification skips its missing-file cleanup', async () => {
  const session = await login('close-batch', { ...owner, userId: 'close-batch' });
  await publishTrack(session, track);
  const ids = [track.id, ...Array.from({ length: 31 }, (_, i) => 'other-' + i)];
  const files = watchPlayableFiles(session, new Set(ids));
  mockMediaMismatches = jest.fn(async paths => {
    mockFiles.delete(offlineFile(paths[0]).uri);
    files.close();
    return [0];
  });
  try {
    expect(await readPlayableIds(session, ids, files)).toEqual(new Set());
    expect(mockMediaMismatches).toHaveBeenCalledTimes(1);
    expect(files.rows.size).toBe(0);
    const db = await offlineDatabase();
    expect(db.getFirstSync(
      'SELECT state FROM job WHERE activation_id=? AND track_id=?', session.activationId, track.id,
    )).toEqual({ state: 'ready' });
  } finally {
    files.close();
  }
});

test.each(['rejected', 'malformed'])('a %s native check still verifies retained files via Expo', async reason => {
  const session = await login(reason, { ...owner, userId: reason });
  const files = watchPlayableFiles(session, new Set([track.id, 'other']));
  try {
    await publishTrack(session, track);
    const before = await readPlayableIds(session, [track.id], files);
    const lease = await acquirePlayable(session, track.id);
    lease.release();
    mockFiles.set(lease.uri, 3);
    mockMediaMismatches = jest.fn(async () => {
      if (reason === 'rejected') throw new Error('unavailable');
      return [-1];
    });
    const result = await refreshPlayableIds(session, before, ['other'], files);
    expect(mockMediaMismatches).toHaveBeenCalledTimes(1);
    expect(result.readyIds.size).toBe(0);
    expect(await readMediaKey(session, track.id)).toBeNull();
  } finally {
    files.close();
  }
});

test('a stale native mismatch cannot remove a replacement published during the check', async () => {
  const session = await login('replaced', { ...owner, userId: 'replaced' });
  const files = watchPlayableFiles(session, new Set([track.id, 'other']));
  try {
    await publishTrack(session, track);
    const before = await readPlayableIds(session, [track.id], files);
    const old = await acquirePlayable(session, track.id);
    old.release();
    let finish;
    mockMediaMismatches = () => new Promise(resolve => { finish = resolve; });
    const pending = refreshPlayableIds(session, before, ['other'], files);
    mockFiles.delete(old.uri);
    await publishTrack(session, track);
    finish([0]);
    const result = await pending;
    expect(result.readyIds).toEqual(new Set([track.id]));
    const updated = await acquirePlayable(session, track.id);
    expect(updated.uri).not.toBe(old.uri);
    updated.release();
  } finally {
    files.close();
  }
});

test('closing the session during an incremental SQLite read never returns the old ready IDs', async () => {
  const session = await login('switched', { ...owner, userId: 'switched' });
  const files = watchPlayableFiles(session, new Set(['a', 'b']));
  const db = await offlineDatabase();
  const original = db.getAllSync.bind(db);
  const reads = jest.spyOn(db, 'getAllSync');
  try {
    await publishTrack(session, { id: 'a' });
    await publishTrack(session, { id: 'b' });
    const before = await readPlayableIds(session, ['a', 'b'], files);
    reads.mockImplementation((sql, ...args) => {
      const rows = original(sql, ...args);
      if (sql.includes('FROM media m')) closeOfflineSession();
      return rows;
    });
    const result = await refreshPlayableIds(session, before, ['b'], files);
    expect(result.readyIds.size).toBe(0);
    expect(before).toEqual(new Set(['a', 'b']));
  } finally {
    reads.mockRestore();
    files.close();
  }
});

test('Wave cold restore reopens SQLite, retains exact queue position and excludes S4 pending dislike and recent repeats', async () => {
  const session = await login('wave-cold', { origin: 'https://wave.test', userId: '11' });
  const played = { id: 'past', title: 'Past', duration: 102 };
  const current = { id: 'current', duration: 180 };
  const unread = { id: 'pending-file', duration: 170 };
  const ready = { id: 'upcoming', duration: 150 };
  const disliked = { id: '7a9c3226-3d42-4b07-90e5-143f8dd4d698', duration: 165 };
  const fresh = { id: 'library', duration: 160 };
  const trace = { action: 'append', source: 'alternate', anchor_id: 'example' };
  for (const dto of [played, current, ready, disliked, fresh]) {
    await publishTrack(session, dto);
  }
  const rated = await setLocalRating(session, disliked, 'dislike');
  expect(rated.state).toBe('pending');
  await saveWaveQueue(session, { current, future: [unread, disliked, { ...ready, wave_trace: trace }], history: [played] });
  closeOfflineSession();
  await new Promise(resolve => setImmediate(resolve));
  mockReopenDatabase();
  const restored = await login(session.activationId, session.owner, 2);
  const snapshot = await readWaveQueue(restored);
  expect(snapshot.current.id).toBe(current.id);
  expect(snapshot.future.map(dto => dto.id)).toEqual([unread.id, disliked.id, ready.id]);
  expect(snapshot.history.map(dto => dto.id)).toEqual([played.id]);
  const status = await readOfflineWaveStatus(restored);
  expect(status).toMatchObject({ readySeconds: 150, readyMinutes: 2.5, targetMinutes: 60, upcomingCount: 2 });
  const local = await selectLocalWaveTracks(restored, snapshot);
  expect(local.reserveIds.has(ready.id)).toBe(true);
  expect(local.tracks.map(dto => dto.id)).toEqual([ready.id, fresh.id, played.id]);
  expect(local.tracks[0].wave_trace).toEqual(trace);
  expect(local.tracks[1].wave_trace).toEqual({ action: 'local_continue', source: 'local_library' });
  const alternate = await login('wave-other', { ...session.owner, userId: '22' }, 3);
  expect(await readWaveQueue(alternate)).toBeNull();
  expect(await readOfflineWaveStatus(restored)).toBeNull();
  expect(await saveWaveQueue(restored, snapshot)).toBe(false);
  expect(await selectLocalWaveTracks(alternate, snapshot)).toEqual({ tracks: [], reserveIds: new Set() });
});

test('fresh offline Wave uses verified tracks and local ratings while keeping the download plan through restart', async () => {
  const session = await login('wave-new-queue', { origin: 'https://new-wave.test', userId: '11' });
  const last = { id: 'last', artist: 'A', duration: 180 };
  const a = { id: '4842d018-b4e4-4217-8fba-3ec1c6b36693', artist: 'A', duration: 180 };
  const b = { id: '636bc145-7693-48fc-b6e7-8d44efb72b43', artist: 'B', duration: 180 };
  const c = { id: 'another-a', artist: 'A', duration: 180 };
  const disliked = { id: '7a9c3226-3d42-4b07-90e5-143f8dd4d698', duration: 180 };
  const pending = { id: 'pending-file', duration: 180 };
  for (const dto of [last, a, b, c, disliked]) await publishTrack(session, dto);
  await setLocalRating(session, a, 'like');
  await setLocalRating(session, b, 'like');
  await setLocalRating(session, disliked, 'dislike');
  await saveWaveQueue(session, { current: last, future: [a, c, disliked, pending], history: [] });
  // Simulate an installation whose existing snapshot predates the separate reserve.
  (await offlineDatabase()).runSync('DELETE FROM wave_reserve');
  const local = await selectLocalWaveTracks(session, { history: [last] });
  expect(local.tracks.map(dto => dto.id)).toEqual([b.id, a.id, c.id, last.id]);
  await saveWaveQueue(session, {
    current: b, future: [a, c, last], history: [last],
  }, { updateReserve: false });

  closeOfflineSession();
  await new Promise(resolve => setImmediate(resolve));
  mockReopenDatabase();
  const restored = await login(session.activationId, session.owner, 2);
  const snapshot = await readWaveQueue(restored);
  expect(snapshot.current.id).toBe(b.id);
  expect(snapshot.localFuture).toBe(true);
  expect(snapshot.future.map(dto => dto.id)).toEqual([a.id, c.id, last.id]);
  expect(snapshot.reserve.map(dto => dto.id)).toEqual([a.id, c.id, disliked.id, pending.id]);
  const newWave = await selectLocalWaveTracks(restored, { history: [...snapshot.history, snapshot.current] });
  expect(newWave.tracks.map(dto => dto.id)).toEqual([a.id, c.id, last.id, b.id]);
});

test('storage admission releases abandoned activations only after their native operation is gone', async () => {
  const { reapInactiveTransfers } = require('..');
  const old = await login('stale-transfer', { origin: 'https://retired.test', userId: '11' });
  const transfer = await reserveSized(old, { id: 'partial' }, 750);
  mockFiles.set(transfer.stagingUri, 100);
  const current = await login('current-transfer', { origin: 'https://new.test', userId: '12' });
  await reapInactiveTransfers(current, [transfer.operationId]);
  expect(mockFiles.has(transfer.stagingUri)).toBe(true);
  const before = await readStorageBudget(current);
  await reapInactiveTransfers(current, []);
  expect((await readStorageBudget(current)).accountedBytes).toBe(before.accountedBytes - 750);
  expect(mockFiles.has(transfer.stagingUri)).toBe(false);
});

test('near Wave songs get the first slot and collection downloads get a bounded turn', async () => {
  const { createWaveJobOrder } = require('../wave');
  const session = await login('fair-order', { origin: 'https://fair.test', userId: '11' });
  const [first, second, far] = ['wave-1', 'wave-2', 'wave-3'].map(id => ({ id, duration: 120 }));
  await saveWaveQueue(session, { current: { id: 'wave-current' }, future: [first, second, far], history: [] });
  for (const dto of [first, second, far]) await setRetentionReason(session, dto, WAVE_REASON, true);
  const queued = (trackId, reason = 'wave:reserve') => ({ trackId, reason, nextAttemptAt: 0 });
  const collection = Array.from({ length: 16 }, (_, i) => queued(`playlist-${i}`, 'playlist:large'));
  const candidates = [...collection, queued(far.id), queued(second.id), queued(first.id)];
  const order = createWaveJobOrder();
  expect((await order(session, candidates, 1))[0].trackId).toBe(first.id);
  expect((await order(session, candidates, 1))[0].trackId).toBe(first.id);
  expect((await order(session, candidates, 1))[0].trackId).toBe(first.id);
  expect((await order(session, candidates, 1))[0].trackId).toBe(collection[0].trackId);
});

test('native totals are read for each decision and do not bypass budget or revision checks', async () => {
  const { noteOfflineMediaMove, withStorageAdmission } = require('../budget');
  const session = await login('native-inventory');
  const before = await readStorageBudget(session);
  getInfoAsync.mockClear();
  let moved = false;
  mockDirectoryBytes = jest.fn(async folder => {
    if (folder === 'covers') return 700;
    if (!moved) {
      moved = true;
      noteOfflineMediaMove();
      return 0;
    }
    return 1300;
  });
  const budget = await readStorageBudget(session, { trackProgress: true });
  expect(budget.coverBytes).toBe(700);
  expect(budget.mediaBytes).toBe(1300);
  expect(mockDirectoryBytes.mock.calls).toEqual([['covers'], ['media'], ['media']]);
  mockDirectoryBytes.mockResolvedValueOnce(before.limitBytes);
  const commit = jest.fn(() => true);
  expect(await withStorageAdmission(session, 1, commit, { allowEviction: false })).toBeNull();
  expect(commit).not.toHaveBeenCalled();
  expect(getInfoAsync).not.toHaveBeenCalled();
});

test('invalid native totals and nested directories use the recursive storage scan', async () => {
  const session = await login('native-inventory-fallback');
  const before = await readStorageBudget(session);
  getInfoAsync.mockClear();
  mockDirectoryBytes = jest.fn().mockRejectedValueOnce(new Error('nested')).mockResolvedValueOnce(-1)
    .mockResolvedValueOnce(null).mockResolvedValueOnce(3.2);
  expect(await readStorageBudget(session)).toEqual(before);
  expect(await readStorageBudget(session)).toEqual(before);
  expect(mockDirectoryBytes).toHaveBeenCalledTimes(4);
  expect(getInfoAsync).toHaveBeenCalledTimes(4);
});

test('only simultaneous display reads with the same progress option share a storage scan', async () => {
  const session = await login('display-inventory');
  getInfoAsync.mockClear();
  const [a, b, live, otherLive] = await Promise.all([
    readStorageBudget(session),
    readStorageBudget(session),
    readStorageBudget(session, { trackProgress: true }),
    readStorageBudget(session, { trackProgress: true }),
  ]);
  expect(getInfoAsync).toHaveBeenCalledTimes(4);
  expect(a).toEqual(b);
  expect(a).not.toBe(b);
  expect(a.readProgressUsedBytes).toBeUndefined();
  expect(live.readProgressUsedBytes()).toBe(a.usedBytes);
  expect(otherLive.readProgressUsedBytes()).toBe(a.usedBytes);

  getInfoAsync.mockRejectedValueOnce(new Error('storage offline'));
  const failed = await Promise.allSettled([readStorageBudget(session), readStorageBudget(session)]);
  expect(failed.map(result => result.status)).toEqual(['rejected', 'rejected']);
  expect(await readStorageBudget(session)).toEqual(a);
  expect(getInfoAsync).toHaveBeenCalledTimes(7);
  const stale = Promise.all([readStorageBudget(session), readStorageBudget(session)]);
  closeOfflineSession();
  expect(await stale).toEqual([null, null]);
  expect(getInfoAsync).toHaveBeenCalledTimes(7);
});

test('a later display read and admission see new files during an earlier scan', async () => {
  const { withStorageAdmission } = require('../budget');
  const session = await login('display-inventory-race');
  const before = await readStorageBudget(session);
  const cover = offlineFile(`covers/${'b'.repeat(64)}.jpg`);
  const scan = getInfoAsync.getMockImplementation();
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  let started;
  const scanning = new Promise(resolve => { started = resolve; });
  getInfoAsync.mockClear().mockImplementationOnce(async uri => {
    const snapshot = await scan(uri);
    started();
    await blocked;
    return snapshot;
  });
  const early = readStorageBudget(session);
  try {
    await scanning;
    mockFiles.set(cover.uri, before.limitBytes);
    const commit = jest.fn(() => true);
    const [later, admission] = await Promise.all([
      readStorageBudget(session),
      withStorageAdmission(session, 1, commit, { allowEviction: false }),
    ]);
    expect(later.coverBytes).toBe(before.coverBytes + before.limitBytes);
    expect(later.availableBytes).toBe(0);
    expect(admission).toBeNull();
    expect(commit).not.toHaveBeenCalled();
    expect(getInfoAsync).toHaveBeenCalledTimes(5);
  } finally {
    mockFiles.delete(cover.uri);
    release();
  }
  expect(await early).toEqual(before);
});

test('storage wait counts include only the current owner and activation and prefer space', async () => {
  const session = await login('display-wait-counts');
  const db = await offlineDatabase();
  const queue = (suffix, state, account = session.owner, activation = session.activationId) =>
    db.runSync(`INSERT INTO job (id, owner, activation_id, track_id, reason, transport, schedule_state)
      VALUES (?, ?, ?, ?, 'playlist:test', 'background', ?)`,
    'count-' + suffix, ownerKey(account), activation, 'count-' + suffix, state);
  queue(1, 'space', { ...owner, userId: 'other' });
  queue(2, 'network', owner, 'previous');
  queue(3, 'queued');
  expect(await readStorageBudget(session)).toMatchObject({
    waitingForSpace: 0, waitingForNetwork: 0, pauseReason: null,
  });
  queue(4, 'network');
  queue(5, 'network');
  expect(await readStorageBudget(session)).toMatchObject({
    waitingForSpace: 0, waitingForNetwork: 2, pauseReason: 'network',
  });
  queue(6, 'space');
  expect(await readStorageBudget(session)).toMatchObject({
    waitingForSpace: 1, waitingForNetwork: 2, pauseReason: 'space',
  });
});

test('storage breakdown charges unique audio, persisted UTF-8 lyrics and local cover bytes', async () => {
  const { offlineCoverFile } = require('../artworkFiles');
  const session = await login('budget-breakdown', { origin: 'https://items.test', userId: '11' });
  const dto = { id: 'single-file', duration: 116 };
  const before = await readStorageBudget(session);
  const key = await publishTrack(session, dto, 200);
  await setRetentionReason(session, dto, { kind: 'playlist', collectionId: 'selected' }, true);
  await setRetentionReason(session, dto, WAVE_REASON, true);
  const lyric = { state: 'ready', payload: { lyrics: 'строка' } };
  await saveLyricsResult(session, key, lyric);
  mockFiles.set(offlineCoverFile(session.owner, dto.id).uri, 37);
  const after = await readStorageBudget(session);
  expect(after.mediaBytes - before.mediaBytes).toBe(200);
  expect(after.coverBytes - before.coverBytes).toBe(37);
  expect(after.lyricsBytes - before.lyricsBytes).toBe(Buffer.byteLength(JSON.stringify(lyric), 'utf-8'));
  expect(after.usedBytes - before.usedBytes).toBe(237 + after.lyricsBytes - before.lyricsBytes);
});

test('budget includes audio published while the native directory scan was pending', async () => {
  const session = await login('budget-media-move', { origin: 'https://budget.test', userId: '22' });
  const before = await readStorageBudget(session);
  const dto = { id: 'publish-during-scan' };
  const transfer = await reserveSized(session, dto, 200);
  mockFiles.set(transfer.stagingUri, 200);
  const scan = getInfoAsync.getMockImplementation();
  getInfoAsync.mockImplementationOnce(scan).mockImplementationOnce(async (uri) => {
    expect(uri).toMatch(/\/media\/?$/);
    const old = await scan(uri);
    await publishVerifiedDownload(session, {
      ...transfer,
      receipt: { status: 200, stagingPath: transfer.stagingPath, bytes: 200, sha256: version },
    });
    return old;
  });
  const after = await readStorageBudget(session);
  expect(after.mediaBytes - before.mediaBytes).toBe(200);
  expect(after.accountedBytes - before.accountedBytes).toBe(200);
});

test('offline Wave follows saved recommendation links and rebuilds from a new start', async () => {
  const api = require('../../shared/api/api');
  const { refreshWavePlan } = require('../wavePlan');
  const session = await login('wave-links', { origin: 'https://wave-links.test', userId: '17' });
  const ids = ['a', 'b', 'c', 'd', 'e'];
  for (const id of ids) await publishTrack(session, { id });
  const fetch = jest.spyOn(api, 'authFetch').mockResolvedValue({
    ok: true,
    json: async () => ({
      starts: [['a', 1], ['b', 0.9]], next: { a: ['d'], d: ['c'], b: ['c'] }, blocked: ['e'],
    }),
  });
  const random = jest.spyOn(Math, 'random').mockReturnValue(0);
  try {
    const signal = new AbortController().signal;
    await refreshWavePlan(session, signal);
    expect(fetch.mock.lastCall[1].body.track_ids).toEqual(ids);
    await refreshWavePlan(session, signal);
    expect(fetch).toHaveBeenCalledTimes(1);
    mockReopenDatabase();
    const first = await selectLocalWaveTracks(session, {});
    expect(first.tracks.map(track => track.id)).toEqual(['a', 'd', 'c', 'b']);
    expect(first.tracks[0].wave_trace).toMatchObject({ action: 'local_start', source: 'local_start' });
    expect(first.tracks[1].wave_trace).toMatchObject({ source: 'local_neighbors', anchor_id: 'a' });
    const second = await selectLocalWaveTracks(session, { history: [first.tracks[0]] });
    expect(second.tracks.map(track => track.id)).toEqual(['b', 'c', 'd', 'a']);
    const replay = await selectLocalWaveTracks(session, { history: ['c', 'a', 'b', 'd'].map(id => ({ id })) });
    expect(replay.tracks[0].id).toBe('c');
    fetch.mockRejectedValueOnce(new Error('unavailable'));
    await expect(refreshWavePlan(session, signal, true)).rejects.toThrow('unavailable');
    const continued = await selectLocalWaveTracks(session, {
      current: first.tracks[0], future: first.tracks.slice(1), exclude: [{ id: 'c' }],
    });
    expect(continued.tracks.map(track => track.id)).toEqual(['d', 'b']);
  } finally {
    fetch.mockRestore();
    random.mockRestore();
  }
});


test('offline restarts use saved groups and both heard openings without banning their neighbours', async () => {
  const api = require('../../shared/api/api');
  const { refreshWavePlan } = require('../wavePlan');
  const session = await login('wave-groups', { origin: 'https://wave-groups.test', userId: '17' });
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'];
  for (const id of ids) await publishTrack(session, { id });
  const fetch = jest.spyOn(api, 'authFetch').mockResolvedValue({
    ok: true,
    json: async () => ({
      starts: [], blocked: [],
      next: { a: ['b', 'c'], d: ['e', 'f'] },
      groups: [[ids.slice(0, 3), 3], [ids.slice(3, 6), 2], [ids.slice(6), 1]],
    }),
  });
  const random = jest.spyOn(Math, 'random').mockReturnValue(0.5);
  try {
    await refreshWavePlan(session, new AbortController().signal);
    mockReopenDatabase();
    const { tracks } = await selectLocalWaveTracks(session, { probes: ['a', 'd'] });
    expect(tracks[0].id).toBe('g');
    expect(tracks.map(track => track.id).sort()).toEqual(['b', 'c', 'e', 'f', 'g', 'h', 'i']);
    const last = await selectLocalWaveTracks(session, { probes: ids.slice(0, 8) });
    expect(last.tracks.map(track => track.id)).toEqual(['i']);
    const exhausted = await selectLocalWaveTracks(session, { probes: ids });
    expect(exhausted.tracks).toEqual([]);
  } finally {
    fetch.mockRestore();
    random.mockRestore();
  }
});

test('one unlisted neighbour cannot bring a dismissed offline group straight back', async () => {
  const api = require('../../shared/api/api');
  const { refreshWavePlan } = require('../wavePlan');
  const session = await login('wave-repeat', { origin: 'https://wave-repeat.test', userId: '17' });
  const ids = ['heard', 'close', 'edge', 'indie', 'next', 'third'];
  for (const id of ids) await publishTrack(session, { id });
  const fetch = jest.spyOn(api, 'authFetch').mockResolvedValue({
    ok: true, json: async () => ({
      starts: [], blocked: [],
      next: { heard: ['close'], indie: ['next'] },
      groups: [[ids.slice(0, 3), 10], [ids.slice(3), 1]],
    }),
  });
  const random = jest.spyOn(Math, 'random').mockReturnValue(0.5);
  try {
    await refreshWavePlan(session, new AbortController().signal);
    const { tracks } = await selectLocalWaveTracks(session, { probes: ['heard'] });
    expect(tracks.slice(0, 2).map(track => track.id)).toEqual(['indie', 'next']);
    expect(tracks.map(track => track.id)).toContain('edge');
  } finally {
    fetch.mockRestore();
    random.mockRestore();
  }
});

test('a saved plan uses the separate restart weight only after an audible attempt', async () => {
  const api = require('../../shared/api/api');
  const { refreshWavePlan } = require('../wavePlan');
  const session = await login('wave-retry', { origin: 'https://wave-retry.test', userId: '17' });
  const ids = ['heard', 'a', 'b', 'c', 'd', 'e', 'f'];
  for (const id of ids) await publishTrack(session, { id });
  const fetch = jest.spyOn(api, 'authFetch').mockResolvedValue({
    ok: true, json: async () => ({
      starts: [], blocked: [],
      next: { heard: ['a', 'b', 'c'] },
      groups: [[['a', 'b', 'c'], 50, 0.5], [['d', 'e', 'f'], 0.2, 0.2]],
    }),
  });
  const random = jest.spyOn(Math, 'random').mockReturnValue(0.5);
  try {
    await refreshWavePlan(session, new AbortController().signal);
    mockReopenDatabase();
    const first = await selectLocalWaveTracks(session, {});
    expect(first.tracks[0].id).toBe('a');
    const retry = await selectLocalWaveTracks(session, { probes: ['heard'] });
    expect(retry.tracks[0].id).toBe('d');
  } finally {
    fetch.mockRestore();
    random.mockRestore();
  }
});

test('local openings rotate after process restart without playback history', async () => {
  const session = await login('opening-rotation', { origin: 'https://rotation.test', userId: '17' });
  for (const id of ['a', 'b', 'c']) await publishTrack(session, { id });
  const heads = [];
  for (let i = 0; i < 4; i++) {
    const { tracks } = await selectLocalWaveTracks(session, { history: [] });
    heads.push(tracks[0].id);
    await saveWaveQueue(session, { current: tracks[0], future: [], history: [] }, { opening: true });
    mockReopenDatabase();
  }
  expect(new Set(heads.slice(0, 3)).size).toBe(3);
  expect(heads[3]).toBe(heads[0]);
});

test('scheduler reuses unchanged track JSON only in the same session and still checks the journal', async () => {
  const { createDownloadScheduler } = require('../downloads/scheduler');
  const session = await login('schedule-reads');
  const db = await offlineDatabase();
  const original = { id: 'queued', title: 'First' };
  const updated = { id: 'queued', title: 'Later' };
  const ready = { id: 'ready', title: 'Done' };
  const queued = await queueDownload(session, original.id, 'playlist:test', original);
  const complete = await queueDownload(session, ready.id, 'playlist:test', ready);
  db.runSync("UPDATE job SET state='ready', schedule_state='ready' WHERE id=?", complete.jobId);
  const snapshot = jest.fn(async () => []);
  const onState = jest.fn();
  const candidates = [];
  const scheduler = createDownloadScheduler({
    index: require('..'),
    transport: { snapshot },
    getNetworkPolicy: () => ({ connected: false }),
    orderJobs: async (_, jobs) => {
      candidates.push(jobs.map(job => job.track));
      return jobs;
    },
    onState,
  });
  const parse = jest.spyOn(JSON, 'parse');
  const parses = dto => parse.mock.calls.filter(([json]) => json === JSON.stringify(dto)).length;
  try {
    await scheduler.wake();
    await scheduler.wake();
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(candidates).toEqual([[original], [original]]);
    expect(parses(original)).toBe(1);
    expect(parses(ready)).toBe(0);
    expect(await queueDownload(session, updated.id, 'playlist:test', updated)).toEqual(queued);
    await scheduler.wake();
    expect(candidates.at(-1)).toEqual([updated]);
    expect(parses(updated)).toBe(1);

    db.runSync("UPDATE job SET track='{' WHERE id=?", complete.jobId);
    await scheduler.wake();
    expect(onState).toHaveBeenLastCalledWith({ state: 'unavailable' });
    expect(snapshot).toHaveBeenCalledTimes(3);
    db.runSync('UPDATE job SET track=? WHERE id=?', JSON.stringify(ready), complete.jobId);
    await scheduler.wake();
    expect(onState).toHaveBeenLastCalledWith({ state: 'available' });
    expect(parses(updated)).toBe(1);

    const restored = await login(session.activationId, session.owner, 2);
    await scheduler.sessionChanged();
    expect(parses(updated)).toBe(2);
    expect((await listDownloadJobs(restored)).find(job => job.jobId === complete.jobId).track).toEqual(ready);
    db.runSync("UPDATE job SET state='queued', schedule_state='queued' WHERE id=?", complete.jobId);
    await scheduler.wake();
    expect(candidates.at(-1)).toEqual([updated, ready]);
  } finally {
    parse.mockRestore();
    scheduler.stop();
  }
});

test.each(['CAST(track AS BLOB)', "track || char(0) || 'x'"])(
  'scheduler preserves the full reader error for a damaged ready row with %s',
  async expression => {
    const { createDownloadScheduler } = require('../downloads/scheduler');
    const session = await login('damaged-ready');
    const db = await offlineDatabase();
    const job = await queueDownload(session, track.id, 'playlist:test', track);
    db.runSync(`UPDATE job SET state='ready', schedule_state='ready', track=${expression} WHERE id=?`, job.jobId);
    const snapshot = jest.fn(async () => []);
    const onState = jest.fn();
    const scheduler = createDownloadScheduler({
      index: require('..'),
      transport: { snapshot },
      getNetworkPolicy: () => ({ connected: false }),
      onState,
    });
    try {
      await expect(listDownloadJobs(session)).rejects.toThrow();
      await scheduler.wake();
      expect(snapshot).not.toHaveBeenCalled();
      expect(onState).toHaveBeenLastCalledWith({ state: 'unavailable' });
    } finally {
      scheduler.stop();
    }
  },
);

test('single job lookups respect activation, transport and cancellation eligibility', async () => {
  const session = await login('job-lookup', { ...owner, userId: 'lookup' });
  const foreground = await queueDownload(session, track.id, 'foreground-favorites');
  const background = await queueDownload(session, track.id, 'playlist:road', track);
  expect(await readDownloadJob(session, foreground.jobId)).toBeNull();
  expect(await readDownloadJob(session, background.jobId)).toEqual((await listDownloadJobs(session))[0]);
  expect(await cancellableDownloadJobId(session, track.id)).toBe(background.jobId);
  const db = await offlineDatabase();
  db.runSync("UPDATE job SET schedule_state='ready' WHERE id=?", background.jobId);
  expect(await cancellableDownloadJobId(session, track.id)).toBeNull();
  const next = await login('job-lookup-next', session.owner);
  expect(await readDownloadJob(next, background.jobId)).toBeNull();
  expect(await cancellableDownloadJobId(next, track.id)).toBeNull();
  expect(await readDownloadJob(session, background.jobId)).toBeNull();
});

const genreProjection = {
  version: 'genre-rev-1',
  families: [
    { kind: 'family', id: 'electronic', name_ru: 'Электроника', name_en: 'Electronic', aliases: [], track_count: 2, parent_id: null },
    { kind: 'family', id: 'hip-hop', name_ru: 'Хип-хоп', name_en: 'Hip-hop', aliases: [], track_count: 1, parent_id: null },
  ],
  styles: [
    { kind: 'style', id: 'jungle', name_ru: 'Джангл', name_en: 'Jungle', aliases: ['Jungle'], track_count: 2, parent_id: 'electronic' },
    { kind: 'style', id: 'trap', name_ru: 'Трэп', name_en: 'Trap', aliases: [], track_count: 1, parent_id: 'hip-hop' },
  ],
  memberships: { A: ['jungle'], B: ['jungle'], D: ['trap'] },
};

test('genre offline catalog and pages intersect persisted memberships with playable A/D downloads', async () => {
  const session = await login('genre-offline-ad', { origin: 'https://genre.test', userId: 'genre-user' });
  await publishTrack(session, { id: 'A', title: 'Jungle A' });
  await publishTrack(session, { id: 'D', title: 'Trap D' });
  await saveGenreProjection(genreProjection, session, () => {}, () => true);

  const catalog = await localGenreCatalog(session, () => {});
  expect(catalog.styles.map(({ id, track_count }) => [id, track_count])).toEqual([['jungle', 1], ['trap', 1]]);
  expect(catalog.families.map(({ id, track_count }) => [id, track_count])).toEqual([['electronic', 1], ['hip-hop', 1]]);
  await expect(localGenrePage({ kind: 'style', id: 'jungle', limit: 10, run_id: 'offline-jungle' }, session, () => {}))
    .resolves.toMatchObject({ tracks: [expect.objectContaining({ id: 'A' })], exhausted: true, next_cursor: null });
  await expect(localGenrePage({ kind: 'style', id: 'jungle', limit: 10, run_id: 'offline-jungle', exclude_ids: ['A'] }, session, () => {}))
    .resolves.toMatchObject({ tracks: [], exhausted: true, next_cursor: null });
  await expect(localGenrePage({ kind: 'style', id: 'trap', limit: 10, run_id: 'offline-trap' }, session, () => {}))
    .resolves.toMatchObject({ tracks: [expect.objectContaining({ id: 'D' })], exhausted: true });
});

test('local genre pages keep the wave rank, ID ties, exclusions and cursor scope', async () => {
  const session = await login('genre-ranks', { origin: 'https://genre.test', userId: 'ranks' });
  for (const id of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) await publishTrack(session, { id });
  await saveGenreProjection({
    ...genreProjection,
    styles: [...genreProjection.styles, { id: 'house', parent_id: 'electronic' }],
    memberships: {
      A: ['jungle', 'jungle', 'house'], B: ['house'], C: ['jungle'], D: ['trap'],
      E: ['jungle'], F: ['house'], G: ['jungle'],
    },
  }, session, () => {}, () => true);
  const db = await offlineDatabase();
  await readWavePlan(session);
  const rank = starts => db.runSync('INSERT OR REPLACE INTO offline_wave_plan VALUES (?,?,?,?)',
    ownerKey(session.owner), '[]', 1, JSON.stringify({ starts, blocked: ['G'] }));
  rank(['E', 'G', 'F', 'D', 'C', 'E']);
  const catalog = await localGenreCatalog(session, () => {});
  expect(catalog.memberships.A).toEqual(['jungle', 'house']);
  expect(catalog.memberships.G).toBeUndefined();
  expect(catalog.styles.map(s => [s.id, s.track_count])).toEqual([['house', 3], ['jungle', 3], ['trap', 1]]);
  expect(catalog.families[0]).toMatchObject({ id: 'electronic', track_count: 5 });
  const request = { kind: 'family', id: 'electronic', run_id: 'ranks', limit: 2, exclude_ids: ['F'] };
  const page = changes => localGenrePage({ ...request, ...changes }, session, () => {});
  const first = await page();
  expect(first.tracks.map(t => t.id)).toEqual(['C', 'E']);
  const cursor = first.next_cursor;
  const rest = await page({ cursor });
  expect(rest.tracks.map(t => t.id)).toEqual(['A', 'B']);
  expect(rest).toMatchObject({ exhausted: true, next_cursor: null });
  await expect(page({ cursor, id: 'jungle', kind: 'style' })).rejects.toMatchObject({ status: 409 });
  await expect(page({ cursor, exclude_ids: [] })).rejects.toMatchObject({ status: 409 });
  rank(['E', 'C']);
  await expect(page({ cursor })).rejects.toMatchObject({ status: 409 });
});

test('genre page cursors become stale when an eligible download is deleted', async () => {
  const session = await login('genre-stale', { origin: 'https://genre-stale.test', userId: 'genre-user' });
  await publishTrack(session, { id: 'A' });
  await publishTrack(session, { id: 'B' });
  await saveGenreProjection(genreProjection, session, () => {}, () => true);
  const first = await localGenrePage({ kind: 'style', id: 'jungle', limit: 1, run_id: 'delete-run' }, session, () => {});
  expect(first).toMatchObject({ exhausted: false, next_cursor: expect.any(String) });

  const nextPage = () => localGenrePage({
    kind: 'style', id: 'jungle', limit: 1, run_id: 'delete-run', cursor: first.next_cursor,
  }, session, () => {});
  jest.useFakeTimers();
  try {
    await removeDownloadedTrack(session, 'B');
    await expect(nextPage()).rejects.toMatchObject({ status: 409 });
    await jest.runOnlyPendingTimersAsync();
    await expect(nextPage()).rejects.toMatchObject({ status: 409 });
  } finally {
    jest.useRealTimers();
  }
});

test('genre projection survives database reopen and remains isolated by account', async () => {
  const ownerA = { origin: 'https://genre-owner.test', userId: 'A' };
  const sessionA = await login('genre-owner-A', ownerA);
  await publishTrack(sessionA, { id: 'A' });
  await saveGenreProjection(genreProjection, sessionA, () => {}, () => true);

  closeOfflineSession();
  mockReopenDatabase();
  await persistOfflineActivation(sessionA);
  expect(await openOfflineSession(sessionA, Date.now() + 60_000, () => true, jest.fn())).toBe(true);
  const restored = getOfflineSession();
  expect((await localGenreCatalog(restored, () => {})).styles).toHaveLength(1);

  const sessionB = await login('genre-owner-B', { ...ownerA, userId: 'B' });
  expect(await localGenreCatalog(sessionB, () => {})).toMatchObject({ version: '', families: [], styles: [], memberships: {} });
});

test('media scans preserve cursor ties, access and exact unknown lyrics semantics', async () => {
  const { startMediaSync } = require('../mediaSync');
  const network = require('../../utils/networkPolicy');
  const user = { origin: 'https://scan.test', userId: 'scan' };
  const session = await login('scan', user);
  const db = await offlineDatabase();
  const me = ownerKey(user);
  const other = ownerKey({ ...user, userId: 'other' });
  let path = 0;
  const add = (owner, id, key = version, time = 3) => {
    db.runSync('INSERT INTO media VALUES (?,?,?,?,?,?,?,?)',
      owner, id, key, `media/scan-${++path}.mp3`, 5, 'audio/mpeg', null, time);
    db.runSync('INSERT OR REPLACE INTO track_version VALUES (?,?,?)', owner, id, key);
  };
  const ids = Array.from({ length: 28 }, (_, i) => String(i).padStart(2, '0')).reverse();
  db.withTransactionSync(() => {
    for (const id of ids) add(me, id);
    add(me, 'new', version, Number.MAX_SAFE_INTEGER - 1);
    add(me, 'beyond', version, Number.MAX_SAFE_INTEGER);
    add(other, 'foreign');
    add(me, 'removed');
    db.runSync('INSERT INTO download_exclusion VALUES (?,?,?)', me, 'removed', 0);
    add(me, 'stale');
    db.runSync('UPDATE track_version SET desired_version=? WHERE owner=? AND track_id=?',
      'b'.repeat(64), me, 'stale');
    for (const [id, result] of [
      ['01', '{"state":"ready"}'], ['02', '{"state":"absent"}'], ['03', '{"state":"unknown"}'],
      ['04', '{"state":'], ['05', '{"state":null}'], ['06', '{}'], ['07', '[]'], ['08', '{"state":1}'],
    ]) db.runSync('INSERT INTO lyrics VALUES (?,?,?,?)', me, id, version, result);
    db.runSync('INSERT INTO lyrics VALUES (?,?,?,?)', other, '09', version, '{"state":"ready"}');
    db.runSync('INSERT INTO lyrics VALUES (?,?,?,?)', me, '10', 'b'.repeat(64), '{"state":"ready"}');
  });
  const get = jest.spyOn(network, 'getCurrentNetworkPolicy').mockReturnValue({ isConnected: true });
  const scan = async lyrics => {
    const found = [];
    const stop = startMediaSync(async (s, key) => {
      found.push([s, key.owner, key.trackId, key.contentVersion]);
    }, { lyrics });
    try { await new Promise(resolve => setImmediate(resolve)); } finally { stop(); }
    return found;
  };
  const expected = ids => ids.map(id => [session, user, id, version]);
  try {
    expect(await scan(false)).toEqual(expected(['new', ...ids]));
    expect(await scan(true)).toEqual(expected(['new', ...ids.filter(id =>
      !['01', '02', '05', '06', '07', '08'].includes(id))]));
    db.runSync('UPDATE activation SET activation_id=?', 'different');
    expect(await scan(false)).toEqual([]);
    expect(await scan(true)).toEqual([]);
  } finally {
    get.mockRestore();
    db.runSync('UPDATE activation SET activation_id=?', session.activationId);
  }
});

test('a full hour of space pressure does not stat historical staging paths or evict an empty cache', async () => {
  const { createDownloadScheduler } = require('../downloads/scheduler');
  const index = require('..');
  const session = await login('full-hour', { ...owner, userId: 'full-hour' });
  const db = await offlineDatabase();
  const user = ownerKey(session.owner);
  db.withTransactionSync(() => {
    for (let i = 0; i < 1024; i++) {
      const id = 'done-' + i;
      db.runSync(
        `INSERT INTO job (id, owner, activation_id, track_id, reason, transport, staging_path, state, schedule_state, track)
          VALUES (?, ?, ?, ?, 'playlist:pressure', 'background', ?, 'ready', 'ready', ?)`,
        id, user, session.activationId, id, `staging/dead-${i}.part`, JSON.stringify({ id }),
      );
    }
  });
  const { jobId } = await queueDownload(session, 'blocked', 'playlist:pressure', { id: 'blocked' });
  expect(await listDownloadJobs(session)).toHaveLength(1025);
  expect(await listDownloadJobs(session, { skipReady: true })).toMatchObject([{ jobId }]);
  await index.reapInactiveTransfers(session, []);
  const settings = getSettings();
  const before = await readStorageBudget(session);
  const evict = jest.fn();
  let time = 0;
  const resolveTicket = jest.fn(async trackId => ({
    trackId, contentVersion: version, contentLength: 100, delivery: 'direct',
    downloadBinding: 'if-match', usableUntil: time + 1000,
    session: { ...session.owner, generation: session.generation },
  }));
  const scheduler = createDownloadScheduler({
    index, transport: { snapshot: async () => [] }, resolveTicket,
    getNetworkPolicy: () => ({ connected: true, type: 'WIFI' }),
    now: () => time, ticketNow: () => time,
  });
  const exists = jest.spyOn(File.prototype, 'exists', 'get');
  try {
    await updateSetting('offlineBudgetBytes', before.accountedBytes + 50);
    setBudgetCache({
      files: () => new Map([['file:///cache/index-1.json', 32]]),
      canEvict: () => false,
      evict,
    });
    getInfoAsync.mockClear();
    while (time < 3_600_000) {
      await scheduler.wake();
      const job = await readDownloadJob(session, jobId);
      expect(job).toMatchObject({ state: 'space', attempt: 0 });
      expect(job.nextAttemptAt).toBeGreaterThan(time);
      time = job.nextAttemptAt;
    }
    expect(resolveTicket).toHaveBeenCalledTimes(8);
    expect(getInfoAsync).toHaveBeenCalledTimes(16);
    expect(evict).not.toHaveBeenCalled();
    expect(exists.mock.contexts.some(file => file.uri.includes('/staging/dead-'))).toBe(false);
    expect(await listDownloadJobs(session)).toHaveLength(1025);
  } finally {
    scheduler.stop();
    exists.mockRestore();
    setBudgetCache(undefined);
    await updateSetting('offlineBudgetBytes', settings.offlineBudgetBytes);
  }
});

test('space recovery removes only existing completed parts and still requeues externally missing media', async () => {
  const session = await login('part-cleanup', { ...owner, userId: 'part-cleanup' });
  const db = await offlineDatabase();
  const key = await publishTrack(session, { id: 'completed' });
  const completed = db.getFirstSync(
    'SELECT staging_path FROM job WHERE owner=? AND activation_id=? AND track_id=?',
    ownerKey(session.owner), session.activationId, 'completed',
  );
  const stale = offlineFile(completed.staging_path);
  const unknown = offlineFile('staging/ed-f.part');
  const active = await reserveSized(session, { id: 'active' }, 200);
  const settings = getSettings();
  let admitted;
  try {
    mockFiles.set(active.stagingUri, 50);
    mockFiles.set(unknown.uri, 25);
    const before = await readStorageBudget(session);
    await updateSetting('offlineBudgetBytes', before.accountedBytes + 100);
    mockFiles.set(stale.uri, 512);
    getInfoAsync.mockClear();
    admitted = await reserveSized(session, { id: 'new' }, 100);
    expect(admitted?.operationId).toBeTruthy();
    expect(getInfoAsync).toHaveBeenCalledTimes(4);
    expect(stale.exists).toBe(false);
    expect(unknown.size).toBe(25);
    expect(mockFiles.get(active.stagingUri)).toBe(50);
    const scheduled = () => listDownloadJobs(session, { skipReady: true });
    expect((await scheduled()).map(job => job.trackId)).not.toContain('completed');
    await markMissing(session, key, 'external');
    expect((await scheduled()).find(job => job.trackId === 'completed')).toMatchObject({ state: 'queued' });
  } finally {
    const { resetTransfer } = require('..');
    await resetTransfer(session, active.jobId, active.operationId);
    if (admitted) await resetTransfer(session, admitted.jobId, admitted.operationId);
    mockFiles.delete(stale.uri);
    mockFiles.delete(unknown.uri);
    await updateSetting('offlineBudgetBytes', settings.offlineBudgetBytes);
  }
});

test('resetting a failed native transfer cannot wake its own ENOSPC retry immediately', async () => {
  const session = await login('enospc', { ...owner, userId: 'enospc' });
  const { jobId, operationId } = await reserveSized(session, { id: 'full' }, 200);
  await saveDownloadSchedule(session, { jobId, state: 'space', attempt: 0, nextAttemptAt: 30_000 });
  const notify = jest.fn();
  const stop = subscribeOfflineIndex(notify);
  try {
    expect(await require('..').resetTransfer(session, jobId, operationId)).toBe(true);
    expect(notify).toHaveBeenCalledWith({
      type: 'budget', session, releasedTrackId: 'full', checkSpace: false,
    });
    expect(await readDownloadJob(session, jobId)).toMatchObject({
      operationId: null, state: 'space', nextAttemptAt: 30_000,
    });
  } finally {
    stop();
  }
});

test('repeated enqueue avoids duplicate job writes and returns only display data to the scheduler', async () => {
  const session = await login('enqueue-dedup', { ...owner, userId: 'enqueue-dedup' });
  const db = await offlineDatabase();
  const write = jest.spyOn(db, 'runSync');
  try {
    const enqueue = dto => queueDownload(session, dto.id, 'playlist:test', dto, { includeSchedule: true });
    const first = await enqueue(track);
    expect(first.schedule).toEqual(await readDownloadJob(session, first.jobId));
    expect(first.schedule.track).not.toHaveProperty('stream_url');
    expect(write).toHaveBeenCalledTimes(1);
    write.mockClear();
    expect(await enqueue({ ...track, stream_url: 'https://private.test/secret' })).toEqual(first);
    expect(await queueDownload(session, track.id, 'playlist:extra', track)).toEqual({ jobId: first.jobId });
    expect(write).not.toHaveBeenCalled();
    const changed = await enqueue({ ...track, title: 'New title' });
    expect(changed.jobId).toBe(first.jobId);
    expect(changed.schedule.track.title).toBe('New title');
    expect(changed.schedule).toEqual(await readDownloadJob(session, first.jobId));
    expect(write).toHaveBeenCalledTimes(1);
  } finally {
    write.mockRestore();
  }
});

test('a clean batch inserts once, skips unchanged jobs and rejects ineligible groups atomically', async () => {
  const { queueMissingDownloads } = require('..');
  const session = await login('batch-queue', { ...owner, userId: 'batch-queue' });
  const db = await offlineDatabase();
  const entry = id => ({ track: { ...track, id }, reason: 'playlist:test' });
  const entries = Array.from({ length: 64 }, (_, i) => entry('entry-' + i));
  const queue = (rows, eligible = () => true) => queueMissingDownloads(session, rows, eligible);
  const write = jest.spyOn(db, 'runSync');
  try {
    expect(await queue([...entries, entry('too-many')])).toBeNull();
    expect(await queue([entry('dup'), entry('dup')])).toBeNull();
    expect(await queue([entry('new'), { ...entry('bad'), reason: 'foreground-favorites' }])).toBeNull();
    let valid = true;
    const pending = queue(entries, () => valid);
    valid = false;
    expect(await pending).toBeNull();
    expect(write).not.toHaveBeenCalled();
    valid = true;
    const jobs = await queue(entries, () => valid);
    expect(jobs.map(job => job.trackId)).toEqual(entries.map(row => row.track.id));
    expect(write).toHaveBeenCalledTimes(1);
    write.mockClear();
    expect(await queue(entries)).toEqual(jobs);
    expect(write).not.toHaveBeenCalled();
    const saved = await readDownloadJob(session, jobs[0].jobId);
    expect(saved.track).not.toHaveProperty('stream_url');
    expect(saved.reason).toBe('playlist:test');
    const next = entry('new');
    expect(await queue([next, { ...entries[0], track: { id: 'entry-0', title: 'changed' } }])).toBeNull();
    for (const state of ['failed', 'cancelled', 'ready']) {
      db.runSync('UPDATE job SET schedule_state=? WHERE id=?', state, jobs[0].jobId);
      expect(await queue([next, entries[0]])).toBeNull();
    }
    db.runSync('INSERT INTO download_exclusion VALUES (?,?,0)', ownerKey(session.owner), 'excluded');
    expect(await queue([next, entry('excluded')])).toBeNull();
    db.runSync('UPDATE activation SET activation_id=?', 'other-activation');
    expect(await queue([next, entry('other')])).toBeNull();
    expect(await queueDownload(session, 'new', 'playlist:test', next.track)).toBeNull();
    db.runSync('UPDATE activation SET activation_id=?', session.activationId);
    expect(await listDownloadJobs(session)).toHaveLength(64);

    db.execSync(`CREATE TEMP TRIGGER block_batch BEFORE INSERT ON job WHEN new.track_id='reject'
       BEGIN SELECT RAISE(ABORT, 'blocked for test'); END`);
    await expect(queue([next, entry('reject')])).rejects.toThrow('blocked for test');
    expect(await listDownloadJobs(session)).toHaveLength(64);
    expect(await queue([next, entries[1]])).toHaveLength(2);
    expect(await listDownloadJobs(session)).toHaveLength(65);
  } finally {
    write.mockRestore();
    db.execSync('DROP TRIGGER IF EXISTS block_batch');
    db.runSync('UPDATE activation SET activation_id=?', session.activationId);
  }
});

test('interrupted batches restore only committed jobs and honor exclusions created while waiting', async () => {
  const { createDownloadScheduler } = require('../downloads/scheduler');
  const index = require('..');
  const session = await login('batch-resume', { ...owner, userId: 'batch-resume' });
  const db = await offlineDatabase();
  const entries = Array.from({ length: 128 }, (_, i) => ({
    track: { id: 'batch-' + i }, reason: 'playlist:test',
  }));
  const group1 = entries.slice(0, 64);
  const group2 = entries.slice(64);
  const dependencies = {
    index, transport: { snapshot: async () => [] },
    getNetworkPolicy: () => ({ connected: false }),
  };
  const first = createDownloadScheduler(dependencies);
  await first.batchMutations(async () => {
    expect(await first.enqueueMissing(session, group1, () => true)).toBe(true);
    const queued = first.enqueueMissing(session, group2, () => true);
    first.stop();
    expect(await queued).toBe(false);
  });
  closeOfflineSession();
  mockReopenDatabase();
  const restored = await login(session.activationId, session.owner, 2);
  const second = createDownloadScheduler(dependencies);
  try {
    await second.sessionChanged();
    const committed = await listDownloadJobs(restored);
    expect(committed).toHaveLength(64);
    expect(committed.every(job => job.state === 'network')).toBe(true);
    await second.batchMutations(async () => {
      expect(await second.enqueueMissing(session, group2, () => true)).toBe(false);
      const enqueue = second.enqueueMissing(restored, group2, () => true);
      db.runSync('INSERT INTO download_exclusion VALUES (?,?,0)', ownerKey(restored.owner), 'batch-77');
      expect(await enqueue).toBe(false);
      expect(await listDownloadJobs(restored)).toEqual(committed);
      expect(await second.enqueue(restored, 'batch-77', 'playlist:test')).toBeNull();
      expect(await second.enqueueMissing(restored, group1, () => true)).toBe(true);
      expect(await second.enqueueMissing(restored, group2.filter(item => item.track.id !== 'batch-77'),
        () => true)).toBe(true);
    });
    await second.wake();
    const all = await listDownloadJobs(restored);
    expect(all).toHaveLength(127);
    expect(all.map(job => job.trackId)).not.toContain('batch-77');
    expect(new Set(all.map(job => job.jobId)).size).toBe(127);
    expect(all.every(job => job.state === 'network')).toBe(true);
  } finally {
    second.stop();
  }
});

test.each([true, false])('first sync reuses waiting jobs, rechecks priority and handles external changes (online=%s)', async online => {
  const { createDownloadScheduler } = require('../downloads/scheduler');
  const session = await login('sync-' + online, { ...owner, userId: 'sync-' + online });
  const db = await offlineDatabase();
  const index = require('..');
  const full = jest.fn(index.listDownloadJobs);
  const changes = jest.fn(index.readDownloadOperations);
  const active = new Map();
  const started = [];
  let priority;
  let connected = online;
  const transport = {
    snapshot: async () => [...active.values()],
    start: async request => {
      expect(active.size).toBeLessThan(2);
      expect(started).not.toContain(request.trackId);
      started.push(request.trackId);
      const ref = { nativeTaskId: started.length, nativeSessionId: 'wifi' };
      active.set(request.operationId, { ...request, ...ref, bytesReceived: 0 });
      return ref;
    },
    discard: async operationId => { active.delete(operationId); },
  };
  const scheduler = createDownloadScheduler({
    index: { ...index, listDownloadJobs: full, readDownloadOperations: changes },
    transport,
    getNetworkPolicy: () => ({ connected, type: 'WIFI' }),
    orderJobs: async (_, jobs) => jobs.sort((a, b) => Number(b.trackId === priority) - Number(a.trackId === priority)),
    resolveTicket: async trackId => ({
      trackId, contentVersion: version, contentLength: 100, delivery: 'direct',
      downloadBinding: 'if-match', usableUntil: Infinity,
      session: { ...session.owner, generation: session.generation },
    }),
  });
  const stop = subscribeOfflineIndex(({ type, mediaKey }) => {
    if (type === 'published') void scheduler.wake({ releasedTrackId: mediaKey.trackId });
  });
  const complete = async () => {
    const [task] = active.values();
    mockFiles.set(task.stagingUri, 100);
    task.receipt = { status: 200, bytes: 100, sha256: version, stagingPath: task.stagingPath };
    await scheduler.wake({ native: true });
    expect(await readMediaKey(session, task.trackId)).toMatchObject({ contentVersion: version });
    expect(active.size).toBe(2);
  };
  try {
    await scheduler.sessionChanged();
    full.mockClear();
    await scheduler.batchMutations(async () => {
      const entries = Array.from({ length: 100 }, (_, i) => ({ track: { id: 'id-' + i }, reason: 'playlist:test' }));
      expect(await scheduler.enqueueMissing(session, entries.slice(0, 64), () => true)).toBe(true);
      expect(await scheduler.enqueueMissing(session, entries.slice(64), () => true)).toBe(true);
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(full).not.toHaveBeenCalled();
    expect(await changes.mock.results[0].value).toEqual([]);
    if (!online) {
      expect(active.size).toBe(0);
      connected = true;
      await scheduler.wake({ checkSpace: true });
      expect(full).toHaveBeenCalledTimes(1);
    }
    expect(started).toEqual(['id-0', 'id-1']);
    full.mockClear();
    changes.mockClear();
    priority = 'id-93';
    await queueDownload(session, priority, 'playlist:test', { id: priority, title: 'Edited' });
    await complete();
    expect(started.at(-1)).toBe(priority);
    const current = [...active.values()].find(task => task.trackId === priority);
    expect((await readDownloadJob(session, current.jobId)).track.title).toBe('Edited');
    await complete();
    expect(started.at(-1)).toBe('id-2');
    expect(full).not.toHaveBeenCalled();
    expect(changes).toHaveBeenCalledTimes(4);
    for (const { value } of changes.mock.results) expect(await value).toHaveLength(2);

    db.runSync('DELETE FROM job WHERE owner=? AND activation_id=? AND track_id=?',
      ownerKey(session.owner), session.activationId, 'id-3');
    await complete();
    expect(full).toHaveBeenCalledTimes(1);
    expect(started.at(-1)).toBe('id-4');
    priority = 'external';
    await queueDownload(session, priority, 'playlist:external', { id: priority });
    await complete();
    expect(full).toHaveBeenCalledTimes(2);
    expect(started.at(-1)).toBe(priority);
    // Replace a different, non-selected job. A count-only check would miss
    // this new high-priority candidate.
    db.runSync('DELETE FROM job WHERE owner=? AND activation_id=? AND track_id=?',
      ownerKey(session.owner), session.activationId, 'id-88');
    priority = 'external-same-count';
    await queueDownload(session, priority, 'playlist:external', { id: priority });
    await complete();
    expect(full).toHaveBeenCalledTimes(3);
    expect(started.at(-1)).toBe(priority);
    expect(await listDownloadJobs(session)).toHaveLength(100);
    expect(await listDownloadJobs(session, { skipReady: true })).toHaveLength(95);

    // A native completion may be durable even if this scheduler never
    // attached it. The full recovery path must process it exactly once.
    const orphan = await reserveSized(session, { id: 'id-89' }, 100, 'playlist:test');
    mockFiles.set(orphan.stagingUri, 100);
    active.set(orphan.operationId, {
      ...orphan, ...session.owner, activationId: session.activationId, trackId: 'id-89',
      contentLength: 100, contentVersion: version, allowCellular: false,
      receipt: { status: 200, bytes: 100, stagingPath: orphan.stagingPath, sha256: version },
    });
    await scheduler.wake({ native: true });
    expect(full).toHaveBeenCalledTimes(4);
    expect(await readMediaKey(session, 'id-89')).toMatchObject({ contentVersion: version });
    expect(active.size).toBe(2);
    expect(started).not.toContain('id-89');
    const cancelled = [...active.values()][0];
    await saveDownloadSchedule(session, {
      jobId: cancelled.jobId, state: 'cancelled', attempt: 0, nextAttemptAt: 0,
    });
    mockFiles.set(cancelled.stagingUri, 100);
    cancelled.receipt = { status: 200, bytes: 100, stagingPath: cancelled.stagingPath, sha256: version };
    await scheduler.wake({ native: true });
    expect(await readMediaKey(session, cancelled.trackId)).toBeNull();
    expect((await readDownloadJob(session, cancelled.jobId)).state).toBe('cancelled');
    expect(active.has(cancelled.operationId)).toBe(false);
    expect(active.size).toBe(2);
  } finally {
    stop();
    scheduler.stop();
    for (const task of active.values()) await index.resetTransfer(session, task.jobId, task.operationId);
  }
});

test.each(['external wake', 'concurrent insert', 'incomplete rows', 'failed edit'])(
  'local batch keeps the authoritative queue after %s', async situation => {
    const index = require('..');
    const { createDownloadScheduler } = require('../downloads/scheduler');
    const session = await login('batch-check', { ...owner, userId: 'batch-check-' + situation });
    const full = jest.fn(index.listDownloadJobs);
    const orderJobs = jest.fn(async (_, jobs) => jobs);
    const scheduler = createDownloadScheduler({
      index: {
        ...index,
        listDownloadJobs: full,
        queueMissingDownloads: async (...args) => {
          const saved = await index.queueMissingDownloads(...args);
          if (situation === 'external wake') void scheduler.wake();
          if (situation === 'concurrent insert')
            await queueDownload(session, 'outside', 'playlist:other', { id: 'outside' });
          if (situation === 'incomplete rows')
            return saved.map(({ jobId, trackId }) => ({ jobId, trackId }));
          return saved;
        },
      },
      transport: { snapshot: async () => [] },
      getNetworkPolicy: () => ({ connected: false }),
      orderJobs,
    });
    try {
      await scheduler.sessionChanged();
      full.mockClear();
      const work = scheduler.batchMutations(async () => {
        const entries = ['z', 'a'].map(id => ({ track: { ...track, id }, reason: 'playlist:test' }));
        expect(await scheduler.enqueueMissing(session, entries, () => true)).toBe(true);
        if (situation === 'failed edit') throw new Error('interrupted after insert');
      });
      if (situation === 'failed edit') await expect(work).rejects.toThrow('interrupted after insert');
      else await work;
      await new Promise(resolve => setImmediate(resolve));
      expect(full).toHaveBeenCalledTimes(1);
      const ids = situation === 'concurrent insert' ? ['z', 'a', 'outside'] : ['z', 'a'];
      expect(orderJobs.mock.lastCall[1].map(job => job.trackId)).toEqual(ids);
      for (const job of orderJobs.mock.lastCall[1]) {
        expect(job.track).not.toHaveProperty('stream_url');
        expect(job.state).toBe('network');
      }
      expect(await listDownloadJobs(session)).toHaveLength(ids.length);
    } finally {
      scheduler.stop();
    }
  },
);

test('the scheduler skips detached cancellations and failures without discarding their journal', async () => {
  const index = require('..');
  const session = await login('dormant-jobs', { ...owner, userId: 'dormant-jobs' });
  const db = await offlineDatabase();
  const user = ownerKey(session.owner);
  const add = (id, schedule, operation = null, state = 'queued') =>
    db.runSync(
      `INSERT INTO job (id,owner,activation_id,track_id,reason,transport,track,schedule_state,operation_id,state)
       VALUES (?,?,?,?,'playlist:test','background',?,?,?,?)`,
      id, user, session.activationId, id, JSON.stringify({ id }), schedule, operation, state,
    );
  db.withTransactionSync(() => {
    for (let i = 0; i < 512; i++) add('idle-' + i, i % 2 ? 'cancelled' : 'failed');
    add('new', 'queued');
    add('offline', 'network');
    add('delay', 'retry');
    add('blocked', 'space');
    add('attached', 'transferring', 'op1', 'transferring');
    add('late', 'cancelled', 'op2', 'transferring');
    add('unfinished', 'failed', 'op3', 'verifying');
  });
  const scheduled = () => listDownloadJobs(session, { skipReady: true, deferIdleTracks: true });
  const operations = () => index.readDownloadOperations(session, 7);
  const ids = rows => rows.map(row => row.trackId).sort();
  expect(await listDownloadJobs(session)).toHaveLength(519);
  expect(await listDownloadJobs(session, { skipReady: true })).toHaveLength(519);
  const rows = await scheduled();
  expect(rows).toHaveLength(519);
  expect(ids(rows.filter(row => row.track))).toEqual(['attached', 'blocked', 'delay', 'late', 'new', 'offline', 'unfinished']);
  expect(ids(await operations())).toEqual(['attached', 'blocked', 'delay', 'late', 'unfinished']);
  expect(await readDownloadJob(session, 'idle-1')).toMatchObject({ state: 'cancelled' });
  await saveDownloadSchedule(session, {
    jobId: 'idle-1', state: 'queued', attempt: 0, nextAttemptAt: 0,
  });
  expect(await operations()).toBeNull();
  expect((await scheduled()).filter(row => row.track)).toHaveLength(8);
  db.runSync("UPDATE job SET track='{' WHERE id='idle-2'");
  await expect(scheduled()).rejects.toThrow();
});

test('Wave status reads just the scheduler states for upcoming tracks', async () => {
  const session = await login('wave-states', { ...owner, userId: 'wave-states' });
  const upcoming = { id: 'next', duration: 110 };
  await saveWaveQueue(session, { current: { id: 'current' }, future: [upcoming], history: [] });
  const other = { id: 'unrelated', title: 'Do not parse' };
  const background = await queueDownload(session, upcoming.id, 'wave:reserve', upcoming);
  const unrelated = await queueDownload(session, other.id, 'playlist:test', other);
  const schedule = (jobId, state) => saveDownloadSchedule(session, {
    jobId, state, attempt: 0, nextAttemptAt: 0,
  });
  await schedule(unrelated.jobId, 'space');
  const parse = jest.spyOn(JSON, 'parse');
  try {
    for (const [state, pauseReason] of [['network', 'network'], ['retry', 'retry'], ['space', 'space'], ['queued', null]]) {
      await schedule(background.jobId, state);
      expect(await readOfflineWaveStatus(session, {})).toMatchObject({ pauseReason, upcomingCount: 1 });
    }
    expect(parse).not.toHaveBeenCalledWith(JSON.stringify(other));
  } finally {
    parse.mockRestore();
  }
});

test('the short Wave selection preserves turns and the exact launch prefix even for a reserve at the tail', async () => {
  const { createWaveJobOrder } = require('../wave');
  const session = await login('wave-prefix', { ...owner, userId: 'wave-prefix' });
  const wave = ['next', 'second', 'far', 'later'].map(id => ({ id, duration: 80 }));
  await saveWaveQueue(session, { current: { id: 'playing' }, future: wave, history: [] });
  for (const track of wave) await setRetentionReason(session, track, WAVE_REASON, true);
  const queued = (trackId, reason = 'wave:reserve', nextAttemptAt = 0) =>
    ({ jobId: 'job-' + trackId, trackId, reason, nextAttemptAt });
  const shared = { id: 'both' };
  await setRetentionReason(session, shared, { kind: 'playlist', collectionId: 'both' }, true);
  const library = Array.from({ length: 512 }, (_, i) => queued('song-' + i, 'favorites'));
  const all = [
    queued('stale'), queued('not-due', 'favorites', 999), queued(shared.id),
    ...library, ...wave.slice().reverse().map(track => queued(track.id)),
  ];
  const byTrack = new Map(all.map(job => [job.trackId, job]));
  const full = createWaveJobOrder();
  const limited = createWaveJobOrder();
  let visited = 0;
  const entries = byTrack.values.bind(byTrack);
  byTrack.values = function* () {
    for (const job of entries()) {
      visited++;
      yield job;
    }
  };
  for (let turn = 0; turn < 12; turn++) {
    const limit = turn % 2 ? 2 : 3;
    const busy = new Set(turn > 5 ? ['job-next', 'job-second'] : ['job-song-1']);
    const expected = await full(session, all.filter(job => !busy.has(job.jobId)), 1);
    const actual = await limited.forSlots(session, byTrack, busy, 1, limit);
    expect(actual.slice(0, limit)).toEqual(expected.slice(0, limit));
    if (turn === 8)
      await saveWaveQueue(session, { current: { id: 'playing' }, future: wave.slice().reverse(), history: [] });
  }
  expect(visited).toBeLessThan(90);
});

test('retry restores the original place and metadata of a dormant background download', async () => {
  const index = require('..');
  const { createDownloadScheduler } = require('../downloads/scheduler');
  const { createWaveJobOrder } = require('../wave');
  const session = await login('same-place', { ...owner, userId: 'same-place' });
  const initial = ['a', 'b', 'c', 'd'].map(id => ({ id, title: 'Saved ' + id }));
  const queued = [];
  for (const track of initial) queued.push(await queueDownload(session, track.id, 'favorites', track));
  await saveDownloadSchedule(session, { jobId: queued[1].jobId, state: 'cancelled', attempt: 0, nextAttemptAt: 0 });
  let connected = false;
  const active = new Map();
  const starts = [];
  const scheduler = createDownloadScheduler({
    index,
    orderJobs: createWaveJobOrder(),
    transport: {
      snapshot: async () => [...active.values()],
      start: async request => {
        starts.push(request.trackId);
        const ref = { nativeTaskId: starts.length, nativeSessionId: 'wifi' };
        active.set(request.operationId, { ...request, ...ref, bytesReceived: 0 });
        return ref;
      },
      discard: async op => active.delete(op),
    },
    getNetworkPolicy: () => ({ connected, type: 'WIFI' }),
    resolveTicket: async trackId => ({
      trackId, contentVersion: version, contentLength: 100, delivery: 'direct',
      downloadBinding: 'if-match', usableUntil: Infinity,
      session: { ...session.owner, generation: session.generation },
    }),
  });
  try {
    await scheduler.sessionChanged();
    expect((await readDownloadJob(session, queued[1].jobId)).state).toBe('cancelled');
    expect(await scheduler.enqueue(session, 'b', 'favorites')).toEqual(queued[1]);
    await scheduler.wake();
    connected = true;
    await scheduler.wake({ checkSpace: true });
    expect(starts).toEqual(['a', 'b']);
    expect((await readDownloadJob(session, queued[1].jobId)).track).toEqual(initial[1]);
  } finally {
    scheduler.stop();
    for (const task of active.values()) await index.resetTransfer(session, task.jobId, task.operationId);
  }
});

test.each(['blocked', 'Wi-Fi restored', 'cancelled', 'activation changed'])(
  'network waiting batches keep per-track notifications and recheck policy (%s)', async situation => {
    const index = require('..');
    const { createDownloadScheduler } = require('../downloads/scheduler');
    const session = await login('wifi-' + situation, { ...owner, userId: 'wifi-' + situation });
    const db = await offlineDatabase();
    const ids = Array.from({ length: 130 }, (_, i) => situation + '-wait-' + String(i).padStart(3, '0'));
    const add = (owner, activation, id, jobId) => db.runSync(
      `INSERT INTO job(id,owner,activation_id,track_id,transport,reason)
       VALUES (?,?,?,?,'background','favorites')`,
      jobId, owner, activation, id,
    );
    db.withTransactionSync(() => {
      for (const id of ids) add(ownerKey(session.owner), session.activationId, id, id);
      add('foreign', session.activationId, ids[0], 'foreign-' + situation);
      add(ownerKey(session.owner), 'another', ids[0], 'previous-' + situation);
    });
    const resolveTicket = jest.fn(async trackId => ({
      trackId, contentVersion: version, contentLength: 100, delivery: 'direct',
      downloadBinding: 'if-match', usableUntil: Infinity,
      session: { ...session.owner, generation: session.generation },
    }));
    let connected = false;
    const paused = [];
    const pauseQueuedDownloads = jest.fn(async (...args) => {
      if (paused.length === 64) {
        if (situation === 'Wi-Fi restored') connected = true;
        if (situation === 'activation changed') db.runSync("UPDATE activation SET activation_id='next'");
        if (situation === 'cancelled')
          await saveDownloadSchedule(session, { jobId: ids[65], state: 'cancelled', attempt: 0, nextAttemptAt: 0 });
      }
      return index.pauseQueuedDownloads(...args);
    });
    const active = new Map();
    const scheduler = createDownloadScheduler({
      index: { ...index, pauseQueuedDownloads },
      transport: {
        snapshot: async () => [...active.values()],
        start: async request => {
          const ref = { nativeTaskId: active.size + 1, nativeSessionId: 'wifi' };
          active.set(request.operationId, { ...request, ...ref, bytesReceived: 0 });
          return ref;
        },
        discard: async op => active.delete(op),
      },
      orderJobs: async (_, jobs) => jobs.sort((a, b) => b.trackId.localeCompare(a.trackId)),
      getNetworkPolicy: () => ({ connected: true, type: connected ? 'WIFI' : 'CELLULAR' }),
      resolveTicket,
      onState: ({ trackId, state }) => {
        if (state === 'network') paused.push(trackId);
      },
    });
    try {
      await scheduler.sessionChanged();
      const expected = ids.slice().reverse();
      if (situation === 'Wi-Fi restored' || situation === 'activation changed') expected.length = 64;
      if (situation === 'cancelled') {
        expected.splice(expected.indexOf(ids[65]), 1);
        expect((await readDownloadJob(session, ids[65])).state).toBe('cancelled');
      }
      expect(paused).toEqual(expected);
      expect(pauseQueuedDownloads).toHaveBeenCalledTimes(situation === 'Wi-Fi restored' ? 2 : 3);
      expect(active.size).toBe(situation === 'Wi-Fi restored' ? 2 : 0);
      expect(resolveTicket).toHaveBeenCalledTimes(active.size);
      expect(db.getFirstSync(
        "SELECT count(*) AS n FROM job WHERE id IN (?,?) AND schedule_state='queued'",
        'foreign-' + situation, 'previous-' + situation,
      ).n).toBe(2);
    } finally {
      scheduler.stop();
      db.runSync('UPDATE activation SET activation_id=?', session.activationId);
      for (const task of active.values()) await index.resetTransfer(session, task.jobId, task.operationId);
    }
  },
);

test('a Wave restore defers only healthy waiting tracks and reads the newest metadata at admission', async () => {
  const index = require('..');
  const { createDownloadScheduler } = require('../downloads/scheduler');
  const { createWaveJobOrder } = require('../wave');
  const session = await login('lazy-wave', { ...owner, userId: 'lazy-wave' });
  const db = await offlineDatabase();
  const add = async (id, state) => {
    const { jobId } = await queueDownload(session, id, 'favorites', { id, title: 'Saved ' + id });
    if (state !== 'queued')
      await saveDownloadSchedule(session, { jobId, state, attempt: 0, nextAttemptAt: 0 });
    return jobId;
  };
  const first = await add('a', 'queued');
  const second = await add('b', 'network');
  await add('c', 'queued');
  const retry = await add('d', 'retry');
  const pause = await add('e', 'space');
  const inactive = await add('f', 'cancelled');
  const parsed = jest.fn(json => JSON.parse(json));
  const order = createWaveJobOrder();
  const all = await listDownloadJobs(session, { skipReady: true, deferIdleTracks: true });
  const rows = await listDownloadJobs(session, {
    skipReady: true, deferIdleTracks: true, deferWaitingTracks: true, parseScheduledTrack: parsed,
  });
  expect(rows).toEqual(all.map(j => ['queued', 'network'].includes(j.state) ? { ...j, track: null } : j));
  expect(parsed.mock.calls.map(([, id]) => id).sort()).toEqual([retry, pause].sort());
  expect(all.filter(j => j.track).map(j => j.track.id).sort()).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(await readDownloadJob(session, inactive)).toMatchObject({ track: { title: 'Saved f' } });
  const starts = [];
  const active = new Map();
  const admit = jest.fn(index.reserveTransfer);
  const read = jest.fn(index.readDownloadJob);
  const scheduler = createDownloadScheduler({
    index: { ...index, readDownloadJob: read, reserveTransfer: admit },
    orderJobs: order,
    transport: {
      snapshot: async () => {
        if (!starts.length)
          db.runSync('UPDATE job SET track=? WHERE id=?', JSON.stringify({ id: 'a', title: 'Edited 🎧' }), first);
        return [...active.values()];
      },
      start: async request => {
        starts.push(request.trackId);
        const ref = { nativeTaskId: starts.length, nativeSessionId: 'wifi' };
        active.set(request.operationId, { ...request, ...ref, bytesReceived: 0 });
        return ref;
      },
      discard: async op => active.delete(op),
    },
    getNetworkPolicy: () => ({ connected: true, type: 'WIFI' }),
    resolveTicket: async trackId => ({
      trackId, contentVersion: version, contentLength: 120, delivery: 'direct',
      downloadBinding: 'if-match', session: { ...session.owner, generation: session.generation },
      uri: 'https://example.test/audio', usableUntil: Infinity,
    }),
  });
  try {
    await scheduler.wake({ checkSpace: true });
    expect(starts).toEqual(['a', 'b']);
    expect(read.mock.calls.map(([, id]) => id)).toEqual([first, second]);
    expect(admit.mock.calls.map(([, , info]) => info.track.title)).toEqual(['Edited 🎧', 'Saved b']);
  } finally {
    scheduler.stop();
  }
});

test('deferring a healthy queue does not mask damaged waiting entries', async () => {
  const session = await login('broken-wave', { ...owner, userId: 'broken-wave' });
  const db = await offlineDatabase();
  const { jobId } = await queueDownload(session, 'bad', 'favorites', { id: 'bad' });
  for (const state of ['queued', 'network']) {
    db.runSync('UPDATE job SET track=?, schedule_state=? WHERE id=?', '{"id":', state, jobId);
    await expect(listDownloadJobs(session, {
      skipReady: true, deferIdleTracks: true, deferWaitingTracks: true,
    })).rejects.toThrow(SyntaxError);
  }
});

test('the SQLite column reader preserves job fields and finalizes statements on parse errors', async () => {
  const session = await login('raw-wave', { ...owner, userId: 'raw-wave' });
  const db = await offlineDatabase();
  for (const id of ['a', 'b', 'c'])
    await queueDownload(session, id, 'playlist:1', { id, title: 'Title ' + id });
  db.runSync(
    "UPDATE job SET attempt=3, next_attempt_at=52, handled_operation='previous', schedule_state='retry' WHERE owner=? AND track_id='b'",
    ownerKey(session.owner),
  );
  db.runSync(
    "UPDATE job SET operation_id='active', state='transferring', schedule_state='transferring' WHERE owner=? AND track_id='c'",
    ownerKey(session.owner),
  );
  const options = { skipReady: true, deferIdleTracks: true, deferWaitingTracks: true };
  const expected = await listDownloadJobs(session, options);
  const finalizeSync = jest.fn();
  const prepare = jest.spyOn(db, 'prepareSync').mockImplementation(sql => ({
    executeForRawResultSync: (...params) => ({
      getAllSync: () => db.getAllSync(sql, ...params).map(row => Object.values(row)),
    }),
    finalizeSync,
  }));
  try {
    expect(await listDownloadJobs(session, options)).toEqual(expected);
    expect(finalizeSync).toHaveBeenCalledTimes(1);
    db.runSync("UPDATE job SET track='{' WHERE owner=? AND track_id='a'", ownerKey(session.owner));
    await expect(listDownloadJobs(session, options)).rejects.toThrow(SyntaxError);
    expect(finalizeSync).toHaveBeenCalledTimes(2);
  } finally {
    prepare.mockRestore();
  }
});

test.each(['binary', 'string', 'missing decoder', 'duplicate'])(
  'a foreground 304 reuses only an exact private projection and repairs SQLite (%s)',
  async mode => {
    const session = await login('resume-' + mode, { ...owner, userId: 'resume-' + mode });
    const db = await offlineDatabase();
    const key = ownerKey(session.owner);
    const runtime = require('../outbox/runtime');
    const utils = process.getBuiltinModule('node:util');
    const { TextEncoder, TextDecoder } = globalThis;
    globalThis.TextEncoder = mode === 'string' ? undefined : utils.TextEncoder;
    globalThis.TextDecoder = mode === 'missing decoder' ? undefined : utils.TextDecoder;
    const tracks = Array.from({ length: 310 }, (_, i) => ({
      ...track, id: 'test-' + i, title: 'Проверка 🎵\u0000, [ ] " ' + i + ' e\u0301'.repeat(i % 9 + 17),
    }));
    if (mode === 'duplicate') tracks.push({ ...tracks[0], title: 'last occurrence' });
    let bodyKey = {};
    const app = jest.spyOn(AppState, 'addEventListener').mockClear().mockReturnValue({ remove() {} });
    const load = jest.spyOn(require('../../shared/api/conditionalJson'), 'fetchOutboxFavorites')
      .mockImplementation(async () => ({ key: bodyKey, tracks: tracks.map(t => ({ ...t })), isCurrent: () => true }));
    const api = jest.spyOn(require('../../shared/api/api'), 'authFetch')
      .mockResolvedValue({ ok: true, json: async () => [] });
    const prepare = jest.spyOn(require('../collectionSnapshot'), 'prepareCollection');
    const stop = runtime.startOutboxSync();
    const refresh = async () => {
      app.mock.calls[0][1]('active');
      return runtime.waitForOutboxDrain(session);
    };
    try {
      const first = await runtime.waitForOutboxDrain(session);
      const expected = new Map(first.savedSnapshot.byId);
      expect(expected.size).toBe(310);
      expect(prepare).toHaveBeenCalledTimes(1);
      first.favorites[0].title = 'consumer edit';
      first.savedSnapshot.byId.clear();
      first.savedSnapshot.snapshot.fill?.(0);
      db.runSync("UPDATE collection SET tracks='[]' WHERE owner=?", key);
      db.runSync("UPDATE outbox_rating_snapshot SET favorites='[]' WHERE owner=?", key);
      prepare.mockClear();
      const second = await refresh();
      expect(prepare).toHaveBeenCalledTimes(['duplicate', 'missing decoder'].includes(mode) ? 1 : 0);
      expect(second.unchangedPlayback).toBe(false);
      expect(second.savedSnapshot.updatedAt).toBeGreaterThan(first.savedSnapshot.updatedAt);
      expect(second.savedSnapshot.byId).toEqual(expected);
      expect(second.favorites).toEqual(tracks);
      const saved = await readCollection(session, FAVORITES_COLLECTION);
      expect(saved.tracks.map(t => t.title)).toEqual(tracks.map(t => t.title));
      expect(JSON.stringify(saved)).not.toContain('private');
      expect(JSON.parse(db.getFirstSync('SELECT favorites FROM outbox_rating_snapshot WHERE owner=?', key).favorites))
        .toEqual(tracks.map(t => t.id));
      second.savedSnapshot.byId.clear();
      second.savedSnapshot.snapshot.fill?.(0);
      expect((await refresh()).savedSnapshot.byId).toEqual(expected);
      bodyKey = {};
      tracks[1].title = 'Updated';
      prepare.mockClear();
      expect(JSON.parse((await refresh()).savedSnapshot.byId.get('test-1')).title).toBe('Updated');
      expect(prepare).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      prepare.mockRestore();
      api.mockRestore();
      app.mockRestore();
      load.mockRestore();
      globalThis.TextEncoder = TextEncoder;
      globalThis.TextDecoder = TextDecoder;
    }
  },
);

test('cover names follow the owner and the file still reflects every change', () => {
  const { createHash } = process.getBuiltinModule('node:crypto');
  const { offlineCoverFile } = require('../artworkFiles');
  const hash = jest.spyOn(require('@noble/hashes/sha2.js'), 'sha256');
  const profile = Object.freeze({ origin: 'https://library.test', userId: '1' });
  const trackId = 'Artist 🎵 / 42';
  const expected = account => {
    const key = JSON.stringify([account.origin, account.userId, trackId]);
    return Paths.document + '/puuk-offline/covers/' + createHash('sha256').update(key).digest('hex') + '.jpg';
  };
  try {
    const file = offlineCoverFile(profile, trackId);
    expect(file.uri).toBe(expected(profile));
    file.create();
    const next = offlineCoverFile(profile, trackId);
    expect(next).not.toBe(file);
    expect(next.exists).toBe(true);
    file.delete();
    expect(offlineCoverFile(profile, trackId).exists).toBe(false);
    expect(hash).toHaveBeenCalledTimes(1);
    for (const account of [{ ...profile, origin: 'https://other.test' }, { ...profile, userId: '2' }]) {
      expect(offlineCoverFile(Object.freeze(account), trackId).uri).toBe(expected(account));
    }
    expect(offlineCoverFile(profile, trackId).uri).toBe(expected(profile));
    expect(hash).toHaveBeenCalledTimes(3);
    // A second pass only hashes the tail beyond the per-session bound.
    for (let i = 1; i <= 2050; i++) offlineCoverFile(profile, String(i));
    hash.mockClear();
    for (let i = 1; i <= 2050; i++) offlineCoverFile(profile, String(i));
    expect(hash).toHaveBeenCalledTimes(3);
    const mutable = { ...profile };
    expect(offlineCoverFile(mutable, trackId).uri).toBe(expected(mutable));
    mutable.userId = '3';
    expect(offlineCoverFile(mutable, trackId).uri).toBe(expected(mutable));
  } finally {
    hash.mockRestore();
  }
});

test('a private cover reader rechecks the filesystem even if a writer moves the original', () => {
  const { availableCoverUri, offlineCoverFile } = require('../artworkFiles');
  const owner = Object.freeze({ origin: 'https://reader.test', userId: '1' });
  const other = Object.freeze({ ...owner, userId: '2' });
  const read = () => availableCoverUri(owner, 'a');
  const writer = offlineCoverFile(owner, 'a');
  const path = writer.uri;
  const previous = mockFileCreations;
  expect(read()).toBeNull();
  writer.create();
  expect(read()).toBeNull();
  writer.writeSync(new Uint8Array([1, 2]));
  expect(read()).toBe(path);
  expect(mockFileCreations - previous).toBe(1);
  expect(availableCoverUri(other, 'a')).toBeNull();
  writer.moveSync(offlineCoverFile(owner, 'b'));
  expect(read()).toBeNull();
  expect(availableCoverUri(owner, 'b')).toBe(writer.uri);
  const restored = offlineCoverFile(owner, 'a');
  restored.writeSync(new Uint8Array([3]));
  expect(read()).toBe(path);
  restored.delete();
  expect(read()).toBeNull();
  writer.delete();
});

test('automatic cover checks accept only a fresh native hit for this owner and fall back on uncertainty', () => {
  const { createCoverCheck, offlineCoverFile } = require('../artworkFiles');
  const profile = Object.freeze({ origin: 'https://cover.test', userId: 'batch' });
  const second = Object.freeze({ ...profile, userId: 'another' });
  const id = '81b947ab-8313-416c-8cdb-14528b303043';
  const writer = offlineCoverFile(profile, id);
  const other = offlineCoverFile(second, id);
  const native = jest.fn(name => name === writer.name && mockFiles.get(writer.uri) > 0);
  mockHasOfflineCover = native;
  try {
    const hasCover = createCoverCheck();
    writer.writeSync(new Uint8Array([1, 2]));
    const before = mockFileCreations;
    expect(hasCover(profile, id)).toBe(true);
    expect(mockFileCreations).toBe(before);
    expect(hasCover(second, id)).toBe(false);
    expect(native.mock.calls).toEqual([[writer.name], [other.name]]);
    writer.delete();
    expect(hasCover(profile, id)).toBe(false);
    writer.create();
    expect(hasCover(profile, id)).toBe(false);
    native.mockReturnValueOnce(1);
    expect(hasCover(profile, id)).toBe(false);
    writer.writeSync(new Uint8Array([1]));
    native.mockReturnValueOnce(false);
    expect(hasCover(profile, id)).toBe(true);
    native.mockImplementationOnce(() => { throw new Error('unavailable'); });
    expect(hasCover(profile, id)).toBe(true);
    expect(native).toHaveBeenCalledTimes(7);
    mockHasOfflineCover = undefined;
    const fallback = createCoverCheck();
    expect(fallback(profile, id)).toBe(true);
    writer.delete();
    expect(fallback(profile, id)).toBe(false);
  } finally {
    mockHasOfflineCover = undefined;
    writer.delete();
  }
});

test('only a successful offline root lookup is reused within one runtime', () => {
  for (const root of ['file:///first', 'file:///second']) {
    jest.isolateModules(() => {
      const fs = require('expo-file-system');
      const read = jest.fn().mockImplementationOnce(() => { throw new Error('unavailable'); })
        .mockReturnValue(root);
      Object.defineProperty(fs.Paths, 'document', { configurable: true, get: read });
      const storage = require('../storage');
      expect(read).not.toHaveBeenCalled();
      expect(storage.getOfflineRootUri).toThrow('unavailable');
      expect(storage.getOfflineRootUri()).toBe(root + '/puuk-offline');
      expect(storage.offlineFile('media/abc.mp3').uri).toBe(root + '/puuk-offline/media/abc.mp3');
      expect(read).toHaveBeenCalledTimes(2);
    });
  }
});

test('reused session references still expire and reject a different profile or generation', async () => {
  const { isOfflineSessionCurrent } = require('../session');
  const session = await login('validity');
  expect(isOfflineSessionCurrent(session)).toBe(true);
  expect(isOfflineSessionCurrent({ ...session, owner: { ...session.owner } })).toBe(true);
  expect(isOfflineSessionCurrent({ ...session, generation: 2 })).toBe(false);
  expect(isOfflineSessionCurrent({ ...session, activationId: 'later' })).toBe(false);
  expect(isOfflineSessionCurrent({ ...session, owner: { ...session.owner, userId: '2' } })).toBe(false);
  const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
  try {
    expect(isOfflineSessionCurrent(session)).toBe(false);
    expect(isOfflineSessionCurrent(null)).toBe(false);
  } finally {
    now.mockRestore();
  }
});

test.each(['fetch', 'body'])('the lyrics deadline includes a stalled %s', async stage => {
  const api = require('../../shared/api/api');
  const network = require('../../utils/networkPolicy');
  const online = jest.spyOn(network, 'getCurrentNetworkPolicy').mockReturnValue({ isConnected: true });
  const stalled = () => new Promise(() => {});
  const fetch = jest.spyOn(api, 'authFetch').mockImplementation(async () =>
    stage === 'fetch' ? stalled() : { ok: true, json: stalled });
  jest.useFakeTimers();
  try {
    const result = readSelectedLyrics(null, 'deadline-' + stage, version);
    await jest.advanceTimersByTimeAsync(9999);
    const { signal, timeout } = fetch.mock.lastCall[1];
    expect(timeout).toBe(0);
    expect(signal.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ state: 'unknown' });
    expect(signal.aborted).toBe(true);
  } finally {
    jest.useRealTimers();
    fetch.mockRestore();
    online.mockRestore();
  }
});
