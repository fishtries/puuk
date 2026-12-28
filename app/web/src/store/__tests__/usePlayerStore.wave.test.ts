import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { Track } from '../../types/track.ts';

// The store graph is written for a bundler (extensionless relative imports);
// teach the Node resolver to append the .ts extension for them. Type-only
// modules are additionally redirected to local shims because type stripping
// erases their declarations and leaves the runtime imports unlinkable.
const realPlayerTypesUrl = new URL('../../types/player.ts', import.meta.url).href;
const realTrackTypesUrl = new URL('../../types/track.ts', import.meta.url).href;
const realWaveQueueUrl = new URL('../waveQueue.ts', import.meta.url).href;
const runtimeTypeShims = new Map([
  [realPlayerTypesUrl, new URL('./playerTypesShim.ts', import.meta.url).href],
  [realTrackTypesUrl, new URL('./trackTypesShim.ts', import.meta.url).href],
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    let resolved;
    if (specifier.startsWith('.') && !/\.[cm]?[jt]sx?$/.test(specifier)) {
      try {
        resolved = nextResolve(`${specifier}.ts`, context);
      } catch {
        resolved = nextResolve(specifier, context);
      }
    } else {
      resolved = nextResolve(specifier, context);
    }

    const shimUrl = runtimeTypeShims.get(resolved.url);
    if (shimUrl) return { url: shimUrl, shortCircuit: true };
    return resolved;
  },
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (url !== realWaveQueueUrl) return result;

    // WaveExclusionSets is exported as a type from the untouched waveQueue
    // module; re-attach a linkable placeholder after type stripping so the
    // store's named import still resolves at runtime.
    return {
      format: result.format,
      shortCircuit: true,
      source: `${String(result.source)}\nexport const WaveExclusionSets = undefined;\n`,
    };
  },
});

const track = (id: string): Track => ({ id, title: `Title ${id}`, artist: `Artist ${id}`, duration: 180 });

interface RecordedFetch {
  url: string;
  method: string;
  body: Record<string, unknown> | undefined;
}

const networkCalls: RecordedFetch[] = [];
const waveQueueFetchUrls: string[] = [];
let waveQueueReplies: Track[][] = [];
let queueReplyOverride: ((signal?: AbortSignal | null) => Response | Promise<Response>) | null = null;

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
}

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
  networkCalls.push({ url, method: init?.method ?? 'GET', body });

  if (url.includes('/api/wave/feedback')) return jsonResponse({ status: 'ok' });
  if (url.includes('/api/wave/queue')) {
    waveQueueFetchUrls.push(url);
    if (queueReplyOverride) return await queueReplyOverride(init?.signal);
    return jsonResponse(waveQueueReplies.shift() ?? []);
  }
  if (url.includes('/api/media-ticket')) {
    const trackId = String(body?.track_id ?? '');
    return jsonResponse({ url: `/api/stream/${trackId}?mt=ticket-${trackId}`, expires_in: 600 });
  }
  return jsonResponse({});
}) as typeof fetch;

// AudioEngine touches the DOM at import time; a controllable <audio> stand-in
// lets tests observe loads (src changes) and fire lifecycle events like `ended`.
class FakeAudioElement {
  readonly srcLog: string[] = [];
  private srcValue = '';

  preload = 'metadata';
  crossOrigin = '';
  paused = true;
  currentTime = 0;
  duration = NaN;
  volume = 1;
  error: { message: string } | null = null;

  get src(): string {
    return this.srcValue;
  }
  set src(value: string) {
    this.srcValue = value;
    this.srcLog.push(value);
  }

  private handlers = new Map<string, ((event: Event) => void)[]>();

