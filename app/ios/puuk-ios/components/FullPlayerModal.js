import { useSwipeAction } from '../hooks/useSwipeAction';
import { useTranslation } from '../shared/localization/useLanguage';
import { getSettings } from '../shared/storage/settings';
import { musicLabel } from '../shared/localization/musicLabel';
import { SHARE_LINKS_ENABLED, presentShareEntity } from '../utils/shareLinks';
import React, {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useCallback,
} from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  Dimensions,
  StyleSheet,
  Platform,
  Alert,
} from 'react-native';
import { initialWindowMetrics } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as Haptics from 'expo-haptics';
import CoverImage, { playerCoverStyle, prefetchCover } from '../shared/media/CoverImage';
import { areTrackIdsEqual, getTrackId } from '../shared/domain/trackAdapter';
import { describeWaveTrace } from '../shared/domain/waveTrace';
import { authFetch } from '../shared/api/api';
import ArtistSelector from '../shared/components/ArtistSelector';

import Animated, {
  useSharedValue,
  useAnimatedReaction,
  useAnimatedStyle,
  withSpring,
  withTiming,
  runOnJS,
  runOnUI,
  interpolate,
  Extrapolation,
  Easing,
  cancelAnimation,
  ReduceMotion,
  LinearTransition,
} from 'react-native-reanimated';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';

import AppleLyricsView from './fullplayer/lyrics/AppleLyricsView';
import usePlayerLyrics from './fullplayer/lyrics/usePlayerLyrics';
import { PlaybackProgressClock } from './fullplayer/ProgressBar';
import QueuePanel from './fullplayer/QueuePanel';
import PlayerArtistLine from './fullplayer/PlayerArtistLine';
import PlayerControls from './fullplayer/PlayerControls';
import PlayerHeader from './fullplayer/PlayerHeader';
import useTrackCoverColors from '../shared/media/useTrackCoverColors';
import AmbientBackground from './fullplayer/AmbientBackground';
import styles, { getMiniPlayerHeight, QUEUE_COVER_SIZE, PLAYER_HEADER_CONTENT_GAP } from './fullplayer/playerStyles';

const { width, height } = Dimensions.get('window');
const controlsLayoutTransition = LinearTransition.springify();

