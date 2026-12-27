import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Alert, AppState, DeviceEventEmitter, FlatList } from 'react-native';
import PlaylistScreen from '../PlaylistScreen';
import PlaylistTrackMenu from '../PlaylistTrackMenu';
import CollectionActions from '../../../shared/components/CollectionActions';
import { authFetch } from '../../../shared/api/api';
import { readCollection, readPlayableIds, watchPlayableFiles } from '../../../offline';

let mockSession;
let mockGeneration;
const mockListeners = new Set();
jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  authFetch: jest.fn(),
  getAuthSessionGeneration: () => mockGeneration,
  getCachedUser: () => ({ id: '1' }),
}));
jest.mock('../../../shared/storage/settings', () => ({
  getSettings: () => ({ accentColor: '#FFDAB9' }),
  addSettingsListener: () => () => {},
}));
jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('../../../offline', () => ({
  getOfflineSession: () => mockSession,
  isOfflineSessionCurrent: value => value === mockSession,
  readCollection: jest.fn(),
  readPlayableIds: jest.fn(),
  watchPlayableFiles: jest.fn(() => ({ close() {} })),
  subscribeOfflineIndex: listener => {
    mockListeners.add(listener);
    return () => mockListeners.delete(listener);
  },
}));
jest.mock('../../../offline/collections', () => ({
  isCollectionSaved: async () => false,
  saveOfflineCollection: async () => true,
}));

const first = {
  id: 0, playlist_entry_id: 11, title: 'One', cover_color: '#abcdef',
  artists: [{ id: 'a', name: 'Artist' }], other: { list: [0, false, null] },
};
const repeat = { ...first, playlist_entry_id: 12 };
const inserted = { id: 2, playlist_entry_id: 13, title: 'Two' };
const initial = [first, repeat];
const tag = 'W/"' + 'a'.repeat(64) + '"';
const full = (tracks = initial, etag = tag) => ({
  ok: true, status: 200, headers: { get: () => etag },
  json: async () => ({ playlist: { is_imported: true }, tracks: JSON.parse(JSON.stringify(tracks)) }),
});
const ready = jest.fn();
let renderer, listener;
const screen = (playlistId, props) => (
  <PlaylistScreen
    route={{ params: { playlistId } }}
    navigation={{ isFocused: () => false }}
    {...props}
  />
);
const list = () => renderer.root.findByType(FlatList).props.data;
const tick = (ms = 5000) => act(async () => { jest.advanceTimersByTime(ms); });
const headers = () => authFetch.mock.calls.at(-1)[1].headers;

beforeEach(async () => {
  jest.useFakeTimers();
  mockSession = {};
  mockGeneration = 1;
  ready.mockClear();
  listener = DeviceEventEmitter.addListener('PUUK_PLAYLIST_POSITIONS_READY', ready);
  readCollection.mockResolvedValue(null);
  readPlayableIds.mockReset().mockResolvedValue(new Set());
  watchPlayableFiles.mockClear();
  authFetch.mockReset().mockResolvedValue(full());
  await act(async () => { renderer = TestRenderer.create(screen(7)); });
});