  addEventListener(type: string, listener: (event: Event) => void): void {
    const list = this.handlers.get(type) ?? [];
    list.push(listener);
    this.handlers.set(type, list);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.handlers.set(type, (this.handlers.get(type) ?? []).filter(item => item !== listener));
  }
  removeAttribute(name: string): void { if (name === 'src') this.src = ''; }
  load(): void { if (this.src) queueMicrotask(() => this.fire('canplay')); }
  play(): Promise<void> {
    this.paused = false;
    return Promise.resolve();
  }
  pause(): void {
    this.paused = true;
  }

  get currentSrc(): string {
    return this.srcValue;
  }

  fire(type: string): void {
    for (const listener of this.handlers.get(type) ?? []) {
      listener(new Event(type));
    }
  }
}

const audioInstance = new FakeAudioElement();

globalThis.Audio = function (): HTMLAudioElement {
  return audioInstance as unknown as HTMLAudioElement;
} as unknown as typeof Audio;

globalThis.localStorage = {
  getItem: () => 'test-token',
  setItem: () => {},
  removeItem: () => {},
} as unknown as Storage;

// Медиа-хелпер создаёт blob: URL для аудио (закрытый режим: стрим только с JWT)
let blobCounter = 0;
(globalThis.URL as unknown as { createObjectURL: () => string }).createObjectURL = () => `blob:mock-${++blobCounter}`;
(globalThis.URL as unknown as { revokeObjectURL: () => void }).revokeObjectURL = () => {};

const { usePlayerStore, reserveCollectionPlayback } = await import('../usePlayerStore.ts');
const { resetAudioTicketCache } = await import('../../api/media.ts');

async function settleAsyncChains(times = 6): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function feedbackSummaries(): Array<{ track_id: string; event_type: string }> {
  return networkCalls
    .filter((call) => call.url.includes('/api/wave/feedback'))
    .map((call) => {
      const body = call.body ?? {};
      return { track_id: body.track_id as string, event_type: body.event_type as string };
    });
}

function firstFeedbackBody(): Record<string, unknown> | undefined {
  return networkCalls.find((call) => call.url.includes('/api/wave/feedback'))?.body;
}

function loadedStreamIds(): string[] {
  // Стрим по media-тикету: файл тянет сам <audio>, поэтому факт загрузки трека
  // наблюдаем по смене src аудио-элемента на /api/stream/{id}?mt=...
  return audioInstance.srcLog
    .filter((src) => src.includes('/api/stream/'))
    .map((src) => decodeURIComponent(src.split('/api/stream/')[1].split('?')[0]));
}

function seedWave(currentTrackId: string, queueIds: string[], playedIds: string[]): void {
  audioInstance.src = `/api/stream/${currentTrackId}?mt=synthetic-media`;
  audioInstance.srcLog.length = 0;
  usePlayerStore.setState({
    isWaveActive: true,
    currentTrack: track(currentTrackId),
    queue: queueIds.map(track),
    currentTrackIndex: queueIds.indexOf(currentTrackId),
    wavePlayedIds: playedIds,
  });
}

beforeEach(() => {
  usePlayerStore.getState().resetUserData();
  usePlayerStore.setState({
    currentTrack: null,
    status: 'idle',
    currentTime: 0,
    duration: 0,
    queue: [],
    currentTrackIndex: -1,
    wavePlayedIds: [],
    isWaveActive: false,
    autoplayAfterQueue: false,
    isWaveLoading: false,
    repeatMode: 'off',
    isShuffled: false,
    history: [],
    recentlyPlayed: [],
    lyrics: [],
    rawLyricsText: '',
    isLyricsLoading: false,
    isHistoryLoading: false,
  });
  networkCalls.length = 0;
  waveQueueFetchUrls.length = 0;
  waveQueueReplies = [];
  queueReplyOverride = null;
  resetAudioTicketCache();
  audioInstance.srcLog.length = 0;
});

