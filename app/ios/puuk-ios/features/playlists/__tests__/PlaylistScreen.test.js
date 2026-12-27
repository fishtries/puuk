import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { FlatList, Alert, TextInput, TouchableOpacity } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { runOnJS } from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import { MenuView } from '@react-native-menu/menu';
import PlaylistScreen from '../PlaylistScreen';
import PlaylistEditScreen from '../PlaylistEditScreen';
import CollectionOptions from '../../../shared/components/CollectionOptions';
import { authFetch } from '../../../shared/api/api';

jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  authFetch: jest.fn(),
  getAuthSessionGeneration: () => 1,
}));

jest.mock('../../../shared/storage/settings', () => ({
  getSettings: jest.fn(() => ({ accentColor: '#FFDAB9' })),
  addSettingsListener: jest.fn(() => () => {}),
}));

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('react-native-reanimated', () => {
  const { View } = require('react-native');
  const React = require('react');
  return {
    __esModule: true,
    default: { View, createAnimatedComponent: (component) => component },
    ReduceMotion: { System: 'system' },
    useSharedValue: (value) => React.useRef({ value }).current,
    useAnimatedStyle: (style) => style(),
    withSpring: (value) => value,
    runOnJS: jest.fn(callback => callback),
  };
});
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }) => children,
}));
jest.mock('@react-native-menu/menu', () => ({ MenuView: 'MenuView' }));
jest.mock('../../../utils/shareLinks', () => ({ SHARE_LINKS_ENABLED: false }));
jest.mock('expo-constants', () => ({ executionEnvironment: 'bare' }));

