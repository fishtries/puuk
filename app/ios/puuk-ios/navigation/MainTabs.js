import { useTranslation } from '../shared/localization/useLanguage';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, StyleSheet, DeviceEventEmitter, Platform } from 'react-native';
import {
  SafeAreaView,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import {
  createNavigatorFactory, DarkTheme, TabRouter, ThemeProvider, useIsFocused, useNavigationBuilder,
} from '@react-navigation/native';
import { SafeAreaView as ScreenSafeArea } from 'react-native-screens/experimental';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import { SymbolView } from 'expo-symbols';
import * as Haptics from 'expo-haptics';
import { BottomTabBar, BottomTabView } from '@react-navigation/bottom-tabs';
import { NativeBottomTabView } from '@react-navigation/bottom-tabs/unstable';
import {
  withSpring,
  withTiming,
  runOnJS,
  Easing,
} from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

import { experiment, tracingTabs, recordTabTouch, markTabTrace } from '../shared/diagnostics/tabTrace';
import AppHeader, { APP_HEADER_HEIGHT } from '../shared/components/AppHeader';
import { getMiniPlayerHeight } from '../components/fullplayer/playerStyles';
import TabContentPlaceholder from '../shared/components/TabContentPlaceholder';
import HomeScreen from '../features/catalog/HomeScreen';
import SearchScreen from '../features/search/SearchScreen';
import LibraryScreen from '../features/library/LibraryScreen';
import { getSettings, addSettingsListener } from '../shared/storage/settings';

// One router keeps the selected route and navigation events across style changes.
function TabNavigator({ native, nativePan, tabBar, safeAreaInsets, ...options }) {
  const { NavigationContent, ...navigationProps } = useNavigationBuilder(TabRouter, options);
  const nativeGesture = React.useMemo(() => Gesture.Native(), []);
  const coordinatedPan = React.useMemo(() => {
    if (!native || !nativePan) return nativePan;
    return nativePan.simultaneousWithExternalGesture(nativeGesture);
  }, [native, nativePan, nativeGesture]);
  if (native) {
    // UITabBar lives inside the controller, outside the individual tab scenes.
    // Keep its recognizer on a stable parent so touches still reach UIKit.
    const host = <NativeBottomTabView {...navigationProps} />;
    return (
      <NavigationContent>
        <ThemeProvider value={DarkTheme}>
          {coordinatedPan ? (
            <GestureDetector gesture={coordinatedPan}>
              <View style={styles.layoutRoot} collapsable={false}>
                <GestureDetector gesture={nativeGesture}>
                  {host}
                </GestureDetector>
              </View>
            </GestureDetector>
          ) : host}
        </ThemeProvider>
      </NavigationContent>
    );
  }
  return (
    <NavigationContent>
      <BottomTabView {...navigationProps} tabBar={tabBar} safeAreaInsets={safeAreaInsets} />
    </NavigationContent>
  );
}

const Tab = createNavigatorFactory(TabNavigator)();
const FADE_HEIGHT = 52;
const FADE_COLORS = [
  'rgba(0, 0, 0, 0)',
  'rgba(0, 0, 0, 0.58)',
  'rgba(0, 0, 0, 0.88)',
  'rgba(0, 0, 0, 0.96)',
];
const FADE_LOCATIONS = [0, 0.36, 0.75, 1];

function renderTabBarBackground() {
  return (
    <LinearGradient
      pointerEvents="none"
      colors={FADE_COLORS}
      locations={FADE_LOCATIONS}
      style={styles.tabFade}
    />
  );
}

function TabCommitTrace({ tab }) {
  React.useLayoutEffect(() => {
    markTabTrace('route-commit', { tab });
    const frame = requestAnimationFrame(() => markTabTrace('js-frame-after-commit', { tab }));
    return () => cancelAnimationFrame(frame);
  }, [tab]);
  return null;
}

// Let the navigator paint the selected tab before starting its first heavy render.
function useFirstTabFrame(focused) {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!focused || ready) return;
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setReady(true));
    });
    return () => cancelAnimationFrame(frame);
  }, [focused, ready]);
  return ready;
}

const HOME_SCENE_STYLE = { backgroundColor: '#000000' };

