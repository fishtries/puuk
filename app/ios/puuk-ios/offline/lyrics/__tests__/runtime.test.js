import { createMediaSync } from '../../mediaSync';

const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

function setup(initialState = 'active') {
  const session = { owner: { origin: 'server', userId: '1' }, activationId: 'a', generation: 1 };
  const key = { owner: session.owner, trackId: 'track', contentVersion: 'a'.repeat(64) };
  let current = session;
  let local = 'unknown';
  let online = true;
  let index, network, app;
  const refresh = jest.fn(async (s, k, { signal }) => {
    if (!online || signal.aborted || current !== s) return { state: 'unknown' };
    local = 'ready';
    return { state: local };
  });
  const listUnknown = jest.fn(async () => local === 'unknown' ? [key] : []);
  const start = createMediaSync({
    getSession: () => current, isCurrent: s => s === current,
    listUnknown, refresh, getAppState: () => initialState,
    subscribeIndex: fn => { index = fn; return () => {}; },
    subscribeNetwork: fn => { network = fn; return () => {}; },
    getNetwork: () => ({ isConnected: online }),
    subscribeAppState: fn => { app = fn; return () => {}; },
  });
  return { session, key, refresh, start, listUnknown, index: e => index(e), network: value => { online = value; network({ isConnected: value }); },
    app: state => app(state), local: () => local, changeOwner: () => { current = null; } };
}

test.each(['background', 'inactive'])('an iOS %s launch defers repairs until foreground', async initialState => {
  const t = setup(initialState);
  const stop = t.start();
  try {
    t.index({ type: 'published', session: t.session, mediaKey: t.key });
    t.network(false);
    t.network(true);
    await flush();
    expect(t.listUnknown).not.toHaveBeenCalled();
    expect(t.refresh).not.toHaveBeenCalled();
    t.app('active');
    await flush();
    t.app('active');
    await flush();
    expect(t.listUnknown).toHaveBeenCalledTimes(1);
    expect(t.refresh).toHaveBeenCalledTimes(1);
  } finally { stop(); }
});

test('new audio arriving during an empty scan starts without a batch delay', async () => {
  const t = setup();
  let release;
  t.listUnknown.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const stop = t.start();
  try {
    t.index({ type: 'published', session: t.session, mediaKey: t.key });
    release([]);
    await flush();
    expect(t.refresh).toHaveBeenCalledTimes(1);
  } finally { stop(); }
});

