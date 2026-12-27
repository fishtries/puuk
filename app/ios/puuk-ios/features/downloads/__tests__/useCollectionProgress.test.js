import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import {
  readPlayableIds,
  refreshPlayableIds,
  watchPlayableFiles,
} from '../../../offline';
import useCollectionProgress from '../useCollectionProgress';

let mockSession, mockListener;
let mockAppActive = true;
jest.mock('../../../hooks/useAppActive', () => () => mockAppActive);
jest.mock('../../../offline', () => ({
  isOfflineSessionCurrent: (session) => session === mockSession,
  subscribeOfflineIndex: (listener) => {
    mockListener = listener;
    return () => {
      mockListener = null;
    };
  },
  readPlayableIds: jest.fn(),
  refreshPlayableIds: jest.fn(),
  watchPlayableFiles: jest.fn(() => ({ close: jest.fn() })),
}));

const playlist = { kind: 'playlist', collectionId: 2 };
const tracks = [{ id: 0 }, { track_id: '0' }, { id: 'b' }, { id: 'c' }, {}];
let tree, progress;

function Probe({ items = tracks, enabled = true, refreshRef, onRender }) {
  progress = useCollectionProgress(
    mockSession,
    playlist,
    items,
    enabled,
    refreshRef,
  );
  onRender?.();
  return null;
}

async function render(props) {
  await act(async () => {
    if (tree) tree.update(<Probe {...props} />);
    else tree = TestRenderer.create(<Probe {...props} />);
  });
}

function emit(type, fields) {
  mockListener({ session: mockSession, type, ...fields });
}

beforeEach(() => {
  mockSession = { generation: 1 };
  readPlayableIds.mockReset().mockResolvedValue(new Set());
  refreshPlayableIds
    .mockReset()
    .mockImplementation(async (_, readyIds, changedIds) => ({
      readyIds,
      changedIds,
    }));
  watchPlayableFiles.mockClear();
});

afterEach(() => {
  mockAppActive = true;
  act(() => tree.unmount());
  tree = null;
});

test('closes its file watcher while backgrounded and rechecks duplicate tracks on resume', async () => {
  const refreshRef = React.createRef();
  await render({ refreshRef });
  const old = refreshRef.current;
  const watcher = watchPlayableFiles.mock.results[0].value;
  mockAppActive = false;
  await render({ refreshRef });
  expect(watcher.close).toHaveBeenCalledTimes(1);
  expect(mockListener).toBeNull();
  expect(refreshRef.current).toBeNull();
  await act(async () => old());
  expect(readPlayableIds).toHaveBeenCalledTimes(1);
  readPlayableIds.mockResolvedValue(new Set(['0', 'b']));
  mockAppActive = true;
  await render({ refreshRef });
  expect(progress.ready).toBe(3);
  expect(readPlayableIds).toHaveBeenCalledTimes(2);
});

test('refreshes only an active collection and skips rendering unchanged availability', async () => {
  const refreshRef = React.createRef();
  const onRender = jest.fn();
  readPlayableIds
    .mockResolvedValueOnce(new Set(['0', 'b']))
    .mockResolvedValueOnce(new Set(['b', '0']));
  await render({ refreshRef, onRender });
  onRender.mockClear();
  const refresh = refreshRef.current;
  const initial = progress;
  await act(async () => refresh());
  expect(readPlayableIds).toHaveBeenCalledTimes(2);
  expect(watchPlayableFiles).toHaveBeenCalledTimes(1);
  expect(progress).toBe(initial);
  expect(onRender).not.toHaveBeenCalled();

  await render({ refreshRef, enabled: false });
  expect(refreshRef.current).toBeNull();
  await render({ refreshRef });
  expect(refreshRef.current).toEqual(expect.any(Function));
  await act(async () => refresh());
  expect(readPlayableIds).toHaveBeenCalledTimes(3);

  act(() => tree.update(null));
  expect(refreshRef.current).toBeNull();
});

