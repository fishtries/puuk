import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { fetchGenreCatalog, fetchGenreMix, type Genre } from '../genreMixes.ts';
import { ApiRequestError } from '../client.ts';

const genre: Genre = {
  id: 'electronic',
  kind: 'family',
  name_ru: 'Электроника',
  name_en: 'Electronic',
  track_count: 2,
  aliases: ['Electronic', 'Электроника'],
  parent_id: null,
};
const style: Genre = { ...genre, kind: 'style', id: 'house', parent_id: genre.id };

describe('Жанровые миксы', () => {
  it('не хранит в кэше полный индекс треков, сохраняет оба вида жанров', async (t) => {
    const catalog = { families: [genre], styles: [style] };
    t.mock.method(globalThis, 'fetch', (url: string) => {
      assert.equal(url, '/api/genre-mixes/catalog');
      return Response.json({ ...catalog, memberships: { a: ['house'] } });
    });
    assert.deepEqual(await fetchGenreCatalog(), catalog);
  });

  it('запрашивает нужный жанр или стиль и сохраняет серверный порядок треков', async (t) => {
    const tracks = [{ id: 'b' }, { id: 'a' }];
    const calls: object[] = [];
    t.mock.method(globalThis, 'fetch', (url: string, options: RequestInit) => {
      assert.equal(url, '/api/genre-mixes/page');
      assert.equal(options.method, 'POST');
      calls.push(JSON.parse(String(options.body)));
      return Response.json({ tracks, exhausted: true, next_cursor: null });
    });
    assert.deepEqual(await fetchGenreMix(genre, 'run-a'), tracks);
    assert.deepEqual(await fetchGenreMix(style, 'run-b'), tracks);
    assert.deepEqual(calls, [
      { kind: 'family', id: 'electronic', run_id: 'run-a', limit: 100 },
      { kind: 'style', id: 'house', run_id: 'run-b', limit: 100 },
    ]);
  });

  it('отличает пустой результат от ошибки и не отправляет отменённый запрос', async (t) => {
    const request = t.mock.method(globalThis, 'fetch', () => Response.json({ tracks: [] }));
    assert.deepEqual(await fetchGenreMix(genre, 'empty'), []);
    await assert.rejects(fetchGenreMix(genre, 'cancelled', AbortSignal.abort()));
    assert.equal(request.mock.callCount(), 1);
    request.mock.mockImplementation(() => new Response(null, { status: 503 }));
    await assert.rejects(fetchGenreMix(genre, 'failed'), ApiRequestError);
  });
});
