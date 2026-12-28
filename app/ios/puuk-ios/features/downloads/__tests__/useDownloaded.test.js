import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import useDownloaded from '../useDownloaded';
let mockSession = { activationId: 'a' },
  mockListener,
  mockStatus = 'available';
let mockAppActive = true;
jest.mock('../../../hooks/useAppActive', () => () => mockAppActive);
jest.mock('../../../offline/playableFiles', () => ({ recheckPlayableFiles: jest.fn() }));
jest.mock('../../../shared/api/api', () => ({ SERVER_URL: 'https://puuk.app' }));
jest.mock('../../../offline', () => ({
  excludedDownloads: jest.fn(async () => new Set()),
  FAVORITES_COLLECTION: { kind: 'favorites', collectionId: 'favorites' },
  LAST_PLAYED_COLLECTION: { kind: 'internal', collectionId: 'last-played' },
  getOfflineSession: () => mockSession,
  isOfflineSessionCurrent: (s) => s === mockSession,
  readCollection: jest.fn(async () => ({ title: 'Private', tracks: [] })),
  watchPlayableFiles: jest.fn(session => {
    let active = true;
    return {
      dirty: new Set(),
      current: () => active && session === mockSession,
      close: jest.fn(() => { active = false; }),
    };
  }),
}));
jest.mock('../../../offline/collections', () => ({
  listSavedCollections: jest.fn(async () => []),
  collectionProgress: jest.fn(async () => ({ ready: 0, total: 0, tracks: [] })),
}));
jest.mock('../../../offline/collections/runtime', () => ({
  overlayFavorites: jest.fn(tracks => tracks),
}));
jest.mock('../../../offline/outbox/runtime', () => ({
  getRatingOverlay: jest.fn(async () => []),
}));
jest.mock('../../../offline/downloads/runtime', () => ({
  getBackgroundDownloadStatus: () => mockStatus,
}));
jest.mock('../../../offline/availability', () => ({
  readStorageBudget: jest.fn(async () => ({})),
  readOfflineWaveStatus: jest.fn(async () => ({})),
  subscribeOfflineAvailability: (cb) => { mockListener = cb; return () => {}; },
}));
function Probe({ enabled = true, includeStorageStatus = true, render }) {
  const data = useDownloaded(enabled, { includeStorageStatus });
  if (render) return render(data);
  return (
    <>
      {data
        ? `${data.collections[0]?.title}:${data.downloadStatus}`
        : 'Unavailable'}
    </>
  );
}
test('distinguishes an opening library from a failed scan and a missing session', async () => {
  const { listSavedCollections } = require('../../../offline/collections');
  let reject;
  listSavedCollections.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
  const render = jest.fn(() => null);
  let tree;
  await act(async () => { tree = TestRenderer.create(<Probe render={render} />); });
  expect(render.mock.calls.map(([value]) => value)).toEqual([undefined]);
  await act(async () => reject(new Error('Unavailable')));
  expect(render).toHaveBeenLastCalledWith(null);
  act(() => tree.unmount());

  mockSession = null;
  await act(async () => { tree = TestRenderer.create(<Probe render={render} />); });
  expect(render).toHaveBeenLastCalledWith(null);
  act(() => tree.unmount());
  mockSession = { activationId: 'a' };
});

test('normalizes snapshot artwork once and keeps download progress aligned', async () => {
  const { readCollection } = require('../../../offline');
  const { collectionProgress } = require('../../../offline/collections');
  readCollection.mockResolvedValueOnce({ tracks: [
    { track_id: 0 }, { title: 'No ID' }, { id: 'a/b' }, { id: 2, coverArt: 'file:///custom.jpg' },
  ] });
  collectionProgress.mockImplementationOnce(async (_, ids) => ({
    tracks: ids.map(trackId => ({ trackId, state: 'ready' })),
  }));
  const render = jest.fn(() => null);
  let tree;
  await act(async () => { tree = TestRenderer.create(<Probe render={render} />); });
  const [collection] = render.mock.lastCall[0].collections;
  expect(collection.tracks.map(track => track.coverArt)).toEqual([
    'https://puuk.app/api/cover/0', 'https://puuk.app/api/cover/a%2Fb', 'file:///custom.jpg',
  ]);
  expect(collection.progress.tracks.map(entry => entry.trackId)).toEqual(['0', 'a/b', '2']);
  act(() => tree.unmount());
});

test('clears previous owner data when mockSession closes', async () => {
  let tree;
  await act(async () => {
    tree = TestRenderer.create(<Probe />);
  });
  expect(tree.toJSON()).toBe('Private:available');
  await act(async () => {
    mockStatus = 'unsupported';
    mockListener();
  });
  expect(tree.toJSON()).toBe('Private:unsupported');
  await act(async () => {
    mockSession = null;
    mockListener({ type: 'closed' });
  });
  expect(tree.toJSON()).toBe('Unavailable');
});