const HomeTab = React.memo(function HomeTab({ isCovered, ...props }) {
  const focused = useIsFocused();
  const ready = useFirstTabFrame(focused);
  const insets = useSafeAreaInsets();
  const miniPlayerHeight = props.currentTrack ? getMiniPlayerHeight(insets.bottom) : 0;
  React.useLayoutEffect(() => {
    if (ready) markTabTrace('home-content-commit');
  }, [ready]);
  if (!ready) {
    return <TabContentPlaceholder heroHeight={insets.top + APP_HEADER_HEIGHT + 215} covers />;
  }
  // The tabs overlay the scene, while the mini-player sits below it.
  return <HomeScreen {...props} miniPlayerHeight={miniPlayerHeight} isVisible={focused} isCovered={isCovered} />;
});

function LibraryTab(props) {
  const focused = useIsFocused();
  const ready = useFirstTabFrame(focused);
  return <LibraryScreen {...props} isActive={focused} canLoad={ready} />;
}

const MainTabsScreen = React.memo(function MainTabsScreen({
  tracks,
  isPlaying,
  currentTrack,
  playTrack,
  playTrackList,
  startWave,
  isModalOpen,
  setTrackToManage,
  currentUser,
  onOpenAuthModal,
  expandProgress,
  isPlayerVisible,
  onExpand,
  dismissProgress,
  dismissDragY,
  onDismiss,
  onLoadMoreTracks,
  hasMoreTracks,
  isLoadingMoreTracks,
  onRefreshTracks,
  syncStatus,
  onRetry,
  moodRatings,
  genreCatalog,
  genreCatalogLoading,
  genreCatalogError,
  genreOffline,
  onRetryGenreCatalog,
  onOpenGenreFamily,
  returningGenreId,
  playingGenre,
  onPlayGenre,
}) {
  const translate = useTranslation();
  const [accentColor, setAccentColor] = useState(
    () => getSettings().accentColor || '#FFDAB9',
  );
  const [tabBarStyle, setTabBarStyle] = useState(() => getSettings().tabBarStyle);
  const [hapticsEnabled, setHapticsEnabled] = useState(
    () => getSettings().hapticsEnabled ?? true,
  );

  useEffect(() => {
    const unsub = addSettingsListener((s) => {
      setTabBarStyle(s.tabBarStyle);
      if (s.accentColor) setAccentColor(s.accentColor);
      if (typeof s.hapticsEnabled === 'boolean')
        setHapticsEnabled(s.hapticsEnabled);
    });
    return unsub;
  }, []);

  const screenListeners = useCallback(
    ({ route, navigation }) => ({
      tabPress: () => {
        if (tracingTabs) markTabTrace('tab-press', { tab: route.name, reselect: navigation.isFocused() });
        if (hapticsEnabled) Haptics.selectionAsync().catch(() => {});
        if (route.name !== 'Search' && navigation.isFocused()) {
          DeviceEventEmitter.emit(`PUUK_SCROLL_TO_TOP_${route.name.toUpperCase()}`);
        }
      },
    }),
    [hapticsEnabled],
  );

  const insets = useSafeAreaInsets();
  const hasCurrentTrack = Boolean(currentTrack);
  const native = Platform.OS === 'ios' && tabBarStyle === 'pill';
  const tabInsets = useMemo(() => ({
    bottom: hasCurrentTrack ? 6 : insets.bottom,
  }), [hasCurrentTrack, insets.bottom]);
  const barHeight = FADE_HEIGHT + tabInsets.bottom;
  // UIKit chooses the bar geometry. Use an estimate only until its screen reports the inset.
  const [nativeInsets, setNativeInsets] = useState({});
  const placement = hasCurrentTrack ? 'player' : 'idle';
  const nativeEstimate = 62 + (hasCurrentTrack ? 10 : Math.max(insets.bottom, 12));
  const bottomInset = native ? nativeInsets[placement] ?? nativeEstimate : barHeight;
  const measureNativeInset = useCallback(({ nativeEvent }) => {
    const { height } = nativeEvent.layout;
    if (height < 44) return;
    setNativeInsets(prev => prev[placement] === height ? prev : { ...prev, [placement]: height });
  }, [placement]);

  const renderHome = useCallback(
    (tabProps) => (
      <HomeTab
        {...tabProps}
        bottomInset={bottomInset}
        isCovered={isModalOpen || isPlayerVisible}
        isPlaying={isPlaying}
        currentTrack={currentTrack}
        onPlayTrack={playTrack}
        onPlayTrackList={playTrackList}
        onStartWave={startWave}
        moodRatings={moodRatings}
        genreCatalog={genreCatalog}
        genreOffline={genreOffline}
        playingGenre={playingGenre}
        onPlayGenre={onPlayGenre}
        onPressEllipsis={setTrackToManage}
        currentUser={currentUser}
      />
    ),
    [
      bottomInset,
      isModalOpen,
      isPlayerVisible,
      isPlaying,
      currentTrack,
      playTrack,
      playTrackList,
      startWave,
      moodRatings,
      genreCatalog,
      genreOffline,
      playingGenre,
      onPlayGenre,
      setTrackToManage,
      currentUser,
    ],
  );

  const renderSearch = useCallback(
    (tabProps) => (
      <SearchScreen
        {...tabProps}
        bottomInset={bottomInset}
        isPlaying={isPlaying}
        currentTrack={currentTrack}
        onPlayTrack={playTrack}
        onPressEllipsis={setTrackToManage}
        genreCatalog={genreCatalog}
        genreCatalogLoading={genreCatalogLoading}
        genreCatalogError={genreCatalogError}
        genreOffline={genreOffline}
        onRetryGenreCatalog={onRetryGenreCatalog}
        returningGenreId={returningGenreId}
        onOpenGenre={(item, source) => {
          const stack = tabProps.navigation.getParent();
          if (item.kind === 'style') {
            const parent = genreCatalog?.families?.find(family => family.id === item.parent_id) ?? null;
            stack?.navigate('GenreStyle', { style: item, parent });
          } else if (onOpenGenreFamily) {
            onOpenGenreFamily(item, source);
          } else {
            stack?.navigate('GenreFamily', { family: item });
          }
        }}
        onPlayGenre={onPlayGenre}
        isFocused={tabProps.navigation.isFocused()}
      />
    ),
    [
      bottomInset,
      isPlaying,
      currentTrack,
      playTrack,
      setTrackToManage,
      genreCatalog,
      genreCatalogLoading,
      genreCatalogError,
      genreOffline,
      onRetryGenreCatalog,
      onOpenGenreFamily,
      returningGenreId,
      onPlayGenre,
    ],
  );

  const renderLibrary = useCallback(
    (tabProps) => (
      <LibraryTab
        {...tabProps}
        bottomInset={bottomInset}
        key={currentUser?.id ?? 'guest'}
        isPlaying={isPlaying}
        currentTrack={currentTrack}
        onPlayTrack={playTrack}
        onPressEllipsis={setTrackToManage}
        currentUser={currentUser}
      />
    ),
    [
      bottomInset,
      isPlaying,
      currentTrack,
      playTrack,
      setTrackToManage,
      currentUser,
    ],
  );

  const tabBarSwipeGesture = useMemo(() => {
    const enabled = hasCurrentTrack && !isPlayerVisible;
    const pan = Gesture.Pan().enabled(enabled);
    if (native) {
      // Recognize an early upward pull before the system starts tracking a tab drag.
      pan.hitSlop({ bottom: 0, height: bottomInset })
        .activeOffsetY(-6)
        .failOffsetX([-10, 10])
        .failOffsetY(6)
        .cancelsTouchesInView(false);
    } else {
      pan.activeOffsetY([-8, 8]);
    }
    return pan
      .onUpdate((event) => {
        'worklet';
        if (!enabled) return;
        if (native || event.translationY <= 0) {
          if (dismissDragY) dismissDragY.value = 0;
          if (expandProgress) {
            const prog = Math.min(1, Math.max(0, -event.translationY / 300));
            expandProgress.value = prog;
          }
        } else {
          if (expandProgress) expandProgress.value = 0;
          if (dismissDragY) {
            dismissDragY.value = Math.max(0, event.translationY);
          }
        }
      })
      .onEnd((event, success) => {
        'worklet';
        if (!enabled) return;
        const upward = event.translationY < -35 || event.velocityY < -200;
        const vertical = !native || -event.translationY > Math.abs(event.translationX);
        if (success && upward && vertical) {
          if (dismissDragY) dismissDragY.value = 0;
          if (expandProgress) {
            expandProgress.value = withSpring(1, {
              damping: 28,
              stiffness: 220,
              mass: 0.8,
            });
          }
          if (onExpand) {
            runOnJS(onExpand)(Boolean(expandProgress));
          }
        } else if (success && !native && (event.translationY > 40 || event.velocityY > 200)) {
          if (dismissDragY) dismissDragY.value = 0;
          if (dismissProgress) {
            dismissProgress.value = withTiming(1, {
              duration: 250,
              easing: Easing.bezier(0.25, 1, 0.5, 1),
            });
          }
          if (onDismiss) {
            runOnJS(onDismiss)();
          }
        } else {
          if (expandProgress) {
            expandProgress.value = withTiming(0, {
              duration: 250,
              easing: Easing.bezier(0.25, 1, 0.5, 1),
            });
          }
          if (dismissDragY) {
            dismissDragY.value = withSpring(0, {
              damping: 24,
              stiffness: 240,
            });
          }
        }
      });
  }, [
    native,
    bottomInset,
    hasCurrentTrack,
    isPlayerVisible,
    expandProgress,
    onExpand,
    dismissProgress,
    dismissDragY,
    onDismiss,
  ]);

  const handleAddPlaylist = useCallback(() => {
    DeviceEventEmitter.emit('PUUK_CREATE_PLAYLIST');
  }, []);

  const renderLayout = useCallback(
    ({ state, children }) => {
      const activeTab = state.routes[state.index].name;
      return (
        <View style={styles.layoutRoot}>
          {children}
          {tracingTabs && <TabCommitTrace tab={activeTab} />}
          <SafeAreaView
            edges={['top']}
            pointerEvents={activeTab === 'Home' ? 'box-none' : 'auto'}
            style={[
              styles.headerOverlay,
              activeTab === 'Home'
                ? styles.headerOverlayHome
                : styles.headerOverlaySolid,
            ]}
          >
            <AppHeader
              activeTab={activeTab}
              currentUser={currentUser}
              onOpenAuthModal={onOpenAuthModal}
              onAddPlaylist={handleAddPlaylist}
              syncStatus={syncStatus}
              onRetry={onRetry}
            />
          </SafeAreaView>
        </View>
      );
    },
    [currentUser, onOpenAuthModal, handleAddPlaylist, syncStatus, onRetry],
  );

  const insetScene = useMemo(
    () => ({ paddingTop: insets.top + APP_HEADER_HEIGHT }),
    [insets.top],
  );

  const nativeScene = useCallback(({ route, children }) => (
    <View style={[styles.layoutRoot, route.name !== 'Home' && insetScene]}>
      {children}
      {/* Screens applies UIKit insets as margins. Measure their enclosing view. */}
      <View
        testID="native-tab-inset"
        pointerEvents="none"
        style={styles.insetMeasure}
        onLayout={measureNativeInset}
      >
        <ScreenSafeArea edges={{ bottom: true }} style={styles.insetContent} />
      </View>
    </View>
  ), [insetScene, measureNativeInset]);

  const renderTabBar = useCallback(
    (props) => (
      <View
        testID="tab-bar-wrapper"
        style={styles.tabBarWrapper}
        onTouchStartCapture={
          tracingTabs ? (event) => recordTabTouch('down', event) : undefined
        }
        onTouchEndCapture={
          tracingTabs ? (event) => recordTabTouch('up', event) : undefined
        }
        pointerEvents={isPlayerVisible ? 'none' : 'auto'}
      >
        {experiment === 'no-tab-pan' ? (
          <View>
            <BottomTabBar {...props} />
          </View>
        ) : (
          <GestureDetector gesture={tabBarSwipeGesture}>
            <View>
              <BottomTabBar {...props} />
            </View>
          </GestureDetector>
        )}
      </View>
    ),
    [isPlayerVisible, tabBarSwipeGesture],
  );

  const screenOptions = useMemo(() => ({
    lazy: false,
    headerShown: false,
    tabBarActiveTintColor: accentColor,
    ...(native ? {
      tabBarControllerMode: 'tabBar',
      tabBarMinimizeBehavior: 'none',
      tabBarBlurEffect: 'systemDefault',
      overrideScrollViewContentInsetAdjustmentBehavior: false,
    } : {
      tabBarStyle: [styles.tabBarStyle, { height: barHeight }],
      tabBarBackground: renderTabBarBackground,
      tabBarInactiveTintColor: '#98989F',
      tabBarLabelStyle: styles.tabBarLabelStyle,
      // The compact bar sits directly above the mini-player. Keep its icon
      // at the normal baseline instead of carrying the extra spacing used by
      // the taller, safe-area padded bar.
      tabBarIconStyle: hasCurrentTrack
        ? styles.tabBarIconStyleCompact
        : styles.tabBarIconStyle,
    }),
  }), [native, barHeight, accentColor]);

  const homeOptions = useMemo(
    () => ({
      sceneStyle: HOME_SCENE_STYLE,
      tabBarLabel: translate('home'),
      tabBarIcon: native ? ({ focused }) => ({
        type: 'sfSymbol', name: focused ? 'house.fill' : 'house',
      }) : ({ focused, color }) => (
        <SymbolView
          name={focused ? 'house.fill' : 'house'}
          size={24}
          tintColor={color}
          fallback={
            <Ionicons
              name={focused ? 'home' : 'home-outline'}
              color={color}
              size={24}
            />
          }
        />
      ),
    }),
    [translate, native],
  );

  return (
    <Tab.Navigator
      native={native}
      nativePan={experiment === 'no-tab-pan' ? null : tabBarSwipeGesture}
      screenLayout={native ? nativeScene : undefined}
      safeAreaInsets={tabInsets}
      layout={renderLayout}
      screenListeners={screenListeners}
      tabBar={renderTabBar}
      screenOptions={screenOptions}
    >
      <Tab.Screen
        name="Home"
        options={homeOptions}
      >
        {renderHome}
      </Tab.Screen>
      <Tab.Screen
        name="Search"
        options={{
          lazy: experiment === 'lazy-search',
          sceneStyle: insetScene,
          tabBarLabel: translate('search'),
          tabBarIcon: native ? { type: 'sfSymbol', name: 'magnifyingglass' } : ({ focused, color }) => (
            <SymbolView
              name="magnifyingglass"
              size={24}
              weight={focused ? 'semibold' : 'regular'}
              tintColor={color}
              fallback={
                <Ionicons
                  name={focused ? 'search' : 'search-outline'}
                  color={color}
                  size={24}
                />
              }
            />
          ),
        }}
      >
        {renderSearch}
      </Tab.Screen>
      <Tab.Screen
        name="Library"
        options={{
          lazy: true,
          sceneStyle: insetScene,
          tabBarLabel: translate('library'),
          tabBarIcon: native ? ({ focused }) => ({
            type: 'sfSymbol', name: focused ? 'square.stack.fill' : 'square.stack',
          }) : ({ focused, color }) => (
            <SymbolView
              name={focused ? 'square.stack.fill' : 'square.stack'}
              size={24}
              tintColor={color}
              fallback={
                <Ionicons
                  name={focused ? 'albums' : 'albums-outline'}
                  color={color}
                  size={24}
                />
              }
            />
          ),
        }}
      >
        {renderLibrary}
      </Tab.Screen>
    </Tab.Navigator>
  );
});

const styles = StyleSheet.create({
  layoutRoot: { flex: 1, backgroundColor: '#000' },
  headerOverlay: { position: 'absolute', top: 0, left: 0, right: 0 },
  headerOverlayHome: { backgroundColor: 'transparent' },
  headerOverlaySolid: { backgroundColor: '#000' },
  tabBarWrapper: { position: 'absolute', bottom: 0, left: 0, right: 0 },
  tabFade: { ...StyleSheet.absoluteFill, top: -32 },
  insetMeasure: { position: 'absolute', bottom: 0, width: 1 },
  insetContent: { flex: 0 },
  tabBarStyle: {
    borderTopColor: 'transparent',
    borderTopWidth: 0,
    backgroundColor: 'transparent',
    elevation: 0,
  },
  tabBarLabelStyle: {
    fontSize: 10,
    fontWeight: '500',
    letterSpacing: 0.12,
    marginBottom: Platform.OS === 'ios' ? 0 : 3,
  },
  tabBarIconStyle: {
    marginTop: 4,
  },
  tabBarIconStyleCompact: {
    marginTop: 0,
  },
});

export default MainTabsScreen;
