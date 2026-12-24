import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import TrackCard, { TrackCardContext } from '../TrackCard';
import { TrackMenuContext, useTrackMenu } from '../TrackRowMenu';

jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Ionicons' }));
jest.mock('@react-native-menu/menu', () => ({ MenuView: 'MenuView' }));
jest.mock('expo-constants', () => ({ executionEnvironment: 'bare' }));
jest.mock('../TrackCardSwipe', () => ({ __esModule: true, default: 'TrackCardSwipe' }));
jest.mock('../../media/CoverImage', () => 'CoverImage');
jest.mock('../TrackRowMenu', () => {
  const actual = jest.requireActual('../TrackRowMenu');
  return { ...actual, __esModule: true, useTrackMenu: jest.fn(actual.useTrackMenu) };
});

const tracks = [
  { id: 0, playlist_entry_id: 0, title: 'A', artist: 'Artist' },
  { track_id: '0', playlist_entry_id: 1, title: 'A', artist: 'Artist' },
  { id: 2, playlist_entry_id: 2, title: 'B', artist: 'Artist' },
  { id: 3, playlist_entry_id: 3, title: 'C', artist: 'Artist' },
];

let tree;
afterEach(() => {
  act(() => tree?.unmount());
  tree = null;
});

function render(cards, player, menus) {
  const content = (
    <TrackMenuContext.Provider value={menus}>
      <TrackCardContext.Provider value={player}>{cards}</TrackCardContext.Provider>
    </TrackMenuContext.Provider>
  );
  useTrackMenu.mockClear();
  act(() => {
    if (tree) tree.update(content);
    else tree = TestRenderer.create(content);
  });
  // Each rendered card body resolves its menu once, even when swiping is off.
  return useTrackMenu.mock.calls.map(([track]) => track.playlist_entry_id);
}

const play = index => tree.root.findAllByType(TouchableOpacity)
  .find(button => button.props.testID === 'play-' + index).props;

test('only affected rows redraw for playback, local likes, duplicate entries and accent changes', () => {
  const cards = tracks.map(track => (
    <TrackCard key={track.playlist_entry_id} track={track} playTestID={'play-' + track.playlist_entry_id} />
  ));
  const player = { currentTrack: tracks[0], isPlaying: true, toggleLike: jest.fn() };
  expect(render(cards, player)).toEqual([0, 1, 2, 3]);
  expect(render(cards, { ...player })).toEqual([]);
  expect(render(cards, { ...player, isPlaying: false })).toEqual([0]);
  expect(play(0).accessibilityValue).toEqual({ text: 'Paused' });
  expect(play(1).accessibilityState.selected).toBe(false);

  const next = { ...player, currentTrack: tracks[1] };
  expect(render(cards, next)).toEqual([0, 1]);
  expect(play(0).accessibilityValue).toBeUndefined();
  expect(play(1).accessibilityLabel).toBe('Pause, A, Artist');
  expect(play(1).accessibilityValue).toEqual({ text: 'Playing' });

  const liked = { ...next, getLiked: track => track.title === 'A', toggleLike: jest.fn() };
  expect(render(cards, liked)).toEqual([0, 1]);
  expect(render(cards, { ...liked, currentTrack: tracks[2] })).toEqual([1, 2]);
  expect(render(cards, { ...liked, currentTrack: tracks[2], accentColor: '#f0d' })).toEqual([0, 1, 2]);
  const hearts = tree.root.findAllByProps({ name: 'heart' });
  expect(hearts.map(heart => heart.props.color)).toEqual(['#f0d', '#f0d']);
  const title = tree.root.findAllByType(Text).find(text => text.props.children === 'B');
  expect(StyleSheet.flatten(title.props.style).color).toBe('#f0d');
  render(cards, { ...player, currentTrack: { id: '0' } });
  expect(play(0).accessibilityState.selected).toBe(true);
  expect(play(1).accessibilityState.selected).toBe(true);
});

