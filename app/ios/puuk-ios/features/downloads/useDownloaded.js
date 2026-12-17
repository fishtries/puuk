import { useEffect, useState } from 'react';
import { SERVER_URL } from '../../shared/api/api';
import { normalizeTrack } from '../../shared/domain/trackAdapter';
import { getBackgroundDownloadStatus } from '../../offline/downloads/runtime';
import { overlayFavorites } from '../../offline/collections/runtime';
import { getRatingOverlay } from '../../offline/outbox/runtime';
import {
  excludedDownloads,
  FAVORITES_COLLECTION,
  getOfflineSession,
  isOfflineSessionCurrent,
  readCollection,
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

async function loadCollections(session) {
  const keys = await listSavedCollections(session);
  const snapshots = await Promise.all([
    FAVORITES_COLLECTION, ...keys.filter(key => key.kind !== 'favorites'),
  ].map(async key => {
    const snapshot = await readCollection(session, key);
    if (!snapshot) return null;
    const tracks = key.kind === 'favorites'
      ? overlayFavorites(snapshot.tracks, await getRatingOverlay(session))
      : snapshot.tracks;
    return {
      ...snapshot,
      key,
      tracks: tracks.map(track => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean),
    };
  }));
  const items = snapshots.filter(Boolean);
  const membership = new Map();
  for (const [index, item] of items.entries()) {
    for (const track of item.tracks) {
      const id = trackId(track);
      if (!membership.has(id)) membership.set(id, new Set());
      membership.get(id).add(index);
    }
  }
  return { items, membership, states: new Map() };
}

function collectionWithProgress(item, { states, excluded }) {
  const tracks = item.tracks.filter(track => !excluded.has(trackId(track)));
  const progress = tracks.map(track => states.get(trackId(track)));
  const ready = progress.reduce((count, entry) => count + Number(entry.state === 'ready'), 0);
  return { ...item, tracks, progress: { ready, total: tracks.length, tracks: progress } };
}

async function updateCollections(session, index, previous, changedIds) {
  const ids = previous ? changedIds : index.membership.keys();
  const visible = [...ids].filter(id => index.membership.has(id) && !index.excluded.has(id));
  if (visible.length) {
    const progress = await collectionProgress(session, visible);
    if (!isOfflineSessionCurrent(session)) return [];
    for (const entry of progress.tracks) index.states.set(entry.trackId, entry);
  }
  if (!previous) return index.items.map(item => collectionWithProgress(item, index));

  const affected = new Set();
  for (const id of changedIds) {
    for (const position of index.membership.get(id) || []) affected.add(position);
  }
  if (!affected.size) return previous;
  const collections = previous.slice();
  for (const position of affected) {
    collections[position] = collectionWithProgress(index.items[position], index);
  }
  return collections;
}

function pendingChanges() {
  return { full: false, storage: false, exclusions: false, ids: new Set() };
}

export default function useDownloaded(enabled = true, { includeStorageStatus = true } = {}) {
  // undefined while opening, null once we know the library is unavailable.
  const [data, setData] = useState(undefined);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    let running = false;
    let pending = null;
    let session;
    let index = null;
    let snapshot = null;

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
          const full = changes.full || !snapshot;
          let collections = snapshot?.collections;
          let budget = snapshot?.budget ?? null;
          let wave = snapshot?.wave ?? null;
          let usedBytes = snapshot?.usedBytes;
          if (full) {
            const loaded = await loadCollections(owner);
            if (!current()) continue;
            index = loaded;
          }
          if (full || changes.exclusions) {
            const excluded = await excludedDownloads(owner);
            if (!current()) continue;
            if (full) index.excluded = excluded;
            else {
              for (const id of changes.ids) {
                if (excluded.has(id)) index.excluded.add(id);
                else index.excluded.delete(id);
              }
            }
          }
          if (full || changes.ids.size) {
            collections = await updateCollections(owner, index, full ? null : collections, changes.ids);
            if (!current()) continue;
          }
          if (includeStorageStatus) {
            if (!full && !changes.storage) usedBytes = budget?.readProgressUsedBytes?.();
            if (full || changes.storage || usedBytes == null) {
              budget = await readStorageBudget(owner, { trackProgress: true });
              if (!current()) continue;
              wave = await readOfflineWaveStatus(owner, budget);
              if (!current()) continue;
              usedBytes = budget?.usedBytes;
            }
          }
          const downloadStatus = getBackgroundDownloadStatus();
          if (changes.ids.size && snapshot?.collections === collections && !includeStorageStatus &&
              downloadStatus === snapshot.downloadStatus) continue;
          snapshot = { session: owner, collections, budget, usedBytes, wave, downloadStatus };
          setData(snapshot);
        }
      } catch {
        if (alive && session === owner) {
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
        session = owner;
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
      else if (event?.type === 'transfer-progress') {
        if (!includeStorageStatus) return;
      } else if (trackEvents.has(event?.type) && id != null) {
        changes.ids.add(String(id));
        changes.storage = true;
        if (event.type === 'download-excluded' || event.type === 'download-restored') changes.exclusions = true;
      } else if (event?.key || storageEvents.has(event?.type)) {
        if (event?.key && !storageSettings.has(event.key)) return;
        if (!includeStorageStatus && event?.type !== 'download-status' && event?.type !== 'cover') return;
        changes.storage = true;
      } else changes.full = true;
      pending = changes;
      void flush();
    };
    refresh();
    const unsubscribe = subscribeOfflineAvailability(refresh);
    return () => { alive = false; unsubscribe(); };
  }, [enabled, includeStorageStatus]);
  if (data && !isOfflineSessionCurrent(data.session)) return enabled ? undefined : null;
  return data;
}
