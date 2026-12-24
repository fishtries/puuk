let mockSavedMode = 'baseline';
jest.mock('expo-sqlite/kv-store', () => ({
  __esModule: true,
  default: {
    getItemSync: () => mockSavedMode,
    setItemAsync: async (_, mode) => { mockSavedMode = mode; },
  },
}));
const original = process.env.EXPO_PUBLIC_TAB_TRACE;
function boot(mode, enabled = true) {
  mockSavedMode = mode;
  jest.resetModules();
  process.env.EXPO_PUBLIC_TAB_TRACE = enabled ? 'true' : 'false';
  return require('../tabTrace');
}
afterEach(() => {
  if (original === undefined) delete process.env.EXPO_PUBLIC_TAB_TRACE;
  else process.env.EXPO_PUBLIC_TAB_TRACE = original;
});

test('reports native touch delivery separately from route commit and frame callback', () => {
  const trace = boot('baseline');
  const now = performance.now();
  trace.recordTabTouch('up', { nativeEvent: { timestamp: now - 25 } });
  trace.markTabTrace('tab-press', { tab: 'Library' });
  trace.markTabTrace('route-commit', { tab: 'Library' });
  const report = JSON.parse(trace.tabTraceReport());
  expect(report.experiment).toBe('baseline');
  expect(report.events.map(e => e.name)).toEqual(['tab-touch-up', 'tab-press', 'route-commit']);
  expect(report.events[0].deliveryMs).toBeGreaterThanOrEqual(25);
});

test('experiment changes only on restart and normal releases always run the services', async () => {
  const trace = boot('baseline');
  await trace.selectExperiment('no-services');
  const start = jest.fn(() => () => {});
  expect(trace.startTracedService('wave', start)).toEqual(expect.any(Function));
  expect(boot(mockSavedMode).startTracedService('wave', start)).toBeUndefined();
  const normal = boot('no-services', false);
  expect(normal.startTracedService('wave', start)).toEqual(expect.any(Function));
  normal.recordTabTouch('down', { nativeEvent: { timestamp: 1 } });
  expect(JSON.parse(normal.tabTraceReport()).events).toEqual([]);
  expect(start).toHaveBeenCalledTimes(2);
});

test('does not compare an uptime timestamp to the wall clock on a host without performance', () => {
  const originalClock = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  try {
    Object.defineProperty(globalThis, 'performance', { configurable: true, value: undefined });
    const trace = boot('baseline');
    trace.markTabTrace('route-commit');
    trace.recordTabTouch('down', { nativeEvent: { timestamp: 1 } });
    expect(JSON.parse(trace.tabTraceReport()).events).toEqual([
      { name: 'route-commit', ms: expect.any(Number) },
      { name: 'tab-touch-down', ms: expect.any(Number), deliveryMs: null },
    ]);
  } finally {
    Object.defineProperty(globalThis, 'performance', originalClock);
  }
});

test('disabling the Wave service still starts the download scheduler', () => {
  const trace = boot('no-wave');
  const start = jest.fn(() => () => {});
  expect(trace.startTracedService('wave', start)).toBeUndefined();
  expect(trace.startTracedService('downloads', start)).toEqual(expect.any(Function));
  expect(start).toHaveBeenCalledTimes(1);
});

test('a synchronous span preserves the return value and records the start of slow work', () => {
  jest.useFakeTimers();
  try {
    const trace = boot('baseline');
    expect(trace.measureTabTraceSync('fast', () => 'ok')).toBe('ok');
    expect(trace.measureTabTraceSync('slow', () => {
      jest.advanceTimersByTime(521);
      return 7;
    })).toBe(7);
    expect(JSON.parse(trace.tabTraceReport()).events).toEqual([
      { name: 'sync-work', operation: 'slow', ms: 0, durationMs: 521 },
    ]);
    expect(() => trace.measureTabTraceSync('fails', () => { throw new Error('disk'); })).toThrow('disk');
  } finally {
    jest.useRealTimers();
  }
});
