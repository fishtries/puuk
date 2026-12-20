import { probeReadyVersions } from '../versionProbe';
import { authFetch } from '../../../shared/api/api';
import {
  confirmDesiredVersion,
  createReadyVersionReader,
  isOfflineSessionCurrent,
  markMissing,
} from '../..';
import { reconcileRetention } from '..';

jest.mock('../../../shared/api/api', () => ({ authFetch: jest.fn() }));
jest.mock('../..', () => ({
  isOfflineSessionCurrent: jest.fn(),
  createReadyVersionReader: jest.fn(),
  confirmDesiredVersion: jest.fn(),
  markMissing: jest.fn(),
}));
jest.mock('..', () => ({ reconcileRetention: jest.fn() }));

const owner = { origin: 'https://probe.test', userId: '1' };
const session = { owner, activationId: 'probe', generation: 1 };
const expected = { version: 'a'.repeat(64), revision: 7 };
const ready = (session, trackId) => ({
  media: { owner: session.owner, trackId, contentVersion: expected.version },
  expected,
});
const version = 'b'.repeat(64);
const response = { ok: true, json: async () => ({ content_version: version }) };
const blocked = { ok: true, json: async () => ({ audio_unavailable: true }) };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const reader = { capture: jest.fn(), close: jest.fn() };

beforeEach(() => {
  jest.resetAllMocks();
  isOfflineSessionCurrent.mockImplementation((value) => value === session);
  createReadyVersionReader.mockReturnValue(reader);
  reader.capture.mockImplementation(ready);
  confirmDesiredVersion.mockResolvedValue(true);
  authFetch.mockResolvedValue(response);
});

test('deduplicates ready files, validates new version and requests requeue', async () => {
  probeReadyVersions(session, [
    { id: 'a/b', content_version: expected.version },
    { track_id: 'a/b' },
  ]);
  await tick();
  expect(reader.capture).toHaveBeenCalledTimes(1);
  expect(authFetch).toHaveBeenCalledTimes(1);
  expect(authFetch).toHaveBeenCalledWith(
    '/api/tracks/a%2Fb?credits_only=true',
    {
      retry: 0,
      timeout: 3000,
      cache: 'no-store',
    },
  );
  expect(confirmDesiredVersion).toHaveBeenCalledWith(
    session,
    'a/b',
    expected,
    version,
  );
  expect(reconcileRetention).toHaveBeenCalledWith(session);
});

test('only a captured, still current version can trigger a download', async () => {
  reader.capture.mockResolvedValueOnce(null);
  confirmDesiredVersion.mockResolvedValueOnce(false);
  probeReadyVersions(session, [{ id: 'missing' }, { id: 'stale' }]);
  await tick();
  expect(authFetch).toHaveBeenCalledTimes(1);
  expect(confirmDesiredVersion).toHaveBeenCalledWith(
    session,
    'stale',
    expected,
    version,
  );
  expect(reconcileRetention).not.toHaveBeenCalled();
});

test('a recording block invalidates exactly the checked media key', async () => {
  authFetch.mockResolvedValueOnce(blocked);
  probeReadyVersions(session, [{ id: 2 }]);
  await tick();
  expect(markMissing).toHaveBeenCalledWith(
    session,
    ready(session, '2').media,
    'recording_mismatch',
  );
  expect(confirmDesiredVersion).not.toHaveBeenCalled();
  expect(reconcileRetention).not.toHaveBeenCalled();
});

test('network failure leaves readiness alone', async () => {
  authFetch
    .mockRejectedValueOnce(Error('timeout'))
    .mockResolvedValueOnce({ ...blocked, ok: false, status: 403 })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => {
        throw Error('truncated');
      },
    });
  probeReadyVersions(session, [{ id: 1 }, { id: 2 }, { id: 3 }]);
  await tick();
  expect(reader.capture).toHaveBeenCalledTimes(3);
  expect(authFetch).toHaveBeenCalledTimes(3);
  expect(reader.close).toHaveBeenCalledTimes(1);
  expect(confirmDesiredVersion).not.toHaveBeenCalled();
  expect(markMissing).not.toHaveBeenCalled();
});

test('a session closed during the local check cannot start a request', async () => {
  probeReadyVersions(session, [{ id: 'old' }]);
  isOfflineSessionCurrent.mockReturnValue(false);
  await tick();
  expect(reader.capture).toHaveBeenCalledTimes(1);
  expect(authFetch).not.toHaveBeenCalled();
});

test('late replies cannot invalidate a new login or suppress its check', async () => {
  const next = { ...session, generation: 2 };
  let reply;
  authFetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  );
  probeReadyVersions(session, [{ id: 1 }]);
  await tick();
  isOfflineSessionCurrent.mockImplementation((value) => value === next);
  probeReadyVersions(next, [{ id: 1 }]);
  reply(blocked);
  await tick();
  expect(markMissing).not.toHaveBeenCalled();
  expect(confirmDesiredVersion).toHaveBeenCalledTimes(1);
  expect(confirmDesiredVersion).toHaveBeenCalledWith(
    next,
    '1',
    expected,
    version,
  );
});

test('three slots span overlapping collections and release IDs after completion', async () => {
  const replies = [];
  authFetch.mockImplementation(
    () => new Promise((resolve) => replies.push(resolve)),
  );
  probeReadyVersions(session, [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
  probeReadyVersions(session, [{ id: 2 }, { track_id: '4' }, { id: 5 }]);
  await tick();
  expect(replies).toHaveLength(3);
  replies[1]({ ok: false });
  await tick();
  expect(replies).toHaveLength(4);
  replies[0](response);
  replies[2](response);
  replies[3](response);
  await tick();
  expect(replies).toHaveLength(5);
  expect(createReadyVersionReader).toHaveBeenCalledTimes(1);
  expect(reader.close).not.toHaveBeenCalled();
  replies[4](response);
  await tick();
  expect(reader.close).toHaveBeenCalledTimes(1);
  authFetch.mockResolvedValue(response);
  probeReadyVersions(session, [{ id: 1 }]);
  await tick();
  expect(createReadyVersionReader).toHaveBeenCalledTimes(2);
  expect(reader.close).toHaveBeenCalledTimes(2);
  expect(reader.capture.mock.calls.map(([, id]) => id)).toEqual([
    '1',
    '2',
    '3',
    '4',
    '5',
    '1',
  ]);
});

test('a failed read or close leaves the next probe free to retry', async () => {
  reader.capture.mockRejectedValueOnce(Error('read failed'));
  reader.close.mockImplementationOnce(() => {
    throw Error('close failed');
  });
  probeReadyVersions(session, [{ id: 'retry' }, { id: 'ok' }]);
  await tick();
  expect(authFetch).toHaveBeenCalledTimes(1);
  expect(reader.close).toHaveBeenCalledTimes(1);
  probeReadyVersions(session, [{ id: 'retry' }]);
  await tick();
  expect(createReadyVersionReader).toHaveBeenCalledTimes(2);
  expect(reader.close).toHaveBeenCalledTimes(2);
  expect(confirmDesiredVersion).toHaveBeenCalledWith(
    session,
    'retry',
    expected,
    version,
  );
});
