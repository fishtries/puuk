import { File } from 'expo-file-system';
import {
  insertPinnedCollection,
  loadPinnedCollections,
  movePinnedCollection,
  removePinnedCollection,
  togglePinnedCollection,
} from '../pinnedCollections';

jest.mock('../../../shared/api/api', () => ({}));
jest.mock('expo-file-system', () => {
  const files = new Map();
  return {
    Paths: { document: 'documents' },
    File: class {
      static files = files;
      constructor(parent, name) {
        this.path = parent + '/' + name;
      }
      get exists() {
        return files.has(this.path);
      }
      async text() {
        return files.get(this.path);
      }
      async write(text) {
        files.set(this.path, text);
      }
      async move(target) {
        files.set(target.path, files.get(this.path));
        files.delete(this.path);
      }
      async delete() {
        files.delete(this.path);
      }
    },
  };
});

const account = { serverUrl: 'https://one.test', userId: 1 };
const defaults = ['favorites', 'downloaded'];
const load = () => loadPinnedCollections(account);
const toggle = (key) => togglePinnedCollection(account, key);
const insert = (key, before) => insertPinnedCollection(account, key, before);
const move = (key, target) => movePinnedCollection(account, key, target);

beforeEach(() => File.files.clear());
afterEach(() => jest.restoreAllMocks());

it('adds newer pins first after the defaults and removes just one key', async () => {
  expect(await load()).toEqual(defaults);
  await toggle('album-1');
  await toggle('playlist-1');
  await toggle('artist-1');
  expect(await load()).toEqual([
    ...defaults,
    'artist-1',
    'playlist-1',
    'album-1',
  ]);
  await toggle('playlist-1');
  expect(await load()).toEqual([...defaults, 'artist-1', 'album-1']);
});

it('inserts at the chosen key even with unavailable pins, and can append', async () => {
  await toggle('album-offline');
  await move('album-offline', 'downloaded');
  await insert('playlist-1', 'downloaded');
  await insert('playlist-2', null);
  expect(await load()).toEqual([
    'favorites',
    'album-offline',
    'playlist-1',
    'downloaded',
    'playlist-2',
  ]);
});

it('ignores repeated drops and stale targets while writes are queued', async () => {
  const write = jest.spyOn(File.prototype, 'write');
  await Promise.all([
    insert('playlist-1', 'favorites'),
    insert('playlist-1', 'downloaded'),
    toggle('favorites'),
    insert('artist-1', 'favorites'),
  ]);
  expect(await load()).toEqual(['playlist-1', 'downloaded']);
  expect(write).toHaveBeenCalledTimes(2);
});

it('keeps the chosen order of leading built-ins when pinning a new playlist', async () => {
  await toggle('playlist-1');
  await move('downloaded', 'favorites');
  await toggle('playlist-2');
  expect(await load()).toEqual([
    'downloaded',
    'favorites',
    'playlist-2',
    'playlist-1',
  ]);
});

it('preserves legacy pins and remembers built-in removals after the last pin is gone', async () => {
  await toggle('album-1');
  const [path, text] = [...File.files.entries()][0];
  const { owner } = JSON.parse(text);
  File.files.set(path, JSON.stringify({ owner, pins: { 'playlist-9': 42 } }));

  expect(await load()).toEqual([...defaults, 'playlist-9']);
  await toggle('favorites');
  expect(await load()).toEqual(['downloaded', 'playlist-9']);
  await removePinnedCollection(account, 'playlist-9');
  expect(await load()).toEqual(['downloaded']);
  await toggle('downloaded');
  expect(await load()).toEqual([]);
  expect(await loadPinnedCollections({ ...account, userId: 2 })).toEqual(
    defaults,
  );
  await toggle('downloaded');
  await toggle('favorites');
  expect(await load()).toEqual(defaults);
});

