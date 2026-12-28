import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  AccessibilityInfo, ActivityIndicator, Animated, AppState, Easing, Image, Platform, ScrollView,
  StyleSheet, Text, TouchableOpacity, useWindowDimensions, View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { runOnJS, useAnimatedReaction } from 'react-native-reanimated';
import { Ionicons } from '@expo/vector-icons';
import { requireOptionalNativeModule } from 'expo';
import { CollectionPlayButton } from '../../shared/components/CollectionActions';
import { useTranslation } from '../../shared/localization/useLanguage';
import { getSettings } from '../../shared/storage/settings';
import { libraryColors } from '../library/libraryTheme';
import { genreArtwork } from './genreArtwork';

const capsuleWidthRatio = 0.97;
const capsuleAspectRatio = 0.705;

// Older development builds can still load this screen from Metro without Expo UI.
const hasNativeGlassButton = Platform.OS === 'ios' &&
  parseInt(Platform.Version, 10) >= 26 && Boolean(requireOptionalNativeModule('ExpoUI'));

function GenrePlayButton({ item, playing, onPlay }) {
  const t = useTranslation();
  const title = t(playing ? 'pause' : 'playPlaylist');
  const actionLabel = playing ? t('pause') : t('genreMixPlay', { name: label(item) });

  if (hasNativeGlassButton) {
    const { Button, Host } = require('@expo/ui/swift-ui');
    const { accessibilityLabel, buttonBorderShape, buttonStyle, controlSize } = require('@expo/ui/swift-ui/modifiers');
    return (
      <Host matchContents colorScheme="dark" style={styles.play}>
        <Button
          label={title}
          systemImage={playing ? 'pause.fill' : 'play.fill'}
          onPress={onPlay}
          modifiers={[
            buttonStyle('glass'),
            buttonBorderShape('capsule'),
            controlSize('large'),
            accessibilityLabel(actionLabel),
          ]}
        />
      </Host>
    );
  }

  return (
    <CollectionPlayButton
      label={title}
      accessibilityLabel={actionLabel}
      onPress={onPlay}
      playing={playing}
      style={[styles.play, { backgroundColor: genreArtwork(item).playBackgroundColor }]}
    />
  );
}

function label(item) {
  const preferred = getSettings().language === 'ru' ? item?.name_ru : item?.name_en;
  return preferred || item?.name_en || item?.name_ru || '';
}

const GenreCoveredContext = React.createContext(false);

// The player slides the entire navigator offscreen without changing route focus.
// Only publish the crossing, so the gesture never renders the stack per frame.
export function GenreMotionProvider({ expandProgress, children }) {
  const [covered, setCovered] = useState(false);
  useAnimatedReaction(
    () => (expandProgress?.value ?? 0) >= 0.999,
    (next, previous) => {
      if (next !== Boolean(previous)) runOnJS(setCovered)(next);
    },
  );
  return <GenreCoveredContext.Provider value={covered}>{children}</GenreCoveredContext.Provider>;
}

function useGenreMotion(navigation, initiallyFocused) {
  const covered = React.useContext(GenreCoveredContext);
  const [focused, setFocused] = useState(initiallyFocused);
  const [foreground, setForeground] = useState(AppState.currentState === 'active');
  const [reduceMotion, setReduceMotion] = useState(true);
  useEffect(() => {
    let current = true;
    const motion = AccessibilityInfo.addEventListener('reduceMotionChanged', setReduceMotion);
    AccessibilityInfo.isReduceMotionEnabled()?.then(value => {
      if (current) setReduceMotion(value);
    });
    const app = AppState.addEventListener('change', state => setForeground(state === 'active'));
    return () => { current = false; motion?.remove(); app?.remove(); };
  }, []);
  useEffect(() => {
    setFocused(navigation?.isFocused?.() ?? initiallyFocused);
    const focus = navigation?.addListener?.('focus', () => setFocused(true));
    const blur = navigation?.addListener?.('blur', () => setFocused(false));
    return () => { focus?.(); blur?.(); };
  }, [navigation, initiallyFocused]);
  return !covered && focused && foreground && !reduceMotion;
}

