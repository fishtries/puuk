import type { Genre } from '../../api/genreMixes';
import { getCoverUrl } from '../../api/tracks';
import type { PersonalizedPlaylistSection } from '../../types/recommendations';
import type { CatalogItem } from '../catalog/catalogItems';
import { pluralTracksCount } from './islands/genrePlaylistUtils';

const portraits = import.meta.glob<string>('../../../../ios/puuk-ios/assets/genre-mixes/*.png', {
  eager: true,
  import: 'default',
});
const covers = import.meta.glob<string>('../../../../ios/puuk-ios/assets/curated/*.jpg', {
  eager: true,
  import: 'default',
});
const stills = import.meta.glob<string>(
  '../../../../ios/puuk-ios/assets/{your-mix,genre-mixes}/*-still.jpg',
  {
    eager: true,
    import: 'default',
  },
);

const assets = '../../../../ios/puuk-ios/assets';

// iOS genreArtwork shares artwork between families without merging their queues.
const sharedPalettes = new Map([
  ['blues', 'jazz'],
  ['classical', 'soundtracks'],
  ['brass-military', 'funk-disco'],
  ['children', 'pop'],
]);

function paletteId(genre: Genre): string {
  if (genre.kind === 'style') {
    if (genre.id === 'dream-pop') return 'pop';
    if (genre.id === 'indie-rock') return 'folk-country';
  }
  const family = genre.parent_id ?? genre.id;
  return sharedPalettes.get(family) ?? family;
}

export function genrePortrait(genre: Genre): string | undefined {
  return portraits[`${assets}/genre-mixes/${paletteId(genre)}.png`];
}

function cover(id: string): string | undefined {
  return covers[`${assets}/curated/${id}.jpg`];
}

function genreCover(genre: Genre) {
  return cover(genre.id) ?? cover(paletteId(genre));
}

export function genreItem(genre: Genre): CatalogItem {
  return {
    kind: 'genre',
    genre,
    key: `genre:${genre.kind}:${genre.id}`,
    name: 'микс · ' + genre.name_ru.toLowerCase(),
    subtitle: pluralTracksCount(genre.track_count) + ' в каталоге',
    image: genreCover(genre),
  };
}

// Shader slot numbers mirror iOS homeMoods.motionIndex, regardless of display order.
const palettes = new Map([
  ['electronic', { slot: 1, tint: '#ff749c' }],
  ['hip-hop', { slot: 2, tint: '#ff995c' }],
  ['pop', { slot: 3, tint: '#c794ff' }],
  ['latin', { slot: 4, tint: '#ffce67' }],
  ['ambient', { slot: 5, tint: '#54faff' }],
  ['rock', { slot: 6, tint: '#a8bbd3' }],
  ['folk-country', { slot: 7, tint: '#b9c698' }],
  ['funk-disco', { slot: 8, tint: '#89d3e5' }],
  ['rnb-soul', { slot: 9, tint: '#f3a18a' }],
  ['jazz', { slot: 10, tint: '#e4ba93' }],
  ['reggae', { slot: 11, tint: '#d995c6' }],
  ['soundtracks', { slot: 12, tint: '#cbdc8e' }],
]);
const defaults = ['electronic', 'hip-hop', 'pop', 'ambient', 'latin'];
const moodOrder = new Map(defaults.map((id, index) => [id, index]));
export const personalStill = stills[`${assets}/your-mix/your-still.jpg`];

export function availableMoods(families: Genre[]) {
  return families
    .filter((genre) => genre.track_count > 0 && palettes.has(paletteId(genre)))
    .sort((a, b) => (moodOrder.get(a.id) ?? defaults.length) - (moodOrder.get(b.id) ?? defaults.length))
    .slice(0, defaults.length)
    .map((genre) => {
      const palette = paletteId(genre);
      const still =
        stills[`${assets}/your-mix/${palette.replace('-', '')}-still.jpg`] ??
        stills[`${assets}/genre-mixes/${palette}-still.jpg`];
      return {
        ...palettes.get(palette),
        id: genre.id,
        genre,
        portrait: genrePortrait(genre),
        still,
        item: genreItem(genre),
      };
    });
}

// The three ranked playlists already contain their exact tracks. Further
// genre mixes are resolved on demand without fetching every genre's page.
export function discoverMixes(sections: PersonalizedPlaylistSection[], families: Genre[], styles: Genre[]) {
  const genres = [...families, ...styles];
  const result: CatalogItem[] = [];
  const seen = new Set<string>();
  const usedCovers = new Set<string>();
  for (const section of sections) {
    if (!section.tracks.length) continue;
    const label = section.genre.trim().toLowerCase();
    const genre = genres.find((g) =>
      [g.id, g.name_en, g.name_ru, ...(g.aliases ?? [])].some((name) => name.toLowerCase() === label),
    );
    const id = genre?.id ?? label.replace(/[^a-z0-9]+/g, '-');
    const image = genre ? genreCover(genre) : cover(id);
    const artists = [...new Set(section.tracks.map((track) => track.artist))];
    result.push({
      key: 'mix:' + section.id,
      kind: 'mix',
      name: 'микс · ' + (genre?.name_ru.toLowerCase() ?? label),
      subtitle: artists.slice(0, 2).join(', '),
      image: image && !usedCovers.has(image) ? image : undefined,
      coverUrl: getCoverUrl(section.tracks[0]),
      tracks: section.tracks,
    });
    seen.add(id);
    if (image) usedCovers.add(image);
  }
  for (const genre of genres) {
    const image = genreCover(genre);
    if (!genre.track_count || !image || seen.has(genre.id) || usedCovers.has(image)) continue;
    result.push(genreItem(genre));
    usedCovers.add(image);
  }
  return result;
}
