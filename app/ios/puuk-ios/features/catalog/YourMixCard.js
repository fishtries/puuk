import {
  useLanguage,
  useTranslation,
} from '../../shared/localization/useLanguage';
import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  View,
  Text,
  StyleSheet,
  AccessibilityInfo,
  AppState,
  Platform,
  Image,
  Pressable,
  ActionSheetIOS,
  ActivityIndicator,
  useWindowDimensions,
} from 'react-native';

import {
  requireNativeViewManager,
  requireOptionalNativeModule,
} from 'expo-modules-core';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
  Easing,
  FadeInDown,
  FadeOutUp,
  LinearTransition,
} from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';

import {
  PlaybackLoadingContext,
  TrackCardContext,
} from '../../shared/components/TrackCard';
import { discoveries, vacationsSeed } from './mixSources';
import MixOrbit from './MixOrbit';
import { genreLabel, defaultMoods, visibleMoods } from './homeMoods';
import MixStyleMenu from './MixStyleMenu';

const auroraStill = require('../../assets/your-mix/your-still.jpg');
const auroraLoop = require('../../assets/your-mix/aurora-loop.gif');

const originals = defaultMoods.map((id, i) => ({
  id,
  name: ['Electronic', 'Hip-Hop', 'Pop', 'Ambient', 'Latin'][i],
}));

const CARD_FADE_COLORS = [
  '#0006',
  'transparent',
  '#0007',
  '#0002',
  '#0007',
  '#000d',
  '#000',
];
const CARD_FADE_LOCATIONS = [0, 0.21, 0.45, 0.71, 0.815, 0.93, 1];

const vibes = [
  [null, 'Моя волна', 'My wave'],
  [
    'favorites',
    'Любимое',
    'Favorites',
    'только из избранного',
    'from your favorites',
    'в избранном пока нет треков',
    'no favorites yet',
  ],
  [
    'discoveries',
    'Открытия',
    'Discoveries',
    'новые для тебя треки',
    'new tracks for you',
    'нет новых треков в подборках',
    'no new tracks in your mixes',
  ],
  [
    'vacations',
    'Vacations',
    'Vacations',
    'в духе Vacations',
    'in the style of Vacations',
    'нет доступных треков Vacations',
    'no Vacations tracks available',
  ],
  [
    'other',
    'Другое',
    'Other',
    'для смены настроения',
    'try a different mood',
    'нет доступных жанров',
    'no genres available',
  ],
  [
    'vault',
    'Архив',
    'Vault',
    'давно не звучало',
    'not played in a while',
    'в архиве пока нет треков',
    'no tracks in the vault yet',
  ],
  [
    'recent',
    'Недавнее',
    'Recent',
    'по недавним прослушиваниям',
    'recently played',
    'история пока пуста',
    'no recent plays yet',
  ],
];

const NativeAurora =
  Platform.OS === 'ios' && requireOptionalNativeModule('PuukAurora')
    ? requireNativeViewManager('PuukAurora')
    : null;

// Expo Go includes ExpoGL but cannot load the local PuukAurora module.
// Load GL lazily so older standalone binaries still open the home screen.
const ExpoAurora = requireOptionalNativeModule('ExpoGL')
  ? require('./aurora/ExpoAurora').default
  : null;

const AuroraMotion = React.memo(function AuroraMotion({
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
        index={0}
        onReady={onReady}
        onFailure={handleFailure}
        style={styles.artwork}
        testID="your-mix-aurora-motion"
      />
    );
  }
  if (paused) return null;
  if (NativeAurora) {
    return (
      <NativeAurora
        accessible={false}
        isPlaying={isPlaying}
        mood={0}
        style={styles.artwork}
        testID="your-mix-aurora-motion"
      />
    );
  }
  return (
    <Image
      accessible={false}
      source={auroraLoop}
      resizeMode="cover"
      style={styles.artwork}
      testID="your-mix-aurora-motion"
    />
  );
});

