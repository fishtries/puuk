import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Alert, TextInput, TouchableOpacity } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import ArtistArtworkEditScreen from '../ArtistArtworkEditScreen';
import * as api from '../../../shared/api/api';
import { renameArtist } from '../../../shared/api/artistCredits';
import RootNavigator from '../../../navigation/RootNavigator';
import {
  updateArtistArtwork,
  importArtistMetadata,
  deleteArtistArtwork,
} from '../../../shared/api/artists';

jest.mock('react-native-safe-area-context', () => ({
  ...jest.requireActual('react-native-safe-area-context'),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { createAnimatedComponent: component => component },
  useReducedMotion: () => false,
  useAnimatedReaction: jest.fn(),
}));
jest.mock('../../../shared/api/artistCredits', () => ({ renameArtist: jest.fn() }));
jest.mock('@react-navigation/native-stack', () => ({
  createNativeStackNavigator: () => ({
    Navigator: ({ children }) => children,
    Group: ({ children }) => children,
    Screen: () => null,
  }),
}));
jest.mock('../../../navigation/MainTabs', () => () => null);
jest.mock('../../search/GenrePillTransition', () => () => null);
jest.mock('../../../features/albums/AlbumScreen', () => () => null);
jest.mock('../../../features/albums/AlbumEditScreen', () => () => null);
jest.mock('../../../features/playlists/PlaylistScreen', () => () => null);
jest.mock('../../../features/playlists/PlaylistEditScreen', () => () => null);
jest.mock('../../../features/library/TrackEditScreen', () => () => null);
jest.mock('../ArtistScreen', () => () => null);
jest.mock('../ArtistCreditBulkScreen', () => () => null);

jest.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: jest.fn().mockResolvedValue({ granted: false }),
  getMediaLibraryPermissionsAsync: jest.fn().mockResolvedValue({ granted: false }),
  launchImageLibraryAsync: jest.fn(),
}));

jest.mock('../../../shared/api/artists', () => {
  const actual = jest.requireActual('../../../shared/api/artists');
  return {
    ...actual,
    importArtistMetadata: jest.fn(),
    updateArtistArtwork: jest.fn(),
    deleteArtistArtwork: jest.fn(),
  };
});

