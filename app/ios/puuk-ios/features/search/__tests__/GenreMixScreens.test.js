import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { AccessibilityInfo, Animated, AppState, Image, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { genreArtwork } from '../genreArtwork';
import { GenreMixSearchSection, GenreMixFamilyScreen, GenreMixStylesScreen, GenreMixStyleScreen, GenreMotionProvider, GenreWaveCapsule } from '../GenreMixScreens';

jest.mock('../../../shared/localization/useLanguage', () => {
  const { translateMessage } = jest.requireActual('../../../shared/localization/translations');
  return {
    useTranslation: () => (key, values) => (
      key.startsWith('genreMixDescription.') || key === 'genreMixStylesLink' ? translateMessage(key, 'en', values) : key
    ),
  };
});
jest.mock('../../../shared/storage/settings', () => ({ getSettings: () => ({ language: 'en' }) }));

jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 44, bottom: 34 }) }));

let mockMoveCard;
jest.mock('react-native-reanimated', () => ({
  runOnJS: fn => fn,
  useAnimatedReaction(prepare, react) {
    const previous = require('react').useRef(null);
    mockMoveCard = () => {
      const next = prepare();
      react(next, previous.current);
      previous.current = next;
    };
  },
}));

describe('GenreMixSearchSection', () => {
  test('pauses both focused genre effects only after the player covers the card', async () => {
    const original = AppState.currentState;
    AppState.currentState = 'active';
    const reduce = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const progress = { value: 0 };
    const navigation = { isFocused: () => true, addListener: () => () => {} };
    const move = n => act(() => { progress.value = n; mockMoveCard(); });
    const family = { kind: 'family', id: 'ambient', name_en: 'Ambient', track_count: 1 };
    const art = genreArtwork(family);
    let tree;
    try {
      await act(async () => {
        tree = TestRenderer.create(
          <GenreMotionProvider expandProgress={progress}>
            <GenreMixFamilyScreen route={{ params: { family } }} navigation={navigation} />
            <GenreMixSearchSection catalog={{ families: [family] }} navigation={navigation} />
          </GenreMotionProvider>,
        );
      });
      const backdrop = tree.root.findByProps({ testID: 'genre-page-backdrop' });
      const loop = () => backdrop.findAllByType(Image).some(image => image.props.source === art.loop);
      const tile = () => tree.root.findByType(GenreWaveCapsule).props.isActive;
      const layout = tree.root.findByProps({ accessibilityLabel: 'Ambient' }).props.onLayout;
      act(() => layout({ nativeEvent: { layout: { y: 0, height: 100 } } }));
      move(0.8);
      expect([loop(), tile()]).toEqual([true, true]);
      move(0);
      expect([loop(), tile()]).toEqual([true, true]);
      move(1);
      expect([loop(), tile()]).toEqual([false, false]);
      expect(backdrop.findAllByType(Image).some(image => image.props.source === art.still)).toBe(true);
      move(0.7);
      expect([loop(), tile()]).toEqual([true, true]);
      move(1);
      expect([loop(), tile()]).toEqual([false, false]);
    } finally {
      if (tree) act(() => tree.unmount());
      reduce.mockRestore();
      AppState.currentState = original;
    }
  });

  test('opens the selected family with the measured bounds of its pill', () => {
    const onOpen = jest.fn();
    const bounds = { x: 24, y: 180, width: 100, height: 142 };
    let root;
    act(() => { root = TestRenderer.create(<GenreMixSearchSection catalog={{ families: [
      { kind: 'family', id: 'ambient', name_en: 'Ambient', track_count: 2 },
      { kind: 'family', id: 'electronic', name_en: 'Electronic', track_count: 5 },
    ] }} onOpen={onOpen} />); });
    expect(root.root.findAllByType(Text).filter((node) => node.props.children === 'Electronic')[0]).toBeTruthy();
    expect(root.root.findAllByProps({ children: 'trackCount' })).toHaveLength(0);
    const electronic = root.root.findByProps({ accessibilityLabel: 'Electronic' });
    const measure = jest.spyOn(View.prototype, 'measureInWindow')
      .mockImplementation(callback => callback(bounds.x, bounds.y, bounds.width, bounds.height));
    act(() => electronic.props.onPress());
    measure.mockRestore();
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: 'electronic' }), bounds);
    act(() => root.unmount());
  });

  test('shows a retry action when catalog loading fails', () => {
    const onRetry = jest.fn();
    let root;
    act(() => { root = TestRenderer.create(<GenreMixSearchSection error onRetry={onRetry} />); });
    const retry = root.root.findAllByType(TouchableOpacity).find((node) => node.props.children);
    expect(retry).toBeTruthy();
    act(() => retry.props.onPress());
    expect(onRetry).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  test('uses the tapped tile position when native measurements are unavailable', async () => {
    const item = { kind: 'family', id: 'ambient', name_en: 'Ambient', track_count: 7 };
    const onOpen = jest.fn();
    let tree;
    await act(async () => {
      tree = TestRenderer.create(<GenreMixSearchSection catalog={{ families: [item] }} onOpen={onOpen} />);
    });
    const tile = tree.root.findByProps({ accessibilityLabel: 'Ambient' });
    act(() => tile.props.onLayout({ nativeEvent: { layout: { y: 120, height: 155 } } }));
    act(() => tile.props.onPress({
      nativeEvent: { pageX: 72, pageY: 210, locationX: 40, locationY: 38 },
    }));
    const [, bounds] = onOpen.mock.calls[0];
    expect(bounds.y).toBe(172);
    expect(bounds.x).toBeCloseTo(32 + (bounds.width / 0.97 - bounds.width) / 2);
    expect(bounds.width / bounds.height).toBeCloseTo(0.705);
    act(() => tree.unmount());
  });

  test('shows a local empty state and distinguishes a network error with retry', () => {
    let root;
    act(() => { root = TestRenderer.create(<GenreMixSearchSection catalog={{ families: [] }} offline />); });
    expect(root.root.findByProps({ testID: 'genre-catalog-empty' })).toBeTruthy();
    act(() => root.unmount());
    act(() => { root = TestRenderer.create(<GenreMixSearchSection error onRetry={() => {}} />); });
    expect(root.root.findByProps({ testID: 'genre-catalog-error' })).toBeTruthy();
    act(() => root.unmount());
  });

  test.each([
    ['family', GenreMixFamilyScreen, { kind: 'family', id: 'ambient' }],
    ['style', GenreMixStyleScreen, { kind: 'style', id: 'illbient', parent_id: 'ambient' }],
  ])('fills the %s page with artwork and animates only while active and motion is allowed', async (_, Screen, item) => {
    let motion, appState;
    const reveal = { start: jest.fn(), stop: jest.fn() };
    const timing = jest.spyOn(Animated, 'timing').mockReturnValue(reveal);
    const reduce = jest.spyOn(AccessibilityInfo, 'isReduceMotionEnabled').mockResolvedValue(false);
    const motionListener = jest.spyOn(AccessibilityInfo, 'addEventListener').mockImplementation((_, cb) => {
      motion = cb;
      return { remove: jest.fn() };
    });
    const appListener = jest.spyOn(AppState, 'addEventListener').mockImplementation((_, cb) => {
      appState = cb;
      return { remove: jest.fn() };
    });
    const art = genreArtwork(item);
    const screen = active => <Screen route={{ params: { item } }} isActive={active} />;
    let tree;
    try {
      await act(async () => { tree = TestRenderer.create(screen(true)); });
      const backdrop = tree.root.findByProps({ testID: 'genre-page-backdrop' });
      expect(StyleSheet.flatten(backdrop.props.style)).toMatchObject({ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0 });
      const scroll = tree.root.findByType(ScrollView);
      expect(scroll.props.bounces).toBe(false);
      expect(scroll.findAllByType(Image)).toHaveLength(0);
      const loop = () => backdrop.findAllByType(Image).find(image => image.props.source === art.loop);
      act(() => appState('active'));
      expect(timing).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ toValue: 1, useNativeDriver: true }));
      expect(reveal.start).not.toHaveBeenCalled();
      act(() => loop().props.onLoad());
      expect(reveal.start).toHaveBeenCalledTimes(1);
      act(() => tree.update(screen(false)));
      expect(loop()).toBeUndefined();
      expect(reveal.stop).toHaveBeenCalled();
      act(() => tree.update(screen(true)));
      act(() => appState('background'));
      expect(loop()).toBeUndefined();
      act(() => appState('active'));
      act(() => motion(true));
      expect(loop()).toBeUndefined();
      expect(backdrop.findAllByType(Image).some(image => image.props.source === art.still)).toBe(true);
    } finally {
      act(() => tree.unmount());
      timing.mockRestore();
      reduce.mockRestore();
      motionListener.mockRestore();
      appListener.mockRestore();
    }
  });

  test('family Styles action opens a separate list and the list can return', () => {
    const family = { id: 'electronic', name_en: 'Electronic', track_count: 7 };
    const catalog = { styles: [{ id: 'jungle', parent_id: 'electronic', name_en: 'Jungle', track_count: 2 }] };
    const onOpenStyles = jest.fn(); const onBack = jest.fn(); const onOpenStyle = jest.fn();
    let familyRoot;
    act(() => { familyRoot = TestRenderer.create(<GenreMixFamilyScreen route={{ params: { family } }} catalog={catalog} onOpenStyles={onOpenStyles} />); });
    const stylesAction = familyRoot.root.findByProps({ accessibilityLabel: 'Styles · 1' });
    act(() => stylesAction.props.onPress());
    expect(onOpenStyles).toHaveBeenCalledWith(family);
    act(() => familyRoot.unmount());

    let listRoot;
    act(() => { listRoot = TestRenderer.create(<GenreMixStylesScreen route={{ params: { family } }} catalog={catalog} onBack={onBack} onOpenStyle={onOpenStyle} />); });
    expect(listRoot.root.findAllByType(Image)).toHaveLength(0);
    const back = listRoot.root.findByProps({ accessibilityLabel: 'back' });
    act(() => back.props.onPress());
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(listRoot.root.findAllByType(Text).some((node) => node.props.children === 'Jungle')).toBe(true);
    const jungleRow = listRoot.root.findAllByType(TouchableOpacity).find((node) => node.findAllByType(Text).some((text) => text.props.children === 'Jungle'));
    act(() => jungleRow.props.onPress());
    expect(onOpenStyle).toHaveBeenCalledWith(catalog.styles[0]);
    act(() => listRoot.unmount());
  });

  test('a family page puts play between the description and compact styles link', () => {
    const family = { kind: 'family', id: 'ambient', name_en: 'Ambient', track_count: 17 };
    const styles = [{ id: 'illbient', parent_id: 'ambient', name_en: 'Illbient', track_count: 3 }];
    let tree;
    act(() => { tree = TestRenderer.create(<GenreMixFamilyScreen route={{ params: { family } }} catalog={{ styles }} />); });
    const description = tree.root.findByProps({ children: 'Drifting textures and slow harmonies with room for every sound to linger.' });
    const stylesLink = tree.root.findByProps({ accessibilityLabel: 'Styles · 1' });
    const play = tree.root.findByType(ScrollView).findAllByType(TouchableOpacity)
      .find(button => button.props.accessibilityLabel === 'genreMixPlay');
    expect(tree.root.findAll(node => [description, stylesLink, play].includes(node))).toEqual([description, play, stylesLink]);
    act(() => tree.unmount());
  });
});
