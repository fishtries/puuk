import { useCollectionCover } from '../../shared/media/collectionCover';
import { markTabTrace } from '../../shared/diagnostics/tabTrace';
import { useLanguage, useTranslation } from '../../shared/localization/useLanguage';
import { musicLabel } from '../../shared/localization/musicLabel';
import { useLibraryListening } from './LibraryListeningContext';
import LibrarySearchResults from './LibrarySearchResults';
import { libraryColors, useLibraryAccent } from './libraryTheme';
import AlbumPreviewMenu from '../../shared/components/AlbumPreviewMenu';
import ArtistPreviewMenu from '../../shared/components/ArtistPreviewMenu';
import PlaylistPreviewMenu from '../../shared/components/PlaylistPreviewMenu';
import EntityPreviewMenu, { hasNativePreviewMenu } from '../../shared/components/EntityPreviewMenu';
import SearchBar from '../../shared/components/SearchBar';
import TabContentPlaceholder from '../../shared/components/TabContentPlaceholder';
import useDownloaded from '../downloads/useDownloaded';
import { confirmDeletePlaylist, playlistManagementActions } from '../playlists/playlistManagement';
import { overlayFavorites } from '../../offline/collections/runtime';
import {
  captureFavoritesSnapshotGuard,
  getRatingOverlay,
  waitForOutboxDrain,
} from '../../offline/outbox/runtime';
import {
  FAVORITES_COLLECTION,
  getOfflineSession,
  isOfflineSessionCurrent,
  readCollection,
} from '../../offline';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  Platform,
  PlatformColor,
  UIManager,
  TouchableOpacity,
  useWindowDimensions,
  Alert,
  ActionSheetIOS,
  RefreshControl,
  DeviceEventEmitter,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SymbolView } from 'expo-symbols';
import { BlurView } from 'expo-blur';
import { MenuView } from '@react-native-menu/menu';
import NativeSegmentedControl from '@react-native-segmented-control/segmented-control';

import CoverImage from '../../shared/media/CoverImage';
import { authFetch, SERVER_URL } from '../../shared/api/api';
import {
  fetchCatalogWithCache,
  setCachedCatalog,
  removeCachedCatalog,
  DEFAULT_TTL_MS,
} from '../../shared/api/apiCache';
import {
  areTrackIdsEqual,
  normalizeTrack,
} from '../../shared/domain/trackAdapter';

import * as Haptics from 'expo-haptics';
import { getSettings } from '../../shared/storage/settings';
import {
  defaultLibraryPins,
  insertPin,
  insertPinnedCollection,
  loadPinnedCollections,
  movePin,
  movePinnedCollection,
  removePinnedCollection,
  togglePinnedCollection,
} from './pinnedCollections';
import LibraryGrid, { GridCell, gridGap, pinnedCardHeight } from './PinnedGrid';

const libraryFilters = [
  { value: 'all', label: 'libraryAll', emptyLabel: 'libraryEmpty' },
  { value: 'album', label: 'albums', emptyLabel: 'libraryNoAlbums' },
  { value: 'playlist', label: 'playlists', emptyLabel: 'libraryNoPlaylists' },
  { value: 'artist', label: 'artists', emptyLabel: 'libraryNoArtists' },
];
const gridInset = 20;
const collectionKey = item => item.key;
const collectionMenus = {
  album: AlbumPreviewMenu,
  artist: ArtistPreviewMenu,
  playlist: PlaylistPreviewMenu,
};
const featuredCoverSize = 60;
const librarySortLabels = ['librarySortByDate', 'librarySortByName'];
const controlLabel = Platform.OS === 'ios' ? PlatformColor('label') : libraryColors.text;
const secondaryControlLabel = Platform.OS === 'ios' ? PlatformColor('secondaryLabel') : libraryColors.secondaryText;

function SavedControlSurface({ style, children }) {
  if (Platform.OS === 'ios') {
    return (
      <BlurView tint="systemChromeMaterialDark" intensity={100} style={[styles.controlSurface, style]}>
        {children}
      </BlurView>
    );
  }
  return <View style={[styles.groupedSurface, styles.controlSurface, style]}>{children}</View>;
}

function libraryDate(value) {
  if (!value) return 0;
  // SQLite's CURRENT_TIMESTAMP has no zone suffix and uses UTC.
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value)
    ? value.replace(' ', 'T') + 'Z'
    : value;
  return Date.parse(iso) || 0;
}

function LibrarySymbol({ name, fallback, size, color = libraryColors.secondaryText }) {
  return (
    <SymbolView
      name={name}
      size={size}
      weight="medium"
      tintColor={color}
      fallback={<Ionicons name={fallback} size={size} color={color} />}
    />
  );
}

