import { readWavePlan, startWavePlanSync } from './wavePlan';
import { getSettings, addSettingsListener } from '../shared/storage/settings';
import { getTrackId } from '../shared/domain/trackAdapter';
import {
  cleanupUnretainedMedia,
  displayTrack,
  listIndexedTracks,
  readDownloadStates,
  readPlayableIds,
} from './index';
import {
  listReasonTracks,
  listRetentionReasons,
  releaseRetentionForCleanup,
  setRetentionReason,
} from './collections';
import {
  getBackgroundDownloadStatus,
  subscribeBackgroundDownloadStatus,
} from './downloads/runtime';
import { getLocalDislikeIds, getLocalRatingIds } from './outbox/runtime';
import { offlineDatabase } from './storage';
import { retainedCollections } from './schema';
import { offlineCoverFile } from './artworkFiles';
import {
  getOfflineSession,
  isOfflineSessionCurrent,
  notifyOfflineIndex,
  ownerKey,
  subscribeOfflineIndex,
} from './session';
import {
  enforceStorageBudget,
  readStorageBudget,
  setWaveBudgetReclaimer,
} from './budget';
import { DEFAULT_WAVE_RESERVE_MINUTES } from './policy';

export const WAVE_REASON = Object.freeze({
  kind: 'wave',
  collectionId: 'reserve',
});
export const WAVE_JOB_REASON = 'wave:reserve';
export const LOCAL_WAVE_BATCH_SIZE = 12;
const id = (track) => String(getTrackId(track));
export const waveTrackDuration = (track) =>
  Number.isFinite(track.duration) ? Math.max(0, track.duration) : 0;
const targetMinutes = () =>
  getSettings()?.waveReserveMinutes ?? DEFAULT_WAVE_RESERVE_MINUTES;
const recentLimit = 50;
const queueLimit = 400;
let activeMode;
let suppressed = new Set();
const initialized = new WeakSet();

async function database(session) {
  if (!isOfflineSessionCurrent(session)) return null;
  const db = await offlineDatabase();
  if (!isOfflineSessionCurrent(session)) return null;
  if (initialized.has(db)) return db;
  db.execSync(`
    CREATE TABLE IF NOT EXISTS wave_state (
      owner TEXT PRIMARY KEY, current_track TEXT, future TEXT NOT NULL, history TEXT NOT NULL,
      vibe_session TEXT
    );
    CREATE TABLE IF NOT EXISTS wave_openings (
      owner TEXT PRIMARY KEY, track_ids TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS wave_reserve (
      owner TEXT PRIMARY KEY, future TEXT NOT NULL
    );
  `);
  if (!db.getFirstSync("SELECT 1 FROM pragma_table_info('wave_state') WHERE name='vibe_session'"))
    db.execSync('ALTER TABLE wave_state ADD COLUMN vibe_session TEXT');
  initialized.add(db);
  return db;
}

const selectWaveState = `SELECT state.*, reserve.future AS reserve_future, openings.track_ids AS opening_ids
  FROM wave_state state LEFT JOIN wave_reserve reserve USING (owner) LEFT JOIN wave_openings openings USING (owner)
  WHERE state.owner=?`;

export async function readWaveQueue(session = getOfflineSession()) {
  const db = await database(session);
  if (!db) return null;
  const row = db.getFirstSync(selectWaveState, ownerKey(session.owner));
  return row
    ? {
        current: JSON.parse(row.current_track),
        openingIds: JSON.parse(row.opening_ids ?? '[]'),
        future: JSON.parse(row.future),
        history: JSON.parse(row.history),
        ...(row.vibe_session && { vibe: JSON.parse(row.vibe_session) }),
        reserve: JSON.parse(row.reserve_future ?? row.future),
        localFuture: row.reserve_future != null && row.reserve_future !== row.future,
      }
    : null;
}

