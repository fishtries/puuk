import { createTrackMoodResolver, motionIndex, rankHomeMoods, visibleMoods } from '../homeMoods';
import { genreArtwork, genrePalette } from '../../search/genreArtwork';
import { TRANSLATIONS } from '../../../shared/localization/translations';

const families = ['rock', 'jazz', 'ambient', 'pop', 'hip-hop', 'latin', 'electronic']
  .map(id => ({ id, track_count: 10 }));
const catalog = {
  families,
  styles: [
    { id: 'punk', parent_id: 'rock' },
    { id: 'indie', parent_id: 'rock' },
    { id: 'swing', parent_id: 'jazz' },
    { id: 'rap', parent_id: 'hip-hop' },
  ],
  memberships: { 1: ['punk', 'indie'], 2: ['swing'], 3: ['rap'], 4: ['swing', 'rap'] },
};
const top = (...args) => visibleMoods(rankHomeMoods(catalog, ...args)).map(item => item.id);

test('favors likes over recent listens, ignores dislikes, and limits the shelf to five', () => {
  expect(top([{ id: 1 }, { id: 3 }], {
    favorites: new Set(['2']), dislikes: new Set(['3']),
  })).toEqual(['jazz', 'rock', 'electronic', 'hip-hop', 'pop']);
});

test('one song counts once, even if repeated or tagged with multiple styles', () => {
  expect(top([{ id: 2 }, { track_id: '1' }, { id: 1 }]).slice(0, 2)).toEqual(['jazz', 'rock']);
  expect(top([{ id: 4 }, { id: 1 }])[0]).toBe('rock');
});

test('history is ordered by recency and fallback preserves original order', () => {
  expect(top([{ id: 1 }, { id: 2 }])[0]).toBe('rock');
  expect(top([{ id: 2 }, { id: 1 }])[0]).toBe('jazz');
  expect(top([])).toEqual(['electronic', 'hip-hop', 'pop', 'ambient', 'latin']);
  expect(top([{ id: 1 }], { dislikes: new Set(['1']) })).not.toContain('rock');
});

test('an active genre remains selectable unless removed from the available catalog', () => {
  const ranked = rankHomeMoods(catalog);
  expect(visibleMoods(ranked, 'rock').map(item => item.id)).toContain('rock');
  const offline = { ...catalog, families: [families[1], { id: 'rock', track_count: 0 }] };
  expect(visibleMoods(rankHomeMoods(offline), 'rock')).toEqual([families[1]]);
  expect(rankHomeMoods({ ...offline, families: [] })).toEqual([]);
  expect(rankHomeMoods(null)).toBeNull();
});

test('uses the first recognized style in catalog order, independent of the visible pills', () => {
  const resolve = createTrackMoodResolver({
    ...catalog,
    memberships: { ...catalog.memberships, 0: ['unknown', 'indie', 'swing'] },
  });
  expect(resolve({ track_id: 0 })?.family).toBe('rock');
  expect(resolve({ id: 4, genre: 'Electronic' })?.family).toBe('jazz');
  expect(resolve({ id: 3 })?.family).toBe('hip-hop');
  expect(resolve({ id: 99, genre: 'Punk' })?.family).toBe('rock');
  expect(resolve({ id: 99, genre: 'Unknown' })).toBeNull();
  expect(resolve(null)).toBeNull();
});

test('maps all twelve genre tags to shader slots before the catalog arrives', () => {
  const resolve = createTrackMoodResolver(null);
  expect(resolve({ genre: ' Hip Hop ' })?.family).toBe('hip-hop');
  expect(Object.values(motionIndex)).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
  for (const id of Object.keys(motionIndex)) expect(resolve({ genre: id })?.family).toBe(id);
});

test.each(['blues', 'classical', 'brass-military', 'children'])(
  'keeps %s distinct when sharing an existing visual palette', (id) => {
    const resolve = createTrackMoodResolver({
      families: [{ id }], styles: [{ id: 'style', parent_id: id, name_en: 'Style' }],
      memberships: { 1: ['style'] },
    });
    expect(resolve({ id: 1 })).toEqual({ family: id, style: 'Style' });
    expect(createTrackMoodResolver(null)({ aurora_family: id })).toEqual({ family: id, style: null });
    expect(motionIndex[genrePalette(id)]).toBeGreaterThan(0);
    expect(genreArtwork({ id })).toBe(genreArtwork({ kind: 'style', parent_id: id }));
    for (const language of ['ru', 'en']) {
      expect(TRANSLATIONS[language][`mood.${id}`]).toBeTruthy();
      expect(TRANSLATIONS[language][`genreMixDescription.${id}`]).toBeTruthy();
    }
  },
);

test('uses a matching localized subgenre without mixing families or echoing the genre', () => {
  const data = {
    families: [{ id: 'electronic', name_en: 'Electronic', name_ru: 'Электроника' }],
    styles: [
      { id: 'style-electronic', name_en: 'Electronic', parent_id: 'electronic' },
      { id: 'style-jungle', name_en: 'Jungle', name_ru: 'Джангл', parent_id: 'electronic' },
      { id: 'style-punk', name_en: 'Punk', parent_id: 'rock' },
    ],
    memberships: { 1: ['style-electronic', 'style-punk', 'style-jungle'] },
  };
  const resolve = createTrackMoodResolver(data, 'ru');
  expect(resolve({ id: 1 })).toEqual({ family: 'electronic', style: 'Джангл' });
  expect(resolve({ genre: 'Electronic', aurora_family: 'rock', aurora_style: 'Punk' })).toEqual({
    family: 'electronic', style: null,
  });
  expect(resolve({ aurora_family: 'electronic', aurora_style: 'Jungle' }).style).toBe('Джангл');
  expect(resolve({ aurora_family: 'hip-hop', aurora_style: 'Hip Hop' }).style).toBeNull();
  expect(resolve({ aurora_family: 'hip-hop', aurora_style: 'Cloud Rap' }).style).toBe('Cloud Rap');
  expect(resolve({ aurora_family: 'hip-hop', aurora_style: 'Punk' }).style).toBeNull();
  expect(resolve({ auto_genres: [{ name: 'Punk', confidence: 0.8 }] }).style).toBe('Punk');
});

test('uses server hints, split tags and classifier metadata without changing catalog membership', () => {
  const resolve = createTrackMoodResolver(catalog);
  expect(resolve({ id: 1, aurora_family: 'pop' })?.family).toBe('rock');
  expect(resolve({ id: 5, aurora_family: 'hip-hop' })?.family).toBe('hip-hop');
  expect(resolve({ id: 5, genre: 'Unknown; Hip-Hop/Rap', aurora_family: 'rock' })?.family).toBe('hip-hop');
  expect(resolve({ id: 5, auto_genres: [{ name: 'Punk', confidence: 0.62 }] })?.family).toBe('rock');
  expect(resolve({ id: 5, aurora_family: 'constructor' })).toBeNull();
  expect(catalog.memberships[5]).toBeUndefined();
});
