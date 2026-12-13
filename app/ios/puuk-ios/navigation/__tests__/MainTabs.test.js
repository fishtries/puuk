import React from 'react';
import { DeviceEventEmitter, StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { NavigationContainer } from '@react-navigation/native';
import { BottomTabBar } from '@react-navigation/bottom-tabs';
import MainTabs from '../MainTabs';
import TabContentPlaceholder from '../../shared/components/TabContentPlaceholder';
import AppHeader from '../../shared/components/AppHeader';
import HomeScreen from '../../features/catalog/HomeScreen';
import LibraryScreen from '../../features/library/LibraryScreen';

jest.mock('../../features/catalog/HomeScreen', () => 'HomeScreen');
jest.mock('../../features/search/SearchScreen', () => 'SearchScreen');
jest.mock('../../features/library/LibraryScreen', () => 'LibraryScreen');
jest.mock('../../shared/components/AppHeader', () => ({
  __esModule: true, default: 'AppHeader', APP_HEADER_HEIGHT: 64,
}));
jest.mock('react-native-safe-area-context', () => require('react-native-safe-area-context/jest/mock').default);
jest.mock('react-native-reanimated', () => ({}));
jest.mock('react-native-gesture-handler', () => ({
  Gesture: { Pan: () => ({
    activeOffsetY() { return this; },
    onUpdate() { return this; },
    onEnd() { return this; },
    onFinalize() { return this; },
  }) },
  GestureDetector: ({ children }) => children,
}));
jest.mock('expo-haptics', () => ({ selectionAsync: async () => {} }));

test('cold launch and tab presses keep the header and scene focus in sync', async () => {
  jest.useFakeTimers();
  const advanceFrames = () => act(() => jest.advanceTimersByTime(64));
  let tree;
  await act(async () => {
    tree = TestRenderer.create(<NavigationContainer><MainTabs /></NavigationContainer>);
  });
  const root = tree.root;
  const header = () => root.findByType(AppHeader).props.activeTab;
  const press = async name => {
    const bar = root.findByType(BottomTabBar);
    const button = bar.find(node => node.props.route?.name === name && typeof node.props.onPress === 'function');
    await act(async () => button.props.onPress());
  };
  const scroll = jest.fn();
  const sub = DeviceEventEmitter.addListener('PUUK_SCROLL_TO_TOP_LIBRARY', scroll);
  try {
    expect(header()).toBe('Home');
    const { state, descriptors } = root.findByType(BottomTabBar).props;
    const homeScene = descriptors[state.routes[state.index].key].options.sceneStyle;
    expect(StyleSheet.flatten(homeScene)?.backgroundColor).toBe('#000000');
    expect(root.findAllByType(LibraryScreen)).toHaveLength(0);
    expect(root.findAllByType(TabContentPlaceholder)).toHaveLength(1);
    expect(root.findAllByType(HomeScreen)).toHaveLength(0);
    await press('Search');
    expect(header()).toBe('Search');
    advanceFrames();
    expect(root.findAllByType(HomeScreen)).toHaveLength(0);
    await press('Library');
    expect(header()).toBe('Library');
    expect(root.findByType(LibraryScreen).props.isActive).toBe(true);
    expect(root.findByType(LibraryScreen).props.canLoad).toBe(false);
    await press('Search');
    advanceFrames();
    expect(root.findByType(LibraryScreen).props.canLoad).toBe(false);
    await press('Library');
    advanceFrames();
    expect(root.findByType(LibraryScreen).props.canLoad).toBe(true);
    expect(scroll).not.toHaveBeenCalled();
    await press('Library');
    expect(scroll).toHaveBeenCalledTimes(1);
    await press('Home');
    advanceFrames();
    expect(root.findByType(HomeScreen).props.isVisible).toBe(true);
    expect(root.findByType(LibraryScreen).props.isActive).toBe(false);
    await press('Library');
    expect(root.findByType(LibraryScreen).props.canLoad).toBe(true);
    await press('Home');
    expect(root.findAllByType(TabContentPlaceholder)).toHaveLength(0);
  } finally {
    sub.remove();
    await act(async () => tree.unmount());
    jest.useRealTimers();
  }
});

test('Home reserves the mini-player even when paused, and releases it on dismissal', async () => {
  jest.useFakeTimers();
  const app = currentTrack => (
    <NavigationContainer><MainTabs currentTrack={currentTrack} isPlaying={false} /></NavigationContainer>
  );
  let tree;
  try {
    await act(async () => { tree = TestRenderer.create(app(null)); });
    await act(async () => jest.advanceTimersByTime(64));
    const bottom = () => tree.root.findByType(HomeScreen).props.bottomInset;
    const tabs = bottom();
    expect(tabs).toBeGreaterThan(0);
    await act(async () => tree.update(app({ id: 1 })));
    expect(bottom()).toBe(tabs + 98);
    await act(async () => tree.update(app(null)));
    expect(bottom()).toBe(tabs);
  } finally {
    await act(async () => tree?.unmount());
    jest.useRealTimers();
  }
});

test('passes genre catalog, offline state, retry and navigation context to SearchScreen', async () => {
  const catalog = { families: [{ id: 'electronic' }], styles: [] };
  const onRetryGenreCatalog = jest.fn();
  const onPlayGenre = jest.fn();
  let tree;
  await act(async () => {
    tree = TestRenderer.create(<NavigationContainer><MainTabs
      genreCatalog={catalog} genreCatalogLoading onRetryGenreCatalog={onRetryGenreCatalog}
      genreCatalogError={false} genreOffline onPlayGenre={onPlayGenre}
    /></NavigationContainer>);
  });
  try {
    const search = tree.root.findByType('SearchScreen');
    expect(search.props).toMatchObject({
      genreCatalog: catalog,
      genreCatalogLoading: true,
      genreCatalogError: false,
      genreOffline: true,
      onRetryGenreCatalog,
      onPlayGenre,
      isFocused: false,
    });
    expect(search.props.onOpenGenre).toEqual(expect.any(Function));
  } finally {
    await act(async () => tree.unmount());
  }
});
