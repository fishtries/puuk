import React, { useState, useCallback, useMemo, useEffect, useLayoutEffect, useRef } from 'react';
import {
  Animated as NativeAnimated, Easing as NativeEasing, Text, useAnimatedValue, View,
} from 'react-native';
import { useTranslation } from '../../shared/localization/useLanguage';
import Animated, {
  cancelAnimation, Easing, runOnJS, useAnimatedStyle, useReducedMotion,
  useSharedValue, withRepeat, withTiming,
} from 'react-native-reanimated';
import { getPlaybackSnapshot, subscribePlaybackSnapshot, usePlaybackSecond } from '../../hooks/playbackStatus';
import useAppActive from '../../hooks/useAppActive';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

export const PlaybackProgressClock = React.memo(function PlaybackProgressClock({
  player, currentTime = 0, duration = 0, isPlayerVisible,
  isSlidingShared, playbackProgress,
}) {
  const active = useAppActive();
  const reduceMotion = useReducedMotion();
  const resuming = useRef(!active);
  useLayoutEffect(() => {
    if (!active || !isPlayerVisible) {
      resuming.current = true;
      playbackProgress.stopAnimation();
      return;
    }

    // The native driver updates the visible fill without asking Fabric for
    // a new tree each frame. Only second labels need a React subscription.
    let lastTime, lastDuration;
    const update = (position) => {
      const time = position.currentTime || 0;
      const total = position.duration || 0;
      if (time === lastTime && total === lastDuration) return;
      lastTime = time;
      lastDuration = total;
      if (!(total > 0) || isSlidingShared.value) return;
      const ratio = Math.max(0, Math.min(1, time / total));
      if (resuming.current || reduceMotion) playbackProgress.setValue(ratio);
      else {
        NativeAnimated.timing(playbackProgress, {
          toValue: ratio, duration: 100, easing: NativeEasing.linear,
          useNativeDriver: true, isInteraction: false,
        }).start();
      }
      resuming.current = false;
    };
    if (player) return subscribePlaybackSnapshot(player, update);
    update({ currentTime, duration });
  }, [active, isPlayerVisible, player, currentTime, duration, isSlidingShared, playbackProgress, reduceMotion]);
  return null;
});

