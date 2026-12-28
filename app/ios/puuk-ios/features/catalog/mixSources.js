import { authFetch } from '../../shared/api/api';
import { getArtist, getArtists } from '../../shared/api/artists';
import { fetchPersonalizedRecommendations } from '../../shared/api/recommendations';
import { getTrackId } from '../../shared/domain/trackAdapter';

// /history returns distinct tracks. Never infer novelty from a truncated
// response or the 100 most recent tracks cached for the home screen.
const historyLimit = 2001;

export async function discoveries(sources, signal) {
  const [response, sections] = await Promise.all([
    authFetch('/api/history?limit=' + historyLimit, { signal }),
    sources.sections ??
      fetchPersonalizedRecommendations({ signal }).then(
        (data) => data.sections,
      ),
  ]);
  if (!response.ok) throw new Error('History unavailable');
  const history = await response.json();
  if (
    !Array.isArray(history) ||
    history.length >= historyLimit ||
    history.some((t) => getTrackId(t) == null)
  )
    return null;
  const seen = new Set(
    [
      ...history,
      ...sources.history,
      ...sources.favorites,
      ...sources.vault,
      sources.current,
    ].map((t) => String(getTrackId(t))),
  );
  return sections
    .flatMap((section) => section.tracks ?? [])
    .filter((track) => {
      const id = getTrackId(track);
      if (
        id == null ||
        seen.has(String(id)) ||
        track.is_liked ||
        track.is_disliked ||
        sources.ratings?.favorites?.has(String(id)) ||
        sources.ratings?.dislikes?.has(String(id))
      )
        return false;
      seen.add(String(id));
      return true;
    });
}

function isVacations(name) {
  return typeof name === 'string' && name.trim().toLowerCase() === 'vacations';
}

export async function vacationsSeed(sources, signal) {
  const usable = (track) => {
    const id = getTrackId(track);
    return (
      id != null &&
      !track.is_disliked &&
      !sources.ratings?.dislikes?.has(String(id))
    );
  };
  const local = [
    ...sources.favorites,
    ...sources.history,
    ...sources.vault,
    ...(sources.sections ?? []).flatMap((s) => s.tracks ?? []),
  ].find(
    (track) =>
      usable(track) &&
      (track.artists?.length
        ? track.artists.some((a) => isVacations(a.name))
        : isVacations(track.artist)),
  );
  if (local) return local;
  const artists = await getArtists('Vacations', { signal });
  const match = artists.find((a) => a.id && isVacations(a.name));
  if (!match || signal.aborted) return null;
  const detail = await getArtist(match.id, { signal });
  if (!isVacations(detail.artist?.name)) return null;
  return detail.popular_tracks.find(usable);
}
