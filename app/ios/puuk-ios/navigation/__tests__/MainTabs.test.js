import React from 'react';
import { DeviceEventEmitter, StyleSheet } from 'react-native';
import TestRenderer, { act } from 'react-test-renderer';
import { NavigationContainer } from '@react-navigation/native';
import { BottomTabBar } from '@react-navigation/bottom-tabs';
import { GestureDetector } from 'react-native-gesture-handler';
import { updateSetting } from '../../shared/storage/settings';
import MainTabs from '../MainTabs';
import TabContentPlaceholder from '../../shared/components/TabContentPlaceholder';
import AppHeader from '../../shared/components/AppHeader';
import HomeScreen from '../../features/catalog/HomeScreen';
import LibraryScreen from '../../features/library/LibraryScreen';

jest.mock('../../features/catalog/HomeScreen', () => 'HomeScreen');
jest.mock('../../features/search/SearchScreen', () => 'SearchScreen');
jest.mock('../../features/library/LibraryScreen', () => 'LibraryScreen');
// Give createNodeMock control of the native view ref used by GestureDetector.
jest.mock('react-native/Libraries/Components/View/View', () => ({ default: 'View', __esModule: true }));
jest.mock('../../shared/components/AppHeader', () => ({
  __esModule: true, default: 'AppHeader', APP_HEADER_HEIGHT: 64,
}));
jest.mock('react-native-safe-area-context', () => ({
  ...require('react-native-safe-area-context/jest/mock').default,
  useSafeAreaInsets: () => ({ top: 59, left: 0, right: 0, bottom: 34 }),
}));
jest.mock('expo-linear-gradient', () => ({ LinearGradient: 'LinearGradient' }));
jest.mock('expo-blur', () => ({ BlurView: 'BlurView' }));
jest.mock('react-native-screens', () => ({
  ...jest.requireActual('react-native-screens'),
  Tabs: { Host: 'NativeTabsHost', Screen: 'NativeTabScreen' },
}));
jest.mock('react-native-screens/experimental', () => ({ SafeAreaView: 'NativeTabInset' }));
jest.mock('react-native-reanimated', () => ({
  default: { createAnimatedComponent: Component => Component },
  runOnJS: fn => fn,
  withSpring: target => target,
  withTiming: target => target,
  Easing: { bezier: jest.fn() },
}));
jest.mock('react-native-gesture-handler', () => ({
  Gesture: jest.requireActual('react-native-gesture-handler').Gesture,
  GestureDetector: ({ children, gesture }) => gesture.handlerName === 'NativeViewGestureHandler'
    ? require('react').cloneElement(children, { ref: mockGestureTarget })
    : children,
}));
jest.mock('expo-haptics', () => ({ selectionAsync: async () => {} }));

const mockGestureTarget = React.createRef();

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

