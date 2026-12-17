import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { StyleSheet, TouchableOpacity, Text } from 'react-native';
import RecentlyListenedSection, {
  RecentlyListenedCard,
  chunkTracksIntoColumns,
} from '../RecentlyListenedSection';

jest.mock('../../../shared/media/CoverImage', () => 'CoverImage');

describe('RecentlyListenedSection', () => {
  describe('chunkTracksIntoColumns', () => {
    test('chunks array into columns of 2 tracks per column', () => {
      expect(chunkTracksIntoColumns([])).toEqual([]);
      expect(chunkTracksIntoColumns(null)).toEqual([]);
      const tracks = [{ id: 1 }, { id: 2 }, { id: 3 }];
      const columns = chunkTracksIntoColumns(tracks, 2);
      expect(columns).toHaveLength(2);
      expect(columns[0]).toHaveLength(2);
      expect(columns[1]).toHaveLength(1);
    });
  });
  const mockTracks = [
    {
      id: 1,
      title: 'Track One',
      artist: 'Artist One',
      coverArt: 'http://cov1.jpg',
    },
    {
      id: 2,
      title: 'Track Two',
      artist: 'Artist Two',
      coverArt: 'http://cov2.jpg',
    },
  ];

  test('returns null when tracks is empty and not loading', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <RecentlyListenedSection tracks={[]} isLoading={false} />,
      );
    });

    expect(renderer.toJSON()).toBeNull();
  });

  test('keeps the history action accessible even when the preview is empty', () => {
    const navigation = { navigate: jest.fn() };
    let tree;
    act(() => {
      tree = TestRenderer.create(<RecentlyListenedSection navigation={navigation} tracks={[]} />);
    });
    const action = tree.root.findByProps({ accessibilityLabel: 'All history' });
    expect(action.props.accessibilityRole).toBe('button');
    expect(StyleSheet.flatten(action.props.style).minHeight).toBeGreaterThanOrEqual(44);
    act(() => action.props.onPress());
    expect(navigation.navigate).toHaveBeenCalledWith('ListeningHistory');
    act(() => tree.update(<RecentlyListenedSection tracks={mockTracks} />));
    expect(tree.root.findAllByProps({ accessibilityLabel: 'All history' })).toHaveLength(0);
    act(() => tree.unmount());
  });

  test('renders static skeleton when loading and tracks is empty', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <RecentlyListenedSection tracks={[]} isLoading={true} />,
      );
    });

    const root = renderer.root;
    const skeleton = root.findByProps({ testID: 'recently-listened-skeleton' });
    expect(skeleton).toBeTruthy();

    const titleText = root.findByProps({ children: 'recently listened' });
    expect(titleText).toBeTruthy();
    const subtitleText = root.findByProps({ children: 'give it another spin' });
    expect(subtitleText).toBeTruthy();
  });

  test('does not show skeletons if tracks are already present during background loading', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <RecentlyListenedSection tracks={mockTracks} isLoading={true} />,
      );
    });

    const root = renderer.root;
    const skeletons = root.findAllByProps({ testID: 'recently-listened-skeleton' });
    expect(skeletons).toHaveLength(0);

    expect(root.findByProps({ testID: 'recently-listened-card-1' })).toBeTruthy();
    expect(root.findByProps({ testID: 'recently-listened-card-2' })).toBeTruthy();
  });

  test('renders cards with title, artist, and accessibility labels', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <RecentlyListenedSection tracks={mockTracks} isLoading={false} />,
      );
    });

    const root = renderer.root;
    const card1 = root.findByProps({ testID: 'recently-listened-card-1' });
    expect(card1.props.accessibilityRole).toBe('button');
    expect(card1.props.accessibilityLabel).toBe('Play Track One by Artist One');

    const texts = root.findAllByType(Text).map((t) => t.props.children);
    expect(texts).toContain('Track One');
    expect(texts).toContain('Artist One');
    expect(texts).toContain('Track Two');
    expect(texts).toContain('Artist Two');
  });

  test('tapping card invokes onPlayTrack callback once with track object', () => {
    const onPlayTrack = jest.fn();
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <RecentlyListenedSection
          tracks={mockTracks}
          onPlayTrack={onPlayTrack}
        />,
      );
    });

    const root = renderer.root;
    const card1 = root.findByProps({ testID: 'recently-listened-card-1' });

    act(() => {
      card1.props.onPress();
    });

    expect(onPlayTrack).toHaveBeenCalledTimes(1);
    expect(onPlayTrack).toHaveBeenCalledWith(mockTracks[0]);
  });

  test('tapping ellipsis invokes onPressEllipsis without calling onPlayTrack', () => {
    const onPlayTrack = jest.fn();
    const onPressEllipsis = jest.fn();

    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <RecentlyListenedSection
          tracks={mockTracks}
          onPlayTrack={onPlayTrack}
          onPressEllipsis={onPressEllipsis}
        />,
      );
    });

    const root = renderer.root;
    const ellipsis = root.findByProps({ testID: 'recently-listened-ellipsis-1' });

    act(() => {
      ellipsis.props.onPress({ stopPropagation: jest.fn() });
    });

    expect(onPressEllipsis).toHaveBeenCalledTimes(1);
    expect(onPressEllipsis).toHaveBeenCalledWith(mockTracks[0]);
    expect(onPlayTrack).not.toHaveBeenCalled();
  });

  test('announces playing state when track matches currentTrack and isPlaying is true', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <RecentlyListenedSection
          tracks={mockTracks}
          currentTrack={{ id: 1 }}
          isPlaying={true}
        />,
      );
    });

    const root = renderer.root;
    const row = root.findByProps({ testID: 'recently-listened-card-1' });
    expect(row.props.accessibilityValue.text).toBe('Playing');
  });

  test('announces paused state when track matches currentTrack and isPlaying is false', () => {
    let renderer;
    act(() => {
      renderer = TestRenderer.create(
        <RecentlyListenedSection
          tracks={mockTracks}
          currentTrack={{ id: 1 }}
          isPlaying={false}
        />,
      );
    });

    const root = renderer.root;
    const row = root.findByProps({ testID: 'recently-listened-card-1' });
    expect(row.props.accessibilityValue.text).toBe('Paused');
  });
});

