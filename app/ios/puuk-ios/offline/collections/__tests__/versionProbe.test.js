import { invalidateVersionProbe, probeReadyVersions } from '../versionProbe';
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
  expect(reconcileRetention).toHaveBeenCalledWith(session, { trackId: 'a/b' });
});

test('only a validated unchanged revision can skip another request for two minutes', async () => {
  const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
  const track = { id: 'stable' };
  const check = async () => {
    probeReadyVersions(session, [track]);
    await tick();
  };
  authFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ content_version: expected.version }),
  });
  try {
    await check();
    now.mockReturnValue(120999);
    await check();
    expect(authFetch).toHaveBeenCalledTimes(1);
    expect(reader.capture).toHaveBeenCalledTimes(2);
    now.mockReturnValue(121000);
    await check();
    expect(authFetch).toHaveBeenCalledTimes(2);
    reader.capture.mockImplementation((owner, id) => ({
      ...ready(owner, id),
      expected: { ...expected, revision: 9 },
    }));
    await check();
    expect(authFetch).toHaveBeenCalledTimes(3);
    invalidateVersionProbe(session, track.id);
    await check();
    expect(authFetch).toHaveBeenCalledTimes(4);
    reader.capture.mockResolvedValueOnce(null);
    await check();
    await check();
    expect(authFetch).toHaveBeenCalledTimes(5);
    probeReadyVersions(session, [{ ...track, content_version: version }]);
    await tick();
    expect(authFetch).toHaveBeenCalledTimes(6);
    expect(reconcileRetention).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
  }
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
    expected,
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

test('a replaced file cannot be invalidated by an old reply and a new request gets a fresh capture', async () => {
  let release;
  authFetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const track = { id: 'replaced' };
  probeReadyVersions(session, [track]);
  await tick();
  invalidateVersionProbe(session, track.id);
  probeReadyVersions(session, [track]);
  release(blocked);
  await tick();
  expect(markMissing).not.toHaveBeenCalled();
  expect(reader.capture).toHaveBeenCalledTimes(2);
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(confirmDesiredVersion).toHaveBeenCalledTimes(1);
});

test('a hint arriving during an old GET is rechecked once and cannot directly change a version', async () => {
  let release;
  const stable = {
    ok: true,
    json: async () => ({ content_version: expected.version }),
  };
  authFetch
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValue(stable);
  const id = 'new-hint';
  const hint = { id, content_version: version };
  probeReadyVersions(session, [{ id }]);
  await tick();
  for (let i = 0; i < 10; i++) probeReadyVersions(session, [hint]);
  expect(authFetch).toHaveBeenCalledTimes(1);
  expect(confirmDesiredVersion).not.toHaveBeenCalled();
  release(stable);
  await tick();
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(reader.capture).toHaveBeenCalledTimes(2);
  for (let i = 0; i < 3; i++) {
    probeReadyVersions(session, [hint]);
    await tick();
  }
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(confirmDesiredVersion).not.toHaveBeenCalled();
  const next = 'c'.repeat(64);
  authFetch.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ content_version: next }),
  });
  probeReadyVersions(session, [{ id, content_version: next }]);
  await tick();
  expect(authFetch).toHaveBeenCalledTimes(3);
  expect(confirmDesiredVersion).toHaveBeenCalledWith(
    session,
    id,
    expected,
    next,
  );
});

test('a new watcher for the same activation replaces a stopped in-flight probe', async () => {
  const old = {
    retain: jest.fn(),
    release: jest.fn(),
    current: jest.fn(() => true),
  };
  const next = { retain: jest.fn(), release: jest.fn(), current: () => true };
  const tracks = [{ id: 'restarted' }];
  let release;
  authFetch.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  probeReadyVersions(session, tracks, old);
  await tick();
  old.current.mockReturnValue(false);
  probeReadyVersions(session, tracks, next);
  probeReadyVersions(session, tracks, next);
  release(blocked);
  await tick();
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(reader.capture).toHaveBeenLastCalledWith(session, 'restarted', next);
  expect(markMissing).not.toHaveBeenCalled();
  expect(old.release).toHaveBeenCalledTimes(1);
  expect(next.retain).toHaveBeenCalledTimes(1);
  expect(next.release).toHaveBeenCalledTimes(1);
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

function watchedFiles(ids) {
  return {
    session,
    watched: new Set(ids),
    rows: new Map(ids.map((id) => [id, { version: expected.version }])),
    dirty: new Set(),
    current: jest.fn(() => true),
    retain: jest.fn(),
    release: jest.fn(),
  };
}
const unchanged = {
  ok: true,
  json: async () => ({
    content_version: expected.version,
    audio_unavailable: false,
  }),
};
const listed = (id) => ({
  id,
  content_version: expected.version,
  audio_unavailable: false,
});

test.each([true, false])(
  'a matching fresh collection fences an older GET (blocked %s)',
  async (wasBlocked) => {
    const id = 'reverted-' + wasBlocked;
    const files = watchedFiles([id]);
    let reply;
    authFetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            reply = resolve;
          }),
      )
      .mockResolvedValueOnce(unchanged);
    const check = (track) =>
      probeReadyVersions(session, [track], files, { fresh: true });
    check({
      id,
      content_version: wasBlocked ? null : version,
      audio_unavailable: wasBlocked,
    });
    await tick();
    check(listed(id));
    check(listed(id));
    reply(wasBlocked ? blocked : response);
    await tick();
    expect(authFetch).toHaveBeenCalledTimes(2);
    expect(markMissing).not.toHaveBeenCalled();
    expect(confirmDesiredVersion).not.toHaveBeenCalled();
    expect(files.release).toHaveBeenCalledTimes(2);
  },
);