test('new audio starts immediately without spending or postponing the next repair batch', async () => {
  jest.useFakeTimers();
  const t = setup();
  const key = trackId => ({ ...t.key, trackId });
  const rows = Array.from({ length: 105 }, (_, i) => key(String(i).padStart(3, '0')));
  t.listUnknown.mockImplementation(async (_, cursor, limit) =>
    rows.filter(row => row.trackId > cursor).slice(0, limit));
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(0);
    expect(t.refresh).toHaveBeenCalledTimes(50);
    for (let i = 0; i < 4; i++) {
      await jest.advanceTimersByTimeAsync(200);
      const mediaKey = key('new-' + i);
      t.index({ type: 'published', session: t.session, mediaKey });
      await flush();
      expect(t.refresh.mock.lastCall[1]).toBe(mediaKey);
    }
    await jest.advanceTimersByTimeAsync(199);
    expect(t.refresh).toHaveBeenCalledTimes(54);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.refresh).toHaveBeenCalledTimes(104);
    await jest.advanceTimersByTimeAsync(1000);
    expect(t.refresh.mock.calls.slice(54).map(call => call[1])).toEqual(rows.slice(50));
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('an interrupted priority request returns to the newest rows on foreground', async () => {
  jest.useFakeTimers();
  const t = setup();
  const rows = Array.from({ length: 51 }, (_, i) => ({ ...t.key, trackId: String(i + 1).padStart(3, '0') }));
  const fresh = { ...t.key, trackId: '000' };
  t.listUnknown.mockImplementation(async (_, cursor, limit) =>
    rows.filter(row => row.trackId > cursor).slice(0, limit));
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(0);
    let release;
    t.refresh.mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
    rows.unshift(fresh);
    t.index({ type: 'published', session: t.session, mediaKey: fresh });
    t.app('background');
    expect(t.refresh.mock.lastCall[2].signal.aborted).toBe(true);
    t.app('active');
    release();
    await jest.advanceTimersByTimeAsync(0);
    expect(t.refresh.mock.calls[51][1]).toEqual(fresh);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('a burst overflowing the priority queue during a repair restarts from the newest rows', async () => {
  jest.useFakeTimers();
  const t = setup();
  const key = id => ({ ...t.key, trackId: String(id).padStart(3, '0') });
  const rows = [key(100), key(101)];
  const done = new Set();
  let release;
  t.listUnknown.mockImplementation(async (_, cursor, limit) =>
    rows.filter(row => row.trackId > cursor && !done.has(row.trackId)).slice(0, limit));
  t.refresh.mockImplementation(async (_, row) => {
    if (row.trackId === '100') await new Promise(resolve => { release = resolve; });
    done.add(row.trackId);
  });
  const stop = t.start();
  try {
    await flush();
    for (let i = 51; i >= 1; i--) {
      const mediaKey = key(i);
      rows.unshift(mediaKey);
      t.index({ type: 'published', session: t.session, mediaKey });
    }
    release();
    await jest.advanceTimersByTimeAsync(2000);
    expect(done).toEqual(new Set(rows.map(row => row.trackId)));
    expect(t.refresh).toHaveBeenCalledTimes(rows.length);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('publication failure is recovered on reconnect without opening the player', async () => {
  const t = setup(); const stop = t.start(); await flush();
  // A new publication fails after the audio is ready.
  stop();
  const u = setup(); u.network; // publication happens before the first scan settles
  const cleanup = u.start();
  u.network(false); u.index({ type: 'published', session: u.session, mediaKey: u.key });
  await flush(); expect(u.local()).toBe('unknown');
  u.network(true); await flush(); expect(u.local()).toBe('ready');
  u.network(false); expect(u.local()).toBe('ready'); cleanup();
});

test('restart scans unknown media and a closed session fences delayed work', async () => {
  const t = setup(); const stop = t.start(); await flush(); expect(t.local()).toBe('ready'); stop();
  const u = setup(); let complete;
  u.refresh.mockImplementation((s, k, { signal }) => new Promise(resolve => { complete = () => resolve({ state: signal.aborted ? 'unknown' : 'ready' }); }));
  const cleanup = u.start(); await flush();
  const signal = u.refresh.mock.calls[0][2].signal;
  u.changeOwner(); u.index({ type: 'closed', session: u.session });
  expect(signal.aborted).toBe(true); complete(); await flush();
  expect(u.local()).toBe('unknown'); cleanup();
});

test('an unknown track does not prevent other tracks from being prepared on reconnect', async () => {
  const session = { owner: { origin: 'server', userId: '1' }, activationId: 'a', generation: 1 };
  const keys = ['a', 'b'].map(trackId => ({ owner: session.owner, trackId, contentVersion: 'a'.repeat(64) }));
  let network;
  const refresh = jest.fn(async (s, key) => ({ state: key.trackId === 'a' ? 'unknown' : 'ready' }));
  const stop = createMediaSync({
    getSession: () => session, isCurrent: s => s === session,
    listUnknown: async (s, after) => keys.filter(key => key.trackId > after), refresh,
    subscribeIndex: () => () => {}, subscribeNetwork: fn => { network = fn; return () => {}; },
    getNetwork: () => ({ isConnected: false }), subscribeAppState: () => () => {},
  })();
  network({ isConnected: true }); await flush();
  expect(refresh.mock.calls.map(call => call[1].trackId)).toEqual(['a', 'b']);
  network({ isConnected: false }); network({ isConnected: true }); await flush();
  expect(refresh.mock.calls.map(call => call[1].trackId)).toEqual(['a', 'b', 'a', 'b']);
  stop();
});

test('publication bursts share one request slot and deduplicate in-flight keys', async () => {
  const session = { owner: { origin: 'server', userId: '1' }, activationId: 'a', generation: 1 };
  let index; let resolve; let concurrent = 0; let peak = 0;
  const refresh = jest.fn(() => {
    concurrent += 1; peak = Math.max(peak, concurrent);
    return new Promise(done => { resolve = () => { concurrent -= 1; done({ state: 'ready' }); }; });
  });
  const stop = createMediaSync({
    getSession: () => session, isCurrent: s => s === session, listUnknown: async () => [], refresh,
    subscribeIndex: fn => { index = fn; return () => {}; }, subscribeNetwork: () => () => {},
    getNetwork: () => ({}), subscribeAppState: () => () => {},
  })();
  await flush();
  const key = trackId => ({ owner: session.owner, trackId, contentVersion: 'a'.repeat(64) });
  index({ type: 'published', session, mediaKey: key('a') }); await flush();
  for (let i = 0; i < 100; i += 1) index({ type: 'published', session, mediaKey: key('a') });
  index({ type: 'published', session, mediaKey: key('b') });
  expect(refresh).toHaveBeenCalledTimes(1); resolve(); await flush();
  expect(refresh.mock.calls.map(call => call[1].trackId)).toEqual(['a', 'b']);
  expect(peak).toBe(1); resolve(); await flush(); stop();
});

test('publication failure is retried through the provider and remains readable offline', async () => {
  const { createLyricsProvider } = require('../provider');
  const session = { owner: { origin: 'server', userId: '1' }, activationId: 'a', generation: 1 };
  const key = { owner: session.owner, trackId: 'track', contentVersion: 'a'.repeat(64) };
  let saved; let index; let network; let connected = true; let ready = false;
  const fetchLyrics = jest.fn(async () => {
    if (!connected || !ready) throw new Error('network lost');
    return { lyrics: 'Saved text' };
  });
  const provider = createLyricsProvider({
    readMediaKey: async () => key, readLyrics: async () => saved,
    saveLyricsResult: async (s, k, result) => { saved = result; },
    isOfflineSessionCurrent: s => s === session, fetchLyrics,
    fetchContentVersion: async () => key.contentVersion, getAuthGeneration: () => 1,
  });
  const stop = createMediaSync({
    getSession: () => session, isCurrent: s => s === session,
    listUnknown: async (s, after) => !saved && !after ? [key] : [],
    refresh: provider.refreshLyrics,
    subscribeIndex: fn => { index = fn; return () => {}; },
    subscribeNetwork: fn => { network = fn; return () => {}; },
    getNetwork: () => ({ isConnected: false }), subscribeAppState: () => () => {},
  })();
  network({ isConnected: true });
  index({ type: 'published', session, mediaKey: key }); await flush();
  expect(saved).toBeUndefined();
  connected = false; network({ isConnected: false });
  ready = true; connected = true; network({ isConnected: true }); await flush();
  expect(saved).toMatchObject({ state: 'ready', payload: { lyrics: 'Saved text' } });
  connected = false; network({ isConnected: false });
  const calls = fetchLyrics.mock.calls.length;
  await expect(provider.readSelectedLyrics(session, key.trackId)).resolves.toMatchObject({ state: 'ready', payload: { lyrics: 'Saved text' } });
  expect(fetchLyrics).toHaveBeenCalledTimes(calls);
  stop();
});

test('bounded scans resume past persistent unknown results on a later reconnect', async () => {
  const session = { owner: { origin: 'server', userId: '1' }, activationId: 'a', generation: 1 };
  const keys = Array.from({ length: 55 }, (_, i) => ({ owner: session.owner, trackId: String(i).padStart(2, '0'), contentVersion: 'a'.repeat(64) }));
  let network;
  const refresh = jest.fn(async () => ({ state: 'unknown' }));
  const stop = createMediaSync({
    getSession: () => session, isCurrent: s => s === session,
    listUnknown: async (s, after, limit) => keys.filter(key => key.trackId > after).slice(0, limit), refresh,
    subscribeIndex: () => () => {}, subscribeNetwork: fn => { network = fn; return () => {}; },
    getNetwork: () => ({ isConnected: false }), subscribeAppState: () => () => {},
  })();
  network({ isConnected: true }); for (let i = 0; i < 10; i += 1) await flush();
  expect(refresh).toHaveBeenCalledTimes(50);
  network({ isConnected: false }); network({ isConnected: true }); await flush();
  expect(refresh.mock.calls.slice(50).map(call => call[1].trackId)).toEqual(['50', '51', '52', '53', '54']);
  stop();
});

test('a new download jumps ahead of the repair backlog and the scan continues without a network event', async () => {
  jest.useFakeTimers();
  const session = { owner: { origin: 'server', userId: '1' }, activationId: 'a', generation: 1 };
  const key = trackId => ({ owner: session.owner, trackId, contentVersion: 'a'.repeat(64) });
  const backlog = Array.from({ length: 55 }, (_, i) => key(String(i).padStart(2, '0')));
  let index, release;
  const refresh = jest.fn(async () => ({ state: 'ready' }))
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
  const stop = createMediaSync({
    getSession: () => session, isCurrent: s => s === session,
    listUnknown: async (s, after, limit) => backlog.filter(entry => entry.trackId > after).slice(0, limit), refresh,
    subscribeIndex: fn => { index = fn; return () => {}; }, subscribeNetwork: () => () => {},
    getNetwork: () => ({ isConnected: true }), subscribeAppState: () => () => {},
  })();
  try {
    await flush();
    index({ type: 'published', session, mediaKey: key('new') });
    release({ state: 'ready' });
    await jest.advanceTimersByTimeAsync(0);
    expect(refresh.mock.calls.slice(0, 3).map(call => call[1].trackId)).toEqual(['00', 'new', '01']);
    expect(refresh).toHaveBeenCalledTimes(50);
    await jest.advanceTimersByTimeAsync(1000);
    expect(refresh).toHaveBeenCalledTimes(56);
    expect(refresh.mock.lastCall[1].trackId).toBe('54');
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('a failed repair retries once while online, without a retry loop', async () => {
  jest.useFakeTimers();
  const t = setup();
  t.refresh.mockRejectedValue(new Error('timeout'));
  const stop = t.start();
  try {
    await flush();
    await jest.advanceTimersByTimeAsync(180000);
    expect(t.refresh).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('empty provider responses survive short iOS interruptions and retry only once after ten minutes', async () => {
  jest.useFakeTimers();
  const t = setup();
  const rows = Array.from({ length: 101 }, (_, i) => ({ ...t.key, trackId: String(i).padStart(3, '0') }));
  t.listUnknown.mockImplementation(async (_, cursor, limit) =>
    rows.filter(row => row.trackId > cursor).slice(0, limit));
  t.refresh.mockResolvedValue({ state: 'unknown', retryLater: true });
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(62_000);
    expect(t.refresh).toHaveBeenCalledTimes(101);
    for (const state of ['inactive', 'background']) {
      t.app(state);
      t.app('active');
      await jest.advanceTimersByTimeAsync(10_000);
      expect(t.refresh).toHaveBeenCalledTimes(101);
    }
    await jest.advanceTimersByTimeAsync(519_999);
    expect(t.refresh).toHaveBeenCalledTimes(101);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.refresh).toHaveBeenCalledTimes(151);
    await jest.advanceTimersByTimeAsync(1_800_000);
    expect(t.refresh).toHaveBeenCalledTimes(202);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test.each(['foreground', 'reconnect'])('%s after two empty lookups does not restart a library of misses', async event => {
  jest.useFakeTimers();
  const t = setup();
  const rows = Array.from({ length: 852 }, (_, i) => ({
    ...t.key, trackId: String(i).padStart(4, '0'),
  }));
  t.listUnknown.mockImplementation(async (_, cursor, limit) =>
    rows.filter(row => row.trackId > cursor).slice(0, limit));
  t.refresh.mockResolvedValue({ state: 'unknown', retryLater: true });
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(22 * 60_000);
    expect(t.refresh).toHaveBeenCalledTimes(1704);
    if (event === 'foreground') t.app('background');
    else t.network(false);
    await jest.advanceTimersByTimeAsync(10_000);
    if (event === 'foreground') t.app('active');
    else t.network(true);
    await jest.advanceTimersByTimeAsync(12 * 60_000);
    expect(t.refresh).toHaveBeenCalledTimes(1704);
    const fresh = { ...t.key, trackId: 'fresh' };
    t.index({ type: 'published', session: t.session, mediaKey: fresh });
    await flush();
    expect(t.refresh).toHaveBeenCalledTimes(1705);
    expect(t.refresh.mock.calls.at(-1)[1]).toBe(fresh);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('two empty lookups cool down from the last response, then recheck on demand without another timer', async () => {
  jest.useFakeTimers();
  const t = setup();
  t.refresh.mockResolvedValue({ state: 'unknown', retryLater: true });
  const resume = async () => {
    t.app('inactive');
    t.app('active');
    await flush();
  };
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    await jest.advanceTimersByTimeAsync(60 * 60_000 - 1);
    await resume();
    expect(t.refresh).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.refresh).toHaveBeenCalledTimes(2);
    await resume();
    expect(t.refresh).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(12 * 60_000);
    await resume();
    expect(t.refresh).toHaveBeenCalledTimes(3);
    t.refresh.mockResolvedValue({ state: 'ready' });
    await jest.advanceTimersByTimeAsync(48 * 60_000);
    await resume();
    expect(t.refresh).toHaveBeenCalledTimes(4);
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(t.refresh).toHaveBeenCalledTimes(4);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('a new version, a later publication or another session bypasses a repeated lookup delay', async () => {
  jest.useFakeTimers();
  const t = setup();
  t.refresh.mockResolvedValue({ state: 'unknown', retryLater: true });
  const keys = ['version', 'publish', 'session'].map(trackId => ({ ...t.key, trackId }));
  const original = keys[0];
  t.listUnknown.mockImplementation(async () => keys.slice());
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(22 * 60_000);
    expect(t.refresh).toHaveBeenCalledTimes(6);
    keys[0] = { ...original, contentVersion: 'b'.repeat(64) };
    t.app('inactive');
    t.app('active');
    await flush();
    expect(t.refresh.mock.calls.slice(6).map(call => call[1])).toEqual([keys[0]]);
    t.index({ type: 'published', session: t.session, mediaKey: keys[1] });
    await flush();
    expect(t.refresh.mock.calls.at(-1)[1]).toBe(keys[1]);
    t.index({ type: 'closed' });
    t.index({ type: 'opened' });
    await flush();
    expect(t.refresh.mock.calls.slice(8).map(call => call[1])).toEqual(keys);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('a timeout after a long lookup delay still gets a one-minute retry', async () => {
  jest.useFakeTimers();
  const t = setup();
  t.refresh.mockResolvedValueOnce({ state: 'unknown', retryLater: true })
    .mockResolvedValueOnce({ state: 'unknown', retryLater: true })
    .mockRejectedValueOnce(new Error('timeout'));
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(70 * 60_000);
    t.app('background');
    t.app('active');
    await jest.advanceTimersByTimeAsync(59_999);
    expect(t.refresh).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.refresh).toHaveBeenCalledTimes(4);
    expect(t.local()).toBe('ready');
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('new versions, republication and activation can immediately repair a previous miss', async () => {
  jest.useFakeTimers();
  const t = setup();
  t.refresh.mockResolvedValue({ state: 'unknown', retryLater: true });
  const stop = t.start();
  try {
    await flush();
    const changed = { ...t.key, contentVersion: 'b'.repeat(64) };
    t.listUnknown.mockImplementation(async () => [changed]);
    t.app('background');
    t.app('active');
    await flush();
    expect(t.refresh.mock.calls.map(call => call[1])).toEqual([t.key, changed]);
    const publish = () => t.index({ type: 'published', session: t.session, mediaKey: changed });
    publish();
    await flush();
    t.app('inactive');
    publish();
    t.app('active');
    await flush();
    t.index({ type: 'closed' });
    t.index({ type: 'opened' });
    await flush();
    expect(t.refresh.mock.calls.map(call => call[1])).toEqual([t.key, changed, changed, changed, changed]);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('a transient publication failure gets a prompt retry beside deferred empty responses', async () => {
  jest.useFakeTimers();
  const t = setup();
  const fresh = { ...t.key, trackId: 'fresh' };
  t.refresh.mockResolvedValueOnce({ state: 'unknown', retryLater: true })
    .mockRejectedValueOnce(new Error('timeout'));
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(10_000);
    t.listUnknown.mockImplementation(async () => [t.key, fresh]);
    t.index({ type: 'published', session: t.session, mediaKey: fresh });
    await jest.advanceTimersByTimeAsync(59_999);
    expect(t.refresh).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.refresh.mock.calls.map(call => call[1])).toEqual([t.key, fresh, fresh]);
    await jest.advanceTimersByTimeAsync(529_999);
    expect(t.refresh).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(1);
    expect(t.refresh.mock.calls.map(call => call[1])).toEqual([t.key, fresh, fresh, t.key]);
    await jest.advanceTimersByTimeAsync(1_800_000);
    expect(t.refresh).toHaveBeenCalledTimes(4);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('a mixed scan retries each unresolved track once on its own schedule', async () => {
  jest.useFakeTimers();
  const t = setup();
  const rows = ['temporary', 'empty', 'changing'].map(trackId => ({ ...t.key, trackId }));
  t.listUnknown.mockImplementation(async () => rows.slice());
  const calls = [];
  t.refresh.mockImplementation(async (_, { trackId }) => {
    const again = calls.includes(trackId);
    calls.push(trackId);
    if (trackId === 'temporary') throw new Error('timeout');
    return { state: 'unknown', retryLater: trackId === 'empty' || again };
  });
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(['temporary', 'empty', 'changing', 'temporary', 'changing']);
    await jest.advanceTimersByTimeAsync(540_000);
    expect(calls.slice(5)).toEqual(['empty']);
    await jest.advanceTimersByTimeAsync(1_800_000);
    expect(calls).toHaveLength(6);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test.each(['foreground', 'reconnect'])('%s during a long scan keeps pending retries before the saved cursor', async event => {
  jest.useFakeTimers();
  const t = setup();
  const rows = Array.from({ length: 52 }, (_, i) => ({
    ...t.key, trackId: String(i).padStart(3, '0'),
  }));
  t.listUnknown.mockImplementation(async (_, cursor, limit) =>
    rows.filter(row => row.trackId > cursor).slice(0, limit));
  t.refresh.mockResolvedValueOnce({ state: 'unknown', retryLater: true })
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValue({ state: 'ready' });
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(10);
    expect(t.refresh).toHaveBeenCalledTimes(50);
    if (event === 'foreground') {
      t.app('background');
      t.app('active');
    } else {
      t.network(false);
      t.network(true);
    }
    await jest.advanceTimersByTimeAsync(10_000);
    expect(t.refresh).toHaveBeenCalledTimes(52);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(t.refresh.mock.calls.slice(52).map(call => call[1])).toEqual([rows[1]]);
    await jest.advanceTimersByTimeAsync(1_800_000);
    expect(t.refresh.mock.calls.slice(52).map(call => call[1])).toEqual([rows[1], rows[0]]);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('short iOS interruptions do not restart a wave of failed network requests', async () => {
  jest.useFakeTimers();
  const t = setup();
  const rows = Array.from({ length: 101 }, (_, i) => ({
    ...t.key, trackId: String(i).padStart(3, '0'),
  }));
  t.listUnknown.mockImplementation(async (_, cursor, limit) =>
    rows.filter(row => row.trackId > cursor).slice(0, limit));
  t.refresh.mockRejectedValue(new Error('timeout'));
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(5_000);
    for (const state of ['inactive', 'background']) {
      t.app(state);
      t.app('active');
      await jest.advanceTimersByTimeAsync(10_000);
      expect(t.refresh).toHaveBeenCalledTimes(rows.length);
    }
    await jest.advanceTimersByTimeAsync(37_000);
    expect(t.refresh).toHaveBeenCalledTimes(151);
    t.app('inactive');
    t.app('active');
    await jest.advanceTimersByTimeAsync(1_800_000);
    expect(t.refresh.mock.calls.map(call => call[1])).toEqual([...rows, ...rows]);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('a burst during a retry still discovers publications outside the priority queue', async () => {
  jest.useFakeTimers();
  const t = setup();
  const key = i => ({ ...t.key, trackId: String(i).padStart(3, '0') });
  const rows = Array.from({ length: 51 }, (_, i) => key(i + 100));
  t.listUnknown.mockImplementation(async (_, cursor, limit) =>
    rows.filter(row => row.trackId > cursor).slice(0, limit));
  t.refresh.mockRejectedValue(new Error('timeout'));
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(61_500);
    const fresh = Array.from({ length: 52 }, (_, i) => key(i));
    rows.unshift(...fresh);
    for (const mediaKey of fresh) t.index({ type: 'published', session: t.session, mediaKey });
    await jest.advanceTimersByTimeAsync(1_800_000);
    const hits = t.refresh.mock.calls.map(call => call[1].trackId).sort();
    expect(hits).toEqual(rows.flatMap(row => [row.trackId, row.trackId]));
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('a freed retry slot never gives an overflow track a third request', async () => {
  jest.useFakeTimers();
  const t = setup();
  const size = 16_385;
  const hits = new Uint8Array(size);
  t.listUnknown.mockImplementation(async (_, cursor, limit) => {
    const batch = [];
    for (let i = cursor === '' ? 0 : Number(cursor) + 1; batch.length < limit && i < size; i++) {
      if (i === 0 && hits[0] === 2) continue;
      batch.push({ ...t.key, trackId: String(i) });
    }
    return batch;
  });
  t.refresh.mockImplementation(async (_, { trackId }) => {
    hits[trackId]++;
    if (trackId === '0' && hits[0] === 2) return { state: 'ready' };
    return { state: 'unknown', retryLater: Number(trackId) % 2 === 0 };
  });
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(4_000_000);
    expect(hits.every(count => count === 2)).toBe(true);
  } finally {
    stop();
    jest.useRealTimers();
  }
});

test('reconnecting retries network failures immediately without repeating completed empty lookups', async () => {
  jest.useFakeTimers();
  const t = setup();
  const other = { ...t.key, trackId: 'other' };
  let recovered = false;
  let saved = false;
  t.listUnknown.mockImplementation(async () => saved ? [t.key] : [t.key, other]);
  t.refresh.mockImplementation(async (_, key) => {
    if (key === t.key) return { state: 'unknown', retryLater: true };
    if (!recovered) throw new Error('timeout');
    saved = true;
    return { state: 'ready' };
  });
  const stop = t.start();
  try {
    await jest.advanceTimersByTimeAsync(2_000);
    t.network(false);
    recovered = true;
    t.network(true);
    await flush();
    for (let i = 0; i < 5; i++) {
      t.network(false);
      t.network(true);
      await flush();
    }
    await jest.advanceTimersByTimeAsync(597_999);
    expect(t.refresh.mock.calls.map(call => call[1])).toEqual([t.key, other, other]);
    await jest.advanceTimersByTimeAsync(1_800_000);
    expect(t.refresh.mock.calls.map(call => call[1])).toEqual([t.key, other, other, t.key]);
  } finally {
    stop();
    jest.useRealTimers();
  }
});
