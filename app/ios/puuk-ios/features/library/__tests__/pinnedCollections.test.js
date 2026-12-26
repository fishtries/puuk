import { File } from 'expo-file-system';
import {
  loadPinnedCollections,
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
const defaults = { favorites: 1, downloaded: 1 };
const load = () => loadPinnedCollections(account);
const toggle = (key) => togglePinnedCollection(account, key);

beforeEach(() => File.files.clear());
afterEach(() => jest.restoreAllMocks());

it('starts with both built-ins, persists typed keys, and removes only the selected pin', async () => {
  expect(await load()).toEqual(defaults);
  jest.spyOn(Date, 'now').mockReturnValue(100);
  await toggle('album-1');
  await toggle('playlist-1');
  await toggle('artist-1');
  expect(await load()).toEqual({
    ...defaults,
    'album-1': 100,
    'playlist-1': 101,
    'artist-1': 102,
  });
  await toggle('playlist-1');
  expect(await load()).toEqual({
    ...defaults,
    'album-1': 100,
    'artist-1': 102,
  });
});

it('preserves legacy pins and remembers built-in removals after the last pin is gone', async () => {
  await toggle('album-1');
  const [path, text] = [...File.files.entries()][0];
  const { owner } = JSON.parse(text);
  File.files.set(path, JSON.stringify({ owner, pins: { 'playlist-9': 42 } }));

  expect(await load()).toEqual({ ...defaults, 'playlist-9': 42 });
  await toggle('favorites');
  expect(await load()).toEqual({ downloaded: 1, 'playlist-9': 42 });
  await removePinnedCollection(account, 'playlist-9');
  expect(await load()).toEqual({ downloaded: 1 });
  await toggle('downloaded');
  expect(await load()).toEqual({});
  expect(await loadPinnedCollections({ ...account, userId: 2 })).toEqual(
    defaults,
  );
  await toggle('downloaded');
  await toggle('favorites');
  expect(await load()).toEqual({
    favorites: expect.any(Number),
    downloaded: expect.any(Number),
  });
});

it('isolates accounts and server origins while normalizing equivalent URLs', async () => {
  const pins = await toggle('artist-1');
  expect(await loadPinnedCollections({ ...account, userId: 2 })).toEqual(
    defaults,
  );
  expect(
    await loadPinnedCollections({ ...account, serverUrl: 'https://two.test' }),
  ).toEqual(defaults);
  expect(
    await loadPinnedCollections({ ...account, serverUrl: 'https://ONE.test/' }),
  ).toEqual(pins);
  expect(await loadPinnedCollections({ ...account, userId: null })).toEqual({});
});

it('recovers from corrupt JSON on the next toggle', async () => {
  await toggle('artist-1');
  File.files.set([...File.files.keys()][0], '{');
  expect(await load()).toEqual(defaults);
  await toggle('playlist-2');
  expect(await load()).toEqual({
    ...defaults,
    'playlist-2': expect.any(Number),
  });
});

it('serializes overlapping toggles and the following read', async () => {
  const results = await Promise.all([
    toggle('artist-1'),
    toggle('album-1'),
    toggle('artist-1'),
    load(),
  ]);
  expect(results[3]).toEqual({ ...defaults, 'album-1': expect.any(Number) });
});

it('keeps the last snapshot, cleans temp files, and resumes the queue after a write error', async () => {
  const pins = await toggle('artist-1');
  jest
    .spyOn(File.prototype, 'move')
    .mockRejectedValueOnce(new Error('disk full'));
  await expect(toggle('artist-1')).rejects.toThrow('disk full');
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
  expect(await removePinnedCollection(account, 'playlist-999')).toEqual({
    ...defaults,
    'playlist-7': expect.any(Number),
    'album-3': expect.any(Number),
  });
  expect(writeSpy).not.toHaveBeenCalled();

  expect(await removePinnedCollection(account, 'playlist-7')).toEqual({
    ...defaults,
    'album-3': expect.any(Number),
  });
  expect(writeSpy).toHaveBeenCalledTimes(1);
  expect(await load()).toEqual({ ...defaults, 'album-3': expect.any(Number) });
});
