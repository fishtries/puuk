import { createLyricsProvider, parseLyricsResult } from '../provider';
import wordLyrics from '../../../components/fullplayer/lyrics/__tests__/fixtures/word_lyrics_synthetic.json';
import { computeActiveLyricIndex } from '../../../components/fullplayer/lyrics/lyricDepth';
import * as wordParser from '../../../components/fullplayer/lyrics/wordLyricsParser';
import * as lrcParser from '../../../utils/lrcParser';

const owner = { origin: 'https://library.example', userId: '17' };
const initialSession = { owner, activationId: 'first-login', generation: 1 };
const mediaKey = { owner, trackId: wordLyrics.trackId, contentVersion: wordLyrics.audioSha256 };
const nextKey = { ...mediaKey, contentVersion: '2'.repeat(64) };
const plain = { lyrics: 'First line\nSecond line', lyricsSource: 'embedded_plain' };
const lrc = { lyrics: '[00:01.20]First\n[00:04.321]Second', isSynced: true };
const wordOnly = { lyrics: null, wordLyrics };

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function setup() {
  let session = initialSession;
  let selected = mediaKey;
  const saved = new Map();
  const index = {
    isOfflineSessionCurrent: candidate => candidate === session,
    readMediaKey: jest.fn(async (_, trackId, version) =>
      trackId !== mediaKey.trackId ? null :
        version ? [mediaKey, nextKey].find(key => key.contentVersion === version) : selected),
    readLyrics: jest.fn(async (_, key) => saved.get(key.contentVersion)),
    saveLyricsResult: jest.fn(async (_, key, result) => {
      if (result.state !== 'unknown' || !saved.has(key.contentVersion)) {
        saved.set(key.contentVersion, result);
      }
      return true;
    }),
  };
  const fetchLyrics = jest.fn();
  const fetchContentVersion = jest.fn(async () => mediaKey.contentVersion);
  const provider = createLyricsProvider({
    ...index, fetchLyrics, fetchContentVersion, getAuthGeneration: () => session.generation,
  });

  return {
    index, saved, fetchLyrics, fetchContentVersion, provider,
    select: key => { selected = key; },
    changeSession: replacement => { session = replacement; },
  };
}

