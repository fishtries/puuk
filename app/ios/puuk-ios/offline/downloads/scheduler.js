import { getTrackId } from '../../shared/domain/trackAdapter';

const HASH = /^[0-9a-f]{64}$/;
const MAX_BYTES = 500 * 1024 * 1024;
const RETRY_DELAY = [5_000, 30_000, 120_000];
// Disk space can also change outside Puuk. Keep checking, with bounded backoff,
// independently of the attempt budget for failed network requests.
const WAIT_FOR_SPACE = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000];
const WAIT_FOR_TRANSFER = [2_000, 4_000, 8_000, 16_000, 30_000];
// Bound admission work per pass. Slow down consecutive batches waiting for
// space, an existing transfer or transient ticket failures.
const NEXT_BATCH = [250, 1_000, 5_000, 15_000, 30_000];
const VERIFY_DELAY = 30_000;
const sameOwner = (a, b) => a?.origin === b?.origin && a?.userId === b?.userId;
const belongsTo = (transfer, session) => transfer.activationId === session.activationId &&
  sameOwner(transfer, session.owner);
const isIdle = job => ['ready', 'failed', 'cancelled'].includes(job.state);
const isDetached = job => !job.operationId && isIdle(job);
const isWaitingToStart = job => !job.operationId && (job.state === 'queued' || job.state === 'network');
function waitDeadline(job) {
  if (job.retryNow && job.wait?.state === 'retry') return -1;
  if (job.state === 'space' || job.state === 'retry' || job.wait) return job.nextAttemptAt || 1;
  return 0;
}

function validTicket(ticket, trackId, session) {
  return ticket && ticket.trackId === trackId && ticket.session?.generation === session.generation &&
    sameOwner(ticket.session, session.owner) && HASH.test(ticket.contentVersion) &&
    Number.isSafeInteger(ticket.contentLength) && ticket.contentLength > 0 && ticket.contentLength <= MAX_BYTES &&
    ((ticket.delivery === 'direct' && ticket.downloadBinding === 'if-match') ||
      (ticket.delivery === 'cdn' && ticket.downloadBinding === 'immutable-path'));
}

function validReceipt({ receipt, contentLength, contentVersion, stagingPath }) {
  return receipt && !receipt.failure && receipt.status === 200 && receipt.bytes === contentLength &&
    receipt.sha256 === contentVersion && receipt.stagingPath === stagingPath;
}

function failureKind(failure, status) {
  if (failure === 'space') return 'space';
  if (status === 412 || status === 409) return 'version';
  if ([401, 403, 408, 425, 429].includes(status) || status >= 500) return 'retry';
  if (failure === 'integrity' || (status >= 400 && status < 500)) return 'terminal';
  return 'retry';
}

/**
 * The index owns reservations and publication. The caller supplies live session and
 * network policy getters, and wakes the scheduler when either changes.
 */
