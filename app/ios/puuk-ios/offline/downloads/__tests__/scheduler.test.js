import { createDownloadScheduler } from '../scheduler';

const OLD = 'a'.repeat(64);
const NEW = 'b'.repeat(64);
const owner = { origin: 'https://puuk.test', userId: '1' };
const activation = { owner, activationId: 'first-login', generation: 1 };
const wifi = { connected: true, type: 'WIFI', allowCellular: false };

function setup({ initialTransfers = [], policy = wifi } = {}) {
  let session = activation;
  let network = policy;
  let time = 100;
  let serial = 0;
  let transfers = [...initialTransfers];
  let signal;
  const rows = new Map();
  const onState = jest.fn();
  const index = {
    getOfflineSession: () => session,
    isOfflineSessionCurrent: value => value === session,
    queueDownload: jest.fn(async (_, trackId) => {
      const jobId = `job-${trackId}`;
      if (!rows.has(jobId)) rows.set(jobId, { jobId, trackId, state: 'queued' });
      return { jobId };
    }),
    readDownloadJob: jest.fn(async (_, jobId) => rows.get(jobId)),
    listDownloadJobs: jest.fn(async () => [...rows.values()]),
    saveDownloadSchedule: jest.fn(async (_, job) => rows.set(job.jobId, { ...rows.get(job.jobId), ...job })),
    reserveTransfer: jest.fn(async (_, jobId) => {
      const operationId = `op-${++serial}`;
      rows.set(jobId, { ...rows.get(jobId), operationId });
      const stagingPath = `staging/${operationId}.part`;
      return { jobId, operationId, stagingPath, stagingUri: `file:///root/${stagingPath}` };
    }),
    attachNativeTask: jest.fn(async () => true),
    publishVerifiedDownload: jest.fn(async (_, { receipt }) => ({
      owner: session.owner, trackId: 'track', contentVersion: receipt.sha256,
    })),
    reconcileTransfers: jest.fn(async () => {}),
    resetTransfer: jest.fn(async (_, jobId, operationId) => {
      if (rows.get(jobId)?.operationId !== operationId) return false;
      rows.set(jobId, { ...rows.get(jobId), operationId: null });
      return true;
    }),
  };
  const transport = {
    addListener: callback => {
      signal = callback;
      return { remove: () => { signal = null; } };
    },
    start: jest.fn(async request => {
      const ref = { nativeSessionId: request.allowCellular ? 'cellular' : 'wifi', nativeTaskId: serial };
      transfers.push({ ...request, ...ref });
      return ref;
    }),
    snapshot: jest.fn(async () => [...transfers]),
    discard: jest.fn(async operationId => { transfers = transfers.filter(task => task.operationId !== operationId); }),
  };
  const ticket = (trackId, contentVersion = OLD) => ({
    trackId, contentVersion, contentLength: 120,
    uri: 'https://puuk.test/api/stream/audio?mt=signed',
    delivery: 'direct', downloadBinding: 'if-match', usableUntil: time + 1000,
    session: { ...session?.owner, generation: session?.generation },
  });
  const resolve = jest.fn(async trackId => ticket(trackId));
  const dependencies = {
    index, transport, resolveTicket: resolve, getNetworkPolicy: () => network,
    now: () => time, ticketNow: () => time, onState,
  };
  return {
    index, transport, resolve, ticket, dependencies, onState, rows,
    setSession: value => { session = value; },
    setNetwork: value => { network = value; },
    advance: ms => { time += ms; },
    notify: async () => {
      signal();
      await new Promise(resolve => setImmediate(resolve));
    },
    complete: (data = {}) => {
      const task = transfers[0];
      transfers[0] = {
        ...task, receipt: { status: 200, bytes: 120, sha256: task.contentVersion, stagingPath: task.stagingPath, ...data },
      };
    },
  };
}

async function enqueue(scheduler, track = 'track') {
  await scheduler.enqueue(activation, track, 'manual');
  await scheduler.wake();
}

test('recovers a completed transfer across JS restart using activation and original operation identity', async () => {
  const f = setup();
  let scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  expect(f.index.reserveTransfer.mock.calls[0][2]).not.toHaveProperty('uri');
  expect(f.transport.start.mock.calls[0][0]).toMatchObject({
    ...owner, trackId: 'track', jobId: 'job-track', operationId: 'op-1',
    activationId: activation.activationId, generation: 1, allowCellular: false,
    ifMatch: `"sha256-${OLD}"`,
  });
  f.complete();
  scheduler.stop();
  const session = { ...activation, generation: 12 };
  f.setSession(session);
  scheduler = createDownloadScheduler(f.dependencies);
  await scheduler.wake();
  expect(f.index.publishVerifiedDownload).toHaveBeenCalledWith(session, {
    jobId: 'job-track', operationId: 'op-1',
    receipt: { status: 200, bytes: 120, sha256: OLD, stagingPath: 'staging/op-1.part' },
  });
  expect(f.transport.discard).toHaveBeenCalledWith('op-1');
  expect(f.transport.start).toHaveBeenCalledTimes(1);
  scheduler.stop();
});

test.each([
  { ...activation, owner: { ...owner, userId: '2' } },
  { ...activation, owner: { ...owner, origin: 'https://other.test' } },
  { ...activation, activationId: 'new-login' },
])('discards a late completion from another owner or login (%j)', async next => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  f.complete();
  f.setSession(next);
  await scheduler.sessionChanged();
  expect(f.transport.discard).toHaveBeenCalledWith('op-1');
  expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
  scheduler.stop();
});

test('discards a late receipt after explicit logout and checks no ticket before restore', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  f.complete();
  f.setSession(null);
  await scheduler.wake();
  expect(f.transport.discard).not.toHaveBeenCalled();
  await scheduler.sessionChanged();
  expect(f.transport.discard).toHaveBeenCalledWith('op-1');
  expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
  scheduler.stop();
});

