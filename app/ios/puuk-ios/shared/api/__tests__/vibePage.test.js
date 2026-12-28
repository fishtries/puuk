import { authFetch, getAuthSessionGeneration } from '../api';
import { getVibePage } from '../vibePage';

jest.mock('../api', () => ({
  authFetch: jest.fn(),
  getAuthSessionGeneration: jest.fn(() => 1),
  SERVER_URL: 'https://music.test',
}));

const request = {
  session_id: 'one',
  request_id: 'two',
  vibe: 'artist',
  artist_id: 'band',
  cursor: 'current',
  current_id: 'playing',
  queued_ids: ['manual'],
  exclude_ids: ['removed'],
  events: [],
  limit: 8,
};
const track = {
  id: 'next',
  wave_trace: { source: 'artist', anchor_id: 'seed' },
};
const ready = {
  ...request,
  next_cursor: 'after',
  tracks: [track],
  status: 'ready',
};
const respond = (page) =>
  authFetch.mockResolvedValueOnce({ ok: true, json: async () => page });

test('posts a frozen body with its abort signal, hydrates a scoped page and recognizes exhaustion', async () => {
  const { signal } = new AbortController();
  respond(ready);
  const page = await getVibePage(request, signal);
  expect(authFetch).toHaveBeenCalledWith(
    '/api/wave/v2/page',
    expect.objectContaining({
      signal,
      method: 'POST',
      retry: 0,
      body: request,
    }),
  );
  expect(page.tracks[0]).toMatchObject({
    ...track,
    coverArt: 'https://music.test/api/cover/next',
  });
  respond({ ...ready, next_cursor: null, tracks: [], status: 'exhausted' });
  expect((await getVibePage(request)).tracks).toEqual([]);
});

test.each([
  { session_id: 'wrong' },
  { request_id: 'wrong' },
  { artist_id: 'wrong' },
  { vibe: 'wave' },
  { cursor: null },
  { next_cursor: 'current' },
  { next_cursor: null },
  { tracks: [] },
  { status: 'exhausted' },
  { tracks: [track, track] },
  { tracks: [null] },
  { tracks: [{ ...track, id: 'playing' }] },
  { tracks: [{ ...track, id: 'manual' }] },
  { tracks: [{ ...track, id: 'removed' }] },
  { tracks: [{ ...track, wave_trace: { source: 'wave' } }] },
])('rejects a mismatched page %p', async (change) => {
  respond({ ...ready, ...change });
  await expect(getVibePage(request)).rejects.toMatchObject({ status: 409 });
});

test('preserves HTTP errors and refuses results decoded after logout', async () => {
  authFetch.mockResolvedValueOnce({ ok: false, status: 404 });
  await expect(getVibePage(request)).rejects.toMatchObject({ status: 404 });
  getAuthSessionGeneration.mockReturnValueOnce(1).mockReturnValueOnce(2);
  respond(ready);
  await expect(getVibePage(request)).rejects.toMatchObject({
    name: 'AbortError',
  });
});
