import { readWaveQueue, startOfflineWave, waveJobPriorities } from '../wave';
import { enforceStorageBudget } from '../budget';
import { listReasonTracks } from '../collections';
import { readPlayableIds } from '../index';
import { getLocalDislikeIds } from '../outbox/runtime';

const mockSession = { owner: { origin: 'https://wave.test', userId: '1' } };
let mockIndex;
let mockQueue;
jest.mock('../session', () => ({
  getOfflineSession: () => mockSession,
  isOfflineSessionCurrent: (session) => session === mockSession,
  ownerKey: () => 'user',
  subscribeOfflineIndex: (listener) => {
    mockIndex = listener;
    return () => {
      mockIndex = undefined;
    };
  },
}));
jest.mock('../wavePlan', () => ({ startWavePlanSync: () => () => {} }));
jest.mock('../storage', () => ({
  offlineDatabase: async () => ({
    execSync() {},
    getFirstSync: () => mockQueue,
  }),
}));
jest.mock('../index', () => ({
  readPlayableIds: jest.fn(async (_, ids) => new Set(ids)),
}));
jest.mock('../collections', () => ({
  listReasonTracks: jest.fn(async () => ['previous']),
}));
jest.mock('../downloads/runtime', () => ({
  subscribeBackgroundDownloadStatus: () => () => {},
  getBackgroundDownloadStatus: () => 'available',
}));
jest.mock('../outbox/runtime', () => ({
  getLocalDislikeIds: jest.fn(async () => new Set()),
}));
jest.mock('../budget', () => ({
  setWaveBudgetReclaimer() {},
  enforceStorageBudget: jest.fn(async () => true),
}));
jest.mock('../../shared/storage/settings', () => ({
  getSettings: () => ({}),
  addSettingsListener: () => () => {},
}));

const flush = () => new Promise((resolve) => setImmediate(resolve));
const emit = (type) => mockIndex({ type, session: mockSession });
let stop;
beforeEach(async () => {
  jest.clearAllMocks();
  mockQueue = {
    current_track: null,
    reserve_future: null,
    history: '[]',
    future: '[]',
  };
  stop = startOfflineWave();
  await flush();
  expect(readPlayableIds).toHaveBeenCalledWith(mockSession, ['previous']);
  jest.clearAllMocks();
});
afterEach(() => {
  stop();
  expect(mockIndex).toBeUndefined();
});

test('no candidates need no ratings or retained track reads for scheduling', async () => {
  expect(await waveJobPriorities(mockSession)).toEqual(new Map());
  mockQueue.reserve_future = '[]';
  expect(await waveJobPriorities(mockSession)).toEqual(new Map());
  expect(getLocalDislikeIds).not.toHaveBeenCalled();
  expect(listReasonTracks).not.toHaveBeenCalled();
});

test('scheduling refuses an activation change even without any candidates', async () => {
  await expect(waveJobPriorities({ ...mockSession })).rejects.toThrow(
    /session/,
  );
  mockQueue = null;
  await expect(waveJobPriorities(mockSession)).rejects.toThrow(/activation/);
});

test('only the exact reserve text can be reused, with fresh ratings, current track and reasons', async () => {
  const first = { id: 'one' },
    second = { id: 'two' };
  mockQueue.reserve_future = JSON.stringify([first, second, first]);
  const parse = jest.spyOn(JSON, 'parse');
  const priority = async (retained = ['one', 'two']) => {
    listReasonTracks.mockResolvedValueOnce(retained);
    return [...(await waveJobPriorities(mockSession)).keys()];
  };
  try {
    expect(await priority()).toEqual(['one', 'two']);
    expect(await priority(['two'])).toEqual(['two']);
    mockQueue.current_track = JSON.stringify(second);
    expect(await priority()).toEqual(['one']);
    mockQueue.current_track = null;
    getLocalDislikeIds.mockResolvedValueOnce(new Set(['one']));
    expect(await priority()).toEqual(['two']);
    expect(
      parse.mock.calls.filter(([text]) => text === mockQueue.reserve_future),
    ).toHaveLength(1);
  } finally {
    parse.mockRestore();
  }
  const snapshot = await readWaveQueue(mockSession);
  snapshot.reserve[0].id = 'changed';
  expect(await priority()).toEqual(['one', 'two']);
  mockQueue.reserve_future = JSON.stringify([second, first]);
  expect(await priority()).toEqual(['two', 'one']);
});

test('lyrics writes check storage without rechecking all past Wave downloads', async () => {
  for (let i = 0; i < 10; i++) {
    emit('lyrics');
    await flush();
  }
  expect(enforceStorageBudget).toHaveBeenCalledTimes(10);
  expect(listReasonTracks).not.toHaveBeenCalled();
  expect(readPlayableIds).not.toHaveBeenCalled();
});

test.each(['opened', 'wave-queue', 'rating', 'ratings-refreshed'])(
  'a pending %s still updates the reserve when followed by lyrics',
  async (type) => {
    let release;
    enforceStorageBudget.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    emit('lyrics');
    await flush();
    emit(type);
    emit('lyrics');
    release();
    await flush();
    expect(readPlayableIds).toHaveBeenCalledTimes(1);
    expect(enforceStorageBudget).toHaveBeenCalledTimes(2);
  },
);
