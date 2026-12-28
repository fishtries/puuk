import { AppState } from 'react-native';
import { addNetworkStateListener, getNetworkStateAsync } from 'expo-network';
import {
  addSettingsListener,
  getSettings,
} from '../../../shared/storage/settings';
import * as index from '../../index';
import {
  createDownloadScheduler,
  getIOSBackgroundDownloadTransport,
} from '../index';
import {
  batchBackgroundDownloads,
  cancelBackgroundDownload,
  enqueueBackgroundDownload,
  enqueueBackgroundDownloads,
  finishBackgroundDownloadRestore,
  getBackgroundDownloadStatus,
  startBackgroundDownloads,
} from '../runtime';

jest.mock('expo-network', () => ({
  addNetworkStateListener: jest.fn(),
  getNetworkStateAsync: jest.fn(),
}));
jest.mock('../../../shared/storage/settings', () => ({
  addSettingsListener: jest.fn(),
  getSettings: jest.fn(),
}));
jest.mock('../../index', () => ({
  getOfflineSession: jest.fn(),
  isOfflineSessionCurrent: jest.fn(),
  subscribeOfflineIndex: jest.fn(),
}));
jest.mock('../index', () => ({
  createDownloadScheduler: jest.fn(),
  getIOSBackgroundDownloadTransport: jest.fn(),
}));

test('reports unsupported builds without accepting background jobs', async () => {
  getIOSBackgroundDownloadTransport.mockReturnValue(null);
  expect(startBackgroundDownloads()).toBeUndefined();
  expect(getBackgroundDownloadStatus()).toBe('unsupported');
  expect(await enqueueBackgroundDownload({}, 'track', 'playlist')).toEqual({
    status: 'unsupported',
  });
  expect(await enqueueBackgroundDownloads({}, [], () => true)).toBe(false);
  expect(createDownloadScheduler).not.toHaveBeenCalled();
});

test('download scheduling waits for storage protection and retries on foreground after failure', async () => {
  const remove = jest.fn();
  const appState = jest.spyOn(AppState, 'addEventListener').mockReturnValue({ remove });
  const scheduler = {
    wake: jest.fn(), sessionChanged: jest.fn().mockResolvedValue(), stop: jest.fn(),
    enqueue: jest.fn().mockResolvedValue({ jobId: 'job' }),
  };
  let fail;
  const prepareStorage = jest.fn()
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockResolvedValueOnce();
  getIOSBackgroundDownloadTransport.mockReturnValue({ prepareStorage });
  getNetworkStateAsync.mockResolvedValue({ isConnected: true, type: 'WIFI' });
  createDownloadScheduler.mockReturnValue(scheduler);
  addNetworkStateListener.mockReturnValue({ remove });
  index.subscribeOfflineIndex.mockReturnValue(remove);
  addSettingsListener.mockReturnValue(remove);
  const session = { activationId: 'test' };
  index.getOfflineSession.mockReturnValue(session);
  index.isOfflineSessionCurrent.mockReturnValue(true);
  const stop = startBackgroundDownloads();
  try {
    finishBackgroundDownloadRestore();
    expect(getBackgroundDownloadStatus()).toBe('initializing');
    fail(new Error('cannot exclude from backup'));
    await Promise.resolve();
    expect(await enqueueBackgroundDownload(session, 'track', 'playlist')).toEqual({ status: 'unavailable' });
    expect(scheduler.sessionChanged).not.toHaveBeenCalled();
    expect(scheduler.enqueue).not.toHaveBeenCalled();
    appState.mock.lastCall[1]('active');
    await Promise.resolve();
    expect(prepareStorage).toHaveBeenCalledTimes(2);
    expect(getBackgroundDownloadStatus()).toBe('available');
    expect(scheduler.sessionChanged).toHaveBeenCalledTimes(1);
    expect(await enqueueBackgroundDownload(session, 'track', 'playlist')).toMatchObject({ status: 'queued' });
  } finally {
    stop();
    appState.mockRestore();
    jest.clearAllMocks();
  }
});