export function createDownloadScheduler({
  index, transport, resolveTicket, getNetworkPolicy, onState = () => {},
  onTransferSnapshot = () => {}, orderJobs = async (_session, jobs) => jobs,
  promoteCache,
  now = Date.now, ticketNow = () => globalThis.performance.now(), parallelism = 2,
}) {
  // Only an ordering policy that never looks at display metadata may opt
  // in. Always fetch the current row before a waiting track can start.
  const canDeferTracks = orderJobs.needsTrack === false && typeof index.readDownloadJob === 'function';
  const jobs = new Map();
  let byTrack;
  const monitored = new Set();
  let latestWaitingTime = 0;
  const attached = new Set();
  let verifying = new Map();
  let trackSnapshot;
  let timer;
  let dirty = false;
  let nativeChange = false;
  let reloadQueue = true;
  let readAllTracks = false;
  let publishingTrack;
  let spaceChanged = false;
  const released = new Set();
  let nextBatchAt = 0;
  let pressureStep = 0;
  let running;
  let stopped = false;
  let activeController;
  let clearOrphans = false;
  let unavailable = false;
  let mutations = Promise.resolve();
  let pendingMutations = 0;
  let mutationBatches = 0;

  const sameSession = session => !stopped && index.isOfflineSessionCurrent(session);
  // A second restore can reopen the same activation and generation. The old
  // pass must still stop using the queue cleared by sessionChanged().
  const current = session => !activeController?.signal.aborted && sameSession(session);
  const networkAllows = policy => policy?.connected === true &&
    (policy.allowCellular === true || policy.type === 'WIFI');
  const compatible = transfer => getNetworkPolicy()?.allowCellular === true || !transfer.allowCellular;

  // A complete pass prunes obsolete entries. A native progress event only
  // touches the entries it read, even when the queue holds thousands more.
  const trackParser = (previous, next) => (json, jobId) => {
    const cached = previous?.get(jobId);
    const entry = cached?.json === json ? cached : { json, track: JSON.parse(json) };
    if (next !== previous || entry !== cached) next.set(jobId, entry);
    return entry.track;
  };

  async function readJobs(session, deferWaitingTracks) {
    const previous = trackSnapshot?.session === session ? trackSnapshot.tracks : null;
    const next = new Map();
    const revision = index.downloadQueueRevision?.();
    const saved = await index.listDownloadJobs(session, {
      skipReady: true,
      deferIdleTracks: true,
      deferWaitingTracks,
      parseScheduledTrack: trackParser(previous, next),
    });
    if (!current(session)) return [];
    trackSnapshot = { session, tracks: next, revision };
    return saved;
  }

  // A plain waiting job has no deadline or operation to check after each
  // receipt. Keep its position and metadata without walking the whole queue.
  function monitor(job) {
    if (isDetached(job)) {
      byTrack?.delete(job.trackId);
      monitored.delete(job.jobId);
      return;
    }
    byTrack?.set(job.trackId, job);
    if (isWaitingToStart(job) && !job.verifyAfter && !job.retryNow) {
      latestWaitingTime = Math.max(latestWaitingTime, job.nextAttemptAt);
      monitored.delete(job.jobId);
    } else monitored.add(job.jobId);
  }

  function forget(id) {
    byTrack?.delete(jobs.get(id)?.trackId);
    monitored.delete(id);
    jobs.delete(id);
    trackSnapshot?.tracks.delete(id);
  }

  function clearJobs() {
    jobs.clear();
    byTrack = undefined;
    monitored.clear();
    latestWaitingTime = 0;
    attached.clear();
    verifying.clear();
  }

  function register(session, job) {
    const previous = jobs.get(job.jobId);
    const existing = previous && belongsTo(previous, session) ? previous : null;
    const sameSchedule = existing && existing.state === job.state && existing.nextAttemptAt === job.nextAttemptAt;
    // Reuse an unchanged waiting entry on a full reload. A null track
    // would keep the previous metadata below. Monitor it again because the
    // next deadline and the by-track index are rebuilt on every reload.
    if (sameSchedule && job.state === 'queued' && job.operationId === null &&
        existing.operationId === job.operationId && existing.trackId === job.trackId &&
        (job.track == null || existing.track === job.track) && existing.reason === job.reason &&
        existing.attempt === job.attempt && existing.handledOperation === job.handledOperation) {
      monitor(existing);
      return existing;
    }
    const stored = {
      ...existing, ...job, track: job.track ?? existing?.track,
      ...session.owner, activationId: session.activationId,
      attempt: job.attempt ?? 0, nextAttemptAt: job.nextAttemptAt ?? 0,
      verifyAfter: existing?.operationId === job.operationId ? existing?.verifyAfter : undefined,
      wait: sameSchedule ? existing.wait : undefined,
      retryNow: sameSchedule && existing.retryNow,
    };
    if (previous && previous.trackId !== job.trackId) byTrack?.delete(previous.trackId);
    jobs.set(job.jobId, stored);
    monitor(stored);
    return stored;
  }

  async function update(session, job, state, delay = 0, wait) {
    if (!current(session)) return;
    if (job.state === state && (state === 'network' || state === 'verifying')) return true;
    const nextAttemptAt = now() + delay;
    const saved = await index.saveDownloadSchedule(session, {
      jobId: job.jobId, state, attempt: job.attempt, nextAttemptAt,
      handledOperation: job.handledOperation,
    });
    if (!saved || !current(session)) return false;
    reportSchedule(job, state, nextAttemptAt, wait);
    return true;
  }

  function reportSchedule(job, state, nextAttemptAt, wait) {
    // A successful reservation is not proof that iOS can finish the transfer.
    // Repeated native ENOSPC receipts must back off just like failed admissions.
    if (job.wait?.state === 'space' && state === 'transferring')
      wait = job.wait;
    Object.assign(job, { state, nextAttemptAt, wait, retryNow: false });
    if (state === 'ready') forget(job.jobId);
    else monitor(job);
    onState({ jobId: job.jobId, trackId: job.trackId, state, nextAttemptAt });
  }

  async function pauseWaiting(session, ordered) {
    const blocked = () => current(session) && !networkAllows(getNetworkPolicy());
    const queued = ordered.filter(job => job.state === 'queued');
    for (let i = 0; i < queued.length; i += 64) {
      const batch = queued.slice(i, i + 64);
      const at = now();
      const paused = await index.pauseQueuedDownloads(session, batch, at, blocked);
      if (!paused) {
        reloadQueue = dirty = true;
        return;
      }
      // RETURNING has no guaranteed order. Keep per-track notifications in
      // scheduling order even if a restore cleared the in-memory queue after
      // this commit. Never relay a previous owner's changes to a new session.
      for (const { jobId, trackId } of batch) {
        if (!sameSession(session)) return;
        if (!paused.has(jobId)) continue;
        const job = jobs.get(jobId);
        if (job) reportSchedule(job, 'network', at);
        else onState({ jobId, trackId, state: 'network', nextAttemptAt: at });
      }
      if (!current(session)) return;
    }
  }

  function defer(session, job, state) {
    const delays = state === 'space' ? WAIT_FOR_SPACE : WAIT_FOR_TRANSFER;
    const step = job.wait?.state === state ? Math.min(job.wait.step + 1, delays.length - 1) : 0;
    return update(session, job, state, delays[step], { state, step });
  }

  async function failed(session, job, kind) {
    if (kind === 'space') return defer(session, job, 'space');
    if (kind === 'terminal' || job.attempt >= RETRY_DELAY.length) return update(session, job, 'failed');
    const delay = RETRY_DELAY[job.attempt];
    job.attempt += 1;
    return update(session, job, 'retry', delay);
  }

  async function freshTicket(session, trackId) {
    const ticket = await resolveTicket(trackId, { signal: activeController.signal });
    return validTicket(ticket, trackId, session) ? ticket : null;
  }

  async function publish(session, job, completion) {
    publishingTrack = job.trackId;
    try {
      return await index.publishVerifiedDownload(session, completion);
    } finally {
      publishingTrack = undefined;
    }
  }

  async function start(session, job) {
    try {
      let ticket = await freshTicket(session, job.trackId);
      if (!current(session)) return;
      if (!ticket) return update(session, job, 'failed');
      if (ticketNow() >= ticket.usableUntil) ticket = await freshTicket(session, job.trackId);
      if (!current(session)) return;
      if (!ticket || ticketNow() >= ticket.usableUntil) return failed(session, job, 'retry');
      if (!networkAllows(getNetworkPolicy())) return update(session, job, 'network');

      const { contentVersion, contentLength } = ticket;
      const descriptor = { trackId: job.trackId, track: job.track, contentVersion, contentLength };
      const promotion = promoteCache?.(session, ticket, activeController.signal);
      let reservation;
      if (promotion) {
        try {
          reservation = await index.reserveTransfer(session, job.jobId, descriptor, { localCopy: true });
          if (reservation?.operationId) {
            const receipt = await promotion.stage(reservation);
            if (!current(session)) return;
            if (receipt) {
              const latest = await freshTicket(session, job.trackId);
              if (!current(session)) return;
              if (latest?.contentVersion !== contentVersion || latest?.contentLength !== contentLength) {
                await index.resetTransfer(session, job.jobId, reservation.operationId);
                return failed(session, job, 'version');
              }
              const published = await publish(session, job, { ...reservation, receipt });
              if (published) {
                promotion.commit?.();
                await update(session, job, 'ready');
                dirty = true;
                return;
              }
              await index.resetTransfer(session, job.jobId, reservation.operationId);
              return failed(session, job, 'retry');
            }
          }
        } finally { promotion.release(); }
      }
      if (!reservation && current(session))
        reservation = await index.reserveTransfer(session, job.jobId, descriptor);
      if (!current(session)) return;
      if (reservation?.mediaKey) return update(session, job, 'ready');
      if (reservation?.waitingForTransfer) return defer(session, job, 'retry');
      if (!reservation) return defer(session, job, 'space');
      dirty = true;
      const policy = getNetworkPolicy();
      if (!networkAllows(policy) || ticketNow() >= ticket.usableUntil) {
        dirty = true;
        return networkAllows(policy) ? failed(session, job, 'retry') : update(session, job, 'network');
      }
      const ref = await transport.start({
        ...reservation, ...session.owner, activationId: session.activationId, generation: session.generation,
        trackId: job.trackId, contentVersion, contentLength, uri: ticket.uri,
        ifMatch: ticket.delivery === 'direct' ? `"sha256-${contentVersion}"` : undefined,
        allowCellular: policy.allowCellular === true,
      });
      dirty = true;
      if (!index.isOfflineSessionCurrent(session) || !compatible(policy)) {
        await transport.discard(reservation.operationId);
        return;
      }
      if (!current(session)) return;
      if (await index.attachNativeTask(session, job.jobId, reservation.operationId, ref)) {
        if (!current(session)) return;
        attached.add(reservation.operationId);
        job.operationId = reservation.operationId;
        monitored.add(job.jobId);
        await update(session, job, 'transferring');
        return 'started';
      } else if (current(session)) {
        await transport.discard(reservation.operationId);
        await failed(session, job, 'retry');
      }
    } catch (error) {
      if (!current(session)) return;
      const kind = error?.terminal ? 'terminal' : failureKind(error?.code, error?.status);
      await failed(session, job, kind);
    }
  }

  // iOS uses the same notification for byte progress and completed transfers.
  // Only a known set of unchanged tasks can bypass journal recovery.
  function knownTransfers(session, transfers, allowReceipt = false) {
    if (trackSnapshot?.session !== session || !transfers.length) return false;
    const expected = networkAllows(getNetworkPolicy()) ? 'transferring' : 'network';
    const remaining = new Set(attached);
    // A transfer that completed before JS restarted was never attached here.
    for (const id of verifying.keys()) remaining.add(id);
    if (transfers.length !== remaining.size) return false;
    return transfers.every(transfer => {
      const job = jobs.get(transfer.jobId);
      if (!job || !belongsTo(transfer, session) || !compatible(transfer) ||
          !remaining.delete(transfer.operationId) || job.operationId !== transfer.operationId ||
          job.trackId !== transfer.trackId) return false;
      // iOS also returns completed transfers while their ticket is in
      // backoff. Bytes advancing on a sibling task do not change that receipt.
      const prior = verifying.get(transfer.operationId);
      if (prior) return job.state === 'verifying' && job.verifyAfter > now() &&
        prior.contentLength === transfer.contentLength && prior.contentVersion === transfer.contentVersion &&
        prior.stagingPath === transfer.stagingPath && validReceipt(transfer);
      const progress = !transfer.receipt && Number.isFinite(transfer.bytesReceived) && transfer.bytesReceived >= 0;
      return job.state === expected && (progress || (allowReceipt && transfer.receipt));
    });
  }

  async function changedJobs(session, snapshot) {
    if (!byTrack) return null;
    if ((snapshot.length || attached.size) && !knownTransfers(session, snapshot, true)) return null;
    const { tracks, revision } = trackSnapshot;
    if (revision !== index.downloadQueueRevision?.()) return null;
    const changed = await index.readDownloadOperations(session, byTrack.size, {
      parseScheduledTrack: trackParser(tracks, tracks),
    });
    if (!changed || !current(session) || revision !== index.downloadQueueRevision?.()) return null;
    const ids = new Set(changed.map(row => row.jobId));
    for (const row of changed) if (!jobs.has(row.jobId)) return null;
    for (const id of monitored) {
      if (!isWaitingToStart(jobs.get(id)) && !ids.has(id)) return null;
    }
    return changed;
  }

  async function run(session, snapshot, incremental) {
    const changes = incremental ? await changedJobs(session, snapshot) : null;
    if (!current(session)) return;
    const deferWaitingTracks = canDeferTracks && !readAllTracks;
    readAllTracks = false;
    // Foreground activation also wakes the library and player. Start a
    // large space recheck on a fresh turn, before taking the SQLite snapshot.
    if (!changes && spaceChanged && deferWaitingTracks && jobs.size >= 1024) {
      await new Promise(resolve => setTimeout(resolve, 0));
      if (!current(session)) return;
    }
    const saved = changes ?? await readJobs(session, deferWaitingTracks);
    if (!current(session)) return;
    if (!changes) {
      const known = new Set(saved.map(job => job.jobId));
      for (const jobId of jobs.keys()) if (!known.has(jobId)) forget(jobId);
      byTrack = undefined;
      latestWaitingTime = 0;
    }
    // Mark existing waits before handling receipts. A fresh ENOSPC in this
    // snapshot must not consume an earlier resume or space-change signal.
    // Keep the hint across offline passes, occupied slots and transient errors
    // until a new schedule is saved. No mass "queued" writes on resume.
    for (const entry of saved) {
      const job = register(session, entry);
      if ((spaceChanged && job.state === 'space') ||
          (job.wait?.state === 'retry' && released.has(job.trackId))) {
        job.retryNow = true;
        nextBatchAt = 0;
        pressureStep = 0;
      }
    }
    if (!byTrack) {
      // Restore the canonical insertion order, including any reactivated
      // cancellations, without keeping inactive jobs in the hot path.
      byTrack = new Map();
      for (const job of jobs.values()) if (!isDetached(job)) byTrack.set(job.trackId, job);
    }
    spaceChanged = false;
    released.clear();
    const transfers = snapshot ?? await transport.snapshot();
    if (!current(session)) return;
    onTransferSnapshot(transfers);
    const tasks = [];
    const pendingVerification = new Map();
    const clean = [];
    const removedOperations = new Set();
    let occupied = 0;

    for (const transfer of transfers) {
      if (!current(session)) return;
      if (!belongsTo(transfer, session)) {
        await transport.discard(transfer.operationId);
        removedOperations.add(transfer.operationId);
        continue;
      }

      const { jobId, operationId, receipt } = transfer;
      const job = jobs.get(jobId);
      const identity = { jobId, operationId };
      if (!job || job.operationId !== operationId || job.state === 'ready' || job.state === 'cancelled') {
        clean.push(transfer);
        continue;
      }
      if (!receipt) {
        if (!compatible(transfer)) {
          await transport.discard(operationId);
          removedOperations.add(operationId);
          await update(session, job, 'network');
          continue;
        }
        if (!attached.has(operationId)) {
          const accepted = await index.attachNativeTask(session, jobId, operationId, transfer);
          if (!current(session)) return;
          if (!accepted) {
            await transport.discard(operationId);
            removedOperations.add(operationId);
            continue;
          }
          attached.add(operationId);
        }
        tasks.push(identity);
        occupied += 1;
        const state = networkAllows(getNetworkPolicy()) ? 'transferring' : 'network';
        if (job.state !== state) await update(session, job, state);
        continue;
      }
      if (!validReceipt(transfer)) {
        const kind = receipt.failure == null && receipt.status === 200
          ? 'terminal' : failureKind(receipt.failure, receipt.status);
        if (job.handledOperation !== operationId) {
          job.handledOperation = operationId;
          await failed(session, job, kind);
        }
        clean.push(transfer);
        continue;
      }

      if (networkAllows(getNetworkPolicy()) && !(job.verifyAfter > now())) {
        try {
          const ticket = await freshTicket(session, transfer.trackId);
          if (!current(session)) return;
          if (ticket && ticket.contentVersion === transfer.contentVersion &&
              ticket.contentLength === transfer.contentLength) {
            const published = await publish(session, job, { ...identity, receipt });
            if (!current(session)) return;
            if (published) {
              await update(session, job, 'ready');
              clean.push(transfer);
              continue;
            }
            // Publication may have lost its reservation to a newer operation.
            clean.push(transfer);
            await update(session, job, 'failed');
            continue;
          }
          if (ticket) {
            if (job.handledOperation !== operationId) {
              job.handledOperation = operationId;
              await failed(session, job, 'version');
            }
            clean.push(transfer);
            continue;
          }
        } catch (error) {
          if (!current(session)) return;
          if ([404, 410].includes(error?.status)) {
            await update(session, job, 'failed');
            clean.push(transfer);
            continue;
          }
        }
        job.verifyAfter = now() + VERIFY_DELAY;
      }
      tasks.push(identity);
      occupied += 1;
      pendingVerification.set(operationId, transfer);
      await update(session, job, 'verifying');
    }

    if (!current(session)) return;
    for (const transfer of clean) {
      await transport.discard(transfer.operationId);
      removedOperations.add(transfer.operationId);
    }
    if (removedOperations.size && current(session))
      onTransferSnapshot(transfers.filter(transfer => !removedOperations.has(transfer.operationId)));
    await index.reapInactiveTransfers?.(session, tasks.map(task => task.operationId));
    if (!current(session)) return;
    await index.reconcileTransfers(session, { receipts: [], tasks, backgroundOnly: true });
    if (!current(session)) return;
    verifying = pendingVerification;
    const liveOperations = new Set(tasks.map(task => task.operationId));
    for (const operationId of attached) if (!liveOperations.has(operationId)) attached.delete(operationId);
    const busy = new Set(tasks.map(task => task.jobId));
    // Reconciliation can finish an interrupted publication. Reload only the
    // affected entries because ready rows are absent from the scheduler list.
    for (const job of saved) {
      const currentJob = jobs.get(job.jobId);
      if (!job.operationId || busy.has(job.jobId) || !currentJob || isIdle(currentJob)) continue;
      const entry = await index.readDownloadJob(session, job.jobId);
      if (!current(session)) return;
      if (entry) register(session, entry);
      else forget(job.jobId);
    }
    const allowed = networkAllows(getNetworkPolicy());
    if (allowed && !removedOperations.size && nextBatchAt > now()) return;
    nextBatchAt = 0;
    if (occupied >= parallelism) return;
    let attemptsLeft = parallelism - occupied;
    let ordered;
    const plain = !pressureStep && latestWaitingTime <= now() &&
      monitored.size === busy.size && [...busy].every(id => monitored.has(id));
    const limited = allowed && plain && orderJobs.forSlots;
    if (limited) {
      // Only plain waiting jobs remain outside the active transfers. One
      // extra candidate tells us whether a failed admission needs a timer.
      if (busy.size === byTrack.size) return;
      ordered = await orderJobs.forSlots(session, byTrack, busy, now(), attemptsLeft + 1);
    } else {
      const candidates = [];
      for (const job of jobs.values()) {
        if (!belongsTo(job, session) || busy.has(job.jobId) || isIdle(job)) continue;
        candidates.push(allowed && job.retryNow ? { ...job, nextAttemptAt: 0 } : job);
      }
      if (!candidates.length) return;
      // Try fresh work before repeat probes to avoid starving the tail.
      // Wave still applies its own priority and collection turn last.
      if (pressureStep || candidates.some(job => job.retryNow))
        candidates.sort((a, b) => waitDeadline(a) - waitDeadline(b));
      ordered = await orderJobs(session, candidates, now());
    }
    if (!allowed && plain && index.pauseQueuedDownloads && ordered.length > 1)
      return pauseWaiting(session, ordered);
    let allBlocked = true;
    for (const candidate of ordered) {
      if (!current(session) || occupied >= parallelism) break;
      if (candidate.nextAttemptAt > now()) continue;
      let job = jobs.get(candidate.jobId);
      if (!job) continue;
      if (!networkAllows(getNetworkPolicy())) {
        if (limited) {
          reloadQueue = dirty = true;
          return;
        }
        if (job.state !== 'network') await update(session, job, 'network');
        continue;
      }
      if (!attemptsLeft) {
        if (!allBlocked) pressureStep = 0;
        nextBatchAt = now() + NEXT_BATCH[pressureStep];
        if (allBlocked) pressureStep = Math.min(pressureStep + 1, NEXT_BATCH.length - 1);
        return;
      }
      attemptsLeft -= 1;
      if ((changes || deferWaitingTracks) && isWaitingToStart(job)) {
        const latest = await index.readDownloadJob(session, job.jobId);
        if (!current(session)) return;
        if (!latest || latest.trackId !== job.trackId || latest.state !== job.state ||
            latest.operationId !== job.operationId || latest.nextAttemptAt !== job.nextAttemptAt ||
            latest.reason !== job.reason) {
          // The record changed or cannot be addressed by its stored ID.
          // Retry with full metadata once instead of looping on the same row.
          readAllTracks = true;
          reloadQueue = dirty = true;
          return;
        }
        job = register(session, latest);
      }
      if (await start(session, job) === 'started') occupied += 1;
      // A reachable Wi-Fi network can still return a fast 429 or 503 for
      // every ticket. Back off the batch as well as each affected track.
      if (job.state !== 'space' && job.state !== 'retry') allBlocked = false;
    }
    pressureStep = 0;
  }

  function armTimer(session, startedAt) {
    if (!session || !current(session) || !networkAllows(getNetworkPolicy())) return;
    // A retry may become due while a different ticket or snapshot is in flight.
    // Wake once for such a deadline, without spinning on already-due jobs.
    const time = now();
    let due = nextBatchAt || Infinity;
    // A clock change can put an ordinary queued/network deadline ahead
    // of us. Otherwise only retries and running operations need a timer.
    for (const id of latestWaitingTime > time ? jobs.keys() : monitored) {
      const job = jobs.get(id);
      if (!belongsTo(job, session) || isIdle(job)) continue;
      const retry = job.state === 'retry' || job.state === 'space';
      if (!nextBatchAt && (job.nextAttemptAt > time || (retry && job.nextAttemptAt > startedAt)))
        due = Math.min(due, job.nextAttemptAt);
      if (job.verifyAfter > startedAt) due = Math.min(due, job.verifyAfter);
    }
    if (Number.isFinite(due)) timer = setTimeout(() => { void wake(); }, Math.max(0, due - time));
  }

  function wake({ native = false, checkSpace = false, releasedTrackId, batchEnd = false } = {}) {
    if (stopped) return Promise.resolve();
    if (native) nativeChange = true;
    else {
      dirty = true;
      // Only our own synchronous publication and completed local edits can
      // reuse a snapshot. Never mask a pending external request to reload.
      if (!batchEnd && (!publishingTrack || releasedTrackId !== publishingTrack || checkSpace)) reloadQueue = true;
    }
    spaceChanged ||= checkSpace;
    if (releasedTrackId != null) released.add(String(releasedTrackId));
    if (running) return running;
    if (pendingMutations) return mutations;
    running = Promise.resolve().then(async () => {
      while ((dirty || nativeChange) && !stopped && !pendingMutations) {
        const checkProgress = !dirty && !unavailable;
        dirty = false;
        nativeChange = false;
        const session = index.getOfflineSession();
        const incremental = !reloadQueue && !unavailable && session && trackSnapshot?.session === session &&
          index.readDownloadOperations && (attached.size > 0 || (batchEnd && jobs.size > 0)) && !spaceChanged;
        batchEnd = false;
        reloadQueue = false;
        const startedAt = now();
        try {
          let snapshot;
          if ((checkProgress && session) || incremental) {
            snapshot = await transport.snapshot();
            if (!current(session) || dirty || pendingMutations) continue;
            if (checkProgress && knownTransfers(session, snapshot)) {
              // Leave outstanding retry timers in place while bytes advance.
              onTransferSnapshot(snapshot);
              continue;
            }
          }
          clearTimeout(timer);
          activeController = new AbortController();
          if (session) {
            clearOrphans = false;
            await run(session, snapshot, incremental);
          } else if (clearOrphans) {
            clearJobs();
            for (const transfer of await transport.snapshot()) {
              if (stopped || index.getOfflineSession()) break;
              await transport.discard(transfer.operationId);
            }
            if (!stopped && !index.getOfflineSession()) {
              onTransferSnapshot([]);
              await index.reapInactiveTransfers?.(null, []);
            }
            clearOrphans = false;
          }
          if (activeController.signal.aborted) continue;
          if (!stopped && unavailable) {
            unavailable = false;
            onState({ state: 'available' });
          }
          if (!dirty && !pendingMutations) armTimer(index.getOfflineSession(), startedAt);
        } catch {
          // Progress snapshots run before a controller is needed. Discard a
          // superseded snapshot's error just as we discard its result above.
          if (activeController?.signal.aborted || (!activeController && dirty)) continue;
          if (!stopped && (sameSession(session) || clearOrphans)) {
            unavailable = true;
            onState({ state: 'unavailable' });
            clearTimeout(timer);
            timer = setTimeout(() => { void wake(); }, RETRY_DELAY[0]);
            return;
          }
        } finally {
          activeController = undefined;
        }
      }
    }).finally(() => { running = null; });
    return running;
  }

  function mutate(action) {
    pendingMutations += 1;
    const inFlight = running;
    const result = mutations.then(async () => {
      await inFlight;
      return action();
    }).catch(error => {
      reloadQueue = true;
      throw error;
    }).finally(() => {
      pendingMutations -= 1;
      dirty = true;
      if (!mutationBatches) void wake();
    });
    mutations = result.catch(() => {});
    return result;
  }

  const subscription = transport.addListener?.(() => { void wake({ native: true }); });
  return {
    // Reconcile once after a collection edit. Native and network events can still wake the scheduler.
    async batchMutations(work, { requestedBy } = {}) {
      mutationBatches += 1;
      try {
        const result = await work();
        // A user can re-add a cancelled collection without inserting any
        // new job IDs. Only lift the batch pause, never a track's retry time.
        if (dirty && requestedBy && sameSession(requestedBy)) nextBatchAt = 0;
        return result;
      } catch (error) {
        reloadQueue = true;
        throw error;
      } finally {
        mutationBatches -= 1;
        if (!mutationBatches && dirty) void wake({ batchEnd: true });
      }
    },
    enqueueMissing: (session, entries, eligible) => mutate(async () => {
      if (!current(session)) return false;
      const fresh = () => current(session) && eligible();
      const revision = index.downloadQueueRevision?.();
      const saved = await index.queueMissingDownloads(session, entries, fresh, { includeSchedule: true });
      if (!saved || !current(session)) return false;
      // Only account for our own atomic insert into a known queue. A mixed
      // batch or concurrent change leaves the revision stale for a full read.
      if (trackSnapshot?.session === session && trackSnapshot.revision === revision &&
          index.downloadQueueRevision?.() === revision + 1 && saved.every(job => job.state === 'queued')) {
        trackSnapshot.revision = revision + 1;
      }
      for (const job of saved) {
        if (jobs.has(job.jobId)) continue;
        if (!job.state) reloadQueue = true;
        nextBatchAt = 0;
        register(session, job);
      }
      return true;
    }),
    enqueue: (session, track, reason) => mutate(async () => {
      const id = getTrackId(track);
      if (!current(session) || id === null || reason === 'foreground-favorites') return null;
      const trackId = String(id);
      const queued = await index.queueDownload(session, trackId, reason, track, { includeSchedule: true });
      if (!queued || !current(session)) return null;
      const saved = queued.schedule ?? await index.readDownloadJob(session, queued.jobId);
      if (!saved || !current(session)) return null;
      if (saved.state === 'queued' && !jobs.has(saved.jobId)) nextBatchAt = 0;
      const job = register(session, saved);
      if (!queued.schedule && typeof track === 'object' && track) job.track = track;
      if (job.state === 'cancelled' && job.operationId) {
        await transport.discard(job.operationId);
        await index.resetTransfer(session, job.jobId, job.operationId);
      }
      if (['failed', 'cancelled'].includes(job.state)) {
        job.attempt = 0;
        if (!await update(session, job, 'queued')) return null;
      }
      return current(session) ? { jobId: queued.jobId } : null;
    }),
    cancel: (session, jobId) => mutate(async () => {
      reloadQueue = true;
      if (!current(session)) return false;
      const saved = await index.readDownloadJob(session, jobId);
      if (!current(session) || !saved || saved.state === 'ready') return false;
      const job = register(session, saved);
      return job.state === 'cancelled' || update(session, job, 'cancelled');
    }),
    reconsiderSpace() {
      return wake({ checkSpace: true });
    },
    wake,
    sessionChanged() {
      trackSnapshot = undefined;
      readAllTracks = false;
      released.clear();
      spaceChanged = false;
      nextBatchAt = 0;
      pressureStep = 0;
      clearJobs();
      activeController?.abort();
      clearOrphans = !index.getOfflineSession();
      return wake({ checkSpace: !clearOrphans });
    },
    stop() {
      stopped = true;
      trackSnapshot = undefined;
      readAllTracks = false;
      clearJobs();
      released.clear();
      activeController?.abort();
      clearTimeout(timer);
      subscription?.remove();
    },
  };
}
