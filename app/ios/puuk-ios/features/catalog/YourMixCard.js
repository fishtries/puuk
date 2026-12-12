import { useTranslation } from '../../shared/localization/useLanguage';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  AccessibilityInfo,
  AppState,
  Platform,
  Image,
  Pressable,
  ScrollView,
  ActivityIndicator,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import {
  requireNativeViewManager,
  requireOptionalNativeModule,
} from 'expo-modules-core';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  FadeInDown,
  FadeOutUp,
} from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';

import { TrackCardContext } from '../../shared/components/TrackCard';
import { genreArtwork } from '../search/genreArtwork';
import { visibleMoods } from './homeMoods';

const auroraStill = require('../../assets/your-mix/your-still.jpg');
const auroraLoop = require('../../assets/your-mix/aurora-loop.gif');

// Indices match the first row in PuukAurora's routes.json.
const originals = [
  {
    id: 'electronic',
    name: 'Electronic',
    index: 1,
    color: '#ff749c',
    pill: require('../../assets/your-mix/electronic.jpg'),
    still: require('../../assets/your-mix/electronic-still.jpg'),
  },
  {
    id: 'hip-hop',
    name: 'Hip-Hop',
    index: 2,
    color: '#ff995c',
    pill: require('../../assets/your-mix/hiphop.jpg'),
    still: require('../../assets/your-mix/hiphop-still.jpg'),
  },
  {
    id: 'pop',
    name: 'Pop',
    index: 3,
    color: '#c794ff',
    pill: require('../../assets/your-mix/pop.jpg'),
    still: require('../../assets/your-mix/pop-still.jpg'),
  },
  {
    id: 'ambient',
    name: 'Ambient',
    index: 5,
    color: '#54faff',
    pill: require('../../assets/your-mix/ambient.jpg'),
    still: require('../../assets/your-mix/ambient-still.jpg'),
  },
  {
    id: 'latin',
    name: 'Latin',
    index: 4,
    color: '#ffce67',
    pill: require('../../assets/your-mix/latin.jpg'),
    still: require('../../assets/your-mix/latin-still.jpg'),
  },
];

const CARD_FADE_COLORS = ['transparent', '#000000'];
const CARD_FADE_LOCATIONS = [0.93, 1];
const ORIGINALS_BY_ID = new Map(originals.map((item) => [item.id, item]));

// Fixed shader slots, independent of the personalized order on Home.
const motionIndex = {
  rock: 6,
  'folk-country': 7,
  'funk-disco': 8,
  'rnb-soul': 9,
  jazz: 10,
  reggae: 11,
  soundtracks: 12,
};

function moodArtwork(families) {
  return families.map((family) => {
    const original = ORIGINALS_BY_ID.get(family.id);
    if (original) return original;
    const art = genreArtwork(family);
    const index = motionIndex[family.id] ?? 0;
    return {
      id: family.id,
      name: family.name_en || family.name_ru || family.id,
      index,
      color: art.playBackgroundColor,
      pill: art.portrait,
      still: art.still,
      loop: art.loop,
    };
  });
}

const NativeAurora =
  Platform.OS === 'ios' && requireOptionalNativeModule('PuukAurora')
    ? requireNativeViewManager('PuukAurora')
    : null;

// Expo Go includes ExpoGL but cannot load the local PuukAurora module.
// Load GL lazily so older standalone binaries still open the home screen.
const ExpoAurora =
  requireOptionalNativeModule('ExpoGL')
    ? require('./aurora/ExpoAurora').default
    : null;

const AuroraMotion = React.memo(function AuroraMotion({
  mood,
  paused = false,
  frameIntervalMs = 32,
  onReady,
  onFallback,
}) {
  const isPlaying = Boolean(React.useContext(TrackCardContext)?.isPlaying);
  const [failed, setFailed] = useState(false);
  const handleFailure = useCallback(
    (value) => {
      setFailed(value);
      if (value) onFallback?.();
    },
    [onFallback],
  );
  if (ExpoAurora && !failed) {
    return (
      <ExpoAurora
        isPlaying={isPlaying}
        paused={paused}
        frameIntervalMs={frameIntervalMs}
        index={mood?.index ?? 0}
        onReady={onReady}
        onFailure={handleFailure}
        style={styles.artwork}
        testID="your-mix-aurora-motion"
      />
    );
  }
  if (paused) return null;
  if (NativeAurora && (mood?.index ?? 0) <= 5) {
    return (
      <NativeAurora
        isPlaying={isPlaying}
        mood={mood?.index ?? 0}
        style={styles.artwork}
        testID="your-mix-aurora-motion"
      />
    );
  }
  return (
    <Image
      accessible={false}
      source={mood?.loop ?? mood?.still ?? auroraLoop}
      resizeMode="cover"
      style={styles.artwork}
      testID="your-mix-aurora-motion"
    />
  );
});

