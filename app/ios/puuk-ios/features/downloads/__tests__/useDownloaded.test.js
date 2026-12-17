import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import useDownloaded from '../useDownloaded';
let mockSession = { activationId: 'a' },
  mockListener,
  mockStatus = 'available';
jest.mock('../../../shared/api/api', () => ({ SERVER_URL: 'https://puuk.app' }));
jest.mock('../../../offline', () => ({
  excludedDownloads: jest.fn(async () => new Set()),
  FAVORITES_COLLECTION: { kind: 'favorites', collectionId: 'favorites' },
  getOfflineSession: () => mockSession,
  isOfflineSessionCurrent: (s) => s === mockSession,
  readCollection: jest.fn(async () => ({ title: 'Private', tracks: [] })),
}));
jest.mock('../../../offline/collections', () => ({
  listSavedCollections: jest.fn(async () => []),
  collectionProgress: jest.fn(async () => ({ ready: 0, total: 0, tracks: [] })),
}));
jest.mock('../../../offline/collections/runtime', () => ({
  overlayFavorites: (tracks) => tracks,
}));
jest.mock('../../../offline/outbox/runtime', () => ({
  getRatingOverlay: async () => ({}),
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