test('reordered rows and gestures invoke the latest position, menu and favorite commands', () => {
  const menus = { onPlayNext: jest.fn(), onAddToPlaylist: jest.fn() };
  const noActions = { actions: [] };
  const onPlay = jest.fn();
  const onMenu = jest.fn();
  const onLike = jest.fn();
  const rows = (items, menu, favorite) => items.map((track, index) => (
    <TrackCard key={track.playlist_entry_id} track={track} playTestID={'play-' + track.playlist_entry_id}
      menuProps={noActions} menuTestID={'menu-' + track.playlist_entry_id}
      onPress={() => onPlay(items, index)} onFavorite={favorite} onPressEllipsis={menu} />
  ));
  render(rows(tracks, jest.fn(), jest.fn()), null, menus);
  const reordered = [tracks[1], tracks[2], tracks[3], tracks[0]];
  expect(render(rows(reordered, onMenu, onLike), null, menus)).toEqual([]);
  play(0).onPress();
  expect(onPlay).toHaveBeenCalledWith(reordered, 3);
  tree.root.findByProps({ testID: 'menu-0' }).props.onPress();
  expect(onMenu).toHaveBeenCalledWith(tracks[0]);
  tree.root.findAllByType('TrackCardSwipe')[0].props.leading[1].onPress();
  expect(onLike).toHaveBeenCalledWith(tracks[1], false);
  render(rows(reordered), null, menus);
  expect(tree.root.findAllByType('TrackCardSwipe')).toHaveLength(0);
  expect(tree.root.findAllByProps({ testID: 'menu-0' })).toHaveLength(0);
});

test('explicit playback and accent override the player while a pending rating overrides the row', () => {
  const track = tracks[0];
  const menus = { onPlayNext: jest.fn(), onAddToPlaylist: jest.fn(), onOpenFallback: jest.fn() };
  const favorite = jest.fn();
  const onPress = jest.fn();
  const card = props => (
    <TrackCard track={track} playTestID="play-0" playing={false} current liked
      accessibilityLabel="Play this occurrence" accentColor="#fff" onFavorite={favorite} onPress={onPress}
      {...props} />
  );
  const player = {
    currentTrack: tracks[1], isPlaying: true, toggleLike: jest.fn(), togglePlayPause: jest.fn(),
    getLiked: jest.fn(() => false),
  };
  render(card(), player, menus);
  expect(player.getLiked).toHaveBeenCalledWith(track, true);
  expect(play(0)).toMatchObject({
    accessibilityLabel: 'Play this occurrence', accessibilityValue: { text: 'Paused' },
    accessibilityState: { selected: true, disabled: false },
  });
  const swipe = () => tree.root.findByType('TrackCardSwipe').props;
  expect(swipe().leading[1].icon).toBe('heart-outline');
  const next = { ...player, toggleLike: jest.fn(), togglePlayPause: jest.fn(), accentColor: '#f00' };
  expect(render(card(), next, menus)).toEqual([]);
  play(0).onPress();
  expect(next.togglePlayPause).toHaveBeenCalledTimes(1);
  expect(onPress).not.toHaveBeenCalled();
  play(0).onAccessibilityAction({ nativeEvent: { actionName: 'track_actions' } });
  expect(menus.onOpenFallback).toHaveBeenCalledWith(track);
  swipe().leading[1].onPress();
  expect(next.toggleLike).toHaveBeenCalledWith(track, false);
  expect(favorite).not.toHaveBeenCalled();

  const confirmed = { ...next, getLiked: () => undefined };
  render(card({ playing: true }), confirmed, menus);
  expect(tree.root.findByProps({ name: 'heart' }).props.color).toBe('#fff');
  const current = { ...confirmed, currentTrack: track };
  render(card({ current: false, showFavoriteButton: false }), current, menus);
  expect(play(0).accessibilityState.selected).toBe(false);
  expect(tree.root.findAllByProps({ name: 'heart' })).toHaveLength(0);
  expect(swipe().leading[1].icon).toBe('heart');
  play(0).onPress();
  expect(onPress).toHaveBeenCalledWith(track);

  render(card({ upcoming: true }), current, menus);
  expect(play(0).accessibilityState.selected).toBe(false);
  expect(tree.root.findAllByType('TrackCardSwipe')).toHaveLength(0);
  expect(tree.root.findAllByProps({ name: 'heart' })).toHaveLength(0);
});
