import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { FlatList, Alert, TouchableOpacity } from 'react-native';
import PlaylistScreen from '../PlaylistScreen';
import { authFetch } from '../../../shared/api/api';
import { readPlayableIds, refreshPlayableIds } from '../../../offline';
import { isCollectionSaved, removeOfflineCollection, saveOfflineCollection } from '../../../offline/collections';
import { TrackCardContext } from '../../../shared/components/TrackCard';
import CollectionDownloadIcon from '../../../shared/components/CollectionDownloadIcon';
import CollectionOptions from '../../../shared/components/CollectionOptions';

jest.mock('../../../shared/api/api', () => ({
  SERVER_URL: 'https://puuk.app',
  authFetch: jest.fn(),
}));

jest.mock('../../../shared/storage/settings', () => ({
  getSettings: jest.fn(() => ({ accentColor: '#FFDAB9' })),
  addSettingsListener: jest.fn(() => () => {}),
}));

jest.mock('../../../shared/media/CoverImage', () => jest.fn(() => null));

const mockSession = {};
const mockListeners = new Set();
let mockSnapshot;
jest.mock('../../../offline', () => ({
  FAVORITES_COLLECTION: { kind: 'favorites', collectionId: 'favorites' },
  getOfflineSession: () => mockSession,
  isOfflineSessionCurrent: value => value === mockSession,
  readCollection: async () => mockSnapshot,
  readPlayableIds: jest.fn(async () => new Set()),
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

test('mounted playlist reflects a newly committed offline snapshot when connectivity returns', async () => {
  mockSnapshot = { tracks: [{ id: 'b' }, { id: 'a' }] };
  authFetch.mockResolvedValue({ ok: false, status: 503 });
  const props = {
    route: { params: { playlistId: 'saved', playlistName: 'Saved' } },
    navigation: { goBack() {} }, onPlayTrackList() {},
  };
  let renderer;
  await act(async () => { renderer = TestRenderer.create(<PlaylistScreen {...props} />); });
  try {
    const tracks = () => renderer.root.findByType(FlatList).props.data.map(({ id }) => id);
    expect(tracks()).toEqual(['b', 'a']);
    mockSnapshot = { tracks: [{ id: 'a' }, { id: 'c' }, { id: 'b' }, { id: 'a' }] };
    await act(async () => {
      mockListeners.forEach(listener => listener({ type: 'collection', kind: 'playlist', collectionId: 'saved', session: mockSession }));
    });
    expect(tracks()).toEqual(['a', 'c', 'b', 'a']);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('favorites download the entire list and only highlight when all tracks are playable', async () => {
  readPlayableIds.mockClear();
  readPlayableIds.mockResolvedValueOnce(new Set(['0']));
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <TrackCardContext.Provider value={{ toggleLike: jest.fn() }}>
        <PlaylistScreen
          route={{
            params: {
              playlistId: 'favorites',
              playlistName: 'Favorites',
              tracks: [
                { id: 0, title: 'Ready', coverArt: 'ready-cover' },
                { id: 1, title: 'Pending', coverArt: 'pending-cover' },
                { id: 2, title: 'Unchanged', coverArt: 'unchanged-cover' },
              ],
            },
          }}
          navigation={{ goBack() {} }}
        />
      </TrackCardContext.Provider>,
    );
  });
  try {
    const button = (label) => renderer.root.findAllByType(TouchableOpacity)
      .find((node) => node.props.accessibilityLabel === label);
    expect(readPlayableIds).toHaveBeenCalledTimes(1);
    expect(readPlayableIds).toHaveBeenCalledWith(mockSession, ['0', '1', '2'], expect.any(Object));
    for (const title of ['Ready', 'Pending', 'Unchanged']) {
      expect(button(`${title} downloaded`)).toBeUndefined();
      expect(button(`Download ${title}`)).toBeUndefined();
    }
    expect(button('Remove from Favorites')).toBeUndefined();
    const icon = () => renderer.root.findByType(CollectionDownloadIcon);
    expect(icon().props.complete).toBe(false);
    expect(button('Download playlist').props.disabled).toBe(false);
    await act(async () => button('Download playlist').props.onPress());
    expect(saveOfflineCollection).toHaveBeenCalledWith(
      mockSession,
      { kind: 'favorites', collectionId: 'favorites' },
      expect.objectContaining({ tracks: renderer.root.findByType(FlatList).props.data }),
      expect.objectContaining({ includeExcluded: true, replaceSnapshot: false }),
    );
    expect(icon().props.complete).toBe(false);

    refreshPlayableIds.mockResolvedValueOnce({ readyIds: new Set(['0', '1', '2']), changedIds: ['1', '2'] });
    await act(async () => {
      mockListeners.forEach((listener) =>
        listener({ type: 'published', session: mockSession, trackId: '2' }),
      );
    });
    expect(icon().props.complete).toBe(true);
    expect(button('Playlist downloaded').props.disabled).toBe(true);

    refreshPlayableIds.mockResolvedValueOnce({ readyIds: new Set(['1', '2']), changedIds: ['0'] });
    await act(async () => {
      mockListeners.forEach((listener) =>
        listener({ type: 'download-excluded', session: mockSession, trackId: '0' }),
      );
    });
    expect(icon().props.complete).toBe(false);
    expect(button('Download playlist').props.disabled).toBe(false);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('playback feedback reuses only the exact favorites shown without pending edits', async () => {
  mockSnapshot = null;
  const favorites = [{ id: 1, title: 'One', artists: [{ id: 1, name: 'First' }] }, { id: 2, title: 'Two' }];
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <PlaylistScreen route={{ params: { playlistId: 'favorites' } }} navigation={{ goBack() {} }} />,
    );
  });
  const tracks = () => renderer.root.findByType(FlatList).props.data;
  const read = jest.fn(data => data);
  const send = (data = favorites, overlay = [], bodyKey) => act(async () => {
    const event = {
      type: 'ratings-refreshed', session: mockSession, bodyKey,
      get favorites() { return read(data); },
      unchangedPlayback: !overlay.length, overlay,
    };
    mockListeners.forEach(listener => listener(event));
  });
  try {
    const key = {};
    await send(favorites, [], key);
    const original = tracks();
    expect(original.map(t => t.id)).toEqual([1, 2]);
    readPlayableIds.mockClear();
    read.mockClear();
    await send(favorites, [], key);
    expect(read).not.toHaveBeenCalled();
    expect(tracks()).toBe(original);
    await send(JSON.parse(JSON.stringify(favorites)));
    expect(tracks()).toBe(original);
    expect(readPlayableIds).not.toHaveBeenCalled();
    const revised = { ...favorites[0], artists: [{ id: 1, name: 'Edited' }] };
    await send([revised, favorites[1]]);
    expect(tracks()[0].artists[0].name).toBe('Edited');
    await send(favorites, [{ trackId: '1', rating: 'dislike', state: 'pending' }]);
    expect(tracks().map(t => t.id)).toEqual([2]);
    await send();
    expect(tracks().map(t => t.id)).toEqual([1, 2]);
    await send([...favorites].reverse());
    expect(tracks().map(t => t.id)).toEqual([2, 1]);
  } finally {
    await act(async () => renderer.unmount());
  }
});

test('ordinary playlists expose download removal in the header menu after saving', async () => {
  mockSnapshot = null;
  isCollectionSaved.mockResolvedValue(false);
  const tracks = [{ id: '1', cover_color: '#123456' }, { id: '2' }];
  authFetch.mockResolvedValue({
    ok: true,
    json: async () => ({ playlist: { user_id: 7, name: 'Road trip' }, tracks }),
  });
  let renderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <PlaylistScreen
        route={{ params: { playlistId: 'saved' } }}
        currentUser={{ id: 7 }}
        navigation={{ goBack() {} }}
      />,
    );
  });
  try {
    const button = (label) => renderer.root.findAllByType(TouchableOpacity)
      .find(({ props }) => props.accessibilityLabel === label);
    const options = () => renderer.root.findByType(CollectionOptions).props;
    await act(async () => button('Download playlist').props.onPress());
    const key = { kind: 'playlist', collectionId: 'saved' };
    expect(saveOfflineCollection).toHaveBeenLastCalledWith(
      mockSession, key, {
        title: 'Road trip',
        tracks: renderer.root.findByType(FlatList).props.data,
      },
      { includeExcluded: true },
    );
    expect(options().actions.map(({ id }) => id)).toEqual(['edit', 'delete', 'remove_download']);
    expect(renderer.root.findByType(CollectionDownloadIcon).props.complete).toBe(false);
    refreshPlayableIds.mockResolvedValueOnce({ readyIds: new Set(['1', '2']), changedIds: ['1', '2'] });
    await act(async () => {
      mockListeners.forEach((listener) => listener({ type: 'published', session: mockSession, trackId: '2' }));
    });
    expect(button('Playlist downloaded').props.disabled).toBe(true);
    await act(async () => options().onSelect('remove_download'));
    expect(removeOfflineCollection).toHaveBeenCalledWith(mockSession, key);
    expect(button('Download playlist').props.disabled).toBe(false);
  } finally {
    await act(async () => renderer.unmount());
    isCollectionSaved.mockResolvedValue(true);
  }
});
