import { isOfflineSessionCurrent } from './session';
import { offlineFile } from './storage';

// Each open album/playlist owns its file list. Some writes change which
// version is playable without publishing a new file or emitting a track event.
const watchers = new Set();

export function watchPlayableFiles(session, ids, dirty = new Set()) {
  const rows = new Map();
  let active = true;
  const current = () => active && isOfflineSessionCurrent(session);
  const invalidate = id => {
    if (ids.has(id) && current()) dirty.add(id);
  };
  watchers.add(invalidate);
  return {
    rows,
    dirty,
    current,
    close() {
      active = false;
      watchers.delete(invalidate);
      rows.clear();
      dirty.clear();
    },
  };
}

export function notePlayableChange(id) {
  for (const invalidate of watchers) invalidate(String(id));
}

export const MEDIA_BATCH_SIZE = 256;
export function mediaFileChecker() {
  const { requireOptionalNativeModule } = require('expo');
  const native = requireOptionalNativeModule('PuukBackgroundDownloads');
  if (!native?.mediaMismatches) return null;
  return batch => mismatches(native, batch);
}

// A native check only identifies candidates. The index must look the row up
// again before acting on a missing path, since a new version may now own it.
async function mismatches(native, batch) {
  try {
    const indices = await native.mediaMismatches(
      batch.map(row => row.path), batch.map(row => row.bytes),
    );
    if (Array.isArray(indices) && indices.every(i => Number.isInteger(i) && i >= 0 && i < batch.length))
      return indices.map(i => batch[i]);
  } catch {
    // Failed native reads fall back to the original Expo checks.
  }
  return null;
}

export async function recheckPlayableFiles(files, changed) {
  if (!files.rows.size) return;
  const verify = mediaFileChecker();
  const batch = [];
  let checkedOnJS = 0;
  async function check() {
    const invalid = verify && await verify(batch);
    if (invalid) {
      for (const row of invalid) changed.add(row.track_id);
    } else {
      if (!files.current()) return;
      for (const row of batch) {
        if (checkedOnJS === 32) {
          await new Promise(resolve => setTimeout(resolve, 0));
          if (!files.current()) return;
          checkedOnJS = 0;
        }
        const file = offlineFile(row.path);
        if (!file.exists || file.size !== row.bytes) changed.add(row.track_id);
        checkedOnJS++;
      }
    }
    batch.length = 0;
  }
  for (const row of files.rows.values()) {
    if (changed.has(row.track_id)) continue;
    batch.push(row);
    if (batch.length === MEDIA_BATCH_SIZE) {
      await check();
      if (!files.current()) return;
    }
  }
  if (batch.length) await check();
  // The subsequent SQLite read verifies up to 32 changed files on JS too.
  if (checkedOnJS && checkedOnJS + changed.size > 32) {
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}
