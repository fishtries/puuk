import { useSwipeAction } from './hooks/useSwipeAction';
import { useTranslation } from './shared/localization/useLanguage';
import React, {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
} from 'react';
import { StatusBar } from 'expo-status-bar';
import {
  View,
  Text,
  Dimensions,
  StyleSheet,
  ActivityIndicator,
  Alert,
  AppState,
  Pressable,
  DeviceEventEmitter,
} from 'react-native';
import {
  SafeAreaProvider,
  useSafeAreaInsets,
  initialWindowMetrics,
} from 'react-native-safe-area-context';
import {
  NavigationContainer,
  useNavigationContainerRef,
} from '@react-navigation/native';
import * as Haptics from 'expo-haptics';
import Animated, {
  useSharedValue,
  useAnimatedStyle,
  withSpring,
  withTiming,
  runOnJS,
  interpolate,
  Extrapolation,
  Easing,
} from 'react-native-reanimated';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
} from 'react-native-gesture-handler';

import FullPlayerModal from './components/FullPlayerModal';
import MiniPlayerBar from './components/fullplayer/MiniPlayerBar';
import { getMiniPlayerHeight } from './components/fullplayer/playerStyles';
import { PLAYER_BACKGROUND_COLOR } from './components/fullplayer/playerBackground';
import GlowTrackBoundary from './components/fullplayer/GlowTrackBoundary';
import AppAuthGate from './features/auth/AppAuthGate';
import AddToPlaylistModal from './features/playlists/AddToPlaylistModal';
import TrackContextMenuModal from './shared/components/TrackContextMenuModal';
import { PlaybackLoadingContext, TrackCardContext } from './shared/components/TrackCard';
import { TrackMenuContext } from './shared/components/TrackRowMenu';
import { applyEqualizer } from './features/equalizer/equalizer';
import RootNavigator from './navigation/RootNavigator';
import { markTabTrace, startTabTrace, startTracedService } from './shared/diagnostics/tabTrace';
import usePlayerController from './hooks/usePlayerController';
import useTracksPagination from './features/catalog/hooks/useTracksPagination';
import {
  restoreLocalSession,
  verifySession,
  logout,
  addAuthListener,
  addSessionListener,
  getAuthSessionGeneration,
  getCachedUser,
  SERVER_URL,
  setServerUrl,
  isNetworkError,
} from './shared/api/api';
import { syncStateManager } from './shared/sync/syncState';
import { retryPendingLogouts } from './shared/api/sessionRevocation';
import { getCacheDirectory } from './shared/api/apiCache';
import { prepareSearchHistory } from './features/search/historyStorage';
import { reportLogout } from './features/auth/logoutNotice';
import {
  loadSettings,
  getSettings,
  addSettingsListener,
} from './shared/storage/settings';
import { getTrackId, areTrackIdsEqual } from './shared/domain/trackAdapter';
import defaultAudioCache from './utils/audioCache';
import {
  getOfflineSession, isOfflineSessionCurrent, LAST_PLAYED_COLLECTION, readCollection, saveCollection,
  subscribeOfflineIndex,
} from './offline';
import { startLyricsSync } from './offline/lyrics';
import { finishBackgroundDownloadRestore, startBackgroundDownloads } from './offline/downloads/runtime';
import { startCollectionSync } from './offline/collections/runtime';
import { prepareCachePromotion } from './offline/promoteCache';
import { startOfflineArtwork } from './offline/artwork';
import { createWaveJobOrder, startOfflineWave } from './offline/wave';
import { saveRatingWithFeedback } from './features/downloads/ratingFeedback';
import useSavedCreditsSync from './hooks/useSavedCreditsSync';
import { getGenreCatalog } from './shared/api/genreMixes';
import { getCurrentNetworkPolicy, subscribeNetworkPolicy } from './utils/networkPolicy';

const { width, height } = Dimensions.get('window');