test('switches live between seamless and floating tabs with and without a mini-player', async () => {
  jest.useFakeTimers();
  const onExpand = jest.fn();
  const app = currentTrack => (
    <NavigationContainer><MainTabs currentTrack={currentTrack} isPlaying={false} onExpand={onExpand} /></NavigationContainer>
  );
  let tree;
  try {
    await act(async () => { tree = TestRenderer.create(app(null)); });
    await act(async () => jest.advanceTimersByTime(64));
    const home = () => tree.root.findByType(HomeScreen).props;
    const bar = () => tree.root.findByType(BottomTabBar).props;
    const fadeLayout = () => {
      const { state, descriptors, insets } = bar();
      const { options } = descriptors[state.routes[state.index].key];
      return {
        bottom: insets.bottom,
        bar: StyleSheet.flatten(options.tabBarStyle),
        icon: StyleSheet.flatten(options.tabBarIconStyle),
        label: StyleSheet.flatten(options.tabBarLabelStyle),
      };
    };
    const wrapper = () => StyleSheet.flatten(tree.root.findByProps({ testID: 'tab-bar-wrapper' }).props.style);

    expect(home()).toMatchObject({ bottomInset: 86, miniPlayerHeight: 0 });
    expect(wrapper()).toMatchObject({ bottom: 0, left: 0, right: 0 });
    const idleLayout = fadeLayout();
    expect(idleLayout).toMatchObject({
      bottom: 34,
      bar: { height: 86, borderTopWidth: 0, borderTopColor: 'transparent' },
    });
    expect(tree.root.findAllByType('BlurView')).toHaveLength(0);
    const gradient = tree.root.findByType('LinearGradient').props;
    expect(gradient.colors[0]).toBe('rgba(0, 0, 0, 0)');
    expect(gradient.style).toMatchObject({ position: 'absolute', top: -32, bottom: 0 });

    await act(async () => { await updateSetting('tabBarStyle', 'pill'); });
    await act(async () => jest.advanceTimersByTime(64));
    expect(home()).toMatchObject({ bottomInset: 96, miniPlayerHeight: 0 });
    const host = () => tree.root.findByType('NativeTabsHost').props;
    const tabs = tree.root.findAllByType('NativeTabScreen');
    expect(host().colorScheme).toBe('dark');
    expect(host().ios).toMatchObject({ tabBarControllerMode: 'tabBar', tabBarMinimizeBehavior: 'never' });
    expect(tabs.map(tab => tab.props.ios.icon.name)).toEqual(['house', 'magnifyingglass', 'square.stack']);
    expect(tabs[0].props.ios.standardAppearance.tabBarBlurEffect).toBe('systemDefault');
    expect(tabs[0].props.ios.overrideScrollViewContentInsetAdjustmentBehavior).toBe(false);
    expect(tree.root.findAllByType(BottomTabBar)).toHaveLength(0);
    expect(tree.root.findAllByType('LinearGradient')).toHaveLength(0);
    expect(tree.root.findAllByType('BlurView')).toHaveLength(0);
    const measure = height => act(() => tabs[0].findByProps({ testID: 'native-tab-inset' }).props.onLayout({
      nativeEvent: { layout: { height } },
    }));
    expect(tabs[0].findByType('NativeTabInset').props.edges).toEqual({ bottom: true });
    measure(89);
    measure(0);
    expect(home().bottomInset).toBe(89);
    await act(async () => tree.update(app({ id: 1 })));
    expect(home()).toMatchObject({ bottomInset: 72, miniPlayerHeight: 98 });
    measure(70);
    expect(home().bottomInset).toBe(70);
    const gesture = tree.root.findByType(GestureDetector).props.gesture;
    expect(gesture.config.hitSlop).toEqual({ bottom: 0, height: 70 });
    gesture.handlers.onEnd({ translationY: -50, translationX: 0, velocityY: 0 }, true);
    expect(onExpand).toHaveBeenCalledWith(false);

    await act(async () => { await updateSetting('tabBarStyle', 'fade'); });
    await act(async () => jest.advanceTimersByTime(64));
    expect(fadeLayout()).toEqual(idleLayout);
    expect(home()).toMatchObject({ bottomInset: 86, miniPlayerHeight: 98 });
    expect(tree.root.findAllByType('BlurView')).toHaveLength(0);
    await act(async () => tree.update(app(null)));
    expect(home()).toMatchObject({ bottomInset: 86, miniPlayerHeight: 0 });
    expect(fadeLayout()).toEqual(idleLayout);
  } finally {
    await act(async () => tree?.unmount());
    await updateSetting('tabBarStyle', 'fade');
    jest.useRealTimers();
  }
});

