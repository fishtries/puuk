import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ActionSheetIOS, Alert, DeviceEventEmitter, Modal, TouchableOpacity } from 'react-native';
import TrackEditScreen from '../TrackEditScreen';
import AlbumEditScreen from '../../albums/AlbumEditScreen';
import { setTrackArtists, setAlbumArtists } from '../../../shared/api/artistCredits';
import { authFetch } from '../../../shared/api/api';
import * as ImagePicker from 'expo-image-picker';
import 'react-native-gesture-handler/jestSetup';

jest.mock('../../../shared/api/artistCredits', () => ({ setTrackArtists: jest.fn(), setAlbumArtists: jest.fn() }));
jest.mock('../../../shared/api/artists', () => ({ getArtists: jest.fn() }));
jest.mock('../../../shared/api/api', () => ({ SERVER_URL: 'https://puuk.app', authFetch: jest.fn(), parseApiErrorMessage: (_, fallback) => fallback }));
jest.mock('../../../shared/storage/settings', () => ({ getSettings: () => ({}), addSettingsListener: () => () => {} }));
jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 47, bottom: 34, left: 0, right: 0 }),
}));
jest.mock('react-native-gesture-handler', () => ({
  ...jest.requireActual('react-native-gesture-handler'),
  GestureDetector: 'GestureDetector',
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true,
  default: { View: require('react-native').View, createAnimatedComponent: component => component },
  useAnimatedStyle: style => style(),
  useSharedValue: value => require('react').useRef({ value }).current,
  runOnJS: callback => callback,
}));
jest.mock('../../../shared/components/TrackCardSwipe', () => 'TrackCardSwipe');
jest.mock('../../../shared/components/TrackOrderEditor', () => ({
  __esModule: true, default: () => null, TrackOrderButton: () => null,
}));
jest.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: jest.fn().mockResolvedValue({ granted: false }),
  getMediaLibraryPermissionsAsync: jest.fn().mockResolvedValue({ granted: false }),
  launchImageLibraryAsync: jest.fn(),
}));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const change = async (root, placeholder, value) => act(async () => root.findByProps({ placeholder }).props.onChangeText(value));
const press = async (root, label) => {
  let button = root.findAllByType(TouchableOpacity).find((node) => node.props.accessibilityLabel === label);
  if (!button) {
    button = root.findByProps({ children: label }).parent;
    while (button && button.type !== TouchableOpacity) button = button.parent;
  }
  await act(async () => button.props.onPress());
};
beforeEach(() => {
  jest.clearAllMocks();
  ImagePicker.launchImageLibraryAsync.mockResolvedValue({
    canceled: false, assets: [{ uri: 'draft-cover', base64: 'abc', assetId: null, fileName: null }],
  });
});
afterEach(() => jest.restoreAllMocks());

