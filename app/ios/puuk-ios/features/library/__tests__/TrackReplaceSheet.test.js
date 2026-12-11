import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Switch, TextInput, TouchableOpacity } from 'react-native';
import TrackReplaceSheet from '../TrackReplaceSheet';
import { authFetch } from '../../../shared/api/api';
import { requireOptionalNativeModule } from 'expo';

jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  authFetch: jest.fn(),
  parseApiErrorMessage: (err, fallback) => err?.detail?.message || fallback,
  getAuthSessionGeneration: () => 1,
  getAuthToken: async () => 'tok',
  getCachedUser: () => ({ id: 1 }),
  getCachedAuthToken: () => 'tok',
  addSessionListener: () => () => {},
}));

jest.mock('../../../shared/storage/settings', () => ({
  t: (key) => key,
}));

jest.mock('../../../shared/localization/useLanguage', () => ({
  useLanguage: () => 'ru',
  useTranslation: () => (key) => key,
}));

jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));

jest.mock('expo', () => ({
  requireOptionalNativeModule: jest.fn(() => null),
}));

describe('TrackReplaceSheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('отправляет JSON при замене ссылкой и вызывает onReplaced', async () => {
    const replacedTrack = { id: 'track-1', title: 'Track 1', format: 'flac' };
    authFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ status: 'success', track: replacedTrack }),
    });
    const onReplaced = jest.fn();

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackReplaceSheet
          trackId="track-1"
          accentColor="#FFDAB9"
          onClose={jest.fn()}
          onReplaced={onReplaced}
        />,
      );
    });

    const input = renderer.root.findByType(TextInput);
    await act(async () => {
      input.props.onChangeText('https://youtu.be/dQw4w9WgXcQ');
    });

    const submit = renderer.root
      .findAllByType(TouchableOpacity)
      .find((b) => b.props.accessibilityLabel === 'replaceTrackAction');
    await act(async () => {
      await submit.props.onPress();
    });

    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/track-1/replace',
      expect.objectContaining({
        method: 'POST',
        timeout: 180000,
        body: {
          url: 'https://youtu.be/dQw4w9WgXcQ',
          metadata_mode: 'keep',
        },
      }),
    );
    expect(onReplaced).toHaveBeenCalledWith(replacedTrack);
    await act(async () => renderer.unmount());
  });

  test('отправляет FormData при замене файлом и передаёт metadata_mode=from_audio при выключении тумблера', async () => {
    requireOptionalNativeModule.mockReturnValueOnce({
      getDocumentAsync: jest.fn(async () => ({
        canceled: false,
        assets: [
          {
            uri: 'file:///tmp/upgrade.flac',
            name: 'upgrade.flac',
            mimeType: 'audio/flac',
            size: 2048,
          },
        ],
      })),
    });
    const replacedTrack = { id: 'track-2', title: 'New Tags', format: 'flac' };
    authFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ status: 'success', track: replacedTrack }),
    });
    const onReplaced = jest.fn();

    let renderer;
    await act(async () => {
      renderer = TestRenderer.create(
        <TrackReplaceSheet
          trackId="track-2"
          accentColor="#FFDAB9"
          onClose={jest.fn()}
          onReplaced={onReplaced}
        />,
      );
    });

    const fileTab = renderer.root
      .findAllByType(TouchableOpacity)
      .find((b) => b.props.accessibilityRole === 'tab' && b.props.accessibilityState?.selected === false);
    await act(async () => {
      fileTab.props.onPress();
    });

    const pickBtn = renderer.root
      .findAllByType(TouchableOpacity)
      .find((b) => b.props.accessibilityLabel === 'replaceTrackChooseFile');
    await act(async () => {
      await pickBtn.props.onPress();
    });

    const toggle = renderer.root.findByType(Switch);
    await act(async () => {
      toggle.props.onValueChange(false);
    });

    const submit = renderer.root
      .findAllByType(TouchableOpacity)
      .find((b) => b.props.accessibilityLabel === 'replaceTrackAction');
    await act(async () => {
      await submit.props.onPress();
    });

    expect(authFetch).toHaveBeenCalledWith(
      '/api/tracks/track-2/replace',
      expect.objectContaining({
        method: 'POST',
        timeout: 180000,
        body: expect.any(FormData),
      }),
    );
    const sentBody = authFetch.mock.calls[0][1].body;
    expect(sentBody.get('metadata_mode')).toBe('from_audio');
    expect(onReplaced).toHaveBeenCalledWith(replacedTrack);
    await act(async () => renderer.unmount());
  });
});