const MoodPill = React.memo(function MoodPill({
  item,
  selected,
  dimmed,
  pillWidth,
  onSelect,
}) {
  const handlePress = useCallback(() => {
    onSelect(item.id);
  }, [onSelect, item.id]);

  const accessibilityState = useMemo(() => ({ selected }), [selected]);

  const pillStyle = useMemo(
    () => [
      styles.pill,
      selected && {
        shadowColor: item.color,
        shadowOpacity: 0.7,
      },
    ],
    [selected, item.color],
  );

  const dotStyle = useMemo(
    () => [styles.dot, { backgroundColor: item.color }],
    [item.color],
  );

  const resolveStyle = useCallback(
    ({ pressed }) => [
      styles.choice,
      {
        width: pillWidth,
        opacity: pressed ? 0.65 : dimmed ? 0.5 : 1,
      },
    ],
    [pillWidth, dimmed],
  );

  return (
    <Pressable
      testID={`mood-${item.id}`}
      accessibilityRole="button"
      accessibilityLabel={item.name}
      accessibilityState={accessibilityState}
      onPress={handlePress}
      style={resolveStyle}
    >
      <View style={pillStyle}>
        <Image source={item.pill} style={styles.texture} />
      </View>
      <Text numberOfLines={1} adjustsFontSizeToFit style={styles.label}>
        {item.name}
      </Text>
      {selected && <View style={dotStyle} />}
    </Pressable>
  );
});

const YourMixCard = React.memo(function YourMixCard({
  onPress,
  onPlayGenre,
  playingGenre,
  rankedMoods,
  isVisible = true,
  paused = false,
}) {
  const translate = useTranslation();
  const insets = useSafeAreaInsets();
  const [selectedId, setSelectedId] = useState(null);
  const moods = useMemo(
    () =>
      rankedMoods
        ? moodArtwork(visibleMoods(rankedMoods, selectedId))
        : originals,
    [rankedMoods, selectedId],
  );
  const mood = moods.find((item) => item.id === selectedId);
  useEffect(() => {
    if (selectedId && !mood) setSelectedId(null);
  }, [selectedId, mood]);
  const title = mood
    ? translate('genreMix', { genre: mood.name }).toLowerCase()
    : translate('yourMix');
  const playing =
    mood && playingGenre?.kind === 'family' && playingGenre.id === mood.id;
  const topHeaderOffset = (insets?.top || 44) + 64;
  const { width, height } = useWindowDimensions();
  const cardHeight = Math.min(
    (width * 497) / 377,
    topHeaderOffset + height * 0.53,
  );
  const pillWidth = Math.max(54, Math.min(76, (width - 72) / 5));
  const pressScale = useSharedValue(1);
  const [reduceMotion, setReduceMotion] = useState(true);
  const [appState, setAppState] = useState(AppState.currentState);
  useEffect(() => {
    let useInitialSetting = true;
    const motion = AccessibilityInfo.addEventListener(
      'reduceMotionChanged',
      (enabled) => {
        useInitialSetting = false;
        setReduceMotion(enabled);
      },
    );
    AccessibilityInfo.isReduceMotionEnabled()?.then(
      (enabled) => {
        if (useInitialSetting) setReduceMotion(enabled);
      },
      () => {},
    );

    const app = AppState.addEventListener('change', setAppState);
    return () => {
      useInitialSetting = false;
      motion.remove();
      app.remove();
    };
  }, []);
  // Keep GLView mounted while Control Center / Notification Center is open
  // (appState === 'inactive') so the aurora pauses cleanly instead of snapping
  // back to the still image and recompiling shaders on dismiss.
  const mountAurora = isVisible && appState !== 'background' && !reduceMotion;
  const pauseAurora = paused || appState !== 'active';
  const [auroraReady, setAuroraReady] = useState(false);
  useEffect(() => {
    if (!mountAurora) setAuroraReady(false);
  }, [mountAurora]);
  const handleAuroraReady = useCallback(() => setAuroraReady(true), []);
  const handleAuroraFallback = useCallback(() => setAuroraReady(false), []);

  const animatedCardStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pressScale.value }],
  }));

  const handlePressIn = useCallback(() => {
    if (reduceMotion) return;
    pressScale.value = withSpring(0.98, { damping: 20, stiffness: 260 });
  }, [reduceMotion, pressScale]);

  const handlePressOut = useCallback(() => {
    if (reduceMotion) {
      pressScale.value = 1;
      return;
    }
    pressScale.value = withSpring(1, { damping: 20, stiffness: 240 });
  }, [reduceMotion, pressScale]);

  const handleSelectMood = useCallback((id) => {
    setSelectedId((prev) => (prev === id ? null : id));
  }, []);

  const starting = useRef(false);
  const [isStarting, setStarting] = useState(false);
  const handlePress = useCallback(async () => {
    if (starting.current || !(mood ? onPlayGenre : onPress)) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    starting.current = true;
    setStarting(true);
    try {
      if (mood) await onPlayGenre({ kind: 'family', id: mood.id });
      else await onPress();
    } finally {
      starting.current = false;
      setStarting(false);
    }
  }, [mood, onPlayGenre, onPress]);

  const cardEntering = useMemo(
    () => (reduceMotion ? undefined : FadeInDown.duration(600).springify()),
    [reduceMotion],
  );
  const contentEntering = useMemo(
    () => (reduceMotion ? undefined : FadeInDown.delay(150).duration(350)),
    [reduceMotion],
  );
  const contentExiting = useMemo(
    () => (reduceMotion ? undefined : FadeOutUp.duration(200)),
    [reduceMotion],
  );
  const cardInnerStyle = useMemo(
    () => [styles.cardInner, { height: cardHeight }, animatedCardStyle],
    [cardHeight, animatedCardStyle],
  );
  const contentStyle = useMemo(
    () => [styles.contentContainer, { paddingTop: cardHeight * 0.16 }],
    [cardHeight],
  );
  const cardAccessibilityState = useMemo(
    () => ({ busy: isStarting, disabled: isStarting }),
    [isStarting],
  );

  return (
    <Animated.View entering={cardEntering} style={styles.cardOuter}>
      <TouchableOpacity
        activeOpacity={1}
        onPressIn={handlePressIn}
        onPressOut={handlePressOut}
        onPress={handlePress}
        style={styles.touchable}
        accessibilityRole="button"
        accessibilityLabel={
          playing
            ? translate('pause')
            : translate('genreMixPlay', { name: title })
        }
        accessibilityState={cardAccessibilityState}
        disabled={isStarting}
        testID="your-mix-card"
      >
        <Animated.View style={cardInnerStyle}>
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {(!mountAurora || !auroraReady) && (
              <Image
                accessible={false}
                source={mood?.still ?? auroraStill}
                resizeMode="cover"
                style={styles.artwork}
              />
            )}
            {mountAurora && (
              <AuroraMotion
                mood={mood}
                paused={pauseAurora}
                frameIntervalMs={isStarting ? 64 : 32}
                onReady={handleAuroraReady}
                onFallback={handleAuroraFallback}
              />
            )}
            <LinearGradient
              colors={CARD_FADE_COLORS}
              locations={CARD_FADE_LOCATIONS}
              style={StyleSheet.absoluteFill}
            />
          </View>
          <Animated.View
            key={mood?.id ?? 'your'}
            entering={contentEntering}
            exiting={contentExiting}
            style={contentStyle}
          >
            <View style={styles.titleRow}>
              <Text
                adjustsFontSizeToFit
                numberOfLines={1}
                style={styles.titleText}
              >
                {title}
              </Text>
              {isStarting ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <Ionicons
                  name={playing ? 'pause' : 'play'}
                  color="#fff"
                  size={27}
                />
              )}
            </View>
            <Text style={styles.subtitle}>
              {translate(mood?.id === 'ambient' ? 'mixAmbient' : 'mixTaste')}
            </Text>
          </Animated.View>
        </Animated.View>
      </TouchableOpacity>
      {onPlayGenre && moods.length > 0 && (
        <View>
          <Text style={styles.prompt}>{translate('mixMoodPrompt')}</Text>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={styles.moods}
          >
            {moods.map((item) => (
              <MoodPill
                key={item.id}
                item={item}
                selected={mood === item}
                dimmed={Boolean(mood) && mood !== item}
                pillWidth={pillWidth}
                onSelect={handleSelectMood}
              />
            ))}
          </ScrollView>
        </View>
      )}
    </Animated.View>
  );
});