describe('Wave recordings and saved tags', () => {
  const first = track('00000000-0000-4000-a000-000000000041');
  const copy = { ...first, id: '00000000-0000-4000-a000-000000000042', duration: 180.03 };
  const other = track('00000000-0000-4000-a000-000000000043');
  const last = track('00000000-0000-4000-a000-000000000044');

  it('filters copies at start and when the next batch arrives after a different track starts', async () => {
    waveQueueReplies = [[first, copy, other], [copy, last]];
    await usePlayerStore.getState().startWave();
    assert.deepEqual(usePlayerStore.getState().queue.map(t => t.id), [first.id, other.id]);
    await usePlayerStore.getState().nextTrack();
    await settleAsyncChains();
    assert.deepEqual(usePlayerStore.getState().queue.map(t => t.id), [other.id, last.id]);
    await usePlayerStore.getState().nextTrack();
    assert.deepEqual(loadedStreamIds(), [first.id, other.id, last.id]);
  });

  it('skips another encode on an empty buffer while preserving explicit playback', async () => {
    seedWave(first.id, [first.id], [first.id]);
    waveQueueReplies = [[copy, other]];
    await usePlayerStore.getState().nextTrack();
    assert.equal(usePlayerStore.getState().currentTrack?.id, other.id);
    usePlayerStore.getState().enqueueNext({ ...other, id: copy.id });
    await usePlayerStore.getState().nextTrack();
    assert.equal(usePlayerStore.getState().currentTrack?.id, copy.id);
  });

  it('applies the new title and LRC only to the saved ID and ignores a stale lyrics lookup', async () => {
    usePlayerStore.setState({
      currentTrack: first, queue: [first, copy], history: [first], recentlyPlayed: [first],
    });
    const pending = usePlayerStore.getState().fetchLyrics(first.id);
    const saved = { ...first, title: 'Updated', lyrics: '[00:00.40]Тест' };
    usePlayerStore.getState().updateTrackInStore(first.id, saved);
    await pending;
    const state = usePlayerStore.getState();
    assert.equal(state.currentTrack?.title, saved.title);
    assert.equal(state.history[0].title, saved.title);
    assert.equal(state.recentlyPlayed[0].title, saved.title);
    assert.deepEqual(state.queue, [saved, copy]);
    assert.equal(state.isLyricsLoading, false);
    assert.equal(state.rawLyricsText, saved.lyrics);
    assert.equal(state.lyrics[0]?.time, 0.4);
  });
});

describe('Wave double-feedback guard', () => {
  it('1. ended auto-advance reports finish only — no duplicate skip for the same track', async () => {
    seedWave('00000000-0000-4000-a000-000000000042', ['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043'], []);
    audioInstance.fire('ended');
    await settleAsyncChains();

    assert.deepEqual(feedbackSummaries(), [{ track_id: '00000000-0000-4000-a000-000000000042', event_type: 'finish' }]);
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000043');
  });

  it('2. manual nextTrack still reports skip feedback (external no-arg contract)', async () => {
    usePlayerStore.setState({ currentTime: 45 });
    seedWave('00000000-0000-4000-a000-000000000042', ['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043'], []);

    await usePlayerStore.getState().nextTrack();

    assert.deepEqual(feedbackSummaries(), [{ track_id: '00000000-0000-4000-a000-000000000042', event_type: 'skip' }]);
    assert.equal(firstFeedbackBody()?.listen_duration_ms, 45000);
    assert.equal(firstFeedbackBody()?.context, 'wave');
    assert.equal(firstFeedbackBody()?.client, 'web');
    assert.equal(typeof firstFeedbackBody()?.event_id, 'string');
    assert.ok(Date.parse(String(firstFeedbackBody()?.occurred_at)));
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000043');
  });

  it('3. ended with repeatMode one replays the current track without skipping ahead', async () => {
    seedWave('00000000-0000-4000-a000-000000000042', ['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043'], []);
    usePlayerStore.setState({ repeatMode: 'one' });

    audioInstance.fire('ended');
    await settleAsyncChains();

    assert.deepEqual(feedbackSummaries(), [{ track_id: '00000000-0000-4000-a000-000000000042', event_type: 'finish' }]);
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000042');
    assert.deepEqual(usePlayerStore.getState().queue.map((t) => t.id), ['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043']);
    assert.deepEqual(loadedStreamIds(), ['00000000-0000-4000-a000-000000000042']);
  });
});