describe('PlaylistScreen - Stage 8 Slice 5 track normalization & removal', () => {
  const mockNavigation = {
    goBack: jest.fn(),
    navigate: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    jest.spyOn(Alert, 'alert');
  });

  afterEach(() => {
    jest.useRealTimers();
    Alert.alert.mockRestore();
  });

  test('starts the complete ordered collection at the selected index', async () => {
    const onPlayTrackList = jest.fn();
    const tracks = [{ id: 'third', title: 'Z', cover_color: '#d39226' }, { id: 'first', title: 'A' }, { id: 'second', title: 'M' }];
    authFetch.mockResolvedValue({
      ok: true, json: async () => ({ tracks, playlist: { name: 'Night drive', user_id: 7, can_save: true, is_saved: false } }),
    });
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PlaylistScreen
          route={{ params: { playlistId: 'pl-1', playlistName: 'Playlist' } }}
          navigation={mockNavigation}
          currentUser={{ id: 7 }}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });
    const button = (label) => renderer.root.findAllByType(TouchableOpacity).find(
      (node) => node.props.accessibilityLabel === label,
    );
    const gradient = renderer.root.findAllByProps({ testID: 'playlist-cover-gradient' })
      .find(({ props }) => props.colors);
    expect(gradient.props.colors[0]).not.toBe('#202024');
    expect(gradient.props.colors.at(-1)).toBe('#000');
    const artwork = renderer.root.findAllByType('CoverImage').find(({ props }) => props.style.width === 180);
    expect(artwork.props.source).toBe('https://puuk.app/api/cover/third');
    expect(renderer.root.findAllByType(MenuView).some(({ props }) => (
      props.actions.map(({ id }) => id).join() === 'edit,delete'
    ))).toBe(true);

    await act(async () => { button('Play A').props.onPress(); });
    expect(onPlayTrackList.mock.calls[0][0].map((track) => track.id)).toEqual(['third', 'first', 'second']);
    expect(onPlayTrackList.mock.calls[0][1]).toBe(1);
    const collection = renderer.root.findByType(FlatList).props.data;
    button('Play').props.onPress();
    expect(onPlayTrackList).toHaveBeenLastCalledWith(collection, 0);
    button('Shuffle').props.onPress();
    expect(onPlayTrackList).toHaveBeenLastCalledWith(collection, 0, { shuffle: true });
    await act(async () => button('Add to library').props.onPress());
    expect(authFetch).toHaveBeenCalledWith('/api/playlists/pl-1/library', expect.objectContaining({ method: 'PUT' }));
    expect(button('In library').props.disabled).toBe(true);
    await act(async () => { renderer.unmount(); });
  });

  test('the playlist edit page can reorder duplicate playlist entries', async () => {
    const tracks = [
      { id: 'song', title: 'Same Song', playlist_entry_id: 17 },
      { id: 'other', title: 'Another Song', playlist_entry_id: 18 },
      { id: 'song', title: 'Same Song', playlist_entry_id: 19 },
    ];
    authFetch.mockResolvedValue({
      ok: true, json: async () => ({ tracks, playlist: { name: 'Night drive', user_id: 7 } }),
    });
    const onPlayTrackList = jest.fn();
    let renderer;
    let editor;
    await act(async () => {
      renderer = TestRenderer.create(
        <PlaylistScreen
          route={{ params: { playlistId: '4' } }}
          navigation={mockNavigation}
          currentUser={{ id: 7 }}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });
    try {
      const screenButtons = () => renderer.root.findAllByType(TouchableOpacity);
      expect(screenButtons().some(({ props }) => props.accessibilityLabel === 'Track Order')).toBe(false);
      await act(async () => renderer.root.findByType(CollectionOptions).props.onSelect('edit'));
      const [page, params] = mockNavigation.navigate.mock.calls.at(-1);
      expect(page).toBe('PlaylistEdit');
      await act(async () => {
        editor = TestRenderer.create(
          <PlaylistEditScreen route={{ params }} navigation={mockNavigation} currentUser={{ id: 7 }} />,
        );
      });
      const buttons = () => editor.root.findAllByType(TouchableOpacity);
      const button = (label) => buttons().find(({ props }) => props.accessibilityLabel === label);
      await act(async () => button('Track Order').props.onPress());
      const gesture = editor.root.findAllByType(GestureDetector)
        .map(({ props }) => props.gesture.handlers).find((handlers) => handlers.onUpdate);
      const { length: rowHeight } = editor.root.findByType(FlatList).props.getItemLayout(null, 0);
      const offset = rowHeight * 2;
      const viewport = editor.root.find(node => node.props.collapsable === false && typeof node.props.onLayout === 'function');
      viewport.props.onLayout({ nativeEvent: { layout: { width: 320, height: 640 } } });
      await act(async () => {
        gesture.onTouchesDown({ changedTouches: [{ x: 300, y: rowHeight / 2 }] }, { fail: jest.fn() });
        gesture.onStart();
        runOnJS.mockClear();
        for (let i = 0; i < 120; i++) gesture.onUpdate({ translationY: offset + i / 10 });
        expect(runOnJS).toHaveBeenCalledTimes(1);
        gesture.onFinalize({ translationY: offset }, false);
      });
      expect(editor.root.findByType(FlatList).props.data.map(({ playlist_entry_id }) => playlist_entry_id)).toEqual([17, 18, 19]);
      await act(async () => {
        gesture.onTouchesDown({ changedTouches: [{ x: 300, y: rowHeight / 2 }] }, { fail: jest.fn() });
        gesture.onStart();
        gesture.onUpdate({ translationY: offset });
        gesture.onFinalize({ translationY: offset }, true);
      });
      await act(async () => buttons().find(({ props }) => props.children?.props?.children === 'Save').props.onPress());
      expect(authFetch).toHaveBeenCalledWith('/api/playlists/4/tracks/order', expect.objectContaining({
        method: 'PUT',
        body: { entry_ids: [18, 19, 17] },
      }));
      const list = renderer.root.findByType(FlatList).props.data;
      expect(list.map(({ playlist_entry_id }) => playlist_entry_id)).toEqual([18, 19, 17]);
      screenButtons().find(({ props }) => props.accessibilityLabel === 'Play').props.onPress();
      expect(onPlayTrackList).toHaveBeenLastCalledWith(list, 0);
      await act(async () => editor.root.findByType(TextInput).props.onChangeText('After dark'));
      await act(async () => buttons().find(({ props }) => props.children?.props?.children === 'Save').props.onPress());
      expect(authFetch).toHaveBeenCalledWith('/api/playlists/4', {
        method: 'PATCH', body: { name: 'After dark' },
      });
      expect(mockNavigation.goBack).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => { editor?.unmount(); renderer.unmount(); });
    }
  });

  test.each([0, 1, 2])('favorites playback buttons with %i tracks', async (count) => {
    const tracks = Array.from({ length: count }, (_, id) => ({ id, title: `Track ${id}` }));
    authFetch.mockResolvedValue({ ok: true, json: async () => tracks });
    const onPlayTrackList = jest.fn();
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PlaylistScreen
          route={{ params: { playlistId: 'favorites' } }}
          navigation={mockNavigation}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });
    const buttons = renderer.root.findAllByType(TouchableOpacity);
    const play = buttons.find((button) => button.props.accessibilityLabel === 'Play');
    const shuffle = buttons.find((button) => button.props.accessibilityLabel === 'Shuffle');
    const collection = renderer.root.findByType(FlatList).props.data;

    expect(play.props.disabled).toBe(count === 0);
    expect(shuffle.props.disabled).toBe(count < 2);
    if (count > 0) {
      play.props.onPress();
      expect(onPlayTrackList).toHaveBeenLastCalledWith(collection, 0);
    }
    if (count > 1) {
      shuffle.props.onPress();
      expect(onPlayTrackList).toHaveBeenLastCalledWith(collection, 0, { shuffle: true });
    }
    await act(async () => { renderer.unmount(); });
  });

  test('нормализует legacy track_id и сохраняет все поля в плейлисте', async () => {
    const onPlayTrackList = jest.fn();
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        tracks: [
          {
            track_id: 'legacy-pl-track-1',
            title: 'Playlist Song 1',
            artist: 'Playlist Artist',
            album: 'Cool Mixtape',
            custom_field: 'playlist_preserved',
          },
        ],
      }),
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PlaylistScreen
          route={{ params: { playlistId: 'pl-10', playlistName: 'My Mix' } }}
          navigation={mockNavigation}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });

    expect(authFetch).toHaveBeenCalledWith('/api/playlists/pl-10');

    const flatList = renderer.root.findByType(FlatList);
    expect(flatList.props.data).toHaveLength(1);
    const track = flatList.props.data[0];
    expect(track.id).toBe('legacy-pl-track-1');
    expect(track.track_id).toBe('legacy-pl-track-1');
    expect(track.title).toBe('Playlist Song 1');
    expect(track.album).toBe('Cool Mixtape');
    expect(track.custom_field).toBe('playlist_preserved');
    expect(track.coverArt).toBe('https://puuk.app/api/cover/legacy-pl-track-1');
  });

  test('обрабатывает числовой ID 0 и генерирует fallback coverArt', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        tracks: [
          {
            id: 0,
            title: 'Zero Playlist Song',
            artist: 'Zero Artist',
          },
        ],
      }),
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PlaylistScreen
          route={{ params: { playlistId: 'pl-10', playlistName: 'Zero Mix' } }}
          navigation={mockNavigation}
        />,
      );
    });

    const flatList = renderer.root.findByType(FlatList);
    expect(flatList.props.data).toHaveLength(1);
    const track = flatList.props.data[0];
    expect(track.id).toBe(0);
    expect(track.track_id).toBe(0);
    expect(track.coverArt).toBe('https://puuk.app/api/cover/0');
  });

  test('удаляет трек с legacy track_id по каноническому идентификатору', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        tracks: [
          { track_id: 'legacy-del-1', title: 'To Delete' },
          { id: 'keep-2', title: 'To Keep' },
        ],
      }),
    });

    // Mock DELETE endpoint response
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok' }),
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PlaylistScreen
          route={{ params: { playlistId: 'pl-20', playlistName: 'Mix' } }}
          navigation={mockNavigation}
        />,
      );
    });

    const flatListBefore = renderer.root.findByType(FlatList);
    expect(flatListBefore.props.data).toHaveLength(2);

    const [menu] = renderer.root.findAllByType(MenuView);
    await act(async () => {
      menu.props.onPressAction({ nativeEvent: { event: 'remove' } });
    });

    expect(Alert.alert).toHaveBeenCalledWith(
      'Remove Track',
      'Are you sure you want to remove this track from the playlist?',
      expect.any(Array),
    );

    // Confirm removal in Alert dialog
    const alertButtons = Alert.alert.mock.calls[0][2];
    const removeBtn = alertButtons.find((b) => b.text === 'Remove');
    expect(removeBtn).toBeDefined();

    await act(async () => {
      await removeBtn.onPress();
    });

    // Verify DELETE request sent with canonical id 'legacy-del-1'
    expect(authFetch).toHaveBeenCalledWith(
      '/api/playlists/pl-20/tracks/legacy-del-1',
      expect.objectContaining({ method: 'DELETE' }),
    );

    // Verify removed from FlatList state
    const flatListAfter = renderer.root.findByType(FlatList);
    expect(flatListAfter.props.data).toHaveLength(1);
    expect(flatListAfter.props.data[0].id).toBe('keep-2');
  });

  test('удаляет трек с числовым ID 0 из избранного (/api/favorites)', async () => {
    const onAddToPlaylist = jest.fn();
    const onEditTrack = jest.fn();
    const onPlayTrackList = jest.fn();
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [{ id: 0, title: 'Zero Favorite' }],
    });

    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'ok' }),
    });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PlaylistScreen
          route={{
            params: { playlistId: 'favorites', playlistName: 'Favorites' },
          }}
          navigation={mockNavigation}
          onAddToPlaylist={onAddToPlaylist}
          onEditTrack={onEditTrack}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });

    expect(authFetch).toHaveBeenCalledWith('/api/favorites');

    const covers = () => renderer.root.findAllByType('CoverImage');
    const compactCover = covers().find(({ props }) => props.style.width === 82);
    const favoritesCover = require('../../../assets/favorites-cover.jpg');
    expect(compactCover?.props.source).toBe(favoritesCover);
    const titles = renderer.root.findAllByType('Text').filter(
      (node) => node.children.includes('Favorites'),
    );
    expect(titles).toHaveLength(1);
    expect(titles[0].props.accessibilityRole).toBe('header');

    const [longPressMenu, menu] = renderer.root.findAllByType(MenuView);
    expect(longPressMenu.props.shouldOpenOnLongPress).toBe(true);
    expect(menu.props.shouldOpenOnLongPress).toBe(false);
    expect(menu.props).toMatchObject({
      accessible: true, accessibilityRole: 'button', accessibilityLabel: 'Actions for Zero Favorite',
    });
    expect(longPressMenu.props.actions).toEqual(menu.props.actions);
    expect(menu.props.actions.map((action) => action.id)).toEqual(
      ['add_to_playlist', 'edit_track', 'remove'],
    );
    expect(menu.props.actions[0].image).toBe('add-to-playlist');
    expect(menu.props.actions[2].attributes).toEqual({ destructive: true });
    expect(renderer.root.findAllByType(Ionicons).map((icon) => icon.props.name))
      .not.toContain('trash-outline');
    expect(renderer.root.findAllByType('Text').some((text) => text.props.children === 1))
      .toBe(false);

    const track = renderer.root.findByType(FlatList).props.data[0];
    await act(async () => {
      menu.props.onPressAction({ nativeEvent: { event: 'add_to_playlist' } });
      menu.props.onPressAction({ nativeEvent: { event: 'edit_track' } });
      longPressMenu.props.onPressAction({ nativeEvent: { event: 'remove' } });
    });
    expect(onAddToPlaylist).toHaveBeenCalledWith(track);
    expect(onEditTrack).toHaveBeenCalledWith(track);
    expect(onPlayTrackList).not.toHaveBeenCalled();

    const alertButtons = Alert.alert.mock.calls[0][2];
    const removeBtn = alertButtons.find((b) => b.text === 'Remove');
    await act(async () => {
      await removeBtn.onPress();
    });

    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/0/like',
      expect.objectContaining({ method: 'DELETE' }),
    );

    const flatListAfter = renderer.root.findByType(FlatList);
    expect(flatListAfter.props.data).toHaveLength(0);
    expect(covers().find(({ props }) => props.style.width === 82)?.props.source).toBe(favoritesCover);
  });

  test('поддерживает переданные готовые треки без запроса к API и без пункта удаления', async () => {
    const onPlayTrackList = jest.fn();
    const readyTracks = [
      { id: 'mix-1', title: 'Rock Song 1', artist: 'Rocker', coverArt: 'https://puuk.app/cov1.jpg' },
      { id: 'mix-2', title: 'Rock Song 2', artist: 'Rocker 2', coverArt: 'https://puuk.app/cov2.jpg' },
    ];

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <PlaylistScreen
          route={{
            params: {
              playlistId: 'genre-rock',
              playlistName: 'Rock Mix',
              tracks: readyTracks,
              subtitle: 'made for you',
              isReadOnly: true,
            },
          }}
          navigation={mockNavigation}
          onPlayTrackList={onPlayTrackList}
          onEditTrack={jest.fn()}
        />,
      );
    });

    // authFetch must NOT be called because tracks were provided directly
    expect(authFetch).not.toHaveBeenCalled();

    const flatList = renderer.root.findByType(FlatList);
    expect(flatList.props.data).toHaveLength(2);

    // Verify subtitle contains "made for you"
    const textNodes = renderer.root.findAllByType('Text');
    const hasSubtitle = textNodes.some((t) =>
      typeof t.props.children === 'string'
        ? t.props.children.includes('made for you')
        : Array.isArray(t.props.children) && t.props.children.some((c) => String(c).includes('made for you')),
    );
    expect(hasSubtitle).toBe(true);

    const menus = renderer.root.findAllByType(MenuView);
    expect(menus).toHaveLength(4);
    expect(menus.map((menu) => menu.props.shouldOpenOnLongPress)).toEqual([true, false, true, false]);
    for (const menu of menus) {
      expect(menu.props.actions.map((action) => action.id)).toEqual(['edit_track']);
    }
  });
});
