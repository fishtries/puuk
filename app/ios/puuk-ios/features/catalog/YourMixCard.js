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
  ActivityIndicator,
  useWindowDimensions,
} from 'react-native';
import {
  requireNativeViewManager,
  requireOptionalNativeModule,
} from 'expo-modules-core';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
  Easing, FadeInDown, FadeOutUp, LinearTransition,
} from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';

import { getWaveHeight } from './homeLayout';
import { PlaybackLoadingContext, TrackCardContext } from '../../shared/components/TrackCard';
import { genreArtwork, genrePalette } from '../search/genreArtwork';
import { motionIndex } from './homeMoods';

const auroraStill = require('../../assets/your-mix/your-still.jpg');
const auroraLoop = require('../../assets/your-mix/aurora-loop.gif');

const originalStills = {
  electronic: require('../../assets/your-mix/electronic-still.jpg'),
  'hip-hop': require('../../assets/your-mix/hiphop-still.jpg'),
  pop: require('../../assets/your-mix/pop-still.jpg'),
  ambient: require('../../assets/your-mix/ambient-still.jpg'),
  latin: require('../../assets/your-mix/latin-still.jpg'),
};

const CARD_FADE_COLORS = [
  'rgba(0, 0, 0, 0.30)',
  'rgba(0, 0, 0, 0.18)',
  'rgba(0, 0, 0, 0)',
  'rgba(0, 0, 0, 0)',
  'rgba(0, 0, 0, 0.04)',
  'rgba(0, 0, 0, 0.20)',
  '#000000',
];
const CARD_FADE_LOCATIONS = [0, 0.12, 0.26, 0.82, 0.90, 0.96, 1];

function moodArtwork(id) {
  const index = motionIndex[genrePalette(id)];
  if (!index) return null;
  if (originalStills[id]) return { index, still: originalStills[id] };
  const { still, loop } = genreArtwork({ id });
  return { index, still, loop };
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

const YourMixCard = React.memo(function YourMixCard({
  onPress,
  bottomInset = 0,
  miniPlayerHeight = 0,
  trackMoodId,
  trackStyle,
  isVisible = true,
  paused = false,
}) {
  const translate = useTranslation();
  const { height } = useWindowDimensions();
  const cardHeight = getWaveHeight(height, miniPlayerHeight, bottomInset);
  const waveMood = useMemo(() => moodArtwork(trackMoodId), [trackMoodId]);
  const title = translate('yourMix');
  const family = waveMood && translate('mood.' + trackMoodId);
  const label = family || translate('mixTaste');
  const detail = family && trackStyle?.toLowerCase() !== family.toLowerCase() ? trackStyle : null;
  const subtitle = detail ? `${label} · ${detail}` : label;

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
  const [auroraReady, setAuroraReady] = useState(false);
  // Only a live Expo GL surface reports ready. Retain its last frame across
  // tab switches, scrolling and Control Center, without rendering offscreen.
  const mountAurora = (isVisible || auroraReady) && appState !== 'background' && !reduceMotion;
  const pauseAurora = !isVisible || paused || appState !== 'active';
  const animate = mountAurora && !pauseAurora;
  useEffect(() => {
    if (!mountAurora) setAuroraReady(false);
  }, [mountAurora]);
  const handleAuroraReady = useCallback(() => setAuroraReady(true), []);
  const handleAuroraFallback = useCallback(() => setAuroraReady(false), []);

  const starting = useRef(false);
  const [isStarting, setStarting] = useState(false);
  const playbackLoading = React.useContext(PlaybackLoadingContext);
  const loading = playbackLoading || isStarting;
  const handlePress = useCallback(async () => {
    if (starting.current || !onPress) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
    starting.current = true;
    setStarting(true);
    try {
      return await onPress();
    } finally {
      starting.current = false;
      setStarting(false);
    }
  }, [onPress]);

  const subtitleMotion = useMemo(() => {
    if (!animate) return {};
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
  }, [animate]);
  const cardInnerStyle = useMemo(
    () => [styles.cardInner, { height: cardHeight }],
    [cardHeight],
  );
  const cardAccessibilityState = useMemo(
    () => ({ busy: loading, disabled: isStarting }),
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
    <View testID="your-mix-hero" style={styles.cardOuter}>
      <View testID="your-mix-artwork" style={cardInnerStyle}>
        <Pressable
          onPress={handlePress}
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel={translate('genreMixPlay', { name: title })}
          accessibilityState={cardAccessibilityState}
          accessibilityValue={family ? { text: subtitle } : undefined}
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
              style={StyleSheet.absoluteFill}
            />
          </View>
        </Pressable>
        <View
          testID="your-mix-content"
          pointerEvents="none"
          style={styles.contentContainer}
        >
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
            pointerEvents="none"
            style={styles.subtitleSlot}
          >
            <Animated.View
              testID="your-mix-subtitle"
              pointerEvents="none"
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
                    entering={subtitleMotion.entering}
                    exiting={subtitleMotion.exiting}
                    style={styles.divider}
                  >
                    ·
                  </Animated.Text>
                  {captionPart('your-mix-subgenre', detail)}
                </>
              ) : null}
            </Animated.View>
          </View>
          {loading && !auroraReady && (
            <ActivityIndicator color="#fff" style={styles.loading} />
          )}
        </View>
      </View>
    </View>
  );
});

export default YourMixCard;

const captionShadow = {
  textShadowColor: 'rgba(0, 0, 0, 0.42)',
  textShadowOffset: { width: 0, height: 1 },
  textShadowRadius: 6,
};

const styles = StyleSheet.create({
  cardOuter: {
    width: '100%',
  },
  cardInner: {
    width: '100%',
    overflow: 'hidden',
    backgroundColor: '#000000',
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
    textShadowColor: 'rgba(0, 0, 0, 0.42)',
    textShadowOffset: { width: 0, height: 2 },
    textShadowRadius: 12,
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
    ...captionShadow,
    fontSize: 15,
    color: 'rgba(255, 255, 255, 0.82)',
  },
  captionPart: {
    flexShrink: 1,
    overflow: 'visible',
  },
  subtitle: {
    ...captionShadow,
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
});