describe('versioned lyrics provider', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['LRC', lrc, lrcParser, 'parseLrc'],
    ['Contract v1', wordOnly, wordParser, 'validateAndParseWordLyrics'],
  ])('parses %s once per verified result across publication, local and online reads', async (_, payload, parser, method) => {
    const parse = jest.spyOn(parser, method);
    const { provider, fetchLyrics, saved, select } = setup();
    const { trackId, contentVersion } = mediaKey;
    fetchLyrics.mockResolvedValue(payload);

    const published = await provider.readSelectedLyrics(initialSession, trackId);
    const document = parseLyricsResult(published, trackId);
    expect(parseLyricsResult(published, trackId)).toBe(document);
    expect(parse).toHaveBeenCalledTimes(1);
    const stored = {
      state: 'ready', payload, checkedAt: expect.any(Number),
      ...(payload.wordLyrics ? { lyricsRevision: wordLyrics.revision } : {}),
    };
    expect(saved.get(contentVersion)).toStrictEqual(stored);
    expect(published).toStrictEqual({ ...stored, contentVersion });

    const local = await provider.readSelectedLyrics(initialSession, trackId);
    expect(parseLyricsResult(local, trackId)).toEqual(document);
    expect(parse).toHaveBeenCalledTimes(2);
    expect(fetchLyrics).toHaveBeenCalledTimes(1);

    select(null);
    const online = await provider.readSelectedLyrics(initialSession, trackId);
    expect(parseLyricsResult(online, trackId)).toEqual(document);
    expect(parse).toHaveBeenCalledTimes(3);
    expect(fetchLyrics).toHaveBeenCalledTimes(2);
  });

  it('isolates results across owners even for the same track, audio and revision', async () => {
    const { provider, saved, changeSession, select } = setup();
    const { trackId, contentVersion } = mediaKey;
    const row = { state: 'ready', payload: wordOnly, lyricsRevision: wordLyrics.revision };
    saved.set(contentVersion, row);
    const first = await provider.readSelectedLyrics(initialSession, trackId);
    const next = { ...initialSession, owner: { ...owner, userId: '18' }, activationId: 'next' };
    changeSession(next);
    select({ ...mediaKey, owner: next.owner });
    const second = await provider.readSelectedLyrics(next, trackId);
    const previous = parseLyricsResult(first, trackId);
    const current = parseLyricsResult(second, trackId);
    expect(current.hasWords).toBe(true);
    expect(current).toEqual(previous);
    expect(current).not.toBe(previous);
  });

  it('revalidates changed sources and falls back to LRC for mismatched or malformed words', async () => {
    const { provider, saved } = setup();
    const { trackId, contentVersion } = mediaKey;
    const payload = { ...lrc, wordLyrics: { ...wordLyrics } };
    saved.set(contentVersion, { state: 'ready', payload, lyricsRevision: wordLyrics.revision });
    const result = await provider.readSelectedLyrics(initialSession, trackId);
    const original = parseLyricsResult(result, trackId);
    expect(original.hasWords).toBe(true);
    const fallback = { hasWords: false, plainText: 'First\nSecond', isSynced: true };
    expect(parseLyricsResult(result, 'other')).toMatchObject(fallback);
    result.contentVersion = nextKey.contentVersion;
    expect(parseLyricsResult(result, trackId)).toMatchObject(fallback);
    result.contentVersion = contentVersion;
    result.lyricsRevision = '3'.repeat(64);
    expect(parseLyricsResult(result, trackId)).not.toBe(original);
    result.lyricsRevision = wordLyrics.revision;
    payload.wordLyrics.revision = 'invalid';
    expect(parseLyricsResult(result, trackId)).toMatchObject(fallback);
    payload.wordLyrics = null;
    payload.syncedLyrics = '[00:02.00]Edited';
    expect(parseLyricsResult(result, trackId).plainText).toBe('Edited');
    result.state = 'unknown';
    expect(parseLyricsResult(result, trackId).lines).toEqual([]);
  });

  it('never trusts a parse embedded in a serialized record and reflects edited LRC', async () => {
    const { provider, saved } = setup();
    const { trackId, contentVersion } = mediaKey;
    const payload = { ...lrc };
    saved.set(contentVersion, { state: 'ready', payload });
    const result = await provider.readSelectedLyrics(initialSession, trackId);
    const parsed = parseLyricsResult(result, trackId);
    payload.lyrics = '[00:05.00]Changed';
    expect(parseLyricsResult(result, trackId).lines).toEqual([{ time: 5, text: 'Changed' }]);
    const restored = JSON.parse(JSON.stringify({ ...result, parsed }));
    expect(parseLyricsResult(restored, trackId).plainText).toBe('Changed');
  });

  it.each([
    ['plain', plain, { plainText: plain.lyrics, isSynced: false }],
    ['LRC', lrc, { plainText: 'First\nSecond', isSynced: true }],
    ['word-only', wordOnly, { isSynced: true, hasWords: true }],
  ])('publishes and reads %s through the index with the network unavailable', async (_, payload, expected) => {
    const { provider, fetchLyrics, saved } = setup();
    fetchLyrics.mockResolvedValueOnce(payload);
    expect(await provider.refreshLyrics(initialSession, mediaKey)).toMatchObject({ state: 'ready', payload });
    expect(saved.get(mediaKey.contentVersion)).toMatchObject({ state: 'ready', payload, checkedAt: expect.any(Number) });
    if (payload.wordLyrics) expect(saved.get(mediaKey.contentVersion).lyricsRevision).toBe(wordLyrics.revision);
    fetchLyrics.mockRejectedValue(new Error('offline'));
    const result = await provider.readSelectedLyrics(initialSession, mediaKey.trackId);
    const parsed = parseLyricsResult(result, mediaKey.trackId);
    expect(parsed).toMatchObject(expected);
    expect(fetchLyrics).toHaveBeenCalledTimes(1);
    if (payload === lrc) {
      expect(parsed.lines.map(line => line.time)).toEqual([1.2, 4.321]);
      expect(computeActiveLyricIndex(parsed.lines, 4.5)).toBe(1);
      expect(computeActiveLyricIndex(parsed.lines, 1.5)).toBe(0);
    }
  });

  it.each([
    [{ lyricsStatus: 'absent', lyrics: null, wordLyrics: null }, 'absent'],
    [{ lyricsStatus: 'failed', lyrics: null }, 'unknown'],
    [{ lyricsStatus: 'empty', lyrics: null }, 'unknown'],
    [{ has_lyrics: false, lyrics: null }, 'unknown'],
    [{ lyricsStatus: 'absent', ...wordOnly }, 'ready'],
    [{ ...wordOnly, wordLyrics: { ...wordLyrics, audioSha256: nextKey.contentVersion } }, 'unknown'],
    [{ ...wordOnly, wordLyrics: { ...wordLyrics, schemaVersion: 2 } }, 'unknown'],
  ])('classifies lyrics response %# as %s', async (payload, state) => {
    const { provider, fetchLyrics } = setup();
    fetchLyrics.mockResolvedValue(payload);
    await expect(provider.refreshLyrics(initialSession, mediaKey)).resolves.toMatchObject({ state });
  });

  it.each([
    { lyricsStatus: 'absent', lyrics: [] },
    { lyricsStatus: 'absent', wordLyrics: false },
    { lyricsStatus: 'failed', wordLyrics: false },
  ])('keeps saved lyrics after a malformed empty response %#', async payload => {
    const { saved, index, provider, fetchLyrics } = setup();
    const previous = { state: 'ready', payload: lrc, checkedAt: 1 };
    saved.set(mediaKey.contentVersion, previous);
    fetchLyrics.mockResolvedValue(payload);
    await expect(provider.refreshLyrics(initialSession, mediaKey, { automatic: true }))
      .resolves.toEqual({ state: 'unknown' });
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
    expect(saved.get(mediaKey.contentVersion)).toBe(previous);
  });

  it('keeps the previous ready result after a transient network error', async () => {
    const { saved, index, provider, fetchLyrics } = setup();
    const previous = { state: 'ready', payload: lrc, checkedAt: 1 };
    saved.set(mediaKey.contentVersion, previous);
    fetchLyrics.mockRejectedValue(new Error('network error'));
    await expect(provider.refreshLyrics(initialSession, mediaKey)).resolves.toEqual({ state: 'unknown' });
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
    expect(saved.get(mediaKey.contentVersion)).toBe(previous);
  });

  it('rejects a legacy result when metadata confirms a different server version', async () => {
    const { index, provider, fetchLyrics, fetchContentVersion } = setup();
    fetchLyrics.mockResolvedValue(lrc);
    fetchContentVersion.mockResolvedValue(nextKey.contentVersion);
    await expect(provider.refreshLyrics(initialSession, mediaKey)).resolves.toEqual({ state: 'unknown' });
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
  });

  it.each([
    { ...initialSession, owner: { ...owner, userId: '18' }, activationId: 'other-user' },
    { ...initialSession, owner: { ...owner, origin: 'https://other.example' }, activationId: 'other-origin' },
    { ...initialSession, activationId: 'same-user-new-login' },
    { ...initialSession, generation: 2 },
  ])('discards a response from a superseded session %#', async replacement => {
    const { provider, index, fetchLyrics, changeSession } = setup();
    const started = deferred();
    const response = deferred();
    fetchLyrics.mockImplementation(() => {
      started.resolve();
      return response.promise;
    });
    const result = provider.readSelectedLyrics(initialSession, mediaKey.trackId);
    await started.promise;
    changeSession(replacement);
    response.resolve(wordOnly);
    await expect(result).resolves.toEqual({ state: 'unknown' });
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
  });

  it('checks the selected version again after a delayed local read', async () => {
    const { provider, index, select, fetchLyrics } = setup();
    const started = deferred();
    const read = deferred();
    index.readLyrics.mockImplementationOnce(() => {
      started.resolve();
      return read.promise;
    });
    const result = provider.readSelectedLyrics(initialSession, mediaKey.trackId);
    await started.promise;
    select(nextKey);
    read.resolve({ state: 'ready', payload: lrc });
    await expect(result).resolves.toEqual({ state: 'unknown' });
    expect(fetchLyrics).not.toHaveBeenCalled();
  });

  it('shares the network request with the publisher and cancels only the departing screen', async () => {
    const { provider, index, fetchLyrics } = setup();
    const started = deferred();
    const response = deferred();
    fetchLyrics.mockImplementation((_, signal) => {
      started.resolve(signal);
      return response.promise;
    });
    const controller = new AbortController();
    const view = provider.readSelectedLyrics(initialSession, mediaKey.trackId, undefined, { signal: controller.signal });
    const signal = await started.promise;
    const publication = provider.refreshLyrics(initialSession, mediaKey);
    controller.abort();
    expect(signal.aborted).toBe(false);
    response.resolve(wordOnly);
    await expect(view).resolves.toEqual({ state: 'unknown' });
    await expect(publication).resolves.toMatchObject({ state: 'ready' });
    expect(fetchLyrics).toHaveBeenCalledTimes(1);
    expect(index.saveLyricsResult).toHaveBeenCalledTimes(1);
  });

  it('treats a cancelled refresh as unknown and ignores its late result', async () => {
    const { provider, index, fetchLyrics } = setup();
    const started = deferred();
    const response = deferred();
    fetchLyrics.mockImplementation((_, signal) => {
      started.resolve(signal);
      return response.promise;
    });
    const controller = new AbortController();
    const refresh = provider.refreshLyrics(initialSession, mediaKey, { signal: controller.signal });
    const signal = await started.promise;
    controller.abort();
    expect(signal.aborted).toBe(true);
    response.resolve(wordOnly);
    await expect(refresh).resolves.toEqual({ state: 'unknown' });
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
  });

  it('uses the existing endpoint without persisting when no media key is known', async () => {
    const { provider, index, fetchLyrics, select } = setup();
    select(null);
    fetchLyrics.mockResolvedValueOnce(plain);
    await expect(provider.readSelectedLyrics(initialSession, mediaKey.trackId))
      .resolves.toMatchObject({ state: 'ready', payload: plain });
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
  });

  it.each(['empty', 'failed', 'not_found'])('delays only automated checks of a shared %s response', async lyricsStatus => {
    const { provider, fetchLyrics, index } = setup();
    const response = deferred();
    const started = deferred();
    fetchLyrics.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    const view = provider.readSelectedLyrics(initialSession, mediaKey.trackId);
    // Wait until the screen owns the request before a scan joins it.
    await started.promise;
    const background = provider.refreshLyrics(initialSession, mediaKey, { automatic: true });
    response.resolve({ lyricsStatus, lyrics: null, wordLyrics: null });
    await expect(view).resolves.toEqual({ state: 'unknown' });
    await expect(background).resolves.toEqual({ state: 'unknown', retryLater: true });
    expect(fetchLyrics).toHaveBeenCalledTimes(1);
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
    fetchLyrics.mockResolvedValueOnce(lrc);
    await expect(provider.readSelectedLyrics(initialSession, mediaKey.trackId)).resolves.toMatchObject({ state: 'ready' });
    expect(fetchLyrics).toHaveBeenCalledTimes(2);
  });

  it('defers only a confirmed different audio version and still allows an immediate screen read', async () => {
    const { provider, index, fetchLyrics, fetchContentVersion } = setup();
    fetchLyrics.mockResolvedValue(lrc);
    fetchContentVersion.mockResolvedValueOnce(nextKey.contentVersion)
      .mockResolvedValueOnce(null).mockResolvedValueOnce([nextKey.contentVersion])
      .mockResolvedValueOnce(mediaKey.contentVersion);
    await expect(provider.refreshLyrics(initialSession, mediaKey, { automatic: true }))
      .resolves.toEqual({ state: 'unknown', retryLater: true });
    await expect(provider.refreshLyrics(initialSession, mediaKey, { automatic: true }))
      .resolves.toEqual({ state: 'unknown' });
    await expect(provider.refreshLyrics(initialSession, mediaKey, { automatic: true }))
      .resolves.toEqual({ state: 'unknown' });
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
    await expect(provider.readSelectedLyrics(initialSession, mediaKey.trackId))
      .resolves.toMatchObject({ state: 'ready', payload: lrc });
    expect(fetchLyrics).toHaveBeenCalledTimes(4);
  });

  it('keeps transient errors and rejected documents on the regular retry path', async () => {
    const { provider, fetchLyrics, index } = setup();
    fetchLyrics.mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ lyricsStatus: 'failed', wordLyrics: { ...wordLyrics, schemaVersion: 2 } })
      .mockResolvedValueOnce({ lyricsStatus: 'empty', lyrics: '[ar:unknown]' })
      .mockResolvedValueOnce({ lyricsStatus: 'failed', lyrics: [] })
      .mockResolvedValueOnce({});
    for (let i = 0; i < 5; ++i)
      await expect(provider.refreshLyrics(initialSession, mediaKey, { automatic: true }))
        .resolves.toEqual({ state: 'unknown' });
    expect(index.saveLyricsResult).not.toHaveBeenCalled();
  });
});