test.each([false, true])('reopening the same activation during snapshot keeps native work (started=%s)', async started => {
  const f = setup();
  const orderJobs = Object.assign(async (_, jobs) => jobs, {
    forSlots: async (_, byTrack, busy) => [...byTrack.values()].filter(job => !busy.has(job.jobId)),
  });
  const scheduler = createDownloadScheduler({ ...f.dependencies, orderJobs });
  try {
    await f.index.queueDownload(activation, 'track');
    if (started) await scheduler.wake();
    const snapshot = f.transport.snapshot.getMockImplementation();
    f.transport.snapshot.mockImplementationOnce(async () => {
      const transfers = await snapshot();
      void scheduler.sessionChanged();
      return transfers;
    });
    await scheduler.wake();
    expect(f.onState).not.toHaveBeenCalledWith({ state: 'unavailable' });
    expect(f.transport.discard).not.toHaveBeenCalled();
    expect(f.transport.start).toHaveBeenCalledTimes(1);
    expect(f.rows.get('job-track')).toMatchObject({ operationId: 'op-1', state: 'transferring' });
  } finally {
    scheduler.stop();
  }
});

test('a stale native progress error cannot pause a pending restore', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    f.transport.snapshot.mockImplementationOnce(async () => {
      void scheduler.sessionChanged();
      throw new Error('stale native snapshot');
    });
    await f.notify();
    expect(f.onState).not.toHaveBeenCalledWith({ state: 'unavailable' });
    expect(f.index.attachNativeTask).toHaveBeenCalledTimes(2);
    expect(f.transport.start).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.stop();
  }
});

test('an aborted ticket on same-session reopen does not spend a retry or block the next edit', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await f.index.queueDownload(activation, 'track');
    f.resolve.mockImplementationOnce(async () => {
      void scheduler.sessionChanged();
      throw new Error('aborted');
    });
    await scheduler.wake();
    expect(f.rows.get('job-track')).toMatchObject({ state: 'transferring', attempt: 0 });
    await enqueue(scheduler, 'second');
    expect(f.transport.start).toHaveBeenCalledTimes(2);
  } finally {
    scheduler.stop();
  }
});

test.each(['after SQL', 'after first notice', 'logout'])(
  'a reset %s delivers committed network pauses only to their session',
  async when => {
    const f = setup({ policy: { ...wifi, connected: false } });
    const scheduler = createDownloadScheduler(f.dependencies);
    try {
      for (const track of ['a', 'b', 'c']) await f.index.queueDownload(activation, track);
      f.index.pauseQueuedDownloads = jest.fn(async (_, batch, at) => {
        const paused = new Set();
        for (const job of batch) {
          f.rows.set(job.jobId, { ...job, state: 'network', nextAttemptAt: at });
          paused.add(job.jobId);
        }
        if (when === 'after SQL') void scheduler.sessionChanged();
        return paused;
      });
      if (when !== 'after SQL') f.onState.mockImplementationOnce(() => {
        if (when === 'logout') f.setSession(null);
        void scheduler.sessionChanged();
      });
      await scheduler.wake();
      expect(f.index.pauseQueuedDownloads).toHaveBeenCalledTimes(1);
      expect(f.onState.mock.calls.map(([event]) => [event.state, event.trackId])).toEqual(
        (when === 'logout' ? ['a'] : ['a', 'b', 'c']).map(track => ['network', track]),
      );
      expect(f.transport.start).not.toHaveBeenCalled();
    } finally {
      scheduler.stop();
    }
  },
);

test('waits on cellular, applies Wi-Fi-only to the system request and restarts after tightening policy', async () => {
  const f = setup({ policy: { ...wifi, type: 'CELLULAR' } });
  const scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  expect(f.resolve).not.toHaveBeenCalled();
  await scheduler.wake();
  await scheduler.wake();
  expect(f.index.saveDownloadSchedule).toHaveBeenCalledTimes(1);
  f.setNetwork({ ...wifi, type: 'CELLULAR', allowCellular: true });
  await scheduler.wake();
  expect(f.transport.start.mock.calls[0][0]).toMatchObject({ allowCellular: true });
  f.setNetwork({ ...wifi, type: 'CELLULAR' });
  await scheduler.wake();
  expect(f.transport.discard).toHaveBeenCalledWith('op-1');
  expect(f.transport.start).toHaveBeenCalledTimes(1);
  f.setNetwork(wifi);
  await scheduler.wake();
  expect(f.transport.start.mock.calls[1][0]).toMatchObject({ allowCellular: false, operationId: 'op-2' });
  scheduler.stop();
});

test('waits to verify while offline and replaces a superseded version with a fresh operation', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  f.complete();
  f.setNetwork({ ...wifi, connected: false });
  await scheduler.wake();
  expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
  expect(f.transport.discard).not.toHaveBeenCalled();
  f.resolve.mockImplementation(async trackId => f.ticket(trackId, NEW));
  f.setNetwork(wifi);
  await scheduler.wake();
  expect(f.transport.discard).toHaveBeenCalledWith('op-1');
  expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
  f.advance(5000);
  await scheduler.wake();
  expect(f.transport.start.mock.calls[1][0]).toMatchObject({
    jobId: 'job-track', operationId: 'op-2', contentVersion: NEW,
  });
  scheduler.stop();
});

test('refreshes an expired ticket and limits retries for expired URLs', async () => {
  const f = setup();
  f.resolve.mockResolvedValueOnce({ ...f.ticket('track'), usableUntil: 90 });
  const scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  expect(f.resolve).toHaveBeenCalledTimes(2);
  for (const delay of [5000, 30000, 120000, 120000]) {
    f.complete({ status: 403, failure: 'http' });
    await scheduler.wake();
    f.advance(delay);
    await scheduler.wake();
  }
  expect(f.transport.start.mock.calls.map(([request]) => request.operationId)).toEqual(['op-1', 'op-2', 'op-3', 'op-4']);
  expect(f.onState).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'failed' }));
  scheduler.stop();
});