// Server history cannot see plays still in the outbox. Only user collections
// count as library items here, since the Wave also downloads unheard audio.
export async function readVibeExclusions(session, discoveries) {
  if (!session) return new Set();
  if (!discoveries) return getLocalDislikeIds(session);
  const { favorites, dislikes } = await getLocalRatingIds(session);
  const db = await database(session);
  if (!db) return new Set();
  retainedCollections.ensure(db);
  const owner = ownerKey(session.owner);
  const rows = await db.getAllAsync(
    `SELECT DISTINCT track_id FROM outbox_entry WHERE owner=? AND kind IN ('history','feedback')
     UNION ALL SELECT DISTINCT track_id FROM retention_reason WHERE owner=? AND kind<>'wave'`,
    owner, owner,
  );
  return new Set([...dislikes, ...rows.map(row => row.track_id), ...favorites]);
}

// Every completed download can trigger priority selection. Only planning
// reads share this parsed reserve. The player gets its own mutable snapshot.
const parsedReserve = new WeakMap();
async function readWaveReserve(session) {
  const db = await database(session);
  if (!db) return null;
  const row = db.getFirstSync(
    `SELECT state.current_track, coalesce(reserve.future, state.future) AS reserve_future
     FROM activation a LEFT JOIN wave_state state ON state.owner=a.owner
     LEFT JOIN wave_reserve reserve ON reserve.owner=state.owner
     WHERE a.singleton=1 AND a.owner=? AND a.activation_id=?`,
    ownerKey(session.owner), session.activationId,
  );
  // An empty queue skips the outbox read and its durable activation check.
  if (!row) throw new Error('Offline Wave activation changed');
  if (row.reserve_future == null) {
    parsedReserve.delete(session);
    return null;
  }
  let snapshot = parsedReserve.get(session);
  if (snapshot?.text !== row.reserve_future) {
    snapshot = { text: row.reserve_future, tracks: JSON.parse(row.reserve_future) };
    parsedReserve.set(session, snapshot);
  }
  return { current: JSON.parse(row.current_track), reserve: snapshot.tracks };
}

// Recommendation provenance belongs to this occurrence, not to the catalog entry.
function waveSnapshotTrack(track) {
  const dto = displayTrack(track);
  if (dto && track.queueOrigin === 'manual') dto.queueOrigin = 'manual';
  if (dto && track.vibeSessionId) dto.vibeSessionId = track.vibeSessionId;
  if (dto && track.wave_trace) {
    const { action, source, anchor_id, anchor_title, mix_position, server_position, start_position } = track.wave_trace;
    dto.wave_trace = { action, source, anchor_id, anchor_title, mix_position, server_position, start_position };
  }
  return dto;
}

export async function saveWaveQueue(
  session,
  { current, future, history, vibe },
  { updateReserve = true, opening = false } = {},
) {
  if (!current) return false;
  // Capture the pending request together with this queue, before any await.
  const context = vibe ? JSON.stringify(vibe) : null;
  const db = await database(session);
  if (!db) return false;
  const owner = ownerKey(session.owner);
  const previous = db.getFirstSync(selectWaveState, owner);
  if (!previous || id(JSON.parse(previous.current_track)) !== id(current))
    suppressed.clear();
  const saved = [
    JSON.stringify(waveSnapshotTrack(current)),
    JSON.stringify(
      future.slice(0, queueLimit).map(waveSnapshotTrack).filter(Boolean),
    ),
    JSON.stringify(
      history.slice(-recentLimit).map(waveSnapshotTrack).filter(Boolean),
    ),
  ];
  // An older snapshot used the playback queue as its download plan.
  const oldReserve = previous?.reserve_future ?? previous?.future;
  const reserve = updateReserve ? saved[1] : oldReserve ?? '[]';
  if (
    !opening && previous &&
    oldReserve === reserve && previous.vibe_session === context &&
    [previous.current_track, previous.future, previous.history].every(
      (entry, i) => entry === saved[i],
    )
  )
    return true;
  db.withTransactionSync(() => {
    db.runSync(
      'INSERT OR REPLACE INTO wave_state (owner,current_track,future,history,vibe_session) VALUES (?,?,?,?,?)',
      owner, ...saved, context,
    );
    if (opening) {
      const ids = JSON.parse(previous?.opening_ids ?? '[]').filter(key => key !== id(current));
      db.runSync('INSERT OR REPLACE INTO wave_openings VALUES (?,?)', owner, JSON.stringify([...ids, id(current)].slice(-24)));
    }
    if (previous?.reserve_future !== reserve)
      db.runSync('INSERT OR REPLACE INTO wave_reserve VALUES (?,?)', owner, reserve);
  });
  notifyOfflineIndex({ type: 'wave-queue', session });
  return true;
}

