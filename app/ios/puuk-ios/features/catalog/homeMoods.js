import { getTrackId } from '../../shared/domain/trackAdapter';
import { sharedPalettes } from '../search/genreArtwork';

export const defaultMoods = [
  'electronic',
  'hip-hop',
  'pop',
  'ambient',
  'latin',
];
const limit = defaultMoods.length;
const defaultMoodOrder = new Map(defaultMoods.map((id, i) => [id, i]));

// Shader slots stay fixed even when the personalized shelf changes order.
export const motionIndex = {
  electronic: 1,
  'hip-hop': 2,
  pop: 3,
  latin: 4,
  ambient: 5,
  rock: 6,
  'folk-country': 7,
  'funk-disco': 8,
  'rnb-soul': 9,
  jazz: 10,
  reggae: 11,
  soundtracks: 12,
};

const genreKey = name => typeof name === 'string'
  ? name.trim().toLowerCase().replace(/[\s_-]+/g, '-')
  : '';

export function genreLabel(item, language) {
  return (language === 'ru' && item.name_ru) || item.name_en || item.name_ru;
}

// Build the lookup once per catalog. Queue entries often have only a track ID.
export function createTrackMoodResolver(catalog, language = 'en') {
  const ids = [...Object.keys(motionIndex), ...sharedPalettes.keys()];
  const families = new Map(ids.map(family => [family, { family, style: null }]));
  const names = new Map(families);
  for (const item of [...(catalog?.families ?? []), ...(catalog?.styles ?? [])]) {
    const base = families.get(item.parent_id) ?? families.get(item.id);
    if (!base) continue;
    const label = genreLabel(item, language);
    const isStyle = item.parent_id && label && names.get(genreKey(item.name_en)) !== base;
    const info = isStyle ? { family: base.family, style: label } : base;
    for (const name of [item.id, item.name_en, item.name_ru, ...(item.aliases ?? [])]) {
      if (name) names.set(genreKey(name), info);
    }
  }
  return track => {
    const id = getTrackId(track);
    const styles = id == null ? null : catalog?.memberships?.[id];
    // Keep the first known family, then take the first more specific tag
    // within it. Never show a style from another genre over this surface.
    let primary = null;
    function consider(info) {
      if (info && (!primary || (primary.family === info.family && !primary.style))) primary = info;
    }
    for (const style of styles ?? []) {
      consider(names.get(genreKey(style)));
      if (primary?.style) return primary;
    }
    const tag = track?.genre;
    if (typeof tag === 'string') {
      for (const name of [tag, ...tag.split(/[;,/]/)]) {
        consider(names.get(genreKey(name)));
        if (primary?.style) return primary;
      }
    }
    const base = families.get(track?.aurora_family);
    if (base) {
      const style = typeof track.aurora_style === 'string' ? track.aurora_style.trim() : '';
      const known = names.get(genreKey(style));
      consider(base);
      if (style && !known) consider({ family: base.family, style });
      if (known?.family === base.family) consider(known);
    }
    if (Array.isArray(track?.auto_genres)) {
      for (const item of track.auto_genres) {
        if (item?.confidence > 0) consider(names.get(genreKey(item.name)));
      }
    }
    return primary;
  };
}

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
