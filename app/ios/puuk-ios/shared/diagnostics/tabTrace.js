// Enabled only in the IPA built for cold-start measurements.
export const tracingTabs = process.env.EXPO_PUBLIC_TAB_TRACE === 'true';
export const experimentLabels = {
  baseline: ['Контроль', 'Baseline'],
  'no-wave': ['Без офлайн-Волны', 'No offline Wave'],
  'no-collections': ['Без синхронизации коллекций', 'No collection sync'],
  'no-downloads': ['Без фоновых загрузок', 'No background downloads'],
  'no-lyrics': ['Без синхронизации текстов', 'No lyrics sync'],
  'no-artwork': ['Без кэша обложек', 'No offline artwork'],
  'no-services': ['Без пяти фоновых служб', 'Five services off'],
  'lazy-search': ['Ленивый поиск', 'Lazy search'],
  'no-tab-pan': ['Без жеста панели', 'No tab pan'],
  'no-tab-blur': ['Без размытия панели', 'No tab blur'],
};
export const experiments = Object.keys(experimentLabels);
// Start the service investigation in baseline even when a prior IPA disabled a tab feature.
const experimentKey = 'puuk-tab-trace-experiment-v3';
const storage = () => require('expo-sqlite/kv-store').default;
function readExperiment() {
  if (tracingTabs) {
    try {
      const saved = storage().getItemSync(experimentKey);
      if (experiments.includes(saved)) return saved;
    } catch { /* Diagnostics are optional if storage is unavailable. */ }
  }
  return 'baseline';
}

export const experiment = readExperiment();
export const selectExperiment = mode => storage().setItemAsync(experimentKey, mode);

const traceTime = () => globalThis.performance?.now?.() ?? Date.now();
const origin = tracingTabs ? traceTime() : 0;
const events = [];
const observers = [];
const captureMs = 90000;
let dropped = 0;

function add(name, when, detail) {
  if (when - origin > captureMs) return;
  if (events.length >= 1200) { dropped++; return; }
  events.push({ ms: Math.round(when - origin), name, ...detail });
}

export function markTabTrace(name, detail) {
  if (tracingTabs) add(name, traceTime(), detail);
}

// Call around synchronous work only. Waiting for I/O is not time spent blocking JS.
export function measureTabTraceSync(operation, work) {
  if (!tracingTabs) return work();
  const start = traceTime();
  if (start - origin > captureMs) return work();
  try {
    return work();
  } finally {
    const durationMs = Math.round(traceTime() - start);
    if (durationMs >= 20) add('sync-work', start, { operation, durationMs });
  }
}

export function recordTabTouch(phase, event) {
  if (!tracingTabs) return;
  const now = traceTime();
  // On Fabric/iOS UITouch.timestamp and performance.now() use the same uptime clock.
  const native = event.nativeEvent.timestamp;
  const deliveryMs = globalThis.performance?.now && Number.isFinite(native) && native > 0 && native <= now
    ? Math.round(now - native) : null;
  add('tab-touch-' + phase, now, { deliveryMs });
}

export function startTabTrace() {
  if (!tracingTabs) return;
  for (const type of ['event', 'longtask']) {
    try {
      const Observer = globalThis.PerformanceObserver;
      if (!Observer?.supportedEntryTypes.includes(type)) continue;
      const observer = new Observer(list => {
        for (const e of list.getEntries()) {
          const detail = { durationMs: Math.round(e.duration) };
          if (type === 'event') {
            detail.event = e.name;
            detail.queueMs = Math.round(e.processingStart - e.startTime);
            detail.handlerMs = Math.round(e.processingEnd - e.processingStart);
          }
          add(type, e.startTime, detail);
        }
      });
      observer.observe(type === 'event' ? { type, durationThreshold: 40 } : { type });
      observers.push(observer);
      markTabTrace('observing-' + type);
    } catch { markTabTrace('unavailable-' + type); }
  }
  // A delayed timer also catches long microtask chains between RN scheduler tasks.
  let last = traceTime();
  const heartbeat = setInterval(() => {
    const now = traceTime();
    const lateMs = Math.round(now - last - 100);
    if (lateMs >= 50) add('js-timer-late', now, { lateMs });
    last = now;
  }, 100);
  const stop = () => {
    clearInterval(heartbeat);
    for (const o of observers.splice(0)) o.disconnect();
  };
  const timeout = setTimeout(stop, captureMs);
  return () => {
    clearTimeout(timeout);
    stop();
  };
}

export function startTracedService(name, start) {
  if (experiment === 'no-services' || experiment === 'no-' + name) return;
  markTabTrace(name + '-start');
  try { return start(); } finally { markTabTrace(name + '-subscribed'); }
}

export function tabTraceReport() {
  const { Platform } = require('react-native');
  return JSON.stringify({
    format: 'puuk-tab-trace-v3', ios: Platform.Version, experiment, captureMs, dropped,
    events: events.slice().sort((a, b) => a.ms - b.ms),
  }, null, 1);
}
