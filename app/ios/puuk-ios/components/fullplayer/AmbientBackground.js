import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AccessibilityInfo, Animated as NativeAnimated, Easing as NativeEasing,
  StyleSheet, useAnimatedValue, useWindowDimensions,
} from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
  cancelAnimation, Easing, Extrapolation, interpolate, ReduceMotion, runOnJS,
  useAnimatedStyle, useReducedMotion, useSharedValue, withTiming,
} from 'react-native-reanimated';
import convert from 'color-convert';
import CoverImage from '../../shared/media/CoverImage';
import { getTrackId } from '../../shared/domain/trackAdapter';
import useAppActive from '../../hooks/useAppActive';

const easing = Easing.bezier(0.42, 0, 0.58, 1);
const fade = { duration: 650, easing, reduceMotion: ReduceMotion.System };
const reveal = { duration: 300, easing, reduceMotion: ReduceMotion.System };
const driftMs = 11500;
const driftEasing = NativeEasing.bezier(0.42, 0, 0.58, 1);
// A single native timing curve covers both legs. Unlike looping a sequence,
// this needs no JS callback at each turn.
const roundTrip = t => t < 0.5 ? driftEasing(t * 2) : 1 - driftEasing(t * 2 - 1);
const vignette = ['rgba(0,0,0,0.22)', 'rgba(0,0,0,0.04)', 'rgba(0,0,0,0.55)'];
const previewPixels = 128;

function usePhotoDrift(visible, playing, width, height) {
  const phase = useAnimatedValue(0);
  const resting = useRef(true);
  const [reduced, setReduced] = useState(useReducedMotion());
  useEffect(() => {
    let pending = true;
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', enabled => {
      pending = false;
      setReduced(enabled);
    });
    AccessibilityInfo.isReduceMotionEnabled()?.then(enabled => {
      if (pending) setReduced(enabled);
    }, () => {});
    return () => { pending = false; subscription.remove(); };
  }, []);

  useEffect(() => {
    if (reduced) {
      phase.setValue(0);
      resting.current = true;
      return;
    }
    if (!visible || (!playing && resting.current)) return;

    let stopped = false;
    const timing = (toValue, duration, curve = driftEasing) => NativeAnimated.timing(phase, {
      toValue, duration, easing: curve, useNativeDriver: true, isInteraction: false,
    });
    const repeatFrom = endpoint => {
      NativeAnimated.loop(timing(1 - endpoint, 2 * driftMs, roundTrip)).start();
    };
    if (!playing) {
      timing(0, 1200).start(({ finished }) => {
        if (finished && !stopped) resting.current = true;
      });
    } else if (resting.current) {
      resting.current = false;
      repeatFrom(0);
    } else {
      // Leave a paused midpoint intact. Reach 1 before repeating the full
      // interval, so interruptions cannot permanently shorten the path.
      timing(1, driftMs).start(({ finished }) => {
        if (finished && !stopped) repeatFrom(1);
      });
    }
    return () => {
      stopped = true;
      phase.stopAnimation();
    };
  }, [visible, playing, reduced, phase]);

  return useMemo(() => ({
    transform: [
      { translateX: phase.interpolate({ inputRange: [0, 1], outputRange: [0, width * 0.035] }) },
      { translateY: phase.interpolate({ inputRange: [0, 1], outputRange: [0, -height * 0.025] }) },
    ],
  }), [phase, width, height]);
}

function useBackdrop(track, color) {
  const id = getTrackId(track);
  const source = track?.coverArt;
  const version = track?.cover_version;
  return useMemo(() => {
    let tint = '#17171d';
    if (typeof color === 'string' && /^#(?:[\da-f]{3}|[\da-f]{6})$/i.test(color)) {
      const [hue, saturation, light] = convert.hex.hsl(color);
      tint = '#' + convert.hsl.hex(hue, saturation * 0.72, 12 + light * 0.12);
    }
    return { key: JSON.stringify([id, source, version]), source, version, tint };
  }, [id, source, version, color]);
}

