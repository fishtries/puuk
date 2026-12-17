import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AccessibilityInfo, Animated, AppState, Easing, Image, StyleSheet, Switch, Text,
  TouchableOpacity, useWindowDimensions, View,
} from 'react-native';
import convert from 'color-convert';
import { LinearGradient } from 'expo-linear-gradient';
import { Ionicons } from '@expo/vector-icons';
import { getWaveSpring } from '../../components/fullplayer/lyrics/lyricDepth';
import { linerProgress } from '../../components/fullplayer/lyrics/linerMotion';
import { mixCoverSource } from '../../shared/media/mixCover';
import { DEFAULT_SETTINGS, t, updateSetting } from '../../shared/storage/settings';
import { SettingsPage, usePageSettings } from './SettingsPage';
import settingsStyles from './settingsStyles';

const TAB_STYLES = [
  { value: 'fade', title: 'tabBarFade', description: 'tabBarFadeDescription' },
  { value: 'pill', title: 'tabBarPill', description: 'tabBarPillDescription' },
];

const OPTIONS = [
  { smooth: false, title: 'lyricsMotionWave', description: 'lyricsMotionWaveDescription' },
  { smooth: true, title: 'lyricsMotionSmooth', description: 'lyricsMotionSmoothDescription' },
];

const PREVIEW_DURATION = 1000;
const STROKE_SPACING = 14;
const STROKE_HEIGHT = 4.5;
const CLIP_HEIGHT = 77;
const EDGE_FADE = 11;
const ACTIVE_LINE = 2;
const SAMPLE_TIMES = Array.from({ length: 21 }, (_, i) => i / 20);
const VISIBLE_SLOTS = [-1, 0, 1, 2, 3, 4, 5, 6];
const STROKE_WIDTHS = ['53%', '79%', '62%', '74%', '86%', '58%', '70%', '47%', '76%'];

function offsets(smooth, slot) {
  const delay = getWaveSpring(Math.min(5, Math.max(1, slot)), ACTIVE_LINE + 1, false, false).delay;
  return SAMPLE_TIMES.map(time => {
    if (smooth) {
      return -STROKE_SPACING * linerProgress(time - 0.1, 0, 0.75, Math.abs(slot - ACTIVE_LINE));
    }
    const springPhase = Math.max(0, Math.min(1, (time - 0.29 - delay) / 0.48));
    return -STROKE_SPACING * Easing.out(Easing.cubic)(springPhase);
  });
}

const PREVIEWS = OPTIONS.map(({ smooth }) => VISIBLE_SLOTS.map(slot => offsets(smooth, slot)));

function brightness(slot) {
  const distance = Math.abs(slot - ACTIVE_LINE);
  return distance === 0 ? 1 : distance === 1 ? 0.62 : 0.37;
}

function previewLineStyle(variant, line, progress) {
  const inputRange = [];
  const positions = [];
  const brightnesses = [];
  for (let index = VISIBLE_SLOTS.length - 1; index >= 0; index -= 1) {
    const slot = VISIBLE_SLOTS[index];
    const step = line - slot;
    for (let sample = 0; sample < SAMPLE_TIMES.length - 1; sample += 1) {
      const time = SAMPLE_TIMES[sample];
      inputRange.push(step + time);
      positions.push(2 + slot * STROKE_SPACING + PREVIEWS[variant][index][sample]);
      const blend = Math.max(0, Math.min(1, (time - 0.38) / 0.33));
      brightnesses.push(brightness(slot) + (brightness(slot - 1) - brightness(slot)) * blend);
    }
  }
  // A line keeps its native interpolation as it crosses the window. Only
  // completely faded lines are inserted or removed at the end of a step.
  const translateY = progress.interpolate({
    inputRange, outputRange: positions, extrapolate: 'clamp',
  });
  const brightnessNode = progress.interpolate({
    inputRange, outputRange: brightnesses, extrapolate: 'clamp',
  });
  const fade = translateY.interpolate({
    inputRange: [0, EDGE_FADE, CLIP_HEIGHT - STROKE_HEIGHT - EDGE_FADE, CLIP_HEIGHT - STROKE_HEIGHT],
    outputRange: [0, 1, 1, 0],
    extrapolate: 'clamp',
  });
  return { opacity: Animated.multiply(brightnessNode, fade), transform: [{ translateY }] };
}

const PreviewLine = React.memo(function PreviewLine({ variant, line, progress, tint }) {
  const motion = useMemo(() => previewLineStyle(variant, line, progress), [variant, line, progress]);
  const widthIndex = (line % STROKE_WIDTHS.length + STROKE_WIDTHS.length) % STROKE_WIDTHS.length;
  return <Animated.View style={[styles.stroke, { width: STROKE_WIDTHS[widthIndex], backgroundColor: tint }, motion]} />;
});

