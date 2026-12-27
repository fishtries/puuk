import { Request, Response } from 'whatwg-fetch';
import {
  SERVER_URL, addSessionListener, authFetch, getAuthSessionGeneration, getCachedUser,
} from '../api';
import { clearFavoritesResponse, fetchConditionalJson, fetchFavorites, fetchFavoritesPreview, fetchOutboxFavorites } from '../conditionalJson';

jest.mock('../api', () => ({
  SERVER_URL: 'https://one.test',
  addSessionListener: jest.fn(),
  authFetch: jest.fn(),
  getAuthSessionGeneration: jest.fn(),
  getCachedUser: jest.fn(),
}));

const endSession = addSessionListener.mock.calls[0][0];
const owner = { origin: SERVER_URL, userId: 7 };
const url = SERVER_URL + '/api/favorites';
const tag = 'W/"' + 'a'.repeat(64) + '"';
const newer = 'W/"' + 'b'.repeat(64) + '"';
const tracks = [{ id: 'one', artists: [{ name: 'Artist' }], is_liked: true }];
const full = (data = tracks, etag = tag) =>
  new Response(JSON.stringify(data), { status: 200, headers: { ETag: etag } });
const hit = (etag = tag) => new Response(null, { status: 304, headers: { ETag: etag } });
const sentTag = (index = -1) => authFetch.mock.calls.at(index)[1]?.headers?.['If-None-Match'];
const ratingsRead = options => fetchFavorites(owner, options, url, 'outbox');
const preview = async options => (await fetchFavoritesPreview(owner, options)).tracks;

function delayResponse() {
  let release;
  authFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  return response => release(response);
}

beforeEach(() => {
  clearFavoritesResponse();
  authFetch.mockReset();
  getAuthSessionGeneration.mockReturnValue(3);
  getCachedUser.mockReturnValue({ id: 7 });
});

test('outbox and relative reads share only the wire data, with a stable URL in React Native fetch', async () => {
  const request = { retry: 0, timeout: 1234, signal: new AbortController().signal };
  const confirmation = hit();
  authFetch.mockResolvedValueOnce(full()).mockResolvedValueOnce(confirmation);
  const initial = await fetchFavorites(owner, request, url);
  initial[0].artists[0].name = 'Renamed';
  initial[0].is_liked = false;
  expect(await fetchFavorites({ ...owner, userId: '7' })).toEqual(tracks);
  expect(confirmation.bodyUsed).toBe(false);
  expect(authFetch.mock.calls[0][1]).toMatchObject(request);
  expect(sentTag(0)).toBeUndefined();
  expect(sentTag()).toBe(tag);
  for (const [, options] of authFetch.mock.calls) {
    const nativeRequest = new Request(url, options);
    expect(nativeRequest.url).toBe(url);
    expect(nativeRequest.headers.get('X-Puuk-Revalidate')).toBe('1');
    expect(nativeRequest.headers.get('Cache-Control')).toBe('no-cache');
  }
});

test('a validator is scoped to the representation, account, origin and login generation', async () => {
  authFetch.mockImplementation(async () => full());
  const path = '/api/playlists/8';
  const { validator } = await fetchConditionalJson(path);
  const check = async (endpoint, previous) => {
    await fetchConditionalJson(endpoint, {}, previous);
    expect(sentTag()).toBeUndefined();
  };
  await check('/api/playlists/9', validator);
  await check(path + '?v=2', validator);
  await check(path, { ...validator, origin: 'https://other.test' });
  await check(path, { ...validator, etag: '*' });
  getCachedUser.mockReturnValue({ id: 8 });
  await check(path, validator);
  getCachedUser.mockReturnValue({ id: 7 });
  getAuthSessionGeneration.mockReturnValue(5);
  await check(path, validator);
});

test('another profile never issues a favorites GET on behalf of this one', async () => {
  for (const other of [{ ...owner, userId: 9 }, { ...owner, origin: 'https://two.test' }]) {
    await expect(fetchFavorites(other)).rejects.toMatchObject({ name: 'AbortError' });
  }
  expect(authFetch).not.toHaveBeenCalled();
});

test.each([undefined, 'wrong', '*', 'W/"123"'])('ignores a non-protocol ETag %s', async etag => {
  authFetch.mockImplementation(async () =>
    new Response('[]', { status: 200, headers: etag ? { ETag: etag } : {} }));
  expect(await fetchFavorites(owner)).toEqual([]);
  expect(await fetchFavorites(owner)).toEqual([]);
  expect(sentTag()).toBeUndefined();
});

test('a mismatched 304 retries once without a validator and preserves cancellation and retry options', async () => {
  const request = { signal: new AbortController().signal, retry: 0 };
  authFetch.mockResolvedValueOnce(full()).mockResolvedValueOnce(hit(newer)).mockResolvedValueOnce(full([]));
  await fetchFavorites(owner);
  expect(await fetchFavorites(owner, request)).toEqual([]);
  expect(authFetch).toHaveBeenLastCalledWith('/api/favorites', {
    ...request, headers: { 'Cache-Control': 'no-cache' },
  });
  expect(sentTag(1)).toBe(tag);
  authFetch.mockResolvedValue(hit());
  await expect(fetchFavorites(owner)).rejects.toMatchObject({ status: 304 });
  expect(authFetch).toHaveBeenCalledTimes(5);
  expect(sentTag(3)).toBeUndefined();
});