export function GenreWaveCapsule({ item, isActive, index = 0, capsuleRef, hidden }) {
  const progress = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (!isActive) { progress.setValue(0); return; }
    // The grid in the reference slowly drifts across the original portraits.
    const phase = ((index * 3.7) % 18) / 18;
    progress.setValue(phase);
    const segment = (toValue, duration) => Animated.timing(progress, {
      toValue, duration, easing: Easing.inOut(Easing.sin), useNativeDriver: true, isInteraction: false,
    });
    const loop = Animated.loop(Animated.sequence([segment(0, 18000), segment(1, 18000)]));
    const intro = segment(1, 18000 * (1 - phase));
    intro.start(({ finished }) => { if (finished) loop.start(); });
    return () => { intro.stop(); loop.stop(); };
  }, [isActive, index, progress]);
  return <View ref={capsuleRef} collapsable={false} pointerEvents="none" style={[styles.capsule, hidden && styles.hiddenCapsule]}>
    <Animated.Image accessible={false} source={genreArtwork(item).portrait} resizeMode="cover"
      style={[styles.portrait, { transform: [
        { scale: progress.interpolate({ inputRange: [0, 1], outputRange: [1.04, 1.11] }) },
        { translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [-1, 2] }) },
      ] }]} />
    <View pointerEvents="none" style={styles.rim} />
  </View>;
}

function Notice({ loading, error, offline, onRetry }) {
  const t = useTranslation();
  if (loading) return <View style={styles.state}><ActivityIndicator /><Text style={styles.muted}>{t('genreMixLoading')}</Text></View>;
  return <View style={styles.state} testID={error ? 'genre-catalog-error' : 'genre-catalog-empty'}>
    <Text style={styles.muted}>{t(error ? 'genreMixUnavailable' : offline ? 'genreMixEmpty' : 'genreMixNoTracks')}</Text>
    {error && <TouchableOpacity onPress={onRetry} accessibilityRole="button" accessibilityLabel={t('genreMixRetry')}>
      <Text style={styles.retry}>{t('genreMixRetry')}</Text>
    </TouchableOpacity>}
  </View>;
}

export function measureGenreView(view, onMeasured, fallback = null) {
  const report = (x, y, width, height) => {
    onMeasured(Number.isFinite(x) && Number.isFinite(y) && width > 0 && height > 0
      ? { x, y, width, height }
      : fallback);
  };
  const rect = view?.getBoundingClientRect?.();
  if (rect?.width > 0 && rect.height > 0) {
    report(rect.x, rect.y, rect.width, rect.height);
  } else if (fallback) {
    onMeasured(fallback);
  } else if (view?.measureInWindow) {
    view.measureInWindow(report);
  } else {
    onMeasured(null);
  }
}

// The ScrollView survives switches between genres, history and results.
// Retain the exact offset even when no portraits are mounted.
export function createGenreScroll(initialOffset = 0) {
  let offset = initialOffset;
  const listeners = new Set();
  return {
    getOffset: () => offset,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    onScroll({ nativeEvent: { contentOffset } }) {
      if (offset === contentOffset.y) return;
      offset = contentOffset.y;
      listeners.forEach(notify => notify());
    },
  };
}

function ScrollingCapsule({ scroll, animate, bounds, gridTop, height, ...props }) {
  const active = useSyncExternalStore(scroll.subscribe, () => {
    const offset = scroll.getOffset();
    return animate && bounds && bounds.y + gridTop + bounds.height > offset && bounds.y + gridTop < offset + height;
  });
  return <GenreWaveCapsule {...props} isActive={active} />;
}