describe('Wave batch consumption', () => {
  it('cancelling Wave interrupts a queue response still waiting for its body', async () => {
    let aborted = false;
    queueReplyOverride = (signal) => new Response(new ReadableStream({
      start(controller) {
        assert.ok(signal);
        signal.addEventListener('abort', () => {
          aborted = true;
          controller.error(new DOMException('Aborted', 'AbortError'));
        }, { once: true });
      },
    }));
    const launch = usePlayerStore.getState().toggleWave();
    await settleAsyncChains();
    assert.equal(usePlayerStore.getState().isWaveLoading, true);

    await usePlayerStore.getState().toggleWave();
    assert.equal(aborted, true);
    assert.equal(await launch, false);
    assert.equal(usePlayerStore.getState().isWaveLoading, false);
    assert.equal(usePlayerStore.getState().isWaveActive, false);
  });

  it('4. toggleWave activates with exactly one fetch and plays the batch head', async () => {
    waveQueueReplies = [['00000000-0000-4000-a000-000000000041', '00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043'].map(track)];

    await usePlayerStore.getState().toggleWave();

    assert.equal(waveQueueFetchUrls.length, 1);
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000041');
    assert.deepEqual(usePlayerStore.getState().queue.map((t) => t.id), ['00000000-0000-4000-a000-000000000041', '00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043']);
    assert.deepEqual(loadedStreamIds(), ['00000000-0000-4000-a000-000000000041']);
  });

  it('the home card starts a different run from a playing Wave', async () => {
    const previous = '00000000-0000-4000-a000-000000000041';
    const next = '00000000-0000-4000-a000-000000000042';
    seedWave(previous, [previous], [previous]);
    waveQueueReplies = [[track(next)]];
    await usePlayerStore.getState().startWave();
    const params = new URL(waveQueueFetchUrls[0], 'http://localhost').searchParams;
    assert.equal(params.get('mode'), 'start');
    assert.equal(params.get('previous_track_id'), previous);
    assert.equal(usePlayerStore.getState().currentTrack?.id, next);
  });

  it('prepares one restart after audio progress, keeps Next local and tags the search', async () => {
    const { audioEngine } = await import('../../engine/AudioEngine.ts');
    const first = track('00000000-0000-4000-a000-000000000041');
    const second = track('00000000-0000-4000-a000-000000000042');
    const third = track('00000000-0000-4000-a000-000000000043');
    waveQueueReplies = [[{ ...first, wave_trace: { source: 'group' } }, third], [second, third]];
    await usePlayerStore.getState().startWave();
    assert.equal(waveQueueFetchUrls.length, 1);
    const engine = audioEngine as unknown as { emit: (type: string, data: object) => void };
    for (const currentTime of [0.1, 0.2]) engine.emit('timeupdate', { currentTime, duration: 180 });
    await settleAsyncChains();
    assert.equal(waveQueueFetchUrls.length, 2);
    const query = new URL(waveQueueFetchUrls[1], 'http://localhost').searchParams;
    assert.deepEqual(query.getAll('probe_track_ids'), [first.id]);
    assert.equal(query.get('preview'), 'true');
    assert.equal(usePlayerStore.getState().queue[1].id, third.id);
    await usePlayerStore.getState().startWave();
    assert.equal(waveQueueFetchUrls.length, 2);
    assert.equal(usePlayerStore.getState().currentTrack?.id, second.id);
    await usePlayerStore.getState().nextTrack();
    assert.equal(usePlayerStore.getState().currentTrack?.id, third.id);
    const feedback = networkCalls.filter(call => call.url.includes('/api/wave/feedback'));
    assert.equal(feedback[0].body?.wave_restarted, true);
    assert.equal(feedback[1].body?.wave_restarted, false);
    assert.ok(feedback[0].body?.wave_search_id);
    assert.equal(feedback[0].body?.wave_search_id, feedback[1].body?.wave_search_id);
  });

  it('5. repeated Next consumes the buffer: played head leaves the queue, ids are remembered', async () => {
    seedWave('00000000-0000-4000-a000-000000000042', ['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044', '00000000-0000-4000-a000-000000000045', '00000000-0000-4000-a000-000000000046', '00000000-0000-4000-a000-000000000047', '00000000-0000-4000-a000-000000000048', '00000000-0000-4000-a000-000000000049'], ['00000000-0000-4000-a000-000000000042']);

    await usePlayerStore.getState().nextTrack();
    await usePlayerStore.getState().nextTrack();

    const state = usePlayerStore.getState();
    assert.equal(state.currentTrack?.id, '00000000-0000-4000-a000-000000000044');
    assert.deepEqual(state.queue.map((t) => t.id), ['00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044', '00000000-0000-4000-a000-000000000045', '00000000-0000-4000-a000-000000000046', '00000000-0000-4000-a000-000000000047', '00000000-0000-4000-a000-000000000048', '00000000-0000-4000-a000-000000000049']);
    for (const id of ['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044']) {
      assert.ok(state.wavePlayedIds.includes(id), `wavePlayedIds should contain ${id}`);
    }
    // Buffer serves both Next presses: no Qdrant fetch, exactly one load per
    // consumed track (C and D) — the seeded head B is never re-loaded.
    assert.equal(waveQueueFetchUrls.length, 0);
    assert.deepEqual(loadedStreamIds(), ['00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044']);
  });

  it('6. prefetch loads the next batch only when the remaining buffer hits the threshold', async () => {
    seedWave('00000000-0000-4000-a000-000000000042', ['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044', '00000000-0000-4000-a000-000000000045', '00000000-0000-4000-a000-000000000046', '00000000-0000-4000-a000-000000000047', '00000000-0000-4000-a000-000000000048', '00000000-0000-4000-a000-000000000049'], ['00000000-0000-4000-a000-000000000042']);
    waveQueueReplies = [['00000000-0000-4000-a000-00000000004a', '00000000-0000-4000-a000-00000000004b', '00000000-0000-4000-a000-00000000004c', '00000000-0000-4000-a000-00000000004d', '00000000-0000-4000-a000-00000000004e', '00000000-0000-4000-a000-00000000004f', '00000000-0000-4000-a000-000000000050', '00000000-0000-4000-a000-000000000051'].map(track)];

    for (let i = 0; i < 4; i += 1) {
      await usePlayerStore.getState().nextTrack();
    }
    assert.equal(waveQueueFetchUrls.length, 0);
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000046');

    await usePlayerStore.getState().nextTrack();
    await settleAsyncChains();

    assert.equal(waveQueueFetchUrls.length, 1);
    const state = usePlayerStore.getState();
    assert.equal(state.currentTrack?.id, '00000000-0000-4000-a000-000000000047');
    // Keep the current track as the navigation anchor before the unplayed buffer.
    assert.deepEqual(state.queue.map((t) => t.id), [
      '00000000-0000-4000-a000-000000000047', '00000000-0000-4000-a000-000000000048', '00000000-0000-4000-a000-000000000049', '00000000-0000-4000-a000-00000000004a', '00000000-0000-4000-a000-00000000004b', '00000000-0000-4000-a000-00000000004c', '00000000-0000-4000-a000-00000000004d', '00000000-0000-4000-a000-00000000004e', '00000000-0000-4000-a000-00000000004f', '00000000-0000-4000-a000-000000000050', '00000000-0000-4000-a000-000000000051',
    ]);
  });
});

