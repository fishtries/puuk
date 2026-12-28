import {
  getSelectableArtists,
  normalizeCredits,
} from '../../shared/domain/artistCredits';
import { getTrackId } from '../../shared/domain/trackAdapter';

// Use actual primary credits and independent tracks. Repeated entries for a
// single song (or an artist name without an ID) cannot invent a new direction.
export function personalArtist(favorites, history, dislikes) {
  const scores = new Map();
  const seen = new Set();
  function consider(track, weight) {
    const id = getTrackId(track);
    if (
      id == null ||
      seen.has(String(id)) ||
      dislikes?.has(String(id)) ||
      track.is_disliked ||
      track.audio_unavailable
    )
      return;
    const [credit] = getSelectableArtists({
      artists: normalizeCredits(track.artists, track.artist_id, track.artist),
    });
    if (!credit || /^unknown( artist)?$/i.test(credit.name.trim())) return;
    seen.add(String(id));
    const { id: artistId, name } = credit;
    const entry = scores.get(artistId) ?? {
      id: artistId,
      name: name.trim(),
      score: 0,
    };
    entry.score += weight;
    scores.set(artistId, entry);
  }
  for (const track of favorites ?? []) consider(track, 2);
  for (const track of history ?? []) consider(track, 1);
  let best = null;
  for (const entry of scores.values()) {
    if (!best || entry.score > best.score) best = entry;
  }
  return best && { id: best.id, name: best.name };
}