export function GenreMixSearchSection({ navigation, catalog, loading, error, offline, onRetry, onOpen, returningGenreId, genreScroll, scrollOffset = 0, isActive = true }) {
  const t = useTranslation();
  const animate = useGenreMotion(navigation, isActive);
  const { width, height } = useWindowDimensions();
  const scroll = useMemo(() => genreScroll ?? createGenreScroll(scrollOffset), [genreScroll, scrollOffset]);
  const tileWidth = (width - 40 - 24) / 3;
  const [gridTop, setGridTop] = useState(0);
  const [rowBounds, setRowBounds] = useState({});
  const capsuleViews = useRef(new Map());
  const families = useMemo(() => [...(catalog?.families ?? [])].sort((a,b) => b.track_count - a.track_count), [catalog]);
  function openFamily(item, event) {
    const touch = event?.nativeEvent;
    const tile = rowBounds[item.id];
    let pressBounds = null;
    // The press coordinates belong to the tile because its artwork and label
    // pass touches through to the tile itself.
    if (touch && tile && Number.isFinite(touch.pageX) && touch.pageY > 0 &&
        touch.locationX >= 0 && touch.locationX <= tileWidth &&
        touch.locationY >= 0 && touch.locationY <= tile.height) {
      const capsuleWidth = tileWidth * capsuleWidthRatio;
      pressBounds = {
        x: touch.pageX - touch.locationX + (tileWidth - capsuleWidth) / 2,
        y: touch.pageY - touch.locationY,
        width: capsuleWidth,
        height: capsuleWidth / capsuleAspectRatio,
      };
    }
    measureGenreView(capsuleViews.current.get(item.id), bounds => {
      if (bounds) onOpen?.(item, bounds);
      else onOpen?.(item);
    }, pressBounds);
  }
  return <View style={styles.section}>
    <Text accessibilityRole="header" style={styles.sectionTitle}>{t('genreMixes')}</Text>
    {loading || error || !families.length
      ? <Notice {...{ loading, error, offline, onRetry }} />
      : <View style={styles.grid} testID="genre-family-grid" onLayout={e => setGridTop(e.nativeEvent.layout.y)}>
        {families.map((item, index) => {
          const bounds = rowBounds[item.id];
          return <TouchableOpacity key={item.id} style={[styles.tile, { width: tileWidth }]}
            onLayout={e => {
              const { y, height: tileHeight } = e.nativeEvent.layout;
              setRowBounds(prev => prev[item.id]?.y === y && prev[item.id].height === tileHeight ? prev : { ...prev, [item.id]: { y, height: tileHeight } });
            }}
            accessibilityRole="button" accessibilityLabel={label(item)}
            onPress={event => openFamily(item, event)}>
            <ScrollingCapsule item={item} index={index} scroll={scroll} animate={animate}
              bounds={bounds} gridTop={gridTop} height={height} hidden={returningGenreId === item.id} capsuleRef={view => {
              if (view) capsuleViews.current.set(item.id, view);
              else capsuleViews.current.delete(item.id);
            }} />
            <Text pointerEvents="none" style={styles.tileTitle}>{label(item)}</Text>
          </TouchableOpacity>;
        })}
      </View>}
  </View>;
}

function GenreBackdropMotion({ source }) {
  const opacity = useRef(new Animated.Value(0)).current;
  const reveal = useMemo(() => Animated.timing(opacity, {
    toValue: 1,
    duration: 300,
    easing: Easing.inOut(Easing.ease),
    useNativeDriver: true,
    isInteraction: false,
  }), [opacity]);

  useEffect(() => () => reveal.stop(), [reveal]);

  return (
    <Animated.View style={[StyleSheet.absoluteFill, { opacity }]}>
      <Image
        accessible={false}
        source={source}
        resizeMode="cover"
        fadeDuration={0}
        style={styles.fullImage}
        onLoad={() => reveal.start()}
      />
    </Animated.View>
  );
}