test('a burst of download events shares a scan and a hidden screen stops refreshing', async () => {
  const { listSavedCollections } = require('../../../offline/collections');
  mockSession = { activationId: 'b' };
  listSavedCollections.mockClear();
  let finish;
  listSavedCollections.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  let tree;
  await act(async () => { tree = TestRenderer.create(<Probe />); });
  const refresh = mockListener;
  await act(async () => { for (let i = 0; i < 20; i++) refresh(); });
  expect(listSavedCollections).toHaveBeenCalledTimes(1);
  await act(async () => { finish([]); });
  expect(listSavedCollections).toHaveBeenCalledTimes(2);
  await act(async () => { tree.update(<Probe enabled={false} />); refresh(); });
  const calls = listSavedCollections.mock.calls.length;
  await act(async () => { refresh(); });
  expect(listSavedCollections).toHaveBeenCalledTimes(calls);
  await act(async () => { tree.update(<Probe />); });
  expect(listSavedCollections).toHaveBeenCalledTimes(calls + 1);
  await act(async () => tree.unmount());
});

test('library collections load without a disk inventory or wave scan', async () => {
  const { readStorageBudget, readOfflineWaveStatus } = require('../../../offline/availability');
  jest.clearAllMocks();
  mockSession = { activationId: 'library' };
  let tree;
  await act(async () => { tree = TestRenderer.create(<Probe includeStorageStatus={false} />); });
  expect(tree.toJSON()).toContain('Private:');
  expect(readStorageBudget).not.toHaveBeenCalled();
  expect(readOfflineWaveStatus).not.toHaveBeenCalled();
  await act(async () => { tree.update(<Probe />); });
  expect(readStorageBudget).toHaveBeenCalledWith(mockSession, { trackProgress: true });
  expect(readOfflineWaveStatus).toHaveBeenCalledWith(mockSession, {});
  await act(async () => tree.unmount());
});

test('byte events update only the visible storage counter, including during initial load', async () => {
  const { listSavedCollections, collectionProgress } = require('../../../offline/collections');
  const { readCollection } = require('../../../offline');
  const { readStorageBudget, readOfflineWaveStatus } = require('../../../offline/availability');
  jest.clearAllMocks();
  mockSession = { activationId: 'bytes' };
  let resolveBudget;
  readStorageBudget.mockImplementationOnce(() => new Promise(resolve => { resolveBudget = resolve; }));
  let tree;
  const render = data => String(data?.usedBytes);
  await act(async () => { tree = TestRenderer.create(<Probe render={render} />); });
  let bytes = 10;
  await act(async () => {
    mockListener({ type: 'transfer-progress' });
    resolveBudget({ usedBytes: 0, readProgressUsedBytes: () => bytes });
  });
  expect(tree.toJSON()).toBe('10');
  await act(async () => { bytes = 20; mockListener({ type: 'transfer-progress' }); });
  expect(tree.toJSON()).toBe('20');
  expect(readStorageBudget).toHaveBeenCalledTimes(1);
  expect(readOfflineWaveStatus).toHaveBeenCalledTimes(1);
  expect(listSavedCollections).toHaveBeenCalledTimes(1);
  expect(readCollection).toHaveBeenCalledTimes(1);
  await act(async () => { tree.update(<Probe includeStorageStatus={false} />); });
  jest.clearAllMocks();
  await act(async () => {
    mockListener({ type: 'transfer-progress' });
    mockListener({ key: 'accentColor' });
  });
  for (const read of [listSavedCollections, readCollection, collectionProgress, readStorageBudget, readOfflineWaveStatus]) {
    expect(read).not.toHaveBeenCalled();
  }
  await act(async () => tree.unmount());
});

test('one track updates every occurrence, including removal and undo, without reloading collections', async () => {
  const { listSavedCollections, collectionProgress } = require('../../../offline/collections');
  const { excludedDownloads, readCollection } = require('../../../offline');
  mockSession = { activationId: 'shared' };
  const ready = new Set();
  const excluded = new Set();
  excludedDownloads.mockImplementation(async () => new Set(excluded));
  listSavedCollections.mockResolvedValue([{ kind: 'playlist', collectionId: 'road' }]);
  readCollection.mockImplementation(async (_, key) => ({
    tracks: (key.kind === 'favorites' ? ['a', 'b'] : ['c', 'a', 'a']).map(id => ({ id })),
  }));
  collectionProgress.mockImplementation(async (_, ids) => ({
    tracks: ids.map(trackId => ({ trackId, state: ready.has(trackId) ? 'ready' : 'queued' })),
  }));
  const render = data => data?.collections.map(({ progress }) => progress.ready + '/' + progress.total).join(',') || '';
  let tree;
  await act(async () => { tree = TestRenderer.create(<Probe render={render} includeStorageStatus={false} />); });
  expect(tree.toJSON()).toBe('0/2,0/3');
  jest.clearAllMocks();
  await act(async () => { ready.add('a'); mockListener({ type: 'published', mediaKey: { trackId: 'a' } }); });
  expect(collectionProgress).toHaveBeenCalledWith(mockSession, ['a']);
  expect(tree.toJSON()).toBe('1/2,2/3');
  await act(async () => { excluded.add('a'); mockListener({ type: 'download-excluded', trackId: 'a' }); });
  expect(tree.toJSON()).toBe('0/1,0/1');
  await act(async () => { excluded.clear(); mockListener({ type: 'download-restored', trackId: 'a' }); });
  expect(tree.toJSON()).toBe('1/2,2/3');
  await act(async () => { ready.delete('a'); mockListener({ type: 'version', trackId: 'a' }); });
  expect(tree.toJSON()).toBe('0/2,0/3');
  expect(readCollection).not.toHaveBeenCalled();
  expect(listSavedCollections).not.toHaveBeenCalled();
  await act(async () => tree.unmount());
});