describe('Wave single in-flight request', () => {
  it('7. concurrent nextTrack calls share one wave fetch and fetch again after reset', async () => {
    seedWave('00000000-0000-4000-a000-000000000042', [], ['00000000-0000-4000-a000-000000000042']);
    let releaseGate!: (batch: Track[]) => void;
    const gate = new Promise<Track[]>((resolve) => {
      releaseGate = resolve;
    });
    queueReplyOverride = () => gate.then((batch) => jsonResponse(batch));

    const first = usePlayerStore.getState().nextTrack();
    const second = usePlayerStore.getState().nextTrack();
    await settleAsyncChains();

    // Both callers park on the shared promise: exactly one HTTP fetch happened.
    assert.equal(waveQueueFetchUrls.length, 1);

    releaseGate([track('00000000-0000-4000-a000-000000000058')]);
    await Promise.all([first, second]);
    await settleAsyncChains();

    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000058');
    assert.equal(waveQueueFetchUrls.length, 1);
    // The batch head streamed exactly once — a shared in-flight fetch must not
    // double-play X when both parked presses resume.
    assert.deepEqual(loadedStreamIds(), ['00000000-0000-4000-a000-000000000058']);

    // The in-flight slot was released: the next call performs a fresh fetch.
    waveQueueReplies = [[track('00000000-0000-4000-a000-000000000059')]];
    queueReplyOverride = null;
    await usePlayerStore.getState().nextTrack();

    assert.equal(waveQueueFetchUrls.length, 2);
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000059');
  });

  it('9. concurrent presses on an empty buffer land distinct tracks — the batch head never double-plays', async () => {
    seedWave('00000000-0000-4000-a000-000000000042', [], ['00000000-0000-4000-a000-000000000042']);
    waveQueueReplies = [['00000000-0000-4000-a000-000000000058', '00000000-0000-4000-a000-000000000059'].map(track)];

    const first = usePlayerStore.getState().nextTrack();
    const second = usePlayerStore.getState().nextTrack();
    await settleAsyncChains();
    await Promise.all([first, second]);
    await settleAsyncChains();

    // Second press consumed the refreshed buffer: X played once, then Y.
    // The extra fetch is the automatic buffer refill after Y.
    assert.equal(waveQueueFetchUrls.length, 2);
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000059');
    assert.deepEqual(loadedStreamIds(), ['00000000-0000-4000-a000-000000000058', '00000000-0000-4000-a000-000000000059']);
  });

  it('8. concurrent Next presses with a buffered queue consume it sequentially', async () => {
    seedWave('00000000-0000-4000-a000-000000000042', ['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044', '00000000-0000-4000-a000-000000000045', '00000000-0000-4000-a000-000000000046', '00000000-0000-4000-a000-000000000047', '00000000-0000-4000-a000-000000000048', '00000000-0000-4000-a000-000000000049'], ['00000000-0000-4000-a000-000000000042']);

    void usePlayerStore.getState().nextTrack();
    await usePlayerStore.getState().nextTrack();

    const state = usePlayerStore.getState();
    assert.equal(state.currentTrack?.id, '00000000-0000-4000-a000-000000000044');
    assert.equal(waveQueueFetchUrls.length, 0);
    assert.deepEqual(loadedStreamIds(), ['00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044']);
  });
});


