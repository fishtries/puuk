import { AppState } from 'react-native';
import { authFetch } from '../../shared/api/api';
import { startWavePlanSync } from '../wavePlan';

const mockSession = { owner: { origin: 'https://plan.test' } };
let mockIndex, mockNetwork, mockState, mockOnline, mockSaved;
jest.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: (_, cb) => {
      mockState = cb;
      return {
        remove: () => {
          mockState = null;
        },
      };
    },
  },
}));
jest.mock('../session', () => ({
  getOfflineSession: () => mockSession,
  isOfflineSessionCurrent: (session) => session === mockSession,
  ownerKey: () => 'owner',
  subscribeOfflineIndex: (cb) => {
    mockIndex = cb;
    return () => {
      mockIndex = null;
    };
  },
}));
jest.mock('../../utils/networkPolicy', () => ({
  getCurrentNetworkPolicy: () => ({ isConnected: mockOnline }),
  subscribeNetworkPolicy: (cb) => {
    mockNetwork = cb;
    return () => {
      mockNetwork = null;
    };
  },
}));
jest.mock('../storage', () => ({
  offlineDatabase: async () => ({
    execSync() {},
    getAllAsync: async () => [{ track_id: 'track' }],
    getFirstSync: () => mockSaved,
    runSync: (_, owner, inventory, updated) => {
      mockSaved = { owner, inventory, updated };
    },
  }),
}));
jest.mock('../../shared/api/api', () => ({ authFetch: jest.fn() }));
jest.mock('../../shared/api/media', () => ({
  boundedMediaOperation: (fn, { signal }) => fn(signal),
}));

let stop;
const drain = (unchangedPlayback = true) =>
  mockIndex({ type: 'interactions-drained', unchangedPlayback });
const advance = (ms) => jest.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  AppState.currentState = 'active';
  mockOnline = true;
  mockSaved = null;
  authFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ starts: [], next: {}, blocked: [] }),
  });
  stop = startWavePlanSync();
  drain(false);
  await advance(1000);
  expect(authFetch).toHaveBeenCalledTimes(1);
  authFetch.mockClear();
});

afterEach(() => {
  stop();
  jest.useRealTimers();
});

test.each([
  ['active', 5],
  ['background', 10],
])(
  'unchanged feedback in %s has a fixed %i-minute deadline, even after the final song',
  async (state, minutes) => {
    AppState.currentState = state;
    drain();
    await advance(120_000);
    drain();
    await advance((minutes - 2) * 60_000 - 1);
    expect(authFetch).not.toHaveBeenCalled();
    await advance(1);
    expect(authFetch).toHaveBeenCalledTimes(1);
    await advance(1_200_000);
    expect(authFetch).toHaveBeenCalledTimes(1);
  },
);

test('new ratings bypass playback coalescing and no stale timer repeats them', async () => {
  drain();
  await advance(120_000);
  drain(false);
  await advance(1000);
  expect(authFetch).toHaveBeenCalledTimes(1);
  await advance(300_000);
  expect(authFetch).toHaveBeenCalledTimes(1);
});

test('foreground shortens the pending deadline and offline work resumes on reconnect', async () => {
  AppState.currentState = 'background';
  drain();
  await advance(240_000);
  AppState.currentState = 'active';
  mockState('active');
  await advance(60_000);
  expect(authFetch).toHaveBeenCalledTimes(1);
  drain();
  mockOnline = false;
  mockNetwork({ isConnected: false });
  await advance(600_000);
  expect(authFetch).toHaveBeenCalledTimes(1);
  mockOnline = true;
  mockNetwork({ isConnected: true });
  await advance(1000);
  expect(authFetch).toHaveBeenCalledTimes(2);
});

test('stopping removes subscriptions and cancels the trailing refresh', async () => {
  drain();
  stop();
  expect(mockState).toBeNull();
  expect(mockIndex).toBeNull();
  expect(mockNetwork).toBeNull();
  await advance(600_000);
  expect(authFetch).not.toHaveBeenCalled();
});
