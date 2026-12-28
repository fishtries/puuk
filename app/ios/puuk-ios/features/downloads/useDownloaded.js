import { useEffect, useState } from 'react';
import useAppActive from '../../hooks/useAppActive';
import { SERVER_URL } from '../../shared/api/api';
import { normalizeTrack } from '../../shared/domain/trackAdapter';
import { getBackgroundDownloadStatus } from '../../offline/downloads/runtime';
import { overlayFavorites } from '../../offline/collections/runtime';
import { getRatingOverlay } from '../../offline/outbox/runtime';
import { recheckPlayableFiles } from '../../offline/playableFiles';
import {
  excludedDownloads,
  FAVORITES_COLLECTION,
  getOfflineSession,
  isOfflineSessionCurrent,
  LAST_PLAYED_COLLECTION,
  readCollection,
  watchPlayableFiles,
} from '../../offline';
import {
  collectionProgress,
  listSavedCollections,
} from '../../offline/collections';
import {
  readOfflineWaveStatus,
  readStorageBudget,
  subscribeOfflineAvailability,
} from '../../offline/availability';

const trackId = track => String(track.id ?? track.track_id);
const trackEvents = new Set(['published', 'missing', 'version', 'download-state', 'download-excluded', 'download-restored']);
const storageEvents = new Set(['budget', 'cache-cleared', 'wave-queue', 'wave-mode', 'lyrics', 'cover', 'download-status']);
const storageSettings = new Set(['offlineBudgetBytes', 'waveReserveMinutes', 'allowCellularDownloads']);

function playbackOnly(event) {
  if (!event?.session) return false;
  if (event.type === 'collection') {
    return event.kind === LAST_PLAYED_COLLECTION.kind &&
      event.collectionId === LAST_PLAYED_COLLECTION.collectionId;
  }
  if (event.type !== 'outbox-settled' || !Array.isArray(event.settled) || !event.settled.length) return false;
  for (const entry of event.settled) {
    if (entry?.kind === 'history') continue;
    if (entry?.kind !== 'feedback' || entry.state !== 'synced') return false;
  }
  return true;
}

function sameStatus(previous, next) {
  if (previous === next) return true;
  if (!previous || !next) return false;
  const keys = Object.keys(previous);
  return keys.length === Object.keys(next).length &&
    keys.every(key => key === 'readProgressUsedBytes' || previous[key] === next[key]);
}

function sameRatings(previous, next) {
  // A new operation replaces the track projection. Settlement only updates its state.
  return previous.length === next.length && next.every((entry, i) =>
    previous[i].trackId === entry.trackId && previous[i].operationId === entry.operationId &&
    previous[i].rating === entry.rating && previous[i].state === entry.state);
}

async function loadCollections(session, checkedRatings) {
  const keys = await listSavedCollections(session);
  let ratings = null;
  const snapshots = await Promise.all([
    FAVORITES_COLLECTION, ...keys.filter(key => key.kind !== 'favorites'),
  ].map(async key => {
    const snapshot = await readCollection(session, key);
    if (!snapshot) return null;
    let tracks = snapshot.tracks;
    if (key.kind === 'favorites') {
      ratings = checkedRatings ?? await getRatingOverlay(session);
      tracks = overlayFavorites(tracks, ratings);
    }
    return {
      ...snapshot,
      key,
      tracks: tracks.map(track => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean),
    };
  }));
  const items = snapshots.filter(Boolean);
  const membership = new Map();
  // Keep each occurrence, including repeated playlist entries. Only this
  // private index is mutable, never the tracks or progress returned to React.
  const rows = items.map((item, section) => item.tracks.map(track => {
    const id = trackId(track);
    const row = { section, offset: -1 };
    if (!membership.has(id)) membership.set(id, []);
    membership.get(id).push(row);
    return row;
  }));
  return { items, membership, rows, states: new Map(), ratings };
}

function collectionWithProgress(item, { states, excluded, rows }, section) {
  const tracks = [];
  const progress = [];
  let ready = 0;
  item.tracks.forEach((track, i) => {
    const id = trackId(track);
    const row = rows[section][i];
    row.offset = excluded.has(id) ? -1 : tracks.length;
    if (row.offset < 0) return;
    const entry = states.get(id);
    tracks.push(track);
    progress.push(entry);
    if (entry.state === 'ready') ready++;
  });
  return { ...item, tracks, progress: { ready, total: tracks.length, tracks: progress } };
}

