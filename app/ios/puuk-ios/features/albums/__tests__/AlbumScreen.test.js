import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { FlatList, TouchableOpacity } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import AlbumScreen from '../AlbumScreen';
import AlbumEditScreen from '../AlbumEditScreen';
import CollectionOptions from '../../../shared/components/CollectionOptions';
import TrackRowMenu from '../../../shared/components/TrackRowMenu';
import { authFetch } from '../../../shared/api/api';

jest.mock('../../../shared/storage/settings', () => ({
  getSettings: () => ({ language: 'ru' }),
  addSettingsListener: () => () => {},
}));

jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  authFetch: jest.fn(),
  getAuthSessionGeneration: () => 1,
}));

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('react-native-safe-area-context', () =>
  require('react-native-safe-area-context/jest/mock').default,
);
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
    runOnJS: (callback) => callback,
  };
});
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: ({ children }) => children,
}));

jest.mock('@react-navigation/native', () => {
  const React = require('react');
  return {
    useFocusEffect: (cb) => {
      React.useEffect(() => {
        cb();
      }, [cb]);
    },
  };
});

describe('AlbumScreen - Stage 8 Slice 5 track normalization & identity', () => {
  const mockRoute = {
    params: {
      albumId: 'alb-1',
      albumTitle: 'Test Album',
      coverArt: 'https://puuk.app/api/cover/alb-1',
    },
  };

  const mockNavigation = {
    navigate: jest.fn(),
    goBack: jest.fn(),
  };

  let renderer;
  let editor;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await act(async () => {
      editor?.unmount();
      renderer?.unmount();
    });
    editor = null;
    renderer = null;
  });

  test('starts the complete ordered collection at the selected index', async () => {
    const onPlayTrackList = jest.fn();
    const tracks = [{ id: 'third', title: 'Z' }, { id: 'first', title: 'A', cover_color: '#d39226' }, { id: 'second', title: 'M' }];
    const album = { id: 1, title: 'Album', cover_id: 'first', coverArt: 'https://puuk.app/api/cover/first', is_saved: false };
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ tracks, album }) });
    await act(async () => {
      renderer = TestRenderer.create(<AlbumScreen route={{ params: { albumId: 1, albumTitle: 'Album' } }} navigation={mockNavigation} onPlayTrackList={onPlayTrackList} />);
    });
    const list = renderer.root.findByType(FlatList);
    const initial = list.props;
    await act(async () => {
      renderer.update(<AlbumScreen route={{ params: { albumId: 1, albumTitle: 'Album' } }} navigation={mockNavigation} onPlayTrackList={onPlayTrackList} />);
    });
    expect(list.props.data).toBe(initial.data);
    expect(list.props.keyExtractor).toBe(initial.keyExtractor);
    expect(list.props.renderItem).toBe(initial.renderItem);
    expect(list.props.data.map(list.props.keyExtractor)).toEqual(['third-0', 'first-1', 'second-2']);
    const row = list.props.renderItem({ item: list.props.data[1], index: 1 });
    await act(async () => { row.props.onPress(); });
    expect(onPlayTrackList.mock.calls[0][0].map((track) => track.id)).toEqual(['third', 'first', 'second']);
    expect(onPlayTrackList.mock.calls[0][1]).toBe(1);
    const button = (label) => renderer.root.findAllByType(TouchableOpacity)
      .find(({ props }) => props.accessibilityLabel === label);
    const actionLabels = ['Скачать альбом', 'Перемешать', 'Играть', 'Добавить в медиатеку'];
    expect(renderer.root.findAllByType(TouchableOpacity)
      .map(({ props }) => props.accessibilityLabel)
      .filter((label) => actionLabels.includes(label))).toEqual(actionLabels);
    button('Играть').props.onPress();
    expect(onPlayTrackList).toHaveBeenLastCalledWith(list.props.data, 0);
    button('Перемешать').props.onPress();
    expect(onPlayTrackList).toHaveBeenLastCalledWith(list.props.data, 0, { shuffle: true });
    await act(async () => button('Добавить в медиатеку').props.onPress());
    expect(authFetch).toHaveBeenCalledWith('/api/albums/1/library', expect.objectContaining({ method: 'PUT' }));
    await act(async () => button('Убрать из медиатеки').props.onPress());
    expect(authFetch).toHaveBeenCalledWith('/api/albums/1/library', expect.objectContaining({ method: 'DELETE' }));
    expect(button('Добавить в медиатеку').props.disabled).toBe(false);
    const gradient = renderer.root.findAllByProps({ testID: 'album-cover-gradient' })
      .find(({ props }) => props.colors);
    expect(gradient.props.colors[0]).not.toBe('#202024');
    expect(gradient.props.colors.at(-1)).toBe('#000');
    const options = renderer.root.findByType(CollectionOptions);
    options.props.onSelect('edit');
    expect(mockNavigation.navigate).toHaveBeenCalledWith(
      'AlbumEdit', { albumId: 1, album: expect.objectContaining(album) },
    );
  });

  test('keeps individual track previews when the album cover track is missing', async () => {
    const album = { id: 1, title: 'Album', cover_id: 'removed' };
    const tracks = [{ id: 'one', coverArt: 'file:///one' }, { id: 'two', coverArt: 'file:///two' }];
    const route = { params: { albumId: 1 } };
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ tracks, album }) });
    const screen = () => <AlbumScreen route={route} navigation={mockNavigation} onPlayTrackList={jest.fn()} />;
    await act(async () => { renderer = TestRenderer.create(screen()); });
    const previews = () => renderer.root.findAllByType(TrackRowMenu).map(row => row.props);
    const initial = previews();
    expect(initial).toMatchObject(tracks.map(track => ({ previewArtwork: track.coverArt, previewAlbumTitle: album.title })));
    await act(async () => { renderer.update(screen()); });
    const updated = previews();
    expect(updated).toHaveLength(initial.length);
    updated.forEach((preview, index) => expect(preview.resolvedMenu).toBe(initial[index].resolvedMenu));
  });

  test('saves a new track order and shows a complete release date as day.month.year', async () => {
    const album = { id: 'alb-1', title: 'Test Album', year: '2021-08-06', can_reorder: true };
    const tracks = [
      { id: 'one', title: 'First', track_number: '1' },
      { id: 'two', title: 'Second', track_number: '2' },
    ];
    const sorted = [tracks[1], tracks[0]];
    authFetch.mockImplementation(async (path) => ({
      ok: true,
      json: async () => path.endsWith('track-order')
        ? { album: { ...album, has_custom_order: true }, tracks: sorted }
        : { album, tracks },
    }));
    const onPlayTrackList = jest.fn();
    await act(async () => {
      renderer = TestRenderer.create(
        <AlbumScreen route={mockRoute} navigation={mockNavigation} onPlayTrackList={onPlayTrackList} />,
      );
    });
    const list = () => renderer.root.findByType(FlatList);
    const screenButtons = () => renderer.root.findAllByType(TouchableOpacity);
    expect(renderer.root.findAllByProps({ children: '06.08.2021 · 2 трека' }).length).toBeGreaterThan(0);
    expect(screenButtons().some(({ props }) => props.accessibilityLabel === 'Порядок треков')).toBe(false);
    await act(async () => renderer.root.findByType(CollectionOptions).props.onSelect('edit'));
    const [page, params] = mockNavigation.navigate.mock.calls.at(-1);
    expect(page).toBe('AlbumEdit');
    await act(async () => {
      editor = TestRenderer.create(<AlbumEditScreen route={{ params }} navigation={mockNavigation} />);
    });
    const buttons = () => editor.root.findAllByType(TouchableOpacity);
    await act(async () => buttons().find(({ props }) =>
      props.accessibilityLabel === 'Порядок треков').props.onPress());
    const gesture = editor.root.findAllByType(GestureDetector)
      .map(({ props }) => props.gesture.handlers).find((handlers) => handlers.onUpdate);
    await act(async () => {
      gesture.onTouchesDown({ changedTouches: [{ x: 300, y: 78 }] }, { fail: jest.fn() });
      gesture.onStart();
      gesture.onUpdate({ translationY: -52 });
      gesture.onFinalize({ translationY: -52 }, true);
    });
    expect(editor.root.findByType(FlatList).props.data.map(({ id }) => id)).toEqual(['two', 'one']);
    await act(async () => buttons().find(({ props }) => props.children.props.children === 'Сохранить').props.onPress());
    expect(authFetch).toHaveBeenCalledWith('/api/albums/alb-1/track-order', expect.objectContaining({
      method: 'PUT',
      body: { expected_track_ids: ['one', 'two'], track_ids: ['two', 'one'] },
    }));
    const tracksAfter = list().props.data;
    expect(tracksAfter.map(({ id }) => id)).toEqual(['two', 'one']);
    expect(list().props.renderItem({ item: tracksAfter[0], index: 0 }).props.number).toBe(1);
    screenButtons().find(({ props }) => props.accessibilityLabel === 'Играть').props.onPress();
    expect(onPlayTrackList).toHaveBeenCalledWith(tracksAfter, 0);
  });

  test('нормализует legacy track_id, сохраняет все поля и генерирует fallback coverArt', async () => {
    const onPlayTrackList = jest.fn();
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        album: { id: 'alb-1', title: 'Test Album' },
        tracks: [
          {
            track_id: 'legacy-alb-track-1',
            title: 'Album Song 1',
            artist: 'Album Artist',
            track_number: '1/12',
            duration: 215,
            album_custom: 'preserved_tag',
          },
        ],
      }),
    });

    await act(async () => {
      renderer = TestRenderer.create(
        <AlbumScreen
          route={mockRoute}
          navigation={mockNavigation}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });

    expect(authFetch).toHaveBeenCalledWith('/api/albums/alb-1');

    // Title and artist rendered
    expect(
      renderer.root.findAll((n) => n.props.children === 'Album Song 1').length,
    ).toBeGreaterThan(0);
    expect(
      renderer.root.findAll((n) => n.props.children === 'Album Artist').length,
    ).toBeGreaterThan(0);

    // Press track
    const trackRow = renderer.root.findAllByProps({ activeOpacity: 0.6 })[0];
    await act(async () => {
      trackRow.props.onPress();
    });

    expect(onPlayTrackList).toHaveBeenCalledTimes(1);
    const played = onPlayTrackList.mock.calls[0][0][0];
    expect(onPlayTrackList.mock.calls[0][1]).toBe(0);
    expect(played.id).toBe('legacy-alb-track-1');
    expect(played.track_id).toBe('legacy-alb-track-1');
    expect(played.track_number).toBe('1/12');
    expect(played.duration).toBe(215);
    expect(played.album_custom).toBe('preserved_tag');
    expect(played.coverArt).toBe(
      'https://puuk.app/api/cover/legacy-alb-track-1',
    );
  });

  test('корректно обрабатывает числовой ID 0 в списке треков альбома', async () => {
    const onPlayTrackList = jest.fn();
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        album: { id: 'alb-0', title: 'Zero Album' },
        tracks: [
          {
            id: 0,
            title: 'Zero ID Track',
            artist: 'Zero Artist',
          },
        ],
      }),
    });

    await act(async () => {
      renderer = TestRenderer.create(
        <AlbumScreen
          route={mockRoute}
          navigation={mockNavigation}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });

    expect(
      renderer.root.findAll((n) => n.props.children === 'Zero ID Track').length,
    ).toBeGreaterThan(0);

    const trackRow = renderer.root.findAllByProps({ activeOpacity: 0.6 })[0];
    await act(async () => {
      trackRow.props.onPress();
    });

    expect(onPlayTrackList).toHaveBeenCalledWith(
      [expect.objectContaining({
        id: 0,
        track_id: 0,
        coverArt: 'https://puuk.app/api/cover/0',
      })],
      0,
    );
  });

  test('игнорирует невалидные записи без идентификатора', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        album: { id: 'alb-1', title: 'Filter Album' },
        tracks: [
          null,
          {},
          { id: '' },
          { id: '   ' },
          { id: 'valid-alb-1', title: 'Valid Song' },
        ],
      }),
    });

    await act(async () => {
      renderer = TestRenderer.create(
        <AlbumScreen route={mockRoute} navigation={mockNavigation} />,
      );
    });

    expect(renderer.root.findByProps({ children: 'Valid Song' })).toBeDefined();
    const flatList = renderer.root.findByType(FlatList);
    expect(flatList.props.data).toHaveLength(1);
    expect(flatList.props.data[0].id).toBe('valid-alb-1');
  });

  test('делает только album artist кликабельным при наличии stable ID и сохраняет год в meta', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        album: {
          id: 'alb-1',
          title: 'Test Album',
          album_artist: 'Artist A',
          artist_id: 'art_123',
          year: 2024,
          track_count: 8,
        },
        tracks: [{ id: 'track-1', title: 'Song', artist: 'Track Guest' }],
      }),
    });
    await act(async () => {
      renderer = TestRenderer.create(
        <AlbumScreen route={mockRoute} navigation={mockNavigation} />,
      );
    });
    const albumArtist = renderer.root.findAll(
      (node) => node.type === 'Text' && node.props.children === 'Artist A',
    )[0];
    let artistControl = albumArtist.parent;
    while (artistControl && artistControl.props.accessibilityLabel !== 'Страница артиста Artist A') {
      artistControl = artistControl.parent;
    }
    expect(artistControl).not.toBeNull();
    expect(artistControl.props.accessibilityRole).toBe('button');
    expect(artistControl.props.accessibilityLabel).toBe(
      'Страница артиста Artist A',
    );
    let menu = artistControl.parent;
    while (menu && !menu.props.actions) menu = menu.parent;
    expect(menu).not.toBeNull();
    expect(menu.props.actions).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'artist:art_123' })]));
    await act(async () => menu.props.onPressAction({ nativeEvent: { event: 'artist:art_123' } }));

    expect(mockNavigation.navigate).toHaveBeenCalledWith('ArtistDetail', {
      artistId: 'art_123',
    });

    // EV-15: Year and track count remain visible when album artist is tappable
    const yearNodes = renderer.root.findAll(
      (node) => node.type === 'Text' && node.props.children === '2024 · 8 треков',
    );
    expect(yearNodes.length).toBeGreaterThan(0);

    const trackArtist = renderer.root.findByProps({ children: 'Track Guest' });
    expect(trackArtist.parent.type).not.toBe('TouchableOpacity');
  });

  test('не создает tappable artist control без artist_id и рендерит обычный meta-текст', async () => {
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        album: {
          id: 'alb-2',
          title: 'Plain Album',
          album_artist: 'Artist B',
          artist_id: null,
          year: 2023,
          track_count: 5,
        },
        tracks: [{ id: 'track-2', title: 'Song 2', artist: 'Artist B' }],
      }),
    });
    await act(async () => {
      renderer = TestRenderer.create(
        <AlbumScreen route={mockRoute} navigation={mockNavigation} />,
      );
    });

    const metaNodes = renderer.root.findAll(
      (node) =>
        node.type === 'Text' &&
        node.props.children === '2023 · 5 треков',
    );
    expect(metaNodes.length).toBeGreaterThan(0);
    expect(renderer.root.findAll((node) => node.type === 'Text' && node.props.children === 'Artist B').length).toBeGreaterThan(0);

    const artistButtons = renderer.root.findAll(
      (node) =>
        node.props?.accessibilityRole === 'button' &&
        node.props?.accessibilityLabel === 'Страница артиста Artist B',
    );
    expect(artistButtons).toHaveLength(0);

    expect(mockNavigation.navigate).not.toHaveBeenCalledWith(
      'ArtistDetail',
      expect.anything(),
    );
  });

  test('строки треков не являются интерактивными для навигации на артиста', async () => {
    const onPlayTrackList = jest.fn();
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        album: {
          id: 'alb-3',
          title: 'Album 3',
          album_artist: 'Main Artist',
          artist_id: 'art_main',
          year: 2021,
        },
        tracks: [{ id: 'track-3', title: 'Song 3', artist: 'Guest Star' }],
      }),
    });
    await act(async () => {
      renderer = TestRenderer.create(
        <AlbumScreen
          route={mockRoute}
          navigation={mockNavigation}
          onPlayTrackList={onPlayTrackList}
        />,
      );
    });

    const guestText = renderer.root.findByProps({ children: 'Guest Star' });
    expect(guestText.parent.type).not.toBe('TouchableOpacity');

    const trackRow = renderer.root.findAllByProps({ activeOpacity: 0.6 })[0];
    await act(async () => {
      trackRow.props.onPress();
    });

    expect(onPlayTrackList).toHaveBeenCalledTimes(1);
    expect(mockNavigation.navigate).not.toHaveBeenCalledWith(
      'ArtistDetail',
      expect.anything(),
    );
  });
});
