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