test('rate limits concurrent transfers, waits for disk space and preserves the existing job id', async () => {
  const f = setup();
  f.index.reserveTransfer.mockResolvedValueOnce(null);
  const scheduler = createDownloadScheduler({ ...f.dependencies, parallelism: 1 });
  await enqueue(scheduler);
  expect(f.onState).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'space' }));
  f.advance(30000);
  await scheduler.wake();
  await enqueue(scheduler, 'second');
  expect(f.transport.start).toHaveBeenCalledTimes(1);
  f.complete();
  await scheduler.wake();
  expect(f.transport.start.mock.calls.map(([request]) => request.jobId)).toEqual(['job-track', 'job-second']);
  scheduler.stop();
});

test('a space refusal beside an active transfer yields the free slot without waiting for progress or completion', async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler, 'X');
    for (const id of ['A', 'B', 'C'])
      f.rows.set(id, { jobId: id, trackId: id, state: 'queued' });
    f.index.reserveTransfer.mockResolvedValueOnce(null);
    await scheduler.wake();
    expect(f.rows.get('A')).toMatchObject({ state: 'space', nextAttemptAt: 30100 });
    expect(f.rows.get('B').state).toBe('queued');
    const [task] = await f.transport.snapshot();
    f.transport.snapshot.mockResolvedValueOnce([{ ...task, bytesReceived: 9 }]);
    await f.notify();
    f.advance(250);
    await jest.advanceTimersByTimeAsync(250);
    expect(f.transport.start.mock.calls.map(([req]) => req.trackId)).toEqual(['X', 'B']);
    expect(f.rows.get('C').state).toBe('queued');
    expect(f.rows.get('A')).toMatchObject({ state: 'space', nextAttemptAt: 30100 });
    f.complete();
    await f.notify();
    expect(f.transport.start.mock.calls.map(([req]) => req.trackId)).toEqual(['X', 'B', 'C']);
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});

test.each(['ready', 'failed', 'busy'])('an entire batch returning %s still schedules the next eligible job', async result => {
  jest.useFakeTimers();
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    for (const id of ['A', 'B', 'C'])
      f.rows.set(id, { jobId: id, trackId: id, state: 'queued' });
    for (let i = 0; i < 2; i++) {
      if (result === 'failed') f.resolve.mockResolvedValueOnce(null);
      else f.index.reserveTransfer.mockResolvedValueOnce(
        result === 'busy' ? { waitingForTransfer: true } : { mediaKey: {} },
      );
    }
    await scheduler.wake();
    expect(f.resolve).toHaveBeenCalledTimes(2);
    expect(f.rows.get('C').state).toBe('queued');
    f.advance(250);
    await jest.advanceTimersByTimeAsync(250);
    expect(f.resolve).toHaveBeenCalledTimes(3);
    expect(f.rows.get('C').state).toBe('transferring');
    expect(f.transport.start).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});

test('500 space waits retry in bounded batches with backoff and no mass schedule writes', async () => {
  jest.useFakeTimers();
  const f = setup();
  for (let i = 0; i < 500; i++) {
    const id = String(i);
    f.rows.set(id, { jobId: id, trackId: id, state: 'space', nextAttemptAt: 900_000 });
  }
  f.index.reserveTransfer.mockResolvedValue(null);
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await scheduler.reconsiderSpace();
    expect(f.resolve).toHaveBeenCalledTimes(2);
    expect(f.index.saveDownloadSchedule).toHaveBeenCalledTimes(2);
    for (const delay of [250, 1000, 5000, 15000, 30000]) {
      const attempts = f.resolve.mock.calls.length;
      for (let i = 0; i < 3; i++) await scheduler.wake();
      f.advance(delay - 1);
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(f.resolve).toHaveBeenCalledTimes(attempts);
      f.advance(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(f.resolve).toHaveBeenCalledTimes(attempts + 2);
      expect(jest.getTimerCount()).toBe(1);
    }
    expect(f.resolve.mock.calls.map(([id]) => id)).toEqual(Array.from({ length: 12 }, (_, i) => String(i)));
    expect(f.index.saveDownloadSchedule).toHaveBeenCalledTimes(12);
    scheduler.stop();
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});

test('a matching release and a new manual download can use slots ahead of a long space backlog', async () => {
  const f = setup();
  const reserve = f.index.reserveTransfer.getMockImplementation();
  for (let i = 0; i < 500; i++) {
    const id = String(i);
    f.rows.set(id, { jobId: id, trackId: id, state: 'space', nextAttemptAt: 900_000 });
  }
  f.index.reserveTransfer.mockResolvedValueOnce({ waitingForTransfer: true })
    .mockImplementation(async (session, jobId) => jobId.startsWith('job-') ? reserve(session, jobId) : null);
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler, 'shared');
    await scheduler.reconsiderSpace();
    expect(f.transport.start).not.toHaveBeenCalled();
    await scheduler.wake({ releasedTrackId: 'shared' });
    await enqueue(scheduler, 'manual');
    expect(f.transport.start.mock.calls.map(([req]) => req.trackId)).toEqual(['shared', 'manual']);
  } finally {
    scheduler.stop();
  }
});

test('early eligibility survives a failed schedule write and full slots without bypassing job priority', async () => {
  const f = setup();
  for (const id of ['manual', 'later', 'reserve'])
    f.rows.set(id, { jobId: id, trackId: id, state: 'space', nextAttemptAt: 900_000 });
  const orderJobs = async (_, jobs, time) => jobs
    .filter(job => job.nextAttemptAt <= time)
    .sort((a, b) => Number(b.trackId === 'reserve') - Number(a.trackId === 'reserve'));
  const scheduler = createDownloadScheduler({ ...f.dependencies, orderJobs });
  try {
    f.index.reserveTransfer.mockResolvedValueOnce(null);
    f.index.saveDownloadSchedule.mockRejectedValueOnce(new Error('database is busy'));
    await scheduler.reconsiderSpace();
    expect(f.onState).toHaveBeenLastCalledWith({ state: 'unavailable' });
    await scheduler.wake();
    expect(f.transport.start.mock.calls.map(([req]) => req.trackId)).toEqual(['reserve', 'manual']);
    f.complete();
    await f.notify();
    expect(f.transport.start.mock.calls.map(([req]) => req.trackId)).toEqual(['reserve', 'manual', 'later']);
  } finally {
    scheduler.stop();
  }
});