function GenreBackdrop({ item, navigation, isActive, onReady }) {
  const art = genreArtwork(item);
  const animate = useGenreMotion(navigation, isActive);
  return <View testID="genre-page-backdrop" pointerEvents="none" style={StyleSheet.absoluteFill}>
    <Image accessible={false} source={art.still} resizeMode="cover" fadeDuration={0} style={styles.fullImage}
      onLoad={onReady} onError={onReady} />
    {animate && <GenreBackdropMotion key={art.loop} source={art.loop} />}
  </View>;
}

function GenrePage({ item, navigation, isActive, onBack, onBackdropReady, children }) {
  const t = useTranslation();
  const insets = useSafeAreaInsets();
  return <View style={styles.page}>
    {item && <GenreBackdrop {...{ item, navigation, isActive }} onReady={onBackdropReady} />}
    <View style={[styles.content, { paddingTop: insets.top || 0 }]}>
      <TouchableOpacity style={styles.back} onPress={onBack} accessibilityRole="button" accessibilityLabel={t('back')}>
        <Ionicons name="chevron-back" size={25} color={libraryColors.text} />
      </TouchableOpacity>
      {children}
    </View>
  </View>;
}

function Hero({ item, context, stylesLink, onPlay, playingGenre, children }) {
  const t = useTranslation();
  const insets = useSafeAreaInsets();
  const playing = Boolean(playingGenre && item && playingGenre.kind === item.kind && playingGenre.id === item.id);
  return <ScrollView contentContainerStyle={[styles.hero, { paddingBottom: Math.max(24, insets.bottom || 0) }]}
    bounces={false}
    showsVerticalScrollIndicator={false}>
    <Text accessibilityRole="header" style={styles.title}>{label(item)}</Text>
    {context ? <Text style={[styles.detailText, styles.context]}>{context}</Text> : null}
    {item?.kind === 'style' && <Text style={styles.detailText}>{t('trackCount', { count: item.track_count ?? 0 })}</Text>}
    <GenrePlayButton item={item} playing={playing} onPlay={onPlay} />
    {stylesLink}
    {children}
  </ScrollView>;
}

function childrenOf(catalog, family) {
  return (catalog?.styles ?? []).filter(style => style.parent_id === family?.id).sort((a,b) => b.track_count - a.track_count);
}

export function GenreMixFamilyScreen({ route, navigation, onBack, onPlay, playingGenre, onOpenStyles, catalog, loading, error, offline, onRetry, onBackdropReady, isActive = true }) {
  const t = useTranslation();
  const family = route?.params?.family || route?.params?.item;
  const styleCount = childrenOf(catalog, family).length;
  const descriptionKey = `genreMixDescription.${family?.id}`;
  const description = t(descriptionKey);
  const linkLabel = t('genreMixStylesLink', { count: styleCount });
  const stylesLink = styleCount > 0 ? (
    <TouchableOpacity
      style={styles.stylesAction}
      accessibilityRole="button"
      accessibilityLabel={linkLabel}
      onPress={() => onOpenStyles?.(family)}
    >
      <Text style={styles.actionLabel}>{linkLabel}</Text>
      <Ionicons name="chevron-forward" size={14} color={libraryColors.text} />
    </TouchableOpacity>
  ) : null;
  return <GenrePage item={family} {...{ navigation, isActive, onBack, onBackdropReady }}>
    <Hero playingGenre={playingGenre} item={family} context={description === descriptionKey ? null : description}
      stylesLink={stylesLink} onPlay={() => onPlay?.(family)}>
      {(loading || error || !styleCount) && <Notice {...{ loading, error, offline, onRetry }} />}
    </Hero>
  </GenrePage>;
}

