import { useTranslation } from '../../shared/localization/useLanguage';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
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
import { LinearGradient } from 'expo-linear-gradient';
import Animated, { FadeIn, FadeOut, FadeInDown, FadeOutUp } from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';

import { TrackCardContext } from '../../shared/components/TrackCard';
import { genreArtwork } from '../search/genreArtwork';
import { motionIndex, visibleMoods } from './homeMoods';

const auroraStill = require('../../assets/your-mix/your-still.jpg');
const auroraLoop = require('../../assets/your-mix/aurora-loop.gif');

// Indices match the first row in PuukAurora's routes.json.
const originals = [
  {
    id: 'electronic',
    name: 'Electronic',
    index: motionIndex.electronic,
    color: '#ff749c',
    pill: require('../../assets/your-mix/electronic.jpg'),
    still: require('../../assets/your-mix/electronic-still.jpg'),
  },
  {
    id: 'hip-hop',
    name: 'Hip-Hop',
    index: motionIndex['hip-hop'],
    color: '#ff995c',
    pill: require('../../assets/your-mix/hiphop.jpg'),
    still: require('../../assets/your-mix/hiphop-still.jpg'),
  },
  {
    id: 'pop',
    name: 'Pop',
    index: motionIndex.pop,
    color: '#c794ff',
    pill: require('../../assets/your-mix/pop.jpg'),
    still: require('../../assets/your-mix/pop-still.jpg'),
  },
  {
    id: 'ambient',
    name: 'Ambient',
    index: motionIndex.ambient,
    color: '#54faff',
    pill: require('../../assets/your-mix/ambient.jpg'),
    still: require('../../assets/your-mix/ambient-still.jpg'),
  },
  {
    id: 'latin',
    name: 'Latin',
    index: motionIndex.latin,
    color: '#ffce67',
    pill: require('../../assets/your-mix/latin.jpg'),
    still: require('../../assets/your-mix/latin-still.jpg'),
  },
];

const CARD_FADE_COLORS = [
  'transparent',
  'rgba(0, 0, 0, 0.4)',
  'rgba(0, 0, 0, 0.42)',
  'rgba(0, 0, 0, 0.08)',
  '#000000',
];
const CARD_FADE_LOCATIONS = [0.24, 0.5, 0.58, 0.87, 1];
const ORIGINALS_BY_ID = new Map(originals.map((item) => [item.id, item]));