test('retains bounded space retries when disk space can change outside the app', async () => {
  const f = setup();
  const reserve = f.index.reserveTransfer.getMockImplementation();
  f.index.reserveTransfer.mockResolvedValue(null);
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    for (const delay of [30, 60, 120, 240, 480, 900, 900]) {
      const calls = f.resolve.mock.calls.length;
      expect(f.rows.get('job-track')).toMatchObject({ state: 'space', attempt: 0 });
      f.advance(delay * 1000 - 1);
      await scheduler.wake();
      expect(f.resolve).toHaveBeenCalledTimes(calls);
      f.advance(1);
      await scheduler.wake();
      expect(f.resolve).toHaveBeenCalledTimes(calls + 1);
    }
    f.index.reserveTransfer.mockImplementation(reserve);
    f.advance(900_000);
    await scheduler.wake();
    expect(f.transport.start).toHaveBeenCalledTimes(1);
    expect(f.rows.get('job-track')).toMatchObject({ state: 'transferring', attempt: 0 });
  } finally {
    scheduler.stop();
  }
});

test('restoring an activation rechecks space freed while closed but preserves the HTTP deadline', async () => {
  const f = setup();
  f.rows.set('disk', { jobId: 'disk', trackId: 'disk', state: 'space', attempt: 0, nextAttemptAt: 900_000 });
  f.rows.set('http', { jobId: 'http', trackId: 'http', state: 'retry', attempt: 1, nextAttemptAt: 5100 });
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await scheduler.sessionChanged();
    expect(f.rows.get('disk').state).toBe('transferring');
    expect(f.rows.get('http')).toMatchObject({ state: 'retry', attempt: 1, nextAttemptAt: 5100 });
    expect(f.transport.start).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.stop();
  }
});

test('resuming with a fresh ENOSPC receipt cannot immediately consume its new wait', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    f.complete({ status: 0, failure: 'space' });
    await scheduler.sessionChanged();
    expect(f.rows.get('job-track')).toMatchObject({ state: 'space', nextAttemptAt: 30100 });
    expect(f.transport.start).toHaveBeenCalledTimes(1);
    expect(f.resolve).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.stop();
  }
});

test('a matching release while offline and space hints survive a failed reconciliation', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    f.index.reserveTransfer.mockResolvedValueOnce({ waitingForTransfer: true }).mockResolvedValueOnce(null);
    await enqueue(scheduler, 'busy');
    await enqueue(scheduler, 'disk');
    f.setNetwork({ ...wifi, connected: false });
    await scheduler.wake({ releasedTrackId: 'busy' });
    expect(f.transport.start).not.toHaveBeenCalled();
    f.setNetwork(wifi);
    f.index.reconcileTransfers.mockRejectedValueOnce(new Error('database is busy'));
    await scheduler.reconsiderSpace();
    expect(f.onState).toHaveBeenLastCalledWith({ state: 'unavailable' });
    await scheduler.wake();
    expect(f.transport.start.mock.calls.map(([req]) => req.trackId)).toEqual(['busy', 'disk']);
  } finally {
    scheduler.stop();
  }
});

test('successive native ENOSPC receipts retain the backoff across fresh reservations', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    for (const delay of [30, 60, 120]) {
      const starts = f.transport.start.mock.calls.length;
      f.complete({ status: 0, failure: 'space' });
      await f.notify();
      expect(f.rows.get('job-track')).toMatchObject({ state: 'space', attempt: 0 });
      f.advance(delay * 1000 - 1);
      await scheduler.wake();
      expect(f.transport.start).toHaveBeenCalledTimes(starts);
      f.advance(1);
      await scheduler.wake();
      expect(f.transport.start).toHaveBeenCalledTimes(starts + 1);
    }
  } finally {
    scheduler.stop();
  }
});

test('competing reservations back off independently and wake only on a matching release', async () => {
  const f = setup();
  const reserve = f.index.reserveTransfer.getMockImplementation();
  f.index.reserveTransfer.mockResolvedValue({ waitingForTransfer: true });
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    for (const delay of [2, 4, 8, 16, 30, 30]) {
      const calls = f.resolve.mock.calls.length;
      f.advance(delay * 1000 - 1);
      await scheduler.wake({ releasedTrackId: 'unrelated', checkSpace: true });
      expect(f.resolve).toHaveBeenCalledTimes(calls);
      f.advance(1);
      await scheduler.wake();
      expect(f.resolve).toHaveBeenCalledTimes(calls + 1);
      expect(f.rows.get('job-track')).toMatchObject({ state: 'retry', attempt: 0 });
    }
    f.index.reserveTransfer.mockImplementation(reserve);
    await scheduler.wake({ releasedTrackId: 'track' });
    expect(f.transport.start).toHaveBeenCalledTimes(1);
    f.complete({ status: 503, failure: 'http' });
    await scheduler.wake();
    await scheduler.wake({ releasedTrackId: 'track', checkSpace: true });
    expect(f.rows.get('job-track')).toMatchObject({ state: 'retry', attempt: 1 });
    expect(f.transport.start).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.stop();
  }
});