test('favorites bypass the native cache even without a profile or tag', async () => {
  getCachedUser.mockReturnValue(null);
  authFetch.mockResolvedValueOnce(full());
  expect(await preview()).toEqual(tracks);
  expect(authFetch.mock.calls[0][1].headers).toEqual({ 'Cache-Control': 'no-cache' });
});

test.each([true, false])('a home preview reads only the concurrent outbox body, tagged=%s', async tagged => {
  const data = [{ ...tracks[0], title: 'x'.repeat(2 * 1024 * 1024) }];
  const release = delayResponse();
  const outbox = ratingsRead();
  const shelf = preview();
  expect(authFetch).toHaveBeenCalledTimes(1);
  release(tagged ? full(data) : new Response(JSON.stringify(data)));
  const [source, copy] = await Promise.all([outbox, shelf]);
  source[0].artists[0].name = 'Changed';
  expect(copy).toEqual(data);
  authFetch.mockResolvedValueOnce(full([]));
  expect(await preview()).toEqual([]);
  expect(sentTag()).toBeUndefined();
});

test('only revalidation of the very same body can reuse the outbox projection', async () => {
  authFetch.mockResolvedValueOnce(full()).mockResolvedValueOnce(hit())
    .mockResolvedValueOnce(full([{ id: 'different' }])).mockResolvedValueOnce(full());
  const first = await fetchOutboxFavorites(owner);
  const key = first.key;
  expect(key).toBeDefined();
  first.tracks[0].artists[0].name = 'edited';
  const second = await fetchOutboxFavorites(owner);
  expect(second.tracks).toEqual(tracks);
  expect(second.key).toBe(key);
  // A new 200 replaces the body even if its validator was reused.
  expect((await fetchOutboxFavorites(owner)).key).not.toBe(key);
  clearFavoritesResponse();
  expect((await fetchOutboxFavorites(owner)).key).not.toBe(key);
});

test('no response identity for unvalidated bodies or bodies above the size limit', async () => {
  authFetch.mockResolvedValueOnce(new Response(JSON.stringify(tracks), { status: 200 }))
    .mockResolvedValueOnce(full([{ id: 'huge', title: 'a'.repeat(2 * 1024 * 1024) }]));
  expect((await fetchOutboxFavorites(owner)).key).toBeUndefined();
  expect((await fetchOutboxFavorites(owner)).key).toBeUndefined();
});

test('a preview can share a validated 304 but cannot mutate the retained body', async () => {
  authFetch.mockResolvedValueOnce(full()).mockResolvedValueOnce(hit()).mockResolvedValueOnce(hit());
  await fetchFavorites(owner);
  const [source, copy] = await Promise.all([ratingsRead(), preview()]);
  expect(authFetch).toHaveBeenCalledTimes(2);
  copy[0].artists[0].name = 'Altered';
  expect(source).toEqual(tracks);
  expect(await fetchFavorites(owner)).toEqual(tracks);
  expect(sentTag()).toBe(tag);
});

test('outbox always fetches after mutations even when a home preview started first', async () => {
  const release = delayResponse();
  const shelf = preview();
  authFetch.mockResolvedValueOnce(full([], newer));
  expect(await ratingsRead()).toEqual([]);
  release(full());
  await expect(shelf).rejects.toMatchObject({ name: 'AbortError' });
  authFetch.mockResolvedValueOnce(hit(newer));
  expect(await fetchFavorites(owner)).toEqual([]);
  expect(sentTag()).toBe(newer);
});

test('a departing preview does not abort the in-flight outbox refresh', async () => {
  const release = delayResponse();
  const source = new AbortController();
  const consumer = new AbortController();
  const outbox = ratingsRead({ signal: source.signal });
  const shelf = preview({ signal: consumer.signal });
  consumer.abort();
  await expect(shelf).rejects.toMatchObject({ name: 'AbortError' });
  expect(source.signal.aborted).toBe(false);
  release(full());
  expect(await outbox).toEqual(tracks);
  expect(authFetch).toHaveBeenCalledTimes(1);
});

test('cancelling the outbox lets the remaining preview retry without waiting for the old body', async () => {
  const release = delayResponse();
  const source = new AbortController();
  const consumer = new AbortController();
  const outbox = ratingsRead({ signal: source.signal });
  const shelf = preview({ signal: consumer.signal });
  authFetch.mockResolvedValueOnce(full([], newer));
  source.abort();
  expect(await shelf).toEqual([]);
  expect(authFetch.mock.calls.at(-1)[1].signal).toBe(consumer.signal);
  release(full());
  await expect(outbox).rejects.toMatchObject({ name: 'AbortError' });
});

