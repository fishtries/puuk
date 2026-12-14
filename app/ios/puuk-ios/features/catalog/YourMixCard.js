import { useLanguage, useTranslation } from '../../shared/localization/useLanguage';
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
import Animated, { Easing, FadeInDown, FadeOutUp, LinearTransition } from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';

import { PlaybackLoadingContext, TrackCardContext } from '../../shared/components/TrackCard';
import { genreArtwork, genrePalette } from '../search/genreArtwork';
import { genreLabel, motionIndex, visibleMoods } from './homeMoods';
import MixStyleMenu from './MixStyleMenu';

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
    index: motionIndex[genrePalette(family.id)] ?? 0,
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
  loading,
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
        loading={loading}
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
  bottomInset = 0,
  playingGenre,
  rankedMoods,
  genreStyles,
  trackMoodId,
  trackStyle,
  isVisible = true,
  paused = false,
}) {
  const translate = useTranslation();
  const language = useLanguage();
  const topInset = useSafeAreaInsets()?.top ?? 0;
  const [selection, setSelection] = useState(null);
  const selectedId = selection?.id;
  const moods = useMemo(
    () =>
      rankedMoods
        ? visibleMoods(rankedMoods, selectedId).map(moodArtwork)
        : originals,
    [rankedMoods, selectedId],
  );
  const mood = moods.find((item) => item.id === selectedId);
  // Only an explicit pill selection changes what tapping the hero will play.
  const waveMood = useMemo(
    () => mood ?? (trackMoodId ? moodArtwork({ id: trackMoodId }) : null),
    [mood, trackMoodId],
  );
  const options = useMemo(() => {
    if (!selectedId) return [];
    return (genreStyles ?? [])
      .filter(style => style.parent_id === selectedId && style.track_count !== 0 && style.id)
      .sort((a, b) => b.track_count - a.track_count)
      .map(style => ({ id: style.id, label: genreLabel(style, language), style }))
      .filter(option => option.label);
  }, [genreStyles, selectedId, language]);
  const chosen = options.find(option => option.id === selection?.styleId);
  useEffect(() => {
    if (selection && !mood) setSelection(null);
    else if (selection?.styleId && !chosen) setSelection({ id: selectedId });
  }, [selection, selectedId, mood, chosen]);

  const title = translate('yourMix');
  const family = waveMood && translate('mood.' + waveMood.id);
  const mixName = mood ? translate('genreMix', { genre: mood.name }).toLowerCase() : null;
  const detectedStyle = family && trackMoodId === waveMood.id && trackStyle?.toLowerCase() !== family.toLowerCase()
    ? trackStyle : null;
  const showMenu = Platform.OS === 'ios' && mood && onPlayGenre && options.length > 0;
  const detail = chosen?.label || detectedStyle || (showMenu ? translate('genreMixAllStyles') : null);
  const label = mixName || family || translate('mixTaste');
  const subtitle = detail ? `${label} · ${detail}` : label;
  const playing = Boolean(mood && (chosen
    ? playingGenre?.kind === 'style' && playingGenre.id === chosen.id
    : playingGenre?.kind === 'family' && playingGenre.id === mood.id));
  const topHeaderOffset = (topInset || 44) + 64;
  const { width, height } = useWindowDimensions();
  const cardHeight = Math.min(
    (width * 497) / 377,
    topHeaderOffset + height * 0.53,
  );
  const pillWidth = Math.max(54, Math.min(76, (width - 72) / 5));
  const showMoods = Boolean(onPlayGenre && moods.length);
  // Use the dark tail of the aurora for the mood heading. On short screens
  // let only the artwork shrink, keeping the labels and selection dot intact.
  const moodOverlap = showMoods ? Math.min(56, Math.round(cardHeight * 0.1)) : 0;
  const cardOuterStyle = useMemo(() => (
    showMoods && height > width
      ? [styles.cardOuter, { maxHeight: height - bottomInset - 20 }]
      : styles.cardOuter
  ), [bottomInset, height, showMoods, width]);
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
    const styleId = playingGenre?.kind === 'style' && playingGenre.parent_id === id
      ? playingGenre.id : null;
    setSelection(prev => prev?.id === id ? null : { id, styleId });
  }, [playingGenre]);

  const starting = useRef(false);
  const [isStarting, setStarting] = useState(false);
  const playbackLoading = React.useContext(PlaybackLoadingContext);
  const loading = playbackLoading || (isStarting && !playing);
  const play = useCallback(async (option) => {
    if (starting.current || !(mood ? onPlayGenre : onPress)) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    starting.current = true;
    setStarting(true);
    try {
      if (!mood) return await onPress();
      if (!option) return await onPlayGenre({ kind: 'family', id: mood.id });
      const parent = rankedMoods?.find(item => item.id === mood.id);
      return await onPlayGenre({
        ...option.style,
        kind: 'style',
        parent: parent || { kind: 'family', id: mood.id, name_en: mood.name },
      });
    } finally {
      starting.current = false;
      setStarting(false);
    }
  }, [mood, rankedMoods, onPlayGenre, onPress]);
  const handlePress = useCallback(() => play(chosen), [play, chosen]);
  const handleSelectStyle = useCallback(async (styleId) => {
    if (starting.current || !mood) return;
    const option = options.find(item => item.id === styleId);
    if (styleId && !option) return;
    const next = { id: mood.id, styleId };
    setSelection(next);
    // Browsing never interrupts unrelated playback. An active mix switches
    // directly, and a failed start leaves its previous selection intact.
    if (playing) {
      const started = await play(option);
      if (started === false) setSelection(current => current === next ? selection : current);
    }
  }, [mood, options, play, playing, selection]);

  const cardEntering = useMemo(
    () => (reduceMotion ? undefined : FadeInDown.duration(600).springify()),
    [reduceMotion],
  );
  const subtitleMotion = useMemo(() => {
    if (reduceMotion) return {};
    // Overlap the two labels and settle the new one as the row finishes moving.
    const ease = Easing.bezier(0.33, 0, 0.25, 1);
    const duration = 400;
    const lead = 40;
    const distance = 20;
    return {
      layout: LinearTransition.duration(duration).easing(ease),
      entering: FadeInDown.duration(duration - lead).delay(lead).easing(ease)
        .withInitialValues({ transform: [{ translateY: distance }] }),
      exiting: FadeOutUp.duration(320).easing(ease)
        .withTargetValues({ transform: [{ translateY: -distance }] }),
    };
  }, [reduceMotion]);
  const cardInnerStyle = useMemo(
    () => [styles.cardInner, { height: cardHeight, paddingTop: topInset, marginBottom: -moodOverlap }],
    [cardHeight, topInset, moodOverlap],
  );
  const cardAccessibilityState = useMemo(
    () => ({ busy: loading || isStarting, disabled: isStarting }),
    [loading, isStarting],
  );
  const captionPart = (id, text) => (
    <Animated.View
      collapsable={false}
      pointerEvents="none"
      layout={subtitleMotion.layout}
      style={styles.captionPart}
    >
      <Animated.Text
        key={text}
        accessible={false}
        testID={id}
        entering={subtitleMotion.entering}
        exiting={subtitleMotion.exiting}
        adjustsFontSizeToFit
        minimumFontScale={0.8}
        numberOfLines={1}
        style={styles.subtitle}
      >
        {text}
      </Animated.Text>
    </Animated.View>
  );

  return (
    <Animated.View testID="your-mix-hero" entering={cardEntering} style={cardOuterStyle}>
      <View testID="your-mix-artwork" style={cardInnerStyle}>
        <Pressable
          onPress={handlePress}
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel={
            playing
              ? translate('pause')
              : translate('genreMixPlay', { name: mixName ? subtitle : title })
          }
          accessibilityState={cardAccessibilityState}
          accessibilityValue={!mood && family ? { text: subtitle } : undefined}
          disabled={isStarting}
          testID="your-mix-card"
        >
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
                loading={loading}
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
        </Pressable>
        <View pointerEvents="box-none" style={styles.contentContainer}>
          <Text
            accessible={false}
            pointerEvents="none"
            adjustsFontSizeToFit
            numberOfLines={1}
            style={styles.titleText}
          >
            {title}
          </Text>
          <View
            testID="your-mix-subtitle-row"
            collapsable={false}
            pointerEvents={showMenu && !isStarting ? 'box-none' : 'none'}
            style={styles.subtitleSlot}
          >
            <Animated.View
              testID="your-mix-subtitle"
              pointerEvents="box-none"
              layout={subtitleMotion.layout}
              style={styles.caption}
            >
              {captionPart('your-mix-genre', label)}
              {detail ? (
                <>
                  <Animated.Text
                    accessible={false}
                    pointerEvents="none"
                    testID="your-mix-divider"
                    layout={subtitleMotion.layout}
                    style={styles.divider}
                  >
                    ·
                  </Animated.Text>
                  {captionPart('your-mix-subgenre', detail)}
                </>
              ) : null}
              {showMenu ? (
                <>
                  <Animated.View
                    pointerEvents="none"
                    testID="your-mix-chevron"
                    layout={subtitleMotion.layout}
                  >
                    <Ionicons accessible={false} name="chevron-down" size={13} color="#ffffffd1" />
                  </Animated.View>
                  <MixStyleMenu
                    options={options}
                    selectedId={chosen?.id}
                    onSelect={handleSelectStyle}
                    disabled={isStarting}
                    subtitle={subtitle}
                  />
                </>
              ) : null}
            </Animated.View>
          </View>
          {loading && !auroraReady && (
            <ActivityIndicator color="#fff" style={styles.loading} />
          )}
        </View>
      </View>
      {showMoods && (
        <View testID="your-mix-moods" style={styles.moodShelf}>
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
  cardInner: {
    width: '100%',
    flexShrink: 1,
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
  subtitleSlot: {
    // Clip the slide at the outer edges only. Each label needs room to
    // finish moving while its own container is changing width.
    overflow: 'hidden',
    marginTop: -10,
    marginBottom: -13,
    alignItems: 'center',
  },
  caption: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    minHeight: 44,
    maxWidth: '100%',
  },
  divider: {
    fontSize: 15,
    color: 'rgba(255, 255, 255, 0.82)',
  },
  captionPart: {
    flexShrink: 1,
    overflow: 'visible',
  },
  subtitle: {
    flexShrink: 1,
    color: 'rgba(255, 255, 255, 0.82)',
    fontSize: 15,
    fontWeight: '500',
    letterSpacing: -0.25,
    textAlign: 'center',
  },
  loading: {
    position: 'absolute',
    top: '100%',
    alignSelf: 'center',
    marginTop: 12,
  },
  moodShelf: { flexShrink: 0 },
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