test('native byte progress bypasses the job journal, then a receipt uses full reconciliation', async () => {
  const f = setup();
  const onTransferSnapshot = jest.fn();
  const scheduler = createDownloadScheduler({ ...f.dependencies, onTransferSnapshot });
  try {
    await enqueue(scheduler);
    const snapshot = f.transport.snapshot.getMockImplementation();
    const task = (await snapshot())[0];
    f.index.listDownloadJobs.mockClear();
    f.index.reconcileTransfers.mockClear();
    f.index.saveDownloadSchedule.mockClear();
    onTransferSnapshot.mockClear();
    for (let bytes = 1; bytes <= 31; bytes++) {
      f.transport.snapshot.mockResolvedValueOnce([{ ...task, bytesReceived: bytes }]);
      await f.notify();
    }
    expect(onTransferSnapshot).toHaveBeenCalledTimes(31);
    expect(onTransferSnapshot).toHaveBeenLastCalledWith([{ ...task, bytesReceived: 31 }]);
    expect(f.index.listDownloadJobs).not.toHaveBeenCalled();
    expect(f.index.reconcileTransfers).not.toHaveBeenCalled();
    expect(f.index.saveDownloadSchedule).not.toHaveBeenCalled();
    expect(f.resolve).toHaveBeenCalledTimes(1);
    f.complete();
    await f.notify();
    expect(f.index.listDownloadJobs).toHaveBeenCalledTimes(1);
    expect(f.index.reconcileTransfers).toHaveBeenCalledTimes(1);
    expect(f.index.publishVerifiedDownload).toHaveBeenCalledTimes(1);
    expect(f.rows.get('job-track').state).toBe('ready');
    expect(onTransferSnapshot).toHaveBeenLastCalledWith([]);
  } finally {
    scheduler.stop();
  }
});

test('native progress leaves an unrelated space retry timer armed', async () => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler, 'active');
    f.index.reserveTransfer.mockResolvedValueOnce(null);
    await enqueue(scheduler, 'waiting');
    expect(f.rows.get('job-waiting').state).toBe('space');
    const [task] = await f.transport.snapshot();
    f.transport.snapshot.mockResolvedValueOnce([{ ...task, bytesReceived: 27 }]);
    await f.notify();
    f.advance(30_000);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(f.rows.get('job-waiting').state).toBe('transferring');
    expect(f.transport.start).toHaveBeenCalledTimes(2);
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});

test('a slow second ticket cannot strand a retry that expired mid-pass', async () => {
  jest.useFakeTimers();
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    f.rows.set('first', { jobId: 'first', trackId: 'first', state: 'queued' });
    f.rows.set('second', { jobId: 'second', trackId: 'second', state: 'queued' });
    f.index.reserveTransfer.mockResolvedValueOnce({ waitingForTransfer: true }).mockResolvedValueOnce(null);
    f.resolve.mockImplementation(async trackId => {
      if (trackId === 'second') f.advance(3000);
      return f.ticket(trackId);
    });
    await scheduler.wake();
    expect(f.rows.get('first').state).toBe('retry');
    await jest.advanceTimersByTimeAsync(1);
    expect(f.rows.get('first').state).toBe('transferring');
    expect(f.rows.get('second').state).toBe('space');
    expect(f.transport.start).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});

test('native progress does not mask missing tasks, late operations, or network changes', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    const [task] = await f.transport.snapshot();
    f.index.listDownloadJobs.mockClear();
    f.setNetwork({ ...wifi, connected: false });
    await f.notify();
    expect(f.rows.get('job-track').state).toBe('network');
    expect(f.index.listDownloadJobs).toHaveBeenCalledTimes(1);
    f.transport.snapshot.mockResolvedValueOnce([{ ...task, operationId: 'old' }]);
    await f.notify();
    expect(f.transport.discard).toHaveBeenCalledWith('old');
    f.transport.snapshot.mockResolvedValueOnce([]);
    await f.notify();
    expect(f.index.listDownloadJobs).toHaveBeenCalledTimes(3);
    expect(f.index.reconcileTransfers).toHaveBeenLastCalledWith(
      activation, { receipts: [], tasks: [], backgroundOnly: true },
    );
  } finally {
    scheduler.stop();
  }
});

test('a pending receipt on a blocked network is written once and verified after reconnect', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    f.complete();
    f.setNetwork({ ...wifi, connected: false });
    f.index.saveDownloadSchedule.mockClear();
    await f.notify();
    await f.notify();
    await scheduler.wake();
    expect(f.index.saveDownloadSchedule).toHaveBeenCalledTimes(1);
    expect(f.rows.get('job-track').state).toBe('verifying');
    expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
    f.setNetwork(wifi);
    await scheduler.wake();
    expect(f.index.publishVerifiedDownload).toHaveBeenCalledTimes(1);
  } finally {
    scheduler.stop();
  }
});

test('ignores partial and hash-mismatched system completions', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  f.complete({ status: 206, bytes: 21, sha256: NEW });
  await scheduler.wake();
  expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
  expect(f.transport.discard).toHaveBeenCalledWith('op-1');
  scheduler.stop();
});

test('rehydrates untouched queued jobs and keeps a failed attempt in backoff across process restart', async () => {
  const f = setup({ policy: { ...wifi, connected: false } });
  let scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  const jobId = 'job-track';
  expect(f.transport.start).not.toHaveBeenCalled();
  scheduler.stop();
  f.setNetwork(wifi);
  scheduler = createDownloadScheduler(f.dependencies);
  await scheduler.wake();
  f.complete({ status: 503, failure: 'http' });
  await scheduler.wake();
  expect(f.rows.get(jobId)).toMatchObject({ attempt: 1, nextAttemptAt: 5100, handledOperation: 'op-1' });
  scheduler.stop();
  scheduler = createDownloadScheduler(f.dependencies);
  await scheduler.wake();
  expect(f.transport.start).toHaveBeenCalledTimes(1);
  f.advance(5000);
  await scheduler.wake();
  expect(f.transport.start.mock.calls[1][0]).toMatchObject({ jobId, operationId: 'op-2' });
  scheduler.stop();
});

