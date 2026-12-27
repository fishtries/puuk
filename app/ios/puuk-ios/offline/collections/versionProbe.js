import { authFetch } from '../../shared/api/api';
import { getCurrentNetworkPolicy } from '../../utils/networkPolicy';
import {
  confirmDesiredVersion,
  createReadyVersionReader,
  isOfflineSessionCurrent,
  markMissing,
} from '..';
import { reconcileRetention } from '.';

// A single bounded queue spans refreshes. A track is checked once while in flight.
const pending = new Map();
const verified = new WeakMap();
const RECHECK_MS = 120_000;
const MAX_VERIFIED = 16_384;
const probeKey = (session, id) =>
  JSON.stringify([
    session.owner.origin,
    session.owner.userId,
    session.activationId,
    session.generation,
    String(id),
  ]);
export function invalidateVersionProbe(session, id) {
  verified.get(session)?.delete(String(id));
  const probe = pending.get(probeKey(session, id));
  if (probe?.started) probe.invalidated = true;
}
let reader;
let active = 0;
let localReads = 0;
const limit = 3;
function pump() {
  for (const [key, item] of pending) {
    if (active >= limit) break;
    if (item.started) continue;
    item.started = true;
    active += 1;
    void probe(item).finally(() => {
      item.files?.release();
      if (item.retry) pending.set(key, item.retry);
      else pending.delete(key);
      active -= 1;
      if (pending.size) return pump();
      localReads = 0;
      const finished = reader;
      reader = null;
      try {
        finished?.close();
      } catch {
        // Finalization failed after the last probe. The next queue starts fresh.
      }
    });
  }
}
async function probe(item) {
  const { session, id } = item;
  const current = () =>
    isOfflineSessionCurrent(session) && (!item.files || item.files.current());
  try {
    if (!current() || getCurrentNetworkPolicy()?.isConnected === false) return;
    // Cache hits can otherwise run thousands of synchronous SQLite reads in
    // one chain of Promise continuations without giving input a turn.
    if (++localReads >= 32) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      localReads = 0;
      if (!current() || getCurrentNetworkPolicy()?.isConnected === false)
        return;
    }
    reader ??= createReadyVersionReader();
    const ready = await reader.capture(session, id, item.files);
    if (
      !ready ||
      !current() ||
      getCurrentNetworkPolicy()?.isConnected === false ||
      item.invalidated
    ) {
      verified.get(session)?.delete(id);
      return;
    }
    const { media, expected } = ready;
    item.expected = expected.version;
    const cached = verified.get(session)?.get(id);
    if (
      cached &&
      cached.version === expected.version &&
      cached.revision === expected.revision
    ) {
      const age = Date.now() - cached.checkedAt;
      if (age >= 0 && age < RECHECK_MS) return;
    }
    verified.get(session)?.delete(id);
    const response = await authFetch(
      `/api/tracks/${encodeURIComponent(id)}?credits_only=true`,
      {
        retry: 0,
        timeout: 3000,
        cache: 'no-store',
      },
    );
    if (!response.ok) return;
    const data = await response.json();
    if (!current() || item.invalidated) return;
    if (data?.audio_unavailable) {
      await markMissing(session, media, 'recording_mismatch');
      return;
    }
    if (
      data?.content_version === expected.version &&
      /^[a-f0-9]{64}$/.test(expected.version)
    ) {
      let recent = verified.get(session);
      if (!recent) {
        recent = new Map();
        verified.set(session, recent);
      }
      if (recent.size >= MAX_VERIFIED)
        recent.delete(recent.keys().next().value);
      recent.set(id, { ...expected, hint: item.hint, checkedAt: Date.now() });
      return;
    }
    if (
      await confirmDesiredVersion(session, id, expected, data?.content_version)
    )
      await reconcileRetention(session, { trackId: id });
  } catch {
    // No verified version means the current ready file remains usable.
  }
}
export function probeReadyVersions(session, tracks, files) {
  for (const track of tracks) {
    const id = track?.id ?? track?.track_id;
    if (id == null) continue;
    const key = probeKey(session, id);
    const hint = /^[a-f0-9]{64}$/.test(track?.content_version)
      ? track.content_version
      : null;
    const cached = verified.get(session)?.get(String(id));
    // A stale list may advertise the same old version many times. The
    // authoritative GET only has to disprove that hint once per revision.
    if (hint && cached && hint !== cached.version && hint !== cached.hint)
      verified.get(session).delete(String(id));
    const queued = pending.get(key);
    const next = queued?.retry ?? queued;
    if (next && !next.invalidated && (!next.files || next.files.current())) {
      if (!hint || next.hint === hint || next.expected === hint) continue;
      if (!next.expected) {
        next.hint = hint;
        continue;
      }
    }
    files?.retain();
    const item = { session, id: String(id), files, hint };
    if (queued?.started) {
      // A new hint arrived after the GET began, or the originating watcher
      // was stopped. Reread SQLite once after the old request releases its slot.
      queued.invalidated = true;
      queued.retry?.files?.release();
      queued.retry = item;
    } else {
      queued?.files?.release();
      pending.set(key, item);
    }
  }
  pump();
}
