import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { Text, TouchableOpacity } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import Constants from 'expo-constants';
import { MenuView } from '@react-native-menu/menu';
import * as shareLinks from '../../../utils/shareLinks';
import TrackRowMenu, { TrackMenuContext } from '../TrackRowMenu';
import TrackCard from '../TrackCard';

jest.mock('@react-native-menu/menu', () => ({ MenuView: 'MenuView' }));
jest.mock('../TrackCardSwipe', () => ({ __esModule: true, default: 'TrackCardSwipe' }));
jest.mock('expo-constants', () => ({ executionEnvironment: 'bare' }));
jest.mock('../../../utils/shareLinks', () => ({
  ...jest.requireActual('../../../utils/shareLinks'),
  __esModule: true,
  SHARE_LINKS_ENABLED: false,
}));

const track = {
  id: 'track-1',
  title: 'Song',
  album_id: 'album-1',
  album: 'Album',
  artists: [
    { id: 'artist-1', name: 'First' },
    { id: 'artist-2', name: 'Second' },
  ],
};

async function renderRow(handlers, onPress, selectedTrack = track, onPressIn) {
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <TrackMenuContext.Provider value={handlers}>
        <TrackRowMenu track={selectedTrack} onPress={onPress} onPressIn={onPressIn}>
          <Text>{selectedTrack.title}</Text>
        </TrackRowMenu>
      </TrackMenuContext.Provider>,
    );
  });
  return renderer;
}

afterEach(() => {
  Constants.executionEnvironment = 'bare';
  shareLinks.SHARE_LINKS_ENABLED = false;
});

it('preserves ordinary taps and suppresses playback when a hold opens the menu', async () => {
  const onPress = jest.fn();
  const onPressIn = jest.fn();
  const renderer = await renderRow({}, onPress, track, onPressIn);
  const menu = renderer.root.findByType(MenuView);
  const row = menu.findByType(TouchableOpacity);
  const touch = { nativeEvent: { identifier: 0, touches: [{ identifier: 0 }] } };

  expect(menu.props.puukTrackMenu).toBe(true);
  expect(menu.props.shouldOpenOnLongPress).toBe(true);
  expect(menu.props.puukPreview).toEqual({
    title: 'Song',
    subtitle: 'First, Second',
    detail: 'Album',
    symbol: 'music.note',
  });
  menu.props.onTouchStartCapture(touch);
  row.props.onPressIn(touch);
  menu.props.onOpenMenu();
  // A short slide out and back in is still the gesture that opened MenuView.
  row.props.onPressIn(touch);
  menu.props.onTouchStartCapture({ nativeEvent: { touches: [{}, {}] } });
  row.props.onPress(touch);
  expect(onPress).not.toHaveBeenCalled();
  expect(onPressIn).toHaveBeenCalledTimes(2);

  row.props.onPress({ nativeEvent: {} });
  expect(onPress).toHaveBeenCalledTimes(1);

  menu.props.onTouchStartCapture(touch);
  row.props.onPressIn(touch);
  row.props.onPress(touch);
  expect(onPress).toHaveBeenCalledTimes(2);
  await act(async () => renderer.unmount());
});

it('dispatches track, album and artist actions for the held row', async () => {
  const onPlayNext = jest.fn();
  const onAlbumPress = jest.fn();
  const onArtistPress = jest.fn();
  const renderer = await renderRow({ onPlayNext, onAlbumPress, onArtistPress });
  const menu = renderer.root.findByType(MenuView);
  expect(menu.props.actions).not.toContainEqual(
    expect.objectContaining({ id: 'enqueue' }),
  );
  expect(menu.props.actions).toContainEqual(
    expect.objectContaining({ id: 'add_to_playlist', image: 'add-to-playlist' }),
  );
  const artists = menu.props.actions.find(({ id }) => id === 'artists');
  expect(artists.image).toBe('go-to-artist-singing');
  expect(artists.subactions).toEqual([
    { id: 'artist:artist-1', title: 'First' },
    { id: 'artist:artist-2', title: 'Second' },
  ]);

  for (const event of ['play_next', 'album', artists.subactions[1].id]) {
    menu.props.onPressAction({ nativeEvent: { event } });
  }
  expect(onPlayNext).toHaveBeenCalledWith(track);
  expect(onAlbumPress).toHaveBeenCalledWith('album-1');
  expect(onArtistPress).toHaveBeenCalledWith('artist-2');
  await act(async () => renderer.unmount());
});

it('gives the same track card both menu actions and the drag item', async () => {
  const releaseEnv = parseEnv(
    readFileSync(path.resolve(__dirname, '../../../.env.production'), 'utf8'),
  );
  shareLinks.SHARE_LINKS_ENABLED = releaseEnv.EXPO_PUBLIC_SHARE_LINKS_ENABLED === 'true';
  const shareId = '12345678-1234-4234-8234-123456789abc';
  const onOptions = jest.fn();
  const onPlay = jest.fn();
  const handlers = { onPlayNext: jest.fn(), onAddToPlaylist: jest.fn() };
  const card = (item) => (
    <TrackMenuContext.Provider value={handlers}>
      <TrackCard track={item} onPress={onPlay} onFavorite={jest.fn()} onPressEllipsis={onOptions} menuTestID="options" />
    </TrackMenuContext.Provider>
  );
  const shareableTrack = { ...track, share_id: shareId };
  let renderer;
  await act(async () => { renderer = TestRenderer.create(card(shareableTrack)); });

  const menu = renderer.root.findByType(MenuView);
  expect(menu.props.shouldOpenOnLongPress).toBe(true);
  expect(menu.props.puukDragUrl).toBe(`https://web.puuk.fun/track/${shareId}`);
  expect(menu.props.actions).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'share' })]));
  const swipeEnabled = () => renderer.root.findByType('TrackCardSwipe').props.enabled;
  expect(swipeEnabled()).toBe(true);
  act(() => menu.props.onOpenMenu());
  expect(swipeEnabled()).toBe(false);
  act(() => menu.props.onPressAction({ nativeEvent: { event: 'play_next' } }));
  expect(handlers.onPlayNext).toHaveBeenCalledWith(shareableTrack);
  expect(onPlay).not.toHaveBeenCalled();
  act(() => menu.props.onCloseMenu());
  expect(swipeEnabled()).toBe(true);
  expect(menu.findAllByProps({ testID: 'options' })).toHaveLength(0);
  renderer.root.findByProps({ testID: 'options' }).props.onPress();
  expect(onOptions).toHaveBeenCalledWith(shareableTrack);

  await act(async () => {
    renderer.update(card(track));
  });
  expect(renderer.root.findByType(MenuView).props.puukDragUrl).toBeUndefined();
  await act(async () => renderer.unmount());
});

it('opens the existing fallback on hold in Expo Go', async () => {
  Constants.executionEnvironment = 'storeClient';
  const onOpenFallback = jest.fn();
  const renderer = await renderRow({ onOpenFallback });

  expect(renderer.root.findAllByType(MenuView)).toHaveLength(0);
  renderer.root.findByType(TouchableOpacity).props.onLongPress();
  expect(onOpenFallback).toHaveBeenCalledWith(track);
  await act(async () => renderer.unmount());
});