test('reattaches an existing in-flight system task without starting another request', async () => {
  const f = setup();
  let scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  scheduler.stop();
  f.index.attachNativeTask.mockClear();
  f.setSession({ ...activation, generation: 2 });
  scheduler = createDownloadScheduler(f.dependencies);
  await scheduler.wake();
  expect(f.index.attachNativeTask).toHaveBeenCalledWith(
    expect.objectContaining({ generation: 2 }), 'job-track', 'op-1',
    expect.objectContaining({ nativeTaskId: 1, nativeSessionId: 'wifi' }),
  );
  expect(f.transport.start).toHaveBeenCalledTimes(1);
  scheduler.stop();
});

test('keeps the existing Wi-Fi-only task when Wi-Fi disappears and comes back', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  f.setNetwork({ ...wifi, type: 'CELLULAR' });
  await scheduler.wake();
  expect(f.onState).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'network' }));
  expect(f.transport.discard).not.toHaveBeenCalled();
  f.setNetwork(wifi);
  await scheduler.wake();
  expect(f.onState).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'transferring' }));
  expect(f.transport.start).toHaveBeenCalledTimes(1);
  scheduler.stop();
});

test('durably cancels one job, discards its late receipt after restart and can enqueue it again', async () => {
  const f = setup();
  let scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  await enqueue(scheduler, 'second');
  f.complete();
  f.transport.discard.mockRejectedValueOnce(new Error('temporary native failure'));
  expect(await scheduler.cancel(activation, 'job-track')).toBe(true);
  await scheduler.wake();
  expect(f.rows.get('job-track').state).toBe('cancelled');
  scheduler.stop();

  scheduler = createDownloadScheduler(f.dependencies);
  await scheduler.wake();
  expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
  expect(f.transport.discard).toHaveBeenCalledWith('op-1');
  expect(f.transport.discard).not.toHaveBeenCalledWith('op-2');
  expect(f.rows.get('job-second').state).toBe('transferring');
  await enqueue(scheduler);
  expect(f.transport.start).toHaveBeenLastCalledWith(expect.objectContaining({ jobId: 'job-track', operationId: 'op-3' }));
  scheduler.stop();
});

test('uses the durable handled operation when native receipt cleanup fails', async () => {
  const f = setup();
  let scheduler = createDownloadScheduler(f.dependencies);
  await enqueue(scheduler);
  f.complete({ status: 503, failure: 'http' });
  f.transport.discard.mockRejectedValueOnce(new Error('temporary native failure'));
  await scheduler.wake();
  expect(f.rows.get('job-track')).toMatchObject({ attempt: 1, handledOperation: 'op-1' });
  scheduler.stop();
  scheduler = createDownloadScheduler(f.dependencies);
  await scheduler.wake();
  expect(f.rows.get('job-track')).toMatchObject({ attempt: 1, nextAttemptAt: 5100, handledOperation: 'op-1' });
  expect(f.transport.discard).toHaveBeenLastCalledWith('op-1');
  scheduler.stop();
});

test('rejects the reserved foreground reason and ignores a superseded native operation', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  expect(await scheduler.enqueue(activation, 'track', 'foreground-favorites')).toBeNull();
  expect(f.index.queueDownload).not.toHaveBeenCalled();
  await enqueue(scheduler);
  f.complete();
  f.rows.set('job-track', { ...f.rows.get('job-track'), operationId: 'new-op', state: 'failed' });
  await scheduler.wake();
  expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
  expect(f.transport.discard).toHaveBeenCalledWith('op-1');
  scheduler.stop();
});

test('leaves a newly registered native transfer for recovery when JS tears down', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  const start = f.transport.start.getMockImplementation();
  f.transport.start.mockImplementationOnce(async request => {
    const ref = await start(request);
    scheduler.stop();
    return ref;
  });
  await enqueue(scheduler);
  expect(f.transport.discard).not.toHaveBeenCalled();
  expect(f.index.attachNativeTask).not.toHaveBeenCalled();
  const restored = createDownloadScheduler(f.dependencies);
  await restored.wake();
  expect(f.index.attachNativeTask).toHaveBeenCalledTimes(1);
  expect(f.transport.start).toHaveBeenCalledTimes(1);
  restored.stop();
});

test('reconsiders space-paused downloads immediately when the user raises the limit', async () => {
  const f = setup();
  const reserve = f.index.reserveTransfer.getMockImplementation();
  f.index.reserveTransfer.mockResolvedValueOnce(null);
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    expect(f.rows.get('job-track').state).toBe('space');
    expect(f.transport.start).not.toHaveBeenCalled();
    f.index.reserveTransfer.mockImplementation(reserve);
    await scheduler.reconsiderSpace();
    await scheduler.wake();
    expect(f.transport.start).toHaveBeenCalledTimes(1);
    expect(f.rows.get('job-track').state).toBe('transferring');
  } finally { scheduler.stop(); }
});

test('publishes a hashed ordinary-cache copy without starting another transport', async () => {
  const f = setup();
  const receipt = { status: 200, bytes: 120, sha256: OLD, stagingPath: 'staging/op-1.part' };
  const promotion = { stage: jest.fn(async () => receipt), release: jest.fn() };
  const scheduler = createDownloadScheduler({ ...f.dependencies, promoteCache: () => promotion });
  try {
    await enqueue(scheduler);
    expect(f.resolve).toHaveBeenCalledTimes(2);
    expect(f.index.publishVerifiedDownload).toHaveBeenCalledWith(activation, expect.objectContaining({ receipt }));
    expect(f.transport.start).not.toHaveBeenCalled();
    expect(f.rows.get('job-track').state).toBe('ready');
    expect(promotion.release).toHaveBeenCalledTimes(1);
  } finally { scheduler.stop(); }
});