const FullPlayerModal = ({
  player,
  reverbControl,
  playbackRate = 1,
  onPlaybackRateChange,
  isPlayerVisible,
  playerExpandToken,
  onClose,
  currentTrack,
  isPlaying,
  currentTime,
  duration,
  togglePlayPause,
  fetchNextTrack,
  playPreviousTrack,
  isLoading,
  seekTo,
  upNextQueue,
  queueControls,
  history,
  previousTrack,
  nextTrack,
  playTrack,
  onAddToPlaylist,
  onEditTrack,
  onToggleLike,
  onToggleDislike,
  trackIsDisliked = false,
  dislikePending = false,
  isLiked,
  expandProgress: externalExpandProgress,
  bottomBarHeight,
  topPeekHeight,
  insets: propInsets,
  dismissProgress,
  dismissDragY,
  currentPlayback,
  accentColor: propAccentColor,
  onArtistPress,
  onAlbumPress,
  genreContinuation,
  onContinueGenreMix,
  genreError,
  onRetryGenreMix,
}) => {
  const translate = useTranslation();
  const continuationParent = genreContinuation?.parent || genreContinuation;
  const continuationName = genreContinuation?.name || (getSettings().language === 'ru' ? continuationParent?.name_ru : continuationParent?.name_en) || continuationParent?.name_en || continuationParent?.name_ru;
  const progressPlayer =
    currentPlayback?.error || currentPlayback?.status === 'recovering' ? null : player;
  const trackIsLiked =
    isLiked !== undefined ? isLiked : !!currentTrack?.is_liked;
  const insets = propInsets ||
    initialWindowMetrics?.insets || { top: 47, bottom: 34, left: 0, right: 0 };
  const effectiveBottomBarHeight = bottomBarHeight || getMiniPlayerHeight(insets.bottom);
  const effectiveTopInset = insets?.top || 47;
  const [isQueueVisible, setIsQueueVisible] = useState(false);
  const queueTransition = useSharedValue(0);
  const fullCoverLayout = useSharedValue({ x: 0, y: 57 + PLAYER_HEADER_CONTENT_GAP, width: width - 60, height: width - 60 });
  const queueCoverLayout = useSharedValue({ x: 0, y: 11 + PLAYER_HEADER_CONTENT_GAP, width: QUEUE_COVER_SIZE, height: QUEUE_COVER_SIZE });
  const handleQueueCoverLayout = useCallback((layout) => {
    queueCoverLayout.value = layout;
  }, [queueCoverLayout]);

  const [isLyricsView, setIsLyricsView] = useState(false);
  const lyricsTransition = useSharedValue(0);
  const lyricsRotation = useSharedValue(0);

  const internalExpandProgress = useSharedValue(0);
  const expandProgress = externalExpandProgress || internalExpandProgress;
  const [panelsReady, setPanelsReady] = useState(false);
  const playerVisibleRef = useRef(isPlayerVisible);
  playerVisibleRef.current = isPlayerVisible;
  const onExpansionSettled = useCallback((expanded) => {
    if (expanded === Boolean(playerVisibleRef.current)) setPanelsReady(expanded);
  }, []);

  useAnimatedReaction(
    () => {
      if (!externalExpandProgress) return null;
      if (isPlayerVisible && expandProgress.value >= 0.999) return true;
      if (!isPlayerVisible && expandProgress.value <= 0.001) return false;
      return null;
    },
    (expanded, previous) => {
      if (expanded !== null && expanded !== previous) runOnJS(onExpansionSettled)(expanded);
    },
  );

  // Keep the prepared views through the closing animation. If the user taps
  // Lyrics during opening, mount it immediately instead of waiting for the spring.
  const preparePanels = externalExpandProgress ? panelsReady : isPlayerVisible;
  const showLyricsPanel = preparePanels || (isPlayerVisible && isLyricsView);
  const lyricsResult = usePlayerLyrics(
    currentTrack, currentPlayback?.mediaKey, isPlayerVisible && showLyricsPanel,
  );
  const hasLyrics = lyricsResult.state === 'ready' ||
    (lyricsResult.state !== 'absent' && Boolean(
      currentTrack?.has_lyrics ?? (typeof currentTrack?.lyrics === 'string' && currentTrack.lyrics.trim()),
    ));

  const [isLyricsCompact, setIsLyricsCompact] = useState(false);
  const [isSpeedControlOpen, setIsSpeedControlOpen] = useState(false);
  const isEffectivelyCompact = isLyricsView && isLyricsCompact;
  const exitCompactModeRef = useRef(null);
  const handleExitCompactMode = useCallback((fn) => {
    exitCompactModeRef.current = fn;
  }, []);
  const triggerExitCompactMode = useCallback(() => {
    if (exitCompactModeRef.current) {
      exitCompactModeRef.current();
    }
  }, []);
  const resetInactivityTimerRef = useRef(null);
  const handleRegisterResetTimer = useCallback((fn) => {
    resetInactivityTimerRef.current = fn;
  }, []);
  const handleUserInteraction = useCallback(() => {
    if (resetInactivityTimerRef.current) {
      resetInactivityTimerRef.current();
    }
  }, []);

  // === REANIMATED СОСТОЯНИЯ (работают в нативном потоке) ===
  const isSlidingShared = useSharedValue(false);
  const sliderWidthShared = useSharedValue(1);
  const slideProgressShared = useSharedValue(0);
  const durationShared = useSharedValue(0);

  useEffect(() => {
    durationShared.value = duration || 0;
  }, [duration]);

  // Анимация появления/скрытия плеера
  useEffect(() => {
    if (!externalExpandProgress) {
      expandProgress.value = isPlayerVisible
        ? withTiming(1, {
          duration: 320,
          easing: Easing.bezier(0.2, 0.9, 0.3, 1),
        })
        : withTiming(0, {
          duration: 250,
          easing: Easing.bezier(0.25, 1, 0.5, 1),
        });
    }
    setIsQueueVisible(false);
    setIsLyricsView(false);
    cancelAnimation(queueTransition);
    cancelAnimation(lyricsTransition);
    cancelAnimation(lyricsRotation);
    queueTransition.value = 0;
    lyricsTransition.value = 0;
    lyricsRotation.value = 0;
  }, [isPlayerVisible, playerExpandToken, externalExpandProgress, expandProgress, queueTransition, lyricsTransition, lyricsRotation]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleClose = useCallback((fromGesture) => {
    if (!externalExpandProgress && fromGesture !== true) {
      expandProgress.value = withTiming(0, {
        duration: 250,
        easing: Easing.bezier(0.25, 1, 0.5, 1),
      });
    }
    onCloseRef.current?.(fromGesture === true);
  }, [externalExpandProgress]);

  const isClosingShared = useSharedValue(false);

  useEffect(() => {
    if (isPlayerVisible) {
      isClosingShared.value = false;
    }
  }, [isPlayerVisible]);

  const createSwipeDownGesture = () => {
    return Gesture.Pan()
      .activeOffsetY(8)
      .failOffsetX([-20, 20])
      .onStart(() => {
        'worklet';
        isClosingShared.value = false;
      })
      .onUpdate((event) => {
        'worklet';
        if (event.translationY >= 0) {
          const prog = Math.max(0, 1 - event.translationY / (height * 0.75));
          expandProgress.value = prog;
        }
      })
      .onEnd((event) => {
        'worklet';
        if (event.translationY > 35 || event.velocityY > 200) {
          isClosingShared.value = true;
          expandProgress.value = withTiming(0, {
            duration: 250,
            easing: Easing.bezier(0.25, 1, 0.5, 1),
          });
          runOnJS(handleClose)(true);
        } else {
          isClosingShared.value = false;
          expandProgress.value = withSpring(1, {
            damping: 28,
            stiffness: 220,
            mass: 0.8,
            reduceMotion: ReduceMotion.System,
          });
        }
      })
      .onFinalize((event, success) => {
        'worklet';
        if (isClosingShared.value) return;
        if (
          !success &&
          expandProgress.value < 0.99 &&
          expandProgress.value > 0.01
        ) {
          expandProgress.value = withSpring(1, {
            damping: 28,
            stiffness: 220,
            mass: 0.8,
            reduceMotion: ReduceMotion.System,
          });
        }
      });
  };

  const effectiveNextTrack = useMemo(() => {
    if (nextTrack && !areTrackIdsEqual(nextTrack, currentTrack)) {
      return nextTrack;
    }
    if (upNextQueue && upNextQueue.length > 0) {
      const candidate = upNextQueue[0];
      if (!areTrackIdsEqual(candidate, currentTrack)) {
        return candidate;
      }
    }
    return null;
  }, [nextTrack, upNextQueue, currentTrack]);

  const [coverAccentColor, nextCoverColor, coverColorPending] = useTrackCoverColors(
    currentTrack, effectiveNextTrack, isPlayerVisible,
  );

  const effectivePrevTrack = useMemo(() => {
    if (previousTrack && !areTrackIdsEqual(previousTrack, currentTrack)) {
      return previousTrack;
    }
    if (history && history.length > 0) {
      const candidate = history[history.length - 1];
      if (!areTrackIdsEqual(candidate, currentTrack)) {
        return candidate;
      }
    }
    return null;
  }, [previousTrack, history, currentTrack]);

  const hasNext = Boolean(effectiveNextTrack);
  const hasPrev = Boolean(effectivePrevTrack);

  useEffect(() => {
    if (!isPlayerVisible || !preparePanels) return;
    if (effectiveNextTrack?.coverArt) {
      prefetchCover(effectiveNextTrack.coverArt);
    }
    if (effectivePrevTrack?.coverArt) {
      prefetchCover(effectivePrevTrack.coverArt);
    }
  }, [isPlayerVisible, preparePanels, effectiveNextTrack?.coverArt, effectivePrevTrack?.coverArt]);

  const albumSwipeX = useSharedValue(0);
  const isSwipingAlbum = useSharedValue(false);
  const isTransitioningShared = useSharedValue(false);
  const transitionDirection = useSharedValue(0);
  const fallbackTimeoutRef = useRef(null);

  useLayoutEffect(() => {
    if (fallbackTimeoutRef.current) {
      clearTimeout(fallbackTimeoutRef.current);
      fallbackTimeoutRef.current = null;
    }

    // Keep the direction read and reset together without blocking JS on the UI thread.
    runOnUI(() => {
      'worklet';
      const direction = transitionDirection.value;
      if (direction !== 0) {
        albumSwipeX.value = direction * width * 0.45;
        albumSwipeX.value = withSpring(0, {
          damping: 28,
          stiffness: 220,
          mass: 0.8,
          reduceMotion: ReduceMotion.System,
        });
      } else {
        albumSwipeX.value = 0;
      }
      transitionDirection.value = 0;
      isTransitioningShared.value = false;
      isSwipingAlbum.value = false;
    })();
  }, [getTrackId(currentTrack), width]);

  useEffect(() => {
    return () => {
      if (fallbackTimeoutRef.current) {
        clearTimeout(fallbackTimeoutRef.current);
      }
    };
  }, []);

  const triggerSwipeHaptic = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
  }, []);

  const handleSwipeNextComplete = useSwipeAction(() => {
    if (fallbackTimeoutRef.current) {
      clearTimeout(fallbackTimeoutRef.current);
    }
    const timer = setTimeout(() => {
      if (transitionDirection.value !== 0) {
        albumSwipeX.value = withSpring(0, {
          damping: 28,
          stiffness: 220,
          mass: 0.8,
          reduceMotion: ReduceMotion.System,
        });
        transitionDirection.value = 0;
        isTransitioningShared.value = false;
        isSwipingAlbum.value = false;
      }
    }, 800);
    if (typeof timer?.unref === 'function') {
      timer.unref();
    }
    fallbackTimeoutRef.current = timer;

    if (upNextQueue && upNextQueue.length > 0) {
      fetchNextTrack?.();
    } else if (effectiveNextTrack) {
      if (playTrack) {
        playTrack(effectiveNextTrack);
      } else {
        fetchNextTrack?.();
      }
    } else {
      fetchNextTrack?.();
    }
  });

  const handleSwipePrevComplete = useSwipeAction(() => {
    if (fallbackTimeoutRef.current) {
      clearTimeout(fallbackTimeoutRef.current);
    }
    const timer = setTimeout(() => {
      if (transitionDirection.value !== 0) {
        albumSwipeX.value = withSpring(0, {
          damping: 28,
          stiffness: 220,
          mass: 0.8,
          reduceMotion: ReduceMotion.System,
        });
        transitionDirection.value = 0;
        isTransitioningShared.value = false;
        isSwipingAlbum.value = false;
      }
    }, 800);
    if (typeof timer?.unref === 'function') {
      timer.unref();
    }
    fallbackTimeoutRef.current = timer;

    if (history && history.length > 0) {
      playPreviousTrack?.({ force: true });
    } else if (effectivePrevTrack) {
      if (playTrack) {
        playTrack(effectivePrevTrack);
      } else {
        playPreviousTrack?.({ force: true });
      }
    } else {
      playPreviousTrack?.({ force: true });
    }
  });

  const albumHorizontalGesture = useMemo(() => {
    return Gesture.Pan()
      .enabled(Boolean(isPlayerVisible && !isLyricsView && !isQueueVisible))
      .activeOffsetX([-12, 12])
      .failOffsetY([-20, 20])
      .onStart(() => {
        'worklet';
        if (isTransitioningShared.value) return;
        isSwipingAlbum.value = true;
      })
      .onUpdate((event) => {
        'worklet';
        if (isTransitioningShared.value) return;
        const dx = event.translationX;
        if (dx > 0 && !hasPrev) {
          albumSwipeX.value = dx * 0.25;
        } else if (dx < 0 && !hasNext) {
          albumSwipeX.value = dx * 0.25;
        } else {
          albumSwipeX.value = dx;
        }
      })
      .onEnd((event) => {
        'worklet';
        if (isTransitioningShared.value) return;
        const dx = event.translationX;
        const vx = event.velocityX;
        const threshold = width * 0.28;

        if ((dx < -threshold || vx < -350) && hasNext) {
          isTransitioningShared.value = true;
          transitionDirection.value = 1;
          runOnJS(triggerSwipeHaptic)();
          albumSwipeX.value = withSpring(
            -width * 1.05,
            {
              damping: 28,
              stiffness: 220,
              mass: 0.8,
              velocity: vx,
              reduceMotion: ReduceMotion.System,
            },
            (finished) => {
              'worklet';
              if (finished) {
                runOnJS(handleSwipeNextComplete)();
              }
            },
          );
        } else if ((dx > threshold || vx > 350) && hasPrev) {
          isTransitioningShared.value = true;
          transitionDirection.value = -1;
          runOnJS(triggerSwipeHaptic)();
          albumSwipeX.value = withSpring(
            width * 1.05,
            {
              damping: 28,
              stiffness: 220,
              mass: 0.8,
              velocity: vx,
              reduceMotion: ReduceMotion.System,
            },
            (finished) => {
              'worklet';
              if (finished) {
                runOnJS(handleSwipePrevComplete)();
              }
            },
          );
        } else {
          albumSwipeX.value = withSpring(
            0,
            {
              damping: 28,
              stiffness: 220,
              mass: 0.8,
              velocity: vx,
              reduceMotion: ReduceMotion.System,
            },
            (finished) => {
              'worklet';
              if (finished) {
                isSwipingAlbum.value = false;
              }
            },
          );
        }
      })
      .onFinalize(() => {
        'worklet';
        if (!isTransitioningShared.value && albumSwipeX.value !== 0) {
          albumSwipeX.value = withSpring(0, {
            damping: 28,
            stiffness: 220,
            mass: 0.8,
            reduceMotion: ReduceMotion.System,
          });
          isSwipingAlbum.value = false;
        }
      });
  }, [
    isPlayerVisible,
    isLyricsView,
    isQueueVisible,
    width,
    triggerSwipeHaptic,
    hasNext,
    hasPrev,
    handleSwipeNextComplete,
    handleSwipePrevComplete,
  ]);

  const mainSwipeGesture = useMemo(() => createSwipeDownGesture(), []);
  const bottomSwipeGesture = useMemo(() => createSwipeDownGesture(), []);
  const footerSwipeGesture = useMemo(() => createSwipeDownGesture(), []);
  const lyricsHeaderSwipeGesture = useMemo(() => createSwipeDownGesture(), []);
  const queueHeaderSwipeGesture = useMemo(() => createSwipeDownGesture(), []);

  const playerControlsAnimatedStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      expandProgress.value,
      [0.2, 0.75],
      [0, 1],
      Extrapolation.CLAMP,
    );
    const translateY = interpolate(
      expandProgress.value,
      [0.2, 1],
      [50, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateY }],
    };
  });

  const lyricsModalContentAnimatedStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      expandProgress.value,
      [0.85, 1],
      [0, 1],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
    };
  });

  const topGrabberAnimatedStyle = useAnimatedStyle(() => {
    const opacity =
      interpolate(
        expandProgress.value,
        [0.4, 0.85],
        [0, 1],
        Extrapolation.CLAMP,
      ) *
      (1 - lyricsTransition.value);
    return {
      opacity,
    };
  });

  const closeLyrics = useCallback(() => {
    lyricsTransition.value = withTiming(0, {
      duration: 500,
      easing: Easing.bezier(0.16, 1, 0.3, 1),
    });
    lyricsRotation.value = withTiming(0, { duration: 500, easing: Easing.out(Easing.cubic) });
    setIsLyricsView(false);
  }, [lyricsTransition, lyricsRotation]);

  const changeQueueVisibility = useCallback((visible) => {
    queueTransition.value = withSpring(visible ? 1 : 0, {
      damping: 28, stiffness: 220, mass: 0.8, reduceMotion: ReduceMotion.System,
    });
    setIsQueueVisible(visible);
  }, [queueTransition]);

  const closeQueue = useCallback(() => changeQueueVisibility(false), [changeQueueVisibility]);

  const toggleQueue = useCallback(() => {
    if (isLyricsView) closeLyrics();
    changeQueueVisibility(!isQueueVisible);
  }, [isQueueVisible, isLyricsView, closeLyrics, changeQueueVisibility]);

  const handleToggleLyrics = useCallback(() => {
    if (isLyricsView) {
      closeLyrics();
      return;
    }
    if (!hasLyrics) return;
    lyricsTransition.value = withTiming(1, {
      duration: 750,
      easing: Easing.bezier(0.16, 1, 0.3, 1),
    });
    lyricsRotation.value = withTiming(360, {
      duration: 850,
      easing: Easing.out(Easing.back(1)),
    });
    if (isQueueVisible) {
      queueTransition.value = withTiming(0, { duration: 250 });
      setIsQueueVisible(false);
    }
    setIsLyricsCompact(false);
    setIsLyricsView(true);
  }, [isLyricsView, closeLyrics, hasLyrics, lyricsTransition, lyricsRotation, isQueueVisible, queueTransition]);

  const playerAnimatedStyle = useAnimatedStyle(() => {
    return {
      // Keep the original cover visible above the queue throughout the morph.
      // Only the header and track details fade, never their common parent.
      zIndex: queueTransition.value > 0.001 ? 11 : 0,
    };
  });

  const playerHeaderQueueStyle = useAnimatedStyle(() => ({
    opacity: 1 - Math.max(0, Math.min(1, queueTransition.value)),
  }));

  const queueAnimatedStyle = useAnimatedStyle(() => {
    const isHidden = queueTransition.value <= 0.001 || isLyricsView;
    return {
      zIndex: queueTransition.value > 0.01 && !isLyricsView ? 10 : -1,
      // Retain layout while hidden so the cover has a measured destination
      // before the user opens the queue (including with larger system text).
      opacity: isHidden ? 0 : Math.max(0, Math.min(1, queueTransition.value)),
    };
  });

  const BIG_ART_SIZE = width - 60;
  const MINI_ART_SIZE = 44;
  const TARGET_SCALE = MINI_ART_SIZE / BIG_ART_SIZE;
  const TARGET_DELTA_X = 52 - width / 2;

  // Morphing calculations: mini-player to full-player
  const miniScale = MINI_ART_SIZE / BIG_ART_SIZE;
  const miniCenterX = 16 + MINI_ART_SIZE / 2; // 38
  const fullCenterX = width / 2;
  const expandDeltaX = miniCenterX - fullCenterX;

  const fullArtTopY = effectiveTopInset + 63 + PLAYER_HEADER_CONTENT_GAP; // safeArea 6 + grabber 11 + gap + header 40 + art margin 6
  const fullArtCenterY = fullArtTopY + BIG_ART_SIZE / 2;
  const TARGET_DELTA_Y = effectiveTopInset + 37 - fullArtCenterY;

  const miniArtTopY = height - effectiveBottomBarHeight + 10;
  const miniArtCenterY = miniArtTopY + MINI_ART_SIZE / 2; // height - effectiveBottomBarHeight + 32
  const expandDeltaY = miniArtCenterY - fullArtCenterY;

  const fullTextTopY = fullArtTopY + BIG_ART_SIZE + 20;
  const fullTextCenterY = fullTextTopY + 27;
  const miniTextCenterY = height - effectiveBottomBarHeight + 32;
  const expandDeltaTextX = 72 - 30; // 42
  const expandDeltaTextY = miniTextCenterY - fullTextCenterY;

  const albumArtFlipStyle = useAnimatedStyle(() => {
    const rotateY = lyricsRotation.value;
    const queueProgress = Math.max(0, Math.min(1, queueTransition.value));
    const source = fullCoverLayout.value;
    const target = queueCoverLayout.value;
    const queueDeltaX = target.x + target.width / 2 - source.x - source.width / 2;
    const queueDeltaY = target.y + target.height / 2 - source.y - source.height / 2;

    const expandScale = interpolate(
      expandProgress.value,
      [0, 1],
      [miniScale, 1],
      Extrapolation.CLAMP,
    );
    const expandTranslateX = interpolate(
      expandProgress.value,
      [0, 1],
      [expandDeltaX, 0],
      Extrapolation.CLAMP,
    );
    const expandTranslateY = interpolate(
      expandProgress.value,
      [0, 1],
      [expandDeltaY, 0],
      Extrapolation.CLAMP,
    );

    const lyricsScale = interpolate(
      lyricsTransition.value,
      [0, 1],
      [1, TARGET_SCALE],
      Extrapolation.CLAMP,
    );
    const lyricsTranslateX = interpolate(
      lyricsTransition.value,
      [0, 1],
      [0, TARGET_DELTA_X],
      Extrapolation.CLAMP,
    );
    const lyricsTranslateY = interpolate(
      lyricsTransition.value,
      [0, 1],
      [0, TARGET_DELTA_Y],
      Extrapolation.CLAMP,
    );

    const swipeScale = interpolate(
      Math.abs(albumSwipeX.value),
      [0, width],
      [1, 0.92],
      Extrapolation.CLAMP,
    );
    const swipeOpacity = interpolate(
      Math.abs(albumSwipeX.value),
      [0, width * 0.75],
      [1, 0.75],
      Extrapolation.CLAMP,
    );
    const swipeTranslateX =
      albumSwipeX.value *
      interpolate(expandProgress.value, [0.9, 1], [0, 1], Extrapolation.CLAMP) *
      (1 - lyricsTransition.value);

    const scale =
      expandScale * lyricsScale * (expandProgress.value > 0.9 ? swipeScale : 1);
    const translateX = expandTranslateX + lyricsTranslateX + swipeTranslateX;
    const translateY = expandTranslateY + lyricsTranslateY;

    const dismissY =
      ((dismissDragY ? dismissDragY.value : 0) +
        interpolate(
          dismissProgress ? dismissProgress.value : 0,
          [0, 1],
          [0, effectiveBottomBarHeight + 20],
          Extrapolation.CLAMP,
        )) *
      (1 - expandProgress.value);
    const dismissOpacity = interpolate(
      dismissProgress ? dismissProgress.value : 0,
      [0, 0.7],
      [1, 0],
      Extrapolation.CLAMP,
    );

    const shadowOpacity =
      interpolate(expandProgress.value, [0, 1], [0, 0.5], Extrapolation.CLAMP) *
      interpolate(
        lyricsTransition.value,
        [0, 1],
        [1, 0.3],
        Extrapolation.CLAMP,
      );
    const shadowRadius =
      interpolate(expandProgress.value, [0, 1], [0, 15], Extrapolation.CLAMP) *
      interpolate(
        lyricsTransition.value,
        [0, 1],
        [1, 4 / 15],
        Extrapolation.CLAMP,
      );
    const elevation = interpolate(
      expandProgress.value,
      [0, 1],
      [0, 10],
      Extrapolation.CLAMP,
    );

    const expandOpacity = interpolate(
      expandProgress.value,
      [0, 0.005],
      [0, 1],
      Extrapolation.CLAMP,
    );

    return {
      opacity:
        expandOpacity *
        dismissOpacity *
        (expandProgress.value > 0.9 ? swipeOpacity : 1),
      shadowOpacity: shadowOpacity * (1 - queueProgress),
      shadowRadius,
      elevation,
      transform: [
        { translateX: translateX + queueDeltaX * queueProgress * expandProgress.value },
        { translateY: translateY + dismissY + queueDeltaY * queueProgress * expandProgress.value },
        { perspective: 1200 },
        { rotateY: `${rotateY}deg` },
        { scale: scale * (1 - queueProgress * (1 - target.width / source.width)) },
      ],
    };
  });

  const albumArtRadiusStyle = useAnimatedStyle(() => {
    const baseRadius = interpolate(
      expandProgress.value,
      [0, 1],
      [8 / miniScale, 12],
      Extrapolation.CLAMP,
    );
    const radius = interpolate(
      lyricsTransition.value,
      [0, 1],
      [baseRadius, 6 / TARGET_SCALE],
      Extrapolation.CLAMP,
    );
    return {
      // Radius is applied before scaling; retain an 8pt corner in the queue.
      borderRadius: radius + (8 * BIG_ART_SIZE / QUEUE_COVER_SIZE - radius) * Math.max(0, Math.min(1, queueTransition.value)),
    };
  });

  const albumArtSheenStyle = useAnimatedStyle(() => {
    const sheen = interpolate(
      lyricsRotation.value,
      [0, 90, 180, 270, 360],
      [0, 0.35, 0, 0.35, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity: sheen,
    };
  });

  const trackInfoAnimatedStyle = useAnimatedStyle(() => {
    const expandTranslateX = interpolate(
      expandProgress.value,
      [0, 1],
      [expandDeltaTextX, 0],
      Extrapolation.CLAMP,
    );
    const expandTranslateY = interpolate(
      expandProgress.value,
      [0, 1],
      [expandDeltaTextY, 0],
      Extrapolation.CLAMP,
    );
    const expandScale = interpolate(
      expandProgress.value,
      [0, 1],
      [15 / 24, 1],
      Extrapolation.CLAMP,
    );

    const lyricsTranslateY = interpolate(
      lyricsTransition.value,
      [0, 0.55],
      [0, -45],
      Extrapolation.CLAMP,
    );
    const lyricsOpacity = interpolate(
      lyricsTransition.value,
      [0, 0.38],
      [1, 0],
      Extrapolation.CLAMP,
    );
    const lyricsScale = interpolate(
      lyricsTransition.value,
      [0, 0.45],
      [1, 0.94],
      Extrapolation.CLAMP,
    );

    const dismissY =
      ((dismissDragY ? dismissDragY.value : 0) +
        interpolate(
          dismissProgress ? dismissProgress.value : 0,
          [0, 1],
          [0, effectiveBottomBarHeight + 20],
          Extrapolation.CLAMP,
        )) *
      (1 - expandProgress.value);
    const dismissOpacity = interpolate(
      dismissProgress ? dismissProgress.value : 0,
      [0, 0.7],
      [1, 0],
      Extrapolation.CLAMP,
    );

    const expandOpacity = interpolate(
      expandProgress.value,
      [0, 0.005],
      [0, 1],
      Extrapolation.CLAMP,
    );

    return {
      opacity: lyricsOpacity * expandOpacity * dismissOpacity * (1 - Math.max(0, Math.min(1, queueTransition.value))),
      transform: [
        { translateX: expandTranslateX },
        { translateY: expandTranslateY + lyricsTranslateY + dismissY },
        { scale: expandScale * lyricsScale },
      ],
      transformOrigin: 'left center',
    };
  });

  const trackInfoTextAnimatedStyle = useAnimatedStyle(() => {
    const translateX = interpolate(
      lyricsTransition.value,
      [0, 0.45],
      [0, 16],
      Extrapolation.CLAMP,
    );
    return {
      transform: [{ translateX }],
    };
  });

  const trackInfoHeartAnimatedStyle = useAnimatedStyle(() => {
    const scale =
      interpolate(
        expandProgress.value,
        [0.65, 1],
        [0.1, 1],
        Extrapolation.CLAMP,
      ) *
      interpolate(
        lyricsTransition.value,
        [0, 0.38],
        [1, 0.88],
        Extrapolation.CLAMP,
      );
    const opacity = interpolate(
      expandProgress.value,
      [0.65, 0.95],
      [0, 1],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ scale }],
    };
  });

  const lyricsViewAnimatedStyle = useAnimatedStyle(() => {
    return {
      opacity: lyricsTransition.value > 0.005 ? 1 : 0,
    };
  });

  const lyricsContentAnimatedStyle = useAnimatedStyle(() => {
    const translateY = interpolate(
      lyricsTransition.value,
      [0, 1],
      [140, 0],
      Extrapolation.CLAMP,
    );
    const opacity = interpolate(
      lyricsTransition.value,
      [0.08, 0.65, 1],
      [0, 0.85, 1],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateY }],
    };
  });

  const lyricsMiniTextAnimatedStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      lyricsTransition.value,
      [0.72, 0.98],
      [0, 1],
      Extrapolation.CLAMP,
    );
    const translateY = interpolate(
      lyricsTransition.value,
      [0.72, 0.98],
      [12, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateY }],
    };
  });

  const lyricsMiniHeartAnimatedStyle = useAnimatedStyle(() => {
    const opacity = interpolate(
      lyricsTransition.value,
      [0.72, 0.98],
      [0, 1],
      Extrapolation.CLAMP,
    );
    const translateY = interpolate(
      lyricsTransition.value,
      [0.72, 0.98],
      [12, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity,
      transform: [{ translateY }],
    };
  });

  const lyricsMiniHeaderAnimatedStyle = useAnimatedStyle(() => {
    return {
      opacity: lyricsTransition.value > 0.01 ? 1 : 0,
    };
  });

  const fallbackTrack = useMemo(
    () => ({
      title: 'Puuk',
      artist: translate('selectTrack'),
      coverArt: null,
    }),
    [translate],
  );

  const activeTrack = currentTrack || fallbackTrack;

  const getTrackDetails = (track) => {
    if (!track) return { displayTitle: '', displayArtist: '' };
    return {
      displayTitle: musicLabel(track.title, translate) || 'Puuk',
      displayArtist:
        Array.isArray(track.artists) && track.artists.length
          ? track.artists.map((artist) => artist.name).join(', ')
          : musicLabel(track.artist, translate) || translate('selectTrack'),
    };
  };

  const { displayTitle, displayArtist } = getTrackDetails(activeTrack);

  const handleMenuAction = useCallback(
    ({ nativeEvent }) => {
      try {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      } catch {}

      if (nativeEvent.event === 'share' && SHARE_LINKS_ENABLED) {
        presentShareEntity(activeTrack, 'track');
      } else if (nativeEvent.event === 'wave_trace') {
        Alert.alert(activeTrack.title || translate('whyThisTrack'), describeWaveTrace(activeTrack.wave_trace, translate));
      } else if (nativeEvent.event === 'dislike') {
        if (!dislikePending && onToggleDislike) {
          Promise.resolve(onToggleDislike(activeTrack)).catch(() => {
            Alert.alert(translate('saveChangesFailed'), translate('checkConnection'));
          });
        }
      } else if (nativeEvent.event === 'add_to_playlist') {
        if (onAddToPlaylist) onAddToPlaylist(activeTrack);
      } else if (nativeEvent.event === 'edit_track') {
        if (onEditTrack) onEditTrack(activeTrack);
      } else if (nativeEvent.event === 'wrong_recording' && activeTrack.audio_revision) {
        const trackId = getTrackId(activeTrack);
        authFetch(`/api/tracks/${encodeURIComponent(trackId)}/recording-review`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ revision: activeTrack.audio_revision }),
        }).then(async (response) => {
          if (!response.ok) throw new Error('Recording review unavailable');
          const { status } = await response.json();
          Alert.alert({
            queued: translate('reviewQueued'),
            running: translate('reviewRunning'),
            confirmed: translate('reviewConfirmed'),
            mismatch: translate('reviewMismatch'),
            changed: translate('reviewChanged'),
          }[status] || translate('reviewReferenceMissing'));
        }).catch(() => Alert.alert(translate('reviewSubmitFailed')));
      }
    },
    [activeTrack, onAddToPlaylist, onEditTrack, onToggleDislike, dislikePending, translate],
  );

  const menuActions = useMemo(
    () => [
      ...(SHARE_LINKS_ENABLED ? [{ id: 'share', title: translate('share'), image: Platform.select({ ios: 'square.and.arrow.up' }) }] : []),
      ...(currentTrack?.wave_trace ? [{
        id: 'wave_trace',
        title: translate('whyThisTrack'),
        image: Platform.select({ ios: 'info.circle' }),
      }] : []),
      ...(currentTrack?.audio_revision ? [{
        id: 'wrong_recording',
        title: translate('wrongVersion'),
        image: Platform.select({ ios: 'flag' }),
      }] : []),
      ...(onToggleDislike ? [{
        id: 'dislike',
        title: trackIsDisliked ? translate('removeDislike') : translate('dislike'),
        image: Platform.select({ ios: trackIsDisliked ? 'hand.thumbsdown.fill' : 'hand.thumbsdown' }),
        attributes: { disabled: dislikePending || getTrackId(currentTrack) === null },
      }] : []),
      {
        id: 'add_to_playlist',
        title: translate('addToPlaylist'),
        image: Platform.select({ ios: 'add-to-playlist', android: 'ic_menu_add' }),
      },
      ...(onEditTrack
        ? [
            {
              id: 'edit_track',
              title: translate('editTrack'),
              image: Platform.select({
                ios: 'pencil',
                android: 'ic_menu_edit',
              }),
            },
          ]
        : []),
    ],
    [onEditTrack, onToggleDislike, trackIsDisliked, dislikePending, currentTrack, translate],
  );

  return (
    <Animated.View
      style={[StyleSheet.absoluteFill, { zIndex: 1 }]}
      pointerEvents={isPlayerVisible ? 'auto' : 'none'}
    >
      <GestureHandlerRootView
        style={StyleSheet.absoluteFill}
        pointerEvents="box-none"
      >
        <View style={styles.container} pointerEvents="auto">
          <PlaybackProgressClock player={progressPlayer} currentTime={currentTime}
            duration={duration} isPlayerVisible={isPlayerVisible}
            isSlidingShared={isSlidingShared} slideProgressShared={slideProgressShared} />
          <AmbientBackground
            currentTrack={currentTrack}
            nextTrack={preparePanels ? effectiveNextTrack : null}
            color={coverAccentColor}
            nextColor={nextCoverColor}
            colorPending={coverColorPending}
            isPlaying={isPlaying}
            isPlayerVisible={isPlayerVisible}
            expandProgress={expandProgress}
          />

          <AppleLyricsView
            lyricsResult={lyricsResult}
            player={player}
            sourceAttemptId={currentPlayback?.sourceAttemptId ?? undefined}
            isLyricsView={isPlayerVisible && isLyricsView}
            currentTrack={activeTrack}
            currentTime={player || !isPlayerVisible ? 0 : currentTime}
            isPlayerVisible={showLyricsPanel}
            isQueueVisible={isQueueVisible}
            seekTo={seekTo}
            onToggleLike={onToggleLike}
            trackIsLiked={trackIsLiked}
            displayTitle={displayTitle}
            displayArtist={displayArtist}
            playbackRate={playbackRate}
            insets={insets}
            width={width}
            height={height}
            contentAnimatedStyle={lyricsModalContentAnimatedStyle}
            lyricsTransition={lyricsTransition}
            lyricsViewAnimatedStyle={lyricsViewAnimatedStyle}
            lyricsMiniHeaderAnimatedStyle={lyricsMiniHeaderAnimatedStyle}
            lyricsMiniTextAnimatedStyle={lyricsMiniTextAnimatedStyle}
            lyricsMiniHeartAnimatedStyle={lyricsMiniHeartAnimatedStyle}
            lyricsContentAnimatedStyle={lyricsContentAnimatedStyle}
            onCloseLyrics={closeLyrics}
            lyricsHeaderSwipeGesture={lyricsHeaderSwipeGesture}
            onClose={handleClose}
            onExitCompactMode={handleExitCompactMode}
            isEffectivelyCompact={isEffectivelyCompact}
            onLyricsCompactChange={setIsLyricsCompact}
            onRegisterResetTimer={handleRegisterResetTimer}
            isControlsInteractionActive={isSpeedControlOpen}
          />

          <Animated.View
            style={[
              styles.safeArea,
              {
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                paddingTop: effectiveTopInset + 6,
                paddingBottom: 0,
                width: width,
                height: height,
                zIndex: 20,
              },
            ]}
            pointerEvents={isPlayerVisible ? 'box-none' : 'none'}
          >
            {/* Middle container: Cover art & info when NOT in lyrics view, or queue view */}
            <View
              style={{ flex: 1, width: '100%', justifyContent: 'flex-start' }}
              pointerEvents={isLyricsView ? 'box-none' : 'auto'}
            >
              <Animated.View
                style={[
                  playerAnimatedStyle,
                  { width: '100%', alignItems: 'center', flex: 1 },
                ]}
                pointerEvents={isLyricsView || isQueueVisible ? 'none' : 'auto'}
                accessibilityElementsHidden={isLyricsView || isQueueVisible}
                importantForAccessibility={isLyricsView || isQueueVisible ? 'no-hide-descendants' : 'auto'}
              >
                <GestureDetector gesture={mainSwipeGesture}>
                  <Animated.View
                    style={{
                      width: '100%',
                      flex: 1,
                      alignItems: 'center',
                      backgroundColor: 'transparent',
                    }}
                  >
                    {/* Top Grabber / Pull Trigger & Sub-header */}
                    <Animated.View
                      style={[{ width: '100%' }, topGrabberAnimatedStyle, playerHeaderQueueStyle]}
                    >
                      <PlayerHeader
                        styles={styles}
                        handleClose={handleClose}
                        displayTitle={displayTitle}
                        handleMenuAction={handleMenuAction}
                        menuActions={menuActions}
                        reverbControl={reverbControl}
                        playbackRate={playbackRate}
                        playbackTrackId={getTrackId(activeTrack)}
                        onPlaybackRateChange={onPlaybackRateChange}
                        onSpeedControlVisibilityChange={setIsSpeedControlOpen}
                      />
                    </Animated.View>

                    <GestureDetector gesture={albumHorizontalGesture}>
                      <Animated.View
                        onLayout={(event) => { fullCoverLayout.value = event.nativeEvent.layout; }}
                        style={[
                          styles.artContainer,
                          albumArtFlipStyle,
                        ]}
                        accessibilityRole="image"
                        accessibilityLabel={
                          displayTitle
                            ? translate('albumCoverDescription', { title: displayTitle, artist: displayArtist })
                            : translate('albumCover')
                        }
                        accessibilityHint={translate('playerSwipeHint')}
                      >
                        <Animated.View
                          style={[
                            {
                              width: '100%',
                              height: '100%',
                              overflow: 'hidden',
                            },
                            albumArtRadiusStyle,
                          ]}
                        >
                          <CoverImage
                            source={activeTrack?.coverArt}
                            style={playerCoverStyle}
                          />
                          <Animated.View
                            style={[
                              StyleSheet.absoluteFill,
                              { backgroundColor: '#000' },
                              albumArtSheenStyle,
                            ]}
                            pointerEvents="none"
                          />
                        </Animated.View>
                      </Animated.View>
                    </GestureDetector>

                    <Animated.View
                      style={[
                        styles.trackInfoContainer,
                        trackInfoAnimatedStyle,
                      ]}
                    >
                      <View style={styles.titleRow}>
                        <Animated.View
                          style={[
                            styles.textContainer,
                            trackInfoTextAnimatedStyle,
                          ]}
                        >
                          <Text style={styles.titleText} numberOfLines={1}>
                            {displayTitle}
                          </Text>
                          <PlayerArtistLine playbackRate={playbackRate}>
                            <ArtistSelector
                              entity={activeTrack}
                              identity={getTrackId(currentTrack)}
                              display={displayArtist}
                              onSelect={onArtistPress}
                              onAlbumSelect={onAlbumPress}
                              disabled={isEffectivelyCompact}
                              triggerTestID="player-artist-button"
                              controlStyle={styles.artistButton}
                              textStyle={styles.artistText}
                              numberOfLines={1}
                            />
                          </PlayerArtistLine>
                        </Animated.View>
                        <Animated.View style={trackInfoHeartAnimatedStyle}>
                          <TouchableOpacity
                            onPress={() => onToggleLike?.()}
                            accessibilityRole="button"
                            accessibilityLabel={translate(trackIsLiked ? 'removeFromFavorites' : 'addToFavorites')}
                            accessibilityState={{ selected: trackIsLiked }}
                            hitSlop={{
                              top: 15,
                              bottom: 15,
                              left: 15,
                              right: 15,
                            }}
                            style={styles.heartBtn}
                          >
                            <Ionicons
                              name={trackIsLiked ? 'heart' : 'heart-outline'}
                              size={28}
                              color={trackIsLiked ? '#ff2d55' : '#e5e5ea'}
                            />
                          </TouchableOpacity>
                        </Animated.View>
                      </View>
                    </Animated.View>

                    {/* Spacer view covering the entire empty space between trackInfo and progress bar */}
                    <View
                      style={{
                        flex: 1,
                        width: '100%',
                        backgroundColor: 'transparent',
                      }}
                    />
                  </Animated.View>
                </GestureDetector>
              </Animated.View>

              <QueuePanel
                onCoverLayout={handleQueueCoverLayout}
                queueAnimatedStyle={queueAnimatedStyle}
                isQueueVisible={isQueueVisible}
                queueHeaderSwipeGesture={queueHeaderSwipeGesture}
                upNextQueue={upNextQueue}
                playTrack={playTrack}
                currentTrack={activeTrack}
                onArtistPress={onArtistPress}
                onAlbumPress={onAlbumPress}
                onCloseQueue={closeQueue}
                onClose={handleClose}
                menuActions={menuActions}
                handleMenuAction={handleMenuAction}
                controls={queueControls}
                playbackRate={playbackRate}
              />
            </View>

            {/* Bottom controls container */}
            <Animated.View
              layout={controlsLayoutTransition}
              style={[{ width: '100%' }, playerControlsAnimatedStyle]}
            >
              {isPlayerVisible && genreContinuation && onContinueGenreMix && (
                <TouchableOpacity
                  style={genreContinuationStyles.button}
                  accessibilityRole="button"
                  accessibilityLabel={translate('genreMixContinue', { name: continuationName })}
                  onPress={() => onContinueGenreMix(genreContinuation.offerId)}
                >
                  <Ionicons name="play-circle" size={19} color="#FFF" />
                  <Text numberOfLines={1} style={genreContinuationStyles.label}>{translate('genreMixContinue', { name: continuationName })}</Text>
                </TouchableOpacity>
              )}
              {isPlayerVisible && genreError?.retryable && onRetryGenreMix && (
                <TouchableOpacity style={genreContinuationStyles.button} accessibilityRole="button"
                  accessibilityLabel={translate('genreMixRetry')} onPress={onRetryGenreMix}>
                  <Ionicons name="refresh" size={19} color="#FFF" />
                  <Text numberOfLines={1} style={genreContinuationStyles.label}>{translate('genreMixUnavailable')} · {translate('genreMixRetry')}</Text>
                </TouchableOpacity>
              )}
              <PlayerControls
                player={isPlayerVisible ? progressPlayer : null}
                styles={styles}
                isEffectivelyCompact={isEffectivelyCompact}
                isPlaying={
                  currentPlayback?.intent === 'pause' && currentPlayback.status === 'paused'
                    ? false
                    : isPlaying || (currentPlayback?.intent === 'play' &&
                      ['starting', 'playing', 'stalled', 'recovering'].includes(currentPlayback.status))
                }
                isLoading={isPlayerVisible && isLoading}
                currentTime={Math.floor(currentTime || 0)}
                duration={duration}
                togglePlayPause={togglePlayPause}
                fetchNextTrack={fetchNextTrack}
                playPreviousTrack={playPreviousTrack}
                seekTo={seekTo}
                isLyricsView={isLyricsView}
                hasLyrics={hasLyrics || isLyricsView}
                isQueueVisible={isQueueVisible}
                isSlidingShared={isSlidingShared}
                sliderWidthShared={sliderWidthShared}
                slideProgressShared={slideProgressShared}
                durationShared={durationShared}
                bottomSwipeGesture={bottomSwipeGesture}
                exitCompactMode={triggerExitCompactMode}
                triggerExitCompactMode={triggerExitCompactMode}
                onToggleQueue={toggleQueue}
                onToggleLyrics={handleToggleLyrics}
                onUserInteraction={handleUserInteraction}
                accentColor={coverAccentColor || propAccentColor || '#FFDAB9'}
              />
              <GestureDetector gesture={footerSwipeGesture}>
                <View
                  style={{
                    width: '100%',
                    height: (insets?.bottom || 34) + 12,
                    backgroundColor: 'transparent',
                  }}
                />
              </GestureDetector>
            </Animated.View>
          </Animated.View>
        </View>
      </GestureHandlerRootView>
    </Animated.View>
  );
};

const genreContinuationStyles = StyleSheet.create({
  button: { minHeight: 40, marginHorizontal: 22, marginBottom: 8, paddingHorizontal: 14, borderRadius: 20, backgroundColor: 'rgba(255,255,255,.16)', borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,.28)', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8 },
  label: { color: '#FFF', fontSize: 13, fontWeight: '600', flexShrink: 1 },
});

export default React.memo(FullPlayerModal);