function LibraryCollectionCard({
  type, menuProps, title, detail, cover, coverWidth, symbol, fallback,
  accentColor, pinnedLabel, compact, floating, onPress,
}) {
  const Menu = collectionMenus[type] ?? EntityPreviewMenu;
  const singleLineTitle = compact && !type;
  const label = detail || pinnedLabel;
  const image = cover || type === 'album' ? (
    <CoverImage
      source={cover}
      style={styles.playlistCardImage}
      previewWidth={compact ? featuredCoverSize : coverWidth}
    />
  ) : (
    <LibrarySymbol
      name={symbol}
      fallback={fallback}
      size={32}
      color={!compact && type === 'playlist' ? libraryColors.secondaryText : accentColor}
    />
  );
  const subtitle = !!label && (
    <Text
      style={compact ? styles.featuredDetail : styles.playlistCardSubtitle}
      numberOfLines={type || !detail ? 1 : 2}
      adjustsFontSizeToFit={compact && (!detail || type === 'artist')}
      minimumFontScale={0.85}
    >
      {label}
    </Text>
  );
  const style = compact && [styles.groupedSurface, styles.featuredCard];
  const content = (
    <>
      <View style={[
        compact ? styles.featuredCover : styles.playlistCardCover,
        type === 'artist' && styles.artistCoverFrame,
      ]}>
        {image}
      </View>
      <View style={compact && styles.featuredText}>
        <Text
          style={compact ? styles.featuredTitle : styles.playlistCardTitle}
          numberOfLines={singleLineTitle ? 1 : 2}
          adjustsFontSizeToFit={singleLineTitle}
          minimumFontScale={0.8}
        >
          {title}
        </Text>
        {pinnedLabel ? (
          <View style={[styles.collectionSubtitleRow, compact && styles.featuredSubtitleRow]}>
            <LibrarySymbol name="pin.fill" fallback="pin" size={12} color={accentColor} />
            {subtitle}
          </View>
        ) : subtitle}
      </View>
    </>
  );
  if (floating) return <View style={style}>{content}</View>;
  return (
    <Menu
      {...menuProps}
      accessibilityRole="button"
      accessibilityLabel={[title, pinnedLabel, detail].filter(Boolean).join(', ')}
      activeOpacity={0.7}
      onPress={onPress}
      style={style}
    >
      {content}
    </Menu>
  );
}

// Normalize track items: ensures canonical identity, coverArt URI fallback, and preserved fields
const normalizeTracks = (data) => {
  const items = Array.isArray(data) ? data : [];
  return items
    .map((track) => normalizeTrack(track, { serverUrl: SERVER_URL }))
    .filter(Boolean);
};

// Normalize playlists list
const normalizePlaylists = (data) => {
  return Array.isArray(data)
    ? data.filter((pl) => pl != null && typeof pl === 'object')
    : [];
};