afterEach(async () => {
  listener.remove();
  await act(async () => { renderer.unmount(); });
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test('polls off focus every five seconds and only parses full responses', async () => {
  const tracks = list();
  const rows = () => renderer.root.findByType(FlatList).props;
  const before = rows();
  expect(tracks.map(before.keyExtractor)).toEqual(['entry:11', 'entry:12']);
  await tick(4999);
  expect(authFetch).toHaveBeenCalledTimes(1);
  await tick(1);
  expect(headers()['X-Puuk-Revalidate']).toBe('1');
  expect(headers()['If-None-Match']).toBeUndefined();
  expect(list()).toBe(tracks);
  const json = jest.fn();
  authFetch.mockResolvedValueOnce({ status: 304, ok: false, headers: { get: () => tag }, json });
  await tick();
  expect(headers()['If-None-Match']).toBe(tag);
  expect(json).not.toHaveBeenCalled();
  expect(list()).toBe(tracks);
  expect(rows().renderItem).toBe(before.renderItem);
  expect(rows().keyExtractor).toBe(before.keyExtractor);

  authFetch.mockResolvedValueOnce(full([first, inserted, repeat], null));
  await tick();
  expect(list().map(t => t.playlist_entry_id)).toEqual([11, 13, 12]);
  expect(list().map(rows().keyExtractor)).toEqual(['entry:11', 'entry:13', 'entry:12']);
  expect(ready).toHaveBeenCalledTimes(1);
  expect(ready).toHaveBeenCalledWith({ refreshed: list(), added: [list()[1]] });
});

test('a playlist downloaded after opening rechecks files on equal 200 and 304 responses', async () => {
  const tracks = list();
  const actions = () => renderer.root.findByType(CollectionActions).props;
  expect(readPlayableIds).not.toHaveBeenCalled();
  await act(async () => actions().onDownload());
  expect(readPlayableIds).toHaveBeenCalledTimes(1);
  readPlayableIds.mockResolvedValueOnce(new Set(['0']));
  await tick();
  expect(actions().downloadReady).toBe(true);
  expect(actions().progress.ready).toBe(2);
  authFetch.mockResolvedValueOnce({ status: 304, ok: false, headers: { get: () => tag } });
  await tick();
  expect(headers()['If-None-Match']).toBe(tag);
  expect(actions().downloadReady).toBe(false);
  expect(readPlayableIds).toHaveBeenCalledTimes(3);
  expect(list()).toBe(tracks);
  expect(watchPlayableFiles).toHaveBeenCalledTimes(1);
});

test('slows an unchanged hidden import and immediately revalidates on focus', async () => {
  const handlers = {};
  const navigation = {
    isFocused: () => false,
    addListener: (event, callback) => {
      handlers[event] = callback;
      return () => { delete handlers[event]; };
    },
  };
  await act(async () => { renderer.update(screen(7, { navigation })); });
  await act(async () => renderer.root.findByType(CollectionActions).props.onDownload());
  await tick();
  authFetch.mockResolvedValue({ status: 304, headers: { get: () => tag } });
  await tick();
  await tick();
  readPlayableIds.mockClear();
  authFetch.mockClear();
  for (let i = 0; i < 24; i++) await tick();
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(readPlayableIds).not.toHaveBeenCalled();
  await act(async () => handlers.focus());
  expect(authFetch).toHaveBeenCalledTimes(3);
  expect(headers()['If-None-Match']).toBe(tag);
  expect(readPlayableIds).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 13; i++) await tick();
  expect(authFetch).toHaveBeenCalledTimes(16);
  expect(readPlayableIds).toHaveBeenCalledTimes(3);
});

test('background polls only for the playing entry and delivers new positions without a file rescan on 304', async () => {
  const state = AppState.currentState;
  const show = async (appState, playingEntryId, isCovered = false) => {
    AppState.currentState = appState;
    await act(async () => { renderer.update(screen(7, { playingEntryId, isCovered })); });
  };
  try {
    await act(async () => renderer.root.findByType(CollectionActions).props.onDownload());
    await tick();
    const { signal } = authFetch.mock.calls.at(-1)[1];
    await show('background', 999);
    expect(signal.aborted).toBe(true);
    authFetch.mockClear().mockResolvedValue({ status: 304, headers: { get: () => tag } });
    readPlayableIds.mockClear();
    await tick(600000);
    expect(authFetch).not.toHaveBeenCalled();
    await show('background', 11, true);
    for (let i = 0; i < 12; i++) await tick();
    expect(authFetch).toHaveBeenCalledTimes(13);
    expect(readPlayableIds).not.toHaveBeenCalled();
    authFetch.mockResolvedValueOnce(full([first, inserted, repeat]));
    await tick();
    expect(ready).toHaveBeenCalledTimes(1);
    expect(ready).toHaveBeenCalledWith({ refreshed: list(), added: [list()[1]] });
    await show('active', 999, true);
    authFetch.mockClear();
    await tick(60000);
    expect(authFetch).not.toHaveBeenCalled();
    readPlayableIds.mockClear();
    await show('active', 999);
    expect(authFetch).toHaveBeenCalledTimes(1);
    expect(readPlayableIds).toHaveBeenCalledTimes(1);
  } finally {
    AppState.currentState = state;
  }
});

test('a local snapshot missing the playing entry cannot silence background queue updates', async () => {
  const state = AppState.currentState;
  try {
    AppState.currentState = 'background';
    await act(async () => { renderer.update(screen(7, { playingEntryId: 11 })); });
    readCollection.mockResolvedValueOnce({ tracks: [repeat] });
    await act(async () => {
      mockListeners.forEach(notify => notify({
        type: 'collection', session: mockSession, kind: 'playlist', collectionId: '7',
      }));
    });
    expect(list().map(track => track.playlist_entry_id)).toEqual([12]);
    authFetch.mockResolvedValueOnce(full([first, inserted, repeat]));
    await tick();
    expect(ready).toHaveBeenCalledWith({ refreshed: list(), added: [list()[1]] });
  } finally {
    AppState.currentState = state;
  }
});

test('without validators the full normalized fields, order and repeated positions must match', async () => {
  const original = list();
  authFetch.mockResolvedValueOnce(full(initial, null));
  await tick();
  expect(list()).toBe(original);
  for (const change of [
    { is_liked: true }, { available: false }, { cover_version: 'v2' },
    { artists: [{ id: 'a', name: 'Updated' }] }, { has_lyrics: true },
    { other: { list: [0, false, {}] } }, { other: { list: [0, false, []] } },
  ]) {
    const previous = list();
    const next = { ...previous[0], ...change };
    authFetch.mockResolvedValueOnce(full([next, repeat], null));
    await tick();
    expect(headers()['If-None-Match']).toBeUndefined();
    expect(list()[0]).toEqual(next);
    expect(list()).not.toBe(previous);
  }
  authFetch.mockResolvedValueOnce(full([repeat, list()[0]], null));
  await tick();
  expect(list().map(t => t.playlist_entry_id)).toEqual([12, 11]);
  expect(ready).not.toHaveBeenCalled();
});

test('JSON object key order is immaterial, but added, removed and renamed keys count', async () => {
  const original = list();
  const reordered = Object.fromEntries(Object.entries(first).reverse());
  authFetch.mockResolvedValueOnce(full([reordered, repeat], null));
  await tick();
  expect(list()).toBe(original);
  for (const extra of [{ foo: null }, { bar: null }, { hasOwnProperty: null }, {}]) {
    const previous = list();
    const next = { ...first, other: { ...first.other, ...extra } };
    authFetch.mockResolvedValueOnce(full([next, repeat], null));
    await tick();
    expect(list()).not.toBe(previous);
    expect(list()[0].other).toEqual(next.other);
  }
  expect(ready).not.toHaveBeenCalled();
});

test('local removal after HTTP failure is restored even with a poll in flight', async () => {
  await tick();
  let resolvePoll;
  authFetch.mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }));
  await tick();
  expect(headers()['If-None-Match']).toBe(tag);
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  renderer.root.findAllByType(PlaylistTrackMenu)[0].props.onRemove(list()[0]);
  authFetch.mockResolvedValueOnce({ status: 503, ok: false });
  await act(async () => alert.mock.calls[0][2][1].onPress());
  expect(authFetch).toHaveBeenLastCalledWith('/api/playlists/7/entries/11', { method: 'DELETE' });
  expect(list().map(t => t.playlist_entry_id)).toEqual([12]);
  await act(async () => { resolvePoll(full([inserted])); });
  await tick();
  expect(headers()['If-None-Match']).toBeUndefined();
  expect(list().map(t => t.playlist_entry_id)).toEqual([11, 12]);
  expect(ready).not.toHaveBeenCalled();
});