export function setWavePlaybackMode(session, mode) {
  if (!isOfflineSessionCurrent(session)) return;
  if (activeMode?.session === session && activeMode.mode === mode) return;
  activeMode = { session, mode };
  notifyOfflineIndex({ type: 'wave-mode', session });
}

async function candidates(session, queue) {
  if (!isOfflineSessionCurrent(session)) throw new Error('Offline Wave session changed');
  const reserve = queue?.reserve || [];
  if (Array.isArray(reserve) && !reserve.length) return [];
  const disliked = await getLocalDislikeIds(session);
  const seen = new Set(queue?.current ? [id(queue.current)] : []);
  return reserve.filter((track) => {
    const key = id(track);
    if (seen.has(key) || disliked.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function desiredTracks(tracks) {
  const desired = [];
  const target = targetMinutes() * 60;
  let seconds = 0;
  for (const track of tracks) {
    if (seconds >= target) break;
    desired.push(track);
    seconds += waveTrackDuration(track);
  }
  return desired;
}

function artistKey(track) {
  const artist = track?.artists?.[0]?.name ?? track?.artist;
  return typeof artist === 'string' ? artist.trim().toLowerCase() : '';
}

function pickRecommendation(plan, seed, playable, played, history, oldest, artist, favorites, changeDirection) {
  if (!plan) return null;
  const last = id(history.at(-1));
  const eligible = (key) => {
    if (!playable.has(key)) return false;
    if (oldest === -1) return !played.has(key);
    return key !== last || playable.size === 1;
  };
  const neighbors = seed && plan.next[id(seed)];
  const choices = !changeDirection && Array.isArray(neighbors) ? neighbors.filter(eligible) : [];
  const source = choices.length ? 'local_neighbors' : 'local_start';
  if (!choices.length) {
    const familiar = changeDirection ? new Set(plan.next[seed ? id(seed) : last]?.slice(0, 6)) : new Set();
    const starts = plan.starts.filter(key => eligible(key) && !familiar.has(key));
    for (const key of starts.length ? starts : plan.starts) {
      if (eligible(key)) choices.push(key);
      if (choices.length === LOCAL_WAVE_BATCH_SIZE) break;
    }
  }
  if (!choices.length) return null;
  const weights = choices.map((key, rank) => {
    const sameArtist = artist && artistKey(playable.get(key)) === artist;
    const age = played.has(key) ? history.length - played.get(key) : history.length + 1;
    return Math.min(age, 8) * (favorites.has(key) ? 1.5 : 1) * (sameArtist ? 0.4 : 1) / (1 + rank);
  });
  let roll = Math.random() * weights.reduce((sum, weight) => sum + weight, 0);
  for (let i = 0; i < weights.length; i++) {
    roll -= weights[i];
    if (roll <= 0) return { key: choices[i], source };
  }
  return { key: choices.at(-1), source };
}

// Download plans contain ranked neighbours, not the full audio vectors.
// Use the closest rank across all heard openings as a soft similarity signal.
function localOpening(plan, choices, probes) {
  if (!plan?.groups?.length) return null;
  const heard = new Set(probes);
  const closeness = new Map();
  for (const probe of probes) {
    const nearby = plan.next[probe] ?? [];
    nearby.forEach((key, rank) => {
      closeness.set(key, Math.max(closeness.get(key) ?? 0, 1 - rank / nearby.length));
    });
  }
  let best = Infinity;
  let pick = null;
  for (const [members, first, retry = first] of plan.groups) {
    const weight = probes.length ? retry : first;
    const eligible = members.filter(key => choices.has(key));
    if (!eligible.length) continue;
    const key = eligible.reduce((a, b) => (closeness.get(a) ?? 0) <= (closeness.get(b) ?? 0) ? a : b);
    const similarity = members.some(member => heard.has(member)) ? 1 :
      eligible.reduce((sum, member) => sum + (closeness.get(member) ?? 0), 0) / eligible.length;
    const novelty = Math.exp(-8 * similarity ** 2);
    const cost = -Math.log(1 - Math.random()) / (weight * novelty);
    if (cost < best) {
      best = cost;
      pick = { key, source: 'local_start', group: eligible };
    }
  }
  return pick;
}

// Prefer a complete opening among equally fresh choices. Missing artwork or
// lyrics must never disqualify an otherwise playable download.
async function preparedOpening(session, preferred, choices) {
  const db = await offlineDatabase();
  if (!isOfflineSessionCurrent(session)) return preferred;
  const owner = ownerKey(session.owner);
  const candidates = [...new Set([preferred, ...choices.slice(0, LOCAL_WAVE_BATCH_SIZE)])];
  const ready = new Set(db.getAllSync(
    `SELECT l.track_id FROM lyrics l JOIN track_version v USING (owner, track_id)
     WHERE l.owner=? AND l.version=v.desired_version AND l.track_id IN (${candidates.map(() => '?').join(',')})
       AND CASE WHEN json_valid(l.result) THEN json_extract(l.result,'$.state')='ready' ELSE 0 END`,
    owner, ...candidates.map(item => id(item.track)),
  ).map(row => row.track_id));
  let best = preferred;
  let score = -1;
  for (const item of candidates) {
    const key = id(item.track);
    let value = Number(ready.has(key));
    try {
      const cover = offlineCoverFile(session.owner, key);
      if (cover.exists && cover.size > 0) value++;
    } catch { /* A cover is optional. */ }
    if (value > score) {
      best = item;
      score = value;
      if (score === 2) break;
    }
  }
  return best;
}

export async function selectLocalWaveTracks(
  session,
  { current, future = [], history = [], exclude = [], probes = [], removedIds = [] },
) {
  const [library, ratings, retained, snapshot, plan] = await Promise.all([
    listIndexedTracks(session),
    getLocalRatingIds(session),
    listReasonTracks(session, WAVE_REASON),
    readWaveQueue(session),
    readWavePlan(session),
  ]);
  if (!isOfflineSessionCurrent(session)) return { tracks: [], reserveIds: new Set() };
  const positions = new Map((snapshot?.reserve ?? []).map((track, index) => [id(track), index]));
  const reserveIds = new Set([...retained, ...positions.keys()]);
  const excluded = new Set([...exclude.map(id), ...probes, ...ratings.dislikes, ...(plan?.blocked || [])]);
  const playable = new Map(
    library.filter((track) => !excluded.has(id(track))).map((track) => [id(track), track]),
  );
  // Preserve every playable occurrence already in the queue. Remove IDs
  // only when picking additional tracks, so manual repeats keep their place.
  const tracks = future.filter((track) => playable.has(id(track)));
  playable.delete(id(current));
  // A removal suppresses automatic re-adds, not other queued copies or a
  // later explicit addition of the same song.
  for (const key of removedIds) playable.delete(key);
  for (const track of tracks) playable.delete(id(track));
  const lastPlayed = new Map(history.map((track, index) => [id(track), index]));
  const remaining = [...playable].map(([key, track]) => ({
    track,
    artist: artistKey(track),
    lastPlayed: lastPlayed.get(key) ?? -1,
    // If the neighbour plan hasn't synced yet, follow the server's saved
    // Wave ahead of older reserve entries and the general library.
    position: positions.get(key) ?? queueLimit,
    priority: 2 * Number(reserveIds.has(key)) + Number(ratings.favorites.has(key)),
    tieBreaker: Math.random(),
  }));
  remaining.sort((a, b) => a.lastPlayed - b.lastPlayed ||
    a.position - b.position || b.priority - a.priority || a.tieBreaker - b.tieBreaker);
  let artist = artistKey(tracks.at(-1) ?? current ?? history.at(-1));
  const action = current ? 'local_continue' : 'local_start';
  while (tracks.length < LOCAL_WAVE_BATCH_SIZE && remaining.length) {
    const seed = tracks.at(-1) ?? current;
    // On an explicit launch, rotate opening tracks even after they leave listening history.
    let available = remaining;
    if (!seed) {
      const openings = snapshot?.openingIds ?? [];
      const last = id(history.at(-1));
      if (remaining.length > 1) available = remaining.filter(item => id(item.track) !== last);
      const oldestOpening = available.reduce((oldest, item) =>
        Math.min(oldest, openings.indexOf(id(item.track))), Infinity);
      available = available.filter(item => openings.indexOf(id(item.track)) === oldestOpening);
      const oldestPlay = available[0].lastPlayed;
      available = available.filter(item => item.lastPlayed === oldestPlay);
    }
    const choices = available === remaining ? playable : new Map(available.map(item => [id(item.track), item.track]));
    const proposal = (!seed && localOpening(plan, choices, probes)) ||
      pickRecommendation(plan, seed, choices, lastPlayed, history,
        available[0].lastPlayed, artist, ratings.favorites, !seed || (tracks.length > 0 && tracks.length % 4 === 0));
    let pick = proposal ? available.find(item => id(item.track) === proposal.key) : available[0];
    if (!proposal && artist && artist === pick.artist) {
      pick = available.find(item => item.lastPlayed === pick.lastPlayed && item.artist && item.artist !== artist) ?? pick;
    }
    if (!seed && available.length > 1) {
      // Artwork and lyrics can break ties only inside the chosen direction.
      const recommended = new Set(proposal?.group ?? [...(plan?.starts ?? []), ...reserveIds]);
      const alternatives = available.filter(item => recommended.has(id(item.track)));
      pick = await preparedOpening(session, pick, alternatives.length ? alternatives : available);
    }
    remaining.splice(remaining.indexOf(pick), 1);
    playable.delete(id(pick.track));
    tracks.push({ ...pick.track, wave_trace: {
      action, source: proposal?.key === id(pick.track) ? proposal.source : 'local_library',
      ...(proposal?.source === 'local_neighbors' ? { anchor_id: id(seed), anchor_title: seed.title } : {}),
    } });
    artist = pick.artist;
  }
  const ready = await readPlayableIds(session, tracks.map(id));
  const verified = tracks.filter(track => ready.has(id(track)));
  // Continue down the ranking if files have disappeared since publication.
  for (let start = 0; verified.length < LOCAL_WAVE_BATCH_SIZE && start < remaining.length; start += LOCAL_WAVE_BATCH_SIZE) {
    const batch = remaining.slice(start, start + LOCAL_WAVE_BATCH_SIZE);
    const available = await readPlayableIds(session, batch.map(item => id(item.track)));
    for (const { track } of batch) {
      if (available.has(id(track))) verified.push({ ...track, wave_trace: { action, source: 'local_library' } });
      if (verified.length === LOCAL_WAVE_BATCH_SIZE) break;
    }
    if (!isOfflineSessionCurrent(session)) break;
  }
  return isOfflineSessionCurrent(session) ? { tracks: verified, reserveIds } : { tracks: [], reserveIds: new Set() };
}

export async function readOfflineWaveStatus(session = getOfflineSession(), storageBudget) {
  const queue = await readWaveReserve(session);
  if (!isOfflineSessionCurrent(session)) return null;
  const [future, budget] = await Promise.all([
    candidates(session, queue),
    storageBudget === undefined ? readStorageBudget(session) : storageBudget,
  ]);
  const ids = future.map(id);
  const [readyIds, jobs] = await Promise.all([
    readPlayableIds(session, ids),
    readDownloadStates(session, ids),
  ]);
  const verified = future.filter((track) => readyIds.has(id(track)));
  if (!isOfflineSessionCurrent(session)) return null;
  const readySeconds = verified.reduce(
    (seconds, track) => seconds + waveTrackDuration(track),
    0,
  );
  const state = [...jobs.values()];
  const target = targetMinutes();
  const bridge = getBackgroundDownloadStatus();
  const pauseReason =
    readySeconds >= target * 60
      ? null
      : budget?.overLimitBytes ||
          state.includes('space') ||
          future.some((track) => suppressed.has(id(track)))
        ? 'space'
        : state.includes('network')
          ? 'network'
          : bridge === 'unsupported' || bridge === 'unavailable'
            ? bridge
            : state.includes('retry')
              ? 'retry'
              : future.length &&
                  state.some((value) =>
                    ['queued', 'transferring', 'verifying'].includes(value),
                  )
                ? null
                : 'insufficient-candidates';
  return {
    mode: isOfflineSessionCurrent(activeMode?.session)
      ? activeMode.mode
      : 'idle',
    readySeconds,
    readyMinutes: readySeconds / 60,
    targetMinutes: target,
    pauseReason,
    upcomingCount: future.length,
    readyCount: verified.length,
  };
}

export function subscribeOfflineAvailability(listener) {
  const unsubscribe = subscribeOfflineIndex(listener);
  const settings = addSettingsListener(listener);
  const bridge = subscribeBackgroundDownloadStatus(() => listener({ type: 'download-status' }));
  return () => {
    unsubscribe();
    settings();
    bridge();
  };
}

async function syncRetention(session) {
  const queue = await readWaveReserve(session);
  const target = desiredTracks(await candidates(session, queue));
  const existing = await listReasonTracks(session, WAVE_REASON);
  const keep = new Set(target.map(id));
  if (queue?.current) keep.add(id(queue.current));
  const replaced = existing.filter(trackId => !keep.has(trackId));
  const ready = await readPlayableIds(session, replaced);
  for (const trackId of replaced) {
    // Verified reserve remains available after a recommendation refresh. On
    // pressure, the reclaimer puts replaced and played entries first.
    if (ready.has(trackId)) continue;
    await setRetentionReason(session, trackId, WAVE_REASON, false);
  }
  if (getBackgroundDownloadStatus() !== 'available') return;
  for (const track of target) {
    if (!isOfflineSessionCurrent(session)) return;
    if (!existing.includes(id(track)) && !suppressed.has(id(track)))
      await setRetentionReason(session, track, WAVE_REASON, true);
  }
}

export function startOfflineWave() {
  const stopPlanSync = startWavePlanSync();
  let stopped = false;
  let queued = false;
  let reserveChanged = false;
  let running = false;
  const wake = async (eventType) => {
    queued = true;
    // Lyrics consume storage, but cannot change which tracks Wave should
    // retain. Preserve a queue or rating change coalesced with those writes.
    reserveChanged ||= eventType !== 'lyrics';
    if (running) return;
    running = true;
    try {
      while (queued && !stopped) {
        queued = false;
        const checkReserve = reserveChanged;
        reserveChanged = false;
        const session = getOfflineSession();
        if (session) {
          if (checkReserve) await syncRetention(session);
          await enforceStorageBudget(session);
        }
      }
    } catch (error) {
      reserveChanged = true;
      if (!stopped)
        console.warn(
          '[Offline Wave] Storage reconciliation failed',
          error.message,
        );
    } finally {
      running = false;
    }
  };
  const contents = subscribeOfflineIndex(({ type, unchangedPlayback }) => {
    // Plain feedback has already been delivered. No rating or queue change
    // means there is no new reserve to allocate and no storage to reclaim.
    if (type === 'ratings-refreshed' && unchangedPlayback) return;
    if (type === 'closed' || type === 'opened') {
      activeMode = null;
      suppressed = new Set();
    }
    if (
      [
        'opened',
        'wave-queue',
        'rating',
        'ratings-refreshed',
        'lyrics',
      ].includes(type)
    )
      void wake(type);
  });
  const settings = addSettingsListener(({ key }) => {
    if (key === 'offlineBudgetBytes' || key === 'waveReserveMinutes') {
      suppressed.clear();
      void wake();
    }
  });
  const bridge = subscribeBackgroundDownloadStatus(() => {
    void wake();
  });
  setWaveBudgetReclaimer(async (session, fits, { background, trackId }) => {
    const queue = await readWaveReserve(session);
    const ordered = (queue?.reserve || []).map(id);
    const position = ordered.indexOf(String(trackId));
    const tracks = await listReasonTracks(session, WAVE_REASON);
    const protectedId = queue?.current ? id(queue.current) : null;
    const evict = [
      ...tracks.filter(
        (track) => track !== protectedId && !ordered.includes(track),
      ),
      ...ordered
        .slice(background && position >= 0 ? position + 1 : 0)
        .reverse()
        .filter((track) => track !== protectedId && tracks.includes(track)),
    ];
    const ready = await readPlayableIds(session, evict);
    for (const track of new Set(evict)) {
      if (!isOfflineSessionCurrent(session)) break;
      if (!ready.has(track)) continue;
      const reasons = await listRetentionReasons(session, track);
      if (
        reasons.some(
          (reason) =>
            reason.kind !== WAVE_REASON.kind ||
            reason.collectionId !== WAVE_REASON.collectionId,
        )
      )
        continue;
      suppressed.add(track);
      await releaseRetentionForCleanup(session, track, WAVE_REASON);
      await cleanupUnretainedMedia(session, track);
      if (await fits()) break;
    }
  });
  void wake();
  return () => {
    stopped = true;
    stopPlanSync();
    bridge();
    settings();
    contents();
    setWaveBudgetReclaimer(undefined);
  };
}

export async function waveJobPriorities(session) {
  const queue = await readWaveReserve(session);
  const planned = desiredTracks(await candidates(session, queue)).map(id);
  if (!planned.length) return new Map();
  const retained = new Set(await listReasonTracks(session, WAVE_REASON, planned));
  return new Map(
    planned
      .filter((trackId) => retained.has(trackId))
      .map((trackId, position) => [trackId, position]),
  );
}

async function hasOtherDownloadReason(session, trackId) {
  const reasons = await listRetentionReasons(session, trackId);
  if (
    reasons.some(
      (reason) =>
        reason.kind !== WAVE_REASON.kind ||
        reason.collectionId !== WAVE_REASON.collectionId,
    )
  )
    return true;
  return false;
}

// Keep two near positions ahead of normal replenishment, and yield a launch
// opportunity to saved collections after a bounded run of Wave work.
export function createWaveJobOrder() {
  let activation;
  let waveTurns = 0;
  const order = async (session, jobs, now, { byTrack, busy, limit = Infinity } = {}) => {
    if (activation !== session.activationId) {
      activation = session.activationId;
      waveTurns = 0;
    }
    const positions = await waveJobPriorities(session);
    const reserve = [];
    const library = [];
    // On the ordinary download path the scheduler only needs a prefix.
    // Inspect the actual Wave positions even when they are at the queue tail.
    if (byTrack) {
      for (const trackId of positions.keys()) {
        const job = byTrack.get(trackId);
        if (job && !busy.has(job.jobId) && job.nextAttemptAt <= now) reserve.push(job);
        if (reserve.length >= limit) break;
      }
    }
    for (const job of jobs) {
      if (job.nextAttemptAt > now || busy?.has(job.jobId)) continue;
      if (positions.has(job.trackId)) {
        if (!byTrack) reserve.push(job);
      } else if (
        job.reason !== WAVE_JOB_REASON ||
        (await hasOtherDownloadReason(session, job.trackId))
      )
        library.push(job);
      if (library.length >= limit) break;
    }
    reserve.sort((a, b) => positions.get(a.trackId) - positions.get(b.trackId));
    if (!reserve.length || !library.length) return [...reserve, ...library];
    if (
      waveTurns >= 3 ||
      (positions.get(reserve[0].trackId) >= 2 && waveTurns > 0)
    ) {
      waveTurns = 0;
      return [library[0], reserve[0], ...library.slice(1), ...reserve.slice(1)];
    }
    waveTurns += 1;
    return [reserve[0], library[0], ...reserve.slice(1), ...library.slice(1)];
  };
  // Both ordering paths use track IDs and reasons, never display metadata.
  order.needsTrack = false;
  order.forSlots = (session, byTrack, busy, now, limit) =>
    order(session, byTrack.values(), now, { byTrack, busy, limit });
  return order;
}
