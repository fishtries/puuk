import React, { useState, useCallback, useMemo, useEffect, useLayoutEffect, useRef } from 'react';
import { View, Text } from 'react-native';
import { useTranslation } from '../../shared/localization/useLanguage';
import Animated, {
  cancelAnimation, Easing, runOnJS, useAnimatedStyle, useReducedMotion,
  useSharedValue, withRepeat, withTiming,
} from 'react-native-reanimated';
import { usePlaybackPosition, usePlaybackSecond } from '../../hooks/playbackStatus';
import useAppActive from '../../hooks/useAppActive';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';

export const PlaybackProgressClock = React.memo(function PlaybackProgressClock({
  player, currentTime = 0, duration = 0, isPlayerVisible,
  isSlidingShared, slideProgressShared,
}) {
  const active = useAppActive();
  const resuming = useRef(!active);
  const position = usePlaybackPosition(player, isPlayerVisible);
  const time = player ? position.currentTime : currentTime;
  const total = player ? position.duration : duration;
  useLayoutEffect(() => {
    if (!active) {
      resuming.current = true;
      cancelAnimation(slideProgressShared);
    }
  }, [active, slideProgressShared]);
  useLayoutEffect(() => {
    if (!active || !isPlayerVisible || !(total > 0) || isSlidingShared.value) return;
    const ratio = Math.max(0, Math.min(1, time / total));
    slideProgressShared.value = resuming.current
      ? ratio
      : withTiming(ratio, { duration: 100, easing: Easing.linear });
    resuming.current = false;
  }, [active, time, total, isPlayerVisible, isSlidingShared, slideProgressShared]);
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
  slideProgressShared,
  durationShared,
  isLoading = false,
  // Props kept for backwards compatibility with tests / callers:
  isSliding: _isSlidingProp,
  setIsSliding: _setIsSlidingProp,
  setSlideValue: _setSlideValueProp,
  slideValue: _slideValueProp,
}) => {
  const translate = useTranslation();
  const [scrubSeconds, setScrubSeconds] = useState(null);
  const active = useAppActive();
  const reduceMotion = useReducedMotion();
  const trackOpacity = useSharedValue(1);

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

  const handleSeekEnd = useCallback(
    (targetTime) => {
      setScrubSeconds(null);
      if (targetTime !== null && targetTime !== undefined) {
        seekTo?.(targetTime);
      }
    },
    [seekTo],
  );

  const scrubGesture = useMemo(() => Gesture.Pan()
    .onBegin((event) => {
      'worklet';
      isSlidingShared.value = true;
      const width = sliderWidthShared.value || 1;
      const ratio = Math.max(0, Math.min(1, event.x / width));
      slideProgressShared.value = ratio;
      const targetSec = Math.floor(ratio * durationShared.value);
      runOnJS(setScrubSeconds)(targetSec);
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
    .onEnd(() => {
      'worklet';
      isSlidingShared.value = false;
      const targetTime = slideProgressShared.value * durationShared.value;
      runOnJS(handleSeekEnd)(targetTime);
    })
    .onFinalize(() => {
      'worklet';
      if (isSlidingShared.value) {
        isSlidingShared.value = false;
        runOnJS(handleSeekEnd)(null);
      }
    }), [isSlidingShared, sliderWidthShared, slideProgressShared, durationShared,
      handleSeekEnd]);

  // Hardware-accelerated GPU transforms — NO LAYOUT RECALCULATIONS
  const progressFillStyle = useAnimatedStyle(() => {
    const width = sliderWidthShared.value || 1;
    const progress = Math.max(0, Math.min(1, slideProgressShared.value));
    return {
      transform: [{ translateX: (progress - 1) * width }],
    };
  });

  const progressThumbStyle = useAnimatedStyle(() => {
    const width = sliderWidthShared.value || 1;
    const progress = Math.max(0, Math.min(1, slideProgressShared.value));
    return {
      opacity: isSlidingShared.value ? 1 : 0,
      transform: [
        { translateX: progress * width },
        { scale: isSlidingShared.value ? 1 : 0.001 },
      ],
    };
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
          sliderWidthShared.value = e.nativeEvent.layout.width;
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
