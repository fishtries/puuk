import React from 'react';
import { ActionSheetIOS, TouchableOpacity } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { MenuView } from '@react-native-menu/menu';
import Constants from 'expo-constants';
import * as shareLinks from '../../../utils/shareLinks';
import AlbumPreviewMenu from '../AlbumPreviewMenu';
import ArtistPreviewMenu from '../ArtistPreviewMenu';
import PlaylistPreviewMenu from '../PlaylistPreviewMenu';

jest.mock('@react-native-menu/menu', () => ({ MenuView: 'MenuView' }));
jest.mock('expo-constants', () => ({ executionEnvironment: 'bare' }));
jest.mock('../../../utils/shareLinks', () => ({
  ...jest.requireActual('../../../utils/shareLinks'),
  __esModule: true,
  SHARE_LINKS_ENABLED: true,
  presentShareEntity: jest.fn(),
}));

const artistId = 'art_0123456789abcdef0123456789abcdef';
const touch = { nativeEvent: { identifier: 0, touches: [{}] } };
let renderer;

async function render(element) {
  await act(async () => { renderer = TestRenderer.create(element); });
  return renderer.root;
}

afterEach(async () => {
  await act(async () => renderer?.unmount());
  Constants.executionEnvironment = 'bare';
  shareLinks.SHARE_LINKS_ENABLED = true;
  jest.clearAllMocks();
});

it.each([
  [
    <AlbumPreviewMenu album={{ id: 1, share_id: '9223372036854775807', title: 'Echo', artist: 'One', year: 2020 }} />,
    { title: 'Echo', subtitle: 'One', detail: '2020', symbol: 'opticaldisc' },
    'album/9223372036854775807',
  ],
  [
    <ArtistPreviewMenu artist={{ name: 'One', id: 'legacy', artist_id: artistId, track_count: 7 }} />,
    { title: 'One', subtitle: 'Artist', detail: '7 tracks', symbol: 'music.mic' },
    'artist/' + artistId,
  ],
])('opens and shares the held item using the same URL as drag for %s', async (element, preview, path) => {
  const onPress = jest.fn();
  const root = await render(React.cloneElement(element, { onPress }));
  const menu = root.findByType(MenuView).props;
  const row = root.findByType(TouchableOpacity).props;
  expect(menu.shouldOpenOnLongPress).toBe(true);
  expect(menu.puukPreview).toEqual(preview);
  expect(menu.puukDragUrl).toBe('https://web.puuk.fun/' + path);
  expect(menu.actions.map(action => action.id)).toEqual(['open', 'share']);
  menu.onTouchStartCapture(touch);
  menu.onOpenMenu();
  menu.onPressAction({ nativeEvent: { event: 'share' } });
  row.onPress(touch);
  expect(onPress).not.toHaveBeenCalled();
  expect(shareLinks.presentShareEntity).toHaveBeenCalledWith(menu.puukDragUrl);
  menu.onPressAction({ nativeEvent: { event: 'open' } });
  expect(onPress).toHaveBeenCalledTimes(1);
  menu.onTouchStartCapture(touch);
  row.onPress(touch);
  expect(onPress).toHaveBeenCalledTimes(2);
});

it.each([
  ['local artist', <ArtistPreviewMenu artist={{ id: 'art_various', name: 'Various' }} />],
  ['rounded album ID', <AlbumPreviewMenu album={{ id: 2 ** 60, title: 'Echo' }} />],
  ['private playlist', <PlaylistPreviewMenu playlist={{ id: 42, name: 'Jazz' }} />],
  ['sharing disabled', <ArtistPreviewMenu artist={{ share_id: artistId, name: 'One' }} />],
])('keeps the menu without offering an invalid link for %s', async (scenario, element) => {
  if (scenario === 'sharing disabled') shareLinks.SHARE_LINKS_ENABLED = false;
  const root = await render(element);
  const menu = root.findByType(MenuView).props;
  expect(menu.puukDragUrl).toBeUndefined();
  expect(menu.actions.map(action => action.id)).toEqual(['open']);
});

it('preserves playlist management actions without triggering an ordinary tap', async () => {
  const onSelect = jest.fn();
  const onPress = jest.fn();
  const actions = [{ id: 'rename', title: 'Rename' }];
  const root = await render(
    <PlaylistPreviewMenu playlist={{ id: 42, name: 'Jazz', track_count: 5 }}
      actions={actions} onSelect={onSelect} onPress={onPress} />,
  );
  const menu = root.findByType(MenuView).props;
  expect(menu.puukPreview).toEqual({ title: 'Jazz', subtitle: '5 tracks', symbol: 'music.note.list' });
  expect(menu.actions).toEqual(actions);
  menu.onOpenMenu();
  menu.onPressAction({ nativeEvent: { event: 'rename' } });
  root.findByType(TouchableOpacity).props.onPress(touch);
  expect(onSelect).toHaveBeenCalledWith('rename');
  expect(onPress).not.toHaveBeenCalled();
});

it('keeps the playlist fallback accessible in Expo Go', async () => {
  Constants.executionEnvironment = 'storeClient';
  const fallback = jest.fn();
  const root = await render(<PlaylistPreviewMenu playlist={{ name: 'Jazz' }} onOpenFallback={fallback} />);
  expect(root.findAllByType(MenuView)).toHaveLength(0);
  const row = root.findByType(TouchableOpacity).props;
  row.onLongPress();
  row.onAccessibilityAction({ nativeEvent: { actionName: 'menu_actions' } });
  expect(fallback).toHaveBeenCalledTimes(2);
});

it('appends extraActions after open and share and builds an ActionSheetIOS fallback in Expo Go', async () => {
  const onPress = jest.fn();
  const onSelect = jest.fn();
  const extraActions = [
    { id: 'pin', title: 'Pin', image: 'pin' },
    { id: 'delete', title: 'Delete', image: 'trash', attributes: { destructive: true } },
  ];

  const root = await render(
    <AlbumPreviewMenu
      album={{ id: 7, title: 'Echo', artist: 'One' }}
      extraActions={extraActions}
      onPress={onPress}
      onSelect={onSelect}
    />,
  );
  const menu = root.findByType(MenuView).props;
  expect(menu.actions.map((action) => action.id)).toEqual(['open', 'share', 'pin', 'delete']);
  menu.onPressAction({ nativeEvent: { event: 'pin' } });
  expect(onSelect).toHaveBeenCalledWith('pin');

  Constants.executionEnvironment = 'storeClient';
  const sheet = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation(() => {});
  try {
    const fallbackRoot = await render(
      <AlbumPreviewMenu
        album={{ id: 7, title: 'Echo', artist: 'One' }}
        extraActions={extraActions}
        onPress={onPress}
        onSelect={onSelect}
      />,
    );
    fallbackRoot.findByType(TouchableOpacity).props.onLongPress();
    const [config, choose] = sheet.mock.calls.at(-1);
    expect(config.options).toEqual(['Cancel', 'Open Album', 'Share', 'Pin', 'Delete']);
    expect(config.cancelButtonIndex).toBe(0);
    expect(config.destructiveButtonIndex).toBe(4);
    choose(0);
    expect(onSelect).toHaveBeenCalledTimes(1);
    choose(4);
    expect(onSelect).toHaveBeenLastCalledWith('delete');
  } finally {
    sheet.mockRestore();
  }
});