async function updateCollections(session, index, previous, { ids: notified, verify, rebuild }) {
  const files = index.files;
  if (verify && previous && !notified.size && !rebuild.size && !index.excluded.size &&
      files?.initialized && !files.dirty.size &&
      previous.every(item => item.progress.ready === item.progress.total)) {
    // This watch only receives IDs from this membership. With no exclusions
    // every unique track must have a file, including repeated playlist rows.
    if (files.rows.size === index.membership.size) {
      await recheckPlayableFiles(files, files.dirty);
      if (!files.current()) return previous;
      if (!files.dirty.size && files.rows.size === index.membership.size) return previous;
    }
    // A partial watch cannot identify an unreported missing ID. Rebuild it.
    if (files.rows.size !== index.membership.size) {
      files.close();
      index.files = null;
    }
  }
  const ids = previous && !verify ? notified : index.membership.keys();
  const visible = [...ids].filter(id => index.membership.has(id) && !index.excluded.has(id));
  let collections = previous;
  if (visible.length) {
    // Only whole-list checks share file records. A single download event
    // must not recheck the rest of a large library.
    if (!index.files && (!previous || verify)) {
      index.files = watchPlayableFiles(session, index.membership);
    }
    if (index.files) {
      for (const id of notified) if (index.membership.has(id)) index.files.dirty.add(id);
    }
    const progress = previous && !verify
      ? await collectionProgress(session, visible)
      : await collectionProgress(session, visible, index.files);
    if (index.files ? !index.files.current() : !isOfflineSessionCurrent(session)) return [];
    for (const entry of progress.tracks) {
      if (index.states.get(entry.trackId)?.state === entry.state) continue;
      index.states.set(entry.trackId, entry);
      if (!previous) continue;
      for (const { section, offset } of index.membership.get(entry.trackId)) {
        if (rebuild.has(section) || offset < 0) continue;
        if (collections === previous) collections = previous.slice();
        const item = previous[section];
        if (collections[section] === item) {
          collections[section] = {
            ...item, progress: { ...item.progress, tracks: item.progress.tracks.slice() },
          };
        }
        const next = collections[section].progress;
        next.ready += Number(entry.state === 'ready') - Number(next.tracks[offset].state === 'ready');
        next.tracks[offset] = entry;
      }
    }
  }
  if (!previous) return index.items.map((item, i) => collectionWithProgress(item, index, i));
  // Excluding or restoring a track can shift every later visible offset.
  for (const section of rebuild) {
    if (collections === previous) collections = previous.slice();
    collections[section] = collectionWithProgress(index.items[section], index, section);
  }
  return collections;
}

function pendingChanges() {
  return { full: false, verify: false, storage: false, exclusions: false, ids: new Set(), rebuild: new Set() };
}