test('a contradicted fresh hint is debounced until the list changes again', async () => {
  const id = 'contradicted';
  const files = watchedFiles([id]);
  authFetch.mockResolvedValue(unchanged);
  const check = async (hash) => {
    probeReadyVersions(
      session,
      [{ ...listed(id), content_version: hash }],
      files,
      { fresh: true },
    );
    await tick();
  };
  await check(version);
  await check(version);
  await check(expected.version);
  expect(authFetch).toHaveBeenCalledTimes(1);
  await check(version);
  expect(authFetch).toHaveBeenCalledTimes(2);
  expect(confirmDesiredVersion).not.toHaveBeenCalled();
});

test('a fresh, matching library and checked misses need no per-track queue, SQL or HTTP work', () => {
  const ids = Array.from({ length: 5000 }, (_, i) => 'cold-' + i);
  const files = watchedFiles(ids);
  for (const id of ids.slice(2500)) files.rows.delete(id);
  probeReadyVersions(session, ids.map(listed), files, { fresh: true });
  expect(createReadyVersionReader).not.toHaveBeenCalled();
  expect(files.retain).not.toHaveBeenCalled();
  expect(authFetch).not.toHaveBeenCalled();
});

test('local snapshots, dirty, unchecked and incomplete records keep their individual checks', async () => {
  const ids = [
    'local',
    'dirty',
    'waiting',
    'unknown-audio',
    'bad-sha',
    'duplicate',
    'unwatched',
  ];
  const files = watchedFiles(ids);
  files.watched.delete('unwatched');
  files.dirty.add('dirty');
  files.checking = new Set(['waiting']);
  probeReadyVersions(session, [listed('local')], files);
  probeReadyVersions(
    session,
    [
      listed('dirty'),
      listed('waiting'),
      { id: 'unknown-audio', content_version: expected.version },
      { ...listed('bad-sha'), content_version: 'X'.repeat(64) },
      listed('duplicate'),
      { ...listed('duplicate'), content_version: version },
      listed('duplicate'),
      listed('unwatched'),
    ],
    files,
    { fresh: true },
  );
  await tick();
  expect(reader.capture.mock.calls.map(([, id]) => id)).toEqual(ids);
  expect(authFetch).toHaveBeenCalledTimes(ids.length);
  expect(files.retain).toHaveBeenCalledTimes(ids.length);
  expect(files.release).toHaveBeenCalledTimes(ids.length);
});

test.each([null, expected.version])(
  'a fresh block with hash %s overrides a recent good result',
  async (hash) => {
    const id = 'review-' + hash;
    const files = watchedFiles([id]);
    authFetch
      .mockResolvedValueOnce({ ok: true, json: async () => listed(id) })
      .mockResolvedValueOnce(blocked);
    probeReadyVersions(session, [{ id }], files);
    await tick();
    probeReadyVersions(
      session,
      [{ id, audio_unavailable: true, content_version: hash }],
      files,
      { fresh: true },
    );
    await tick();
    expect(authFetch).toHaveBeenCalledTimes(2);
    expect(markMissing).toHaveBeenCalledWith(
      session,
      ready(session, id).media,
      'recording_mismatch',
      expected,
    );
    expect(confirmDesiredVersion).not.toHaveBeenCalled();
  },
);

test.each([false, true])(
  'a block during a GET invalidates the old reply and shares one retry (mismatch %s)',
  async (mismatch) => {
    const id = 'review-while-checking-' + mismatch;
    const files = watchedFiles([id]);
    let release;
    authFetch
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          }),
      )
      .mockResolvedValueOnce(blocked);
    const original = mismatch
      ? { ...listed(id), content_version: version }
      : { id };
    probeReadyVersions(session, [original], files, { fresh: true });
    await tick();
    for (let i = 0; i < 5; i++) {
      probeReadyVersions(
        session,
        [{ id, audio_unavailable: true, content_version: null }],
        files,
        { fresh: true },
      );
    }
    release(response);
    await tick();
    expect(authFetch).toHaveBeenCalledTimes(2);
    expect(markMissing).toHaveBeenCalledTimes(1);
    expect(confirmDesiredVersion).not.toHaveBeenCalled();
    expect(files.retain).toHaveBeenCalledTimes(2);
    expect(files.release).toHaveBeenCalledTimes(2);
  },
);

test('a conflicting entry waiting for a slot keeps one file watcher and one authoritative check', async () => {
  const ids = ['slot-one', 'slot-two', 'slot-three', 'slot-waiting'];
  const files = watchedFiles(ids);
  const tracks = ids.map((id) => ({ ...listed(id), audio_unavailable: true }));
  authFetch.mockResolvedValue(unchanged);
  probeReadyVersions(session, tracks, files, { fresh: true });
  probeReadyVersions(session, [listed(ids[3])], files, { fresh: true });
  await tick();
  expect(authFetch).toHaveBeenCalledTimes(4);
  expect(files.retain).toHaveBeenCalledTimes(4);
  expect(files.release).toHaveBeenCalledTimes(4);
  expect(markMissing).not.toHaveBeenCalled();
  expect(confirmDesiredVersion).not.toHaveBeenCalled();
});
