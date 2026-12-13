import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { Modal, TextInput, TouchableOpacity } from 'react-native';
import ArtistCreditsEditor from '../ArtistCreditsEditor';
import { setTrackArtists } from '../../api/artistCredits';
import { getArtists } from '../../api/artists';
import 'react-native-gesture-handler/jestSetup';

jest.mock('../../api/artistCredits', () => ({
  setTrackArtists: jest.fn(),
  setAlbumArtists: jest.fn(),
}));
jest.mock('../../api/artists', () => ({ getArtists: jest.fn() }));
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
jest.mock('../TrackCardSwipe', () => 'TrackCardSwipe');

const press = async (root, label) => {
  const button = root
    .findAllByType(TouchableOpacity)
    .find((node) => node.props.accessibilityLabel === label);
  await act(async () => {
    await button.props.onPress();
  });
};
let tree;
const create = async (props = {}) => {
  await act(async () => {
    tree = TestRenderer.create(
      <ArtistCreditsEditor
        visible
        entity={{ artists: [{ id: 'a', name: 'A' }], artists_revision: 2 }}
        entityId="t"
        scope="track"
        onClose={jest.fn()}
        onSaved={jest.fn()}
        {...props}
      />,
    );
  });
  await act(async () => {
    tree.root.findByType(Modal).props.onShow();
  });
};
beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  getArtists.mockResolvedValue([]);
});
afterEach(async () => {
  await act(async () => { tree?.unmount(); });
  tree = null;
  jest.useRealTimers();
});

const addNewName = async (root) => {
  await press(root, 'Add artists');
  await act(async () => {
    root.findByType(TextInput).props.onChangeText('New');
  });
  await act(async () => {
    jest.advanceTimersByTime(240);
  });
  await press(root, 'Add a new name: New');
};
test('conflict preserves draft and requires explicit revision reload before retry', async () => {
  const saved = jest.fn();
  const close = jest.fn();
  setTrackArtists
    .mockRejectedValueOnce({
      code: 'artists_revision_conflict',
      current_revision: 3,
      artists: [{ id: 'b', name: 'B' }],
    })
    .mockResolvedValueOnce({
      artists: [{ id: 'a', name: 'A' }],
      artists_revision: 4,
    });
  await create({ onSaved: saved, onClose: close });
  await addNewName(tree.root);
  await press(tree.root, 'Save artist credits to Puuk');
  expect(saved).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  await press(tree.root, 'Refresh credits and keep editing');
  await press(tree.root, 'Save artist credits to Puuk');
  expect(setTrackArtists).toHaveBeenLastCalledWith(
    't',
    [{ id: 'a' }, { name: 'New' }],
    3,
  );
  expect(saved).toHaveBeenCalledWith({
    artists: [{ id: 'a', name: 'A' }],
    artists_revision: 4,
  });
});
test('failure and cancel do not report success', async () => {
  const saved = jest.fn();
  const close = jest.fn();
  setTrackArtists.mockRejectedValueOnce(new Error('offline'));
  await create({ onSaved: saved, onClose: close });
  await press(tree.root, 'Save artist credits to Puuk');
  expect(saved).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  await press(tree.root, 'Cancel');
  expect(close).toHaveBeenCalledTimes(1);
});
test('local draft returns selectors and ordered display names without a PUT', async () => {
  const saveDraft = jest.fn();
  await create({ onSaveDraft: saveDraft });
  await addNewName(tree.root);
  await press(tree.root, 'Save artist credits to Puuk');
  expect(saveDraft).toHaveBeenCalledWith(
    [{ id: 'a' }, { name: 'New' }],
    [{ id: 'a', name: 'A' }, { name: 'New' }],
  );
  expect(setTrackArtists).not.toHaveBeenCalled();
});
