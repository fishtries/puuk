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
const load = () => loadPinnedCollections(account);
const toggle = (key) => togglePinnedCollection(account, key);

beforeEach(() => File.files.clear());
afterEach(() => jest.restoreAllMocks());

it('starts empty, persists typed keys, and removes only the selected pin', async () => {
  expect(await load()).toEqual({});
  jest.spyOn(Date, 'now').mockReturnValue(100);
  await toggle('album-1');
  await toggle('playlist-1');
  await toggle('artist-1');
  expect(await load()).toEqual({
    'album-1': 100,
    'playlist-1': 101,
    'artist-1': 102,
  });
  await toggle('playlist-1');
  expect(await load()).toEqual({ 'album-1': 100, 'artist-1': 102 });
});

it('isolates accounts and server origins while normalizing equivalent URLs', async () => {
  const pins = await toggle('artist-1');
  expect(await loadPinnedCollections({ ...account, userId: 2 })).toEqual({});
  expect(
    await loadPinnedCollections({ ...account, serverUrl: 'https://two.test' }),
  ).toEqual({});
  expect(
    await loadPinnedCollections({ ...account, serverUrl: 'https://ONE.test/' }),
  ).toEqual(pins);
  expect(await loadPinnedCollections({ ...account, userId: null })).toEqual({});
});

it('recovers from corrupt JSON on the next toggle', async () => {
  await toggle('artist-1');
  File.files.set([...File.files.keys()][0], '{');
  expect(await load()).toEqual({});
  await toggle('playlist-2');
  expect(await load()).toEqual({ 'playlist-2': expect.any(Number) });
});

it('serializes overlapping toggles and the following read', async () => {
  const results = await Promise.all([
    toggle('artist-1'),
    toggle('album-1'),
    toggle('artist-1'),
    load(),
  ]);
  expect(results[3]).toEqual({ 'album-1': expect.any(Number) });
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
  expect(await toggle('artist-1')).toEqual({});
});

it('removes an existing pin cleanly and no-ops when the key is not pinned', async () => {
  await toggle('playlist-7');
  await toggle('album-3');
  const writeSpy = jest.spyOn(File.prototype, 'write');
  expect(await removePinnedCollection(account, 'playlist-999')).toEqual({
    'playlist-7': expect.any(Number),
    'album-3': expect.any(Number),
  });
  expect(writeSpy).not.toHaveBeenCalled();

  expect(await removePinnedCollection(account, 'playlist-7')).toEqual({
    'album-3': expect.any(Number),
  });
  expect(writeSpy).toHaveBeenCalledTimes(1);
  expect(await load()).toEqual({ 'album-3': expect.any(Number) });
});
