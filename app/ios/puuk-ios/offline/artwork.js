import { authFetch } from '../shared/api/api';
import { boundedMediaOperation } from '../shared/api/media';
import { readMediaKey } from './index';
import {
  getOfflineSession,
  notifyOfflineIndex,
  ownerKey,
} from './session';
import { withStorageAdmission } from './budget';
import { startMediaSync } from './mediaSync';
import { availableCoverUri, createCoverCheck, offlineCoverFile, prepareOfflineCovers } from './artworkFiles';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_COVER_BYTES = 512 * 1024;

export function getOfflineCoverUri(uri) {
  const session = getOfflineSession();
  if (!session || typeof uri !== 'string') return null;
  try {
    const url = new URL(uri, session.owner.origin);
    const trackId = url.pathname.split('/').pop();
    if (
      url.origin === session.owner.origin &&
      url.pathname === `/api/cover/${trackId}` &&
      uuid.test(trackId)
    )
      return availableCoverUri(session.owner, trackId);
  } catch {
    /* An invalid source cannot identify local artwork. */
  }
  return null;
}

async function saveArtwork(session, { trackId, contentVersion }, { signal }, hasCover) {
  if (!uuid.test(trackId)) return;
  if (hasCover(session.owner, trackId)) return;
  const bytes = await boundedMediaOperation(
    async requestSignal => {
      const response = await authFetch(`/api/cover/${trackId}?size=512`, {
        signal: requestSignal,
        retry: 0,
        timeout: 4000,
        cache: 'no-store',
        headers: { Accept: 'image/jpeg' },
      });
      const header = response.headers.get('content-length');
      const length = Number(header);
      if (!response.ok || response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'image/jpeg' ||
          (header != null && (!Number.isSafeInteger(length) || length < 1 || length > MAX_COVER_BYTES))) {
        return null;
      }
      const body = new Uint8Array(await response.arrayBuffer());
      if (body.byteLength > MAX_COVER_BYTES || (header != null && body.byteLength !== length) ||
          body[0] !== 0xff || body[1] !== 0xd8 || body[body.length - 2] !== 0xff || body[body.length - 1] !== 0xd9) return null;
      return body;
    },
    { signal, timeout: 4000 },
  );
  if (!bytes) return { state: 'unknown' };
  if (signal.aborted || !(await readMediaKey(session, trackId, contentVersion))) return;
  const file = offlineCoverFile(session.owner, trackId);
  await withStorageAdmission(
    session,
    bytes.byteLength,
    () => {
      prepareOfflineCovers();
      // Keep the owner check and the write in the same JS turn as deletion.
      file.writeSync(bytes);
      notifyOfflineIndex({ type: 'cover', session, trackId });
      return true;
    },
    {
      reclaim: false,
      eligible: db => {
        if (signal.aborted || (file.exists && file.size > 0) ||
            !db.getFirstSync(
              'SELECT 1 FROM media WHERE owner=? AND track_id=? AND version=?',
              ownerKey(session.owner), trackId, contentVersion,
            )) return false;
        const hasJournal = db.getFirstSync(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='media_cleanup'",
        );
        return !hasJournal || !db.getFirstSync(
          'SELECT 1 FROM media_cleanup WHERE path=?', `covers/${file.name}`,
        );
      },
    },
  );
}

export function startOfflineArtwork() {
  const hasCover = createCoverCheck();
  return startMediaSync((session, key, options) => saveArtwork(session, key, options, hasCover));
}
