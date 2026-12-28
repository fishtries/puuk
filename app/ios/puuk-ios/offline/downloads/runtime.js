import { AppState } from 'react-native';
import { addNetworkStateListener, getNetworkStateAsync } from 'expo-network';
import {
  addSettingsListener,
  getSettings,
} from '../../shared/storage/settings';
import * as index from '../index';
import { updateNativeTransferProgress } from '../budget';
import { notifyOfflineIndex } from '../session';
import {
  createDownloadScheduler,
  getIOSBackgroundDownloadTransport,
  resolveDownloadTicket,
} from './index';

let runtime;
let status = 'initializing';
const listeners = new Set();

function setStatus(next) {
  if (status === next) return;
  status = next;
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* Subscribers are independent of the scheduler. */
    }
  }
}

export const getBackgroundDownloadStatus = () => status;

export function subscribeBackgroundDownloadStatus(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function batchBackgroundDownloads(work, options) {
  return runtime?.restored
    ? runtime.scheduler.batchMutations(work, options)
    : work();
}

export async function enqueueBackgroundDownload(session, track, reason) {
  if (!runtime?.restored) return { status };
  if (!index.isOfflineSessionCurrent(session))
    return { status: 'session-unavailable' };
  const queued = await runtime.scheduler.enqueue(session, track, reason);
  return queued ? { status: 'queued', ...queued } : { status: 'rejected' };
}

// False requests the caller's normal per-track checks and error handling.
export async function enqueueBackgroundDownloads(session, entries, eligible) {
  if (!runtime?.restored || !index.isOfflineSessionCurrent(session)) return false;
  try {
    return await runtime.scheduler.enqueueMissing(session, entries, eligible);
  } catch {
    return false;
  }
}

export async function cancelBackgroundDownload(session, jobId) {
  return runtime?.restored ? runtime.scheduler.cancel(session, jobId) : false;
}

export function finishBackgroundDownloadRestore({ clearOrphans = false } = {}) {
  if (!runtime || runtime.restored) return;
  runtime.authReady = true;
  if (clearOrphans) runtime.clearOrphans = true;
  runtime.activate();
}

export function startBackgroundDownloads({ orderJobs, promoteCache } = {}) {
  if (runtime) return undefined;
  const transport = getIOSBackgroundDownloadTransport();
  if (!transport) {
    setStatus('unsupported');
    return undefined;
  }

  let network;
  let networkRevision = 0;
  const lifecycle = { restored: false, authReady: false, storageReady: false, preparing: false };
  let scheduled;
  let progressKey;
  const reconsiderSpace = () => {
    if (scheduled !== undefined) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      if (runtime === lifecycle && lifecycle.restored)
        void scheduler.reconsiderSpace().catch(() => {});
    }, 0);
  };
  const scheduler = createDownloadScheduler({
    index: {
      ...index,
      getOfflineSession: () =>
        lifecycle.restored ? index.getOfflineSession() : null,
    },
    transport,
    resolveTicket: resolveDownloadTicket,
    getNetworkPolicy: () => ({
      connected:
        lifecycle.restored &&
        network?.isConnected === true &&
        network.isInternetReachable !== false,
      type: network?.type,
      allowCellular: getSettings().allowCellularDownloads === true,
    }),
    orderJobs,
    promoteCache,
    onTransferSnapshot(transfers) {
      updateNativeTransferProgress(transfers);
      const key = JSON.stringify(transfers.map(({ operationId, bytesReceived, receipt }) =>
        [operationId, bytesReceived, receipt?.bytes]));
      if (key === progressKey) return;
      progressKey = key;
      const session = index.getOfflineSession();
      if (session) notifyOfflineIndex({ type: 'transfer-progress', session });
    },
    onState: ({ jobId, state, trackId }) => {
      if (runtime === lifecycle && lifecycle.restored && !jobId)
        setStatus(state);
      if (!jobId) return;
      const session = index.getOfflineSession();
      if (session) notifyOfflineIndex({ type: 'download-state', session, jobId, trackId, state });
    },
  });
  lifecycle.scheduler = scheduler;
  lifecycle.sessionChanged = () => {
    void scheduler.sessionChanged().catch(() => {
      if (runtime === lifecycle) setStatus('unavailable');
    });
  };
  runtime = lifecycle;
  setStatus('initializing');

  lifecycle.activate = () => {
    if (runtime !== lifecycle || lifecycle.restored || !lifecycle.authReady || !lifecycle.storageReady) return;
    lifecycle.restored = true;
    setStatus('available');
    if (lifecycle.clearOrphans || index.getOfflineSession()) lifecycle.sessionChanged();
  };
  const prepare = async () => {
    if (lifecycle.storageReady || lifecycle.preparing) return;
    lifecycle.preparing = true;
    try {
      await transport.prepareStorage();
      lifecycle.storageReady = true;
      lifecycle.activate();
    } catch {
      if (runtime === lifecycle) setStatus('unavailable');
    } finally {
      lifecycle.preparing = false;
    }
  };

  const wake = options => {
    if (runtime === lifecycle && lifecycle.restored) void scheduler.wake(options);
  };
  const updateNetwork = (next, foreground = false) => {
    const changed = network?.type !== next?.type ||
      network?.isConnected !== next?.isConnected ||
      (network?.isInternetReachable === false) !== (next?.isInternetReachable === false);
    network = next;
    if (changed || foreground) wake({ checkSpace: true });
  };
  const refreshNetwork = async foreground => {
    const revision = ++networkRevision;
    const next = await getNetworkStateAsync().catch(() => undefined);
    if (revision === networkRevision) updateNetwork(next, foreground);
    else if (foreground) wake({ checkSpace: true });
  };
  const networkSubscription = addNetworkStateListener((next) => {
    networkRevision += 1;
    updateNetwork(next);
  });
  const settingsSubscription = addSettingsListener(({ key }) => {
    if (key === 'allowCellularDownloads') wake({ checkSpace: true });
    if (key === 'offlineBudgetBytes') reconsiderSpace();
  });
  const indexSubscription = index.subscribeOfflineIndex(({ type, releasedTrackId, mediaKey, checkSpace = true }) => {
    if (!lifecycle.storageReady && type === 'opened') void prepare();
    else if (lifecycle.restored && (type === 'opened' || type === 'closed'))
      lifecycle.sessionChanged();
    else if (type === 'cache-cleared') reconsiderSpace();
    else if (type === 'missing' || type === 'budget') wake({ checkSpace, releasedTrackId });
    else if (type === 'published') wake({ releasedTrackId: mediaKey?.trackId });
  });
  const appSubscription = AppState.addEventListener('change', (state) => {
    if (state === 'active') {
      void prepare();
      void refreshNetwork(true);
    }
  });
  void refreshNetwork();
  void prepare();

  return () => {
    runtime = undefined;
    clearTimeout(scheduled);
    scheduler.stop();
    networkSubscription.remove();
    settingsSubscription();
    indexSubscription();
    appSubscription.remove();
    setStatus('initializing');
  };
}