test('an offline snapshot invalidates the response without replacing the queue baseline', async () => {
  await tick();
  let resolvePoll;
  authFetch.mockImplementationOnce(() => new Promise(resolve => { resolvePoll = resolve; }));
  await tick();
  await tick();
  expect(authFetch).toHaveBeenCalledTimes(3);
  readCollection.mockResolvedValueOnce({ tracks: [first] });
  await act(async () => {
    mockListeners.forEach(notify => notify({
      type: 'collection', session: mockSession, kind: 'playlist', collectionId: '7',
    }));
  });
  await act(async () => { resolvePoll(full([inserted])); });
  expect(list()).toHaveLength(1);
  await tick();
  expect(headers()['If-None-Match']).toBeUndefined();
  expect(list()).toHaveLength(2);
  expect(ready).not.toHaveBeenCalled();
});

test('reordering and changing playlists discard prior validators and abort the old request', async () => {
  await tick();
  await act(async () => {
    DeviceEventEmitter.emit('PUUK_PLAYLIST_CHANGED', '7', { tracks: [repeat, first] });
  });
  expect(list().map(t => t.playlist_entry_id)).toEqual([12, 11]);
  await tick();
  expect(headers()['If-None-Match']).toBeUndefined();
  await tick();
  expect(headers()['If-None-Match']).toBe(tag);
  const { signal, retry } = authFetch.mock.calls.at(-1)[1];
  expect(retry).toBe(0);
  await act(async () => { renderer.update(screen(8)); });
  expect(signal.aborted).toBe(true);
  await tick();
  expect(authFetch.mock.calls.at(-1)[0]).toBe('/api/playlists/8');
  expect(headers()['If-None-Match']).toBeUndefined();
  expect(ready).not.toHaveBeenCalled();
});

test('a session change during JSON parsing cannot publish or revalidate old playlist data', async () => {
  await tick();
  const tracks = list();
  let finish;
  authFetch.mockResolvedValueOnce({ ...full(), json: () => new Promise(resolve => { finish = resolve; }) });
  await tick();
  ++mockGeneration;
  await act(async () => { finish({ tracks: [inserted] }); });
  await tick();
  expect(authFetch).toHaveBeenCalledTimes(3);
  expect(list()).toBe(tracks);
  expect(ready).not.toHaveBeenCalled();
});
