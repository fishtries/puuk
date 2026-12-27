// Large strings are expensive to bridge through Swift. Keep the database
// representation as TEXT with CAST(? AS TEXT) at every call site. Only pass
// complete JSON documents so embedded NULs and lone surrogates are escaped.
export function bindJson(text) {
  if (text.length < 32 * 1024 || typeof globalThis.TextEncoder !== 'function')
    return text;
  return new globalThis.TextEncoder().encode(text);
}

// The favorites overlay can return the same entries in a new array.
function sameTracks(tracks, snapshot) {
  if (tracks === snapshot) return true;
  if (tracks.length !== snapshot.length) return false;
  for (let i = 0; i < tracks.length; i++) {
    if (tracks[i] == null || tracks[i] !== snapshot[i]) return false;
  }
  return true;
}

// Serialize each DTO once before entering the synchronous transaction. The
// snapshot preserves every occurrence, while the final occurrence supplies
// the metadata for a track's reason without changing its scheduling order.
export async function prepareCollection(
  tracks,
  snapshotTracks,
  { normalize, current, selected = true, writeSnapshot = true },
) {
  const shared = sameTracks(tracks, snapshotTracks);
  const byId = new Map();
  const snapshot = [];
  let plainIds = true;
  const total = tracks.length + (shared ? 0 : snapshotTracks.length);
  let started = Date.now();
  for (let i = 0; i < total; i++) {
    if (i && i % 256 === 0 && (i % 1024 === 0 || Date.now() - started >= 4)) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (!current()) return null;
      started = Date.now();
    }
    const inCollection = i < tracks.length;
    const track = normalize(
      inCollection ? tracks[i] : snapshotTracks[i - tracks.length],
    );
    if (!track) return null;
    const inSnapshot = writeSnapshot && (shared || !inCollection);
    const json =
      inSnapshot || (selected && inCollection) ? JSON.stringify(track) : null;
    if (inSnapshot) snapshot.push(json);
    if (inCollection) {
      // SQLite can project these keys without any JSON number conversions.
      plainIds &&=
        typeof track.id === 'string' && /^[a-zA-Z0-9._-]+$/.test(track.id);
      byId.set(String(track.id), json);
    }
  }
  const text = writeSnapshot ? `[${snapshot.join(',')}]` : null;
  if (total >= 256) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!current()) return null;
  }
  return {
    byId,
    snapshot: text,
    uniqueSnapshot:
      writeSnapshot && shared && plainIds && byId.size === tracks.length,
  };
}
