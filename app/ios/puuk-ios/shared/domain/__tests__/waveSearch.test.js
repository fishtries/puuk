import { WaveSearch } from '../waveSearch';

test('a search spans restarts and Next, ending on the first uninterrupted run of three', () => {
  const search = new WaveSearch();
  let current;
  const advance = (trackId, opening = false) => {
    const episode = { context: 'wave', trackId };
    search.select(current, episode, opening);
    current = episode;
    search.heard(current);
    search.heard(current);
  };
  const finish = () => {
    search.finish(current);
    current.finished = 'finish';
  };

  advance('a', true);
  const initial = current.waveSearchId;
  advance('b', true);
  finish();
  advance('c');
  finish();
  advance('d'); // skipped
  advance('e');
  finish();
  expect(search.probes).toEqual(['a', 'b']);
  advance('f');
  finish();
  advance('g');
  finish();
  expect(current.waveSearchId).toBe(initial);
  expect(search.probes).toEqual([]);
  advance('a', true);
  expect(current.waveSearchId).not.toBe(initial);
  expect(search.probes).toEqual(['a']);
  search.select(current, { context: 'manual' }, false);
  expect(search.probes).toEqual([]);
});

test('late or stale previews cannot replace a different selection', async () => {
  const search = new WaveSearch();
  const first = { context: 'wave', trackId: 'a' };
  search.select(null, first, true);
  let release;
  let signal;
  search.heard(first, (_, abort) => {
    signal = abort;
    return new Promise(resolve => { release = resolve; });
  });
  const second = { context: 'wave', trackId: 'b' };
  search.select(first, second, true);
  expect(signal.aborted).toBe(true);
  release([{ id: 'late' }]);
  await Promise.resolve();
  expect(search.takePreview('a')).toBeNull();
  search.heard(second, async () => [{ id: 'stale' }]);
  await Promise.resolve();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31000);
  try {
    expect(search.takePreview('b')).toBeNull();
    expect(search.probes).toEqual(['a', 'b']);
  } finally {
    clock.mockRestore();
  }
});

test('continuations remember the sound left behind, including a restart from a non-opening song', () => {
  const search = new WaveSearch();
  const episode = trackId => ({ context: 'wave', recommended: true, trackId });
  const first = episode('house');
  search.select(null, first, true);
  search.heard(first);
  expect(search.dismissed).toEqual([]);
  const next = episode('another-house');
  search.select(first, next, false);
  expect(search.restartProbes(next)).toEqual(['house']); // not yet heard
  next.play = {};
  expect(search.restartProbes(next)).toEqual(['house', 'another-house']);
  const chosen = episode('vacations');
  search.select(next, chosen, true);
  search.heard(chosen);
  expect(search.dismissed).toEqual(['house', 'another-house']);
  let playing = chosen;
  for (const id of ['second', 'third', 'fourth']) {
    search.finish(playing);
    playing.finished = 'finish';
    const item = episode(id);
    search.select(playing, item, false);
    playing = item;
  }
  expect(search.dismissed).toEqual([]);
  playing.play = {};
  expect(search.restartProbes(playing)).toEqual(['fourth']);
  search.select(playing, episode('other'), true);
  expect(search.dismissed).toEqual(['fourth']);
  search.select(null, { context: 'manual' }, false);
  expect(search.dismissed).toEqual([]);
});

test('only consecutive early skips of different, audible recommendations steer the next refresh', () => {
  const search = new WaveSearch();
  const song = (trackId, extra) => ({ context: 'wave', trackId, duration: 160, recommended: true,
    play: {}, listenSeconds: 4, ...extra });
  const first = song('one');
  search.select(null, first, true);
  search.heard(first);
  search.skip(first);
  search.skip(first);
  expect(search.dismissed).toEqual([]);
  for (const override of [{ recommended: false }, { listenSeconds: 45 }, { duration: 6 }, { play: null }]) {
    search.skip(song('interruption', override));
    search.skip(first);
    expect(search.dismissed).toEqual([]);
  }
  search.skip(song('two'));
  expect(search.dismissed).toEqual(['one', 'two']);
  search.reset();
  expect(search.dismissed).toEqual([]);
});

test.each([true, false])('three new finishes clear skips in an ongoing Wave (restored=%s)', restored => {
  const search = new WaveSearch();
  let current;
  function select(trackId, opening = false) {
    const next = { context: 'wave', recommended: true, trackId, play: {}, duration: 180, listenSeconds: 2 };
    search.select(current, next, opening);
    current = next;
  }
  function finish() {
    search.finish(current);
    current.finished = 'finish';
  }
  for (const id of ['one', 'two', 'three']) {
    select(id, !restored && !current);
    finish();
  }
  const oldId = search.id;
  for (const id of ['skip1', 'skip2']) {
    select(id);
    search.skip(current);
  }
  for (const id of ['four', 'five', 'six']) {
    select(id);
    expect(search.dismissed).toEqual(['skip1', 'skip2']);
    finish();
  }
  expect(search.dismissed).toEqual([]);
  select('fresh', true);
  expect(search.id).not.toBe(oldId);
});
