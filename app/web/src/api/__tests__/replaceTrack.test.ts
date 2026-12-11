import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';

const storage = new Map<string, string>([['puuk_token', 'test-jwt']]);
(globalThis as any).localStorage = {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
  removeItem: (key: string) => storage.delete(key),
};
(globalThis as any).window = { location: { href: 'https://web.puuk.fun/' } };

const { replaceTrackAudio, TrackReplaceError } = await import('../tracks.ts');

describe('replaceTrackAudio API helper', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    storage.set('puuk_token', 'test-jwt');
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('sends FormData when replacing by file', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(
        JSON.stringify({ status: 'success', track: { id: 't1', title: 'Track 1', artist: 'Artist', duration: 120, format: 'flac' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const file = new File([new Uint8Array([1, 2, 3])], 'upgrade.flac', { type: 'audio/flac' });
    const updated = await replaceTrackAudio('t1', { file, metadataMode: 'keep' });

    assert.equal(capturedUrl, '/api/tracks/t1/replace');
    assert.equal(capturedInit?.method, 'POST');
    assert.ok(capturedInit?.body instanceof FormData);
    assert.equal((capturedInit.body as FormData).get('metadata_mode'), 'keep');
    assert.equal(updated.format, 'flac');
  });

  it('sends JSON payload when replacing by link', async () => {
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedInit = init;
      return new Response(
        JSON.stringify({ status: 'success', track: { id: 't2', title: 'From Link', artist: 'Artist', duration: 95 } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const updated = await replaceTrackAudio('t2', { url: 'https://youtu.be/dQw4w9WgXcQ', metadataMode: 'from_audio' });
    assert.equal(JSON.parse(String(capturedInit?.body)).url, 'https://youtu.be/dQw4w9WgXcQ');
    assert.equal(JSON.parse(String(capturedInit?.body)).metadata_mode, 'from_audio');
    assert.equal(updated.title, 'From Link');
  });

  it('maps backend error codes cleanly without exposing raw server details', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ detail: { code: 'link_not_single_track', message: '/internal/path/leak' } }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    await assert.rejects(
      () => replaceTrackAudio('t3', { url: 'https://open.spotify.com/album/abc' }),
      (err: unknown) =>
        err instanceof TrackReplaceError &&
        err.status === 400 &&
        err.message.includes('один трек') &&
        !err.message.includes('/internal/path/leak'),
    );
  });
});