const ProgressBar = ({
  player,
  styles,
  seekTo,
  currentTime = 0,
  duration = 0,
  isSlidingShared,
  sliderWidthShared,
  playbackProgress,
  durationShared,
  isLoading = false,
  setIsSliding,
  // Props kept for backwards compatibility with tests / callers:
  isSliding: _isSlidingProp,
  setSlideValue: _setSlideValueProp,
  slideValue: _slideValueProp,
}) => {
  const translate = useTranslation();
  const [scrubSeconds, setScrubSeconds] = useState(null);
  const active = useAppActive();
  const reduceMotion = useReducedMotion();
  const trackOpacity = useSharedValue(1);
  const slideProgressShared = useSharedValue(0);
  const preview = useSharedValue(false);
  const fillWidth = useAnimatedValue(1, { useNativeDriver: true });
  const fillStyle = useMemo(() => ({
    width: '100%', height: '100%',
    transform: [{ translateX: NativeAnimated.multiply(fillWidth,
      playbackProgress.interpolate({ inputRange: [0, 1], outputRange: [-1, 0] })) }],
  }), [fillWidth, playbackProgress]);

  useEffect(() => {
    if (!active || reduceMotion) {
      trackOpacity.value = 1;
    } else if (isLoading) {
      // Use a slow pulse so the loading state stays readable beside the timestamp.
      trackOpacity.value = withRepeat(
        withTiming(0.6, { duration: 650, easing: Easing.inOut(Easing.sin) }),
        -1,
        true,
      );
    } else {
      trackOpacity.value = withTiming(1, { duration: 150 });
    }
    return () => cancelAnimation(trackOpacity);
  }, [active, isLoading, reduceMotion, trackOpacity]);

  // Hold the lyrics controls open for the entire pan, including a pause
  // under the finger. No modal updates are needed for individual moves.
  const handleSeekStart = useCallback((seconds) => {
    setIsSliding?.(true);
    setScrubSeconds(seconds);
  }, [setIsSliding]);
  useEffect(() => () => setIsSliding?.(false), [setIsSliding]);

  const handleSeekEnd = useCallback(
    (targetTime, ratio) => {
      setIsSliding?.(false);
      setScrubSeconds(null);
      // Keep the drag preview up until the native fill is at the release
      // point. An interrupted drag may have missed the final pause event.
      if (targetTime != null) playbackProgress.setValue(ratio);
      else if (player) {
        const { currentTime: position, duration: total } = getPlaybackSnapshot(player);
        if (total > 0) playbackProgress.setValue(Math.max(0, Math.min(1, (position || 0) / total)));
      }
      if (!isSlidingShared.value) preview.value = false;
      if (targetTime != null) seekTo?.(targetTime);
    },
    [seekTo, playbackProgress, isSlidingShared, preview, player, setIsSliding],
  );

  const scrubGesture = useMemo(() => Gesture.Pan()
    .onBegin((event) => {
      'worklet';
      isSlidingShared.value = true;
      preview.value = true;
      const width = sliderWidthShared.value || 1;
      const ratio = Math.max(0, Math.min(1, event.x / width));
      slideProgressShared.value = ratio;
      const targetSec = Math.floor(ratio * durationShared.value);
      runOnJS(handleSeekStart)(targetSec);
    })
    .onUpdate((event) => {
      'worklet';
      const width = sliderWidthShared.value || 1;
      const ratio = Math.max(0, Math.min(1, event.x / width));
      const previousSec = Math.floor(slideProgressShared.value * durationShared.value);
      slideProgressShared.value = ratio;
      const targetSec = Math.floor(ratio * durationShared.value);
      if (targetSec !== previousSec) runOnJS(setScrubSeconds)(targetSec);
    })
    .onEnd((_event, success) => {
      'worklet';
      if (success === false) return;
      isSlidingShared.value = false;
      const targetTime = slideProgressShared.value * durationShared.value;
      runOnJS(handleSeekEnd)(targetTime, slideProgressShared.value);
    })
    .onFinalize(() => {
      'worklet';
      if (isSlidingShared.value) {
        isSlidingShared.value = false;
        runOnJS(handleSeekEnd)(null);
      }
    }), [isSlidingShared, sliderWidthShared, slideProgressShared, durationShared,
      handleSeekStart, handleSeekEnd, preview]);

  // Dragging remains entirely on the UI thread. Keep the native driver
  // and Reanimated on separate views so their transforms never compete.
  const playbackStyle = useAnimatedStyle(() => ({ opacity: preview.value ? 0 : 1 }));
  const progressFillStyle = useAnimatedStyle(() => {
    if (!preview.value) return { opacity: 0 };
    const width = sliderWidthShared.value || 1;
    const progress = Math.max(0, Math.min(1, slideProgressShared.value));
    return {
      opacity: 1, transform: [{ translateX: (progress - 1) * width }],
    };
  });

  const progressThumbStyle = useAnimatedStyle(() => {
    // A new transform array would update the invisible thumb on every fill frame.
    if (!isSlidingShared.value) return { opacity: 0 };
    const width = sliderWidthShared.value || 1;
    const progress = Math.max(0, Math.min(1, slideProgressShared.value));
    return { opacity: 1, transform: [{ translateX: progress * width }] };
  });

  const barHeightAnimatedStyle = useAnimatedStyle(() => {
    return {
      height: isSlidingShared.value ? 8 : 4,
      borderRadius: isSlidingShared.value ? 4 : 2,
      opacity: trackOpacity.value,
    };
  });

  const formatTime = (secs) => {
    const s = Math.max(0, Math.floor(secs || 0));
    const minutes = Math.floor(s / 60);
    const seconds = s % 60;
    return `${minutes}:${seconds < 10 ? '0' : ''}${seconds}`;
  };

  const playbackSecond = usePlaybackSecond(player);
  const currentSeconds = scrubSeconds ?? (player ? playbackSecond : currentTime);
  const totalDuration = duration || 0;
  const remainingSeconds = Math.max(0, totalDuration - currentSeconds);

  return (
    <GestureDetector gesture={scrubGesture}>
      <Animated.View
        style={styles.progressContainer}
        onLayout={(e) => {
          const width = e.nativeEvent.layout.width;
          sliderWidthShared.value = width;
          fillWidth.setValue(width);
        }}
      >
        <View style={{ justifyContent: 'center' }}>
          <Animated.View
            accessible={isLoading}
            accessibilityRole={isLoading ? 'progressbar' : undefined}
            accessibilityLabel={isLoading ? translate('loadingTrack') : undefined}
            accessibilityState={isLoading ? { busy: true } : undefined}
            style={[
              styles.progressBarBackground,
              isLoading && styles.progressBarLoading,
              barHeightAnimatedStyle,
              { overflow: 'hidden' },
            ]}
          >
            <Animated.View style={[{ width: '100%', height: '100%' }, playbackStyle]}>
              <NativeAnimated.View style={[styles.progressBarFill, fillStyle]} />
            </Animated.View>
            <Animated.View
              style={[
                styles.progressBarFill,
                { width: '100%', height: '100%' },
                progressFillStyle,
              ]}
            />
          </Animated.View>
          <Animated.View
            style={[styles.progressThumb, progressThumbStyle]}
            pointerEvents="none"
          />
        </View>
        <View style={styles.timeRow}>
          <Text style={styles.timeText}>{formatTime(currentSeconds)}</Text>
          <Text style={styles.timeText}>-{formatTime(remainingSeconds)}</Text>
        </View>
      </Animated.View>
    </GestureDetector>
  );
};

export default React.memo(ProgressBar);