export function GenreMixStylesScreen({ route, onBack, onOpenStyle, catalog, offline }) {
  const t = useTranslation();
  const insets = useSafeAreaInsets();
  const family = route?.params?.family || route?.params?.item;
  const children = childrenOf(catalog, family);
  return <GenrePage onBack={onBack}>
    <ScrollView contentContainerStyle={[styles.list, { paddingBottom: (insets.bottom || 0) + 20 }]}>
      <Text accessibilityRole="header" style={styles.listTitle}>{label(family)}</Text>
      {children.map(style => <TouchableOpacity key={style.id} style={styles.row} accessibilityRole="button" onPress={() => onOpenStyle?.(style)}>
        <Text style={styles.styleName}>{label(style)}</Text>
        <Text style={styles.rowCount}>{t('trackCount', { count: style.track_count })}</Text>
        <Ionicons name="chevron-forward" size={17} color={libraryColors.secondaryText} />
      </TouchableOpacity>)}
      {!children.length && <Notice offline={offline} />}
    </ScrollView>
  </GenrePage>;
}

export function GenreMixStyleScreen({ route, navigation, onBack, onPlay, playingGenre, isActive = true }) {
  const style = route?.params?.style || route?.params?.item;
  return <GenrePage item={style} {...{ navigation, isActive, onBack }}>
    <Hero playingGenre={playingGenre} item={style} context={label(route?.params?.parent)} onPlay={() => onPlay?.({ ...style, parent: route?.params?.parent })} />
  </GenrePage>;
}

const styles = StyleSheet.create({
  section: { paddingTop: 12 },
  sectionTitle: { fontSize: 18, fontWeight: '600', letterSpacing: -0.3, color: libraryColors.text, marginBottom: 12 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', columnGap: 11, rowGap: 16 },
  tile: { alignItems: 'center' },
  capsule: { width: `${capsuleWidthRatio * 100}%`, aspectRatio: capsuleAspectRatio, overflow: 'hidden', borderRadius: 999, backgroundColor: '#292727' },
  hiddenCapsule: { opacity: 0 },
  portrait: { width: '100%', height: '100%' },
  rim: { ...StyleSheet.absoluteFillObject, borderRadius: 999, borderWidth: 1, borderColor: 'rgba(255,255,255,0.10)' },
  tileTitle: { color: '#f8f6f5', fontSize: 14, fontWeight: '600', letterSpacing: -0.35, textAlign: 'center', marginTop: 6 },
  page: { flex: 1, backgroundColor: libraryColors.background },
  content: { flex: 1 },
  fullImage: { position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' },
  back: { width: 44, height: 44, marginLeft: 10, justifyContent: 'center', alignItems: 'center' },
  hero: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 20, paddingTop: 20 },
  title: { fontSize: 32, fontWeight: '700', letterSpacing: -1, textAlign: 'center', color: libraryColors.text, marginBottom: 8 },
  detailText: { color: libraryColors.text, fontSize: 15, lineHeight: 22, textAlign: 'center' },
  context: { maxWidth: 300, textShadowColor: 'rgba(0,0,0,0.65)', textShadowRadius: 4 },
  play: { marginTop: 16 },
  stylesAction: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 4, minHeight: 44, paddingHorizontal: 10 },
  actionLabel: { flexShrink: 1, fontSize: 14, fontWeight: '600', color: libraryColors.text, textShadowColor: 'rgba(0,0,0,0.65)', textShadowRadius: 4 },
  list: { paddingHorizontal: 20 },
  listTitle: { color: libraryColors.text, fontSize: 28, letterSpacing: -0.8, fontWeight: '700', marginTop: 12, marginBottom: 12 },
  row: { minHeight: 48, paddingVertical: 8, flexDirection: 'row', alignItems: 'center', gap: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderColor: libraryColors.selectedSurface },
  styleName: { flex: 1, color: libraryColors.text, fontSize: 16 },
  rowCount: { color: libraryColors.secondaryText, fontSize: 13 },
  state: { alignItems: 'center', padding: 20, gap: 8 },
  muted: { color: '#aaa5ab', textAlign: 'center' },
  retry: { padding: 10, color: '#ffdab9' },
});