describe('Collection order and search recommendations', () => {
  it('plays from the selected collection position and starts similar tracks after the last ended event', async () => {
    seedWave('old', ['old', 'unrelated'], []);
    const list = ['00000000-0000-4000-a000-000000000041', '00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043'].map(track);
    await usePlayerStore.getState().playTrack(list[1], list, 'collection');
    assert.equal(usePlayerStore.getState().isWaveActive, false);
    await usePlayerStore.getState().nextTrack();
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000043');
    assert.equal(waveQueueFetchUrls.length, 0);
    waveQueueReplies = [['00000000-0000-4000-a000-000000000044', '00000000-0000-4000-a000-000000000045', '00000000-0000-4000-a000-000000000046', '00000000-0000-4000-a000-000000000047'].map(track)];
    await settleAsyncChains();
    audioInstance.fire('ended');
    await settleAsyncChains();
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000044');
    assert.deepEqual(usePlayerStore.getState().queue.map((t) => t.id), ['00000000-0000-4000-a000-000000000044', '00000000-0000-4000-a000-000000000045', '00000000-0000-4000-a000-000000000046', '00000000-0000-4000-a000-000000000047']);
    assert.equal(waveQueueFetchUrls.length, 1);
    assert.equal(new URL(waveQueueFetchUrls[0], 'https://puuk.app').searchParams.get('current_track_id'), '00000000-0000-4000-a000-000000000043');
  });

  it('search keeps the selected track playing and follows it with the first recommendation', async () => {
    waveQueueReplies = [['00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044', '00000000-0000-4000-a000-000000000045'].map(track)];
    await usePlayerStore.getState().playTrack(track('00000000-0000-4000-a000-000000000041'), undefined, 'search');
    await settleAsyncChains();
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000041');
    assert.deepEqual(usePlayerStore.getState().queue.map((t) => t.id), ['00000000-0000-4000-a000-000000000041', '00000000-0000-4000-a000-000000000042', '00000000-0000-4000-a000-000000000043', '00000000-0000-4000-a000-000000000044', '00000000-0000-4000-a000-000000000045']);
    await usePlayerStore.getState().nextTrack();
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000042');
  });

  it('repeat all and repeat one take priority over collection autoplay', async () => {
    const list = ['00000000-0000-4000-a000-000000000041', '00000000-0000-4000-a000-000000000042'].map(track);
    await usePlayerStore.getState().playTrack(list[1], list, 'collection');
    usePlayerStore.getState().setRepeatMode('one');
    audioInstance.fire('ended');
    await settleAsyncChains();
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000042');
    usePlayerStore.getState().setRepeatMode('all');
    audioInstance.fire('ended');
    await settleAsyncChains();
    assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000041');
    assert.equal(waveQueueFetchUrls.length, 0);
  });

  for (const source of ['search', 'collection'] as const) {
    it(`discards late ${source} recommendations after selecting a new collection`, async () => {
      let release!: (response: Response) => void;
      queueReplyOverride = () => new Promise((resolve) => { release = resolve; });
      await usePlayerStore.getState().playTrack(track('00000000-0000-4000-a000-000000000041'), [track('00000000-0000-4000-a000-000000000041')], source);
      const advance = source === 'collection' ? usePlayerStore.getState().nextTrack() : undefined;
      await settleAsyncChains();
      await usePlayerStore.getState().playTrack(track('00000000-0000-4000-a000-000000000058'), ['00000000-0000-4000-a000-000000000058', '00000000-0000-4000-a000-000000000059'].map(track), 'collection');
      release(jsonResponse([track('stale')]));
      await advance;
      await settleAsyncChains();
      assert.equal(usePlayerStore.getState().currentTrack?.id, '00000000-0000-4000-a000-000000000058');
      assert.deepEqual(usePlayerStore.getState().queue.map((t) => t.id), ['00000000-0000-4000-a000-000000000058', '00000000-0000-4000-a000-000000000059']);
      assert.equal(usePlayerStore.getState().isWaveActive, false);
    });
  }
});