test('only an upward pull on native tabs opens a loaded, collapsed player', async () => {
  const onExpand = jest.fn();
  const onDismiss = jest.fn();
  const expandProgress = { value: 0 };
  const dismissDragY = { value: 0 };
  const track = { id: 1 };
  const app = (currentTrack, isPlayerVisible = false) => (
    <NavigationContainer>
      <MainTabs
        currentTrack={currentTrack}
        isPlayerVisible={isPlayerVisible}
        expandProgress={expandProgress}
        dismissDragY={dismissDragY}
        onExpand={onExpand}
        onDismiss={onDismiss}
      />
    </NavigationContainer>
  );
  let tree;
  try {
    await updateSetting('tabBarStyle', 'pill');
    const nativeHost = { tagName: 'RN:RNSTabsHostIOS' };
    const safeArea = { tagName: 'RN:View', firstElementChild: nativeHost };
    await act(async () => {
      tree = TestRenderer.create(app(null), {
        createNodeMock: ({ props }) => props.collapsable === false
          ? { tagName: 'RN:View', firstElementChild: safeArea }
          : null,
      });
    });
    const detector = () => tree.root.findByType(GestureDetector);
    const pan = () => detector().props.gesture;
    const host = detector().findByType('NativeTabsHost');
    const pull = { translationX: 1, translationY: -90, velocityY: -350 };
    expect(pan().config.enabled).toBe(false);
    pan().handlers.onEnd(pull, true);
    expect(onExpand).not.toHaveBeenCalled();

    await act(async () => tree.update(app(track)));
    expect(detector().findByType('NativeTabsHost')).toBe(host);
    expect(mockGestureTarget.current).toBe(nativeHost);
    const [, tabDetector] = tree.root.findAllByType(GestureDetector);
    const tabs = tabDetector.props.gesture;
    expect(tabs.config.requireToFail).toContain(pan());
    expect(pan().config).toMatchObject({
      enabled: true, activeOffsetYStart: -6, failOffsetYEnd: 6,
      failOffsetXStart: -10, failOffsetXEnd: 10,
    });
    expect(pan().config.activeOffsetYEnd).toBeUndefined();
    const { onUpdate, onEnd } = pan().handlers;
    onUpdate(pull);
    expect(expandProgress.value).toBeCloseTo(0.3);
    onEnd(pull, false);
    expect(expandProgress.value).toBe(0);
    onEnd({ ...pull, translationX: 150 }, true);
    const down = { translationY: 45, translationX: 1, velocityY: 250 };
    onUpdate(down);
    expect(dismissDragY.value).toBe(0);
    onEnd(down, true);
    expect(onDismiss).not.toHaveBeenCalled();
    expect(onExpand).not.toHaveBeenCalled();
    onEnd(pull, true);
    expect(expandProgress.value).toBe(1);
    expect(onExpand).toHaveBeenCalledWith(true);

    await act(async () => tree.update(app(track, true)));
    expect(pan().config.enabled).toBe(false);
    pan().handlers.onUpdate(pull);
    pan().handlers.onEnd(pull, true);
    expect(expandProgress.value).toBe(1);
    expect(onExpand).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => tree?.unmount());
    await updateSetting('tabBarStyle', 'fade');
  }
});

test('the UIKit tab controller and gradient bar share the same selected route', async () => {
  let tree;
  try {
    await updateSetting('tabBarStyle', 'pill');
    await act(async () => { tree = TestRenderer.create(<NavigationContainer><MainTabs /></NavigationContainer>); });
    const host = () => tree.root.findByType('NativeTabsHost').props;
    const searchKey = tree.root.findAllByType('NativeTabScreen')[1].props.screenKey;
    await act(async () => host().onTabSelected({
      nativeEvent: { selectedScreenKey: searchKey, provenance: 1, actionOrigin: 'user' },
    }));
    expect(tree.root.findByType(AppHeader).props.activeTab).toBe('Search');
    await act(async () => { await updateSetting('tabBarStyle', 'fade'); });
    const { state } = tree.root.findByType(BottomTabBar).props;
    expect(state.routes[state.index].key).toBe(searchKey);
    await act(async () => { await updateSetting('tabBarStyle', 'pill'); });
    expect(host().navStateRequest.selectedScreenKey).toBe(searchKey);
  } finally {
    await act(async () => tree?.unmount());
    await updateSetting('tabBarStyle', 'fade');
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
