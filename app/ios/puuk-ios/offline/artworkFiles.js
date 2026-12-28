import { Directory, File } from 'expo-file-system';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { getOfflineRootUri } from './storage';

// Sessions freeze the owner. Let its references go with the session, and keep
// the first entries so repeated scans of larger libraries cannot evict them.
const referencesByOwner = new WeakMap();
const MAX_COVERS = 2048;

function coverReference(owner, trackId) {
  let refs = referencesByOwner.get(owner);
  const cached = refs?.get(trackId);
  if (cached) return cached;
  const key = bytesToHex(
    sha256(utf8ToBytes(JSON.stringify([owner.origin, owner.userId, trackId]))),
  );
  const ref = { name: `${key}.jpg` };
  if (
    Object.isFrozen(owner) &&
    typeof trackId === 'string' &&
    trackId.length <= 128
  ) {
    if (!refs) {
      refs = new Map();
      referencesByOwner.set(owner, refs);
    }
    if (refs.size < MAX_COVERS) refs.set(trackId, ref);
  }
  return ref;
}

export function offlineCoverFile(owner, trackId) {
  // A caller can move a File and thereby change its URI.
  return new File(
    getOfflineRootUri(),
    'covers',
    coverReference(owner, trackId).name,
  );
}

function readCoverUri(ref) {
  // Keep the read-only handle private. Both metadata getters consult iOS
  // again, so deletions, empty files and repairs are visible on every scan.
  const file = (ref.reader ??= new File(
    getOfflineRootUri(),
    'covers',
    ref.name,
  ));
  return file.exists && file.size > 0 ? file.uri : null;
}

export function availableCoverUri(owner, trackId) {
  return readCoverUri(coverReference(owner, trackId));
}

// The repair pass needs only a yes/no answer. Keep the UI's URI lookup and
// the final pre-write check separate. Never cache a positive result.
export function createCoverCheck() {
  const { requireOptionalNativeModule } = require('expo');
  const native = requireOptionalNativeModule('PuukBackgroundDownloads');
  return (owner, trackId) => {
    const ref = coverReference(owner, trackId);
    try {
      if (native?.hasOfflineCover?.(ref.name) === true) return true;
    } catch {
      // An inconclusive native read must not trigger a redundant download.
    }
    return Boolean(readCoverUri(ref));
  };
}

export function prepareOfflineCovers() {
  new Directory(getOfflineRootUri(), 'covers').create({
    intermediates: true,
    idempotent: true,
  });
}
