import { useMixCover } from '../../shared/media/mixCover';
import { useCollectionCover } from '../../shared/media/collectionCover';
import { formatMixTitle } from '../../shared/localization/formatMixTitle';
import { musicLabel } from '../../shared/localization/musicLabel';
import { useTranslation } from '../../shared/localization/useLanguage';
import { saveRatingWithFeedback, showRatingError } from '../downloads/ratingFeedback';
import {
  saveOfflineCollection,
  removeOfflineCollection,
  isCollectionSaved,
} from '../../offline/collections';
import { overlayFavorites } from '../../offline/collections/runtime';
import { captureFavoritesSnapshotGuard, favoritesAfterRatingEvent, getRatingOverlay, waitForOutboxDrain } from '../../offline/outbox/runtime';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  ActivityIndicator,
  TouchableOpacity,
  Alert,
  DeviceEventEmitter,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';
import { authFetch, getAuthSessionGeneration, SERVER_URL } from '../../shared/api/api';
import { fetchConditionalJson, fetchFavorites } from '../../shared/api/conditionalJson';
import {
  getSettings,
  addSettingsListener,
} from '../../shared/storage/settings';
import {
  getTrackId,
  areTrackIdsEqual,
  normalizeTrack,
} from '../../shared/domain/trackAdapter';
import CoverImage from '../../shared/media/CoverImage';
import useTrackCoverColors from '../../shared/media/useTrackCoverColors';
import CollectionActions from '../../shared/components/CollectionActions';
import CollectionCoverGradient from '../../shared/components/CollectionCoverGradient';
import {
  FAVORITES_COLLECTION,
  getOfflineSession,
  isOfflineSessionCurrent,
  readCollection,
  subscribeOfflineIndex,
} from '../../offline';
import CollectionOptions from '../../shared/components/CollectionOptions';
import SaveCollectionButton from '../../shared/components/SaveCollectionButton';
import PlaylistTrackMenu from './PlaylistTrackMenu';
import { canManagePlaylist, confirmDeletePlaylist, playlistManagementActions } from './playlistManagement';
import useCollectionProgress from '../downloads/useCollectionProgress';
import useAppActive from '../../hooks/useAppActive';

const PLAYLIST_INSET = 12;
const IMPORT_INTERVAL = 5000;
const IMPORT_IDLE_INTERVAL = 60000;
const REMOVE_PLAYLIST_DOWNLOAD = {
  id: 'remove_download',
  label: 'removeDownload',
  image: 'arrow.down.circle',
  attributes: { destructive: true },
};

const PlaylistTrackRow = React.memo(function PlaylistTrackRow({
  track,
  index,
  isFavorites,
  alignActions,
  onPlay,
  onAddToPlaylist,
  onEditTrack,
  onRemove,
}) {
  const translate = useTranslation();

  return (
    <PlaylistTrackMenu track={track} isFavorites={isFavorites} onAddToPlaylist={onAddToPlaylist}
      onEditTrack={onEditTrack} onRemove={onRemove}
      style={alignActions ? styles.trackInset : undefined}
      accessibilityLabel={translate('playItem', { title: musicLabel(track.title, translate) })}
      onPress={() => onPlay(index)} />
  );
});

const trackKey = (item, index) =>
  item.playlist_entry_id == null
    ? `${getTrackId(item) ?? index}-${index}`
    : `entry:${item.playlist_entry_id}`;

