import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ActionSheetIOS, Alert, DeviceEventEmitter, TouchableOpacity } from 'react-native';
import TrackEditScreen from '../TrackEditScreen';
import TrackEditSearchSheet from '../TrackEditSearchSheet';
import { authFetch } from '../../../shared/api/api';
import { translateMessage } from '../../../shared/localization/translations';

jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  authFetch: jest.fn(),
  parseApiErrorMessage: (err, fallback) => fallback,
}));

jest.mock('../../../shared/storage/settings', () => ({
  getSettings: jest.fn(() => ({ accentColor: '#FFDAB9' })),
  addSettingsListener: jest.fn(() => () => {}),
}));

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('../../../shared/components/ArtistCreditsEditor', () => 'ArtistCreditsEditor');
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
}));

describe('TrackEditScreen - Stage 8 Slice 6 track normalization & identity', () => {
  const mockNavigation = {
    goBack: jest.fn(),
  };

  const pressAction = (root, label) => {
    const button = root.findAllByType(TouchableOpacity)
      .find((item) => item.props.accessibilityLabel === label || item.props.children?.props?.children === label);
    return act(async () => button.props.onPress());
  };

  const openDelete = async (root) => {
    await pressAction(root, 'Actions');
    const [menu, select] = ActionSheetIOS.showActionSheetWithOptions.mock.calls.at(-1);
    expect(menu.destructiveButtonIndex).toBe(menu.options.indexOf('Delete Track'));
    await act(async () => select(menu.destructiveButtonIndex));
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation(() => {});
    jest.spyOn(Alert, 'alert');
  });

  afterEach(() => {
    Alert.alert.mockRestore();
    ActionSheetIOS.showActionSheetWithOptions.mockRestore();
  });

  describe('private lyrics requests', () => {
    let renderer;
    let network;
    beforeEach(() => {
      network = jest.spyOn(global, 'fetch').mockRejectedValue(new Error('Unexpected direct request'));
    });
    afterEach(() => {
      act(() => renderer?.unmount());
      network.mockRestore();
    });

    test.each(['empty', 'error', 'offline'])('a Puuk %s response never triggers a provider request', async result => {
      if (result === 'offline') authFetch.mockRejectedValueOnce(new Error('offline'));
      else authFetch.mockResolvedValueOnce({ ok: result === 'empty', json: async () => [] });
      await act(async () => {
        renderer = TestRenderer.create(
          <TrackEditSearchSheet kind="lyrics" initialQuery="Artist & Song" onClose={jest.fn()} />,
        );
      });
      const expected = translateMessage(result === 'empty' ? 'noSearchResults' : 'lyricsSearchFailed', 'en');
      expect(renderer.root.findByProps({ children: expected })).toBeTruthy();
      expect(authFetch).toHaveBeenCalledTimes(1);
      expect(authFetch).toHaveBeenCalledWith('/api/lyrics/search?q=Artist%20%26%20Song',
        expect.objectContaining({ cache: 'no-store', retry: 0, signal: expect.anything() }));
      expect(network).not.toHaveBeenCalled();
    });

    test.each([true, false])('karaoke by ID stays on Puuk, import success %s', async ok => {
      const track = { id: 'song', title: 'Track', artist: 'Artist' };
      authFetch
        .mockResolvedValueOnce({ ok: true, json: async () => track })
        .mockResolvedValueOnce({ ok: true, json: async () => [{ id: 33, hasWordSync: true, syncedLyrics: 'Lyrics' }] })
        .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
        .mockResolvedValueOnce({ ok, json: async () => ({}) });
      await act(async () => {
        renderer = TestRenderer.create(<TrackEditScreen route={{ params: { track } }} navigation={mockNavigation} />);
      });
      const { root } = renderer;
      const tab = root.findAllByType(TouchableOpacity)
        .find(node => node.props.accessibilityRole === 'tab' && node.props.children.props.children === 'Lyrics');
      act(() => tab.props.onPress());
      await pressAction(root, 'Find Lyrics');
      let apply = root.findByProps({ children: 'Apply' }).parent;
      while (apply.type !== TouchableOpacity) apply = apply.parent;
      act(() => apply.props.onPress());
      await pressAction(root, 'Save Changes');
      expect(authFetch).toHaveBeenCalledTimes(4);
      expect(authFetch).toHaveBeenLastCalledWith('/api/tracks/song/word-lyrics/import-lrclib',
        expect.objectContaining({ method: 'POST', body: { lrclib_id: 33 } }));
      expect(network).not.toHaveBeenCalled();
      expect(Alert.alert.mock.lastCall[1]).toBe(translateMessage(ok ? 'trackUpdated' : 'karaokeImportFailed', 'en'));
    });
  });

  test('поиск из обеих вкладок подставляет данные в один черновик', async () => {
    const track = { id: 'example', title: 'Track', artist: 'Artist' };
    authFetch
      .mockResolvedValueOnce({ ok: true, json: async () => track })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ title: 'Found title', artist: 'Found artist', album: 'Found album', track_number: 4 }],
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [{ trackName: 'Found title', syncedLyrics: '[00:01.00]Found lyrics' }],
      })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) });

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackEditScreen
          route={{ params: { track } }}
          navigation={mockNavigation}
        />,
      );
    });

    await pressAction(renderer.root, 'Find Details');
    expect(authFetch).toHaveBeenLastCalledWith('/api/metadata/search?q=Artist%20Track', expect.objectContaining({ signal: expect.anything() }));
    const applyResult = async () => {
      const applyText = renderer.root.findByProps({ children: 'Apply' });
      let button = applyText.parent;
      while (button.type !== TouchableOpacity) button = button.parent;
      await act(async () => button.props.onPress());
    };
    await applyResult();

    const lyricsTab = renderer.root.findAllByType(TouchableOpacity)
      .find((button) => button.props.accessibilityRole === 'tab' && button.props.children.props.children === 'Lyrics');
    await act(async () => lyricsTab.props.onPress());
    await pressAction(renderer.root, 'Find Lyrics');
    expect(authFetch).toHaveBeenLastCalledWith('/api/lyrics/search?q=Found%20artist%20Found%20title', expect.objectContaining({ signal: expect.anything() }));
    await applyResult();
    await pressAction(renderer.root, 'Save Changes');

    expect(authFetch).toHaveBeenLastCalledWith(
      '/api/tracks/example',
      expect.objectContaining({
        method: 'PATCH',
        body: expect.objectContaining({
          title: 'Found title',
          album: 'Found album',
          album_track_position: 4,
          lyrics: '[00:01.00]Found lyrics',
        }),
      }),
    );
    await act(async () => renderer.unmount());
  });

  test('использует канонический URL для legacy track_id, сохраняет поля и эмитит оба ID в PUUK_TRACK_UPDATED', async () => {
    const routeTrack = {
      track_id: 'legacy-edit-123',
      title: 'Legacy Edit Song',
      artist: 'Artist Edit',
      album: 'Edit Album',
      custom_prop: 'preserved_tag_value',
    };

    // 1. Initial track details fetch
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        lyrics: '[00:01.00]Edited lyrics',
      }),
    });

    // 2. PATCH save response
    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'updated' }),
    });

    const listener = jest.fn();
    const sub = DeviceEventEmitter.addListener('PUUK_TRACK_UPDATED', listener);

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackEditScreen
          route={{ params: { track: routeTrack } }}
          navigation={mockNavigation}
        />,
      );
    });

    // Verify GET used canonical identifier 'legacy-edit-123'
    expect(authFetch).toHaveBeenCalledWith('/api/tracks/legacy-edit-123');

    // Trigger Save
    await pressAction(renderer.root, 'Save Changes');

    // Verify PATCH used canonical identifier
    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/legacy-edit-123',
      expect.objectContaining({
        method: 'PATCH',
        body: expect.objectContaining({
          title: 'Legacy Edit Song',
          album: 'Edit Album',
        }),
      }),
    );

    // Verify PUUK_TRACK_UPDATED event payload
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'legacy-edit-123',
        track_id: 'legacy-edit-123',
        title: 'Legacy Edit Song',
        artist: 'Artist Edit',
        custom_prop: 'preserved_tag_value', // preserved fields
      }),
    );

    expect(Alert.alert).toHaveBeenCalledWith(
      'Success',
      'Track metadata and cover updated successfully',
      expect.any(Array),
    );
    const okButton = Alert.alert.mock.calls[0][2][0];
    okButton.onPress();
    expect(mockNavigation.goBack).toHaveBeenCalled();

    sub.remove();
  });

  test('корректно обрабатывает числовой ID 0 для GET, PATCH и событий', async () => {
    const zeroTrack = {
      id: 0,
      title: 'Zero Song',
      artist: 'Zero Artist',
    };

    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ lyrics: '' }),
    });

    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'updated' }),
    });

    const listener = jest.fn();
    const sub = DeviceEventEmitter.addListener('PUUK_TRACK_UPDATED', listener);

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackEditScreen
          route={{ params: { track: zeroTrack } }}
          navigation={mockNavigation}
        />,
      );
    });

    expect(authFetch).toHaveBeenCalledWith('/api/tracks/0');

    await pressAction(renderer.root, 'Save Changes');

    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/0',
      expect.objectContaining({ method: 'PATCH' }),
    );
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 0,
        track_id: 0,
        title: 'Zero Song',
      }),
    );

    sub.remove();
  });

  test('удаление трека отправляет DELETE по каноническому URL и эмитит PUUK_TRACK_DELETED', async () => {
    const routeTrack = {
      track_id: 'legacy-del-42',
      title: 'Track to Delete',
    };

    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({}),
    });

    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'deleted' }),
    });

    const deleteListener = jest.fn();
    const sub = DeviceEventEmitter.addListener(
      'PUUK_TRACK_DELETED',
      deleteListener,
    );

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackEditScreen
          route={{ params: { track: routeTrack } }}
          navigation={mockNavigation}
        />,
      );
    });

    await openDelete(renderer.root);

    expect(Alert.alert).toHaveBeenCalledWith(
      'Delete Track',
      expect.stringContaining('Track to Delete'),
      expect.any(Array),
    );

    const alertButtons = Alert.alert.mock.calls[0][2];
    const confirmDelete = alertButtons.find((b) => b.text === 'Delete');
    expect(confirmDelete).toBeDefined();

    await act(async () => {
      await confirmDelete.onPress();
    });

    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/legacy-del-42',
      expect.objectContaining({ method: 'DELETE' }),
    );

    expect(deleteListener).toHaveBeenCalledWith({
      id: 'legacy-del-42',
      track_id: 'legacy-del-42',
    });
    expect(mockNavigation.goBack).toHaveBeenCalled();

    sub.remove();
  });

  test('отклоняет операции сохранения и удаления при невалидном идентификаторе трека', async () => {
    const invalidTrack = { id: '', track_id: '   ' };

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackEditScreen
          route={{ params: { track: invalidTrack } }}
          navigation={mockNavigation}
        />,
      );
    });

    // Did not send initial fetch details
    expect(authFetch).not.toHaveBeenCalled();

    // Try save
    await pressAction(renderer.root, 'Save Changes');

    expect(authFetch).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith(
      'Error',
      'Invalid track identifier',
    );

    await openDelete(renderer.root);

    expect(authFetch).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith(
      'Error',
      'Invalid track identifier',
    );
  });

  describe('App.js PUUK_TRACK_UPDATED/DELETED event reconciliation', () => {
    // Import helper directly to test reconciliation logic matching App.js
    const {
      areTrackIdsEqual,
      getTrackId,
    } = require('../../../shared/domain/trackAdapter');

    test('reconciles PUUK_TRACK_UPDATED across id and track_id forms without false matches on missing IDs', () => {
      const stateTracks = [
        { id: 'track-1', title: 'Song 1 Old' },
        { track_id: 'track-2', title: 'Song 2 Old' },
      ];

      // Update for track-2 sent with canonical id
      const updatePayload1 = { id: 'track-2', title: 'Song 2 Updated' };
      const next1 = stateTracks.map((t) =>
        areTrackIdsEqual(t, updatePayload1) ? { ...t, ...updatePayload1 } : t,
      );
      expect(next1[1].title).toBe('Song 2 Updated');
      expect(next1[0].title).toBe('Song 1 Old');

      // Update sent with missing identity is rejected
      const invalidUpdate = { title: 'Corrupt' };
      expect(getTrackId(invalidUpdate)).toBeNull();

      // No false match on null/missing IDs
      expect(areTrackIdsEqual({ id: null }, invalidUpdate)).toBe(false);
      expect(areTrackIdsEqual({ id: 'track-1' }, invalidUpdate)).toBe(false);
    });

    test('reconciles PUUK_TRACK_DELETED across id and track_id forms', () => {
      const stateTracks = [
        { id: 'del-1', title: 'Track 1' },
        { track_id: 'del-2', title: 'Track 2' },
        { id: 0, title: 'Zero Track' },
      ];

      // Delete by legacy track_id payload { track_id: 'del-1' }
      const payload1 = { track_id: 'del-1' };
      const id1 = getTrackId(payload1);
      const after1 = stateTracks.filter((t) => !areTrackIdsEqual(t, id1));
      expect(after1).toHaveLength(2);
      expect(after1.map((t) => t.id ?? t.track_id)).toEqual(['del-2', 0]);

      // Delete by numeric ID 0 payload { id: 0 }
      const payloadZero = { id: 0 };
      const idZero = getTrackId(payloadZero);
      const afterZero = after1.filter((t) => !areTrackIdsEqual(t, idZero));
      expect(afterZero).toHaveLength(1);
      expect(afterZero[0].track_id).toBe('del-2');

      // Invalid payload is ignored
      const invalidPayload = { id: '' };
      expect(getTrackId(invalidPayload)).toBeNull();
    });
  });

  test('отображает и сохраняет позицию трека в альбоме (track_number и album_track_position)', async () => {
    const routeTrack = {
      id: 'pos-edit-456',
      title: 'Position Song',
      artist: 'Position Artist',
      album: 'Position Album',
      track_number: '2/10',
      album_track_position: 2,
    };

    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        track_number: '2/10',
        album_track_position: 2,
      }),
    });

    authFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ status: 'updated' }),
    });

    const listener = jest.fn();
    const sub = DeviceEventEmitter.addListener('PUUK_TRACK_UPDATED', listener);

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackEditScreen
          route={{ params: { track: routeTrack } }}
          navigation={mockNavigation}
        />,
      );
    });

    const posInput = renderer.root.findByProps({ accessibilityLabel: 'Position in Album' });
    expect(posInput.props.value).toBe('2/10');

    // Change position to 5/10
    await act(async () => {
      posInput.props.onChangeText('5/10');
    });

    // Trigger Save
    await pressAction(renderer.root, 'Save Changes');

    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/pos-edit-456',
      expect.objectContaining({
        method: 'PATCH',
        body: expect.objectContaining({
          track_number: '5/10',
          album_track_position: 5,
        }),
      }),
    );

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'pos-edit-456',
        track_number: '5/10',
        album_track_position: 5,
      }),
    );
    sub.remove();
  });
});
