import { Alert } from 'react-native';
import { authFetch } from './api';
import { getTrackId } from '../domain/trackAdapter';

const REVIEW_STATUS_KEYS = {
  queued: 'reviewQueued',
  running: 'reviewRunning',
  confirmed: 'reviewConfirmed',
  mismatch: 'reviewMismatch',
  changed: 'reviewChanged',
};

export function submitRecordingReview(track, translate) {
  const trackId = getTrackId(track);
  if (trackId === null || !track?.audio_revision) return;
  return authFetch(`/api/tracks/${encodeURIComponent(String(trackId))}/recording-review`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ revision: track.audio_revision }),
  })
    .then(async (response) => {
      if (!response.ok) throw new Error('Recording review unavailable');
      const { status } = await response.json();
      Alert.alert(translate(REVIEW_STATUS_KEYS[status] || 'reviewReferenceMissing'));
    })
    .catch(() => Alert.alert(translate('reviewSubmitFailed')));
}