test('pressing the current track pauses or resumes it and keeps horizontal paging available', () => {
  const { TrackCardContext } = require('../../../shared/components/TrackCard');
  const track = { id: 'song', title: 'Song', artist: 'Artist' };
  const togglePlayPause = jest.fn();
  const toggleLike = jest.fn();
  const onPlayTrack = jest.fn();
  let renderer;
  const render = (isPlaying, liked = false) => (
    <TrackCardContext.Provider value={{ currentTrack: track, isPlaying, togglePlayPause, toggleLike, getLiked: () => liked }}>
      <RecentlyListenedSection tracks={[track]} currentTrack={track} isPlaying={isPlaying} onPlayTrack={onPlayTrack} />
    </TrackCardContext.Provider>
  );
  act(() => { renderer = TestRenderer.create(render(true)); });
  const button = () => renderer.root.findByProps({ testID: 'recently-listened-card-song' });
  act(() => button().props.onPress());
  expect(renderer.root.findAllByProps({ accessibilityLabel: 'Add to Favorites' })).toHaveLength(0);
  act(() => renderer.update(render(false, true)));
  act(() => button().props.onPress());
  act(() => renderer.root.findByProps({ accessibilityLabel: 'Remove from Favorites' }).props.onPress());
  expect(togglePlayPause).toHaveBeenCalledTimes(2);
  expect(onPlayTrack).not.toHaveBeenCalled();
  expect(toggleLike).toHaveBeenCalledWith(track, true);
  act(() => renderer.unmount());
});