describe('track card queue actions', () => {
  it('plays the requested occurrence next even with shuffle enabled', async () => {
    const [a, b] = [track('A'), track('B')];
    usePlayerStore.setState({ currentTrack: a, currentTrackIndex: 0, queue: [a, b], isShuffled: true });
    const player = usePlayerStore.getState();
    player.enqueueNext(a);
    player.enqueueNext(b);
    assert.deepEqual(usePlayerStore.getState().queue.map(item => item.id), ['A', 'B', 'A', 'B']);
    await player.nextTrack();
    await player.nextTrack();
    assert.equal(usePlayerStore.getState().currentTrackIndex, 2);
    assert.equal(usePlayerStore.getState().currentTrack?.id, 'A');
    player.removeFromQueue(3);
    assert.equal(usePlayerStore.getState().currentTrackIndex, 2);
  });

  it('can remove a favorite directly from a list before the track has played', async () => {
    const likedTrack = { ...track('favorite'), is_liked: true };
    await usePlayerStore.getState().toggleLike(likedTrack.id, true, likedTrack);
    assert.ok(networkCalls.some(call => call.url.endsWith('/favorite/like') && call.method === 'DELETE'));
    assert.equal(usePlayerStore.getState().likesById[likedTrack.id], false);
    assert.equal(usePlayerStore.getState().currentTrack, null);
  });
});