test('releases a pinned copy before ordinary eviction and native admission when promotion would exceed the budget', async () => {
  const f = setup();
  const promotion = { stage: jest.fn(), release: jest.fn() };
  const reserve = f.index.reserveTransfer.getMockImplementation();
  f.index.reserveTransfer.mockImplementation((session, job, descriptor, options) => {
    if (options?.localCopy) return Promise.resolve(null);
    expect(promotion.release).toHaveBeenCalledTimes(1);
    return reserve(session, job, descriptor);
  });
  const scheduler = createDownloadScheduler({ ...f.dependencies, promoteCache: () => promotion });
  try {
    await enqueue(scheduler);
    expect(promotion.stage).not.toHaveBeenCalled();
    expect(f.transport.start).toHaveBeenCalledTimes(1);
  } finally { scheduler.stop(); }
});

test.each([100, 1000])('reconciles the queue once after %i sequential collection mutations', async count => {
  const f = setup({ policy: { ...wifi, connected: false } });
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await scheduler.batchMutations(async () => {
      for (let i = 0; i < count; i++) {
        await scheduler.enqueue(activation, String(i), 'playlist:test');
      }
      await scheduler.cancel(activation, 'job-0');
      expect(f.index.listDownloadJobs).not.toHaveBeenCalled();
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.index.readDownloadJob).toHaveBeenCalledTimes(count + 1);
    expect(f.index.listDownloadJobs).toHaveBeenCalledTimes(1);
    expect(f.rows.get('job-0').state).toBe('cancelled');

    await scheduler.batchMutations(async () => {
      for (let i = 1; i < count; i++) await scheduler.cancel(activation, 'job-' + i);
      expect(f.index.listDownloadJobs).toHaveBeenCalledTimes(1);
    });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(f.index.listDownloadJobs).toHaveBeenCalledTimes(2);
    expect([...f.rows.values()].every(job => job.state === 'cancelled')).toBe(true);
  } finally {
    scheduler.stop();
  }
});

test('after a waiting row changes at admission the scheduler reloads the full queue once', async () => {
  const f = setup();
  const id = 'job-changed';
  const track = { id: 'changed', title: 'new' };
  const state = { jobId: id, trackId: 'changed', state: 'queued', operationId: null, nextAttemptAt: 0, attempt: 0, reason: 'favorites' };
  f.rows.set(id, { ...state, track });
  const mode = [];
  f.index.listDownloadJobs.mockImplementation(async (_, options) => {
    if (f.rows.get(id).operationId) return [f.rows.get(id)];
    mode.push(options.deferWaitingTracks);
    if (mode.length > 2) throw Error('unexpected reload');
    return [{ ...state, track: options.deferWaitingTracks ? null : track }];
  });
  f.index.readDownloadJob.mockResolvedValue(null);
  const orderJobs = Object.assign(async (_, jobs) => jobs, { needsTrack: false });
  const scheduler = createDownloadScheduler({ ...f.dependencies, orderJobs });
  try {
    await scheduler.wake({ checkSpace: true });
    expect(mode).toEqual([true, false]);
    expect(f.onState).not.toHaveBeenCalledWith({ state: 'unavailable' });
    expect(f.transport.start).toHaveBeenCalledTimes(1);
    expect(f.index.reserveTransfer.mock.calls[0][2].track).toBe(track);
  } finally {
    scheduler.stop();
  }
});

test('a late cancellation cannot start after a metadata-only ordering pass', async () => {
  const f = setup();
  const track = { id: 'test', title: 'original' };
  const job = { jobId: 'job-test', trackId: 'test', track, state: 'queued', operationId: null, nextAttemptAt: 0, attempt: 0 };
  f.rows.set(job.jobId, job);
  f.index.readDownloadJob.mockImplementationOnce(async () => {
    const cancelled = { ...job, state: 'cancelled' };
    f.rows.set(job.jobId, cancelled);
    return cancelled;
  });
  const orderJobs = Object.assign(async (_, jobs) => jobs, { needsTrack: false });
  const scheduler = createDownloadScheduler({ ...f.dependencies, orderJobs });
  try {
    await scheduler.wake();
    expect(f.index.listDownloadJobs).toHaveBeenCalledTimes(2);
    expect(f.resolve).not.toHaveBeenCalled();
    expect(f.transport.start).not.toHaveBeenCalled();
  } finally {
    scheduler.stop();
  }
});

test.each([429, 503, undefined])('sustained ticket failure (%s) backs off across queued tracks', async status => {
  jest.useFakeTimers();
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    for (let i = 0; i < 500; i++) {
      const id = String(i);
      f.rows.set(id, { jobId: id, trackId: id, state: 'queued' });
    }
    f.resolve.mockRejectedValue(Object.assign(new Error('unavailable'), { status }));
    await scheduler.wake();
    for (const delay of [250, 1000, 5000, 15000, 30000]) {
      const attempts = f.resolve.mock.calls.length;
      f.advance(delay - 1);
      await jest.advanceTimersByTimeAsync(delay - 1);
      expect(f.resolve).toHaveBeenCalledTimes(attempts);
      f.advance(1);
      await jest.advanceTimersByTimeAsync(1);
      expect(f.resolve).toHaveBeenCalledTimes(attempts + 2);
    }
    expect(f.resolve).toHaveBeenCalledTimes(12);
    expect(f.index.listDownloadJobs).toHaveBeenCalledTimes(6);
    expect(f.transport.start).not.toHaveBeenCalled();
    f.resolve.mockImplementation(async id => f.ticket(id));
    f.advance(30_000);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(f.transport.start).toHaveBeenCalledTimes(2);
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});

