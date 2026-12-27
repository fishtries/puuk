import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ActivityIndicator, AppState, Image, SectionList, StyleSheet } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { getOfflineCoverUri } from '../../../offline/artwork';
import { notifyOfflineIndex } from '../../../offline/session';
import { isOfflineSessionCurrent, removeDownloadedTrack } from '../../../offline';
import { TrackCardContext } from '../../../shared/components/TrackCard';
import CoverImage, { DEFAULT_COVER } from '../../../shared/media/CoverImage';
import * as api from '../../../shared/api/api';
import DownloadedScreen from '../DownloadedScreen';
import useDownloaded from '../useDownloaded';
import { removeOfflineCollection } from '../../../offline/collections';
jest.mock('../useDownloaded');
jest.mock('../../../offline/artwork', () => ({ getOfflineCoverUri: jest.fn() }));
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('../../../offline/collections', () => ({
  removeOfflineCollection: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('../../../offline', () => ({
  isOfflineSessionCurrent: jest.fn(() => true),
  removeDownloadedTrack: jest.fn(),
}));
jest.mock('../../../shared/storage/settings', () => ({
  getSettings: () => ({ language: 'en' }),
  addSettingsListener: () => () => {},
}));
const button = (root, label) =>
  root.findAll((node) => node.props.accessibilityLabel === label)[0];
// Inspect rendered text without serializing the virtualized list's React element props.
function renderedText(node) {
  if (typeof node === 'string') return node;
  return (node?.children || []).map(renderedText).join('');
}
const session = {};
const item = {
  key: { kind: 'playlist', collectionId: '1' },
  title: 'A very long collection name that must remain accessible',
  tracks: [
    { id: 1, title: 'Ready', artist: 'Artist' },
    { id: 2, title: 'Waiting' },
  ],
  progress: {
    ready: 1,
    total: 2,
    tracks: [{ state: 'ready' }, { state: 'queued' }],
  },
};
const data = {
  session,
  collections: [item],
  budget: {
    usedBytes: 6 * 1024 ** 3,
    limitBytes: 5 * 1024 ** 3,
    overLimitBytes: 1024 ** 3,
    pauseReason: 'network',
  },
  wave: { readyMinutes: 12.8, targetMinutes: 60, pauseReason: 'network' },
};
afterEach(() => {
  getOfflineCoverUri.mockReset();
  isOfflineSessionCurrent.mockImplementation(() => true);
  jest.restoreAllMocks();
});

test('shares each mounted lookup and keeps playback, likes, preview and swipe actions live', async () => {
  const tracks = Array.from({ length: 1000 }, (_, index) => ({
    id: index, title: `Track ${index}`, artist: 'Artist', coverArt: `https://puuk.app/api/cover/${index}`,
  }));
  const progress = { ready: tracks.length, total: tracks.length, tracks: tracks.map(() => ({ state: 'ready' })) };
  useDownloaded.mockReturnValue({ ...data, collections: [{ ...item, tracks, progress }] });
  getOfflineCoverUri.mockImplementation(uri => `file:///${uri.split('/').pop()}.jpg`);
  const showUndo = jest.fn();
  const toggleLike = jest.fn();
  const togglePlayPause = jest.fn();
  const render = (currentTrack, isPlaying, liked = false) => (
    <TrackCardContext.Provider value={{ currentTrack, isPlaying, getLiked: track => liked && track.id === 1,
      toggleLike, togglePlayPause, showUndo }}>
      <DownloadedScreen navigation={{}} onPlayTrackList={jest.fn()} />
    </TrackCardContext.Provider>
  );
  let tree;
  await act(async () => { tree = TestRenderer.create(render(tracks[0], true)); });
  const reads = getOfflineCoverUri.mock.calls.map(([uri]) => uri);
  expect(reads.length).toBeGreaterThan(1);
  expect(reads.length).toBeLessThan(100);
  expect(new Set(reads).size).toBe(reads.length);
  getOfflineCoverUri.mockClear();
  const props = () => tree.root.findAll(n => n.props.track === tracks[1] && n.props.swipeRemove)[0].props;
  const { swipeRemove, menuProps } = props();
  expect(menuProps.previewArtwork).toBe('file:///1.jpg');
  act(() => button(tree.root, 'Pause, Track 0, Artist').props.onPress());
  expect(togglePlayPause).toHaveBeenCalledTimes(1);
  act(() => tree.update(render(tracks[0], false)));
  expect(button(tree.root, 'Play Track 0, Artist')).toBeTruthy();
  act(() => tree.update(render(tracks[1], true)));
  expect(button(tree.root, 'Pause, Track 1, Artist')).toBeTruthy();
  act(() => tree.update(render(tracks[1], true, true)));
  act(() => button(tree.root, 'Remove from Favorites').props.onPress());
  expect(toggleLike).toHaveBeenCalledWith(tracks[1], true);
  expect(props().swipeRemove).toBe(swipeRemove);
  expect(props().menuProps).toBe(menuProps);
  expect(getOfflineCoverUri).not.toHaveBeenCalled();
  const undo = jest.fn();
  removeDownloadedTrack.mockResolvedValue(undo);
  await act(async () => swipeRemove.onPress());
  expect(removeDownloadedTrack).toHaveBeenCalledWith(session, 1);
  expect(showUndo).toHaveBeenCalledWith('downloadRemoved', undo);
  isOfflineSessionCurrent.mockReturnValue(false);
  await act(async () => swipeRemove.onPress());
  expect(showUndo).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});

test('rechecks only affected mounted covers and never retries a corrupt file in a loop', async () => {
  const tracks = item.tracks.map(track => ({ ...track, coverArt: `https://puuk.app/api/cover/${track.id}?v=1` }));
  const collections = [{ ...item, tracks }];
  useDownloaded.mockReturnValue({ ...data, collections });
  jest.spyOn(api, 'getCachedAuthHeaders').mockReturnValue({ Authorization: 'test' });
  const file = 'file:///one.jpg';
  const uri = tracks[0].coverArt;
  let local = file;
  getOfflineCoverUri.mockImplementation(source => source === uri ? local : null);
  let tree;
  const screen = (isCovered = false) => <DownloadedScreen navigation={{}} isCovered={isCovered} />;
  const row = () => button(tree.root, 'Play Ready, Artist').findByType(CoverImage.type).props;
  const header = () => button(tree.root, `${item.title}, 1 / 2`)
    .findAllByType(CoverImage.type).map(image => image.props.source);
  const appState = jest.spyOn(AppState, 'addEventListener');
  await act(async () => { tree = TestRenderer.create(screen()); });
  const onActivate = () => appState.mock.calls.forEach(([name, listener]) => {
    if (name === 'change') listener('active');
  });
  expect(row().source).toBe(file);
  expect(header()).toEqual([file, file]);
  getOfflineCoverUri.mockClear();
  act(() => notifyOfflineIndex({ type: 'cover', trackId: '999', session }));
  act(() => notifyOfflineIndex({ type: 'transfer-progress', trackId: '1', session }));
  expect(getOfflineCoverUri).not.toHaveBeenCalled();
  const image = () => button(tree.root, 'Play Ready, Artist').findByType(Image).props;
  expect(image().source).toEqual({ uri: file });
  const error = image().onError;
  act(() => { error(); error(); });
  expect(getOfflineCoverUri).toHaveBeenCalledTimes(1);
  expect(row().source).toBe(DEFAULT_COVER);
  expect(image().source).toBe(DEFAULT_COVER);
  expect(header()).toEqual([DEFAULT_COVER, DEFAULT_COVER]);
  expect(row().onError).toBeUndefined();
  act(() => notifyOfflineIndex({ type: 'cover', trackId: '1', session }));
  expect(getOfflineCoverUri).toHaveBeenCalledTimes(2);
  expect(row().source).toBe(file);
  local = null;
  act(() => notifyOfflineIndex({ type: 'missing', mediaKey: { trackId: '1' }, session }));
  expect(getOfflineCoverUri).toHaveBeenCalledTimes(3);
  expect(row().source).toBe(uri);
  expect(header()).toEqual([uri, uri]);
  local = file;
  act(onActivate);
  expect(row().source).toBe(file);
  local = null;
  act(() => row().onError());
  expect(row().source).toBe(uri);
  act(() => tree.update(screen(true)));
  local = file;
  getOfflineCoverUri.mockClear();
  act(() => notifyOfflineIndex({ type: 'cover', session, trackId: '1' }));
  expect(getOfflineCoverUri).not.toHaveBeenCalled();
  act(() => tree.update(screen()));
  expect(row().source).toBe(file);
  local = null;
  act(() => notifyOfflineIndex({ type: 'cache-cleared', session }));
  expect(row().source).toBe(uri);
  local = 'file:///second-owner.jpg';
  const other = {};
  isOfflineSessionCurrent.mockImplementation(owner => owner === other);
  useDownloaded.mockReturnValue({ ...data, collections, session: other });
  act(() => tree.update(screen()));
  expect(row().source).toBe(local);
  getOfflineCoverUri.mockClear();
  act(() => notifyOfflineIndex({ type: 'cover', session, trackId: '1' }));
  expect(getOfflineCoverUri).not.toHaveBeenCalled();
  act(() => tree.unmount());
  act(() => notifyOfflineIndex({ type: 'cover', session: other, trackId: '1' }));
  expect(getOfflineCoverUri).not.toHaveBeenCalled();
});

test('keeps duplicate positions when another track finishes downloading and picks up artwork revisions', async () => {
  const uri = 'https://puuk.app/api/cover/1?v=1';
  const first = { ...item.tracks[0], coverArt: uri, playlist_entry_id: 0 };
  const last = { ...first, title: 'Again', playlist_entry_id: 2 };
  const tracks = [first, item.tracks[1], last];
  const snapshot = (list, ready) => ({
    ...data,
    collections: [{
      ...item,
      tracks: list,
      progress: {
        total: 3, ready,
        tracks: list.map((_, i) => ({ state: ready === 2 && i === 1 ? 'queued' : 'ready' })),
      },
    }],
  });
  getOfflineCoverUri.mockImplementation(source => source === uri ? 'file:///old.jpg' : 'file:///new.jpg');
  useDownloaded.mockReturnValue(snapshot(tracks, 2));
  const screen = play => <DownloadedScreen navigation={{}} onPlayTrackList={play} />;
  const initial = jest.fn();
  const current = jest.fn();
  let tree;
  await act(async () => { tree = TestRenderer.create(screen(initial)); });
  const playLast = () => button(tree.root, 'Play Again, Artist').props.onPress();
  act(playLast);
  expect(initial).toHaveBeenCalledWith([first, last], 1);
  expect(getOfflineCoverUri).toHaveBeenCalledTimes(1);
  useDownloaded.mockReturnValue(snapshot(tracks, 3));
  act(() => tree.update(screen(current)));
  act(playLast);
  expect(current).toHaveBeenCalledWith(tracks, 2);
  expect(getOfflineCoverUri).toHaveBeenCalledTimes(1);
  const revised = { ...last, coverArt: uri.replace('v=1', 'v=2') };
  useDownloaded.mockReturnValue(snapshot([first, item.tracks[1], revised], 3));
  act(() => tree.update(screen(current)));
  expect(getOfflineCoverUri).toHaveBeenCalledTimes(2);
  expect(button(tree.root, 'Play Ready, Artist').findByType(Image).props.source.uri).toBe('file:///old.jpg');
  expect(button(tree.root, 'Play Again, Artist').findByType(Image).props.source.uri).toBe('file:///new.jpg');
  act(() => tree.unmount());
});

test('shows progress without sign-in messaging and keeps Back outside the clipped list', async () => {
  const navigation = { goBack: jest.fn() };
  const screen = () => (
    <SafeAreaInsetsContext.Provider value={{ top: 59, bottom: 34 }}>
      <DownloadedScreen navigation={navigation} />
    </SafeAreaInsetsContext.Provider>
  );
  useDownloaded.mockReturnValue(undefined);
  let tree;
  await act(async () => { tree = TestRenderer.create(screen()); });
  expect(tree.root.findByType(ActivityIndicator).props.accessibilityLabel).toBe('Loading');
  expect(renderedText(tree.toJSON())).not.toContain('Sign in');
  useDownloaded.mockReturnValue(data);
  act(() => tree.update(screen()));
  expect(tree.root.findAllByType(ActivityIndicator)).toHaveLength(0);
  const bar = tree.root.findByProps({ testID: 'downloaded-back-bar' });
  expect(StyleSheet.flatten(bar.props.style)).toMatchObject({ paddingTop: 67, backgroundColor: '#000000' });
  const list = tree.root.findByType(SectionList);
  expect(StyleSheet.flatten(list.props.style).overflow).toBe('hidden');
  expect(StyleSheet.flatten(list.props.contentContainerStyle).paddingTop).toBeUndefined();
  expect(list.findAllByProps({ accessibilityLabel: 'Back' })).toHaveLength(0);
  const back = button(bar, 'Back');
  expect(back.props.accessibilityRole).toBe('button');
  expect(StyleSheet.flatten(back.props.style)).toMatchObject({ minWidth: 44, minHeight: 44 });
  act(() => back.props.onPress());
  expect(navigation.goBack).toHaveBeenCalledTimes(1);
  act(() => tree.unmount());
});

test('prefers cached row artwork and keeps the original playback cover URL', async () => {
  const tracks = item.tracks.map(track => ({ ...track, coverArt: 'https://puuk.app/api/cover/' + track.id }));
  getOfflineCoverUri.mockImplementation(uri => uri === tracks[0].coverArt ? 'file:///one.jpg' : null);
  useDownloaded.mockReturnValue({ ...data, collections: [{ ...item, tracks }] });
  const play = jest.fn();
  let tree;
  await act(async () => {
    tree = TestRenderer.create(<DownloadedScreen navigation={{}} onPlayTrackList={play} />);
  });
  const ready = button(tree.root, 'Play Ready, Artist');
  expect(ready.findByType(CoverImage.type).props.source).toBe('file:///one.jpg');
  expect(tree.root.findAllByType(CoverImage.type).map(node => node.props.source)).toContain(tracks[1].coverArt);
  act(() => ready.props.onPress());
  expect(play).toHaveBeenCalledWith([tracks[0]], 0);
  act(() => tree.unmount());
  getOfflineCoverUri.mockReset();
});

test('partial offline collection plays only ready tracks, opens and removes the chosen download', async () => {
  useDownloaded.mockReturnValue(data);
  const navigation = { navigate: jest.fn(), goBack: jest.fn() },
    play = jest.fn();
  let tree;
  await act(async () => {
    tree = TestRenderer.create(
      <DownloadedScreen
        navigation={navigation}
        onPlayTrackList={play}
        onOpenAuthModal={jest.fn()}
      />,
    );
  });
  await act(async () =>
    button(tree.root, 'Play Ready, Artist').props.onPress(),
  );
  expect(play).toHaveBeenCalledWith([item.tracks[0]], 0);
  expect(
    tree.root.findAll(
      (node) => node.props.accessibilityLabel === 'Play Waiting, ',
    ).length,
  ).toBe(0);
  expect(
    tree.root.findByProps({ accessibilityLabel: `${item.title}, 1 / 2` }),
  ).toBeTruthy();
  await act(async () =>
    button(tree.root, `Remove download: ${item.title}`).props.onPress(),
  );
  expect(removeOfflineCollection).toHaveBeenCalledWith(session, item.key);
  const text = renderedText(tree.toJSON());
  expect(text).toContain('6.00 GiB');
  expect(text).toContain('Waiting for network');
  expect(text).toContain('Over the limit');
  await act(async () => tree.unmount());
});
test('empty and unavailable library have clear states', async () => {
  useDownloaded.mockReturnValue({ ...data, collections: [] });
  let tree;
  await act(async () => {
    tree = TestRenderer.create(
      <DownloadedScreen navigation={{ goBack: jest.fn() }} />,
    );
  });
  expect(renderedText(tree.toJSON())).toContain('No downloads yet');
  useDownloaded.mockReturnValue(null);
  await act(async () =>
    tree.update(<DownloadedScreen navigation={{ goBack: jest.fn() }} />),
  );
  expect(renderedText(tree.toJSON())).toContain('unavailable');
  await act(async () => tree.unmount());
});

test('shows each download state and unsupported without hiding playable tracks', async () => {
  const states = [
    'network',
    'space',
    'retry',
    'queued',
    'transferring',
    'verifying',
    'failed',
    'ready',
  ];
  const tracks = states.map((state, id) => ({ id, title: `Track ${id}` }));
  useDownloaded.mockReturnValue({
    ...data,
    downloadStatus: 'unsupported',
    wave: { readyMinutes: 0, targetMinutes: 60, pauseReason: null },
    collections: [
      {
        ...item,
        tracks,
        progress: {
          total: 8,
          ready: 1,
          tracks: states.map((state) => ({ state })),
        },
      },
    ],
  });
  let tree;
  await act(async () => {
    tree = TestRenderer.create(
      <DownloadedScreen
        navigation={{ goBack: jest.fn() }}
        onPlayTrackList={jest.fn()}
      />,
    );
  });
  const output = renderedText(tree.toJSON());
  for (const label of [
    'Waiting for network',
    'Waiting for space',
    'Waiting to retry',
    'Queued',
    'Downloading',
    'Verifying',
    'Download failed',
    'Downloads are not supported in this build',
  ])
    expect(output).toContain(label);
  expect(button(tree.root, 'Play Track 7, ')).toBeTruthy();
  await act(async () => tree.unmount());
});

test('opens a large downloaded playlist without mounting every track', async () => {
  const tracks = Array.from({ length: 2500 }, (_, id) => ({ id, title: `Song ${id}` }));
  const states = tracks.map(() => ({ state: 'ready' }));
  useDownloaded.mockReturnValue({ ...data, collections: [
    { ...item, tracks, progress: { total: tracks.length, ready: tracks.length, tracks: states } },
  ] });
  const play = jest.fn();
  let tree;
  await act(async () => {
    tree = TestRenderer.create(<DownloadedScreen navigation={{}} onPlayTrackList={play} />);
  });
  expect(button(tree.root, 'Play Song 0, ')).toBeTruthy();
  const mounted = new Set(tree.root.findAll(n => n.props.accessibilityLabel?.startsWith('Play Song '))
    .map(n => n.props.accessibilityLabel));
  expect(mounted.size).toBeLessThan(100);
  await act(async () => button(tree.root, 'Play Song 1, ').props.onPress());
  expect(play).toHaveBeenCalledWith(tracks, 1);
  await act(async () => tree.unmount());
});

test('omits noisy Ready meta on ready tracks, shows status icons on pending/failed, and omits remove footer for favorites', async () => {
  const favoritesCollection = {
    key: { kind: 'favorites', collectionId: 'favorites' },
    title: 'Favorites',
    tracks: [
      { id: 10, title: 'Offline Hit', artist: 'Singer' },
      { id: 11, title: 'Broken Track', artist: 'Singer' },
    ],
    progress: {
      ready: 1,
      total: 2,
      tracks: [{ state: 'ready' }, { state: 'failed' }],
    },
  };
  useDownloaded.mockReturnValue({
    ...data,
    collections: [favoritesCollection],
  });
  let tree;
  await act(async () => {
    tree = TestRenderer.create(
      <DownloadedScreen navigation={{ goBack: jest.fn(), navigate: jest.fn() }} onPlayTrackList={jest.fn()} />,
    );
  });
  const output = renderedText(tree.toJSON());
  expect(output).toContain('1 track');
  expect(output).toContain('Download failed');
  expect(output).not.toContain('· Ready');
  expect(output).not.toContain('Remove from device');
  expect(tree.root.findAllByProps({ name: 'alert-circle-outline' }).length).toBeGreaterThan(0);
  await act(async () => tree.unmount());
});