test.each([
  ['track', TrackEditScreen, { track: { id: 't', title: 'Track' } }, 'Save Changes'],
  ['album', AlbumEditScreen, { albumId: 1, album: { title: 'Album' } }, 'Save album'],
])('%s keeps the selected cover after cancellation or invalid data without library permission', async (kind, Screen, params, save) => {
  const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  const sheet = jest.spyOn(ActionSheetIOS, 'showActionSheetWithOptions').mockImplementation(() => {});
  authFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
  let tree;
  await act(async () => {
    tree = TestRenderer.create(<Screen route={{ params }} navigation={{ goBack: jest.fn() }} />);
  });
  const choose = async () => {
    if (kind === 'album') return press(tree.root, 'Choose');
    await press(tree.root, 'Actions');
    const [menu, select] = sheet.mock.lastCall;
    await act(async () => select(menu.options.indexOf('Choose Photo')));
  };
  await choose();
  expect(ImagePicker.launchImageLibraryAsync).toHaveBeenCalledTimes(1);
  ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({ canceled: true, assets: null });
  await choose();
  expect(alert).not.toHaveBeenCalled();
  ImagePicker.launchImageLibraryAsync.mockResolvedValueOnce({
    canceled: false, assets: [{ uri: 'other-cover', base64: null }],
  });
  await choose();
  expect(alert).toHaveBeenCalledWith('Error', 'Failed to pick image from photo library');
  expect(ImagePicker.requestMediaLibraryPermissionsAsync).not.toHaveBeenCalled();
  expect(ImagePicker.getMediaLibraryPermissionsAsync).not.toHaveBeenCalled();
  expect(tree.root.findByProps({ source: 'draft-cover' })).toBeDefined();
  const emit = jest.spyOn(DeviceEventEmitter, 'emit');
  if (kind === 'track') {
    authFetch.mockResolvedValueOnce({ ok: true, json: async () => ({ track: { coverArt: '/api/cover/t?v=2' } }) });
  }
  await press(tree.root, save);
  if (kind === 'track') {
    expect(emit).toHaveBeenCalledWith('PUUK_TRACK_UPDATED', expect.objectContaining({ coverArt: '/api/cover/t?v=2' }));
  }
  expect(authFetch.mock.calls.find(([, options]) => options?.method === 'PATCH')[1].body)
    .toMatchObject({ cover_action: 'replace', cover_base64: 'data:image/jpeg;base64,abc' });
  await act(async () => tree.unmount());
});
test('track draft survives delayed load and credits save', async () => {
  const request = deferred(); authFetch.mockReturnValueOnce(request.promise).mockResolvedValueOnce({ ok: true, json: async () => ({}) });
  let tree; await act(async () => { tree = TestRenderer.create(<TrackEditScreen route={{ params: { track: { id: 't', title: 'Old' } } }} navigation={{ goBack: jest.fn() }} />); });
  await change(tree.root, 'Track title', 'Draft title');
  await press(tree.root, 'Lyrics');
  await change(tree.root, 'No lyrics saved yet...', 'Draft lyrics');
  await press(tree.root, 'Track Details');
  setTrackArtists.mockResolvedValue({ id: 't', artists: [{ id: 'a', name: 'A' }], artists_revision: 2, artist: 'A' });
  await act(async () => tree.root.findByProps({ accessibilityLabel: 'Edit artists' }).props.onPress());
  await act(async () => tree.root.findByType(Modal).props.onShow());
  await press(tree.root, 'Save artist credits to puuk');
  await act(async () => { request.resolve({ ok: true, json: async () => ({ title: 'Server', lyrics: 'Server lyrics' }) }); await request.promise; });
  expect(tree.root.findByProps({ placeholder: 'Track title' }).props.value).toBe('Draft title');
  await press(tree.root, 'Lyrics');
  expect(tree.root.findByProps({ placeholder: 'No lyrics saved yet...' }).props.value).toBe('Draft lyrics');
  await press(tree.root, 'Save'); const body = authFetch.mock.calls.find(([, options]) => options?.method === 'PATCH')[1].body;
  expect(body).toMatchObject({ title: 'Draft title', lyrics: 'Draft lyrics' }); expect(body).not.toHaveProperty('artist');
});
test('album draft cover and title survive delayed load and credits save', async () => {
  const request = deferred(); authFetch.mockReturnValueOnce(request.promise).mockResolvedValueOnce({ ok: true, json: async () => ({ album: {} }) });
  let tree; await act(async () => { tree = TestRenderer.create(<AlbumEditScreen route={{ params: { albumId: 1, album: { title: 'Old' } } }} navigation={{ goBack: jest.fn() }} />); });
  await change(tree.root, 'Album title', 'Draft album'); await press(tree.root, 'Choose');
  setAlbumArtists.mockResolvedValue({ album: { artists: [{ id: 'a', name: 'A' }], artists_revision: 2 }, tracks: [] });
  await act(async () => tree.root.findByProps({ accessibilityLabel: 'Edit artists' }).props.onPress());
  await act(async () => tree.root.findByType(Modal).props.onShow());
  await press(tree.root, 'Save artist credits to puuk');
  await act(async () => { request.resolve({ ok: true, json: async () => ({ album: { title: 'Server', coverArt: 'server-cover' } }) }); await request.promise; });
  expect(tree.root.findByProps({ placeholder: 'Album title' }).props.value).toBe('Draft album');
  await press(tree.root, 'Save album'); const body = authFetch.mock.calls.find(([, options]) => options?.method === 'PATCH')[1].body;
  expect(body).toMatchObject({ title: 'Draft album', cover_action: 'replace', cover_base64: 'data:image/jpeg;base64,abc' }); expect(body).not.toHaveProperty('album_artist');
});

test.each([
  ['track', TrackEditScreen, { params: { track: { id: 't', title: 'Old' } } }, 'Track title', setTrackArtists],
  ['album', AlbumEditScreen, { params: { albumId: 1, album: { title: 'Old' } } }, 'Album title', setAlbumArtists],
])('%s parent keeps draft after conflict, failure and cancel', async (_, Screen, route, placeholder, save) => {
  authFetch.mockResolvedValue({ ok: true, json: async () => ({}) });
  save.mockRejectedValueOnce({ code: 'artists_revision_conflict', current_revision: 3, artists: [{ id: 'b', name: 'B' }] }).mockRejectedValueOnce(new Error('offline'));
  let tree; await act(async () => { tree = TestRenderer.create(<Screen route={route} navigation={{ goBack: jest.fn() }} />); });
  await change(tree.root, placeholder, 'Unsaved');
  await act(async () => tree.root.findByProps({ accessibilityLabel: 'Edit artists' }).props.onPress());
  await act(async () => tree.root.findByType(Modal).props.onShow());
  await press(tree.root, 'Save artist credits to puuk');
  await press(tree.root, 'Refresh credits and keep editing');
  await press(tree.root, 'Save artist credits to puuk');
  await press(tree.root, 'Cancel');
  expect(tree.root.findByProps({ placeholder }).props.value).toBe('Unsaved');
});