test.each([false, true])('progress beside a pending receipt leaves its timer and journal alone (restart=%s)', async restart => {
  jest.useFakeTimers({ doNotFake: ['setImmediate'] });
  const f = setup();
  const onTransferSnapshot = jest.fn();
  let scheduler = createDownloadScheduler({ ...f.dependencies, onTransferSnapshot });
  try {
    await enqueue(scheduler, 'done');
    await enqueue(scheduler, 'active');
    f.complete();
    const [done, active] = await f.transport.snapshot();
    if (restart) {
      scheduler.stop();
      scheduler = createDownloadScheduler({ ...f.dependencies, onTransferSnapshot });
    }
    f.resolve.mockRejectedValueOnce(new Error('unavailable'));
    await scheduler.wake();
    expect(f.rows.get('job-done').state).toBe('verifying');
    f.index.listDownloadJobs.mockClear();
    f.index.reconcileTransfers.mockClear();
    onTransferSnapshot.mockClear();
    for (let i = 1; i <= 29; i++) {
      f.advance(1000);
      await jest.advanceTimersByTimeAsync(1000);
      f.transport.snapshot.mockResolvedValueOnce([done, { ...active, bytesReceived: i }]);
      await f.notify();
    }
    expect(onTransferSnapshot).toHaveBeenCalledTimes(29);
    expect(f.index.listDownloadJobs).not.toHaveBeenCalled();
    expect(f.index.reconcileTransfers).not.toHaveBeenCalled();
    expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
    f.advance(1000);
    await jest.advanceTimersByTimeAsync(1000);
    expect(f.index.publishVerifiedDownload).toHaveBeenCalledTimes(1);
    expect(f.rows.get('job-done').state).toBe('ready');
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});

test('a changed receipt during verification triggers recovery before its deadline', async () => {
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    await enqueue(scheduler);
    f.complete();
    f.resolve.mockRejectedValueOnce(new Error('unavailable'));
    await f.notify();
    expect(f.rows.get('job-track').state).toBe('verifying');
    f.complete({ sha256: NEW });
    await f.notify();
    expect(f.rows.get('job-track').state).toBe('failed');
    expect(f.transport.discard).toHaveBeenCalledWith('op-1');
    expect(f.index.publishVerifiedDownload).not.toHaveBeenCalled();
  } finally {
    scheduler.stop();
  }
});

test('fresh downloads can start behind a burst of retryable ticket errors', async () => {
  jest.useFakeTimers();
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'])
      f.rows.set(id, { jobId: id, trackId: id, state: 'queued' });
    f.resolve.mockImplementation(async id => {
      if (id < 'g') throw Object.assign(new Error('unavailable'), { status: 503 });
      return f.ticket(id);
    });
    await scheduler.wake();
    for (const delay of [250, 1000, 5000]) {
      f.advance(delay);
      await jest.advanceTimersByTimeAsync(delay);
    }
    const started = () => f.transport.start.mock.calls.map(([task]) => task.trackId);
    expect(started()).toEqual(['g', 'h']);
    expect(f.resolve).toHaveBeenCalledTimes(8);
    f.resolve.mockImplementation(async id => f.ticket(id));
    f.complete();
    await scheduler.wake();
    expect(started()).toEqual(['g', 'h', 'a']);
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});

test('ticket backoff still honors a priority retry and a new manual download', async () => {
  const f = setup();
  for (const id of ['a', 'b', 'c', 'reserve'])
    f.rows.set(id, { jobId: id, trackId: id, state: 'queued' });
  f.rows.set('d', { jobId: 'd', trackId: 'd', state: 'retry', attempt: 1, nextAttemptAt: 200 });
  const orderJobs = async (_, jobs, time) => jobs
    .filter(job => job.nextAttemptAt <= time)
    .sort((a, b) => Number(b.trackId === 'reserve') - Number(a.trackId === 'reserve'));
  const scheduler = createDownloadScheduler({ ...f.dependencies, orderJobs });
  try {
    f.resolve.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
    await scheduler.wake();
    f.advance(250);
    await scheduler.wake();
    f.advance(5000);
    f.resolve.mockImplementation(async id => f.ticket(id));
    await enqueue(scheduler, 'manual');
    expect(f.transport.start.mock.calls.map(([task]) => task.trackId)).toEqual(['reserve', 'manual']);
  } finally {
    scheduler.stop();
  }
});

test.each([
  ['cancelled', 'manual'], ['failed', 'manual'],
  ['cancelled', 'automatic'], ['failed', 'automatic'], ['cancelled', 'old session'],
])('only an explicit current request releases the batch delay for a %s job (%s)', async (state, request) => {
  jest.useFakeTimers();
  const f = setup();
  const scheduler = createDownloadScheduler(f.dependencies);
  try {
    const jobId = 'job-again';
    f.rows.set(jobId, { jobId, trackId: 'again', state });
    for (let i = 0; i < 14; i++) {
      const id = String(i);
      f.rows.set(id, { jobId: id, trackId: id, state: 'queued' });
    }
    f.resolve.mockRejectedValue(Object.assign(new Error('unavailable'), { status: 503 }));
    await scheduler.wake();
    for (const delay of [250, 1000, 5000, 15000]) {
      f.advance(delay);
      await jest.advanceTimersByTimeAsync(delay);
    }
    expect(f.resolve).toHaveBeenCalledTimes(10);
    f.resolve.mockImplementation(async id => f.ticket(id));
    const requestedBy = request === 'old session' ? { ...activation, activationId: 'expired' } : activation;
    const restored = await scheduler.batchMutations(
      () => scheduler.enqueue(activation, 'again', 'album:1'),
      request === 'automatic' ? undefined : { requestedBy },
    );
    expect(restored).toEqual({ jobId });
    await scheduler.wake();
    if (request !== 'manual') {
      f.advance(29999);
      await jest.advanceTimersByTimeAsync(29999);
      expect(f.transport.start).not.toHaveBeenCalled();
      f.advance(1);
      await jest.advanceTimersByTimeAsync(1);
    }
    expect(f.transport.start.mock.calls[0]?.[0].trackId).toBe('again');
    expect(f.rows.get('9').state).toBe('retry');
  } finally {
    scheduler.stop();
    jest.useRealTimers();
  }
});