test('temporary failures allow an independent preview retry, unauthorized reads do not', async () => {
  authFetch.mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce(full());
  const failed = ratingsRead();
  const shelf = preview();
  await expect(failed).rejects.toThrow('timeout');
  expect(await shelf).toEqual(tracks);
  authFetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
  const denied = ratingsRead();
  const other = preview();
  await expect(denied).rejects.toMatchObject({ status: 401 });
  await expect(other).rejects.toMatchObject({ status: 401 });
  expect(authFetch).toHaveBeenCalledTimes(3);
});

test.each(['clear', 'newer read', 'new outbox', 'logout', 'owner'])('a late outbox body cannot populate a preview after %s', async cause => {
  const release = delayResponse();
  const outbox = ratingsRead();
  const shelf = preview();
  if (cause === 'clear') clearFavoritesResponse();
  const renewed = cause === 'newer read' || cause === 'new outbox';
  if (renewed) {
    authFetch.mockResolvedValueOnce(full([], newer));
    expect(await (cause === 'new outbox' ? ratingsRead() : fetchFavorites(owner))).toEqual([]);
  }
  if (cause === 'logout') getAuthSessionGeneration.mockReturnValue(9);
  if (cause === 'owner') getCachedUser.mockReturnValue({ id: 'other' });
  release(full());
  const [primary, copy] = await Promise.allSettled([outbox, shelf]);
  expect(copy).toMatchObject({ status: 'rejected', reason: { name: 'AbortError' } });
  expect(primary.status).toBe(['logout', 'owner'].includes(cause) ? 'rejected' : 'fulfilled');
  expect(authFetch).toHaveBeenCalledTimes(renewed ? 2 : 1);
});

test('never converts a 401 or malformed JSON into cached favorites', async () => {
  authFetch.mockResolvedValueOnce(full())
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockResolvedValueOnce(new Response('[', { status: 200, headers: { ETag: tag } }))
    .mockResolvedValueOnce(full({ error: 'wrong shape' }))
    .mockResolvedValueOnce(full([]));
  await fetchFavorites(owner);
  await expect(fetchFavorites(owner)).rejects.toMatchObject({ status: 401 });
  await expect(fetchFavorites(owner)).rejects.toBeInstanceOf(SyntaxError);
  expect(await fetchFavorites(owner)).toEqual({ error: 'wrong shape' });
  expect(await fetchFavorites(owner)).toEqual([]);
  expect([sentTag(2), sentTag(3), sentTag(4)]).toEqual([undefined, undefined, undefined]);
});

test('oversized collections are delivered in full and not held for revalidation', async () => {
  const large = [{ id: 'one', title: 'x'.repeat(2 * 1024 * 1024) }];
  authFetch.mockResolvedValueOnce(full(large)).mockResolvedValueOnce(full([]));
  expect(await fetchFavorites(owner)).toEqual(large);
  await fetchFavorites(owner);
  expect(sentTag()).toBeUndefined();
});

test('a slower first response cannot replace the last requested snapshot', async () => {
  let release;
  authFetch.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(full([], newer)).mockResolvedValueOnce(hit(newer));
  const pending = fetchFavorites(owner);
  await fetchFavorites(owner);
  release(full());
  expect(await pending).toEqual(tracks);
  expect(await fetchFavorites(owner)).toEqual([]);
  expect(sentTag()).toBe(newer);
});

test('a 304 belongs to the exact body that was validated, including during an overlapping full response', async () => {
  let release;
  authFetch.mockResolvedValueOnce(full())
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce(full([], newer)).mockResolvedValueOnce(hit(newer));
  await fetchFavorites(owner);
  const pending = fetchFavorites(owner);
  await fetchFavorites(owner);
  release(hit());
  expect(await pending).toEqual(tracks);
  expect(await fetchFavorites(owner)).toEqual([]);
  expect(sentTag()).toBe(newer);
});

test('clearing while a GET is pending fences the write, and ending a session releases the next body', async () => {
  authFetch.mockImplementation(async () => full());
  const pending = fetchFavorites(owner);
  clearFavoritesResponse();
  await pending;
  await fetchFavorites(owner);
  expect(sentTag()).toBeUndefined();
  endSession('logout');
  await fetchFavorites(owner);
  expect(sentTag()).toBeUndefined();
});

test('a 304 received after logout cannot reuse the previous account data or trigger a fallback', async () => {
  authFetch.mockResolvedValueOnce(full()).mockResolvedValueOnce(hit());
  await fetchFavorites(owner);
  const pending = fetchFavorites(owner);
  getAuthSessionGeneration.mockReturnValue(4);
  endSession('logout');
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(authFetch).toHaveBeenCalledTimes(2);
});

test.each(['text', 'json'])('rechecks the session after reading %s', async method => {
  const response = method === 'text' ? full() : new Response('[]');
  response[method] = async () => {
    getCachedUser.mockReturnValue(null);
    return method === 'text' ? '[]' : [];
  };
  authFetch.mockResolvedValueOnce(response);
  await expect(fetchFavorites(owner)).rejects.toMatchObject({ name: 'AbortError' });
});

test('a cancelled full response never seeds the next request', async () => {
  const controller = new AbortController();
  authFetch.mockImplementation(async () => full());
  const pending = fetchFavorites(owner, { signal: controller.signal });
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  await fetchFavorites(owner);
  expect(sentTag()).toBeUndefined();
});
