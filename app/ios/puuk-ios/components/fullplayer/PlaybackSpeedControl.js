import { useTranslation } from '../../shared/localization/useLanguage';
import React, { useEffect, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import Slider from '@react-native-community/slider';
import Svg, { Path } from 'react-native-svg';
import Animated, {
  ReduceMotion,
  runOnJS,
  runOnUI,
  useAnimatedStyle,
  useSharedValue,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import {
  MIN_PLAYBACK_RATE,
  MAX_PLAYBACK_RATE,
  PLAYBACK_RATE_STEP,
  formatPlaybackRate,
  normalizePlaybackRate,
} from '../../utils/playbackSpeed';
import {
  DEFAULT_REVERB_SETTINGS,
  normalizeReverbMix,
  normalizeReverbSettings,
} from '../../utils/reverb';
import ReverbSettings from './ReverbSettings';
import ReverbVisualizer, { REVERB_VISUAL_HEIGHT } from './ReverbVisualizer';

const PANEL_WIDTH = 320;
const PANEL_HEIGHT = 200 + REVERB_VISUAL_HEIGHT;

function useLiveValue(value, normalize, onChange, persistOnUnmount = false) {
  const [display, setDisplay] = useState(value);
  const latest = useRef(value);
  const previewPending = useRef(false);
  useEffect(() => {
    latest.current = value;
    previewPending.current = false;
    setDisplay(value);
  }, [value]);

  // The player remounts the controls when the track changes mid-gesture.
  useEffect(
    () => () => {
      if (persistOnUnmount && previewPending.current) onChange(latest.current);
    },
    [persistOnUnmount, onChange],
  );

  const change = (input, commit = true) => {
    const next = normalize(
      typeof input === 'function' ? input(latest.current) : input,
    );
    if (next === null || !onChange) return;
    latest.current = next;
    previewPending.current = !commit;
    setDisplay(next);
    if (commit) onChange(next);
    else onChange(next, { commit: false });
  };
  return {
    display,
    change,
    stepBy: (delta) => change(latest.current + delta),
    commit: () => {
      if (previewPending.current) change(latest.current);
    },
  };
}

function AdjustmentSlider({
  control,
  min,
  max,
  step,
  reset,
  title,
  formatted,
  sliderLabel,
  decreaseLabel,
  increaseLabel,
  resetLabel,
  disabled = false,
  children,
}) {
  const { display, change, stepBy } = control;
  return (
    <>
      <View style={styles.heading}>
        <Pressable
          onPress={() => stepBy(-step)}
          disabled={disabled || display <= min}
          accessibilityRole="button"
          accessibilityLabel={decreaseLabel}
          accessibilityState={{ disabled: disabled || display <= min }}
          style={({ pressed }) => [
            styles.stepButton,
            (disabled || pressed || display <= min) && styles.stepDimmed,
          ]}
        >
          <Text style={styles.stepText}>−</Text>
        </Pressable>
        <Pressable
          onPress={() => change(reset)}
          accessibilityRole="button"
          disabled={disabled}
          accessibilityLabel={disabled ? `${title} ${formatted}` : resetLabel}
          accessibilityState={{ disabled }}
          style={styles.valueButton}
        >
          <Text style={styles.value}>
            {title ? `${title} · ${formatted}` : formatted}
          </Text>
        </Pressable>
        <Pressable
          onPress={() => stepBy(step)}
          disabled={disabled || display >= max}
          accessibilityRole="button"
          accessibilityLabel={increaseLabel}
          accessibilityState={{ disabled: disabled || display >= max }}
          style={({ pressed }) => [
            styles.stepButton,
            (disabled || pressed || display >= max) && styles.stepDimmed,
          ]}
        >
          <Text style={styles.stepText}>+</Text>
        </Pressable>
      </View>
      {children}
      <View style={[styles.sliderRow, disabled && styles.stepDimmed]}>
        <View pointerEvents="none" style={styles.track}>
          <View
            style={[
              styles.thumb,
              { left: `${((display - min) / (max - min)) * 100}%` },
            ]}
          />
        </View>
        <Slider
          disabled={disabled}
          accessibilityState={{ disabled }}
          accessibilityLabel={sliderLabel}
          accessibilityValue={{ min, max, now: display, text: formatted }}
          minimumValue={min}
          maximumValue={max}
          step={step}
          value={display}
          onValueChange={(value) => change(value, false)}
          onSlidingComplete={(value) => change(value)}
          minimumTrackTintColor="transparent"
          maximumTrackTintColor="transparent"
          thumbTintColor="transparent"
          style={styles.slider}
        />
      </View>
    </>
  );
}

const PlaybackSpeedControl = React.memo(function PlaybackSpeedControl({
  rate,
  reverbControl,
  onChange,
  onOpen,
  onVisibilityChange,
}) {
  const translate = useTranslation();
  const [visible, setVisible] = useState(false);
  const [closing, setClosing] = useState(false);
  const closingRef = useRef(false);
  const mountedRef = useRef(true);
  const speed = useLiveValue(rate, normalizePlaybackRate, onChange);
  const reverb = useLiveValue(
    reverbControl?.mix ?? 0,
    normalizeReverbMix,
    reverbControl?.onChange,
  );
  const room = useLiveValue(
    reverbControl?.settings ?? DEFAULT_REVERB_SETTINGS,
    normalizeReverbSettings,
    reverbControl?.onSettingsChange,
    true,
  );
  const [expanded, setExpanded] = useState(false);
  let reverbHint;
  if (!reverbControl) reverbHint = translate('reverbBuildRequired');
  else if (reverbControl.unavailable)
    reverbHint = translate('reverbUnavailable');
  const canConfigure = !reverbHint && !!reverbControl?.onSettingsChange;
  const window = useWindowDimensions();
  const insets = React.useContext(SafeAreaInsetsContext);
  const minTop = (insets?.top ?? 0) + 12;
  const maxBottom = window.height - (insets?.bottom ?? 0) - 12;
  const [measuredHeight, setMeasuredHeight] = useState(0);
  const panelHeight = measuredHeight || PANEL_HEIGHT + 44;
  const buttonRef = useRef(null);
  const [anchor, setAnchor] = useState(null);
  const above = anchor?.y >= minTop + PANEL_HEIGHT + 44 + 8;
  const popoverProgress = useSharedValue(0);
  const popoverOpacity = useSharedValue(0);
  const popoverStyle = useAnimatedStyle(() => ({
    opacity: popoverOpacity.value,
    transform: [
      {
        translateY: (1 - popoverProgress.value) * (above ? 6 : -6),
      },
      { scale: 0.94 + 0.06 * popoverProgress.value },
    ],
  }));
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useEffect(() => {
    onVisibilityChange?.(visible);
    if (visible) return () => onVisibilityChange?.(false);
  }, [visible, onVisibilityChange]);
  const finishClose = () => {
    if (!mountedRef.current) return;
    setVisible(false);
    setExpanded(false);
    setMeasuredHeight(0);
    setClosing(false);
    closingRef.current = false;
  };
  const close = () => {
    if (closingRef.current) return;
    closingRef.current = true;
    setClosing(true);
    speed.commit();
    reverb.commit();
    room.commit();
    runOnUI(() => {
      'worklet';
      popoverProgress.value = withTiming(0, {
        duration: 150,
        reduceMotion: ReduceMotion.System,
      });
      popoverOpacity.value = withTiming(
        0,
        { duration: 150, reduceMotion: ReduceMotion.System },
        (finished) => {
          if (finished) runOnJS(finishClose)();
        },
      );
    })();
  };
  const panelWidth = Math.min(PANEL_WIDTH, window.width - 24);
  return (
    <>
      <View ref={buttonRef} collapsable={false}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={translate('playbackSpeedValue', {
            rate: formatPlaybackRate(speed.display),
          })}
          accessibilityHint={translate('audioControlsHint')}
          onPress={() => {
            onOpen?.();
            buttonRef.current?.measureInWindow((x, y, width, height) => {
              setAnchor({ x, y, width, height });
              setVisible(true);
            });
          }}
          style={({ pressed }) => [
            styles.button,
            (speed.display !== 1 || reverb.display > 0) && styles.active,
            pressed && styles.pressed,
          ]}
        >
          <Svg width={22} height={22} viewBox="0 0 24 24" accessible={false}>
            <Path
              d="M2.5 13h2l2-7.5L9 19l2.5-9 2 5.5 1.75-3.5L17 14l1.4-1H21.5"
              fill="none"
              stroke="#ffffff"
              strokeWidth={2}
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </Svg>
        </Pressable>
      </View>
      {visible && (
        <Modal
          visible={visible}
          transparent
          animationType="none"
          onShow={() => {
            if (closingRef.current) return;
            runOnUI(() => {
              'worklet';
              popoverProgress.value = 0;
              popoverOpacity.value = 0;
              popoverProgress.value = withSpring(1, {
                stiffness: 350,
                damping: 21,
                mass: 0.7,
                reduceMotion: ReduceMotion.System,
              });
              popoverOpacity.value = withTiming(1, {
                duration: 120,
                reduceMotion: ReduceMotion.System,
              });
            })();
          }}
          onRequestClose={close}
        >
          <View style={styles.overlay}>
            <Pressable
              style={StyleSheet.absoluteFill}
              onPress={close}
              disabled={closing}
              accessibilityLabel={translate('closeAudioControls')}
              accessibilityRole="button"
            />
            <Animated.View
              onLayout={({ nativeEvent }) =>
                setMeasuredHeight(nativeEvent.layout.height)
              }
              style={[
                styles.panel,
                {
                  width: panelWidth,
                  maxHeight: maxBottom - minTop,
                  left: Math.max(
                    12,
                    Math.min(
                      anchor.x + anchor.width / 2 - panelWidth / 2,
                      window.width - panelWidth - 12,
                    ),
                  ),
                  top: Math.max(
                    minTop,
                    Math.min(
                      above
                        ? anchor.y - panelHeight - 8
                        : anchor.y + anchor.height + 8,
                      maxBottom - panelHeight,
                    ),
                  ),
                },
                popoverStyle,
              ]}
              accessibilityViewIsModal
              pointerEvents={closing ? 'none' : 'auto'}
            >
              <ScrollView
                bounces={false}
                contentInsetAdjustmentBehavior="never"
              >
                <AdjustmentSlider
                  control={speed}
                  min={MIN_PLAYBACK_RATE}
                  max={MAX_PLAYBACK_RATE}
                  step={PLAYBACK_RATE_STEP}
                  reset={1}
                  title={translate('speed')}
                  formatted={formatPlaybackRate(speed.display)}
                  sliderLabel={translate('playbackSpeed')}
                  decreaseLabel={translate('decreaseSpeed')}
                  increaseLabel={translate('increaseSpeed')}
                  resetLabel={translate('resetSpeed', {
                    rate: formatPlaybackRate(speed.display),
                  })}
                />
                <AdjustmentSlider
                  control={reverb}
                  min={0}
                  max={100}
                  step={1}
                  reset={0}
                  title={translate('reverb')}
                  formatted={`${reverb.display}%`}
                  sliderLabel={translate('reverb')}
                  decreaseLabel={translate('decreaseReverb')}
                  increaseLabel={translate('increaseReverb')}
                  resetLabel={translate('resetReverb', {
                    amount: reverb.display,
                  })}
                  disabled={Boolean(reverbHint)}
                >
                  <ReverbVisualizer
                    mix={reverbHint ? 0 : reverb.display}
                    settings={room.display}
                    disabled={Boolean(reverbHint)}
                  />
                </AdjustmentSlider>
                {canConfigure ? (
                  <ReverbSettings
                    control={room}
                    expanded={expanded}
                    muted={!reverb.display}
                    onToggle={() => {
                      room.commit();
                      setExpanded(!expanded);
                    }}
                  />
                ) : (
                  <Text style={styles.unavailableText}>
                    {reverbHint || translate('reverbSettingsBuildRequired')}
                  </Text>
                )}
              </ScrollView>
            </Animated.View>
          </View>
        </Modal>
      )}
    </>
  );
});

export default PlaybackSpeedControl;

const styles = StyleSheet.create({
  button: {
    width: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
  },
  active: { backgroundColor: 'rgba(255,255,255,0.15)' },
  pressed: { opacity: 0.6 },
  overlay: { flex: 1 },
  panel: {
    position: 'absolute',
    borderRadius: 14,
    backgroundColor: '#29292b',
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 4,
    shadowColor: '#000000',
    shadowOpacity: 0.25,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 4 },
    elevation: 8,
  },
  unavailableText: {
    color: '#ddd',
    textAlign: 'center',
    paddingHorizontal: 8,
    paddingBottom: 8,
  },
  heading: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  valueButton: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
  },
  value: {
    color: '#ffffff',
    fontSize: 16,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
  },
  sliderRow: { height: 48, justifyContent: 'center' },
  track: {
    position: 'absolute',
    left: 16,
    right: 16,
    height: 18,
    borderRadius: 9,
    backgroundColor: '#555557',
  },
  thumb: {
    position: 'absolute',
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#ffffff',
    top: -5,
    marginLeft: -14,
  },
  stepButton: {
    width: 44,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepDimmed: { opacity: 0.35 },
  stepText: { color: '#ffffff', fontSize: 24, fontWeight: '400' },
  slider: { width: '100%', height: 48 },
});