export default function useDownloaded(enabled = true, { includeStorageStatus = true } = {}) {
  // undefined while opening, null once we know the library is unavailable.
  const [data, setData] = useState(undefined);
  const active = useAppActive();
  useEffect(() => {
    if (!enabled || !active) return;
    let alive = true;
    let running = false;
    let pending = null;
    let session;
    let index = null;
    let snapshot = null;
    let favoritesTimer;

    const cancelFavoritesTimer = () => {
      if (favoritesTimer == null) return;
      clearTimeout(favoritesTimer);
      favoritesTimer = null;
    };

    const flush = async () => {
      if (running) return;
      running = true;
      let owner;
      try {
        while (alive && pending) {
          const changes = pending;
          pending = null;
          owner = session;
          if (!owner) continue;
          const current = () => alive && owner === session && isOfflineSessionCurrent(owner);
          let full = changes.full || !snapshot;
          let ratings;
          if (changes.verify && !full && index.ratings) {
            // The outbox can settle a rating before it finishes and announces the batch.
            ratings = await getRatingOverlay(owner);
            if (!current()) continue;
            full = !sameRatings(index.ratings, ratings);
          }
          const checkAll = full || changes.verify;
          let collections = snapshot?.collections;
          let budget = snapshot?.budget ?? null;
          let wave = snapshot?.wave ?? null;
          let usedBytes = snapshot?.usedBytes;
          if (full) {
            index?.files?.close();
            const loaded = await loadCollections(owner, ratings);
            if (!current()) continue;
            index = loaded;
          }
          if (checkAll || changes.exclusions) {
            const excluded = await excludedDownloads(owner);
            if (!current()) continue;
            if (full) index.excluded = excluded;
            else if (excluded.size || index.excluded.size) {
              const ids = changes.verify ? index.membership.keys() : changes.ids;
              for (const id of ids) {
                if (!index.membership.has(id) || excluded.has(id) === index.excluded.has(id)) continue;
                index.files?.dirty.add(id);
                for (const row of index.membership.get(id)) changes.rebuild.add(row.section);
                if (excluded.has(id)) index.excluded.add(id);
                else index.excluded.delete(id);
              }
              if (changes.verify) index.excluded = excluded;
            }
          }
          if (checkAll || changes.ids.size) {
            collections = await updateCollections(owner, index, full ? null : collections, changes);
            if (!current()) continue;
          }
          if (includeStorageStatus) {
            // Reconciliation can queue another full read while the outbox
            // refresh checks files. Count storage only for the newer result.
            // Only the timer marks a pass, so the next one cannot defer again.
            if (changes.fromFavoritesTimer && pending?.full) continue;
            const checkStorage = checkAll || changes.storage || changes.ids.size > 0;
            if (!checkStorage) usedBytes = budget?.readProgressUsedBytes?.();
            if (checkStorage || usedBytes == null) {
              budget = await readStorageBudget(owner, { trackProgress: true });
              if (!current()) continue;
              wave = await readOfflineWaveStatus(owner, budget);
              if (!current()) continue;
              usedBytes = budget?.usedBytes;
            }
          }
          const downloadStatus = getBackgroundDownloadStatus();
          const previous = snapshot;
          snapshot = { session: owner, collections, budget, usedBytes, wave, downloadStatus };
          // An explicit storage event (e.g. replaced artwork at the same URI)
          // still needs to render when batched with a duplicate track status.
          if (previous && !changes.storage && (changes.ids.size || changes.verify) &&
              previous.collections === collections && previous.downloadStatus === downloadStatus &&
              previous.usedBytes === usedBytes && sameStatus(previous.budget, budget) &&
              sameStatus(previous.wave, wave)) continue;
          setData(snapshot);
        }
      } catch {
        if (alive && session === owner) {
          index?.files?.close();
          index = null;
          snapshot = null;
          setData(null);
        }
      } finally {
        running = false;
        if (alive && pending) void flush();
      }
    };

    const refresh = event => {
      if (!alive) return;
      const owner = getOfflineSession();
      const changedOwner = session !== owner;
      if (changedOwner) {
        cancelFavoritesTimer();
        session = owner;
        index?.files?.close();
        index = null;
        snapshot = null;
        pending = null;
        setData(prev => {
          if (!owner) return null;
          return prev?.session === owner ? prev : undefined;
        });
      }
      if (!owner) return;
      const changes = pending ?? pendingChanges();
      const id = event?.mediaKey?.trackId ?? event?.trackId;
      if (changedOwner) changes.full = true;
      else if (event?.session && !isOfflineSessionCurrent(event.session)) return;
      // The settled playback already requested file verification. Its two
      // acknowledgements carry no further collection or storage changes.
      else if (snapshot && event?.session && event.unchangedPlayback &&
          (event.type === 'interactions-drained' ||
            (event.type === 'ratings-refreshed' && event.overlay?.length === 0 && !index.ratings?.length))) return;
      // Playback writes do not edit saved collections, but files can disappear independently.
      else if (playbackOnly(event)) changes.verify = true;
      else if (event?.type === 'transfer-progress') {
        if (!includeStorageStatus) return;
      } else if (trackEvents.has(event?.type) && id != null) {
        changes.ids.add(String(id));
        if (event.type === 'download-excluded' || event.type === 'download-restored') changes.exclusions = true;
      } else if (event?.key || storageEvents.has(event?.type)) {
        if (event?.key && !storageSettings.has(event.key)) return;
        if (!includeStorageStatus && event?.type !== 'download-status' && event?.type !== 'cover') return;
        changes.storage = true;
      } else changes.full = true;
      pending = changes;
      // The outbox saves favorites before it reconciles the rating overlay.
      // Give its acknowledgements one turn to join the same full read. Never
      // postpone the deadline, an initial load or an explicit user edit.
      if (favoritesTimer != null &&
          (event?.type === 'ratings-refreshed' || event?.type === 'interactions-drained')) return;
      if (!running && snapshot && event?.session === owner && event.type === 'collection' &&
          event.kind === FAVORITES_COLLECTION.kind && event.collectionId === FAVORITES_COLLECTION.collectionId &&
          event.ratingsPending === true) {
        favoritesTimer ??= setTimeout(() => {
          favoritesTimer = null;
          changes.fromFavoritesTimer = true;
          void flush();
        }, 0);
        return;
      }
      cancelFavoritesTimer();
      void flush();
    };
    refresh();
    const unsubscribe = subscribeOfflineAvailability(refresh);
    return () => { alive = false; cancelFavoritesTimer(); unsubscribe(); index?.files?.close(); };
  }, [enabled, active, includeStorageStatus]);
  if (data && !isOfflineSessionCurrent(data.session)) return enabled ? undefined : null;
  return data;
}
