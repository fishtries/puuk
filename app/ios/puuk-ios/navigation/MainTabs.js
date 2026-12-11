import { useTranslation } from '../shared/localization/useLanguage';
import React, { useState, useEffect, useCallback, useMemo } from 'react';
import { View, StyleSheet, DeviceEventEmitter, Platform } from 'react-native';
import {
  SafeAreaView,
  useSafeAreaInsets,
} from 'react-native-safe-area-context';
import { useIsFocused } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { BlurView } from 'expo-blur';
import { SymbolView } from 'expo-symbols';
import * as Haptics from 'expo-haptics';
import {
  createBottomTabNavigator,
  BottomTabBar,
} from '@react-navigation/bottom-tabs';
import {
  withSpring,
  withTiming,
  runOnJS,
  Easing,
} from 'react-native-reanimated';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

import { experiment, tracingTabs, recordTabTouch, markTabTrace } from '../shared/diagnostics/tabTrace';
import AppHeader, { APP_HEADER_HEIGHT } from '../shared/components/AppHeader';
import TabContentPlaceholder from '../shared/components/TabContentPlaceholder';
import HomeScreen from '../features/catalog/HomeScreen';
import SearchScreen from '../features/search/SearchScreen';
import LibraryScreen from '../features/library/LibraryScreen';
import { getSettings, addSettingsListener } from '../shared/storage/settings';

const Tab = createBottomTabNavigator();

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
  React.useLayoutEffect(() => {
    if (ready) markTabTrace('home-content-commit');
  }, [ready]);
  if (!ready) {
    return <TabContentPlaceholder heroHeight={insets.top + APP_HEADER_HEIGHT + 215} covers />;
  }
  return <HomeScreen {...props} isVisible={focused && !isCovered} />;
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
  const [hapticsEnabled, setHapticsEnabled] = useState(
    () => getSettings().hapticsEnabled ?? true,
  );

  useEffect(() => {
    const unsub = addSettingsListener((s) => {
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

  const renderHome = useCallback(
    (tabProps) => (
      <HomeTab
        {...tabProps}
        isCovered={isModalOpen || isPlayerVisible}
        isPlaying={isPlaying}
        currentTrack={currentTrack}
        onPlayTrack={playTrack}
        onPlayTrackList={playTrackList}
        onStartWave={startWave}
        moodRatings={moodRatings}
        genreCatalog={genreCatalog}
        playingGenre={playingGenre}
        onPlayGenre={onPlayGenre}
        onPressEllipsis={setTrackToManage}
        currentUser={currentUser}
      />
    ),
    [
      isModalOpen,
      isPlayerVisible,
      isPlaying,
      currentTrack,
      playTrack,
      playTrackList,
      startWave,
      moodRatings,
      genreCatalog,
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
        key={currentUser?.id ?? 'guest'}
        isPlaying={isPlaying}
        currentTrack={currentTrack}
        onPlayTrack={playTrack}
        onPressEllipsis={setTrackToManage}
        currentUser={currentUser}
      />
    ),
    [
      isPlaying,
      currentTrack,
      playTrack,
      setTrackToManage,
      currentUser,
    ],
  );

  const insets = useSafeAreaInsets();

  const tabBarSwipeGesture = useMemo(() => {
    return Gesture.Pan()
      .activeOffsetY([-8, 8])
      .onUpdate((event) => {
        'worklet';
        if (!currentTrack) return;
        if (event.translationY <= 0) {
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
      .onEnd((event) => {
        'worklet';
        if (!currentTrack) return;
        if (event.translationY < -35 || event.velocityY < -200) {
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
        } else if (event.translationY > 40 || event.velocityY > 200) {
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
      })
      .onFinalize((_event, success) => {
        'worklet';
        if (success) return;
        if (expandProgress) {
          expandProgress.value = withTiming(0, { duration: 250 });
        }
        if (dismissDragY) {
          dismissDragY.value = withSpring(0, { damping: 24, stiffness: 240 });
        }
      });
  }, [
    currentTrack,
    expandProgress,
    onExpand,
    dismissProgress,
    dismissDragY,
    onDismiss,
  ]);

  const renderLayout = ({ state, children }) => {
    const activeTab = state.routes[state.index].name;
    return (
      <View style={{ flex: 1, backgroundColor: '#000' }}>
        {children}
        {tracingTabs && <TabCommitTrace tab={activeTab} />}
        <SafeAreaView
          edges={['top']}
          pointerEvents={activeTab === 'Home' ? 'box-none' : 'auto'}
          style={{
            position: 'absolute', top: 0, left: 0, right: 0,
            backgroundColor: activeTab === 'Home' ? 'transparent' : '#000',
          }}
        >
          <AppHeader
            activeTab={activeTab}
            currentUser={currentUser}
            onOpenAuthModal={onOpenAuthModal}
            onAddPlaylist={() => DeviceEventEmitter.emit('PUUK_CREATE_PLAYLIST')}
            syncStatus={syncStatus}
            onRetry={onRetry}
          />
        </SafeAreaView>
      </View>
    );
  };
  const insetScene = { paddingTop: insets.top + APP_HEADER_HEIGHT };

  const homeOptions = useMemo(
    () => ({
      sceneStyle: HOME_SCENE_STYLE,
      tabBarLabel: translate('home'),
      tabBarIcon: ({ focused, color }) => (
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
    [translate],
  );

  return (
    <Tab.Navigator
      layout={renderLayout}
      screenListeners={screenListeners}
      tabBar={(props) => (
        <View
          style={{
            position: 'absolute',
            bottom: 0,
            left: 0,
            right: 0,
          }}
          onTouchStartCapture={tracingTabs ? event => recordTabTouch('down', event) : undefined}
          onTouchEndCapture={tracingTabs ? event => recordTabTouch('up', event) : undefined}
          pointerEvents={isPlayerVisible ? 'none' : 'auto'}
        >
          {experiment === 'no-tab-pan' ? (
            <View><BottomTabBar {...props} /></View>
          ) : (
            <GestureDetector gesture={tabBarSwipeGesture}>
              <View><BottomTabBar {...props} /></View>
            </GestureDetector>
          )}
        </View>
      )}
      screenOptions={{
        lazy: false,
        headerShown: false,
        safeAreaInsets: { bottom: currentTrack ? 6 : insets?.bottom || 16 },
        tabBarStyle: {
          borderTopColor: 'rgba(255, 255, 255, 0.15)',
          borderTopWidth: StyleSheet.hairlineWidth,
          backgroundColor: 'transparent',
          elevation: 0,
        },
        tabBarBackground: () => (
          <View style={StyleSheet.absoluteFill}>
            {experiment !== 'no-tab-blur' && <BlurView
              tint={
                Platform.OS === 'ios' ? 'systemChromeMaterialDark' : 'dark'
              }
              intensity={95}
              style={StyleSheet.absoluteFill}
            />}
            <View
              style={[
                StyleSheet.absoluteFill,
                { backgroundColor: 'rgba(0, 0, 0, 0.35)' },
              ]}
            />
          </View>
        ),
        tabBarActiveTintColor: accentColor,
        tabBarInactiveTintColor: '#8E8E93',
        tabBarLabelStyle: {
          fontSize: 10,
          fontWeight: '500',
          letterSpacing: 0.12,
          marginBottom: Platform.OS === 'ios' ? 0 : 3,
        },
        tabBarIconStyle: {
          marginTop: 4,
        },
      }}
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
          tabBarIcon: ({ focused, color }) => (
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
          tabBarIcon: ({ focused, color }) => (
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

export default MainTabsScreen;