const BackdropLayer = React.memo(function BackdropLayer({
  backdrop, active, requested, colorPending, transition, start, finish, imageStyle, blurRadius, motionStyle,
  setVisiblePhotos,
}) {
  const [imageStatus, setImageStatus] = useState('loading');
  const opacity = useSharedValue(active ? 1 : 0);
  const tint = useSharedValue(backdrop.tint);
  const photoOpacity = useSharedValue(0);
  const layerStyle = useAnimatedStyle(() => ({ opacity: opacity.value, backgroundColor: tint.value }));
  const photoStyle = useAnimatedStyle(() => ({ opacity: photoOpacity.value }));

  // Only a loaded photo can show drift. During a crossfade both layers
  // share one phase, so removing the outgoing layer must not restart it.
  const showingPhoto = imageStatus === 'loaded' && (active || Boolean(transition));
  useLayoutEffect(() => {
    if (!showingPhoto) return;
    setVisiblePhotos(count => count + 1);
    return () => setVisiblePhotos(count => count - 1);
  }, [showingPhoto, setVisiblePhotos]);

  useEffect(() => {
    tint.value = withTiming(backdrop.tint, reveal);
  }, [backdrop.tint, tint]);

  useLayoutEffect(() => {
    if (!requested) return;
    if (imageStatus === 'loaded' || (!colorPending && (!backdrop.source || imageStatus === 'failed'))) {
      start(backdrop);
      return;
    }
    // A cold or unavailable preview can arrive after selection. Blend to the
    // tint after a short wait, then reveal the photo when it actually loads.
    const timer = setTimeout(() => start(backdrop), fade.duration);
    return () => clearTimeout(timer);
  }, [backdrop, colorPending, imageStatus, requested, start]);

  useLayoutEffect(() => {
    if (transition) {
      const id = transition.id;
      opacity.value = withTiming(1, fade, finished => {
        if (finished) runOnJS(finish)(id);
      });
    } else {
      opacity.value = active ? 1 : 0;
    }
    return () => cancelAnimation(opacity);
  }, [active, transition, finish, opacity]);

  const loaded = useCallback(() => {
    photoOpacity.value = active || transition ? withTiming(0.68, reveal) : 0.68;
    setImageStatus('loaded');
  }, [active, transition, photoOpacity]);

  return (
    <Animated.View style={[StyleSheet.absoluteFill, layerStyle]}>
      {backdrop.source != null && (
        <NativeAnimated.View style={[StyleSheet.absoluteFill, motionStyle]}>
          <Animated.View style={[styles.photoContainer, photoStyle]}>
            <CoverImage source={backdrop.source} version={backdrop.version} defaultSource={null}
              style={imageStyle} resizeMode="cover" blurRadius={blurRadius}
              onLoad={loaded} onError={() => setImageStatus('failed')} />
          </Animated.View>
        </NativeAnimated.View>
      )}
    </Animated.View>
  );
});

function AmbientBackground({ currentTrack, nextTrack, color, nextColor, colorPending, isPlaying, isPlayerVisible, expandProgress }) {
  const current = useBackdrop(currentTrack, color);
  const next = useBackdrop(nextTrack, nextColor);
  const [{ base, transition, serial }, setLayers] = useState({ base: current, transition: null, serial: 0 });
  useLayoutEffect(() => {
    setLayers(state => {
      if (!isPlayerVisible) {
        return state.base === current && !state.transition ? state : { ...state, base: current, transition: null };
      }
      if (state.base.key === current.key && state.base !== current && !colorPending) {
        return { ...state, base: current };
      }
      return state;
    });
  }, [current, base.key, colorPending, isPlayerVisible]);

  const start = useCallback(backdrop => {
    setLayers(state => {
      if (state.transition || state.base.key === backdrop.key) return state;
      const id = state.serial + 1;
      return { ...state, serial: id, transition: { id, backdrop } };
    });
  }, []);
  const finish = useCallback(id => {
    setLayers(state => state.transition?.id === id
      ? { ...state, base: state.transition.backdrop, transition: null }
      : state);
  }, []);

  const { width, height, scale } = useWindowDimensions();
  const imageStyle = useMemo(() => {
    const side = previewPixels / scale;
    const diagonal = Math.hypot(width, height);
    // Keep decode/blur at thumbnail size. The asymmetric crop, mirror and
    // stretch act on the resulting texture and cover the rotated viewport.
    return {
      width: side, height: side,
      transform: [
        { translateX: -width * 0.20 }, { translateY: height * 0.09 },
        { rotate: '32deg' }, { scaleX: -2.65 * diagonal / side }, { scaleY: 1.55 * diagonal / side },
      ],
    };
  }, [width, height, scale]);

  const active = useAppActive();
  const [visiblePhotos, setVisiblePhotos] = useState(0);
  const motionStyle = usePhotoDrift(active && isPlayerVisible && visiblePhotos > 0, isPlaying, width, height);
  const containerStyle = useAnimatedStyle(() => ({
    opacity: expandProgress
      ? interpolate(expandProgress.value, [0, 0.35], [0, 1], Extrapolation.CLAMP)
      : isPlayerVisible ? 1 : 0,
  }));

  const requested = current.key !== base.key;
  const overlay = transition?.backdrop || (requested ? current : nextTrack && next);
  const layers = [base];
  if (isPlayerVisible && overlay && overlay.key !== base.key) layers.push(overlay);
  return (
    <Animated.View style={[styles.container, containerStyle]} pointerEvents="none"
      accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
      {layers.map((backdrop, index) => (
        <BackdropLayer key={backdrop.key} backdrop={backdrop} active={index === 0}
          requested={index === 1 && requested && !transition} colorPending={colorPending}
          transition={index === 1 ? transition : null} start={start} finish={finish}
          imageStyle={imageStyle} blurRadius={10 / scale}
          setVisiblePhotos={setVisiblePhotos}
          motionStyle={index === 0 || transition ? motionStyle : null} />
      ))}
      <LinearGradient colors={vignette} locations={[0, 0.36, 1]} style={StyleSheet.absoluteFill} />
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: { ...StyleSheet.absoluteFill, overflow: 'hidden', zIndex: 0 },
  photoContainer: { ...StyleSheet.absoluteFill, alignItems: 'center', justifyContent: 'center' },
});

export default React.memo(AmbientBackground);