function AppContent() {
  const translate = useTranslation();
  const insets = useSafeAreaInsets();
  const [trackToAdd, setTrackToAdd] = useState(null);
  const [trackToManage, setTrackToManage] = useState(null);
  const [queueNotice, setQueueNotice] = useState(null);
  const activeNotice = useRef(null);
  useEffect(() => {
    if (!queueNotice) return;
    const timer = setTimeout(() => {
      if (activeNotice.current === queueNotice) {
        activeNotice.current = null;
        setQueueNotice(null);
      }
    }, 5000);
    return () => clearTimeout(timer);
  }, [queueNotice]);
  const [currentUser, setCurrentUser] = useState(null);
  const [isAuthChecking, setIsAuthChecking] = useState(true);
  const [restoreError, setRestoreError] = useState(null);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [accentColor, setAccentColor] = useState(
    () => getSettings().accentColor || '#FFDAB9',
  );

  useEffect(() => {
    const unsub = addSettingsListener((s) => {
      if (s.accentColor) setAccentColor(s.accentColor);
    });
    return unsub;
  }, []);

  const navigationRef = useNavigationContainerRef();

  const setTracksRef = useRef();
  const setTracksWrapper = useCallback((updater) => {
    if (setTracksRef.current) setTracksRef.current(updater);
  }, []);

  const {
    player,
    status,
    reverbControl,
    playbackRate,
    changePlaybackRate,
    currentTrack,
    setCurrentTrack,
    isPlaying,
    isLoading: isLoadingQueue,
    isBufferingTrack,
    isStartingPlayback,
    isPlayerVisible,
    setIsPlayerVisible,
    playerExpandToken,
    requestExpandPlayer,
    upNextQueue,
    queueControls,
    history,
    previousTrack: controllerPrevTrack,
    nextTrack: controllerNextTrack,
    playPreviousTrack,
    fetchNextTrack,
    togglePlayPause,
    playTrack,
    playTrackList,
    handleToggleLike,
    playerIsLiked,
    getRowLike,
    favoriteIds,
    handleToggleDislike,
    dislikeIds,
    dislikePending,
    startWave,
    startGenreMix,
    activeGenreScope,
    continueGenreMix,
    retryGenreMix,
    genreContinuation,
    genreError,
    restoreSavedWave,
    dismissPlayer,
    seekTo,
    currentPlayback,
  } = usePlayerController({ setTracks: setTracksWrapper });

  const [genreCatalog, setGenreCatalog] = useState(null);
  const [genreCatalogLoading, setGenreCatalogLoading] = useState(false);
  const [genreCatalogError, setGenreCatalogError] = useState(false);
  const [genreOffline, setGenreOffline] = useState(getCurrentNetworkPolicy()?.isConnected === false);
  const [genreCatalogRetry, setGenreCatalogRetry] = useState(0);
  const [genreAuthGeneration, setGenreAuthGeneration] = useState(getAuthSessionGeneration());
  const genreCatalogOwnerRef = useRef(null);

  useEffect(() => subscribeNetworkPolicy((policy) => {
    setGenreOffline(policy?.isConnected === false);
  }), []);

  useEffect(() => addSessionListener(() => setGenreAuthGeneration(getAuthSessionGeneration())), []);

  useEffect(() => subscribeOfflineIndex((event) => {
    if (getCurrentNetworkPolicy()?.isConnected !== false || !isOfflineSessionCurrent(event?.session)) return;
    if (['download-excluded', 'download-restored', 'published', 'missing', 'cache-cleared'].includes(event.type))
      setGenreCatalogRetry((value) => value + 1);
  }), []);

  useEffect(() => {
    if (!currentUser) {
      genreCatalogOwnerRef.current = null;
      setGenreCatalog(null);
      setGenreCatalogLoading(false);
      setGenreCatalogError(false);
      return undefined;
    }
    const controller = new AbortController();
    let active = true;
    const ownerKey = `${SERVER_URL}:${currentUser.id}`;
    if (genreCatalogOwnerRef.current !== ownerKey) {
      genreCatalogOwnerRef.current = ownerKey;
      setGenreCatalog(null);
    }
    const offline = getCurrentNetworkPolicy()?.isConnected === false;
    setGenreOffline(offline);
    setGenreCatalogLoading(true);
    setGenreCatalogError(false);
    const offlineSession = getOfflineSession();
    const verifiedOfflineOwner = offlineSession && isOfflineSessionCurrent(offlineSession)
      && String(offlineSession.owner?.userId) === String(currentUser.id)
      && offlineSession.owner?.origin === SERVER_URL;
    const request = offline && !verifiedOfflineOwner
      ? Promise.reject(new Error('No verified offline genre owner'))
      : getGenreCatalog({ offline, session: verifiedOfflineOwner ? offlineSession : null, signal: controller.signal });
    request
      .then((catalog) => { if (active) setGenreCatalog(catalog); })
      .catch((error) => {
        if (active && error?.name !== 'AbortError') setGenreCatalogError(true);
      })
      .finally(() => { if (active) setGenreCatalogLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [currentUser?.id, genreOffline, genreCatalogRetry, genreAuthGeneration]);

  const retryGenreCatalog = useCallback(() => setGenreCatalogRetry((value) => value + 1), []);

  const handlePlayGenre = useCallback(async (scope) => {
    if (activeGenreScope?.id === scope.id && activeGenreScope.kind === scope.kind) {
      return togglePlayPause();
    }
    const started = await startGenreMix(scope);
    if (!started) {
      Alert.alert(translate('genreMixUnavailable'));
    }
    return started;
  }, [activeGenreScope, startGenreMix, togglePlayPause, translate]);
  const handleContinueGenre = useCallback(async (offerId) => {
    const continued = await continueGenreMix(offerId);
    if (!continued) Alert.alert(translate('genreMixUnavailable'));
  }, [continueGenreMix, translate]);
  const handleRetryGenre = useCallback(async () => {
    const retried = await retryGenreMix();
    if (!retried) Alert.alert(translate('genreMixUnavailable'));
  }, [retryGenreMix, translate]);

  const {
    tracks,
    setTracks,
    hasMoreTracks,
    isLoadingMoreTracks,
    loadMoreTracks,
    refreshTracks,
  } = useTracksPagination({
    currentUser,
    currentTrack,
    setCurrentTrack,
    serverUrl: SERVER_URL,
  });

  setTracksRef.current = setTracks;

  useEffect(() => {
    const subUpdated = DeviceEventEmitter.addListener(
      'PUUK_TRACK_UPDATED',
      (updated) => {
        if (getTrackId(updated) === null) return;
        setTracks((prev) =>
          prev.map((t) =>
            areTrackIdsEqual(t, updated) ? { ...t, ...updated } : t,
          ),
        );
        if (areTrackIdsEqual(currentTrack, updated)) {
          setCurrentTrack((prev) => (prev ? { ...prev, ...updated } : prev));
        }
      },
    );
    const subDeleted = DeviceEventEmitter.addListener(
      'PUUK_TRACK_DELETED',
      (payload) => {
        const deletedId = getTrackId(payload);
        if (deletedId === null) return;
        setTracks((prev) =>
          prev.filter((t) => !areTrackIdsEqual(t, deletedId)),
        );
      },
    );
    return () => {
      subUpdated.remove();
      subDeleted.remove();
    };
  }, [currentTrack, setCurrentTrack, setTracks]);

  useSavedCreditsSync(currentTrack, currentUser);

  const activeTrack = currentTrack;
  const displayTitle = activeTrack?.title || 'Puuk';

  const nextTrack = useMemo(() => {
    if (controllerNextTrack) return controllerNextTrack;
    if (!activeTrack || !tracks || tracks.length === 0) return null;
    const idx = tracks.findIndex((t) => areTrackIdsEqual(t, activeTrack));
    if (idx >= 0 && idx < tracks.length - 1) return tracks[idx + 1];
    return null;
  }, [controllerNextTrack, activeTrack, tracks]);

  const previousTrack = useMemo(() => {
    if (controllerPrevTrack) return controllerPrevTrack;
    if (!activeTrack || !tracks || tracks.length === 0) return null;
    const idx = tracks.findIndex((t) => areTrackIdsEqual(t, activeTrack));
    if (idx > 0) return tracks[idx - 1];
    return null;
  }, [controllerPrevTrack, activeTrack, tracks]);

  const trackWidth = width - 100;
  const slideDistance = trackWidth + 24;

  const trackSwipeX = useSharedValue(0);
  const isSwipingTrack = useSharedValue(false);
  const hasPrevTrack = Boolean(previousTrack);
  const hasNextTrack = Boolean(nextTrack);

  useLayoutEffect(() => {
    trackSwipeX.value = 0;
  }, [activeTrack?.id]);

  // Геометрия подложки плеера и карточки главных экранов
  const bottomBarHeight = getMiniPlayerHeight(insets.bottom);
  const cardTravel = height;

  // Reanimated shared progress (0 = свернуто, мини-плеер внизу; 1 = раскрыт плеер на весь экран)
  const expandProgress = useSharedValue(0);

  // Reanimated состояние закрытия мини-плеера насовсем (0 = активен, 1 = скрыт/выгружен)
  const dismissDragY = useSharedValue(0);
  const dismissProgress = useSharedValue(currentTrack ? 0 : 1);

  const selectedTrackId = getTrackId(currentTrack);
  useLayoutEffect(() => {
    if (selectedTrackId !== null) {
      dismissProgress.value = 0;
    } else {
      dismissProgress.value = withTiming(1, {
        duration: 250,
        easing: Easing.bezier(0.25, 1, 0.5, 1),
      });
    }
  }, [selectedTrackId, dismissProgress]);

  const gestureExpandTarget = useRef(null);
  const lastPlayerExpandToken = useRef(playerExpandToken);

  const handleClose = useCallback((fromGesture) => {
    gestureExpandTarget.current = fromGesture === true ? false : null;
    setIsPlayerVisible(false);
  }, [setIsPlayerVisible]);

  const handleRetrySync = useCallback(() => syncStateManager.retryFailed(), []);

  const handleExpand = useCallback((fromGesture) => {
    gestureExpandTarget.current = fromGesture === true ? true : null;
    setIsPlayerVisible(true);
  }, [setIsPlayerVisible]);

  // Синхронизация состояния плеера с анимацией карточки
  useEffect(() => {
    const gestureAlreadyAnimating = gestureExpandTarget.current === isPlayerVisible;
    gestureExpandTarget.current = null;
    const openRequested = lastPlayerExpandToken.current !== playerExpandToken;
    lastPlayerExpandToken.current = playerExpandToken;
    if (gestureAlreadyAnimating && !openRequested) return;

    if (isPlayerVisible) {
      expandProgress.value = withSpring(1, {
        damping: 28,
        stiffness: 220,
        mass: 0.8,
      });
    } else {
      expandProgress.value = withTiming(0, {
        duration: 260,
        easing: Easing.bezier(0.25, 1, 0.5, 1),
      });
    }
  }, [expandProgress, isPlayerVisible, playerExpandToken]);

  const cardExpansionStyle = useAnimatedStyle(() => {
    const translateY = interpolate(
      expandProgress.value,
      [0, 1],
      [0, -cardTravel],
      Extrapolation.CLAMP,
    );
    return { transform: [{ translateY }] };
  });

  // Only a mini-player dismissal changes the card's layout and corners.
  const cardDismissalStyle = useAnimatedStyle(() => {
    const dragProg = Math.min(
      1,
      Math.max(0, dismissDragY.value / bottomBarHeight),
    );
    const effectiveDismiss = Math.min(
      1,
      Math.max(dismissProgress.value, dragProg),
    );
    const bottom = interpolate(
      effectiveDismiss,
      [0, 1],
      [bottomBarHeight, 0],
      Extrapolation.CLAMP,
    );
    const borderRadius = interpolate(
      effectiveDismiss,
      [0, 1],
      [32, 0],
      Extrapolation.CLAMP,
    );
    return {
      bottom,
      borderBottomLeftRadius: borderRadius,
      borderBottomRightRadius: borderRadius,
    };
  });

  // Анимация затухания светящейся границы при раскрытии плеера или скрытии мини-плеера
  const glowBoundaryAnimatedStyle = useAnimatedStyle(() => {
    const dragProg = Math.min(
      1,
      Math.max(0, dismissDragY.value / bottomBarHeight),
    );
    const effectiveDismiss = Math.min(
      1,
      Math.max(dismissProgress.value, dragProg),
    );
    const dismissOpacity = interpolate(
      effectiveDismiss,
      [0, 0.3],
      [1, 0],
      Extrapolation.CLAMP,
    );
    const expandOpacity = interpolate(
      expandProgress.value,
      [0, 0.15],
      [1, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity: dismissOpacity * expandOpacity,
    };
  });

  // Анимация мини-плеера: смещение вниз за жестом и уход за нижний край при закрытии
  const miniPlayerAnimatedStyle = useAnimatedStyle(() => {
    const dismissTranslateY = interpolate(
      dismissProgress.value,
      [0, 1],
      [0, bottomBarHeight + 20],
      Extrapolation.CLAMP,
    );
    const opacity = interpolate(
      dismissProgress.value,
      [0, 0.7],
      [1, 0],
      Extrapolation.CLAMP,
    );
    return {
      transform: [{ translateY: dismissTranslateY + dismissDragY.value }],
      opacity,
    };
  });

  const triggerDismissHaptic = useCallback(() => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
  }, []);

  const handleDismiss = useCallback(() => {
    triggerDismissHaptic();
    dismissPlayer();
  }, [triggerDismissHaptic, dismissPlayer]);

  const handleSwipeNextComplete = useSwipeAction(() => {
    isSwipingTrack.value = false;
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch {}
    if (upNextQueue.length > 0) {
      fetchNextTrack();
    } else if (nextTrack) {
      playTrack(nextTrack);
    }
  });

  const handleSwipePrevComplete = useSwipeAction(() => {
    isSwipingTrack.value = false;
    try {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    } catch {}
    if (history && history.length > 0) {
      playPreviousTrack({ force: true });
    } else if (previousTrack) {
      playTrack(previousTrack);
    }
  });

  // Жесты мини-плеера: вертикальный управляет раскрытием, горизонтальный анимирует смену трека
  const miniPlayerSwipeGesture = useMemo(() => {
    const verticalGesture = Gesture.Pan()
      .activeOffsetY([-8, 8])
      .failOffsetX([-20, 20])
      .onUpdate((event) => {
        'worklet';
        if (event.translationY < 0) {
          dismissDragY.value = 0;
          const prog = Math.min(
            1,
            Math.max(0, -event.translationY / (height * 0.75)),
          );
          expandProgress.value = prog;
        } else {
          expandProgress.value = 0;
          dismissDragY.value = Math.max(0, event.translationY);
        }
      })
      .onEnd((event) => {
        'worklet';
        if (event.translationY < -35 || event.velocityY < -200) {
          dismissDragY.value = 0;
          expandProgress.value = withSpring(1, {
            damping: 28,
            stiffness: 220,
            mass: 0.8,
          });
          runOnJS(handleExpand)(true);
        } else if (event.translationY > 40 || event.velocityY > 200) {
          dismissDragY.value = 0;
          dismissProgress.value = withTiming(1, {
            duration: 250,
            easing: Easing.bezier(0.25, 1, 0.5, 1),
          });
          runOnJS(handleDismiss)();
        } else {
          expandProgress.value = withTiming(0, {
            duration: 250,
            easing: Easing.bezier(0.25, 1, 0.5, 1),
          });
          dismissDragY.value = withSpring(0, {
            damping: 24,
            stiffness: 240,
          });
        }
      })
      .onFinalize((_event, success) => {
        'worklet';
        if (success) return;
        // A cancelled opening must not leave a partial expansion hiding the
        // mini-player while React still considers the full player closed.
        expandProgress.value = withTiming(0, { duration: 250 });
        dismissDragY.value = withSpring(0, { damping: 24, stiffness: 240 });
      });

    const horizontalGesture = Gesture.Pan()
      .activeOffsetX([-12, 12])
      .failOffsetY([-20, 20])
      .onStart(() => {
        'worklet';
        isSwipingTrack.value = true;
      })
      .onUpdate((event) => {
        'worklet';
        const dx = event.translationX;
        if (dx > 0 && !hasPrevTrack) {
          trackSwipeX.value = dx * 0.25;
        } else if (dx < 0 && !hasNextTrack) {
          trackSwipeX.value = dx * 0.25;
        } else {
          trackSwipeX.value = dx;
        }
      })
      .onEnd((event) => {
        'worklet';
        const dx = event.translationX;
        const vx = event.velocityX;
        const threshold = slideDistance * 0.35;

        if ((dx < -threshold || vx < -350) && hasNextTrack) {
          trackSwipeX.value = withTiming(
            -slideDistance,
            { duration: 200, easing: Easing.bezier(0.25, 1, 0.5, 1) },
            (finished) => {
              'worklet';
              if (finished) {
                runOnJS(handleSwipeNextComplete)();
              }
            },
          );
        } else if ((dx > threshold || vx > 350) && hasPrevTrack) {
          trackSwipeX.value = withTiming(
            slideDistance,
            { duration: 200, easing: Easing.bezier(0.25, 1, 0.5, 1) },
            (finished) => {
              'worklet';
              if (finished) {
                runOnJS(handleSwipePrevComplete)();
              }
            },
          );
        } else {
          trackSwipeX.value = withSpring(
            0,
            { damping: 24, stiffness: 240 },
            (finished) => {
              'worklet';
              if (finished) {
                isSwipingTrack.value = false;
              }
            },
          );
        }
      });

    return Gesture.Race(verticalGesture, horizontalGesture);
  }, [
    height,
    slideDistance,
    hasPrevTrack,
    hasNextTrack,
    handleExpand,
    handleDismiss,
    handleSwipeNextComplete,
    handleSwipePrevComplete,
  ]);

  const handleMiniPlayPause = useCallback(() => {
    if (!currentTrack) {
      if (tracks.length > 0) {
        playTrack(tracks[0]);
      } else {
        startWave();
      }
    } else {
      togglePlayPause();
    }
  }, [currentTrack, tracks, playTrack, startWave, togglePlayPause]);

  const openSettings = useCallback(() => {
    navigationRef.navigate('Settings');
  }, [navigationRef]);

  const handleLoginSuccess = useCallback(() => {
    const user = getCachedUser();
    if (user) {
      setRestoreError(null);
      setCurrentUser(user);
    }
  }, []);

  const handleCloseManageModal = useCallback(() => {
    setTrackToManage(null);
  }, []);

  const handleCloseAddModal = useCallback(() => {
    setTrackToAdd(null);
  }, []);

  const handleSeekTo = useCallback(
    (pos) => {
      seekTo(pos);
    },
    [seekTo],
  );

  const handleAddToPlaylist = useCallback(
    (track) => {
      setTrackToAdd(track || activeTrack);
    },
    [activeTrack],
  );

  const handleEditTrack = useCallback(
    (track) => {
      navigationRef.navigate('TrackEdit', { track: track || activeTrack });
    },
    [activeTrack, navigationRef],
  );

  const handleArtistPress = useCallback(
    (artistId) => {
      if (!artistId) return;
      setIsPlayerVisible(false);
      navigationRef.navigate('ArtistDetail', { artistId });
    },
    [setIsPlayerVisible, navigationRef],
  );

  const handleToggleActiveLike = useCallback(() => {
    handleToggleLike(activeTrack, playerIsLiked);
  }, [handleToggleLike, activeTrack, playerIsLiked]);

  const handleAlbumPress = useCallback(
    (albumId) => {
      if (!albumId) return;
      setIsPlayerVisible(false);
      navigationRef.navigate('Album', { albumId });
    },
    [setIsPlayerVisible, navigationRef],
  );

  const hasCurrentTrack = Boolean(currentTrack);
  const enqueueTrack = queueControls.enqueue;
  const undoEnqueue = queueControls.undoEnqueue;
  const showUndo = useCallback((key, undo) => {
    const notice = { key, undo, generation: getAuthSessionGeneration() };
    activeNotice.current = notice;
    setQueueNotice(notice);
  }, []);
  const toggleRowFavorite = useCallback(async (track, liked) => {
    const session = getOfflineSession();
    const previousRating = dislikeIds.has(String(getTrackId(track))) ? 'dislike' : liked ? 'like' : 'neutral';
    if (await handleToggleLike(track, liked) && isOfflineSessionCurrent(session)) {
      showUndo(liked ? 'favoriteRemoved' : 'favoriteAdded', () =>
        saveRatingWithFeedback(session, track, previousRating));
    }
  }, [handleToggleLike, dislikeIds, showUndo]);
  const playNextFromTrackMenu = useCallback(
    (track) => {
      if (!hasCurrentTrack) {
        playTrack(track);
        return;
      }
      const key = enqueueTrack(track, 'next');
      if (key) showUndo('playingNext', () => undoEnqueue(key));
    },
    [hasCurrentTrack, playTrack, enqueueTrack, undoEnqueue, showUndo],
  );

  const moodRatings = useMemo(() => ({
    favorites: favoriteIds, dislikes: dislikeIds,
  }), [favoriteIds, dislikeIds]);
  const trackCardState = useMemo(() => ({
    currentTrack, isPlaying, accentColor, togglePlayPause, toggleLike: toggleRowFavorite, getLiked: getRowLike, showUndo,
  }), [currentTrack, isPlaying, accentColor, togglePlayPause, toggleRowFavorite, getRowLike, showUndo]);

  const trackMenuHandlers = useMemo(
    () => ({
      onOpenFallback: setTrackToManage,
      onAddToPlaylist: setTrackToAdd,
      onEditTrack: handleEditTrack,
      onArtistPress: handleArtistPress,
      onAlbumPress: handleAlbumPress,
      onPlayNext: playNextFromTrackMenu,
    }),
    [handleEditTrack, handleArtistPress, handleAlbumPress, playNextFromTrackMenu],
  );

  const runBackgroundSessionCheck = useCallback(async () => {
    syncStateManager.startOperation('auth', {
      retryFn: () => runBackgroundSessionCheck(),
    });
    try {
      const res = await verifySession();
      if (res.aborted) {
        syncStateManager.cancelOperation('auth');
        return;
      }
      if (res.success) {
        syncStateManager.finishOperation('auth', { success: true });
      } else if (res.status === 401) {
        syncStateManager.finishOperation('auth', {
          success: false,
          status: 401,
        });
      } else {
        syncStateManager.finishOperation('auth', {
          success: false,
          status: res.status,
          isServer: res.isServer,
          isNetwork: res.isNetwork,
          messageKey: res.isServer
            ? 'serverTemporarilyUnavailable'
            : res.isNetwork
              ? 'serverConnectionLost'
              : 'sessionCheckFailed',
        });
      }
    } catch (err) {
      if (err?.name === 'AbortError') {
        syncStateManager.cancelOperation('auth');
      } else {
        syncStateManager.finishOperation('auth', {
          success: false,
          status: err?.status,
          isServer: err?.status >= 500,
          isNetwork: isNetworkError(err),
          message: err?.message,
        });
      }
    }
  }, []);

  const retrySessionRestore = () => {
    setRestoreError(null);
    setIsAuthChecking(true);
    setRestoreAttempt(previous => previous + 1);
  };

  useEffect(startTabTrace, []);
  useEffect(() => {
    const retry = () => {
      if (getCurrentNetworkPolicy()?.isConnected !== false) void retryPendingLogouts();
    };
    retry();
    const unsubscribe = subscribeNetworkPolicy(retry);
    const state = AppState.addEventListener('change', next => {
      if (next === 'active') retry();
    });
    return () => { unsubscribe(); state.remove(); };
  }, []);
  useEffect(() => startTracedService('lyrics', startLyricsSync), []);

  useEffect(() => startTracedService('downloads', () => startBackgroundDownloads({
    orderJobs: createWaveJobOrder(), promoteCache: prepareCachePromotion,
  })), []);
  useEffect(() => startTracedService('collections', startCollectionSync), []);
  useEffect(() => startTracedService('wave', startOfflineWave), []);
  useEffect(() => startTracedService('artwork', startOfflineArtwork), []);

  // Инициализация приложения: локальное открытие интерфейса и фоновая проверка сессии
  useEffect(() => {
    let isMounted = true;

    async function initApp() {
      try {
        markTabTrace('settings-start');
        const s = await loadSettings();
        markTabTrace('settings-ready');
        if (isMounted) applyEqualizer(s?.equalizer);
        setServerUrl(s?.serverUrl, { bootstrap: true });

        markTabTrace('cache-init');
        // Migrate caches for all profiles even if no account can be restored.
        try {
          getCacheDirectory();
        } catch {
          console.warn('[Storage] Catalog cache is unavailable');
        }
        void prepareSearchHistory().catch(() => {
          console.warn('[Storage] Search history is unavailable');
        });
        defaultAudioCache.init().then(() => markTabTrace('cache-ready')).catch((err) => {
          console.warn('[AudioCache init warning]', err);
        });

        const generation = getAuthSessionGeneration();
        markTabTrace('session-restore');
        const session = await restoreLocalSession();
        markTabTrace('session-restored');
        if (!isMounted) return;
        const sameGeneration = generation === getAuthSessionGeneration();
        finishBackgroundDownloadRestore({ clearOrphans: !session.hasToken });
        if (!sameGeneration) return;

        if (!session.hasToken || !session.hasUser) {
          setCurrentUser(null);
          setIsAuthChecking(false);
          return;
        }

        // Только локальная сессия с подтверждённым владельцем допускает фоновую проверку.
        setCurrentUser(session.user);
        setIsAuthChecking(false);

        const offlineSession = getOfflineSession();
        readCollection(offlineSession, LAST_PLAYED_COLLECTION).then(async (snapshot) => {
          const track = snapshot?.tracks[0];
          if (track && isMounted && isOfflineSessionCurrent(offlineSession)) {
            if (await restoreSavedWave(offlineSession, track)) return;
            if (isMounted && isOfflineSessionCurrent(offlineSession))
              setCurrentTrack(current => current || track);
          }
        }).catch(() => {});
        runBackgroundSessionCheck();
      } catch (e) {
        console.warn('[App] Unable to restore the session');
        if (isMounted) {
          if (e?.code === 'ERR_OFFLINE_STORAGE') setRestoreError({ isStorage: true });
          finishBackgroundDownloadRestore();
          setIsAuthChecking(false);
        }
      }
    }

    initApp();

    const unsubscribe = addAuthListener((user) => {
      if (isMounted) {
        setCurrentUser(user);
        if (!user) {
          setTrackToAdd(null);
          setTrackToManage(null);
          activeNotice.current = null;
          setQueueNotice(null);
          setRestoreError(null);
          setIsAuthChecking(false);
          syncStateManager.reset();
        }
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [runBackgroundSessionCheck, restoreAttempt, restoreSavedWave]);

  const playbackOwner = getOfflineSession();
  useEffect(() => {
    if (getTrackId(currentTrack) !== null && playbackOwner?.owner.userId === String(currentUser?.id)) {
      saveCollection(playbackOwner, LAST_PLAYED_COLLECTION, {
        title: '', tracks: [currentTrack],
      }).catch(() => {});
    }
  }, [currentTrack, currentUser?.id, playbackOwner]);

  if (isAuthChecking || restoreError) {
    return (
      <AppAuthGate
        isChecking={isAuthChecking}
        currentUser={currentUser}
        restoreError={restoreError}
        onRetryRestore={retrySessionRestore}
        onLogout={() => reportLogout(logout())}
        accentColor={accentColor}
      />
    );
  }

  if (!currentUser) {
    return (
      <AppAuthGate
        isChecking={isAuthChecking}
        currentUser={currentUser}
        onLoginSuccess={handleLoginSuccess}
        accentColor={accentColor}
      />
    );
  }

  return (
    <GestureHandlerRootView
      style={{ flex: 1, backgroundColor: PLAYER_BACKGROUND_COLOR }}
    >
      <TrackMenuContext.Provider value={trackMenuHandlers}>
      <TrackCardContext.Provider value={trackCardState}>
      <StatusBar style="light" />

      {/* СЛОЙ 0 (ПОДЛОЖКА): Плеер на весь экран под карточкой */}
      <FullPlayerModal
        player={player}
        reverbControl={reverbControl}
        playbackRate={playbackRate}
        onPlaybackRateChange={changePlaybackRate}
        isPlayerVisible={isPlayerVisible}
        playerExpandToken={playerExpandToken}
        onClose={handleClose}
        currentTrack={activeTrack}
        isPlaying={isPlaying}
        duration={status.duration}
        togglePlayPause={togglePlayPause}
        fetchNextTrack={fetchNextTrack}
        playPreviousTrack={playPreviousTrack}
        isLoading={isStartingPlayback || isBufferingTrack}
        seekTo={handleSeekTo}
        upNextQueue={upNextQueue}
        queueControls={queueControls}
        history={history}
        previousTrack={previousTrack}
        nextTrack={nextTrack}
        playTrack={playTrack}
        onAddToPlaylist={handleAddToPlaylist}
        onEditTrack={handleEditTrack}
        onToggleDislike={handleToggleDislike}
        trackIsDisliked={dislikeIds.has(String(getTrackId(activeTrack)))}
        dislikePending={dislikePending}
        onToggleLike={handleToggleActiveLike}
        isLiked={playerIsLiked}
        expandProgress={expandProgress}
        bottomBarHeight={bottomBarHeight}
        insets={insets}
        dismissProgress={dismissProgress}
        dismissDragY={dismissDragY}
        currentPlayback={currentPlayback}
        accentColor={accentColor}
        onArtistPress={handleArtistPress}
        onAlbumPress={handleAlbumPress}
        genreContinuation={genreContinuation}
        onContinueGenreMix={handleContinueGenre}
        genreError={genreError}
        onRetryGenreMix={handleRetryGenre}
      />

      {/* СЛОЙ 1 (ПЕРЕДНИЙ ПЛАН): Карточка приложения, поднимающаяся вверх при открытии плеера */}
      <Animated.View
        style={[
          styles.cardContainer,
          {
            bottom: bottomBarHeight,
            borderBottomLeftRadius: 32,
            borderBottomRightRadius: 32,
          },
          cardDismissalStyle,
          cardExpansionStyle,
        ]}
        pointerEvents={isPlayerVisible ? 'none' : 'auto'}
      >
        <PlaybackLoadingContext.Provider value={isLoadingQueue || isStartingPlayback || isBufferingTrack}>
          <NavigationContainer ref={navigationRef}>
            <RootNavigator
              tracks={tracks}
              isPlaying={isPlaying}
              currentTrack={activeTrack}
              playTrack={playTrack}
              playTrackList={playTrackList}
              startWave={startWave}
              isModalOpen={Boolean(trackToManage || trackToAdd)}
              setTrackToManage={setTrackToManage}
              onAddToPlaylist={handleAddToPlaylist}
              onEditTrack={handleEditTrack}
              currentUser={currentUser}
              onOpenAuthModal={openSettings}
              expandProgress={expandProgress}
              isPlayerVisible={isPlayerVisible}
              onExpand={handleExpand}
              dismissProgress={dismissProgress}
              dismissDragY={dismissDragY}
              onDismiss={handleDismiss}
              onLoadMoreTracks={loadMoreTracks}
              hasMoreTracks={hasMoreTracks}
              isLoadingMoreTracks={isLoadingMoreTracks}
              onRefreshTracks={refreshTracks}
              moodRatings={moodRatings}
              genreCatalog={genreCatalog}
              genreCatalogLoading={genreCatalogLoading}
              genreCatalogError={genreCatalogError}
              genreOffline={genreOffline}
              onRetryGenreCatalog={retryGenreCatalog}
              playingGenre={isPlaying ? activeGenreScope : null}
              onPlayGenre={handlePlayGenre}
              onRetry={handleRetrySync}
            />
          </NavigationContainer>
        </PlaybackLoadingContext.Provider>

        {/* Светящаяся полоса-индикатор прогресса трека вдоль нижней скругленной границы */}
        <Animated.View style={glowBoundaryAnimatedStyle} pointerEvents="none">
          <GlowTrackBoundary
            player={player}
            isVisible={!isPlayerVisible}
            duration={status.duration}
            isPlaying={isPlaying && !isPlayerVisible}
            accentColor={accentColor}
          />
        </Animated.View>
      </Animated.View>

      {/* СЛОЙ 2 (ВЕРХНИЙ): Мини-плеер внизу экрана (всегда виден в свернутом виде) */}
      <Animated.View
        style={[
          styles.miniPlayerWrapper,
          { height: bottomBarHeight },
          miniPlayerAnimatedStyle,
        ]}
        pointerEvents={isPlayerVisible || !currentTrack ? 'none' : 'auto'}
      >
        <MiniPlayerBar
          currentTrack={activeTrack}
          displayTitle={displayTitle}
          isPlaying={
            (isPlaying && !(currentPlayback?.intent === 'pause' && currentPlayback.status === 'paused')) ||
            (currentPlayback?.intent === 'play' && currentPlayback.status === 'recovering')
          }
          isStartingPlayback={isStartingPlayback}
          isPlayerVisible={isPlayerVisible}
          handleExpand={handleExpand}
          togglePlayPause={handleMiniPlayPause}
          fetchNextTrack={fetchNextTrack}
          nextTrack={nextTrack}
          previousTrack={previousTrack}
          trackSwipeX={trackSwipeX}
          panGesture={miniPlayerSwipeGesture}
          bottomBarHeight={bottomBarHeight}
          insets={insets}
          expandProgress={expandProgress}
          onToggleLike={handleToggleActiveLike}
          isLiked={playerIsLiked}
        />
      </Animated.View>

      {/* Модальные окна поверх всего интерфейса */}
      <TrackContextMenuModal
        visible={!!trackToManage}
        track={trackToManage}
        onClose={handleCloseManageModal}
        onAddToPlaylist={setTrackToAdd}
        onEditTrack={handleEditTrack}
        onPlayNext={trackMenuHandlers.onPlayNext}
      />

      {queueNotice && (
        <View
          accessibilityLiveRegion="polite"
          style={{
            position: 'absolute',
            bottom: bottomBarHeight + 86,
            left: 30,
            right: 30,
            backgroundColor: '#28252d',
            borderRadius: 16,
            paddingHorizontal: 16,
            flexDirection: 'row', alignItems: 'center',
            zIndex: 100,
          }}
        >
          <Text style={{ color: 'white', flex: 1, fontSize: 15 }}>
            {translate(queueNotice.key)}
          </Text>
          <Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center' }}
            onPress={async () => {
              if (activeNotice.current !== queueNotice) return;
              activeNotice.current = null;
              setQueueNotice(null);
              if (queueNotice.generation !== getAuthSessionGeneration()) return;
              try { await queueNotice.undo(); }
              catch { Alert.alert(translate('undoFailed')); }
            }}>
            <Text style={{ color: accentColor, fontWeight: '600' }}>{translate('undo')}</Text>
          </Pressable>
        </View>
      )}

      <AddToPlaylistModal
        currentUser={currentUser}
        visible={!!trackToAdd}
        track={trackToAdd}
        onAdded={showUndo}
        onClose={handleCloseAddModal}
      />

      </TrackCardContext.Provider>
      </TrackMenuContext.Provider>
    </GestureHandlerRootView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider initialMetrics={initialWindowMetrics}>
      <AppContent />
    </SafeAreaProvider>
  );
}

const styles = StyleSheet.create({
  cardContainer: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    backgroundColor: '#000000',
    overflow: 'hidden',
    borderBottomLeftRadius: 32,
    borderBottomRightRadius: 32,
    zIndex: 10,
  },
  miniPlayerWrapper: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'transparent',
    // This sibling must sit above FullPlayerModal's background (zIndex: 1).
    // The zIndex inside MiniPlayerBar cannot lift it out of this wrapper.
    zIndex: 30,
  },
});
