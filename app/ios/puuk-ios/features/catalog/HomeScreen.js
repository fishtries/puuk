import React, { useRef, useCallback, useEffect, useMemo, useState } from 'react';
import {
  View,
  StyleSheet,
  Platform,
  DeviceEventEmitter,
  Animated,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { LinearGradient } from 'expo-linear-gradient';
import YourMixCard from './YourMixCard';
import { rankHomeMoods } from './homeMoods';
import useTrackMood from './useTrackMood';
import RecentlyListenedSection from './RecentlyListenedSection';
import CuratedForYouSection from './CuratedForYouSection';
import PinnedShelfSection from './PinnedShelfSection';
import FromTheVaultSection from './FromTheVaultSection';
import { useRecentlyListened } from './useRecentlyListened';
import { usePinnedCollections } from './usePinnedCollections';
import { useHomeVault } from './useHomeVault';

const SCRIM_COLORS = [
  'rgba(0, 0, 0, 0.85)',
  'rgba(0, 0, 0, 0.65)',
  'rgba(0, 0, 0, 0.35)',
  'rgba(0, 0, 0, 0.08)',
  'transparent',
];
const SCRIM_LOCATIONS = [0, 0.35, 0.65, 0.88, 1.0];

function areRankedMoodsEqual(prev, next) {
  if (prev === next) return true;
  if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i++) {
    if (
      prev[i]?.id !== next[i]?.id ||
      prev[i]?.name_en !== next[i]?.name_en ||
      prev[i]?.name_ru !== next[i]?.name_ru
    ) {
      return false;
    }
  }
  return true;
}

const HeroWaveCard = React.memo(function HeroWaveCard({
  visibilityRef,
  account,
  bottomInset,
  rankedMoods,
  genreStyles,
  trackMoodId,
  trackStyle,
  onLayout,
  onPress,
  onPlayGenre,
  playingGenre,
  isVisible,
  isPaused = false,
}) {
  const [inViewport, setInViewport] = useState(true);

  useEffect(() => {
    visibilityRef.current = setInViewport;
    return () => {
      if (visibilityRef.current === setInViewport) {
        visibilityRef.current = null;
      }
    };
  }, [visibilityRef]);

  return (
    <View onLayout={onLayout}>
      <YourMixCard
        key={account}
        bottomInset={bottomInset}
        rankedMoods={rankedMoods}
        genreStyles={genreStyles}
        trackMoodId={trackMoodId}
        trackStyle={trackStyle}
        onPress={onPress}
        onPlayGenre={onPlayGenre}
        playingGenre={playingGenre}
        isVisible={isVisible}
        paused={isPaused || !inViewport}
      />
    </View>
  );
});

