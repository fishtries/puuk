import { getTrackId } from '../../shared/domain/trackAdapter';

export const defaultMoods = [
  'electronic',
  'hip-hop',
  'pop',
  'ambient',
  'latin',
];
const limit = defaultMoods.length;
const defaultMoodOrder = new Map(defaultMoods.map((id, i) => [id, i]));

// History here is the chronological response, before the recently listened
// shelf diversifies artists and limits the number of displayed tracks.
export function rankHomeMoods(catalog, history = [], ratings = {}) {
  if (!catalog) return null;
  const { favorites, dislikes } = ratings;
  const families = catalog.families.filter(
    (family) => family.track_count !== 0,
  );
  const scores = new Map(families.map((family) => [family.id, 0]));
  const parents = new Map(
    catalog.styles.map((style) => [style.id, style.parent_id]),
  );
  const liked = new Set(favorites);
  const seen = new Set();

  function add(id, points) {
    if (dislikes?.has(id)) return;
    const styles = catalog.memberships[id];
    if (!styles || styles.length === 0) return;
    if (styles.length === 1) {
      const parent = parents.get(styles[0]);
      if (scores.has(parent)) {
        scores.set(parent, scores.get(parent) + points);
      }
      return;
    }
    const genres = new Set();
    for (let i = 0; i < styles.length; i++) {
      const parent = parents.get(styles[i]);
      if (scores.has(parent)) genres.add(parent);
    }
    if (genres.size === 0) return;
    const share = points / genres.size;
    // Multiple style tags on the same recording share one vote.
    for (const genre of genres) {
      scores.set(genre, scores.get(genre) + share);
    }
  }

  for (let position = 0; position < history.length; position++) {
    const track = history[position];
    const raw = getTrackId(track);
    if (raw == null) continue;
    const id = String(raw);
    if (!favorites && track.is_liked) liked.add(id);
    if (seen.has(id)) continue;
    seen.add(id);
    add(id, 2 ** (-position / 25));
  }
  for (const id of liked) add(String(id), 3);

  // On a cold start retain the familiar order, filling missing genres
  // from the available catalog (also works with a downloads-only catalog).
  return families.sort(
    (a, b) =>
      scores.get(b.id) - scores.get(a.id) ||
      (defaultMoodOrder.get(a.id) ?? limit) -
        (defaultMoodOrder.get(b.id) ?? limit),
  );
}

export function visibleMoods(ranked, selectedId) {
  const visible = ranked.slice(0, limit);
  if (selectedId && !visible.some((item) => item.id === selectedId)) {
    const selected = ranked.find((item) => item.id === selectedId);
    if (selected) visible[limit - 1] = selected;
  }
  return visible;
}