// Older servers return the whole playlist every time. Include unknown fields
// retained by normalizeTrack, nested credits and the order of every entry.
function samePlaylistValue(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!samePlaylistValue(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  // Avoid allocating two key arrays for each track and every nested credit.
  let count = 0;
  for (const key in a) {
    if (!Object.hasOwn(b, key)) return false;
    const left = a[key], right = b[key];
    if (!Object.is(left, right) && !samePlaylistValue(left, right)) return false;
    count++;
  }
  for (const key in b) count--;
  return count === 0;
}

export default function PlaylistScreen({
  route,
  navigation,
  currentUser,
  playingEntryId,
  isCovered = false,
  onPlayTrackList,
  onAddToPlaylist,
  onEditTrack,
}) {
  const translate = useTranslation();
  const {
    playlistId,
    playlistName: suppliedPlaylistName,
    genreMix,
    tracks: initialTracks,
    subtitle: suppliedSubtitle,
    coverArt: customCoverArt,
    isReadOnly,
  } = route?.params || {};
  const isFavorites = playlistId === 'favorites';
  const isBotImports = playlistId === 'bot-imports';
  const isPinnedCollection = isFavorites || isBotImports;
  const mixCover = useMixCover(genreMix?.coverKey);
  const favoritesCover = useCollectionCover('favorites');
  const importsCover = useCollectionCover('imports');
  const hasInitialTracks =
    Array.isArray(initialTracks) && initialTracks.length > 0;
  const isCustomOrReadOnly = Boolean(isReadOnly || isBotImports || hasInitialTracks);
  const isRegularPlaylist = !isFavorites && !isCustomOrReadOnly;
  const [playlistDetails, setPlaylistDetails] = useState(null);
  const details = playlistDetails?.playlistId === playlistId ? playlistDetails : null;
  const playlistName = isFavorites
    ? translate('favorites')
    : isBotImports
    ? translate('botImportsTitle')
    : genreMix
    ? formatMixTitle(genreMix, translate)
    : details?.name ?? suppliedPlaylistName;
  const customSubtitle = genreMix ? translate('madeForYou') : suppliedSubtitle;
  const [tracks, setTracks] = useState(hasInitialTracks ? initialTracks : []);
  const [isLoading, setIsLoading] = useState(!hasInitialTracks);
  const coverTrack = tracks[0];
  const coverSource = isFavorites
    ? favoritesCover
    : isBotImports
    ? importsCover
    : mixCover || customCoverArt || ((isRegularPlaylist || hasInitialTracks) && coverTrack?.coverArt);
  const [coverColor] = useTrackCoverColors(
    isRegularPlaylist && coverSource && coverSource === coverTrack?.coverArt ? coverTrack : null,
    null,
    isRegularPlaylist && !isLoading,
  );
  const [accentColor, setAccentColor] = useState(
    () => getSettings().accentColor || '#FFDAB9',
  );

  useEffect(() => {
    const unsub = addSettingsListener((s) => {
      if (s.accentColor) setAccentColor(s.accentColor);
    });
    return unsub;
  }, []);

  const [downloadRequest, setDownloadRequest] = useState(null);
  const pendingDownload = useRef(null);
  const offlineSession = getOfflineSession();
  const collectionKey = isFavorites ? FAVORITES_COLLECTION : { kind: 'playlist', collectionId: playlistId };
  const [savedCollection, setSavedCollection] = useState(false);
  const [hasCompleteSnapshot, setHasCompleteSnapshot] = useState(false);
  const refreshProgress = useRef(null);
  const progress = useCollectionProgress(
    offlineSession,
    collectionKey,
    tracks,
    isFavorites || savedCollection,
    refreshProgress,
  );
  const [importSession, setImportSession] = useState(null);
  const importing = importSession?.playlistId === playlistId &&
    importSession?.offlineSession === offlineSession && importSession != null;
  const generation = importSession?.generation;
  const appActive = useAppActive();
  const [focused, setFocused] = useState(() => navigation?.isFocused?.() ?? true);
  useEffect(() => {
    if (!importing) return;
    setFocused(navigation?.isFocused?.() ?? true);
    const focus = navigation?.addListener?.('focus', () => setFocused(true));
    const blur = navigation?.addListener?.('blur', () => setFocused(false));
    return () => { focus?.(); blur?.(); };
  }, [importing, navigation]);
  const visible = appActive && focused && !isCovered;
  const feedsQueue = useMemo(() => {
    if (!importing || playingEntryId == null) return false;
    // An offline snapshot or a pending local removal may temporarily hide
    // the playing position. Keep following the last confirmed ordering too.
    const playing = track => track.playlist_entry_id === playingEntryId;
    return tracks.some(playing) ||
      (tracks !== importSession.tracks && importSession.tracks.some(playing));
  }, [importing, playingEntryId, tracks, importSession]);
  const paused = !feedsQueue && (!appActive || isCovered);
  const lastPollMode = useRef(null);
  const lastImport = useRef({ tracks: [] });
  const invalidateImport = useCallback(() => {
    // Keep the queue's known entry IDs even when the displayed list diverges.
    lastImport.current = { tracks: lastImport.current.tracks, local: true };
  }, []);
  const snapshotRevision = useRef(0);
  const remoteFavorites = useRef(null);
  useEffect(() => {
    if (!offlineSession || isCustomOrReadOnly) return;
    let active = true;
    const key = isFavorites ? FAVORITES_COLLECTION : { kind: 'playlist', collectionId: playlistId };
    const unsubscribe = subscribeOfflineIndex((event) => {
      if (isFavorites && event.session === offlineSession && ['rating', 'rating-overlay', 'ratings-refreshed'].includes(event.type)) {
        const project = previous => favoritesAfterRatingEvent(previous, event)
          .map(track => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean);
        if (event.type === 'ratings-refreshed') {
          ++snapshotRevision.current;
          // The durable snapshot can match even when this screen is new or
          // has different credits. Only reuse our own unmodified projection.
          const last = remoteFavorites.current;
          if (event.unchangedPlayback && !event.overlay.length && last?.displayed &&
              last.session === offlineSession && last.serverUrl === SERVER_URL &&
              ((event.bodyKey && last.bodyKey === event.bodyKey) ||
                samePlaylistValue(last.tracks, event.favorites))) {
            last.bodyKey = event.bodyKey;
            setTracks(last.displayed);
          } else {
            const displayed = project([]);
            remoteFavorites.current = {
              session: offlineSession, tracks: event.favorites, serverUrl: SERVER_URL, bodyKey: event.bodyKey,
              displayed: event.overlay.length ? null : displayed,
            };
            setTracks(displayed);
          }
        } else {
          setTracks(project);
        }
        setIsLoading(false);
        return;
      }
      if (event.type !== 'collection' || event.session !== offlineSession ||
          event.kind !== key.kind || String(event.collectionId) !== String(key.collectionId)) return;
      if (isFavorites && event.snapshotChanged === false) return;
      const revision = ++snapshotRevision.current;
      (async () => {
        const snapshot = await readCollection(offlineSession, key);
        if (!snapshot) return;
        const raw = isFavorites ? overlayFavorites(snapshot.tracks, await getRatingOverlay(offlineSession)) : snapshot.tracks;
        if (!active || revision !== snapshotRevision.current || !isOfflineSessionCurrent(offlineSession)) return;
        invalidateImport();
        setTracks(raw.map((t) => normalizeTrack(t, { serverUrl: SERVER_URL })).filter(Boolean));
        setHasCompleteSnapshot(true);
        setIsLoading(false);
      })().catch(() => {});
    });
    return () => { active = false; snapshotRevision.current += 1; unsubscribe(); };
  }, [offlineSession, playlistId, isFavorites, isCustomOrReadOnly, invalidateImport]);

  useEffect(() => {
    if (!offlineSession || isFavorites || isCustomOrReadOnly) return;
    let active = true;
    setSavedCollection(false);
    isCollectionSaved(offlineSession, collectionKey)
      .then((saved) => {
        if (active && isOfflineSessionCurrent(offlineSession)) setSavedCollection(saved);
      })
      .catch(() => {});
    return () => { active = false; };
  }, [offlineSession, playlistId, isFavorites, isCustomOrReadOnly]);
  const downloadReady = tracks.length > 0 && Boolean(
    progress && tracks.every((track) => progress.readyIds.has(String(getTrackId(track)))),
  );
  const sameDownloadTarget = (request) =>
    Boolean(request && request.session === offlineSession && request.playlistId === playlistId);
  const downloadPending = sameDownloadTarget(downloadRequest);
  const canDownload = Boolean(offlineSession && (isFavorites || (isRegularPlaylist && hasCompleteSnapshot)));
  const downloadDisabled = !canDownload || tracks.length === 0 || downloadReady || downloadPending;

  const updateDownload = async (remove = false) => {
    if (sameDownloadTarget(pendingDownload.current) ||
        (remove ? !offlineSession || !savedCollection : downloadDisabled)) return;
    const request = { session: offlineSession, playlistId };
    const snapshot = remoteFavorites.current?.session === offlineSession
      ? remoteFavorites.current.tracks
      : null;
    pendingDownload.current = request;
    setDownloadRequest(request);
    const failed = () => Alert.alert(translate(remove ? 'removePlaylistDownloadFailed' : 'playlistDownloadFailed'));
    try {
      const options = isFavorites ? {
        includeExcluded: true,
        replaceSnapshot: false,
        initializeSnapshot: snapshot !== null,
        snapshotTracks: snapshot ?? tracks,
        guard: captureFavoritesSnapshotGuard(offlineSession),
      } : { includeExcluded: true };
      const ok = remove
        ? await removeOfflineCollection(offlineSession, collectionKey)
        : await saveOfflineCollection(offlineSession, collectionKey, { title: playlistName, tracks }, options);
      if (!isOfflineSessionCurrent(offlineSession) || pendingDownload.current !== request) return;
      if (!ok) failed();
      else if (!isFavorites) setSavedCollection(!remove);
    } catch {
      if (isOfflineSessionCurrent(offlineSession) && pendingDownload.current === request) failed();
    } finally {
      if (pendingDownload.current === request) {
        pendingDownload.current = null;
        setDownloadRequest(null);
      }
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    setHasCompleteSnapshot(false);
    setImportSession(null);
    lastPollMode.current = null;
    lastImport.current = { tracks: [] };
    if (!hasInitialTracks) {
      fetchPlaylist(controller.signal);
    }
    let refresh;
    const subscription = DeviceEventEmitter.addListener('PUUK_PLAYLIST_CHANGED', (id, update) => {
      if (String(id) !== String(playlistId)) return;
      controller.abort();
      refresh?.abort();
      if (Array.isArray(update?.tracks)) {
        ++snapshotRevision.current;
        const ordered = update.tracks.map((track) => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean);
        lastImport.current = { tracks: ordered };
        setImportSession(session => session && { ...session, tracks: ordered });
        setTracks(ordered);
        setIsLoading(false);
        return;
      }
      invalidateImport();
      if (update?.name) {
        setPlaylistDetails((previous) => previous?.playlistId === playlistId ? { ...previous, name: update.name } : previous);
      }
      refresh = new AbortController();
      fetchPlaylist(refresh.signal, false);
    });
    return () => { controller.abort(); refresh?.abort(); subscription.remove(); };
  }, [playlistId, hasInitialTracks, offlineSession, invalidateImport]);

  useEffect(() => {
    if (!importing) return;
    const prior = lastPollMode.current;
    lastPollMode.current = { visible, feedsQueue, paused };
    if (paused) return;
    const resume = prior && (prior.paused || (visible && !prior.visible) || (feedsQueue && !prior.feedsQueue));
    const controller = new AbortController();
    const current = () => !controller.signal.aborted &&
      generation === getAuthSessionGeneration?.() && getOfflineSession() === offlineSession &&
      (!offlineSession || isOfflineSessionCurrent(offlineSession));
    let timer;
    let unchanged = 0;
    let lastCheck = 0;
    const onUnchanged = () => {
      unchanged++;
      // File events still update the badge immediately. After the initial
      // checks, reconcile external deletions only on a visible list.
      if (appActive && !isCovered && (unchanged <= 2 ||
          (visible && Date.now() - lastCheck >= IMPORT_IDLE_INTERVAL))) {
        lastCheck = Date.now();
        void refreshProgress.current?.();
      }
    };
    const poll = async () => {
      if (!current()) return;
      const revision = snapshotRevision.current;
      const previous = lastImport.current;
      try {
        const { response, validator, notModified } = await fetchConditionalJson(
          `/api/playlists/${playlistId}`, { signal: controller.signal, retry: 0 }, previous.validator,
        );
        const fresh = () => current() && revision === snapshotRevision.current && previous === lastImport.current;
        if (notModified) {
          if (fresh()) onUnchanged();
          return;
        }
        if (!response.ok) return;
        const data = await response.json();
        if (!fresh() || !Array.isArray(data?.tracks)) return;
        const refreshed = data.tracks.map((track) => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean);
        if (!previous.local && samePlaylistValue(previous.tracks, refreshed)) {
          lastImport.current = { tracks: previous.tracks, validator };
          onUnchanged();
          return;
        }
        const known = new Set(previous.tracks.map((track) => track.playlist_entry_id));
        const added = refreshed.filter((track) => !known.has(track.playlist_entry_id));
        unchanged = 0;
        lastImport.current = { tracks: refreshed, validator };
        setImportSession(session => session && { ...session, tracks: refreshed });
        setTracks(refreshed);
        if (added.length) DeviceEventEmitter.emit('PUUK_PLAYLIST_POSITIONS_READY', { refreshed, added });
      } catch {
        // The last loaded playlist is still available while the network recovers.
      } finally {
        // A background import can extend the actual queue. Only a dormant
        // screen without a linked queue can afford slower revalidation.
        const idle = !visible && !feedsQueue && unchanged >= 3;
        if (current()) timer = setTimeout(poll, idle ? IMPORT_IDLE_INTERVAL : IMPORT_INTERVAL);
      }
    };
    if (resume) void poll();
    else timer = setTimeout(poll, IMPORT_INTERVAL);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [importing, generation, playlistId, offlineSession, appActive, isCovered, visible, feedsQueue, paused]);

  const fetchPlaylist = async (signal, showLoading = true) => {
    const requestedGeneration = getAuthSessionGeneration?.();
    const revision = snapshotRevision.current;
    if (showLoading) setIsLoading(true);
    try {
      if (isFavorites) {
        const canUpdate = () =>
          !signal.aborted && revision === snapshotRevision.current &&
          getOfflineSession() === offlineSession &&
          (!offlineSession || isOfflineSessionCurrent(offlineSession));
        const showTracks = (raw) =>
          setTracks(
            raw
              .map((t) => normalizeTrack(t, { serverUrl: SERVER_URL }))
              .filter(Boolean),
          );
        const saved = offlineSession
          ? await readCollection(offlineSession, FAVORITES_COLLECTION).catch(
              () => null,
            )
          : null;
        if (!canUpdate()) return;
        if (saved && showLoading) {
          const projected = overlayFavorites(saved.tracks, await getRatingOverlay(offlineSession));
          if (!canUpdate()) return;
          showTracks(projected);
          setIsLoading(false);
        }
        if (offlineSession) await waitForOutboxDrain(offlineSession);
        if (!canUpdate()) return;
        let data;
        if (offlineSession) {
          data = await fetchFavorites(offlineSession.owner, { signal, retry: 0 });
        } else {
          const response = await authFetch('/api/favorites');
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          data = await response.json();
        }
        if (!Array.isArray(data) || !canUpdate()) return;
        const projected = offlineSession
          ? overlayFavorites(data, await getRatingOverlay(offlineSession))
          : data;
        if (!canUpdate()) return;
        remoteFavorites.current = { session: offlineSession, tracks: data };
        showTracks(projected);
      } else if (isBotImports) {
        const response = await authFetch('/api/bot-imports', { signal, retry: 0 });
        if (response.status === 404) {
          if (!signal.aborted && revision === snapshotRevision.current) {
            setTracks([]);
          }
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (signal.aborted || revision !== snapshotRevision.current) return;
        const raw = Array.isArray(data?.tracks) ? data.tracks : [];
        setTracks(
          raw
            .map((t) => normalizeTrack(t, { serverUrl: SERVER_URL }))
            .filter(Boolean),
        );
      } else {
        const saved = offlineSession
          ? await readCollection(offlineSession, collectionKey).catch(
              () => null,
            )
          : null;
        if (
          saved && showLoading &&
          !signal.aborted &&
          isOfflineSessionCurrent(offlineSession)
        ) {
          setTracks(
            saved.tracks
              .map((t) => normalizeTrack(t, { serverUrl: SERVER_URL }))
              .filter(Boolean),
          );
          if (saved.title) setPlaylistDetails((previous) =>
            previous?.playlistId === playlistId ? previous : { playlistId, name: saved.title },
          );
          setHasCompleteSnapshot(true);
          setIsLoading(false);
        }
        const response = await (offlineSession
          ? authFetch(`/api/playlists/${playlistId}`, { signal })
          : authFetch(`/api/playlists/${playlistId}`));
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const data = await response.json();
        if (signal.aborted || revision !== snapshotRevision.current ||
            (offlineSession && !isOfflineSessionCurrent(offlineSession))) return;
        if (!Array.isArray(data?.tracks))
          throw new Error('Invalid playlist response');
        const raw = data.tracks;
        const remoteName = data.playlist?.name ?? playlistName;
        setPlaylistDetails({ ...data.playlist, playlistId, name: remoteName });
        setHasCompleteSnapshot(true);
        if (
          offlineSession &&
          (await isCollectionSaved(offlineSession, collectionKey))
        )
          await saveOfflineCollection(offlineSession, collectionKey, {
            title: remoteName,
            tracks: raw,
          }, {
            requireSaved: true,
            replaceSnapshot: true,
            expectedUpdatedAt: saved?.updatedAt ?? null,
            guard: () => !signal.aborted && revision === snapshotRevision.current,
          });
        if (signal.aborted || revision !== snapshotRevision.current || requestedGeneration !== getAuthSessionGeneration?.() ||
            (offlineSession && !isOfflineSessionCurrent(offlineSession))) return;
        const tracks = raw.map((t) => normalizeTrack(t, { serverUrl: SERVER_URL })).filter(Boolean);
        if (data.playlist?.is_imported) {
          lastImport.current = { tracks };
          setImportSession({ playlistId, offlineSession, generation: requestedGeneration, tracks });
        } else {
          setImportSession(null);
          invalidateImport();
        }
        setTracks(tracks);
      }
    } catch (error) {
      if (
        !signal.aborted &&
        (!offlineSession || isOfflineSessionCurrent(offlineSession))
      ) {
        console.error('Fetch playlist tracks error:', error);
      }
    } finally {
      if (
        !signal.aborted &&
        (!offlineSession || isOfflineSessionCurrent(offlineSession))
      )
        setIsLoading(false);
    }
  };

  const handleRemoveTrack = useCallback(
    async (trackOrId) => {
      const trackId = getTrackId(trackOrId);
      const entryId = isFavorites ? null : trackOrId?.playlist_entry_id;
      if (trackId === null) return;

      Alert.alert(
        isFavorites ? translate('removeFavorite') : translate('removeTrack'),
        isFavorites
          ? translate('removeFavoritePrompt')
          : translate('removeTrackPrompt'),
        [
          { text: translate('cancel'), style: 'cancel' },
          {
            text: translate('remove'),
            style: 'destructive',
            onPress: async () => {
              try {
                if (isFavorites) {
                  if (offlineSession)
                    await saveRatingWithFeedback(offlineSession, trackOrId, 'neutral');
                  else
                    await authFetch(
                      `/api/${entryId == null ? `tracks/${encodeURIComponent(String(trackId))}` : `entries/${entryId}`}/like`,
                      { method: 'DELETE' },
                    );
                } else {
                  await authFetch(
                    `/api/playlists/${encodeURIComponent(String(playlistId))}/${entryId == null ? `tracks/${encodeURIComponent(String(trackId))}` : `entries/${entryId}`}`,
                    {
                      method: 'DELETE',
                    },
                  );
                }
                invalidateImport();
                setTracks((prev) =>
                  prev.filter((t) => entryId == null ? !areTrackIdsEqual(t, trackId) : t.playlist_entry_id !== entryId),
                );
              } catch (e) {
                console.error('Remove track error', e);
                if (isFavorites) showRatingError();
              }
            },
          },
        ],
      );
    },
    [isFavorites, offlineSession, playlistId, translate, invalidateImport],
  );

  const playAtIndex = useCallback(
    (index) => onPlayTrackList(tracks, index),
    [onPlayTrackList, tracks],
  );
  const canManage = isRegularPlaylist && canManagePlaylist(details, currentUser);
  const playlistOptions = [
    ...(canManage ? playlistManagementActions : []),
    ...(isRegularPlaylist && offlineSession && savedCollection && !downloadPending ? [REMOVE_PLAYLIST_DOWNLOAD] : []),
  ];
  const selectPlaylistOption = (action) => {
    if (action === REMOVE_PLAYLIST_DOWNLOAD.id) {
      void updateDownload(true);
      return;
    }
    if (!canManage) return;
    if (action === 'edit') {
      navigation.navigate('PlaylistEdit', { playlistId, playlistName });
    } else if (action === 'delete') {
      confirmDeletePlaylist({ id: playlistId, name: playlistName }, {
        translate,
        userId: currentUser.id,
        onDeleted: () => {
          DeviceEventEmitter.emit('PUUK_PLAYLIST_METADATA_CHANGED');
          if (offlineSession)
            void removeOfflineCollection(offlineSession, collectionKey).catch(() => {});
          navigation.goBack();
        },
      });
    }
  };
  const removeTrack = isCustomOrReadOnly ? undefined : handleRemoveTrack;
  const renderTrack = useCallback(
    ({ item, index }) => (
      <PlaylistTrackRow
        track={item}
        index={index}
        isFavorites={isFavorites}
        alignActions={isPinnedCollection || isRegularPlaylist}
        onPlay={playAtIndex}
        onAddToPlaylist={onAddToPlaylist}
        onEditTrack={onEditTrack}
        onRemove={removeTrack}
      />
    ),
    [
      isFavorites,
      isPinnedCollection,
      isRegularPlaylist,
      playAtIndex,
      onAddToPlaylist,
      onEditTrack,
      removeTrack,
    ],
  );
  const coverStyle = isPinnedCollection ? styles.favoritesCover : styles.coverImage;
  const cover = coverSource ? (
    <CoverImage source={coverSource} version={coverSource === coverTrack?.coverArt ? coverTrack.cover_version : undefined} style={coverStyle} />
  ) : (
    <View style={[coverStyle, styles.coverPlaceholder]}>
      <Ionicons name="list" size={52} color="#555" />
    </View>
  );
  const trackCount = (
    <Text style={styles.playlistSubtitleText}>
      {customSubtitle ? `${customSubtitle} • ` : ''}
      {translate('trackCount', { count: tracks.length })}
    </Text>
  );
  const playlistActions = (
    <CollectionActions
      trackCount={tracks.length}
      onPlay={() => playAtIndex(0)}
      onShuffle={() => onPlayTrackList(tracks, 0, { shuffle: true })}
      onDownload={isBotImports ? undefined : () => updateDownload()}
      downloadReady={downloadReady}
      downloadPending={downloadPending}
      downloadDisabled={downloadDisabled}
      progress={progress}
      libraryAction={isRegularPlaylist && details?.can_save && (
        <SaveCollectionButton key={String(playlistId)} kind="playlists" collectionId={playlistId} saved={details.is_saved} />
      )}
    />
  );

  return (
    <SafeAreaView style={styles.container} edges={['top']}>
      {isRegularPlaylist && (
        <CollectionCoverGradient color={coverColor} testID="playlist-cover-gradient" />
      )}
      <View style={[styles.header, isPinnedCollection && styles.inset, isRegularPlaylist && styles.regularTopBar]}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          style={isRegularPlaylist ? styles.regularBackButton : styles.backButton}
          accessibilityRole="button"
          accessibilityLabel={translate('back')}
        >
          <Ionicons name="chevron-back" size={28} color="#fff" />
        </TouchableOpacity>
        {((!isPinnedCollection && !isRegularPlaylist) || isLoading) && (
          <Text style={styles.headerTitle} numberOfLines={1}>
            {playlistName}
          </Text>
        )}
        {isRegularPlaylist && (
          <CollectionOptions title={playlistName} actions={playlistOptions} onSelect={selectPlaylistOption} />
        )}
      </View>

      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator color={accentColor} size="large" />
        </View>
      ) : (
        <FlatList
          strictMode
          data={tracks}
          keyExtractor={trackKey}
          contentContainerStyle={styles.listContent}
          ListHeaderComponent={isPinnedCollection ? (
            <View style={[styles.favoritesHeader, styles.inset]}>
              <View style={styles.favoritesOverview}>
                {cover}
                <View style={styles.favoritesSummary}>
                  <Text accessibilityRole="header" style={styles.favoritesTitle}>
                    {playlistName}
                  </Text>
                  {trackCount}
                </View>
              </View>
              {playlistActions}
            </View>
          ) : (
            <View style={isRegularPlaylist ? [styles.regularHeader, styles.inset] : styles.playlistHeader}>
              <View style={styles.playlistOverview}>
                {cover}
                <Text accessibilityRole="header" style={styles.playlistTitleText}>{playlistName}</Text>
                {trackCount}
              </View>
              {isRegularPlaylist && playlistActions}
            </View>
          )}
          renderItem={renderTrack}
          ListEmptyComponent={
            <View style={styles.emptyState}>
              <Text style={styles.emptyStateText}>
                {isFavorites
                  ? translate('noFavorites')
                  : isBotImports
                  ? translate('noBotImports')
                  : translate('emptyPlaylist')}
              </Text>
            </View>
          }
          ListFooterComponent={<View style={{ height: 120 }} />}
        />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#1c1c1e',
  },
  regularTopBar: {
    justifyContent: 'space-between',
    paddingHorizontal: PLAYLIST_INSET,
    paddingVertical: 0,
    borderBottomWidth: 0,
  },
  regularBackButton: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  backButton: {
    marginRight: 16,
  },
  headerTitle: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#fff',
    flex: 1,
  },
  center: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  listContent: {
    paddingBottom: 20,
  },
  playlistHeader: {
    paddingVertical: 24,
  },
  playlistOverview: { alignItems: 'center' },
  regularHeader: {
    gap: 16,
    paddingTop: 4,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#ffffff12',
    marginBottom: 5,
  },
  favoritesHeader: {
    gap: 10,
    paddingTop: 10,
    paddingBottom: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#1c1c1e',
    marginBottom: 5,
  },
  inset: { paddingHorizontal: PLAYLIST_INSET },
  trackInset: { paddingRight: PLAYLIST_INSET },
  favoritesOverview: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
  },
  favoritesCover: {
    width: 82,
    height: 82,
    borderRadius: 10,
    backgroundColor: '#1c1c1e',
  },
  favoritesSummary: { flex: 1, minWidth: 0 },
  favoritesTitle: {
    color: '#fff',
    fontSize: 24,
    fontWeight: 'bold',
    letterSpacing: -0.5,
    marginBottom: 4,
  },
  coverImage: {
    width: 180,
    height: 180,
    borderRadius: 14,
    backgroundColor: '#1c1c1e',
    marginBottom: 16,
  },
  coverPlaceholder: {
    justifyContent: 'center',
    alignItems: 'center',
  },
  playlistTitleText: {
    fontSize: 24,
    fontWeight: 'bold',
    color: '#fff',
    textAlign: 'center',
    paddingHorizontal: 20,
    marginBottom: 4,
  },
  playlistSubtitleText: {
    fontSize: 14,
    color: '#8E8E93',
  },
  emptyState: {
    paddingTop: 50,
    alignItems: 'center',
  },
  emptyStateText: {
    color: '#8e8e93',
    fontSize: 16,
  },
});
