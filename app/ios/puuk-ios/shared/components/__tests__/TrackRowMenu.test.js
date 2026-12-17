import React from 'react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { Alert, Text, TouchableOpacity } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import Constants from 'expo-constants';
import { MenuView } from '@react-native-menu/menu';
import { authFetch } from '../../api/api';
import * as shareLinks from '../../../utils/shareLinks';
import TrackRowMenu, { TrackMenuContext } from '../TrackRowMenu';
import TrackCard from '../TrackCard';
import TrackContextMenuModal from '../TrackContextMenuModal';

jest.mock('../../api/api', () => ({
  ...jest.requireActual('../../api/api'),
  authFetch: jest.fn(),
}));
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
  authFetch.mockReset();
});

it('preserves ordinary taps and suppresses playback when a hold opens the menu', async () => {
  const onPress = jest.fn();
  const onPressIn = jest.fn();
  const renderer = await renderRow({}, onPress, track, onPressIn);
  const menu = renderer.root.findByType(MenuView);
  const row = menu.findByType(TouchableOpacity);
  const touch = { nativeEvent: { identifier: 0, touches: [{ identifier: 0 }] } };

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

it('gives the same track card unified native menus on long press and ellipsis tap plus the drag item', async () => {
  const releaseEnv = parseEnv(
    readFileSync(path.resolve(__dirname, '../../../.env.production'), 'utf8'),
  );
  shareLinks.SHARE_LINKS_ENABLED = releaseEnv.EXPO_PUBLIC_SHARE_LINKS_ENABLED === 'true';
  const shareId = '12345678-1234-4234-8234-123456789abc';
  const onOptions = jest.fn();
  const onPlay = jest.fn();
  const handlers = {
    onPlayNext: jest.fn(),
    onAddToPlaylist: jest.fn(),
    onAlbumPress: jest.fn(),
    onArtistPress: jest.fn(),
  };
  const card = (item) => (
    <TrackMenuContext.Provider value={handlers}>
      <TrackCard track={item} onPress={onPlay} onFavorite={jest.fn()} onPressEllipsis={onOptions} menuTestID="options" />
    </TrackMenuContext.Provider>
  );
  const shareableTrack = { ...track, share_id: shareId, audio_revision: 'rev-1' };
  let renderer;
  await act(async () => { renderer = TestRenderer.create(card(shareableTrack)); });

  const [longPressMenu, ellipsisMenu] = renderer.root.findAllByType(MenuView);
  expect(longPressMenu.props.shouldOpenOnLongPress).toBe(true);
  expect(ellipsisMenu.props.shouldOpenOnLongPress).toBe(false);
  expect(ellipsisMenu.props.actions).toEqual(longPressMenu.props.actions);
  expect(longPressMenu.props.puukDragUrl).toBe(`https://web.puuk.fun/track/${shareId}`);
  expect(ellipsisMenu.props.actions).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'share' }),
    expect.objectContaining({ id: 'wrong_recording', image: 'flag' }),
    expect.objectContaining({ id: 'album' }),
    expect.objectContaining({ id: 'artists' }),
  ]));
  const swipeEnabled = () => renderer.root.findByType('TrackCardSwipe').props.enabled;
  expect(swipeEnabled()).toBe(true);
  act(() => longPressMenu.props.onOpenMenu());
  expect(swipeEnabled()).toBe(false);
  act(() => longPressMenu.props.onPressAction({ nativeEvent: { event: 'play_next' } }));
  expect(handlers.onPlayNext).toHaveBeenCalledWith(shareableTrack);
  expect(onPlay).not.toHaveBeenCalled();
  act(() => longPressMenu.props.onCloseMenu());
  expect(swipeEnabled()).toBe(true);

  // Ellipsis native menu uses the exact same actions and also pauses swipe while open
  expect(longPressMenu.findAllByProps({ testID: 'options' })).toHaveLength(0);
  expect(ellipsisMenu.props).toMatchObject({
    accessible: true,
    testID: 'options',
    accessibilityRole: 'button',
    accessibilityLabel: 'Track options',
  });
  expect(ellipsisMenu.props.children.props.accessible).toBe(false);
  act(() => ellipsisMenu.props.onOpenMenu());
  expect(swipeEnabled()).toBe(false);
  act(() => ellipsisMenu.props.onPressAction({ nativeEvent: { event: 'album' } }));
  expect(handlers.onAlbumPress).toHaveBeenCalledWith('album-1');
  expect(onOptions).not.toHaveBeenCalled();
  act(() => ellipsisMenu.props.onCloseMenu());
  expect(swipeEnabled()).toBe(true);

  // Wrong version submits recording review from track ellipsis menu
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'queued' }) });
  try {
    await act(async () => {
      await ellipsisMenu.props.onPressAction({ nativeEvent: { event: 'wrong_recording' } });
    });
    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/track-1/recording-review',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ revision: 'rev-1' }),
      }),
    );
    expect(alertSpy).toHaveBeenCalledWith('Track submitted for review');
  } finally {
    alertSpy.mockRestore();
  }

  await act(async () => {
    renderer.update(card(track));
  });
  expect(renderer.root.findAllByType(MenuView)[0].props.puukDragUrl).toBeUndefined();
  expect(renderer.root.findAllByType(MenuView)[1].props.actions).not.toContainEqual(
    expect.objectContaining({ id: 'wrong_recording' }),
  );
  await act(async () => renderer.unmount());
});