test('reads changed IDs, counts every occurrence and applies losses outside the event', async () => {
  const initial = new Set(['b']);
  const published = new Set(['0', 'b']);
  readPlayableIds.mockResolvedValueOnce(initial);
  await render();
  const files = watchPlayableFiles.mock.results[0].value;
  expect(readPlayableIds).toHaveBeenCalledWith(
    mockSession,
    ['0', 'b', 'c'],
    files,
  );
  expect(progress).toMatchObject({ ready: 1, total: 5 });

  refreshPlayableIds.mockResolvedValueOnce({
    readyIds: published,
    changedIds: ['0'],
  });
  await act(async () => emit('published', { mediaKey: { trackId: 0 } }));
  expect(refreshPlayableIds).toHaveBeenLastCalledWith(
    mockSession,
    initial,
    ['0'],
    files,
  );
  expect(progress).toMatchObject({ ready: 3, total: 5, readyIds: published });

  // File 0 was lost while c was being published.
  refreshPlayableIds.mockResolvedValueOnce({
    readyIds: new Set(['b', 'c']),
    changedIds: ['c', '0'],
  });
  await act(async () => emit('published', { trackId: 'c' }));
  expect(refreshPlayableIds).toHaveBeenLastCalledWith(
    mockSession,
    published,
    ['c'],
    files,
  );
  expect(progress).toMatchObject({ ready: 2, readyIds: new Set(['b', 'c']) });
  refreshPlayableIds.mockResolvedValueOnce({
    readyIds: new Set(['c']),
    changedIds: ['b'],
  });
  await act(async () => emit('download-excluded', { trackId: 'b' }));
  expect(progress.ready).toBe(1);
  expect(readPlayableIds).toHaveBeenCalledTimes(1);

  readPlayableIds.mockResolvedValueOnce(new Set(['0', 'b', 'c']));
  await act(async () => emit('download-restored', { trackId: 'b' }));
  expect(readPlayableIds).toHaveBeenCalledTimes(2);
  expect(progress).toMatchObject({ ready: 4, total: 5 });
});

test('coalesces overlapping IDs, preserves fresh verification data on a no-op and ignores unrelated events', async () => {
  await render();
  const initial = progress;
  let finish;
  const rechecked = new Set();
  refreshPlayableIds
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce({
      readyIds: new Set(['b', 'c']),
      changedIds: ['b', 'c'],
    });
  await act(async () => {
    emit('published', { trackId: 'other' });
    emit('download-state', { trackId: 'b' });
    emit('transfer-progress');
    emit('collection', { kind: 'album', collectionId: 2 });
    emit('unknown', { session: {} });
  });
  expect(refreshPlayableIds).not.toHaveBeenCalled();
  expect(readPlayableIds).toHaveBeenCalledTimes(1);
  await act(async () => {
    emit('version', { trackId: '0' });
    emit('published', { trackId: 'b' });
    emit('missing', { mediaKey: { trackId: 'b' } });
    emit('version', { trackId: 'c' });
  });
  expect(refreshPlayableIds).toHaveBeenCalledTimes(1);
  expect(progress).toBe(initial);
  await act(async () => finish({ readyIds: rechecked, changedIds: ['0'] }));
  expect(refreshPlayableIds).toHaveBeenCalledTimes(2);
  expect(refreshPlayableIds.mock.lastCall[1]).toBe(rechecked);
  expect(refreshPlayableIds.mock.lastCall[2]).toEqual(['b', 'c']);
  expect(progress.ready).toBe(2);
});

test('failed reads retain the displayed count and force a full retry before another delta', async () => {
  readPlayableIds.mockResolvedValueOnce(new Set(['0']));
  await render();
  const initial = progress;
  refreshPlayableIds.mockRejectedValueOnce(new Error('stat failed'));
  await act(async () => emit('published', { trackId: 'b' }));
  expect(progress).toBe(initial);
  readPlayableIds.mockRejectedValueOnce(new Error('index unavailable'));
  await act(async () => emit('missing', { trackId: 'c' }));
  expect(readPlayableIds).toHaveBeenCalledTimes(2);
  expect(progress).toBe(initial);
  readPlayableIds.mockResolvedValueOnce(new Set(['b']));
  await act(async () => emit('version', { trackId: '0' }));
  expect(readPlayableIds).toHaveBeenCalledTimes(3);
  expect(refreshPlayableIds).toHaveBeenCalledTimes(1);
  expect(progress).toMatchObject({ ready: 1, readyIds: new Set(['b']) });
});