const YourMixCard = React.memo(function YourMixCard({
  onPress,
  onPlayGenre,
  sources,
  onPlayTrack,
  onPlayTrackList,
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

  const [selection, setSelection] = useState(null);
  const selectedId = selection?.id;
  const moods = useMemo(
    () =>
      rankedMoods
        ? visibleMoods(rankedMoods, selectedId).map((item) => ({
            id: item.id,
            name: item.name_en || item.name_ru || item.id,
          }))
        : originals,
    [rankedMoods, selectedId],
  );
  const mood = moods.find((item) => item.id === selectedId);
  const ru = language === 'ru';
  const items = useMemo(
    () =>
      vibes.map((v, art) => ({
        art,
        id: v[0],
        name: v[ru ? 1 : 2],
        hint: v[ru ? 3 : 4],
        empty: v[ru ? 5 : 6],
        genre: v[0] === 'other',
      })),
    [ru],
  );
  const active = items.find((item) => item.id === selectedId);
  const list = active?.id ? active : null;
  const tracks = sources?.[selectedId];
  const unavailable =
    list &&
    (list.genre
      ? !onPlayGenre || !moods.length
      : list.id === 'vacations'
        ? !sources || !onPlayTrack
        : !onPlayTrackList ||
          !sources ||
          (list.id !== 'discoveries' && !tracks?.length));
  const request = useRef(null);
  const [failure, setFailure] = useState(null);
  useEffect(() => {
    setFailure(null);
    return () => request.current?.abort();
  }, [selectedId]);
  const waveMood = mood ?? (!list && trackMoodId ? { id: trackMoodId } : null);
  const options = useMemo(() => {
    if (!selectedId) return [];
    return (genreStyles ?? [])
      .filter(
        (style) =>
          style.parent_id === selectedId && style.track_count !== 0 && style.id,
      )
      .sort((a, b) => b.track_count - a.track_count)
      .map((style) => ({
        id: style.id,
        label: genreLabel(style, language),
        style,
      }))
      .filter((option) => option.label);
  }, [genreStyles, selectedId, language]);
  const chosen = options.find((option) => option.id === selection?.styleId);
  useEffect(() => {
    if (selection && !mood && !list) setSelection(null);
    else if (selection?.styleId && !chosen) setSelection({ id: selectedId });
  }, [selection, selectedId, mood, list, chosen]);

  const title = translate('yourMix');
  const family = waveMood && translate('mood.' + waveMood.id);
  const mixName = mood
    ? translate('genreMix', { genre: mood.name }).toLowerCase()
    : null;
  const detectedStyle =
    family &&
    trackMoodId === waveMood.id &&
    trackStyle?.toLowerCase() !== family.toLowerCase()
      ? trackStyle
      : null;
  const showMenu =
    Platform.OS === 'ios' && mood && onPlayGenre && options.length > 0;
  const detail =
    chosen?.label ||
    detectedStyle ||
    (showMenu ? translate('genreMixAllStyles') : null);
  const label =
    failure ||
    (unavailable ? list.empty : list?.hint) ||
    mixName ||
    family ||
    translate('mixTaste');
  const subtitle = detail ? `${label} · ${detail}` : label;
  const playing = Boolean(
    mood &&
    (chosen
      ? playingGenre?.kind === 'style' && playingGenre.id === chosen.id
      : playingGenre?.kind === 'family' && playingGenre.id === mood.id),
  );

  const { width, height } = useWindowDimensions();
  const orbitHeight = Math.min(
    1.41 * width,
    Math.max(width * 1.18, height - bottomInset - 20),
  );
  const cardOuterStyle = {
    width: '100%',
    marginBottom: width * (632 / 430 - 1.41) - 12,
  };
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

  const handleSelectMood = useCallback(
    (id) => {
      const styleId =
        playingGenre?.kind === 'style' && playingGenre.parent_id === id
          ? playingGenre.id
          : null;
      setSelection((prev) => (!id || prev?.id === id ? null : { id, styleId }));
    },
    [playingGenre],
  );

  const chooseGenre = useCallback(() => {
    if (!onPlayGenre || !moods.length) return;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: translate('genreMixes'),
        options: [...moods.map((item) => item.name), translate('cancel')],
        cancelButtonIndex: moods.length,
        userInterfaceStyle: 'dark',
      },
      (index) => {
        const next = moods[index];
        if (next && next.id !== selectedId) handleSelectMood(next.id);
      },
    );
  }, [moods, selectedId, handleSelectMood, translate, onPlayGenre]);

  const starting = useRef(false);
  const [isStarting, setStarting] = useState(false);
  const playbackLoading = React.useContext(PlaybackLoadingContext);
  const loading = playbackLoading || (isStarting && !playing);
  const play = useCallback(
    async (option) => {
      if (starting.current || unavailable) return;
      if (list?.genre) return chooseGenre();
      if (!list && !(mood ? onPlayGenre : onPress)) return;
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      starting.current = true;
      setStarting(true);
      try {
        if (list?.id === 'discoveries' || list?.id === 'vacations') {
          const controller = new AbortController();
          request.current = controller;
          const timeout = setTimeout(() => {
            if (!controller.signal.aborted)
              setFailure(ru ? 'нет ответа · повторить' : 'no response · retry');
            controller.abort();
          }, 12000);
          setFailure(null);
          try {
            const seed = list.id === 'vacations';
            const result = await (seed ? vacationsSeed : discoveries)(
              { ...sources, ...sources.context?.() },
              controller.signal,
            );
            if (controller.signal.aborted) return;
            if (!seed && result === null)
              return setFailure(
                ru
                  ? 'не удалось проверить всю историю'
                  : 'could not verify full history',
              );
            if (seed ? !result : !result.length) return setFailure(list.empty);
            return seed
              ? onPlayTrack(result, { source: 'search' })
              : onPlayTrackList(result, 0);
          } catch {
            if (!controller.signal.aborted)
              setFailure(
                ru
                  ? 'не удалось загрузить · повторить'
                  : 'could not load · retry',
              );
          } finally {
            clearTimeout(timeout);
            request.current = null;
          }
        }
        if (list) return await onPlayTrackList(tracks, 0);
        if (!mood) return await onPress();
        if (!option) return await onPlayGenre({ kind: 'family', id: mood.id });
        const parent = rankedMoods?.find((item) => item.id === mood.id);
        return await onPlayGenre({
          ...option.style,
          kind: 'style',
          parent: parent || { kind: 'family', id: mood.id, name_en: mood.name },
        });
      } finally {
        starting.current = false;
        setStarting(false);
      }
    },
    [
      list,
      onPlayTrackList,
      mood,
      rankedMoods,
      onPlayGenre,
      onPress,
      unavailable,
      chooseGenre,
      sources,
      ru,
      onPlayTrack,
      tracks,
    ],
  );
  const handlePress = useCallback(() => play(chosen), [play, chosen]);
  const handleSelectStyle = useCallback(
    async (styleId) => {
      if (starting.current || !mood) return;
      const option = options.find((item) => item.id === styleId);
      if (styleId && !option) return;
      const next = { id: mood.id, styleId };
      setSelection(next);
      // Browsing never interrupts unrelated playback. An active mix switches
      // directly, and a failed start leaves its previous selection intact.
      if (playing) {
        const started = await play(option);
        if (started === false)
          setSelection((current) => (current === next ? selection : current));
      }
    },
    [mood, options, play, playing, selection],
  );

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
      entering: FadeInDown.duration(duration - lead)
        .delay(lead)
        .easing(ease)
        .withInitialValues({ transform: [{ translateY: distance }] }),
      exiting: FadeOutUp.duration(320)
        .easing(ease)
        .withTargetValues({ transform: [{ translateY: -distance }] }),
    };
  }, [reduceMotion]);
  const cardInnerStyle = [styles.cardInner, { height: orbitHeight }];
  const cardAccessibilityState = useMemo(
    () => ({
      busy: loading || isStarting,
      disabled: Boolean(isStarting || unavailable),
    }),
    [loading, isStarting, unavailable],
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
        style={[
          styles.subtitle,
          { fontSize: width * 0.0364, color: '#fffbf7' },
        ]}
      >
        {text}
      </Animated.Text>
    </Animated.View>
  );

  return (
    <Animated.View
      testID="your-mix-hero"
      entering={cardEntering}
      style={cardOuterStyle}
    >
      <View testID="your-mix-artwork" style={cardInnerStyle}>
        <Pressable
          onPress={handlePress}
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel={
            playing
              ? translate('pause')
              : translate('genreMixPlay', {
                  name: list?.name || (mixName ? subtitle : title),
                })
          }
          accessibilityState={cardAccessibilityState}
          accessibilityValue={
            list || (!mood && family) ? { text: subtitle } : undefined
          }
          disabled={Boolean(isStarting || unavailable)}
          testID="your-mix-card"
        >
          <View pointerEvents="none" style={StyleSheet.absoluteFill}>
            <View
              style={[StyleSheet.absoluteFill, { bottom: -orbitHeight * 0.19 }]}
            >
              {(!mountAurora || !auroraReady) && (
                <Image
                  accessible={false}
                  source={auroraStill}
                  resizeMode="cover"
                  style={styles.artwork}
                />
              )}
              {mountAurora && (
                <AuroraMotion
                  loading={loading}
                  paused={pauseAurora}
                  onReady={handleAuroraReady}
                  onFallback={handleAuroraFallback}
                />
              )}
            </View>
            <LinearGradient
              colors={CARD_FADE_COLORS}
              locations={CARD_FADE_LOCATIONS}
              style={StyleSheet.absoluteFill}
            />
          </View>
        </Pressable>
        <View
          pointerEvents="box-none"
          style={[
            styles.contentContainer,
            {
              position: 'absolute',
              left: 0,
              right: 0,
              top: orbitHeight - width * 0.803,
            },
          ]}
        >
          <Pressable
            testID="your-mix-return"
            pointerEvents={selectedId ? 'auto' : 'none'}
            accessible={Boolean(selectedId)}
            accessibilityRole="button"
            accessibilityLabel={items[0].name}
            style={{ alignSelf: 'center' }}
            onPress={() => handleSelectMood(null)}
          >
            <Text
              accessible={false}
              pointerEvents="none"
              adjustsFontSizeToFit
              numberOfLines={1}
              style={[
                styles.titleText,
                {
                  fontSize: width * 0.121,
                  lineHeight: width * 0.145,
                },
              ]}
            >
              {title}
            </Text>
          </Pressable>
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
                    <Ionicons
                      accessible={false}
                      name="chevron-down"
                      size={13}
                      color="#ffffffd1"
                    />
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
      <MixOrbit
        items={items}
        selectedId={mood ? 'other' : (selectedId ?? null)}
        width={width}
        reduceMotion={reduceMotion}
        paused={!mountAurora || pauseAurora}
        onSelect={(id) =>
          id === 'other' && (mood || list?.genre)
            ? chooseGenre()
            : handleSelectMood(id)
        }
        onChoose={chooseGenre}
      />
    </Animated.View>
  );
});

export default YourMixCard;

const styles = StyleSheet.create({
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
    marginTop: -6,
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
});