describe('playback notifications', () => {
  const { excludedDownloads, readCollection } = require('../../../offline');
  const { listSavedCollections, collectionProgress } = require('../../../offline/collections');
  const { readStorageBudget, readOfflineWaveStatus } = require('../../../offline/availability');
  const { getRatingOverlay } = require('../../../offline/outbox/runtime');
  const lastPlayed = { type: 'collection', kind: 'internal', collectionId: 'last-played' };
  const history = { type: 'outbox-settled', settled: [{ kind: 'history' }, { kind: 'history' }] };
  const render = jest.fn(() => null);
  const latest = () => render.mock.lastCall[0];
  const emit = event => act(async () => { mockListener({ session: mockSession, ...event }); });
  let tree, ready, excluded;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSession = { activationId: 'player' };
    mockStatus = 'available';
    ready = new Set(['0', 'b']);
    excluded = new Set();
    listSavedCollections.mockResolvedValue([{ kind: 'playlist', collectionId: 'trip' }]);
    readCollection.mockImplementation(async (_, key) => ({
      tracks: (key.kind === 'favorites' ? [0] : ['0', 'b', 'b']).map(id => ({ id })),
    }));
    getRatingOverlay.mockResolvedValue([]);
    excludedDownloads.mockImplementation(async () => new Set(excluded));
    collectionProgress.mockImplementation(async (_, ids) => ({
      tracks: ids.map(trackId => ({ trackId, state: ready.has(trackId) ? 'ready' : 'queued' })),
    }));
    readStorageBudget.mockImplementation(async () => ({ usedBytes: 10, readProgressUsedBytes: () => 10 }));
    readOfflineWaveStatus.mockImplementation(async () => ({ readyMinutes: 4 }));
  });
  afterEach(() => act(() => tree.unmount()));

  async function open(includeStorageStatus = false) {
    await act(async () => {
      tree = TestRenderer.create(<Probe includeStorageStatus={includeStorageStatus} render={render} />);
    });
    const files = collectionProgress.mock.lastCall?.[2];
    const membership = require('../../../offline').watchPlayableFiles.mock.lastCall?.[1];
    jest.clearAllMocks();
    return { files, membership };
  }

  describe('fully verified library', () => {
    const { recheckPlayableFiles } = require('../../../offline/playableFiles');
    async function verified() {
      const { files, membership } = await open(true);
      files.initialized = true;
      files.rows = new Map([...ready].map(id => [id, { track_id: id }]));
      return { files, membership };
    }

    test('history checks all files and storage while retaining the fully ready projection', async () => {
      const { files, membership } = await verified();
      const keys = jest.spyOn(membership, 'keys');
      await emit(history);
      await emit(lastPlayed);
      await emit({ type: 'outbox-settled', settled: [{ kind: 'feedback', state: 'synced' }] });
      expect(recheckPlayableFiles).toHaveBeenCalledTimes(3);
      expect(recheckPlayableFiles).toHaveBeenCalledWith(files, files.dirty);
      expect(keys).not.toHaveBeenCalled();
      expect(collectionProgress).not.toHaveBeenCalled();
      expect(readStorageBudget).toHaveBeenCalledTimes(3);
      expect(readOfflineWaveStatus).toHaveBeenCalledTimes(3);
      expect(render).not.toHaveBeenCalled();
    });

    test('a mismatch during verification updates every copy of the lost track', async () => {
      await verified();
      recheckPlayableFiles.mockImplementationOnce(async (_, dirty) => {
        ready.delete('b');
        dirty.add('b');
      });
      await emit(history);
      expect(latest().collections[1].progress.ready).toBe(1);
      expect(latest().collections[0].progress.ready).toBe(1);
    });

    test('a row disappearing during verification requires a fresh watch', async () => {
      const { files } = await verified();
      recheckPlayableFiles.mockImplementationOnce(async () => { files.rows.delete('0'); });
      await emit(history);
      expect(files.close).toHaveBeenCalledTimes(1);
      expect(collectionProgress.mock.lastCall[2]).not.toBe(files);
    });

    test('stale file records for excluded tracks cannot cover a missing visible track', async () => {
      excluded.add('0');
      const { files } = await verified();
      files.rows.delete('b');
      ready.delete('b');
      await emit(history);
      expect(recheckPlayableFiles).not.toHaveBeenCalled();
      expect(collectionProgress).toHaveBeenCalledWith(mockSession, ['b'], files);
      expect(latest().collections[1].progress).toMatchObject({ ready: 0, total: 2 });
    });

    test('an already dirty watch bypasses the short path for a silent version change', async () => {
      const { files } = await verified();
      files.dirty.add('0');
      ready.delete('0');
      await emit(history);
      expect(recheckPlayableFiles).not.toHaveBeenCalled();
      expect(latest().collections.map(c => c.progress.ready)).toEqual([0, 2]);
    });

    test('a closed watch cannot restart collection work after its native reply', async () => {
      const { files } = await verified();
      let finish;
      recheckPlayableFiles.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await emit(history);
      await act(async () => tree.update(<Probe enabled={false} render={render} />));
      expect(files.close).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      expect(collectionProgress).not.toHaveBeenCalled();
      expect(readStorageBudget).not.toHaveBeenCalled();
    });
  });

  test.each([false, true])('checks files without reloading or rendering unchanged data (storage %s)', async storage => {
    await open(storage);
    await emit(lastPlayed);
    await emit(history);
    const files = collectionProgress.mock.calls[0][2];
    expect(files).toBeDefined();
    expect(collectionProgress.mock.calls).toEqual([
      [mockSession, ['0', 'b'], files], [mockSession, ['0', 'b'], files],
    ]);
    expect(listSavedCollections).not.toHaveBeenCalled();
    expect(readCollection).not.toHaveBeenCalled();
    expect(readStorageBudget).toHaveBeenCalledTimes(storage ? 2 : 0);
    expect(readOfflineWaveStatus).toHaveBeenCalledTimes(storage ? 2 : 0);
    expect(render).not.toHaveBeenCalled();
  });

  test('only the current library owns file records and a full refresh closes the previous watch', async () => {
    await open();
    await emit(history);
    const files = collectionProgress.mock.lastCall[2];
    excluded.add('unrelated');
    await emit({ type: 'download-excluded', trackId: 'unrelated' });
    await emit({ type: 'version', trackId: 'b' });
    expect(files.dirty).toEqual(new Set(['b']));
    await emit({ type: 'collection', kind: 'playlist', collectionId: 'trip' });
    expect(files.close).toHaveBeenCalledTimes(1);
    expect(collectionProgress.mock.lastCall[2]).not.toBe(files);
  });

  test.each([false, true])('does not publish a second ready state for the same file (storage %s)', async storage => {
    ready.delete('b');
    await open(storage);
    ready.add('b');
    await emit({ type: 'published', mediaKey: { trackId: 'b' } });
    expect(latest().collections[1].progress.ready).toBe(3);
    render.mockClear();
    await emit({ type: 'download-state', trackId: 'b', state: 'ready' });
    await emit({ type: 'download-restored', trackId: 'b' });
    expect(collectionProgress.mock.calls).toEqual(Array(3).fill([mockSession, ['b']]));
    expect(readStorageBudget).toHaveBeenCalledTimes(storage ? 3 : 0);
    expect(render).not.toHaveBeenCalled();
  });

  test('copies only changed progress and keeps occurrence offsets aligned after exclusion and undo', async () => {
    await open();
    ready.delete('b');
    await emit({ type: 'missing', mediaKey: { trackId: 'b' } });
    const [favorites, playlist] = latest().collections;
    expect(playlist.progress.ready).toBe(1);
    ready.add('b');
    await emit({ type: 'published', mediaKey: { trackId: 'b' } });
    const updated = latest().collections[1];
    expect(latest().collections[0]).toBe(favorites);
    expect(updated.tracks).toBe(playlist.tracks);
    expect(updated.progress.tracks[0]).toBe(playlist.progress.tracks[0]);
    expect(updated.progress.tracks.map(row => row.state)).toEqual(['ready', 'ready', 'ready']);
    expect(playlist.progress.tracks.map(row => row.state)).toEqual(['ready', 'queued', 'queued']);
    expect(playlist.progress.ready).toBe(1);

    excluded.add('0');
    await emit({ type: 'download-excluded', trackId: 0 });
    const filtered = latest().collections[1];
    expect(filtered.tracks.map(track => track.id)).toEqual(['b', 'b']);
    expect(filtered.progress).toMatchObject({ ready: 2, total: 2 });
    ready.delete('b');
    await emit({ type: 'version', trackId: 'b' });
    expect(latest().collections[1].tracks).toBe(filtered.tracks);
    expect(latest().collections[1].progress).toMatchObject({ ready: 0, total: 2 });
    expect(filtered.progress.ready).toBe(2);

    excluded.delete('0');
    await emit({ type: 'download-restored', trackId: 0 });
    const restored = latest().collections[1];
    expect(restored.tracks.map(track => track.id)).toEqual(['0', 'b', 'b']);
    expect(restored.progress.ready).toBe(1);
    ready.add('b');
    await emit({ type: 'published', mediaKey: { trackId: 'b' } });
    expect(latest().collections[1].tracks).toBe(restored.tracks);
    expect(latest().collections[1].progress).toMatchObject({ ready: 3, total: 3 });
    expect(latest().collections[1].progress.tracks.map(row => row.trackId)).toEqual(['0', 'b', 'b']);
  });

  test('preserves budget and wave changes even if a download notification repeats', async () => {
    await open(true);
    const event = { type: 'download-state', trackId: 'b', state: 'ready' };
    readStorageBudget.mockResolvedValueOnce({ usedBytes: 10, readProgressUsedBytes: () => 12 });
    await emit(event);
    expect(render).not.toHaveBeenCalled();
    await emit({ type: 'transfer-progress' });
    expect(latest().usedBytes).toBe(12);
    const { collections } = latest();
    readStorageBudget.mockResolvedValue({ usedBytes: 16 });
    await emit(event);
    expect(latest().usedBytes).toBe(16);
    readOfflineWaveStatus.mockResolvedValue({ readyMinutes: 8 });
    await emit(event);
    expect(latest().wave.readyMinutes).toBe(8);
    mockStatus = 'unsupported';
    await emit(event);
    expect(latest().downloadStatus).toBe('unsupported');
    expect(latest().collections).toBe(collections);
  });

  test.each([[false, 'cover'], [true, 'cover'], [true, 'budget']])(
    'keeps storage %s repaint for %s batched with an unchanged track', async (storage, type) => {
      await open(storage);
      let finish;
      collectionProgress.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await emit({ type: 'download-state', trackId: 'b' });
      // Queue both notifications behind a pending read so the next pass sees
      // a single batch. Neither the ready count nor the byte count changes.
      await emit({ type: 'download-state', trackId: 'b' });
      await emit({ type, mediaKey: { trackId: 'b' } });
      expect(render).not.toHaveBeenCalled();
      await act(async () => finish({ tracks: [{ trackId: 'b', state: 'ready' }] }));
      expect(render).toHaveBeenCalledTimes(1);
      expect(latest().collections[1].progress.ready).toBe(3);
      expect(collectionProgress).toHaveBeenCalledTimes(2);
      expect(readStorageBudget).toHaveBeenCalledTimes(storage ? 2 : 0);
    },
  );

  test('applies an exclusion and another changed row during the same verification', async () => {
    await open();
    excluded.add('0');
    ready.delete('b');
    await emit(history);
    const playlist = latest().collections[1];
    expect(playlist.tracks.map(track => track.id)).toEqual(['b', 'b']);
    expect(playlist.progress).toMatchObject({ ready: 0, total: 2 });
    excluded.clear();
    ready.add('b');
    await emit(lastPlayed);
    expect(latest().collections[1].progress).toMatchObject({ ready: 3, total: 3 });
    expect(playlist.progress.tracks.map(entry => entry.state)).toEqual(['queued', 'queued']);
  });

  test('detects file loss and changed exclusions, including every occurrence and numeric zero', async () => {
    await open();
    ready.delete('b');
    await emit(lastPlayed);
    const [favorites, playlist] = latest().collections;
    expect(playlist.progress).toMatchObject({ ready: 1, total: 3 });
    expect(favorites.tracks[0].id).toBe(0);
    excluded.add('0');
    await emit(history);
    expect(latest().collections.map(c => c.progress.total)).toEqual([0, 2]);
    excluded.clear();
    ready.add('b');
    await emit(history);
    expect(latest().collections.map(c => c.progress.ready)).toEqual([1, 3]);
    expect(latest().collections[1].tracks[0].id).toBe('0');
    expect(readCollection).not.toHaveBeenCalled();
  });

  test('processes a missing file discovered during verification even if the job still said ready', async () => {
    await open();
    collectionProgress.mockImplementationOnce(async (session, ids) => {
      ready.delete('0');
      mockListener({ type: 'missing', session, mediaKey: { trackId: 0 } });
      return { tracks: ids.map(trackId => ({ trackId, state: 'ready' })) };
    });
    await emit(history);
    expect(collectionProgress).toHaveBeenLastCalledWith(mockSession, ['0']);
    expect(latest().collections.map(c => c.progress.ready)).toEqual([0, 2]);
    expect(readCollection).not.toHaveBeenCalled();
  });

  test('detects a rating settled before the outbox could publish the batch', async () => {
    const { overlayFavorites } = require('../../../offline/collections/runtime');
    const like = { trackId: 'b', operationId: 'like-b', rating: 'like', state: 'pending', track: { id: 'b' } };
    getRatingOverlay.mockImplementation(async () => [{ ...like }]);
    await open();
    await emit(lastPlayed);
    expect(readCollection).not.toHaveBeenCalled();
    getRatingOverlay.mockResolvedValue([{ ...like, state: 'failed' }]);
    await emit(history);
    expect(listSavedCollections).toHaveBeenCalledTimes(1);
    expect(getRatingOverlay).toHaveBeenCalledTimes(2);
    expect(overlayFavorites).toHaveBeenCalledWith([{ id: 0 }], [{ ...like, state: 'failed' }]);
  });

  test('does not load ratings without a favorites snapshot', async () => {
    readCollection.mockResolvedValueOnce(null);
    await open();
    await emit(history);
    expect(getRatingOverlay).not.toHaveBeenCalled();
    expect(readCollection).not.toHaveBeenCalled();
    expect(collectionProgress).toHaveBeenCalledWith(mockSession, ['0', 'b'], expect.any(Object));
  });

  test('keeps the latest transfer reader and updates storage, wave and download status', async () => {
    await open(true);
    readStorageBudget.mockResolvedValueOnce({ usedBytes: 10, readProgressUsedBytes: () => 15 });
    await emit(history);
    expect(render).not.toHaveBeenCalled();
    await emit({ type: 'transfer-progress' });
    expect(latest().usedBytes).toBe(15);
    const { collections } = latest();
    readStorageBudget.mockImplementation(async () => ({ usedBytes: 16 }));
    await emit(lastPlayed);
    expect(latest().usedBytes).toBe(16);
    readOfflineWaveStatus.mockImplementation(async () => ({ readyMinutes: 5 }));
    await emit(history);
    expect(latest().wave.readyMinutes).toBe(5);
    mockStatus = 'unsupported';
    await emit(lastPlayed);
    expect(latest().downloadStatus).toBe('unsupported');
    expect(latest().collections).toBe(collections);
  });

  test('ignores another profile and reloads ratings, mixed batches and unknown events', async () => {
    await open();
    await emit({ ...lastPlayed, session: { activationId: 'other' } });
    expect(collectionProgress).not.toHaveBeenCalled();
    expect(listSavedCollections).not.toHaveBeenCalled();
    for (const event of [
      { type: 'rating' },
      { type: 'collection', kind: 'favorites', collectionId: 'favorites' },
      { ...history, settled: [{ kind: 'history' }, { kind: 'rating' }] },
      { ...history, settled: [{ kind: 'feedback' }] },
      { ...history, settled: [{ kind: 'history' }, null] },
      { ...history, settled: [] },
      { ...history, session: null },
      { ...lastPlayed, session: undefined },
      { ...lastPlayed, collectionId: 'other' },
      { ...lastPlayed, kind: 'playlist' },
      { type: 'unknown' },
    ]) {
      listSavedCollections.mockClear();
      await emit(event);
      expect(listSavedCollections).toHaveBeenCalledWith(mockSession);
    }
  });

  describe('favorites refresh', () => {
    const saved = { type: 'collection', kind: 'favorites', collectionId: 'favorites', ratingsPending: true };
    const ratings = { type: 'ratings-refreshed', unchangedPlayback: false, overlay: [] };
    const drained = { type: 'interactions-drained', unchangedPlayback: false };
    const notify = event => mockListener({ session: mockSession, ...event });
    const advance = () => act(async () => { await jest.advanceTimersByTimeAsync(0); });

    beforeEach(() => { jest.useFakeTimers(); });
    afterEach(() => { jest.useRealTimers(); });

    test('one outbox save and its acknowledgements share all checks of the latest data', async () => {
      await open(true);
      await act(async () => {
        notify(saved);
        await Promise.resolve();
        notify(ratings);
        await Promise.resolve();
        ready.delete('b');
        excluded.add('0');
        notify(drained);
      });
      await advance();
      expect([
        listSavedCollections, readCollection, getRatingOverlay, excludedDownloads,
        collectionProgress, readStorageBudget, readOfflineWaveStatus,
      ].map(read => read.mock.calls.length)).toEqual([1, 2, 1, 1, 1, 1, 1]);
      expect(latest().collections.map(c => c.progress.total)).toEqual([0, 2]);
      expect(latest().collections[1].progress.ready).toBe(0);
    });

    test('a save without acknowledgements still refreshes and a failed read can retry', async () => {
      await open(true);
      listSavedCollections.mockRejectedValueOnce(new Error('storage'));
      await emit(saved);
      await advance();
      expect(latest()).toBeNull();
      await emit(saved);
      await advance();
      expect(listSavedCollections).toHaveBeenCalledTimes(2);
      expect(latest().collections[1].progress.ready).toBe(3);
    });

    test('a local removal bypasses the pending timer and includes the favorites update', async () => {
      await open(true);
      await emit(saved);
      excluded.add('0');
      await emit({ type: 'download-excluded', trackId: 0 });
      expect(latest().collections.map(c => c.progress.total)).toEqual([0, 2]);
      await advance();
      expect(listSavedCollections).toHaveBeenCalledTimes(1);
      expect(readStorageBudget).toHaveBeenCalledTimes(1);
    });

    test('a notification during file checks still starts a fresh full read', async () => {
      await open(true);
      let finish;
      collectionProgress.mockImplementationOnce((_, ids) => new Promise(resolve => {
        finish = () => resolve({ tracks: ids.map(trackId => ({ trackId, state: 'ready' })) });
      }));
      await emit(saved);
      await advance();
      ready.delete('b');
      await emit(ratings);
      await emit(drained);
      await act(async () => finish());
      expect(listSavedCollections).toHaveBeenCalledTimes(2);
      expect(collectionProgress).toHaveBeenCalledTimes(2);
      expect(latest().collections[1].progress.ready).toBe(1);
    });

    const retained = {
      type: 'collection', kind: 'favorites', collectionId: 'favorites', snapshotChanged: false,
    };

    test('a full refresh queued before the storage scan counts the latest files once', async () => {
      await open(true);
      let finish;
      collectionProgress.mockImplementationOnce((_, ids) => new Promise(resolve => {
        finish = () => resolve({ tracks: ids.map(trackId => ({ trackId, state: 'ready' })) });
      }));
      await emit(saved);
      await emit(ratings);
      await emit(drained);
      await advance();
      const first = collectionProgress.mock.lastCall[2];
      ready.delete('b');
      excluded.add('0');
      readStorageBudget.mockResolvedValue({ usedBytes: 20 });
      await emit(retained);
      await act(async () => finish());
      expect(first.close).toHaveBeenCalledTimes(1);
      expect(listSavedCollections).toHaveBeenCalledTimes(2);
      expect(getRatingOverlay).toHaveBeenCalledTimes(2);
      expect(excludedDownloads).toHaveBeenCalledTimes(2);
      expect(collectionProgress).toHaveBeenCalledTimes(2);
      expect(collectionProgress.mock.lastCall[1]).toEqual(['b']);
      expect(readStorageBudget).toHaveBeenCalledTimes(1);
      expect(readOfflineWaveStatus).toHaveBeenCalledTimes(1);
      expect(render).toHaveBeenCalledTimes(1);
      expect(latest().collections.map(c => c.progress.total)).toEqual([0, 2]);
      expect(latest().collections[1].progress.ready).toBe(0);
      expect(latest().usedBytes).toBe(20);
    });

    test('the next full read publishes the latest order, titles and covers', async () => {
      await open(true);
      collectionProgress.mockImplementationOnce(async (_, ids) => {
        readCollection.mockImplementation(async (_, key) => ({
          tracks: key.kind === 'favorites' ? [{ id: 0 }] : [
            { id: 'b', title: 'Edited', coverArt: 'file:///new.jpg' }, { id: '0' }, { id: 'b' },
          ],
        }));
        notify(retained);
        return { tracks: ids.map(trackId => ({ trackId, state: 'ready' })) };
      });
      await emit(saved);
      await advance();
      const { tracks } = latest().collections[1];
      expect(tracks.map(track => track.id)).toEqual(['b', '0', 'b']);
      expect(tracks[0]).toMatchObject({ title: 'Edited', coverArt: 'file:///new.jpg' });
      expect(render).toHaveBeenCalledTimes(1);
    });

    test('a superseding refresh cannot publish after switching accounts', async () => {
      await open(true);
      const old = mockSession;
      let resume;
      collectionProgress.mockImplementationOnce(async (_, ids) => {
        listSavedCollections.mockImplementationOnce(() => new Promise(resolve => {
          resume = () => resolve([]);
        }));
        notify(retained);
        return { tracks: ids.map(trackId => ({ trackId, state: 'ready' })) };
      });
      await emit(saved);
      await advance();
      expect(readStorageBudget).not.toHaveBeenCalled();
      mockSession = { activationId: 'new' };
      await emit({ type: 'opened' });
      await act(async () => resume());
      expect(readStorageBudget.mock.calls.map(([session]) => session)).toEqual([mockSession]);
      expect(latest().session).toBe(mockSession);
      expect(render.mock.calls.some(([value]) => value?.session === old)).toBe(false);
    });

    test('a refresh during the storage scan must count files again', async () => {
      await open(true);
      let finish;
      readStorageBudget.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ usedBytes: 15 });
      }));
      await emit(saved);
      await advance();
      await emit(retained);
      readStorageBudget.mockResolvedValue({ usedBytes: 25 });
      await act(async () => finish());
      expect(readStorageBudget).toHaveBeenCalledTimes(2);
      expect(readOfflineWaveStatus).toHaveBeenCalledTimes(2);
      expect(latest().usedBytes).toBe(25);
    });

    test('successive full refreshes cannot indefinitely postpone storage or rendering', async () => {
      await open(true);
      const queue = async (_, ids) => {
        notify(retained);
        return { tracks: ids.map(trackId => ({ trackId, state: 'ready' })) };
      };
      collectionProgress.mockImplementationOnce(queue).mockImplementationOnce(queue);
      await emit(saved);
      await advance();
      expect(collectionProgress).toHaveBeenCalledTimes(3);
      expect(readStorageBudget).toHaveBeenCalledTimes(2);
      expect(readOfflineWaveStatus).toHaveBeenCalledTimes(2);
      expect(latest().collections[1].progress.ready).toBe(3);
    });

    test('a partial event cannot substitute for the storage scan after a save', async () => {
      await open(true);
      collectionProgress.mockImplementationOnce(async (_, ids) => {
        notify({ type: 'transfer-progress' });
        return { tracks: ids.map(trackId => ({ trackId, state: 'ready' })) };
      });
      readStorageBudget.mockResolvedValue({ usedBytes: 27, readProgressUsedBytes: () => 29 });
      await emit(saved);
      await advance();
      expect(readStorageBudget).toHaveBeenCalledTimes(1);
      expect(readOfflineWaveStatus).toHaveBeenCalledTimes(1);
      expect(latest().usedBytes).toBe(29);
    });

    test('closing the session or hiding the screen cancels the pending refresh', async () => {
      await open(true);
      const previous = mockSession;
      await emit(saved);
      mockSession = null;
      await emit({ type: 'closed', session: previous });
      await advance();
      expect(latest()).toBeNull();
      expect(listSavedCollections).not.toHaveBeenCalled();
      mockSession = { activationId: 'next' };
      await emit({ type: 'opened' });
      expect(latest().session).toBe(mockSession);
      await emit(saved);
      await act(async () => tree.update(<Probe enabled={false} render={render} />));
      await advance();
      expect(listSavedCollections.mock.calls).toEqual([[mockSession]]);
    });
  });

  test('one settled listen checks files once without reloading the saved lists for unchanged ratings', async () => {
    await open(true);
    await emit({ type: 'outbox-settled', settled: [
      { kind: 'history', state: 'synced' }, { kind: 'feedback', state: 'synced' },
    ] });
    await emit({ type: 'ratings-refreshed', unchangedPlayback: true, overlay: [] });
    await emit({ type: 'interactions-drained', unchangedPlayback: true });
    expect(readCollection).not.toHaveBeenCalled();
    expect(listSavedCollections).not.toHaveBeenCalled();
    expect(collectionProgress).toHaveBeenCalledTimes(1);
    expect(readStorageBudget).toHaveBeenCalledTimes(1);
    expect(render).not.toHaveBeenCalled();

    for (const change of [
      { type: 'ratings-refreshed', unchangedPlayback: true, overlay: [{ trackId: 'b' }] },
      { type: 'ratings-refreshed', unchangedPlayback: false, overlay: [] },
      { type: 'outbox-settled', settled: [{ kind: 'feedback', state: 'missing' }] },
      { type: 'interactions-drained' },
    ]) {
      listSavedCollections.mockClear();
      await emit(change);
      expect(listSavedCollections).toHaveBeenCalledTimes(1);
    }
  });

  test('stops screen work in the background and reconciles files and exclusions on return', async () => {
    await open(true);
    await emit(lastPlayed);
    const files = collectionProgress.mock.lastCall[2];
    jest.clearAllMocks();
    const redraw = async active => {
      mockAppActive = active;
      await act(async () => tree.update(<Probe render={render} />));
    };
    try {
      await redraw(false);
      expect(files.close).toHaveBeenCalledTimes(1);
      ready.delete('b');
      excluded.add('0');
      await emit(history);
      await emit({ type: 'published', trackId: 'b' });
      expect(collectionProgress).not.toHaveBeenCalled();
      expect(readStorageBudget).not.toHaveBeenCalled();
      await redraw(true);
      expect(collectionProgress.mock.lastCall[2]).not.toBe(files);
      expect(listSavedCollections).toHaveBeenCalledTimes(1);
      expect(latest().collections[1].progress).toMatchObject({ ready: 0, total: 2 });
    } finally {
      mockAppActive = true;
    }
  });

  test('recovers from a failed check and keeps a queued full refresh during a profile change', async () => {
    await open();
    collectionProgress.mockRejectedValueOnce(new Error('storage'));
    await emit(history);
    expect(latest()).toBeNull();
    expect(collectionProgress.mock.lastCall[2].close).toHaveBeenCalledTimes(1);
    await emit(lastPlayed);
    expect(latest().session).toBe(mockSession);
    expect(listSavedCollections).toHaveBeenCalledTimes(1);
    let finish;
    collectionProgress.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await emit(lastPlayed);
    const files = collectionProgress.mock.lastCall[2];
    mockSession = { activationId: 'next' };
    await emit(history);
    expect(files.close).toHaveBeenCalledTimes(1);
    expect(latest()).toBeUndefined();
    await emit(lastPlayed);
    await act(async () => { finish({ tracks: [] }); });
    expect(latest().session).toBe(mockSession);
    expect(listSavedCollections).toHaveBeenCalledTimes(2);
  });
});