function moodArtwork(family) {
  const original = ORIGINALS_BY_ID.get(family.id);
  if (original) return original;
  const art = genreArtwork(family);
  return {
    id: family.id,
    name: family.name_en || family.name_ru || family.id,
    index: motionIndex[family.id] ?? 0,
    color: art.playBackgroundColor,
    pill: art.portrait,
    still: art.still,
    loop: art.loop,
  };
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
        frameIntervalMs={32}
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

  const choiceStyle = useMemo(
    () => [
      styles.choice,
      {
        width: pillWidth,
        opacity: dimmed ? 0.5 : 1,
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
      style={choiceStyle}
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
  trackMoodId,
  trackStyle,
  isVisible = true,
  paused = false,
}) {
  const translate = useTranslation();
  const topInset = useSafeAreaInsets()?.top ?? 0;
  const [selectedId, setSelectedId] = useState(null);
  const moods = useMemo(
    () =>
      rankedMoods
        ? visibleMoods(rankedMoods, selectedId).map(moodArtwork)
        : originals,
    [rankedMoods, selectedId],
  );
  const mood = moods.find((item) => item.id === selectedId);
  // A pill preview owns the title and play action. Only show a matching subgenre.
  const waveMood = useMemo(
    () => mood ?? (trackMoodId ? moodArtwork({ id: trackMoodId }) : null),
    [mood, trackMoodId],
  );
  useEffect(() => {
    if (selectedId && !mood) setSelectedId(null);
  }, [selectedId, mood]);
  const title = mood
    ? translate('genreMix', { genre: mood.name }).toLowerCase()
    : translate('yourMix');
  const family = waveMood && translate('mood.' + waveMood.id);
  const subgenre = trackMoodId && trackMoodId === waveMood?.id ? trackStyle : null;
  const subtitle = subgenre && subgenre.toLowerCase() !== family.toLowerCase()
    ? `${family} · ${subgenre}`
    : family || translate('mixTaste');
  const playing =
    mood && playingGenre?.kind === 'family' && playingGenre.id === mood.id;
  const topHeaderOffset = (topInset || 44) + 64;
  const { width, height } = useWindowDimensions();
  const cardHeight = Math.min(
    (width * 497) / 377,
    topHeaderOffset + height * 0.53,
  );
  const pillWidth = Math.max(54, Math.min(76, (width - 72) / 5));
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
  const subtitleEntering = useMemo(() => reduceMotion ? undefined : FadeIn.duration(350), [reduceMotion]);
  const subtitleExiting = useMemo(() => reduceMotion ? undefined : FadeOut.duration(200), [reduceMotion]);
  const cardInnerStyle = useMemo(
    () => [styles.cardInner, { height: cardHeight, paddingTop: topInset }],
    [cardHeight, topInset],
  );
  const cardAccessibilityState = useMemo(
    () => ({ busy: isStarting, disabled: isStarting }),
    [isStarting],
  );

  return (
    <Animated.View entering={cardEntering} style={styles.cardOuter}>
      <Pressable
        onPress={handlePress}
        style={styles.touchable}
        accessibilityRole="button"
        accessibilityLabel={
          playing
            ? translate('pause')
            : translate('genreMixPlay', { name: title })
        }
        accessibilityState={cardAccessibilityState}
        accessibilityValue={family ? { text: subtitle } : undefined}
        disabled={isStarting}
        testID="your-mix-card"
      >
        <View style={cardInnerStyle}>
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            {(!mountAurora || !auroraReady) && (
              <Image
                accessible={false}
                source={waveMood?.still ?? auroraStill}
                resizeMode="cover"
                style={styles.artwork}
              />
            )}
            {mountAurora && (
              <AuroraMotion
                mood={waveMood}
                paused={pauseAurora}
                onReady={handleAuroraReady}
                onFallback={handleAuroraFallback}
              />
            )}
            <LinearGradient
              colors={CARD_FADE_COLORS}
              locations={CARD_FADE_LOCATIONS}
              style={[StyleSheet.absoluteFill, { top: topInset }]}
            />
          </View>
          <Animated.View
            key={mood?.id ?? 'your'}
            entering={contentEntering}
            exiting={contentExiting}
            style={styles.contentContainer}
          >
            <Text
              adjustsFontSizeToFit
              numberOfLines={1}
              style={styles.titleText}
            >
              {title}
            </Text>
            <Animated.Text
              key={subtitle}
              testID="your-mix-subtitle"
              entering={subtitleEntering}
              exiting={subtitleExiting}
              adjustsFontSizeToFit
              minimumFontScale={0.8}
              numberOfLines={1}
              style={styles.subtitle}
            >
              {subtitle}
            </Animated.Text>
            {isStarting && (
              <ActivityIndicator color="#fff" style={styles.loading} />
            )}
          </Animated.View>
        </View>
      </Pressable>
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
  },
  artwork: {
    position: 'absolute',
    width: '100%',
    height: '100%',
  },
  contentContainer: {
    marginHorizontal: 20,
    zIndex: 2,
  },
  titleText: {
    fontSize: 52,
    fontWeight: '600',
    letterSpacing: -1.2,
    color: '#ffffff',
    textAlign: 'center',
    textShadowColor: 'rgba(0, 0, 0, 0.65)',
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 8,
  },
  subtitle: {
    marginTop: 3,
    color: 'rgba(255, 255, 255, 0.82)',
    fontSize: 15,
    fontWeight: '500',
    letterSpacing: -0.25,
    textAlign: 'center',
    textShadowColor: 'rgba(0, 0, 0, 0.85)',
    textShadowOffset: { width: 0, height: 1 },
    textShadowRadius: 5,
  },
  loading: {
    position: 'absolute',
    top: '100%',
    alignSelf: 'center',
    marginTop: 12,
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
});