function MotionPreview({ variant, firstLine, progress, selected, accent }) {
  const tint = selected ? accent : '#85858E';

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.phone, { borderColor: tint }]}
    >
      <View style={[styles.camera, { backgroundColor: tint }]} />
      <View style={[styles.homeIndicator, { backgroundColor: tint }]} />
      <View style={styles.illustration}>
        {VISIBLE_SLOTS.map(slot => (
          <PreviewLine key={firstLine + slot} line={firstLine + slot} variant={variant} progress={progress} tint={tint} />
        ))}
      </View>
    </View>
  );
}

function TabPreview({ pill, tint }) {
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={styles.tabPreview}
    >
      <LinearGradient colors={['#302742', '#995034', '#241815']} style={StyleSheet.absoluteFill} />
      {!pill && <LinearGradient colors={['transparent', '#000']} style={StyleSheet.absoluteFill} />}
      <View style={[styles.previewBar, pill && styles.previewPill]}>
        {['home', 'search', 'albums-outline'].map((name, index) => (
          <Ionicons key={name} name={name} size={14} color={index === 0 ? tint : '#E5E5EA'} />
        ))}
      </View>
    </View>
  );
}

function labelColor(accent) {
  const [r, g, b] = convert.hex.rgb(accent).map(channel => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.179 ? '#000' : '#FFF';
}

function AppearanceOption({ title, description, selected, accent, onPress, children }) {
  return (
    <TouchableOpacity
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      accessibilityLabel={title}
      accessibilityHint={description}
      style={styles.option}
      activeOpacity={0.75}
      onPress={onPress}
    >
      {children}
      <View style={[styles.label, selected && { backgroundColor: accent }]}>
        <Text style={[styles.optionTitle, selected && { color: labelColor(accent) }]}>
          {title}
        </Text>
      </View>
    </TouchableOpacity>
  );
}

export default function AppearanceScreen({ navigation }) {
  const { language: lang, smoothLyricScroll, accentColor, accentMixCovers, tabBarStyle } = usePageSettings();
  const accent = accentColor || DEFAULT_SETTINGS.accentColor;
  const [clocks] = useState(() => OPTIONS.map(() => new Animated.Value(0)));
  const { width, fontScale } = useWindowDimensions();
  const optionsStyle = [settingsStyles.groupCard, styles.options, (fontScale >= 1.8 || width < 320) && styles.stacked];
  const [{ lines, preview }, setMotion] = useState({ lines: [0, 0], preview: null });
  const stopPreview = useCallback(() => {
    setMotion((state) => state.preview ? { ...state, preview: null } : state);
  }, []);

  const [reduceMotion, setReduceMotion] = useState(true);

  useEffect(() => {
    let useInitialPreference = true;
    const listener = AccessibilityInfo.addEventListener('reduceMotionChanged', enabled => {
      useInitialPreference = false;
      setReduceMotion(enabled);
      if (enabled) stopPreview();
    });
    AccessibilityInfo.isReduceMotionEnabled().then(enabled => {
      if (useInitialPreference) setReduceMotion(enabled);
    });
    return () => {
      useInitialPreference = false;
      listener.remove();
    };
  }, [stopPreview]);

  useEffect(() => {
    const unsubscribe = navigation?.addListener?.('blur', stopPreview);
    const appState = AppState.addEventListener('change', state => {
      if (state !== 'active') stopPreview();
    });
    return () => {
      unsubscribe?.();
      appState.remove();
    };
  }, [navigation, stopPreview]);

  useEffect(() => {
    if (!preview) return;
    const animation = Animated.timing(clocks[preview.variant], {
      toValue: preview.to,
      duration: PREVIEW_DURATION,
      easing: Easing.linear,
      useNativeDriver: true,
      isInteraction: false,
    });
    animation.start(({ finished }) => {
      if (!finished) return;
      setMotion((state) => state.preview === preview ? {
        lines: state.lines.map((line, variant) => variant === preview.variant ? line + 1 : line),
        preview: null,
      } : state);
    });
    return () => animation.stop();
  }, [clocks, preview]);

  const chooseMotion = (smooth, variant) => {
    if (!reduceMotion) {
      setMotion(state => state.preview?.variant === variant ? state : {
        ...state, preview: { variant, to: state.lines[variant] + 1 },
      });
    }
    if ((smoothLyricScroll === true) !== smooth) return updateSetting('smoothLyricScroll', smooth);
  };

  return (
    <SettingsPage navigation={navigation} title={t('appearance', lang)} lang={lang}>
      <Text accessibilityRole="header" style={settingsStyles.sectionHeader}>
        {t('lyricsMotion', lang).toUpperCase()}
      </Text>
      <View style={optionsStyle}>
        {OPTIONS.map(({ smooth, title, description }, variant) => {
          const selected = (smoothLyricScroll === true) === smooth;
          return (
            <AppearanceOption
              key={title}
              title={t(title, lang)}
              description={t(description, lang)}
              selected={selected}
              accent={accent}
              onPress={() => chooseMotion(smooth, variant)}
            >
              <MotionPreview
                variant={variant}
                firstLine={lines[variant]}
                progress={clocks[variant]}
                accent={accent}
                selected={selected}
              />
            </AppearanceOption>
          );
        })}
      </View>
      <Text style={[settingsStyles.hintText, styles.summary]}>
        {t(OPTIONS[smoothLyricScroll === true ? 1 : 0].description, lang)}
      </Text>
      <Text accessibilityRole="header" style={[settingsStyles.sectionHeader, styles.tabHeading]}>
        {t('tabBarStyle', lang).toUpperCase()}
      </Text>
      <View style={optionsStyle}>
        {TAB_STYLES.map(({ value, title, description }) => {
          const selected = tabBarStyle === value;
          return (
            <AppearanceOption
              key={value}
              title={t(title, lang)}
              description={t(description, lang)}
              selected={selected}
              accent={accent}
              onPress={() => !selected && updateSetting('tabBarStyle', value)}
            >
              <TabPreview pill={value === 'pill'} tint={accent} />
            </AppearanceOption>
          );
        })}
      </View>
      <Text style={[settingsStyles.hintText, styles.summary]}>
        {t(TAB_STYLES[tabBarStyle === 'pill' ? 1 : 0].description, lang)}
      </Text>
      <View style={[settingsStyles.groupCard, styles.mixGroup]}>
        <View style={settingsStyles.rowItem}>
          <Text style={settingsStyles.rowLabel}>{t('accentMixCovers', lang)}</Text>
          <Switch
            accessibilityLabel={t('accentMixCovers', lang)}
            accessibilityHint={t('accentMixCoversHint', lang)}
            value={accentMixCovers === true}
            onValueChange={value => updateSetting('accentMixCovers', value)}
            trackColor={{ false: '#39393d', true: accent }}
            thumbColor="#fff"
            ios_backgroundColor="#39393d"
          />
        </View>
        <View style={styles.mixPreview}>
          {['cloud-rap', 'trap', 'breakbeat'].map(key => (
            <Image
              key={key}
              accessible={false}
              style={styles.mixCover}
              source={mixCoverSource(key, accentMixCovers === true ? accent : null)}
            />
          ))}
        </View>
      </View>
      <Text style={[settingsStyles.hintText, styles.summary]}>
        {t('accentMixCoversHint', lang)}
      </Text>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  tabHeading: { marginTop: 20 },
  tabPreview: {
    width: '100%', maxWidth: 136, height: 68, overflow: 'hidden', borderRadius: 13,
    justifyContent: 'flex-end', paddingBottom: 8,
  },
  previewBar: { height: 30, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-evenly' },
  previewPill: {
    marginHorizontal: 8, borderRadius: 15, backgroundColor: 'rgba(20,20,24,0.64)',
    borderWidth: 1, borderColor: 'rgba(255,255,255,0.24)',
  },
  mixGroup: { marginTop: 16, marginBottom: 8 },
  mixPreview: { flexDirection: 'row', gap: 10, paddingBottom: 14 },
  mixCover: { flex: 1, aspectRatio: 1, borderRadius: 12, maxWidth: 120 },
  options: { flexDirection: 'row', borderRadius: 23, padding: 14, marginBottom: 8 },
  stacked: { flexDirection: 'column' },
  option: { flex: 1, alignItems: 'center', paddingVertical: 9, paddingHorizontal: 4, gap: 10 },
  phone: {
    width: 60,
    height: 118,
    borderRadius: 13,
    borderWidth: 2,
    backgroundColor: '#222228',
    overflow: 'hidden',
  },
  camera: { width: 23, height: 4, borderRadius: 3, marginTop: 4, alignSelf: 'center' },
  homeIndicator: {
    position: 'absolute',
    bottom: 5,
    alignSelf: 'center',
    width: 20,
    height: 2.5,
    borderRadius: 2,
  },
  illustration: { position: 'absolute', top: 22, height: CLIP_HEIGHT, left: 7, right: 7, overflow: 'hidden' },
  stroke: { position: 'absolute', top: 0, height: STROKE_HEIGHT, borderRadius: 2.25 },
  label: { paddingVertical: 6, paddingHorizontal: 10, borderRadius: 20 },
  optionTitle: { fontSize: 15, fontWeight: '600', color: '#F2F2F7', textAlign: 'center' },
  summary: { marginHorizontal: 6, color: '#A0A0AA' },
});
