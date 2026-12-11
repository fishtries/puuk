import { rankHomeMoods, visibleMoods } from '../homeMoods';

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
