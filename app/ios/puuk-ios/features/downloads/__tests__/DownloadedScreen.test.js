import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ActivityIndicator, SectionList, StyleSheet } from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { getOfflineCoverUri } from '../../../offline/artwork';
import DownloadedScreen from '../DownloadedScreen';
import useDownloaded from '../useDownloaded';
import { removeOfflineCollection } from '../../../offline/collections';
jest.mock('../useDownloaded');
jest.mock('../../../offline/artwork', () => ({ getOfflineCoverUri: jest.fn() }));
jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('@react-navigation/native', () => ({ useIsFocused: () => true }));
jest.mock('../../../offline/collections', () => ({
  removeOfflineCollection: jest.fn(() => Promise.resolve(true)),
}));
jest.mock('../../../offline', () => ({ isOfflineSessionCurrent: () => true }));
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
  expect(ready.findByType('CoverImage').props.source).toBe('file:///one.jpg');
  expect(tree.root.findAllByType('CoverImage').map(node => node.props.source)).toContain(tracks[1].coverArt);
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