describe('Desktop playback controls', () => {
  const a = track('00000000-0000-4000-a000-000000000101');
  const b = track('00000000-0000-4000-a000-000000000102');
  const c = track('00000000-0000-4000-a000-000000000103');
  const player = usePlayerStore.getState;

  it('keeps the active collection on next but resets speed for each track', async () => {
    await player().playTrack(a, [a, b], 'collection', 0, 'album-4');
    player().pause();
    player().setPlaybackRate(2);
    assert.equal(player().playbackRate, 1.5);
    player().setPlaybackRate(0);
    assert.equal(player().playbackRate, 0.75);
    player().setPlaybackRate(Number.NaN);
    assert.equal(player().playbackRate, 0.75);
    player().resume();
    assert.equal(player().playbackRate, 0.75);
    await player().nextTrack();
    assert.equal(player().currentTrack?.id, b.id);
    assert.equal(player().playbackRate, 1);
    assert.equal(player().sourceKey, 'album-4');
    await player().playTrack(c, [c], 'collection');
    assert.equal(player().sourceKey, null);
  });

  it('moves only upcoming occurrences, including multiple copies of a single song', () => {
    const other = { ...a, playlist_entry_id: 52 };
    const queue = [a, b, c, other];
    usePlayerStore.setState({ queue, currentTrackIndex: 1, currentTrack: b });
    player().moveQueueTrack(2, 0);
    player().moveQueueTrack(1, 2);
    player().moveQueueTrack(3, 4);
    player().moveQueueTrack(-1, 3);
    assert.equal(player().queue, queue);
    player().moveQueueTrack(3, 2);
    assert.deepEqual(player().queue, [a, b, other, c]);
    assert.equal(player().currentTrackIndex, 1);
    assert.equal(player().currentTrack, b);
  });

  it('plays the visible shuffled order without repetition and restores unplayed songs', async () => {
    await player().playTrack(a, [a,b,c], 'collection', 0, 'album-7');
    player().toggleShuffle();
    assert.deepEqual(player().queue, [a,c,b]);
    await player().nextTrack();
    assert.equal(player().currentTrack?.id, c.id);
    player().toggleShuffle();
    assert.deepEqual(player().queue, [a,c,b]);
    assert.equal(player().isShuffled, false);
  });

  it('restoring shuffle respects later removals and play-next requests', () => {
    usePlayerStore.setState({ queue: [a,b,c], currentTrackIndex: 0, currentTrack: a });
    player().toggleShuffle();
    player().removeFromQueue(1);
    player().enqueueNext(a);
    player().toggleShuffle();
    assert.deepEqual(player().queue, [a,{...a,queuedNext:true},b]);
  });

  it('ignores late responses after switching collections, clearing or signing out', async () => {
    const first = reserveCollectionPlayback();
    const second = reserveCollectionPlayback();
    assert.equal(first(), false);
    assert.equal(second(), true);
    await player().playTrack(a, [a], 'collection', 0, 'favorites');
    assert.equal(second(), false);
    const beforeClear = reserveCollectionPlayback();
    player().clearQueue();
    assert.equal(beforeClear(), false);
    assert.equal(player().sourceKey, null);
    const beforeLogout = reserveCollectionPlayback();
    player().resetUserData();
    assert.equal(beforeLogout(), false);
  });
});