it('migrates v2 newest first, preserves explicit unpins and saves moves including built-ins', async () => {
  await toggle('album-1');
  const [path, text] = [...File.files.entries()][0];
  const { owner } = JSON.parse(text);
  File.files.set(
    path,
    JSON.stringify({
      version: 2,
      owner,
      pins: { downloaded: 1, 'playlist-2': 10, 'artist-5': 20, 'album-3': 30 },
    }),
  );
  expect(await load()).toEqual([
    'downloaded',
    'album-3',
    'artist-5',
    'playlist-2',
  ]);
  await move('playlist-2', 'downloaded');
  expect(await load()).toEqual([
    'playlist-2',
    'downloaded',
    'album-3',
    'artist-5',
  ]);
  await move('downloaded', 'artist-5');
  expect(await load()).toEqual([
    'playlist-2',
    'album-3',
    'artist-5',
    'downloaded',
  ]);
  await toggle('playlist-7');
  await removePinnedCollection(account, 'artist-5');
  expect(await load()).toEqual([
    'playlist-7',
    'playlist-2',
    'album-3',
    'downloaded',
  ]);
});

it('never loses unloaded pins and ignores moves involving a removed pin', async () => {
  await toggle('playlist-1');
  await toggle('album-offline');
  await move('playlist-1', 'favorites');
  expect(await load()).toEqual(['playlist-1', ...defaults, 'album-offline']);
  const write = jest.spyOn(File.prototype, 'write');
  await Promise.all([
    toggle('favorites'),
    move('favorites', 'downloaded'),
    move('downloaded', 'favorites'),
  ]);
  await move('playlist-1', 'playlist-1');
  expect(write).toHaveBeenCalledTimes(1);
  expect(await load()).toEqual(['playlist-1', 'downloaded', 'album-offline']);
});

it('isolates accounts and server origins while normalizing equivalent URLs', async () => {
  await toggle('artist-1');
  const pins = await move('artist-1', 'favorites');
  expect(await loadPinnedCollections({ ...account, userId: 2 })).toEqual(
    defaults,
  );
  expect(
    await loadPinnedCollections({ ...account, serverUrl: 'https://two.test' }),
  ).toEqual(defaults);
  expect(
    await loadPinnedCollections({ ...account, serverUrl: 'https://ONE.test/' }),
  ).toEqual(pins);
  expect(await loadPinnedCollections({ ...account, userId: null })).toEqual([]);
});

it('recovers from corrupt JSON and rejects duplicate or invalid keys', async () => {
  await toggle('artist-1');
  const [path, text] = [...File.files.entries()][0];
  const { owner } = JSON.parse(text);
  File.files.set(
    path,
    JSON.stringify({
      version: 3,
      owner,
      order: ['downloaded', 'downloaded', null, 'track-9', 'playlist-2'],
    }),
  );
  expect(await load()).toEqual(['downloaded', 'playlist-2']);
  File.files.set(path, '{');
  expect(await load()).toEqual(defaults);
  await toggle('playlist-2');
  expect(await load()).toEqual([...defaults, 'playlist-2']);
});

it('serializes overlapping toggles, moves and the following read', async () => {
  const results = await Promise.all([
    toggle('artist-1'),
    toggle('album-1'),
    move('album-1', 'favorites'),
    toggle('artist-1'),
    load(),
  ]);
  expect(results.at(-1)).toEqual(['album-1', ...defaults]);
});

it('keeps the last snapshot, cleans temp files, and resumes the queue after a write error', async () => {
  const pins = await toggle('artist-1');
  jest
    .spyOn(File.prototype, 'move')
    .mockRejectedValueOnce(new Error('disk full'));
  await expect(move('artist-1', 'favorites')).rejects.toThrow('disk full');
  expect([...File.files.keys()].some((path) => path.endsWith('.tmp'))).toBe(
    false,
  );
  expect(await load()).toEqual(pins);
  expect(await toggle('artist-1')).toEqual(defaults);
});

it('removes an existing pin cleanly and no-ops when the key is not pinned', async () => {
  await toggle('playlist-7');
  await toggle('album-3');
  const writeSpy = jest.spyOn(File.prototype, 'write');
  expect(await removePinnedCollection(account, 'playlist-999')).toEqual([
    ...defaults,
    'album-3',
    'playlist-7',
  ]);
  expect(writeSpy).not.toHaveBeenCalled();
  expect(await removePinnedCollection(account, 'playlist-7')).toEqual([
    ...defaults,
    'album-3',
  ]);
  expect(writeSpy).toHaveBeenCalledTimes(1);
  expect(await load()).toEqual([...defaults, 'album-3']);
});