const HomeScreen = React.memo(function HomeScreen({
  isPlaying,
  currentTrack,
  bottomInset,
  onPlayTrack,
  onPlayTrackList,
  onStartWave,
  playingGenre,
  onPlayGenre,
  onAddToPlaylist,
  onPressEllipsis,
  currentUser,
  navigation,
  genreMixes,
  genreCatalog,
  genreOffline,
  moodRatings,
  isVisible = true,
  isCovered = false,
}) {
  // Defer resuming WebGL & offline scans until the 260ms player-collapse
  // transition finishes so collapsing the full player stays smooth.
  const [coverSettling, setCoverSettling] = useState(false);
  const prevCoveredRef = useRef(isCovered);
  useEffect(() => {
    const wasCovered = prevCoveredRef.current;
    prevCoveredRef.current = isCovered;
    if (isCovered) {
      setCoverSettling(false);
      return undefined;
    }
    if (wasCovered) {
      setCoverSettling(true);
      const timer = setTimeout(() => setCoverSettling(false), 300);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [isCovered]);
  const effectiveCovered = isCovered || coverSettling;
  const scrollViewRef = useRef(null);
  const scrollY = useRef(new Animated.Value(0)).current;
  const scrimOpacity = useMemo(
    () =>
      scrollY.interpolate({
        inputRange: [0, 225],
        outputRange: [0.25, 1],
        extrapolate: 'clamp',
      }),
    [scrollY],
  );
  const cardBottom = useRef(Infinity);
  const cardInViewport = useRef(true);
  const auroraVisibilityRef = useRef(null);
  const measureCard = useCallback(({ nativeEvent }) => {
    cardBottom.current = nativeEvent.layout.height;
  }, []);
  const trackCardVisibility = useCallback(({ nativeEvent }) => {
    const offset = nativeEvent.contentOffset.y;
    const visible = offset < cardBottom.current;
    if (visible !== cardInViewport.current) {
      cardInViewport.current = visible;
      auroraVisibilityRef.current?.(visible);
    }
  }, []);
  const handleScroll = useMemo(
    () =>
      Animated.event([{ nativeEvent: { contentOffset: { y: scrollY } } }], {
        useNativeDriver: true,
        listener: trackCardVisibility,
      }),
    [scrollY, trackCardVisibility],
  );
  const insets = React.useContext(SafeAreaInsetsContext);
  const topInset = insets?.top || (Platform.OS === 'ios' ? 44 : 0);
  const headerScrimHeight = topInset + 84;
  const headerScrimStyle = useMemo(
    () => [styles.headerScrim, { height: headerScrimHeight, opacity: scrimOpacity }],
    [headerScrimHeight, scrimOpacity],
  );

  const {
    tracks: recentlyListenedTracks,
    history,
    isLoading: isRecentlyListenedLoading,
  } = useRecentlyListened({ currentUser });

  const {
    favoritesCount,
    favoriteTracks,
    offlineCount,
    botImportsCount,
    botImportTracks,
  } = usePinnedCollections({
    currentUser,
    moodRatings,
    isVisible: isVisible && !effectiveCovered,
  });

  const { tracks: vaultTracks, isLoading: isVaultLoading } = useHomeVault({
    currentUser,
    recentlyListenedTracks,
    history,
    favorites: favoriteTracks,
    dislikes: moodRatings?.dislikes,
  });

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener('PUUK_SCROLL_TO_TOP_HOME', () => {
      scrollViewRef.current?.scrollTo({ y: 0, animated: true });
    });
    return () => sub.remove();
  }, []);

  const handleEllipsisTrack = onAddToPlaylist || onPressEllipsis;
  const hasCurrentTrack = Boolean(currentTrack);

  const account = currentUser?.id ?? currentUser?.user_id;
  const trackMood = useTrackMood(
    currentTrack, genreCatalog, account, isVisible && !effectiveCovered, genreOffline,
  );
  const prevRankedMoodsRef = useRef(null);
  const rankedMoods = useMemo(() => {
    const next = rankHomeMoods(genreCatalog, history, moodRatings);
    if (areRankedMoodsEqual(prevRankedMoodsRef.current, next)) {
      return prevRankedMoodsRef.current;
    }
    prevRankedMoodsRef.current = next;
    return next;
  }, [genreCatalog, history, moodRatings]);

  return (
    <View style={styles.container} testID="home-screen">
      <Animated.ScrollView
        ref={scrollViewRef}
        contentContainerStyle={
          hasCurrentTrack ? styles.scrollContentWithPlayer : styles.scrollContent
        }
        showsVerticalScrollIndicator={false}
        onScroll={handleScroll}
        scrollEventThrottle={64}
      >
        <HeroWaveCard
          visibilityRef={auroraVisibilityRef}
          account={account}
          bottomInset={bottomInset}
          rankedMoods={rankedMoods}
          genreStyles={genreCatalog?.styles}
          trackMoodId={trackMood?.family ?? null}
          trackStyle={trackMood?.style ?? null}
          onLayout={measureCard}
          onPress={onStartWave}
          onPlayGenre={onPlayGenre}
          playingGenre={playingGenre}
          isVisible={isVisible}
          isPaused={effectiveCovered}
        />
        <View style={styles.sections}>
          <RecentlyListenedSection
            tracks={recentlyListenedTracks}
            isLoading={isRecentlyListenedLoading}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            onPlayTrack={onPlayTrack}
            onPressEllipsis={handleEllipsisTrack}
          />
          <CuratedForYouSection
            currentUser={currentUser}
            navigation={navigation}
            onPlayTrackList={onPlayTrackList}
            sections={genreMixes}
          />
          <PinnedShelfSection
            favoritesCount={favoritesCount}
            offlineCount={offlineCount}
            botImportsCount={botImportsCount}
            botImportTracks={botImportTracks}
            navigation={navigation}
          />
          <FromTheVaultSection
            tracks={vaultTracks}
            isLoading={isVaultLoading}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            onPlayTrack={onPlayTrack}
            onPressEllipsis={handleEllipsisTrack}
          />
        </View>
        <View style={styles.bottomSpacer} />
      </Animated.ScrollView>
      <Animated.View
        pointerEvents="none"
        style={headerScrimStyle}
        testID="home-header-scrim"
      >
        <LinearGradient
          colors={SCRIM_COLORS}
          locations={SCRIM_LOCATIONS}
          style={StyleSheet.absoluteFill}
        />
      </Animated.View>
    </View>
  );
});

export default HomeScreen;

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000000',
  },
  headerScrim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 5,
  },
  sections: {
    paddingTop: 12,
  },
  bottomSpacer: {
    height: 120,
  },
  scrollContent: {
    paddingTop: 0,
    paddingBottom: 70,
  },
  scrollContentWithPlayer: {
    paddingTop: 0,
    paddingBottom: 100,
  },
});
