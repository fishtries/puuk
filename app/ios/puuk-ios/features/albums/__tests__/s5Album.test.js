import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { FlatList, TouchableOpacity } from 'react-native';
import AlbumScreen from '../AlbumScreen';
import CollectionOptions from '../../../shared/components/CollectionOptions';
import { authFetch } from '../../../shared/api/api';
import { readPlayableIds, refreshPlayableIds } from '../../../offline';
import { isCollectionSaved, removeOfflineCollection, saveOfflineCollection } from '../../../offline/collections';

jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  authFetch: jest.fn(),
}));

jest.mock('../../../shared/storage/settings', () => ({
  getSettings: jest.fn(() => ({ accentColor: '#FFDAB9' })),
  addSettingsListener: jest.fn(() => () => {}),
}));

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');

const mockSession = {};
const mockListeners = new Set();
let mockSnapshot;
jest.mock('../../../offline', () => ({
  FAVORITES_COLLECTION: { kind: 'favorites', collectionId: 'favorites' },
  getOfflineSession: () => mockSession,
  isOfflineSessionCurrent: value => value === mockSession,
  readCollection: async () => mockSnapshot,
  readPlayableIds: jest.fn(async (_, ids) => new Set(ids)),
  refreshPlayableIds: jest.fn(),
  watchPlayableFiles: () => ({ close() {} }),
  subscribeOfflineIndex: listener => {
    mockListeners.add(listener);
    return () => mockListeners.delete(listener);
  },
}));
jest.mock('../../../offline/collections', () => ({
  isCollectionSaved: jest.fn(async () => true),
  saveOfflineCollection: jest.fn(async () => true),
  removeOfflineCollection: jest.fn(async () => true),
}));
jest.mock('@react-navigation/native', () => {
  const React = require('react');
  return { useFocusEffect: cb => React.useEffect(cb, [cb]) };
});

test('mounted album reflects a newly committed offline snapshot when connectivity returns', async () => {
  mockSnapshot = { tracks: [{ id: 'b' }, { id: 'a' }] };
  authFetch.mockResolvedValue({ ok: false, status: 503 });
  const props = {
    route: { params: { albumId: 'saved', albumTitle: 'Saved' } },
    navigation: { goBack() {} }, onPlayTrackList() {},
  };
  let renderer;
  await act(async () => { renderer = TestRenderer.create(<AlbumScreen {...props} />); });
  try {
    const tracks = () => renderer.root.findByType(FlatList).props.data.map(({ id }) => id);
    expect(tracks()).toEqual(['b', 'a']);
    mockSnapshot = { tracks: [{ id: 'a' }, { id: 'c' }, { id: 'b' }, { id: 'a' }] };
    await act(async () => {
      mockListeners.forEach(listener => listener({ type: 'collection', kind: 'album', collectionId: 'saved', session: mockSession }));
    });
    expect(tracks()).toEqual(['a', 'c', 'b', 'a']);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('album skips unrelated offline events and coalesces updates during a read', async () => {
  mockSnapshot = { tracks: [{ id: 0 }, { id: 0 }] };
  authFetch.mockResolvedValue({ ok: false, status: 503 });
  const emit = (event) =>
    mockListeners.forEach((listener) => listener({ session: mockSession, ...event }));
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <AlbumScreen
        route={{ params: { albumId: 'saved', albumTitle: 'Saved' } }}
        navigation={{ goBack() {} }}
      />,
    );
  });
  try {
    readPlayableIds.mockClear();
    refreshPlayableIds.mockClear();
    await act(async () => {
      emit({ type: 'published', mediaKey: { trackId: 'other' } });
      emit({ type: 'collection', kind: 'playlist', collectionId: 'saved' });
      emit({ type: 'missing', session: {}, mediaKey: { trackId: '0' } });
    });
    expect(readPlayableIds).not.toHaveBeenCalled();
    expect(refreshPlayableIds).not.toHaveBeenCalled();

    let finishRead;
    refreshPlayableIds.mockImplementationOnce(
      () => new Promise((resolve) => { finishRead = resolve; }),
    );
    readPlayableIds.mockResolvedValueOnce(new Set(['0']));
    await act(async () => {
      emit({ type: 'published', mediaKey: { trackId: '0' } });
      emit({ type: 'version', trackId: '0' });
      emit({ type: 'missing' });
    });
    expect(refreshPlayableIds).toHaveBeenCalledTimes(1);
    expect(refreshPlayableIds).toHaveBeenCalledWith(mockSession, new Set(['0']), ['0'], expect.any(Object));
    expect(readPlayableIds).not.toHaveBeenCalled();

    await act(async () => {
      finishRead({ readyIds: new Set(), changedIds: ['0'] });
    });
    expect(refreshPlayableIds).toHaveBeenCalledTimes(1);
    expect(readPlayableIds).toHaveBeenCalledTimes(1);
    expect(readPlayableIds).toHaveBeenCalledWith(mockSession, ['0'], expect.any(Object));
    const downloaded = renderer.root.findAllByType(TouchableOpacity)
      .find(({ props }) => props.accessibilityLabel === 'Album downloaded');
    expect(downloaded.props.disabled).toBe(true);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('download button saves the whole album and removal is available in its menu', async () => {
  mockSnapshot = null;
  isCollectionSaved.mockResolvedValue(false);
  readPlayableIds.mockResolvedValue(new Set(['1']));
  authFetch.mockResolvedValue({
    ok: true,
    json: async () => ({
      album: { id: 'release', title: 'Release' },
      tracks: [{ id: '1', cover_color: '#d39226' }, { id: '2' }],
    }),
  });
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <AlbumScreen
        route={{ params: { albumId: 'release' } }}
        navigation={{ goBack() {} }}
      />,
    );
  });
  try {
    const button = (label) => renderer.root.findAllByType(TouchableOpacity)
      .find(({ props }) => props.accessibilityLabel === label);
    await act(async () => button('Download album').props.onPress());
    const key = { kind: 'album', collectionId: 'release' };
    expect(saveOfflineCollection).toHaveBeenLastCalledWith(
      mockSession, key, {
        title: 'Release',
        tracks: renderer.root.findByType(FlatList).props.data,
      },
      { includeExcluded: true },
    );
    expect(button('Album downloaded')).toBeUndefined();
    const menu = renderer.root.findByType(CollectionOptions);
    expect(menu.props.actions.map(({ id }) => id)).toContain('remove_download');

    refreshPlayableIds.mockResolvedValueOnce({ readyIds: new Set(['1', '2']), changedIds: ['2'] });
    await act(async () => {
      mockListeners.forEach((listener) => listener({
        type: 'published', session: mockSession, trackId: '2',
      }));
    });
    expect(button('Album downloaded').props.disabled).toBe(true);

    await act(async () => menu.props.onSelect('remove_download'));
    expect(removeOfflineCollection).toHaveBeenCalledWith(mockSession, key);
    expect(button('Download album').props.disabled).toBe(false);
  } finally {
    await act(async () => renderer.unmount());
    isCollectionSaved.mockResolvedValue(true);
    readPlayableIds.mockImplementation(async (_, ids) => new Set(ids));
  }
});