describe('ArtistArtworkEditScreen', () => {
  const adminUser = { id: 1, role: 'admin', username: 'admin' };
  const regularUser = { id: 2, role: 'user', username: 'listener' };

  const sampleArtist = {
    id: 'art_123',
    artist_id: 'art_123',
    name: 'Radiohead - A Very Long Band Name To Verify Truncation And Ellipsize In Screen Header',
    artwork_version: 1,
    artwork_url: 'https://puuk.app/api/artists/art_123/artwork?v=1',
  };

  const mockNavigation = {
    navigate: jest.fn(),
    goBack: jest.fn(),
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(Alert, 'alert');
  });

  afterEach(() => {
    Alert.alert.mockRestore?.();
  });

  describe('Admin Access & Permission Restriction', () => {
    test('отображает экран ограничения доступа для не-администратора (role: "user") через currentUser prop', async () => {
      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen
            route={route}
            navigation={mockNavigation}
            currentUser={regularUser}
          />,
        );
      });

      const restrictedView = renderer.root.findAllByProps({
        testID: 'admin-restricted-view',
      });
      expect(restrictedView.length).toBeGreaterThan(0);

      // Verify no upload/save actions are shown
      expect(
        renderer.root.findAllByProps({ testID: 'save-artwork-button' }),
      ).toHaveLength(0);

      // Back button works
      const backBtn = renderer.root.findAllByProps({
        accessibilityLabel: 'Go back',
      })[0];
      await act(async () => {
        backBtn.props.onPress();
      });
      expect(mockNavigation.goBack).toHaveBeenCalledTimes(1);
    });

    test('отображает экран ограничения доступа при отсутствии сессии / неавторизованном пользователе (currentUser: null / undefined)', async () => {
      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen
            route={route}
            navigation={mockNavigation}
            currentUser={null}
          />,
        );
      });

      expect(
        renderer.root.findAllByProps({ testID: 'admin-restricted-view' }).length,
      ).toBeGreaterThan(0);
      expect(
        renderer.root.findAllByProps({ testID: 'save-artwork-button' }),
      ).toHaveLength(0);
    });

    test('разрешает доступ администратору (role: "admin") через currentUser prop', async () => {
      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen
            route={route}
            navigation={mockNavigation}
            currentUser={adminUser}
          />,
        );
      });

      expect(
        renderer.root.findAllByProps({ testID: 'admin-restricted-view' }),
      ).toHaveLength(0);
      expect(
        renderer.root.findAllByProps({ testID: 'save-artwork-button' }).length,
      ).toBeGreaterThan(0);
    });

    test.each([[regularUser, true], [adminUser, false]])(
      'RootNavigator передаёт роль аккаунта %j при открытии ArtistEdit',
      async (user, restricted) => {
        let navigator, renderer;
        await act(async () => { navigator = TestRenderer.create(<RootNavigator currentUser={user} />); });
        const screen = navigator.root.findByProps({ name: 'ArtistEdit' });
        await act(async () => {
          renderer = TestRenderer.create(screen.props.children({
            route: { params: { artistId: sampleArtist.id, artist: sampleArtist } },
            navigation: mockNavigation,
          }));
        });
        expect(renderer.root.findAllByProps({ testID: 'admin-restricted-view' }).length > 0).toBe(restricted);
        expect(renderer.root.findAllByProps({ testID: 'save-artwork-button' }).length > 0).toBe(!restricted);
        await act(async () => { renderer.unmount(); navigator.unmount(); });
      },
    );
  });

  describe('Поиск артиста в интернете', () => {
    afterEach(() => { api.authFetch.mockRestore?.(); });

    test('предпросмотр результата и импорт только после сохранения', async () => {
      const artist = { ...sampleArtist, name: 'Маша & The #1?' };
      const result = {
        provider: 'theaudiodb', provider_id: 12345, title: artist.name, genre: 'Rock', origin: 'London',
        biography: 'A band from London.', cover_url: 'https://r2.theaudiodb.com/images/media/artist/thumb/photo.jpg',
      };
      const search = jest.spyOn(api, 'authFetch').mockResolvedValue({
        ok: true, json: async () => [result],
      });
      importArtistMetadata.mockResolvedValueOnce({ status: 'updated' });
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={{ params: { artistId: artist.id, artist } }}
            navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      await act(async () => { renderer.root.findByProps({ testID: 'artist-web-search' }).props.onPress(); });
      expect(search).toHaveBeenCalledWith(
        '/api/artist-metadata/search?q=' + encodeURIComponent(artist.name), expect.any(Object),
      );
      const resultButton = renderer.root.findByProps({
        accessibilityLabel: `Use photo, ${artist.name}, TheAudioDB`,
      });
      act(() => resultButton.props.onPress());
      expect(renderer.root.findByProps({ testID: 'preview-imported-image' }).props.source.uri).toBe(result.cover_url);
      expect(renderer.root.findAllByProps({ children: result.biography }).length).toBeGreaterThan(0);
      expect(importArtistMetadata).not.toHaveBeenCalled();

      act(() => renderer.root.findByProps({ accessibilityLabel: 'Import portrait' }).props.onValueChange(false));
      expect(renderer.root.findAllByProps({ testID: 'preview-imported-image' })).toHaveLength(0);
      await act(async () => { await renderer.root.findByProps({ testID: 'save-artwork-button' }).props.onPress(); });
      expect(importArtistMetadata).toHaveBeenCalledWith(artist.id, result.provider_id, false, 'theaudiodb');
      expect(mockNavigation.goBack).toHaveBeenCalledTimes(1);
    });

    test('скрывает поиск при пустом имени', async () => {
      const route = { params: { artistId: sampleArtist.id, artist: { ...sampleArtist, name: '  ' } } };
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });
      expect(renderer.root.findAllByProps({ testID: 'artist-web-search' })).toHaveLength(0);
    });
  });

  test('сохраняет новое имя во всех треках отдельным действием', async () => {
    const artist = { ...sampleArtist, name: 'Before' };
    renameArtist.mockResolvedValueOnce({ id: artist.id, name: 'After' });
    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <ArtistArtworkEditScreen route={{ params: { artistId: artist.id, artist } }}
          navigation={mockNavigation} currentUser={adminUser} />,
      );
    });
    act(() => renderer.root.findByType(TextInput).props.onChangeText('After'));
    const button = renderer.root.findAllByType(TouchableOpacity).find(({ props }) =>
      props.children?.props?.children === 'Rename in all tracks');
    await act(async () => button.props.onPress());
    expect(renameArtist).toHaveBeenCalledWith(artist.id, 'After', 'Before');
    expect(renderer.root.findByType(TextInput).props.value).toBe('After');
    expect(renderer.root.findAllByProps({ children: 'Artist name updated' }).length).toBeGreaterThan(0);
  });

  describe('Artwork Display & Header Truncation', () => {
    test('корректно отображает текущий server artwork и обрезает длинное имя артиста', async () => {
      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      // Server artwork preview
      const preview = renderer.root.findByProps({
        testID: 'preview-server-artwork',
      });
      expect(preview.props.source).toBe(sampleArtist.artwork_url);
      expect(preview.props.source).not.toContain('token=');

      // Remove button exists because artwork_version > 0
      const removeBtn = renderer.root.findByProps({
        testID: 'remove-artwork-button',
      });
      expect(removeBtn).toBeDefined();

      expect(renderer.root.findByType(TextInput).props.value).toBe(sampleArtist.name);
    });

    test('отображает плейсхолдер и скрывает кнопку удаления при отсутствии artwork', async () => {
      const noArtworkArtist = {
        id: 'art_456',
        name: 'New Artist',
        artwork_version: 0,
        artwork_url: null,
      };

      const route = {
        params: {
          artistId: noArtworkArtist.id,
          artist: noArtworkArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      expect(
        renderer.root.findAllByProps({ testID: 'preview-placeholder' }).length,
      ).toBeGreaterThan(0);
      expect(
        renderer.root.findAllByProps({ testID: 'remove-artwork-button' }),
      ).toHaveLength(0);
    });
  });

  describe('Validation Errors: Too Large and Invalid Type', () => {
    test('показывает ошибку валидации при выборе файла больше 5 MiB', async () => {
      ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///var/mobile/Containers/Data/huge_image.jpg',
            fileName: 'huge_image.jpg',
            fileSize: 6 * 1024 * 1024, // 6 MiB > 5 MiB
            mimeType: 'image/jpeg',
          },
        ],
      });

      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      const pickButton = renderer.root.findByProps({
        testID: 'pick-image-button',
      });
      await act(async () => {
        await pickButton.props.onPress();
      });

      // Error banner is rendered with too large message
      const errorBanner = renderer.root.findByProps({ testID: 'error-banner' });
      expect(errorBanner).toBeDefined();
      expect(
        renderer.root.findAll(
          (node) =>
            node.type === 'Text' &&
            typeof node.props.children === 'string' &&
            node.props.children.includes('5 MB'),
        ).length,
      ).toBeGreaterThan(0);

      expect(Alert.alert).toHaveBeenCalledWith(
        'Validation error',
        expect.stringContaining('5 MB'),
      );
      expect(updateArtistArtwork).not.toHaveBeenCalled();

      // Local file path must NOT be rendered in Text elements
      const allTextNodes = renderer.root.findAll(
        (node) => node.type === 'Text',
      );
      for (const textNode of allTextNodes) {
        const textContent = String(textNode.props.children || '');
        expect(textContent).not.toContain('file:///');
      }
    });

    test('показывает ошибку валидации при неподдерживаемом формате файла', async () => {
      ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///var/mobile/Containers/Data/animated.gif',
            fileName: 'animated.gif',
            fileSize: 500 * 1024,
            mimeType: 'image/gif', // Not in JPEG, PNG, WebP
          },
        ],
      });

      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      const pickButton = renderer.root.findByProps({
        testID: 'pick-image-button',
      });
      await act(async () => {
        await pickButton.props.onPress();
      });

      const errorBanner = renderer.root.findByProps({ testID: 'error-banner' });
      expect(errorBanner).toBeDefined();
      expect(
        renderer.root.findAll(
          (node) =>
            node.type === 'Text' &&
            typeof node.props.children === 'string' &&
            node.props.children.includes('JPEG, PNG or WebP'),
        ).length,
      ).toBeGreaterThan(0);

      expect(Alert.alert).toHaveBeenCalledWith(
        'Validation error',
        expect.stringContaining('JPEG, PNG or WebP'),
      );
      expect(updateArtistArtwork).not.toHaveBeenCalled();
    });
  });

  describe('Upload Flow, Multipart, Cache-Busting and Error States', () => {
    test('выбирает одно фото без доступа к медиатеке и без имени исходного файла', async () => {
      const uri = 'file:///cache/cropped.jpg';
      ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [{ uri, fileName: null, assetId: null, mimeType: 'image/jpeg' }],
      });
      updateArtistArtwork.mockResolvedValueOnce({ artwork_version: 2 });
      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen
            route={{ params: { artistId: sampleArtist.id, artist: sampleArtist } }}
            navigation={mockNavigation}
            currentUser={adminUser}
          />,
        );
      });
      const press = testID => act(async () => renderer.root.findByProps({ testID }).props.onPress());
      await press('pick-image-button');
      expect(ImagePicker.requestMediaLibraryPermissionsAsync).not.toHaveBeenCalled();
      expect(ImagePicker.getMediaLibraryPermissionsAsync).not.toHaveBeenCalled();
      expect(ImagePicker.launchImageLibraryAsync).toHaveBeenCalledTimes(1);
      expect(updateArtistArtwork).not.toHaveBeenCalled();
      await press('save-artwork-button');
      expect(updateArtistArtwork).toHaveBeenCalledWith(sampleArtist.id, {
        uri, name: 'artist-artwork.jpg', type: 'image/jpeg',
      });
      await act(async () => renderer.unmount());
    });

    test('успешно загружает изображение через updateArtistArtwork и выполняет cache-busting', async () => {
      const onArtworkUpdated = jest.fn();
      ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///var/mobile/Containers/Data/valid.jpg',
            fileName: 'valid.jpg',
            fileSize: 1.5 * 1024 * 1024,
            mimeType: 'image/jpeg',
          },
        ],
      });

      updateArtistArtwork.mockResolvedValueOnce({
        status: 'updated',
        artist_id: sampleArtist.id,
        artwork_version: 2,
      });

      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
          onArtworkUpdated,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      // Pick image
      const pickButton = renderer.root.findByProps({
        testID: 'pick-image-button',
      });
      await act(async () => {
        await pickButton.props.onPress();
      });

      // Local preview rendered
      const localPreview = renderer.root.findByProps({
        testID: 'preview-local-image',
      });
      expect(localPreview.props.source.uri).toBe(
        'file:///var/mobile/Containers/Data/valid.jpg',
      );

      // Verify local file path is NEVER shown as text
      const allTextNodes = renderer.root.findAll(
        (node) => node.type === 'Text',
      );
      for (const textNode of allTextNodes) {
        expect(String(textNode.props.children || '')).not.toContain('file:///');
      }

      // Save
      const saveButton = renderer.root.findByProps({
        testID: 'save-artwork-button',
      });
      await act(async () => {
        await saveButton.props.onPress();
      });

      // Verifies updateArtistArtwork was called with artistId and asset metadata (field 'file')
      expect(updateArtistArtwork).toHaveBeenCalledWith(
        sampleArtist.id,
        expect.objectContaining({
          uri: 'file:///var/mobile/Containers/Data/valid.jpg',
          name: 'valid.jpg',
          type: 'image/jpeg',
        }),
      );

      // Cache-busting: onArtworkUpdated called with new artwork_version and versioned URL without token
      expect(onArtworkUpdated).toHaveBeenCalledWith(
        expect.objectContaining({
          artwork_version: 2,
          artwork_url: expect.stringContaining('v=2'),
        }),
      );
      const reportedUrl = onArtworkUpdated.mock.calls[0][0].artwork_url;
      expect(reportedUrl).not.toContain('token=');

      expect(mockNavigation.goBack).toHaveBeenCalledTimes(1);
    });

    test('обрабатывает ошибку сервера 413 (слишком большой файл)', async () => {
      ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///tmp/pic.jpg',
            fileName: 'pic.jpg',
            fileSize: 4.9 * 1024 * 1024,
            mimeType: 'image/jpeg',
          },
        ],
      });

      const error413 = new Error('Изображение должно быть не больше 5 MiB');
      error413.status = 413;
      updateArtistArtwork.mockRejectedValueOnce(error413);

      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      const pickButton = renderer.root.findByProps({
        testID: 'pick-image-button',
      });
      await act(async () => {
        await pickButton.props.onPress();
      });

      const saveButton = renderer.root.findByProps({
        testID: 'save-artwork-button',
      });
      await act(async () => {
        await saveButton.props.onPress();
      });

      expect(Alert.alert).toHaveBeenCalledWith(
        'Could not save',
        expect.stringContaining('5 MB'),
      );
      const errorBanner = renderer.root.findByProps({ testID: 'error-banner' });
      expect(errorBanner).toBeDefined();
    });

    test('обрабатывает ошибку сервера 415 (неподдерживаемый формат)', async () => {
      ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///tmp/pic.jpg',
            fileName: 'pic.jpg',
            fileSize: 1024,
            mimeType: 'image/jpeg',
          },
        ],
      });

      const error415 = new Error('Неподдерживаемый формат');
      error415.status = 415;
      updateArtistArtwork.mockRejectedValueOnce(error415);

      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      const pickButton = renderer.root.findByProps({
        testID: 'pick-image-button',
      });
      await act(async () => {
        await pickButton.props.onPress();
      });

      const saveButton = renderer.root.findByProps({
        testID: 'save-artwork-button',
      });
      await act(async () => {
        await saveButton.props.onPress();
      });

      expect(Alert.alert).toHaveBeenCalledWith(
        'Could not save',
        expect.stringContaining('JPEG, PNG or WebP'),
      );
    });

    test('обрабатывает ошибку сервера 403 (недостаточно прав администратора)', async () => {
      ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'file:///tmp/pic.jpg',
            fileName: 'pic.jpg',
            fileSize: 1024,
            mimeType: 'image/jpeg',
          },
        ],
      });

      const error403 = new Error('Forbidden');
      error403.status = 403;
      updateArtistArtwork.mockRejectedValueOnce(error403);

      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      const pickButton = renderer.root.findByProps({
        testID: 'pick-image-button',
      });
      await act(async () => {
        await pickButton.props.onPress();
      });

      const saveButton = renderer.root.findByProps({
        testID: 'save-artwork-button',
      });
      await act(async () => {
        await saveButton.props.onPress();
      });

      expect(Alert.alert).toHaveBeenCalledWith(
        'Could not save',
        expect.stringContaining('Administrator access'),
      );
    });
  });

  describe('Delete / Remove Action', () => {
    test('удаляет изображение после подтверждения в диалоге Alert и сбрасывает artwork', async () => {
      const onArtworkUpdated = jest.fn();
      deleteArtistArtwork.mockResolvedValueOnce({
        status: 'removed',
        artist_id: sampleArtist.id,
      });

      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
          onArtworkUpdated,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      const removeBtn = renderer.root.findByProps({
        testID: 'remove-artwork-button',
      });
      await act(async () => {
        removeBtn.props.onPress();
      });

      // Dialog confirmation requested
      expect(Alert.alert).toHaveBeenCalledWith(
        'Remove artwork?',
        'The default artwork will be shown.',
        expect.any(Array),
      );

      const alertButtons = Alert.alert.mock.calls[0][2];
      const deleteConfirm = alertButtons.find((btn) => btn.text === 'Remove');
      expect(deleteConfirm).toBeDefined();

      await act(async () => {
        await deleteConfirm.onPress();
      });

      expect(deleteArtistArtwork).toHaveBeenCalledWith(sampleArtist.id);
      expect(onArtworkUpdated).toHaveBeenCalledWith({
        artwork_version: 0,
        artwork_url: null,
      });
      expect(mockNavigation.goBack).toHaveBeenCalledTimes(1);
    });

    test('обрабатывает отказ от удаления в диалоге Alert', async () => {
      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      const removeBtn = renderer.root.findByProps({
        testID: 'remove-artwork-button',
      });
      await act(async () => {
        removeBtn.props.onPress();
      });

      const alertButtons = Alert.alert.mock.calls[0][2];
      const cancelBtn = alertButtons.find((btn) => btn.text === 'Cancel');
      expect(cancelBtn).toBeDefined();

      expect(deleteArtistArtwork).not.toHaveBeenCalled();
      expect(mockNavigation.goBack).not.toHaveBeenCalled();
    });

    test('обрабатывает ошибку сервера 403 при удалении', async () => {
      const error403 = new Error('Forbidden');
      error403.status = 403;
      deleteArtistArtwork.mockRejectedValueOnce(error403);

      const route = {
        params: {
          artistId: sampleArtist.id,
          artist: sampleArtist,
        },
      };

      let renderer;
      await act(async () => {
        renderer = TestRenderer.create(
          <ArtistArtworkEditScreen route={route} navigation={mockNavigation} currentUser={adminUser} />,
        );
      });

      const removeBtn = renderer.root.findByProps({
        testID: 'remove-artwork-button',
      });
      await act(async () => {
        removeBtn.props.onPress();
      });

      const alertButtons = Alert.alert.mock.calls[0][2];
      const deleteConfirm = alertButtons.find((btn) => btn.text === 'Remove');

      await act(async () => {
        await deleteConfirm.onPress();
      });

      expect(Alert.alert).toHaveBeenCalledWith(
        'Could not remove',
        expect.stringContaining('Administrator access'),
      );
      expect(mockNavigation.goBack).not.toHaveBeenCalled();
    });
  });
});
