import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ApiRequestError } from '../../../api/client.ts';
import { resyncTrack, updateTrackMetadata } from '../../../api/tracks.ts';
import type { Track } from '../../../types/track.ts';
import { metadataFields, trackFields, trackPatch } from '../trackEdit.ts';

const track: Track = {
  id: 't1', title: 'Original', artist: 'A / B', album_artist: 'A', duration: 100,
  artists: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
  album_track_position: 1, year: 2020, comment: 'Keep',
};
const keep = { action: 'keep' } as const;

describe('Tag editor patches', () => {
  it('applies search results and LRC together without sending provider or library credits', () => {
    const fields = metadataFields({
      artist: 'Provider', title: 'Corrected', album: 'Release', year: '2026', genre: '',
      track_number: 2, disc_number: '1/2', source: 'test',
    });
    const url = 'https://fixture.invalid/art.jpg';
    const lyrics = '[00:00.10]Тест\n';
    const patch = trackPatch(trackFields(track), { ...fields, lyrics }, { action: 'replace', url });
    assert.deepEqual(patch, {
      title: 'Corrected', album: 'Release', year: '2026', track_number: '2',
      album_track_position: 2, disc_number: '1/2', lyrics, cover_action: 'replace', cover_url: url,
    });
  });

  it('never clears missing details and distinguishes explicit field clears from unchanged values', () => {
    const initial = trackFields(track);
    assert.deepEqual(trackPatch(initial, { title: ' Original ', year: '2020', track_number: '1' }, keep), {});
    assert.deepEqual(trackPatch(initial, { genre: 'Ambient' }, keep), { genre: 'Ambient' });
    const full = trackFields({ ...track, lyrics: 'Тест' });
    assert.deepEqual(trackPatch(full, { lyrics: '', comment: '', track_number: '' }, keep), {
      lyrics: '', comment: null, track_number: null, album_track_position: null,
    });
    assert.deepEqual(trackPatch(full, { track_number: '8/12' }, keep), {
      track_number: '8/12', album_track_position: 8,
    });
  });

  it('keeps manual artist-only edits separate and never mixes cover sources', () => {
    const fields = trackFields({ ...track, artist: 'A', artists: track.artists?.slice(0, 1) });
    assert.deepEqual(trackPatch(fields, { artist: 'New' }, keep), { artist: 'New' });
    assert.deepEqual(trackPatch(fields, {}, { action: 'remove' }), { cover_action: 'remove' });
    assert.deepEqual(trackPatch(fields, {}, {
      action: 'replace', dataUrl: 'data:image/jpeg;base64,YWJj', mime: 'image/jpeg',
    }), { cover_action: 'replace', cover_base64: 'YWJj', cover_mime: 'image/jpeg' });
  });
});

describe('Track edit API', () => {
  const fetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = fetch; });

  it('unwraps the saved track for the player and the resynced track for the editor', async () => {
    const calls: string[] = [];
    globalThis.fetch = async (url, init) => {
      calls.push(`${init?.method} ${url}`);
      return Response.json({ status: 'success', track });
    };
    assert.deepEqual(await updateTrackMetadata('t1', { title: track.title }), track);
    assert.deepEqual(await resyncTrack('t1'), track);
    assert.deepEqual(calls, ['PATCH /api/tracks/t1', 'POST /api/tracks/t1/resync']);
  });

  it('never merges another ID and never retries a conflict', async () => {
    globalThis.fetch = async () => Response.json({ track });
    await assert.rejects(resyncTrack('t2'), /Unexpected track/);
    let calls = 0;
    globalThis.fetch = async () => {
      calls++;
      return Response.json({ detail: { code: 'structured_artists_required' } }, { status: 409 });
    };
    await assert.rejects(updateTrackMetadata('t1', { artist: 'C' }),
      (err: unknown) => err instanceof ApiRequestError && err.status === 409);
    assert.equal(calls, 1);
  });
});