export default YourMixCard;

const styles = StyleSheet.create({
  cardOuter: {
    width: '100%',
    marginBottom: 16,
  },
  touchable: {
    width: '100%',
  },
  cardInner: {
    width: '100%',
    overflow: 'hidden',
    backgroundColor: '#000000',
    borderBottomLeftRadius: 32,
    borderBottomRightRadius: 32,
    justifyContent: 'center',
    alignItems: 'center',
  },
  artwork: {
    position: 'absolute',
    width: '100%',
    height: '100%',
  },
  contentContainer: {
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 2,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 18,
  },
  subtitle: {
    marginTop: 7,
    color: '#ffffffcc',
    fontSize: 14,
    letterSpacing: 0.4,
    textShadowColor: '#160903',
    textShadowRadius: 5,
  },
  prompt: {
    marginHorizontal: 20,
    color: '#fff',
    fontSize: 17,
    fontWeight: '600',
  },
  moods: { paddingHorizontal: 20, paddingTop: 14, gap: 8 },
  choice: { alignItems: 'center', paddingBottom: 13 },
  pill: {
    width: '100%',
    aspectRatio: 0.64,
    borderRadius: 50,
    backgroundColor: '#000000',
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 0 },
  },
  texture: { width: '100%', height: '100%', borderRadius: 50 },
  label: { color: '#fff', marginTop: 8, fontWeight: '600', fontSize: 11 },
  dot: {
    position: 'absolute',
    bottom: 2,
    width: 5,
    height: 5,
    borderRadius: 3,
  },
  titleText: {
    flexShrink: 1,
    fontSize: 38,
    fontWeight: '800',
    color: '#ffffff',
    letterSpacing: -0.8,
    textAlign: 'center',
    textShadowColor: 'rgba(22, 4, 0, 0.85)',
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 14,
  },
});
