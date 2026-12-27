import React, { useState, useEffect, useRef, useCallback, useMemo, useLayoutEffect } from 'react';
import { View, Text, ActivityIndicator, ScrollView, useWindowDimensions, AccessibilityInfo } from 'react-native';
import Animated, { useSharedValue, useDerivedValue, useReducedMotion, useAnimatedStyle, useAnimatedReaction,
  withSpring, withTiming, withDecay, runOnJS, Easing, cancelAnimation } from 'react-native-reanimated';
import { GestureDetector, Gesture } from 'react-native-gesture-handler';
import { useTranslation } from '../../../shared/localization/useLanguage';
import { subscribePlaybackSnapshot } from '../../../hooks/playbackStatus';
import useAppActive from '../../../hooks/useAppActive';
import AnimatedLyricLine from './AnimatedLyricLine';
import { computeActiveLyricIndex } from './lyricDepth';
import { parsePlainLyrics } from './plainLyrics';
import { computeActiveWordLineIndex } from './wordLyricsParser';
import { linerTime } from './linerMotion';

const LyricSpacer = React.memo(function LyricSpacer({ index, height }) {
  return <View testID={`lyric-spacer-${index}`} accessible={false} style={{ height }} />;
});

export const LYRIC_LINE_STYLE = {
  color: '#ffffff', fontSize: 23, fontWeight: '700', textAlign: 'left',
  marginVertical: 24, lineHeight: 33, letterSpacing: -0.4,
};

