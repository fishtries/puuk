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
  FlatList,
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
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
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
  loadPinnedCollections,
  movePin,
  movePinnedCollection,
  togglePinnedCollection,
} from './pinnedCollections';
import PinnedGrid from './PinnedGrid';

const libraryFilters = [
  { value: 'all', label: 'libraryAll', emptyLabel: 'libraryEmpty' },
  { value: 'album', label: 'albums', emptyLabel: 'libraryNoAlbums' },
  { value: 'playlist', label: 'playlists', emptyLabel: 'libraryNoPlaylists' },
  { value: 'artist', label: 'artists', emptyLabel: 'libraryNoArtists' },
];
const gridInset = 20;
const gridGap = 12;
const collectionKey = item => item.key;
const collectionMenus = {
  album: AlbumPreviewMenu,
  artist: ArtistPreviewMenu,
  playlist: PlaylistPreviewMenu,
};
const featuredCoverSize = 48;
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
  accentColor, pinnedLabel, compact, hasHandle, onPress,
}) {
  const Menu = collectionMenus[type] ?? EntityPreviewMenu;
  const singleLineTitle = compact && !type;
  const narrow = hasHandle && coverWidth < 180;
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
      size={compact ? 26 : 32}
      color={!compact && type === 'playlist' ? libraryColors.secondaryText : accentColor}
    />
  );
  const subtitle = !!label && (
    <Text
      style={compact ? styles.featuredDetail : styles.playlistCardSubtitle}
      numberOfLines={type || !detail ? 1 : 2}
      adjustsFontSizeToFit={hasHandle && (!detail || type === 'artist')}
      minimumFontScale={0.85}
    >
      {label}
    </Text>
  );
  return (
    <Menu
      {...menuProps}
      accessibilityRole="button"
      accessibilityLabel={[title, pinnedLabel, detail].filter(Boolean).join(', ')}
      activeOpacity={0.7}
      onPress={onPress}
      style={compact && [styles.groupedSurface, styles.featuredCard, hasHandle && styles.withHandle]}
    >
      <View style={[
        compact ? styles.featuredCover : styles.playlistCardCover,
        narrow && styles.narrowFeaturedCover,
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
    </Menu>
  );
}

// Multi-column FlatList creates a new array for each pair on header updates.
const GridCell = React.memo(function GridCell({ item, renderCollection }) {
  return <View style={styles.gridCell}>{renderCollection(item)}</View>;
});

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
  const listViewport = useRef({ offset: 0, height: 0, bottomInset });
  const showGrid = !searchTerm && !isLoading;
  React.useLayoutEffect(() => {
    listViewport.current.bottomInset = bottomInset;
    if (!showGrid) listViewport.current.offset = 0;
  }, [showGrid, bottomInset]);
  const scrollGesture = useMemo(() => Gesture.Native(), []);
  const libraryAbortRef = useRef(null);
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

  const { featured, saved } = useMemo(() => {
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
    const saved = [];
    for (const item of [...builtIns, ...albums, ...artists, ...lists]) {
      if (pins.has(item.key)) pinned.set(item.key, item);
      else saved.push(item);
    }
    const featured = order.map(key => pinned.get(key)).filter(Boolean);
    const sort = sortIndex === 1
      ? (a, b) => (a.title ?? '').localeCompare(b.title ?? '', language, { sensitivity: 'base' })
      : (a, b) => (b.date ?? Number.MAX_SAFE_INTEGER) - (a.date ?? Number.MAX_SAFE_INTEGER);
    saved.sort((a, b) =>
      Number(a.entity?.is_saved === false) - Number(b.entity?.is_saved === false) || sort(a, b)
    );
    return { featured, saved };
  }, [savedAlbums, savedArtists, playlists, pins, order, sortIndex, language, translate]);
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
            if (session) {
              const snapshot = await readCollection(session, FAVORITES_COLLECTION).catch(() => null);
              if (!canUpdate()) return;
              if (snapshot) {
                const ratings = await getRatingOverlay(session);
                if (!canUpdate()) return;
                setFavorites(overlayFavorites(snapshot.tracks, ratings));
                setIsLoading(false);
              }
              await waitForOutboxDrain(session);
            }
            if (!canUpdate()) return;
            return fetchCatalogWithCache('/api/favorites', {
              key: 'favorites',
              userId,
              serverUrl: SERVER_URL,
              ttlMs: DEFAULT_TTL_MS.favorites,
              forceRefresh,
              signal: controller.signal,
              transform: normalizeTracks,
              onData: async (data) => {
                const projected = session
                  ? overlayFavorites(
                      Array.isArray(data) ? data : [],
                      await getRatingOverlay(session),
                    )
                  : data;
                if (canUpdate()) {
                  setFavorites(Array.isArray(projected) ? projected : []);
                  setIsLoading(false);
                }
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
          fetchCatalogWithCache('/api/history', {
            key: 'history',
            userId,
            serverUrl: SERVER_URL,
            ttlMs: DEFAULT_TTL_MS.history,
            forceRefresh,
            signal: controller.signal,
            transform: normalizeTracks,
            onData: (data) => {
              if (canUpdate()) {
                setHistory(Array.isArray(data) ? data : []);
                setIsLoading(false);
              }
            },
          }),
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
    [userId, setFavorites, setHistory],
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
    const sub = DeviceEventEmitter.addListener('PUUK_HISTORY_CHANGED', change => {
      if (change.userId === userId) fetchLibraryData(true);
    });
    return () => sub.remove();
  }, [fetchLibraryData, userId]);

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

  const renderCollection = useCallback((item, compact = false, hasHandle = false) => {
    const { key, type, entity, title } = item;
    const pinned = pins.has(key);
    const id = pinned ? 'unpin' : 'pin';
    const extraActions = [{ id, title: translate(id), image: pinned ? 'pin.slash' : 'pin' }];
    const menuProps = {
      extraActions,
      onSelect: action => {
        if (action === id) togglePin(key);
        else if (entity && type === 'playlist') selectPlaylistAction(entity, action);
      },
    };
    const card = {
      compact,
      hasHandle,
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
  }, [coverWidth, translate, actionColor, navigation, pins, togglePin, selectPlaylistAction,
    favorites.length, offline?.count, favoritesCover, downloadsCover]);
  const renderGridCell = useCallback(({ item }) => (
    <GridCell item={item} renderCollection={renderCollection} />
  ), [renderCollection]);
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
        <GestureDetector gesture={scrollGesture}>
          <FlatList
            ref={listRef}
            onLayout={({ nativeEvent }) => { listViewport.current.height = nativeEvent.layout.height; }}
            onScroll={({ nativeEvent }) => { listViewport.current.offset = nativeEvent.contentOffset.y; }}
            scrollEventThrottle={16}
            data={gridItems}
            numColumns={2}
            keyExtractor={collectionKey}
            columnWrapperStyle={styles.gridRow}
            renderItem={renderGridCell}
            contentContainerStyle={[
              styles.scrollContent,
              { paddingBottom: bottomInset + 16 },
            ]}
            showsVerticalScrollIndicator={false}
            refreshControl={
              <RefreshControl
                refreshing={isRefreshing}
                onRefresh={onRefresh}
                tintColor={actionColor}
              />
            }
            ListHeaderComponent={
              <>
                {featured.length > 0 && (
                  <PinnedGrid
                    key={JSON.stringify([serverUrl, userId])}
                    items={featured}
                    active={isActive}
                    renderCollection={renderCollection}
                    onMove={movePinned}
                    gap={gridGap}
                    listRef={listRef}
                    viewport={listViewport}
                    scrollGesture={scrollGesture}
                  />
                )}
                <Text accessibilityRole="header" style={[styles.sectionTitle, styles.savedTitle]}>
                  {translate('librarySaved')}
                </Text>
                {savedFilters}
              </>
            }
            ListEmptyComponent={currentUser && collectionStatus === 'loading' ? (
              <TabContentPlaceholder library="grid" />
            ) : (
              <Text style={styles.emptyText}>
                {translate(allPinned ? 'libraryAllPinned' : libraryFilters.find(({ value }) => value === filter).emptyLabel)}
              </Text>
            )}
          />
        </GestureDetector>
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
    marginBottom: 12,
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
  withHandle: {
    paddingRight: 28,
    gap: 6,
  },
  featuredCard: {
    flexDirection: 'row',
    alignItems: 'center',
    minHeight: 72,
    padding: 8,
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
  narrowFeaturedCover: {
    width: 40,
    height: 40,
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
  gridCell: {
    width: '50%',
    paddingHorizontal: gridGap / 2,
    paddingBottom: 18,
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