it('keeps destructive actions at the bottom of unified track menus', async () => {
  const actions = [
    { id: 'play_next', title: 'Play Next', image: 'text.line.first.and.arrowtriangle.forward' },
    { id: 'remove', title: 'Remove', image: 'trash', attributes: { destructive: true } },
  ];
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <TrackMenuContext.Provider value={{ onAlbumPress: jest.fn(), onArtistPress: jest.fn() }}>
        <TrackCard
          track={{ ...track, audio_revision: 'rev-2' }}
          onPress={jest.fn()}
          menuProps={{ actions, onSelect: jest.fn() }}
        />
      </TrackMenuContext.Provider>,
    );
  });
  const [longPressMenu, ellipsisMenu] = renderer.root.findAllByType(MenuView);
  expect(ellipsisMenu.props.actions.map((item) => item.id)).toEqual([
    'play_next',
    'wrong_recording',
    'album',
    'artists',
    'remove',
  ]);
  expect(longPressMenu.props.actions).toEqual(ellipsisMenu.props.actions);
  await act(async () => renderer.unmount());
});

it('opens the existing fallback on hold and ellipsis tap in Expo Go', async () => {
  Constants.executionEnvironment = 'storeClient';
  const onOpenFallback = jest.fn();
  const onOptions = jest.fn();
  const renderer = await renderRow({ onOpenFallback });

  expect(renderer.root.findAllByType(MenuView)).toHaveLength(0);
  renderer.root.findByType(TouchableOpacity).props.onLongPress();
  expect(onOpenFallback).toHaveBeenCalledWith(track);
  await act(async () => renderer.unmount());

  let cardRenderer;
  await act(async () => {
    cardRenderer = TestRenderer.create(
      <TrackMenuContext.Provider value={{ onOpenFallback, onPlayNext: jest.fn() }}>
        <TrackCard track={track} onPress={jest.fn()} onPressEllipsis={onOptions} menuTestID="options" />
      </TrackMenuContext.Provider>,
    );
  });
  expect(cardRenderer.root.findAllByType(MenuView)).toHaveLength(0);
  cardRenderer.root.findByProps({ testID: 'options' }).props.onPress();
  expect(onOptions).toHaveBeenCalledWith(track);
  await act(async () => cardRenderer.unmount());
});

it('renders wrong version action and modal accessibility in TrackContextMenuModal fallback', async () => {
  const onClose = jest.fn();
  const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ status: 'confirmed' }) });
  let renderer;
  try {
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackContextMenuModal
          visible
          track={{ ...track, audio_revision: 'rev-9' }}
          onClose={onClose}
          onAddToPlaylist={jest.fn()}
          onEditTrack={jest.fn()}
          onPlayNext={jest.fn()}
        />,
      );
    });
    expect(renderer.root.findAllByProps({ accessibilityViewIsModal: true }).length).toBeGreaterThan(0);
    const buttons = renderer.root.findAllByType(TouchableOpacity);
    expect(buttons.every((btn) => btn.props.accessibilityRole === 'button')).toBe(true);
    const wrongVersionButton = buttons.find((btn) =>
      btn.findAllByType(Text).some((node) => node.props.children === 'Wrong Version'),
    );
    expect(wrongVersionButton).toBeTruthy();
    await act(async () => {
      await wrongVersionButton.props.onPress();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/track-1/recording-review',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ revision: 'rev-9' }),
      }),
    );
    expect(alertSpy).toHaveBeenCalledWith('Track version confirmed');

    await act(async () => {
      renderer.update(
        <TrackContextMenuModal
          visible
          track={track}
          onClose={onClose}
          onAddToPlaylist={jest.fn()}
          onEditTrack={jest.fn()}
          onPlayNext={jest.fn()}
        />,
      );
    });
    const hasWrongVersion = renderer.root
      .findAllByType(Text)
      .some((node) => node.props.children === 'Wrong Version');
    expect(hasWrongVersion).toBe(false);
    await act(async () => renderer.unmount());
  } finally {
    alertSpy.mockRestore();
  }
});
