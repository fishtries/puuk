import { authFetch, getAuthSessionGeneration, SERVER_URL } from '../api';
import { getOfflineSession, isOfflineSessionCurrent } from '../../../offline/session';
import { localGenreCatalog, localGenrePage, saveGenreProjection } from '../../../offline/genreMixes';
import { getGenreCatalog, getGenrePage, getTrackAuroraHint, searchGenreStyles } from '../genreMixes';

jest.mock('../api', () => ({
  authFetch: jest.fn(),
  getAuthSessionGeneration: jest.fn(() => 1),
  SERVER_URL: 'https://example.test',
}));
jest.mock('../../../offline/session', () => ({
  getOfflineSession: jest.fn(() => null),
  isOfflineSessionCurrent: jest.fn(() => true),
}));
jest.mock('../../../offline/genreMixes', () => ({
  localGenreCatalog: jest.fn(), localGenrePage: jest.fn(), saveGenreProjection: jest.fn(),
}));

const catalog = {
  version: 'rev-1',
  families: [{ kind: 'family', id: 'electronic', name_ru: 'Электроника', name_en: 'Electronic', aliases: [], track_count: 2, parent_id: null }],
  styles: [{ kind: 'style', id: 'jungle', name_ru: 'Джангл', name_en: 'Jungle', aliases: ['Jungle'], track_count: 2, parent_id: 'electronic' }],
  memberships: { '1': ['jungle'] },
};

beforeEach(() => jest.clearAllMocks());

test('fetches the palette and style together and discards a late response after cancellation', async () => {
  const { signal } = new AbortController();
  const hint = { aurora_family: 'hip-hop', aurora_style: 'Cloud Rap' };
  authFetch.mockResolvedValue({ ok: true, json: async () => hint });
  await expect(getTrackAuroraHint('song 1', signal)).resolves.toEqual(hint);
  expect(authFetch).toHaveBeenCalledWith('/api/genre-mixes/aurora/song%201', expect.objectContaining({
    signal, background: true, retry: 0,
  }));
  const controller = new AbortController();
  const result = getTrackAuroraHint('song 2', controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ name: 'AbortError' });
});

test('search resolves Russian and original-name aliases independent of case', () => {
  expect(searchGenreStyles(catalog, 'джангл')).toEqual(catalog.styles);
  expect(searchGenreStyles(catalog, 'JUNGLE')).toEqual(catalog.styles);
  expect(searchGenreStyles(catalog, '')).toEqual([]);
});

test('style lookup preserves order, identity and Unicode substring rules on a reused catalog', () => {
  const first = { id: 'a', name_ru: 'Рок', name_en: 'Rock', aliases: ['  ＣＡＦÉ  ', 'A  B'] };
  const second = { id: 'b', name_ru: 'Поп', name_en: 'Pop', aliases: ['cafe\u0301 noir'] };
  const source = { styles: [second, first, second] };
  const hits = searchGenreStyles(source, '  aFe\u0301  ');
  expect(hits).toEqual(source.styles);
  expect(hits[1]).toBe(first);
  expect(searchGenreStyles(source, 'a b')).toEqual([]);
  expect(searchGenreStyles(source, 'a  b')).toEqual([first]);
  expect(searchGenreStyles(source, 'кrock')).toEqual([]);
  expect(searchGenreStyles(source, '   ')).toEqual([]);
  second.aliases[0] = 'House';
  first.name_ru = 'Хаус';
  expect(searchGenreStyles(source, 'afé')).toEqual([first]);
  expect(searchGenreStyles(source, 'ХАУ')).toEqual([first]);
  expect(searchGenreStyles({ styles: [{ ...first, name_en: 'New' }] }, 'rock')).toEqual([]);
});

test('non-object entries cannot break the search or enter the name cache', () => {
  const rock = { name_en: 'Rock' };
  const source = { styles: ['legacy', null, 3, rock, false] };
  expect(searchGenreStyles(source, 'rock')).toEqual([rock]);
  expect(searchGenreStyles(source, 'ro')[0]).toBe(rock);
});

test('typing folds only the new query after preparing the same names once', () => {
  const source = { styles: [{ name_ru: 'Джаз', name_en: 'Jazz', aliases: ['Bebop'] }] };
  const normalize = jest.spyOn(String.prototype, 'normalize');
  try {
    searchGenreStyles(source, 'be');
    normalize.mockClear();
    const hits = searchGenreStyles(source, 'beb');
    expect(normalize).toHaveBeenCalledTimes(1);
    expect(hits).toEqual(source.styles);
  } finally {
    normalize.mockRestore();
  }
});

test('online catalog validates and saves the synchronized projection for its owner', async () => {
  const session = { owner: { origin: SERVER_URL, userId: 'u1' } };
  getOfflineSession.mockReturnValue(session);
  authFetch.mockResolvedValue({ ok: true, json: async () => catalog });
  saveGenreProjection.mockResolvedValue(undefined);

  await expect(getGenreCatalog()).resolves.toEqual(catalog);
  expect(authFetch).toHaveBeenCalledWith('/api/genre-mixes/catalog', expect.objectContaining({ signal: undefined }));
  expect(saveGenreProjection).toHaveBeenCalledWith(catalog, session, expect.any(Function), expect.any(Function));
});

test('online page posts the opaque cursor request and normalizes returned tracks', async () => {
  const request = { kind: 'style', id: 'jungle', limit: 20, run_id: 'run-1', cursor: null, exclude_ids: [] };
  authFetch.mockResolvedValue({ ok: true, json: async () => ({ tracks: [{ id: '1' }], exhausted: true, next_cursor: null }) });

  await expect(getGenrePage(request)).resolves.toMatchObject({
    exhausted: true, next_cursor: null, tracks: [{ id: '1', track_id: '1', title: 'Unknown Track' }],
  });
  expect(authFetch).toHaveBeenCalledWith('/api/genre-mixes/page', expect.objectContaining({ method: 'POST', body: request }));
});

test('offline catalog and page use the current session local projection', async () => {
  const session = { owner: { origin: SERVER_URL, userId: 'u1' } };
  getOfflineSession.mockReturnValue(session);
  localGenreCatalog.mockResolvedValue(catalog);
  localGenrePage.mockResolvedValue({ tracks: [], exhausted: true, next_cursor: null });

  await expect(getGenreCatalog({ offline: true })).resolves.toEqual(catalog);
  await expect(getGenrePage({ kind: 'family', id: 'electronic', limit: 10, run_id: 'run-2' }, { offline: true }))
    .resolves.toEqual({ tracks: [], exhausted: true, next_cursor: null });
  expect(authFetch).not.toHaveBeenCalled();
  expect(localGenrePage).toHaveBeenCalledWith(expect.objectContaining({ run_id: 'run-2' }), session, expect.any(Function));
});

test('rejects malformed or non-progressing page responses', async () => {
  authFetch.mockResolvedValue({ ok: true, json: async () => ({ tracks: [], exhausted: false, next_cursor: 'cursor' }) });
  await expect(getGenrePage({ kind: 'family', id: 'electronic', limit: 10, run_id: 'run-3' })).rejects.toThrow('Invalid genre page');
});