test('a missing notification during a failed read triggers immediate full recovery', async () => {
  readPlayableIds.mockResolvedValueOnce(new Set(['0']));
  await render();
  const initial = progress;
  refreshPlayableIds.mockImplementationOnce(async () => {
    emit('missing', { mediaKey: { trackId: 0 } });
    throw new Error('could not finish the remaining batch');
  });
  readPlayableIds.mockResolvedValueOnce(new Set(['b', 'c']));
  await act(async () => emit('published', { trackId: 'b' }));
  expect(refreshPlayableIds).toHaveBeenCalledTimes(1);
  expect(readPlayableIds).toHaveBeenCalledTimes(2);
  expect(readPlayableIds.mock.lastCall[1]).toEqual(['0', 'b', 'c']);
  expect(initial).toMatchObject({ ready: 2, readyIds: new Set(['0']) });
  expect(progress).toMatchObject({ ready: 2, readyIds: new Set(['b', 'c']) });
});

test('publishes a different ready set even when the number of occurrences is unchanged', async () => {
  const original = new Set(['b']);
  readPlayableIds.mockResolvedValueOnce(original);
  await render();
  const initial = progress;
  refreshPlayableIds.mockResolvedValueOnce({
    readyIds: new Set(['c']),
    changedIds: new Set(['b', 'c']),
  });
  await act(async () => emit('published', { trackId: 'c' }));
  expect(initial).toMatchObject({ ready: 1, readyIds: new Set(['b']) });
  expect(progress).toMatchObject({ ready: 1, readyIds: new Set(['c']) });
});

test.each([true, false])(
  'holds completion until an overlapping exclusion is verified (removed %s)',
  async (removed) => {
    readPlayableIds.mockResolvedValueOnce(new Set(['a']));
    await render({ items: [{ id: 'a' }, { id: 'b' }] });
    const initial = progress;
    const complete = new Set(['a', 'b']);
    let finish;
    refreshPlayableIds
      .mockResolvedValueOnce({ readyIds: complete, changedIds: ['b'] })
      .mockImplementationOnce(
        () => new Promise((resolve) => { finish = resolve; }),
      );
    await act(async () => {
      emit('published', { trackId: 'b' });
      emit('download-excluded', { trackId: 'a' });
    });
    expect(progress).toBe(initial);
    const readyIds = removed ? new Set(['b']) : complete;
    await act(async () => finish({ readyIds, changedIds: ['a'] }));
    expect(progress).toMatchObject({ ready: readyIds.size, readyIds });
  },
);

test('full reconciliation wins over pending IDs on unknown events, recovery and changed membership', async () => {
  await render();
  await act(async () => {
    emit('published', { trackId: 'b' });
    emit('unexpected', { trackId: 'b' });
    emit('version', { trackId: '0' });
  });
  expect(readPlayableIds).toHaveBeenCalledTimes(2);
  await act(async () => emit('missing'));
  await act(async () =>
    emit('collection', { kind: 'playlist', collectionId: '2' }),
  );
  await act(async () => emit('opened'));
  expect(readPlayableIds).toHaveBeenCalledTimes(5);
  await render({ items: [{ id: 'b' }, { id: 'd' }] });
  expect(readPlayableIds).toHaveBeenLastCalledWith(
    mockSession,
    ['b', 'd'],
    watchPlayableFiles.mock.results[1].value,
  );
  expect(progress.total).toBe(2);
});

test('discards delayed work and queued events across deactivation and session changes', async () => {
  await render();
  const previousSession = mockSession;
  const files = watchPlayableFiles.mock.results[0].value;
  let finish;
  refreshPlayableIds.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => {
    emit('published', { trackId: '0' });
    emit('missing');
  });
  mockSession = { generation: 2 };
  readPlayableIds.mockResolvedValueOnce(new Set(['c']));
  await render();
  expect(files.close).toHaveBeenCalledTimes(1);
  const current = progress;
  expect(current).toMatchObject({ session: mockSession, ready: 1 });
  await act(async () => {
    finish({ readyIds: new Set(['0']), changedIds: ['0'] });
    emit('version', { session: previousSession, trackId: 'b' });
  });
  expect(progress).toBe(current);
  expect(readPlayableIds).toHaveBeenCalledTimes(2);
  expect(refreshPlayableIds).toHaveBeenCalledTimes(1);
  await render({ enabled: false });
  expect(watchPlayableFiles.mock.results[1].value.close).toHaveBeenCalledTimes(
    1,
  );
  expect(mockListener).toBeNull();
  expect(progress).toBeNull();
  await render();
  expect(readPlayableIds).toHaveBeenCalledTimes(3);
  expect(progress.ready).toBe(0);
});