export default function ReactLyricsBody({ parsed, stops, smoothScroll, lyricsResult, trackId, player, sourceAttemptId,
  isLyricsView, isPlayerVisible, isQueueVisible, fallbackTime, seekTo,
  insets, width, height, styles, isEffectivelyCompact, inactivityTimerRef, isLyricsCompactRef, resetInactivityTimer }) {
  const translate = useTranslation();
  const { lines: lyrics, plainText: plainLyricsText, isSynced: hasSyncedLyrics, hasWords: hasWordLyrics } = parsed;
  const isLoadingLyrics = lyricsResult?.state === 'loading';
  const lyricsScrollRef = useRef(null);
  const { fontScale } = useWindowDimensions();
  const [isScreenReaderEnabled, setIsScreenReaderEnabled] = useState(false);
  useEffect(() => {
    let live = true;
    Promise.resolve(AccessibilityInfo.isScreenReaderEnabled()).then(enabled => {
      if (live) setIsScreenReaderEnabled(Boolean(enabled));
    });
    const subscription = AccessibilityInfo.addEventListener('screenReaderChanged', setIsScreenReaderEnabled);
    return () => { live = false; subscription?.remove(); };
  }, []);

  // Wave motion states & refs matching web version (AppleLyricsStream.tsx)
  const [baseTargetY, setBaseTargetY] = useState(0);
  const baseTargetYShared = useSharedValue(0);
  const manualScrollY = useSharedValue(0);
  const returnOpacity = useSharedValue(1);
  const pendingReturnFade = useRef(false);
  const reducedMotion = useReducedMotion();
  const dragStartY = useSharedValue(0);
  const contentHeight = useSharedValue(800);
  const heightShared = useSharedValue(height);

  useEffect(() => {
    heightShared.value = height;
  }, [height]);

  const [isManualScrolling, setIsManualScrolling] = useState(false);
  const isManualScrollingRef = useRef(false);
  isManualScrollingRef.current = isManualScrolling;

  const [isInitialMount, setIsInitialMount] = useState(true);
  const manualScrollTimeoutRef = useRef(null);
  const lyricLayouts = useRef({ context: null, heights: {} });
  const [layoutVersion, setLayoutVersion] = useState(0);
  const layoutFrame = useRef(null);
  const [scrollWindowY, setScrollWindowY] = useState(0);
  const heightRef = useRef(height);
  heightRef.current = height;

  const playbackMs = useSharedValue(0);
  const audioSample = useSharedValue(null);
  // The word colors and the gradient use the same clock. Predict only as far
  // as the next native sample, then hold if the audio stops reporting progress.
  useAnimatedReaction(() => audioSample.value, (sample, previous) => {
    if (!sample) {
      cancelAnimation(playbackMs);
      return;
    }
    const { ms, end, rate } = sample;
    const drift = playbackMs.value - ms;
    if (!rate || !previous?.rate || previous.attempt !== sample.attempt ||
        sample.discontinuity || Math.abs(drift) > 100 * rate) {
      playbackMs.value = ms;
    }
    if (rate && end > playbackMs.value) {
      playbackMs.value = withTiming(end, {
        duration: (end - playbackMs.value) / rate,
        easing: Easing.linear,
      });
    }
  });

  // Track dragging AND native decay on the UI thread. React moves its render
  // window only every half viewport; the finger never waits for a React frame.
  useAnimatedReaction(
    () => Math.round(manualScrollY.value / Math.max(1, heightShared.value / 2)),
    (bucket, previous) => {
      if (bucket !== previous) runOnJS(setScrollWindowY)(bucket * heightShared.value / 2);
    },
  );

  const layoutContext = `${trackId}:${lyricsResult?.contentVersion}:${lyricsResult?.lyricsRevision}:${width}:${fontScale}`;
  if (lyricLayouts.current.context !== layoutContext) {
    lyricLayouts.current = { context: layoutContext, heights: {} };
  }
  const lineLayouts = useMemo(() => {
    // Use estimates only for rows that have not entered the measured window.
    // The same heights size spacers and locate the active row, so opening a
    // long song never needs to mount every text/animation subtree at once.
    const scale = fontScale || 1;
    const charsPerRow = Math.max(1, Math.floor((width - 60) / (LYRIC_LINE_STYLE.fontSize * scale * 0.52)));
    let y = (insets?.top || 47) + 115;
    return lyrics.map((line, index) => {
      const measured = lyricLayouts.current.heights[index];
      const rows = measured == null ? line.text.split('\n').reduce((count, text) =>
        count + Math.max(1, Math.ceil(Array.from(text).length / charsPerRow)), 0) : 0;
      const lineHeight = measured ?? LYRIC_LINE_STYLE.marginVertical * 2 + LYRIC_LINE_STYLE.lineHeight * scale * rows;
      const layout = { y, height: lineHeight };
      y += lineHeight;
      return layout;
    });
  }, [lyrics, layoutVersion, layoutContext, width, fontScale, insets?.top]);

  // Reset flags and scroll positions on track change
  useEffect(() => {
    if (manualScrollTimeoutRef.current) {
      clearTimeout(manualScrollTimeoutRef.current);
    }
    cancelAnimation(manualScrollY);
    manualScrollY.value = 0;
    pendingReturnFade.current = false;
    returnOpacity.value = 1;
    setScrollWindowY(0);
    setIsManualScrolling(false);
    isManualScrollingRef.current = false;
    setBaseTargetY(0);
    baseTargetYShared.value = 0;
    setIsInitialMount(true);
  }, [trackId, isLyricsView]);
  // Transition from initial snap mount to animated wave springs
  useEffect(() => {
    if (isInitialMount) {
      const t = setTimeout(() => {
        setIsInitialMount(false);
      }, 250);
      return () => clearTimeout(t);
    }
  }, [isInitialMount]);

  // Clean up timers on unmount
  useEffect(() => {
    return () => {
      if (manualScrollTimeoutRef.current) {
        clearTimeout(manualScrollTimeoutRef.current);
      }
      if (layoutFrame.current !== null) cancelAnimationFrame(layoutFrame.current);
    };
  }, []);

  const findActiveIndex = useCallback((currentTime) => {
    if (!hasSyncedLyrics || lyrics.length === 0) return -1;
    if (hasWordLyrics) {
      return computeActiveWordLineIndex(lyrics, currentTime);
    }
    return computeActiveLyricIndex(lyrics, currentTime);
  }, [hasSyncedLyrics, hasWordLyrics, lyrics]);
  const [playbackWindow, setPlaybackWindow] = useState({ index: -1, second: 0 });
  const active = useAppActive();
  const followsAudio = active && isPlayerVisible && !isQueueVisible && hasSyncedLyrics;
  const animatesWords = followsAudio && isLyricsView && hasWordLyrics;
  const usesClock = animatesWords || (smoothScroll && followsAudio && isLyricsView && !reducedMotion);
  const activeIndex = player ? playbackWindow.index : findActiveIndex(fallbackTime || 0);
  const wordWindowSecond = player ? playbackWindow.second : Math.floor(fallbackTime || 0);

  useLayoutEffect(() => {
    if (!player || !followsAudio) return undefined;
    let lastTime = null;
    let lastAttempt = null;
    let seeking = false;
    let lastIndex;
    let lastSecond;
    const receive = (event) => {
      if (event.sourceIdentityVersion === 1 && sourceAttemptId !== undefined &&
          event.sourceAttemptId !== sourceAttemptId) return;
      const time = Number.isFinite(event.currentTime) ? event.currentTime : 0;
      const index = findActiveIndex(time);
      const second = animatesWords ? Math.floor(time) : 0;
      if (index !== lastIndex || second !== lastSecond) {
        lastIndex = index;
        lastSecond = second;
        setPlaybackWindow(previous => previous.index === index && previous.second === second
          ? previous : { index, second });
      }
      if (!usesClock) return;
      const attempt = event.sourceAttemptId;
      const seek = event.nativeEvent === 'seek' || event.nativeEvent === 'seekIntent';
      if (seek || attempt !== lastAttempt) seeking = event.nativeEvent === 'seekIntent';
      const ms = time * 1000;
      const isMoving = !seeking && event.isLoaded && event.playing &&
        !event.isBuffering && !event.didJustFinish && !event.error;
      if (isMoving && time === lastTime && attempt === lastAttempt &&
          event.nativeEvent && event.nativeEvent !== 'progress') return;
      const rate = !reducedMotion && isMoving &&
        (lastTime === null || time > lastTime)
        ? Math.max(0, event.playbackRate ?? 1) : 0;
      const end = Math.min(ms + 100 * rate, event.duration > 0 ? event.duration * 1000 : Infinity);
      audioSample.value = { ms, end, rate, attempt, discontinuity: seek || time < lastTime };
      lastTime = time;
      lastAttempt = attempt;
    };
    const unsubscribe = subscribePlaybackSnapshot(player, receive);
    return () => {
      unsubscribe();
      if (usesClock) audioSample.value = null;
    };
  }, [player, followsAudio, animatesWords, usesClock, sourceAttemptId, findActiveIndex, reducedMotion, audioSample]);

  useLayoutEffect(() => {
    if (!player && usesClock) playbackMs.value = (fallbackTime || 0) * 1000;
  }, [player, usesClock, fallbackTime, playbackMs]);

  // Resolve focus in the same render as highlighting. An effect-driven target
  // gives the new active line one commit of color with its old position.
  const linerStops = useMemo(() => stops?.map(stop => {
    const layout = lineLayouts[stop.row];
    return { ...stop, y: Math.max(160, height * 0.4) - layout.y - layout.height / 2 };
  }) || [], [stops, lineLayouts, height]);
  // Keep the shared visual clock constant while the rows are at rest.
  const linerSeconds = useDerivedValue(() => {
    if (!smoothScroll || reducedMotion) return -Infinity;
    return linerTime(linerStops, playbackMs.value / 1000);
  });
  const linerRate = useDerivedValue(() => audioSample.value?.rate ?? 0);
  const activeLayout = lineLayouts[activeIndex];
  const activeTargetY = activeLayout && hasSyncedLyrics
    ? Math.max(160, height * 0.4) - activeLayout.y - activeLayout.height / 2 : 0;
  const focusedTargetY = !isManualScrolling && isPlayerVisible
    ? activeTargetY : baseTargetY;
  const activeTargetRef = useRef(activeTargetY);
  activeTargetRef.current = activeTargetY;
  const baseTargetRef = useRef(baseTargetY);
  baseTargetRef.current = baseTargetY;

  useEffect(() => {
    setBaseTargetY((previous) => Math.abs(previous - focusedTargetY) > 0.5 ? focusedTargetY : previous);
  }, [focusedTargetY]);

  useEffect(() => {
    baseTargetYShared.value = baseTargetY;
  }, [baseTargetY, baseTargetYShared]);

  // Record line layout from children
  const handleLineLayout = useCallback((index, _y, lineHeight) => {
    if (lyricLayouts.current.context !== layoutContext) return;
    const previous = lyricLayouts.current.heights[index];
    if (previous != null && Math.abs(previous - lineHeight) < 0.5) return;
    lyricLayouts.current.heights[index] = lineHeight;
    // Batch native measurements so a long song doesn't cause a React commit
    // for every measured line. Reconcile estimates when a row enters the window.
    if (layoutFrame.current === null) {
      layoutFrame.current = requestAnimationFrame(() => {
        layoutFrame.current = null;
        setLayoutVersion(version => version + 1);
      });
    }
  }, [layoutContext]);

  useEffect(() => {
    if (!isManualScrolling && pendingReturnFade.current) {
      pendingReturnFade.current = false;
      returnOpacity.value = withTiming(1, { duration: 150 });
    }
  }, [isManualScrolling, returnOpacity]);

  // Manual scroll gesture handlers with full 60/120fps UI-thread momentum
  const handleManualScrollStart = useCallback(() => {
    pendingReturnFade.current = false;
    cancelAnimation(returnOpacity);
    returnOpacity.value = 1;
    if (manualScrollTimeoutRef.current) {
      clearTimeout(manualScrollTimeoutRef.current);
    }
    if (inactivityTimerRef.current) {
      clearTimeout(inactivityTimerRef.current);
    }
    if (!isManualScrollingRef.current) {
      setIsManualScrolling(true);
      isManualScrollingRef.current = true;
    }
  }, [returnOpacity]);

  const handleManualScrollFinished = useCallback(() => {
    setIsManualScrolling(false);
    isManualScrollingRef.current = false;
  }, []);

  const scheduleManualScrollResume = useCallback(() => {
    if (!isManualScrollingRef.current) return;
    if (manualScrollTimeoutRef.current) {
      clearTimeout(manualScrollTimeoutRef.current);
    }
    if (!isLyricsCompactRef.current) {
      resetInactivityTimer();
    }
    manualScrollTimeoutRef.current = setTimeout(() => {
      const distance = Math.abs(baseTargetRef.current + manualScrollY.value - activeTargetRef.current);
      cancelAnimation(manualScrollY);
      if (reducedMotion || distance >= heightRef.current) {
        // Jump between render windows instead of mounting every intermediate
        // window during a multi-screen spring. Reveal only the destination.
        pendingReturnFade.current = !reducedMotion;
        returnOpacity.value = reducedMotion ? 1 : 0;
        setIsInitialMount(true);
        setScrollWindowY(0);
        manualScrollY.value = 0;
      } else {
        manualScrollY.value = withSpring(0, { damping: 26, stiffness: 200, mass: 0.8 });
      }
      handleManualScrollFinished();
    }, 3000);
  }, [resetInactivityTimer, handleManualScrollFinished, manualScrollY, reducedMotion, returnOpacity]);

  // Native touch completion is a fallback when a recognizer is detached or
  // cancelled before its worklet finalizer reaches JS. It also covers taps.
  const handleLyricsTouchFinished = useCallback(() => {
    if (isManualScrollingRef.current) {
      scheduleManualScrollResume();
    } else {
      resetInactivityTimer();
    }
  }, [scheduleManualScrollResume, resetInactivityTimer]);

  // Handle line click: cancel manual scroll, reset offset, and seek
  const handleLineClick = useCallback(
    (time) => {
      setIsInitialMount(true);
      if (manualScrollTimeoutRef.current) {
        clearTimeout(manualScrollTimeoutRef.current);
      }
      cancelAnimation(manualScrollY);
      manualScrollY.value = withSpring(0, {
        damping: 26,
        stiffness: 220,
        mass: 0.8,
      });
      setIsManualScrolling(false);
      isManualScrollingRef.current = false;
      if (time !== null && seekTo) {
        seekTo(time);
      }
      if (!isLyricsCompactRef.current) {
        resetInactivityTimer();
      }
    },
    [seekTo, resetInactivityTimer, manualScrollY],
  );

  const panGesture = useMemo(() => {
    return Gesture.Pan()
      .activeOffsetY([-6, 6])
      .failOffsetX([-35, 35])
      .onStart(() => {
        'worklet';
        cancelAnimation(manualScrollY);
        dragStartY.value = manualScrollY.value;
        runOnJS(handleManualScrollStart)();
      })
      .onUpdate((event) => {
        'worklet';
        const focalY = Math.max(160, heightShared.value * 0.4);
        const cHeight = Math.max(heightShared.value, contentHeight.value);
        const maxS = Math.max(0, -baseTargetYShared.value + 60);
        const minS = Math.min(
          0,
          -(cHeight - focalY) - baseTargetYShared.value - 120,
        );

        const next = dragStartY.value + event.translationY;
        if (next > maxS) {
          manualScrollY.value = maxS + (next - maxS) * 0.35;
        } else if (next < minS) {
          manualScrollY.value = minS + (next - minS) * 0.35;
        } else {
          manualScrollY.value = next;
        }
      })
      .onEnd((event) => {
        'worklet';
        const focalY = Math.max(160, heightShared.value * 0.4);
        const cHeight = Math.max(heightShared.value, contentHeight.value);
        const maxS = Math.max(0, -baseTargetYShared.value + 60);
        const minS = Math.min(
          0,
          -(cHeight - focalY) - baseTargetYShared.value - 120,
        );

        if (manualScrollY.value > maxS) {
          manualScrollY.value = withSpring(maxS, {
            damping: 24,
            stiffness: 200,
          });
        } else if (manualScrollY.value < minS) {
          manualScrollY.value = withSpring(minS, {
            damping: 24,
            stiffness: 200,
          });
        } else {
          manualScrollY.value = withDecay({
            velocity: event.velocityY,
            clamp: [minS, maxS],
            rubberBandEffect: true,
            rubberBandFactor: 0.6,
            deceleration: 0.998,
          });
        }
      })
      .onFinalize(() => {
        'worklet';
        // Also runs for cancellation by another gesture / system interruption.
        runOnJS(scheduleManualScrollResume)();
      });
  }, [
    handleManualScrollStart,
    scheduleManualScrollResume,
    manualScrollY,
    dragStartY,
    heightShared,
    contentHeight,
    baseTargetYShared,
  ]);

  const animatedListStyle = useAnimatedStyle(() => {
    return {
      transform: [{ translateY: manualScrollY.value }],
      opacity: returnOpacity.value,
    };
  });

  const linePressHandlers = useMemo(
    () => lyrics.map((line) => () => handleLineClick(line.time)),
    [lyrics, handleLineClick],
  );

  const renderedSyncedLyrics = useMemo(() => {
    if (!hasSyncedLyrics || lyrics.length === 0) return null;
    return lyrics.map((line, idx) => {
      const rowKey = `${layoutContext}:${line.id || idx}`;
      const isActive = activeIndex >= 0 && idx === activeIndex;
      const layout = lineLayouts[idx];
      const top = layout.y + focusedTargetY + scrollWindowY;
      const destinationTop = layout.y + activeTargetY;
      const inReturnViewport = isManualScrolling && destinationTop + layout.height >= 0 && destinationTop <= height;
      // Keep one viewport of overscan on each side. Measured spacers preserve
      // the natural positions and scroll bounds of multiline and word lyrics.
      if (!isScreenReaderEnabled && !isActive && !inReturnViewport &&
          (top + layout.height < -height || top > height * 2)) {
        return <LyricSpacer key={rowKey} index={idx} height={layout.height} />;
      }
      return (
        <AnimatedLyricLine
          key={rowKey}
          text={line.text}
          index={idx}
          activeIndex={activeIndex}
          smoothScroll={smoothScroll}
          linerStops={linerStops}
          linerSeconds={linerSeconds}
          linerRate={linerRate}
          targetY={focusedTargetY}
          isActive={isActive}
          isInitial={isInitialMount}
          isManualScrolling={isManualScrolling}
          baseStyle={styles.lyricLine}
          onLayout={handleLineLayout}
          onPress={linePressHandlers[idx]}
          words={line.words}
          segments={line.segments}
          hasWordTimings={Boolean(line.hasWordTimings)}
          wordWindowSecond={animatesWords && line.hasWordTimings ? wordWindowSecond : null}
          playbackMs={playbackMs}
        />
      );
    });
  }, [
    layoutContext,
    trackId,
    width,
    fontScale,
    layoutVersion,
    lineLayouts,
    scrollWindowY,
    height,
    isScreenReaderEnabled,
    hasSyncedLyrics,
    lyrics,
    activeIndex,
    activeTargetY,
    focusedTargetY,
    smoothScroll,
    isInitialMount,
    isManualScrolling,
    styles.lyricLine,
    linerStops,
    linerSeconds,
    linerRate,
    handleLineLayout,
    linePressHandlers,
    wordWindowSecond,
    animatesWords,
    playbackMs,
  ]);

  const listBottomPadding = (insets?.bottom || 34) + (isEffectivelyCompact ? 160 : 235);
  const renderedPlainLyrics = useMemo(() => {
    if (!plainLyricsText || plainLyricsText.trim().length === 0) return null;
    return parsePlainLyrics(
      plainLyricsText || lyrics.map((l) => l.text).join('\n'),
    ).map((row, idx) => {
      if (row.type === 'stanza') {
        return <View key={idx} style={styles.plainStanzaSpacer} />;
      }
      if (row.type === 'header') {
        return (
          <Text key={idx} style={styles.plainSectionTitle}>
            {row.text}
          </Text>
        );
      }
      return (
        <Text key={idx} style={styles.plainLyricText}>
          {row.text}
        </Text>
      );
    });
  }, [
    plainLyricsText,
    lyrics,
    styles.plainStanzaSpacer,
    styles.plainSectionTitle,
    styles.plainLyricText,
  ]);

  return (
    <>
      {isLoadingLyrics ? (
        <ActivityIndicator
          color="#fff"
          size="large"
          style={{ marginTop: 200 }}
        />
      ) : hasSyncedLyrics && lyrics.length > 0 ? (
        /* Synced Lyrics with Staggered Traffic-Jam Wave Propagation */
        <GestureDetector gesture={panGesture}>
          <Animated.View style={styles.syncedLyricsWrapper}
            onTouchEnd={handleLyricsTouchFinished}
            onTouchCancel={handleLyricsTouchFinished}>
            <Animated.View
              style={[styles.syncedLyricsList, { paddingBottom: listBottomPadding }, animatedListStyle]}
              onLayout={(e) => {
                contentHeight.value = e.nativeEvent.layout.height;
              }}
            >
              {renderedSyncedLyrics}
            </Animated.View>
          </Animated.View>
        </GestureDetector>
      ) : plainLyricsText && plainLyricsText.trim().length > 0 ? (
        /* Plain Unsynced Lyrics fallback */
        <ScrollView
          ref={lyricsScrollRef}
          style={styles.lyricsScrollView}
          showsVerticalScrollIndicator={false}
          onScrollBeginDrag={() => {
            if (inactivityTimerRef.current) {
              clearTimeout(inactivityTimerRef.current);
            }
          }}
          onScrollEndDrag={() => {
            if (!isLyricsCompactRef.current) {
              resetInactivityTimer();
            }
          }}
          onMomentumScrollEnd={() => {
            if (!isLyricsCompactRef.current) {
              resetInactivityTimer();
            }
          }}
          contentContainerStyle={{
            paddingTop: insets.top + 115,
            paddingBottom: listBottomPadding,
            paddingHorizontal: 30,
          }}
        >
          <View style={styles.plainLyricsWrapper}>
            {renderedPlainLyrics}
          </View>
        </ScrollView>
      ) : (
        <Text style={styles.noLyricsText}>{translate('lyricsNotFound')}</Text>
      )}
    </>
  );
}
