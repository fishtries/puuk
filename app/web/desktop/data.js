import { all, genres, lists, tracks } from '../preview/catalog';
import latin from '../../ios/puuk-ios/assets/curated/latin.jpg';
import cloud from '../../ios/puuk-ios/assets/curated/cloud-rap.jpg';
import techno from '../../ios/puuk-ios/assets/curated/techno.jpg';
import trap from '../../ios/puuk-ios/assets/curated/trap.jpg';
import breaks from '../../ios/puuk-ios/assets/curated/breakbeat.jpg';
import favorites from '../../ios/puuk-ios/assets/favorites-cover.jpg';
import water from '../../ios/puuk-ios/assets/curated/liquid-dnb.jpg';
import jazz from '../../ios/puuk-ios/assets/curated/jazz.jpg';
import folk from '../../ios/puuk-ios/assets/curated/folk-country.jpg';
import rnb from '../../ios/puuk-ios/assets/curated/rnb-soul.jpg';
import reggae from '../../ios/puuk-ios/assets/curated/reggae.jpg';
import soundtracks from '../../ios/puuk-ios/assets/curated/soundtracks.jpg';
import disco from '../../ios/puuk-ios/assets/curated/funk-disco.jpg';

const portraits = import.meta.glob('../../ios/puuk-ios/assets/genre-mixes/*.png', {
  eager: true,
  import: 'default',
});
const stills = import.meta.glob(
  '../../ios/puuk-ios/assets/your-mix/{electronic,hiphop,pop,ambient,latin,your}-still.jpg',
  { eager: true, import: 'default' },
);
function still(key) {
  return stills['../../ios/puuk-ios/assets/your-mix/' + key + '-still.jpg'];
}

export const personal = { key: 'your', name: 'your mix', ids: all, still: still('your') };
const families = [
  [genres[0], 'electronic', 'Electronic', '#ff749c'],
  [genres[1], 'hip-hop', 'Hip-Hop', '#ff995c'],
  [genres[2], 'pop', 'Pop', '#c794ff'],
  [genres[3], 'ambient', 'Ambient', '#54faff'],
  [['Латино', latin, [5, 2, 1, 0]], 'latin', 'Latin', '#ffce67'],
  [genres[4], 'rock'],
  [['Джаз', jazz, [1, 5, 4]], 'jazz'],
  [['R&B и соул', rnb, [7, 2, 0]], 'rnb-soul'],
  [['Фанк и диско', disco, [6, 2, 5]], 'funk-disco'],
  [['Регги', reggae, [2, 5, 1]], 'reggae'],
  [['Фолк', folk, [1, 8, 7]], 'folk-country'],
  [['Саундтреки', soundtracks, [4, 3, 7, 8]], 'soundtracks'],
];
export const moods = families.map(([[name, image, ids], key, label, color]) => ({
  key,
  name,
  label,
  image,
  ids,
  color,
  still: still(key.replace('-', '')),
  portrait: portraits['../../ios/puuk-ios/assets/genre-mixes/' + key + '.png'],
}));

const curated = [
  moods[0],
  moods[1],
  { key: 'breaks', name: 'Брейкбит', image: breaks, ids: [6, 4, 3, 0] },
  moods[2],
  moods[3],
  { key: 'cloud', name: 'Клауд-рэп', image: cloud, ids: [8, 0, 1, 5] },
  { key: 'trap', name: 'Трэп', image: trap, ids: [5, 8, 4] },
  moods[5],
  { key: 'techno', name: 'Техно', image: techno, ids: [3, 4, 6, 8] },
  moods[4],
  ...moods.slice(6),
];
export const mixes = curated.map(({ key, name, image, ids }) => ({
  key: 'mix-' + key,
  name: 'микс · ' + name.toLowerCase(),
  image,
  ids,
  type: 'персональный микс',
  subtitle: [...new Set(ids.flatMap((id) => tracks[id].artist.split(', ')))].slice(0, 2).join(', '),
}));
export const archive = [5, 6, 4, 7, 8, 3, 0, 1];
export const initialLists = lists.map(([name, ids], i) => ({
  key: 'list-' + i,
  name,
  ids,
  image: [techno, water, trap][i],
  type: 'плейлист',
}));
export const historyList = { key: 'history', name: 'история прослушивания' };
export const likedList = { key: 'likes', name: 'избранное', image: favorites };
export const albums = tracks.map(({ id, title, artist }) => ({
  key: 'album-' + id,
  name: title,
  artist,
  ids: [id],
  type: 'сингл',
}));

export const artistsOf = (id) => tracks[id].artist.split(', ');
export function artistPage(name) {
  return {
    key: 'artist-' + name,
    name,
    type: 'исполнитель',
    ids: all.filter((id) => artistsOf(id).includes(name)),
  };
}
export function countLabel(n) {
  if (n % 100 >= 11 && n % 100 <= 14) return n + ' треков';
  const digit = n % 10;
  return n + ' ' + (digit === 1 ? 'трек' : digit >= 2 && digit <= 4 ? 'трека' : 'треков');
}

export function clock(s) {
  return Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');
}