test('gates startup on auth restore and wires the singleton to session, network and settings', async () => {
  const session = { activationId: 'login' };
  const scheduler = {
    wake: jest.fn(),
    sessionChanged: jest.fn().mockResolvedValue(),
    enqueue: jest.fn().mockResolvedValue({ jobId: 'job' }),
    enqueueMissing: jest.fn().mockResolvedValue(true),
    batchMutations: jest.fn(work => work()),
    cancel: jest.fn().mockResolvedValue(true),
    stop: jest.fn(),
  };
  const prepareStorage = jest.fn().mockResolvedValue();
  const remove = jest.fn();
  const appState = jest
    .spyOn(AppState, 'addEventListener')
    .mockReturnValue({ remove });
  getIOSBackgroundDownloadTransport.mockReturnValue({ prepareStorage });
  createDownloadScheduler.mockReturnValue(scheduler);
  getSettings.mockReturnValue({ allowCellularDownloads: true });
  index.getOfflineSession.mockReturnValue(session);
  index.isOfflineSessionCurrent.mockImplementation(
    (value) => value === session,
  );
  index.subscribeOfflineIndex.mockReturnValue(remove);
  addNetworkStateListener.mockReturnValue({ remove });
  addSettingsListener.mockReturnValue(remove);
  let completeNetworkRead;
  getNetworkStateAsync.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        completeNetworkRead = resolve;
      }),
  );

  const stop = startBackgroundDownloads();
  try {
    expect(startBackgroundDownloads()).toBeUndefined();
    expect(createDownloadScheduler).toHaveBeenCalledTimes(1);
    expect(prepareStorage).toHaveBeenCalledTimes(1);
    const [options] = createDownloadScheduler.mock.calls[0];
    const [networkChange] = addNetworkStateListener.mock.calls[0];
    const [settingsChange] = addSettingsListener.mock.calls[0];
    const [indexEvent] = index.subscribeOfflineIndex.mock.calls[0];
    const [, appChange] = appState.mock.calls[0];

    indexEvent({ type: 'opened' });
    networkChange({ isConnected: true, type: 'CELLULAR' });
    completeNetworkRead({ isConnected: false, type: 'NONE' });
    await Promise.resolve();
    expect(options.index.getOfflineSession()).toBeNull();
    expect(
      await enqueueBackgroundDownload(session, 'track', 'playlist'),
    ).toEqual({ status: 'initializing' });
    expect(scheduler.sessionChanged).not.toHaveBeenCalled();

    finishBackgroundDownloadRestore();
    expect(scheduler.sessionChanged).toHaveBeenCalledTimes(1);
    expect(options.index.getOfflineSession()).toBe(session);
    const edit = jest.fn().mockResolvedValue('restored');
    await expect(batchBackgroundDownloads(edit, { requestedBy: session })).resolves.toBe('restored');
    expect(scheduler.batchMutations).toHaveBeenCalledWith(edit, { requestedBy: session });
    expect(options.getNetworkPolicy()).toEqual({
      connected: true,
      type: 'CELLULAR',
      allowCellular: true,
    });
    expect(
      await enqueueBackgroundDownload(session, 'track', 'playlist'),
    ).toEqual({ status: 'queued', jobId: 'job' });
    expect(await cancelBackgroundDownload(session, 'job')).toBe(true);
    const entries = [{ track: 'one', reason: 'playlist' }, { track: 'two', reason: 'playlist' }];
    const eligible = () => true;
    expect(await enqueueBackgroundDownloads({}, entries, eligible)).toBe(false);
    expect(scheduler.enqueueMissing).not.toHaveBeenCalled();
    expect(await enqueueBackgroundDownloads(session, entries, eligible)).toBe(true);
    expect(scheduler.enqueueMissing).toHaveBeenCalledWith(session, entries, eligible);
    scheduler.enqueueMissing.mockRejectedValueOnce(new Error('bulk insert failed'));
    expect(await enqueueBackgroundDownloads(session, entries, eligible)).toBe(false);
    expect(await enqueueBackgroundDownload({}, 'track', 'playlist')).toEqual({
      status: 'session-unavailable',
    });

    getSettings.mockReturnValue({ allowCellularDownloads: false });
    settingsChange({ key: 'allowCellularDownloads' });
    expect(options.getNetworkPolicy().allowCellular).toBe(false);
    networkChange({ isConnected: true, type: 'WIFI' });
    getNetworkStateAsync.mockResolvedValue({ isConnected: true, type: 'WIFI' });
    appChange('active');
    await Promise.resolve();
    await Promise.resolve();
    expect(scheduler.wake).toHaveBeenCalledTimes(3);
    expect(scheduler.wake).toHaveBeenLastCalledWith({ checkSpace: true });
    networkChange({ isConnected: true, type: 'WIFI', isInternetReachable: true });
    expect(scheduler.wake).toHaveBeenCalledTimes(3);
    indexEvent({ type: 'budget', releasedTrackId: 'full', checkSpace: false });
    expect(scheduler.wake).toHaveBeenLastCalledWith({ releasedTrackId: 'full', checkSpace: false });
    indexEvent({ type: 'missing' });
    expect(scheduler.wake).toHaveBeenLastCalledWith({ checkSpace: true });
    indexEvent({ type: 'published', mediaKey: { trackId: 'finished' } });
    expect(scheduler.wake).toHaveBeenLastCalledWith({ releasedTrackId: 'finished' });
    indexEvent({ type: 'closed' });
    expect(scheduler.sessionChanged).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    appState.mockRestore();
  }
  expect(scheduler.stop).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(4);
});