export default function LibraryScreen({
  bottomInset = 0,
  navigation,
  currentTrack,
  onPlayTrack,
  onPressEllipsis,
  currentUser,
  isActive = true,
  canLoad = true,
}) {
  const userId = currentUser?.id;
  const translate = useTranslation();
  const language = useLanguage();
  const actionColor = useLibraryAccent();
  const favoritesCover = useCollectionCover('favorites');
  const downloadsCover = useCollectionCover('downloads');
  const { favorites, setFavorites, setHistory } = useLibraryListening();
  const { width, fontScale } = useWindowDimensions();
  const [layoutWidth, setLayoutWidth] = useState(width);
  const onLibraryLayout = useCallback(({ nativeEvent: { layout } }) => {
    if (layout.width > 0) setLayoutWidth(layout.width);
  }, []);
  const coverWidth = (layoutWidth - 2 * gridInset - gridGap) / 2;
  const [playlists, setPlaylists] = useState([]);
  const [savedAlbums, setSavedAlbums] = useState([]);
  const [savedArtists, setSavedArtists] = useState([]);
  const [collectionStatus, setCollectionStatus] = useState('loading');
  const [filter, setFilter] = useState('all');
  const [sortIndex, setSortIndex] = useState(0);
  const [query, setQuery] = useState('');
  const searchTerm = query.trim().toLowerCase();
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  React.useLayoutEffect(() => {
    markTabTrace(isLoading ? 'library-placeholder-commit' : 'library-content-commit');
  }, [isLoading]);
  const listRef = useRef(null);
  const libraryAbortRef = useRef(null);
  const historyRequestRef = useRef(null);
  const userGenerationRef = useRef(0);
  const wasActiveRef = useRef(isActive);
  const downloads = useDownloaded(canLoad && isActive && !!currentUser, { includeStorageStatus: false });
  const offline = useMemo(() => {
    if (!downloads) return null;
    const ready = new Map();
    for (const { progress, tracks } of downloads.collections) {
      progress.tracks.forEach(({ trackId, state }, index) => {
        if (state !== 'ready') return;
        const track = tracks?.[index];
        if (!ready.has(trackId) || track) ready.set(trackId, track);
      });
    }
    return { count: ready.size, tracks: [...ready.values()].filter(Boolean) };
  }, [downloads]);

  const serverUrl = SERVER_URL;
  const account = useMemo(() => ({ serverUrl, userId }), [serverUrl, userId]);
  const activeAccount = useRef(null);
  const [pinState, setPinState] = useState(null);
  const order = pinState?.account === account ? pinState.pins : defaultLibraryPins;
  const pins = useMemo(() => new Set(order), [order]);
  const pinRevision = useRef(0);

  const refreshPins = useCallback(() => {
    if (!canLoad || userId == null || activeAccount.current !== account) return;
    const revision = ++pinRevision.current;
    loadPinnedCollections(account).then(loaded => {
      if (activeAccount.current === account && revision === pinRevision.current) {
        setPinState({ account, pins: loaded });
      }
    }).catch(() => console.warn('[Library] Could not read pins'));
  }, [account, canLoad, userId]);

  React.useLayoutEffect(() => {
    if (!canLoad || userId == null) return;
    activeAccount.current = account;
    refreshPins();
    return () => { activeAccount.current = null; };
  }, [account, canLoad, userId, refreshPins]);

  const savePins = useCallback(async (operation, optimisticOrder) => {
    if (activeAccount.current !== account) return;
    const revision = ++pinRevision.current;
    if (optimisticOrder) setPinState({ account, pins: optimisticOrder });
    try {
      const updated = await operation(account);
      if (activeAccount.current !== account || revision !== pinRevision.current) return;
      if (optimisticOrder?.length === updated.length && updated.every((key, i) => key === optimisticOrder[i])) return;
      setPinState({ account, pins: updated });
    } catch {
      if (activeAccount.current !== account || revision !== pinRevision.current) return;
      if (optimisticOrder) setPinState({ account, pins: order });
      refreshPins();
      Alert.alert(translate('saveFailed'));
    }
  }, [account, order, translate, refreshPins]);

  const togglePin = useCallback(key => {
    if (getSettings().hapticsEnabled ?? true) {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    }
    return savePins(scope => togglePinnedCollection(scope, key));
  }, [savePins]);

  const movePinned = useCallback((key, targetKey) => {
    const next = movePin(order, key, targetKey);
    if (next === order) return;
    return savePins(scope => movePinnedCollection(scope, key, targetKey), next);
  }, [order, savePins]);

  const pinAt = useCallback((key, beforeKey) => {
    const next = insertPin(order, key, beforeKey);
    if (next === order) return;
    return savePins(scope => insertPinnedCollection(scope, key, beforeKey), next);
  }, [order, savePins]);

  const unpin = useCallback(key => {
    if (!order.includes(key)) return;
    return savePins(scope => removePinnedCollection(scope, key), order.filter(pin => pin !== key));
  }, [order, savePins]);

  const { featured, unsorted } = useMemo(() => {
    const builtIns = [
      { type: 'playlist', key: 'favorites', title: translate('favorites') },
      { type: 'playlist', key: 'downloaded', title: translate('downloaded') },
    ];
    const albums = savedAlbums.map((album) => ({
      type: 'album',
      entity: album,
      key: `album-${album.id}`,
      title: album.title,
      date: libraryDate(album.saved_at),
    }));
    const artists = savedArtists.map((artist) => ({
      type: 'artist',
      entity: artist,
      key: `artist-${artist.id}`,
      title: artist.name,
      date: libraryDate(artist.saved_at),
    }));
    const lists = playlists.map((playlist) => ({
      type: 'playlist',
      entity: playlist,
      key: `playlist-${playlist.id}`,
      title: playlist.name,
      date: libraryDate(playlist.created_at),
    }));
    const pinned = new Map();
    const unsorted = [];
    for (const item of [...builtIns, ...albums, ...artists, ...lists]) {
      if (pins.has(item.key)) pinned.set(item.key, item);
      else unsorted.push(item);
    }
    return { featured: order.map(key => pinned.get(key)).filter(Boolean), unsorted };
  }, [savedAlbums, savedArtists, playlists, pins, order, translate]);
  const saved = useMemo(() => {
    const sort = sortIndex === 1
      ? (a, b) => (a.title ?? '').localeCompare(b.title ?? '', language, { sensitivity: 'base' })
      : (a, b) => (b.date ?? Number.MAX_SAFE_INTEGER) - (a.date ?? Number.MAX_SAFE_INTEGER);
    return [...unsorted].sort((a, b) =>
      Number(a.entity?.is_saved === false) - Number(b.entity?.is_saved === false) || sort(a, b)
    );
  }, [unsorted, sortIndex, language]);
  const gridItems = useMemo(() => filter === 'all' ? saved
    : saved.filter(item => item.type === filter), [saved, filter]);
  const allPinned = !gridItems.length && featured.some(item =>
    item.entity && (filter === 'all' || item.type === filter));

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(
      'PUUK_SCROLL_TO_TOP_LIBRARY',
      () => {
        listRef.current?.scrollToOffset({ offset: 0, animated: true });
      },
    );
    return () => sub.remove();
  }, []);

  // History is also read by the screen above this tab. A hide or undo must
  // supersede older history responses without cancelling the rest of the grid.
  const fetchHistory = useCallback(async (forceRefresh = false) => {
    const session = getOfflineSession();
    const previous = historyRequestRef.current;
    if (!forceRefresh && previous?.pending && previous.session === session) {
      return previous.pending;
    }
    previous?.controller.abort();
    const controller = new AbortController();
    const request = { controller, session };
    historyRequestRef.current = request;
    try {
      request.pending = fetchCatalogWithCache('/api/history', {
        key: 'history',
        userId,
        serverUrl,
        ttlMs: DEFAULT_TTL_MS.history,
        forceRefresh,
        signal: controller.signal,
        transform: normalizeTracks,
        onData: (data) => {
          if (controller.signal.aborted || activeAccount.current !== account ||
              getOfflineSession() !== session || (session && !isOfflineSessionCurrent(session))) return;
          setHistory(Array.isArray(data) ? data : []);
          setIsLoading(false);
        },
      });
      await request.pending;
    } finally {
      request.pending = null;
    }
  }, [account, serverUrl, userId, setHistory]);

  // Загрузка данных библиотеки (избранное, плейлисты, история) со Stale-While-Revalidate кэшированием

  const fetchLibraryData = useCallback(
    async (forceRefresh = false) => {
      if (userId == null) {
        setFavorites([]);
        setPlaylists([]);
        setSavedAlbums([]);
        setSavedArtists([]);
        setHistory([]);
        setIsLoading(false);
        setIsRefreshing(false);
        if (libraryAbortRef.current) {
          libraryAbortRef.current.abort();
          libraryAbortRef.current = null;
        }
        return;
      }

      userGenerationRef.current += 1;
      const currentGeneration = userGenerationRef.current;

      if (libraryAbortRef.current) {
        libraryAbortRef.current.abort();
      }
      const controller = new AbortController();
      libraryAbortRef.current = controller;
      setCollectionStatus(status => status === 'ready' ? status : 'loading');

      const session = getOfflineSession();
      const canUpdate = () =>
        !controller.signal.aborted &&
        userGenerationRef.current === currentGeneration &&
        getOfflineSession() === session &&
        (!session || isOfflineSessionCurrent(session));
      try {
        await Promise.allSettled([
          (async () => {
            let snapshotTime = null;
            let projection = 0;
            const publish = async (tracks, current) => {
              const revision = ++projection;
              const ratings = session ? await getRatingOverlay(session).catch(() => null) : [];
              if (!ratings || !canUpdate() || revision !== projection || (current && !current())) return false;
              setFavorites(ratings.length ? overlayFavorites(tracks, ratings) : tracks);
              setIsLoading(false);
              return true;
            };
            if (session) {
              if (String(session.owner.userId) !== String(userId) ||
                  (serverUrl && session.owner.origin !== serverUrl)) return;
              const current = captureFavoritesSnapshotGuard(session);
              const snapshot = await readCollection(session, FAVORITES_COLLECTION).catch(() => null);
              if (!canUpdate()) return;
              if (Array.isArray(snapshot?.tracks) && await publish(snapshot.tracks, current)) {
                snapshotTime = snapshot.updatedAt ?? Infinity;
              }
              // The snapshot guard fences a rating refresh that completed while
              // this screen was still waiting on SQLite. Do not start a fallback
              // request under the new revision.
              if (current && !current()) return;
              if (!canUpdate()) return;
              const refreshed = await waitForOutboxDrain(session).catch(() => null);
              if (!canUpdate()) return;
              // A completed drain already fetched favorites after the last PUT.
              // Read the overlay again in case a rating arrived during that GET.
              if (refreshed?.isCurrent?.() && Array.isArray(refreshed.favorites)) {
                snapshotTime = Infinity;
                if (!forceRefresh && await publish(normalizeTracks(refreshed.favorites), refreshed.isCurrent)) return;
              }
            }
            if (!canUpdate()) return;
            const current = session && captureFavoritesSnapshotGuard(session);
            return fetchCatalogWithCache('/api/favorites', {
              key: 'favorites',
              userId,
              serverUrl: SERVER_URL,
              ttlMs: DEFAULT_TTL_MS.favorites,
              forceRefresh,
              signal: controller.signal,
              transform: normalizeTracks,
              onData: (data, { fromCache, savedAt } = {}) => {
                // An edit can be newer than SQLite, but a cached Home preview
                // must never roll back a reconciled like or a live response.
                if (fromCache && snapshotTime !== null && !(savedAt > snapshotTime)) return;
                return publish(Array.isArray(data) ? data : [], current);
              },
            });
          })(),
          Promise.all([
            fetchCatalogWithCache('/api/playlists', {
              key: 'playlists',
              userId,
              serverUrl: SERVER_URL,
              ttlMs: DEFAULT_TTL_MS.playlists,
              forceRefresh,
              signal: controller.signal,
              transform: normalizePlaylists,
              onData: (data) => {
                if (canUpdate()) {
                  setPlaylists(Array.isArray(data) ? data : []);
                  setIsLoading(false);
                }
              },
            }),
            ...[['albums', setSavedAlbums], ['artists', setSavedArtists]].map(async ([kind, setItems]) => {
              const response = await authFetch(`/api/${kind}/saved`, { signal: controller.signal });
              // Older servers only expose saved albums.
              const unsupported = kind === 'artists' && response.status === 404;
              if (!response.ok && !unsupported) throw new Error(`Saved ${kind} unavailable`);
              const items = unsupported ? [] : await response.json();
              if (canUpdate()) {
                setItems(Array.isArray(items) ? items : []);
                setIsLoading(false);
              }
            }),
          ]).then(
            () => { if (canUpdate()) setCollectionStatus('ready'); },
            () => { if (canUpdate()) setCollectionStatus('error'); },
          ),
          fetchHistory(forceRefresh),
        ]);
      } catch (err) {
        if (
          err?.name !== 'AbortError' &&
          !err?.message?.includes('AbortError')
        ) {
          console.warn(
            '[LibraryScreen] Failed to load user library data:',
            err?.message || err,
          );
        }
      } finally {
        if (canUpdate()) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [userId, serverUrl, setFavorites, setHistory, fetchHistory],
  );

  useEffect(() => {
    if (!canLoad) return;
    if (userId == null) {
      setFavorites([]);
      setPlaylists([]);
      setSavedAlbums([]);
      setSavedArtists([]);
      setHistory([]);
      setIsLoading(false);
      setIsRefreshing(false);
      return;
    }
    // Очищаем списки предыдущего пользователя при смене учетной записи
    setFavorites([]);
    setPlaylists([]);
    setSavedAlbums([]);
    setSavedArtists([]);
    setHistory([]);
    setIsLoading(true);
    fetchLibraryData(false);
    return () => {
      historyRequestRef.current?.controller.abort();
      historyRequestRef.current = null;
      if (libraryAbortRef.current) {
        libraryAbortRef.current.abort();
      }
    };
  }, [canLoad, fetchLibraryData, userId, setFavorites, setHistory]);

  useEffect(() => {
    if (canLoad && isActive && !wasActiveRef.current && userId != null) {
      fetchLibraryData();
    }
    wasActiveRef.current = isActive;
  }, [isActive, canLoad, fetchLibraryData, userId]);

  const onRefresh = useCallback(() => {
    setIsRefreshing(true);
    fetchLibraryData(true);
  }, [fetchLibraryData]);

  useEffect(() => {
    if (!canLoad || userId == null) return;
    const sub = DeviceEventEmitter.addListener('PUUK_HISTORY_CHANGED', change => {
      if (change.userId === userId) void fetchHistory(true).catch(() => {});
    });
    return () => sub.remove();
  }, [canLoad, fetchHistory, userId]);

  useEffect(() => {
    const refresh = () => {
      if (userId != null) {
        fetchLibraryData(true);
        refreshPins();
      }
    };
    const metadata = DeviceEventEmitter.addListener('PUUK_PLAYLIST_METADATA_CHANGED', refresh);
    const saved = DeviceEventEmitter.addListener('PUUK_LIBRARY_COLLECTION_CHANGED', refresh);
    return () => { metadata.remove(); saved.remove(); };
  }, [fetchLibraryData, refreshPins, userId]);

  const handleCreatePlaylist = useCallback(() => {
    Alert.prompt(
      translate('newPlaylist'),
      translate('newPlaylistPrompt'),
      [
        { text: translate('cancel'), style: 'cancel' },
        {
          text: translate('create'),
          onPress: async (name) => {
            const trimmed = name?.trim();
            if (!trimmed) return;
            try {
              const res = await authFetch('/api/playlists', {
                method: 'POST',
                body: { name: trimmed },
              });
              if (res.ok) {
                await removeCachedCatalog('playlists', {
                  userId: currentUser?.id,
                  serverUrl: SERVER_URL,
                });
                fetchLibraryData(true);
              } else {
                Alert.alert(translate('error'), translate('createPlaylistFailed'));
              }
            } catch (e) {
              Alert.alert(translate('error'), translate('createPlaylistNetworkError'));
            }
          },
        },
      ],
      'plain-text',
    );
  }, [fetchLibraryData, translate]);

  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(
      'PUUK_CREATE_PLAYLIST',
      handleCreatePlaylist,
    );
    return () => sub.remove();
  }, [handleCreatePlaylist]);

  // Track deleted from library (TrackEditScreen): drop it from local lists and cache
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(
      'PUUK_TRACK_DELETED',
      ({ id }) => {
        setFavorites((prev) => {
          const next = prev.filter((t) => !areTrackIdsEqual(t, id));
          setCachedCatalog('favorites', next, {
            userId: currentUser?.id,
            serverUrl: SERVER_URL,
          }).catch(() => {});
          return next;
        });
        setHistory((prev) => {
          const next = prev.filter((t) => !areTrackIdsEqual(t, id));
          setCachedCatalog('history', next, {
            userId: currentUser?.id,
            serverUrl: SERVER_URL,
          }).catch(() => {});
          return next;
        });
      },
    );
    return () => sub.remove();
  }, [currentUser?.id, setFavorites, setHistory]);

  // Track updated in library (TrackEditScreen): update in local lists and cache
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener(
      'PUUK_TRACK_UPDATED',
      (updated) => {
        setFavorites((prev) => {
          const next = prev.map((t) =>
            areTrackIdsEqual(t, updated) ? { ...t, ...updated } : t,
          );
          setCachedCatalog('favorites', next, {
            userId: currentUser?.id,
            serverUrl: SERVER_URL,
          }).catch(() => {});
          return next;
        });
        setHistory((prev) => {
          const next = prev.map((t) =>
            areTrackIdsEqual(t, updated) ? { ...t, ...updated } : t,
          );
          setCachedCatalog('history', next, {
            userId: currentUser?.id,
            serverUrl: SERVER_URL,
          }).catch(() => {});
          return next;
        });
      },
    );
    return () => sub.remove();
  }, [currentUser?.id, setFavorites, setHistory]);

  const selectPlaylistAction = useCallback((playlist, action) => {
    if (action === 'edit') {
      navigation.navigate('PlaylistEdit', { playlistId: playlist.id, playlistName: playlist.name });
    } else if (action === 'delete') {
      confirmDeletePlaylist(playlist, {
        translate,
        userId,
        onDeleted: () => {
          fetchLibraryData(true);
          refreshPins();
        },
      });
    }
  }, [navigation, translate, userId, fetchLibraryData, refreshPins]);

  const sortActions = librarySortLabels.map((id, index) => ({
    id,
    title: translate(id),
    state: index === sortIndex ? 'on' : 'off',
  }));
  const sortLabel = `${translate('librarySort')}, ${sortActions[sortIndex].title}`;
  const filterLabels = libraryFilters.map(({ label }) => translate(label));
  const compactSort = layoutWidth < (language === 'ru' ? 410 : 365) || fontScale > 1.15;
  const sortButtonContent = (
    <>
      <LibrarySymbol name="arrow.up.arrow.down" fallback="swap-vertical" size={15} color={secondaryControlLabel} />
      {!compactSort && <Text style={styles.sortText} numberOfLines={1}>{sortActions[sortIndex].title}</Text>}
    </>
  );
  const openSortOptions = () => {
    ActionSheetIOS.showActionSheetWithOptions({
      title: translate('librarySort'),
      options: [...sortActions.map(({ title }) => title), translate('cancel')],
      cancelButtonIndex: sortActions.length,
    }, (index) => {
      if (librarySortLabels[index]) setSortIndex(index);
    });
  };

  const renderCollection = useCallback((item, { pinIndex, floating = false, libraryKey } = {}) => {
    const compact = pinIndex != null || floating;
    const { key, type, entity, title } = item;
    const pinned = pins.has(key);
    const id = pinned ? 'unpin' : 'pin';
    const extraActions = [{ id, title: translate(id), image: pinned ? 'pin.slash' : 'pin' }];
    const moves = [];
    if (pinIndex != null) {
      if (pinIndex > 0) moves.push({ id: 'pinEarlier', image: 'arrow.up', target: featured[pinIndex - 1].key });
      if (pinIndex + 1 < featured.length) moves.push({ id: 'pinLater', image: 'arrow.down', target: featured[pinIndex + 1].key });
    }
    const onSelect = action => {
      const move = moves.find(entry => entry.id === action);
      if (move) movePinned(key, move.target);
      else if (action === id) togglePin(key);
      else if (entity && type === 'playlist') selectPlaylistAction(entity, action);
    };
    const menuProps = { extraActions, onSelect, libraryKey };
    if (moves.length) {
      extraActions.push(...moves.map(({ id, image }) => ({ id, image, title: translate(id) })));
      menuProps.accessibilityValue = { text: translate('pinPosition', { position: pinIndex + 1, count: featured.length }) };
      menuProps.accessibilityActions = moves.map(({ id }) => ({ name: id, label: translate(id) }));
      menuProps.onAccessibilityAction = event => onSelect(event.nativeEvent.actionName);
    }
    const card = {
      compact,
      floating,
      coverWidth,
      accentColor: actionColor,
      type: entity ? type : undefined,
      pinnedLabel: pinned ? translate('pinned') : null,
      title: type === 'playlist' ? title : musicLabel(title, translate),
    };
    if (!entity) {
      const isFavorites = key === 'favorites';
      const detail = isFavorites
        ? translate('trackCount', { count: favorites.length })
        : offline ? translate('libraryOfflineCount', { count: translate('trackCount', { count: offline.count }) }) : null;
      const symbol = isFavorites ? 'heart.fill' : 'arrow.down.circle';
      return (
        <LibraryCollectionCard
          {...card}
          menuProps={{ ...menuProps, preview: { title, subtitle: detail, symbol } }}
          detail={detail}
          cover={isFavorites ? favoritesCover : downloadsCover}
          symbol={symbol}
          fallback={isFavorites ? 'heart' : 'arrow-down-circle-outline'}
          onPress={isFavorites
            ? () => navigation.navigate('Playlist', { playlistId: 'favorites', playlistName: title })
            : () => navigation.navigate('Downloaded')}
        />
      );
    }
    if (type === 'artist') {
      return (
        <LibraryCollectionCard
          {...card}
          menuProps={{ ...menuProps, artist: entity }}
          detail={translate('artist')}
          cover={entity.artwork_url}
          symbol="music.mic"
          fallback="mic-outline"
          onPress={() => navigation.navigate('ArtistDetail', { artistId: entity.id })}
        />
      );
    }
    if (type === 'album') {
      return (
        <LibraryCollectionCard
          {...card}
          menuProps={{ ...menuProps, album: entity }}
          detail={musicLabel(entity.album_artist || entity.artist, translate)}
          cover={entity.coverArt}
          onPress={() => navigation.navigate('Album', { albumId: entity.id })}
        />
      );
    }
    extraActions.push(...playlistManagementActions.map(({ label, ...action }) => ({
      ...action, title: translate(label),
    })));
    const count = translate('trackCount', { count: entity.track_count ?? 0 });
    const detailLabel = entity.is_saved === false ? 'libraryPublicPlaylistDetail' : 'libraryPlaylistDetail';
    return (
      <LibraryCollectionCard
        {...card}
        menuProps={{ ...menuProps, playlist: entity, openTitle: translate('openPlaylist') }}
        detail={compact ? count : translate(detailLabel, { count })}
        cover={entity.coverArt}
        symbol="music.note.list"
        fallback="musical-notes-outline"
        onPress={() => navigation.navigate('Playlist', { playlistId: entity.id, playlistName: entity.name })}
      />
    );
  }, [coverWidth, translate, actionColor, navigation, pins, togglePin, movePinned, featured, selectPlaylistAction,
    favorites.length, offline?.count, favoritesCover, downloadsCover]);
  const renderCollectionPair = (pair) => (
    <View style={[styles.gridRow, styles.searchRow]}>
      {pair.map((item) => <GridCell key={item.key} item={item} renderCollection={renderCollection} />)}
    </View>
  );
  const savedFilters = (
    <View style={styles.filters}>
      {Platform.OS === 'ios' && UIManager.hasViewManagerConfig('RNCSegmentedControl') ? (
        <NativeSegmentedControl
          style={styles.nativeSegments}
          appearance="dark"
          values={filterLabels}
          selectedIndex={libraryFilters.findIndex(({ value }) => value === filter)}
          onChange={({ nativeEvent }) => {
            const selected = libraryFilters[nativeEvent.selectedSegmentIndex];
            if (selected) setFilter(selected.value);
          }}
        />
      ) : (
        <SavedControlSurface style={styles.segments}>
          {libraryFilters.map(({ value, label }) => (
            <TouchableOpacity
              key={value}
              accessibilityRole="button"
              accessibilityLabel={translate(label)}
              accessibilityState={{ selected: filter === value }}
              activeOpacity={0.65}
              onPress={() => setFilter(value)}
              style={[styles.filterButton, filter === value && styles.filterSelected]}
            >
              <Text
                style={[styles.filterText, filter === value && styles.filterSelectedText]}
                numberOfLines={1}
                adjustsFontSizeToFit
              >
                {translate(label)}
              </Text>
            </TouchableOpacity>
          ))}
        </SavedControlSurface>
      )}
      <SavedControlSurface style={styles.sortSurface}>
        {hasNativePreviewMenu() ? (
          <MenuView
            actions={sortActions}
            themeVariant="dark"
            shouldOpenOnLongPress={false}
            onPressAction={({ nativeEvent }) => {
              const index = librarySortLabels.indexOf(nativeEvent.event);
              if (index !== -1) setSortIndex(index);
            }}
          >
            <View style={styles.sortButton} accessibilityRole="button" accessibilityLabel={sortLabel}>
              {sortButtonContent}
            </View>
          </MenuView>
        ) : (
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={sortLabel}
            activeOpacity={0.65}
            style={styles.sortButton}
            onPress={openSortOptions}
          >
            {sortButtonContent}
          </TouchableOpacity>
        )}
      </SavedControlSurface>
    </View>
  );

  return (
    <View style={styles.container} onLayout={onLibraryLayout}>
      {!!currentUser && (
        <SearchBar
          accessibilityLabel={translate('librarySearch')}
          placeholder={translate('librarySearch')}
          value={query}
          onChangeText={setQuery}
        />
      )}
      {currentUser && searchTerm ? (
        <LibrarySearchResults
          key={JSON.stringify([currentUser.id, searchTerm])}
          term={searchTerm}
          bottomInset={bottomInset}
          featured={featured}
          collections={saved}
          collectionStatus={collectionStatus}
          onRetryCollections={onRefresh}
          favorites={favorites}
          downloads={offline?.tracks}
          renderCollectionPair={renderCollectionPair}
          listRef={listRef}
          currentTrack={currentTrack}
          onPlayTrack={onPlayTrack}
          onPressEllipsis={onPressEllipsis}
        />
      ) : isLoading ? (
        <View style={styles.scrollContent}>
          <TabContentPlaceholder library="full" />
        </View>
      ) : (
        <LibraryGrid
          key={JSON.stringify([serverUrl, userId])}
          listRef={listRef}
          data={gridItems}
          featured={featured}
          active={isActive}
          onMove={movePinned}
          onPin={pinAt}
          onUnpin={unpin}
          renderCollection={renderCollection}
          inset={gridInset}
          bottomInset={bottomInset}
          keyExtractor={collectionKey}
          columnWrapperStyle={styles.gridRow}
          refreshControl={
            <RefreshControl
              refreshing={isRefreshing}
              onRefresh={onRefresh}
              tintColor={actionColor}
            />
          }
          savedTitle={
            <Text accessibilityRole="header" style={[styles.sectionTitle, styles.savedTitle]}>
              {translate('librarySaved')}
            </Text>
          }
          savedFilters={savedFilters}
          ListEmptyComponent={currentUser && collectionStatus === 'loading' ? (
            <TabContentPlaceholder library="grid" />
          ) : (
            <Text style={styles.emptyText}>
              {translate(allPinned ? 'libraryAllPinned' : libraryFilters.find(({ value }) => value === filter).emptyLabel)}
            </Text>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: libraryColors.background,
  },
  scrollContent: {
    paddingHorizontal: gridInset,
    paddingTop: 8,
  },
  sectionTitle: {
    flexShrink: 1,
    fontSize: 17,
    fontWeight: '600',
    color: libraryColors.text,
  },
  groupedSurface: {
    backgroundColor: libraryColors.surface,
    borderRadius: 12,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  savedTitle: {
    marginBottom: 8,
  },
  filters: {
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
  },
  controlSurface: {
    borderRadius: 22,
    borderCurve: 'continuous',
    overflow: 'hidden',
  },
  nativeSegments: {
    flex: 1,
    minWidth: 0,
    height: 44,
  },
  segments: {
    flexDirection: 'row',
    flex: 1,
    minWidth: 0,
    padding: 3,
    gap: 2,
  },
  filterButton: {
    flexGrow: 1,
    flexShrink: 1,
    minHeight: 44,
    minWidth: 44,
    maxWidth: '100%',
    paddingHorizontal: 7,
    paddingVertical: 4,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 19,
    borderCurve: 'continuous',
  },
  filterText: {
    color: secondaryControlLabel,
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
  },
  filterSelected: {
    backgroundColor: Platform.OS === 'ios' ? PlatformColor('systemFill') : libraryColors.selectedSurface,
  },
  filterSelectedText: {
    color: controlLabel,
  },
  sortSurface: {
    flexShrink: 0,
  },
  sortButton: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 44,
    minWidth: 44,
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  sortText: {
    flexShrink: 1,
    color: controlLabel,
    fontSize: 13,
    fontWeight: '500',
  },
  gridRow: {
    marginHorizontal: -gridGap / 2,
    justifyContent: 'center',
  },
  searchRow: {
    flexDirection: 'row',
  },
  featuredCard: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: pinnedCardHeight,
    padding: 6,
    paddingRight: 8,
    gap: 8,
  },
  featuredCover: {
    width: featuredCoverSize,
    height: featuredCoverSize,
    borderRadius: 8,
    borderCurve: 'continuous',
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  featuredText: {
    flex: 1,
    gap: 3,
  },
  featuredTitle: {
    color: libraryColors.text,
    fontSize: 14,
    fontWeight: '600',
  },
  featuredSubtitleRow: {
    justifyContent: 'flex-start',
  },
  featuredDetail: {
    flexShrink: 1,
    color: libraryColors.secondaryText,
    fontSize: 12,
  },
  playlistCardCover: {
    aspectRatio: 1,
    borderRadius: 12,
    borderCurve: 'continuous',
    backgroundColor: libraryColors.surface,
    overflow: 'hidden',
    marginBottom: 7,
    justifyContent: 'center',
    alignItems: 'center',
  },
  playlistCardImage: {
    width: '100%',
    height: '100%',
  },
  artistCoverFrame: {
    borderRadius: '50%',
    borderCurve: 'circular',
    borderWidth: 1,
    borderColor: libraryColors.selectedSurface,
  },
  collectionSubtitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  playlistCardTitle: {
    color: libraryColors.text,
    fontSize: 15,
    fontWeight: '600',
    marginBottom: 2,
    textAlign: 'center',
  },
  playlistCardSubtitle: {
    flexShrink: 1,
    color: libraryColors.secondaryText,
    fontSize: 13,
    textAlign: 'center',
  },
  emptyText: {
    color: libraryColors.secondaryText,
    textAlign: 'center',
    paddingVertical: 26,
  },
});
