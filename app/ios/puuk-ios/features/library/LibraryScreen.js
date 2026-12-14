import { useCollectionCover } from '../../shared/media/collectionCover';
import { markTabTrace } from '../../shared/diagnostics/tabTrace';
import { useLanguage, useTranslation } from '../../shared/localization/useLanguage';
import { musicLabel } from '../../shared/localization/musicLabel';
import { chunkTracksIntoColumns } from '../catalog/RecentlyListenedSection';
import { useLibraryListening } from './LibraryListeningContext';
import LibrarySearchResults from './LibrarySearchResults';
import { libraryColors, useLibraryAccent } from './libraryTheme';
import AlbumPreviewMenu from '../../shared/components/AlbumPreviewMenu';
import ArtistPreviewMenu from '../../shared/components/ArtistPreviewMenu';
import PlaylistPreviewMenu from '../../shared/components/PlaylistPreviewMenu';
import EntityPreviewMenu, { hasNativePreviewMenu } from '../../shared/components/EntityPreviewMenu';
import TabContentPlaceholder from '../../shared/components/TabContentPlaceholder';
import TrackCard from '../../shared/components/TrackCard';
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
  TextInput,
  StyleSheet,
  Platform,
  PlatformColor,
  UIManager,
  TouchableOpacity,
  FlatList,
  ScrollView,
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
  getTrackId,
  areTrackIdsEqual,
  normalizeTrack,
} from '../../shared/domain/trackAdapter';

const playlistActions = [
  { id: 'open', label: 'openPlaylist', image: 'arrow.up.right' },
  ...playlistManagementActions,
];
const libraryFilters = [
  { value: 'all', label: 'libraryAll', emptyLabel: 'libraryEmpty' },
  { value: 'album', label: 'albums', emptyLabel: 'libraryNoAlbums' },
  { value: 'playlist', label: 'playlists', emptyLabel: 'libraryNoPlaylists' },
  { value: 'artist', label: 'artists', emptyLabel: 'libraryNoArtists' },
];
const gridInset = 20;
const gridGap = 12;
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

function LibraryCollectionCard({ title, detail, cover, coverWidth, artist, symbol, fallback, accentColor, onPress }) {
  const Menu = artist ? ArtistPreviewMenu : EntityPreviewMenu;
  return (
    <Menu
      {...(artist ? { artist } : { preview: { title, subtitle: detail, symbol } })}
      accessibilityRole="button"
      accessibilityLabel={detail ? `${title}, ${detail}` : title}
      activeOpacity={0.7}
      onPress={onPress}
    >
      <View style={[styles.playlistCardCover, artist && styles.artistCoverFrame]}>
        {cover ? (
          <CoverImage source={cover} style={styles.playlistCardImage} previewWidth={coverWidth} />
        ) : (
          <LibrarySymbol name={symbol} fallback={fallback} size={32} color={accentColor} />
        )}
      </View>
      <Text style={styles.playlistCardTitle} numberOfLines={2}>{title}</Text>
      {!!detail && <Text style={styles.playlistCardSubtitle} numberOfLines={2}>{detail}</Text>}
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
  const { favorites, setFavorites, history, setHistory } = useLibraryListening();
  const { width, fontScale } = useWindowDimensions();
  const [layoutWidth, setLayoutWidth] = useState(width);
  const onLibraryLayout = useCallback(({ nativeEvent: { layout } }) => {
    if (layout.width > 0) setLayoutWidth(layout.width);
  }, []);
  const coverWidth = (layoutWidth - 2 * gridInset - gridGap) / 2;
  const recentColumns = useMemo(() => chunkTracksIntoColumns(history.slice(0, 8)), [history]);
  const columnWidth = recentColumns.length > 1 ? Math.round((width - 40) * 0.90) : width - 40;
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

  const collections = useMemo(() => {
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
    const sort = sortIndex === 1
      ? (a, b) => (a.title ?? '').localeCompare(b.title ?? '', language, { sensitivity: 'base' })
      : (a, b) => b.date - a.date;
    return [...albums, ...artists, ...lists].sort((a, b) =>
      Number(a.entity.is_saved === false) - Number(b.entity.is_saved === false) || sort(a, b));
  }, [savedAlbums, savedArtists, playlists, sortIndex, language]);
  const gridItems = useMemo(() => filter === 'all' ? collections
    : collections.filter((item) => item.type === filter), [collections, filter]);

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
      if (userId != null) fetchLibraryData(true);
    };
    const metadata = DeviceEventEmitter.addListener('PUUK_PLAYLIST_METADATA_CHANGED', refresh);
    const saved = DeviceEventEmitter.addListener('PUUK_LIBRARY_COLLECTION_CHANGED', refresh);
    return () => { metadata.remove(); saved.remove(); };
  }, [fetchLibraryData, userId]);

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

  const handlePlaylistLongPress = (playlist) => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options: [
          translate('cancel'),
          ...playlistManagementActions.map(({ label }) => translate(label)),
        ],
        destructiveButtonIndex: 2,
        cancelButtonIndex: 0,
        title: playlist.name,
      },
      (buttonIndex) =>
        selectPlaylistAction(
          playlist,
          playlistManagementActions[buttonIndex - 1]?.id,
        ),
    );
  };

  const selectPlaylistAction = (playlist, action) => {
    if (action === 'edit') {
      navigation.navigate('PlaylistEdit', { playlistId: playlist.id, playlistName: playlist.name });
    } else if (action === 'delete') {
      confirmDeletePlaylist(playlist, { translate, userId, onDeleted: () => fetchLibraryData(true) });
    }
  };

  const renderAlbumCard = (album) => (
    <AlbumPreviewMenu
      album={album}
      accessibilityRole="button"
      activeOpacity={0.7}
      onPress={() => navigation.navigate('Album', { albumId: album.id })}
    >
      <View style={styles.playlistCardCover}>
        <CoverImage source={album.coverArt} style={styles.playlistCardImage} previewWidth={coverWidth} />
      </View>
      <Text style={styles.playlistCardTitle} numberOfLines={2}>{musicLabel(album.title, translate)}</Text>
      <Text style={styles.playlistCardSubtitle} numberOfLines={1}>{musicLabel(album.album_artist || album.artist, translate)}</Text>
    </AlbumPreviewMenu>
  );

  // ─── Playlist Card Render ────────────────────────────────────
  const renderPlaylistCard = (playlist) => (
    <PlaylistPreviewMenu
      playlist={playlist}
      actions={playlistActions.map(({ label, ...action }) => ({ ...action, title: translate(label) }))}
      onSelect={(action) => selectPlaylistAction(playlist, action)}
      accessibilityRole="button"
      activeOpacity={0.7}
      onPress={() =>
        navigation.navigate('Playlist', {
          playlistId: playlist.id,
          playlistName: playlist.name,
        })
      }
      onOpenFallback={() => handlePlaylistLongPress(playlist)}
    >
      <View style={styles.playlistCardCover}>
        {playlist.coverArt ? (
          <CoverImage source={playlist.coverArt} style={styles.playlistCardImage} previewWidth={coverWidth} />
        ) : (
          <LibrarySymbol name="music.note.list" fallback="musical-notes-outline" size={32} />
        )}
      </View>
      <Text style={styles.playlistCardTitle} numberOfLines={2}>
        {playlist.name}
      </Text>
      <Text style={styles.playlistCardSubtitle} numberOfLines={1}>
        {translate(playlist.is_saved === false ? 'libraryPublicPlaylistDetail' : 'libraryPlaylistDetail', {
          count: translate('trackCount', { count: playlist.track_count ?? 0 }),
        })}
      </Text>
    </PlaylistPreviewMenu>
  );

  const sortActions = librarySortLabels.map((id, index) => ({
    id,
    title: translate(id),
    state: index === sortIndex ? 'on' : 'off',
  }));
  const sortLabel = `${translate('librarySort')}, ${sortActions[sortIndex].title}`;
  const filterLabels = libraryFilters.map(({ label }) => translate(label));
  const compactSort = width < (language === 'ru' ? 410 : 365) || fontScale > 1.15;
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

  const favoritesTitle = translate('favorites');
  const featured = [
    {
      key: 'favorites',
      title: favoritesTitle,
      detail: translate('trackCount', { count: favorites.length }),
      cover: favoritesCover,
      symbol: 'heart.fill',
      fallback: 'heart',
      onPress: () => navigation.navigate('Playlist', { playlistId: 'favorites', playlistName: favoritesTitle }),
    },
    {
      key: 'downloaded',
      title: translate('downloaded'),
      detail: offline ? translate('libraryOfflineCount', { count: translate('trackCount', { count: offline.count }) }) : null,
      cover: downloadsCover,
      symbol: 'arrow.down.circle',
      fallback: 'arrow-down-circle-outline',
      onPress: () => navigation.navigate('Downloaded'),
    },
  ];

  const renderCollection = (item) => {
    if (item.type === 'artist') {
      return (
        <LibraryCollectionCard
          coverWidth={coverWidth}
          artist={item.entity}
          title={item.title}
          detail={translate('artist')}
          cover={item.entity.artwork_url}
          symbol="music.mic"
          fallback="mic-outline"
          accentColor={actionColor}
          onPress={() => navigation.navigate('ArtistDetail', { artistId: item.entity.id })}
        />
      );
    }
    if (item.type === 'album') return renderAlbumCard(item.entity);
    if (item.type === 'playlist') return renderPlaylistCard(item.entity);
    const { key, ...card } = item;
    return <LibraryCollectionCard {...card} coverWidth={coverWidth} accentColor={actionColor} />;
  };
  const renderCollectionPair = (pair) => (
    <View style={[styles.gridRow, styles.featuredRow]}>
      {pair.map((item) => <View key={item.key} style={styles.gridCell}>{renderCollection(item)}</View>)}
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
        <View style={[styles.groupedSurface, styles.searchField]}>
          <LibrarySymbol name="magnifyingglass" fallback="search" size={18} />
          <TextInput
            accessibilityLabel={translate('librarySearch')}
            placeholder={translate('librarySearch')}
            placeholderTextColor={libraryColors.secondaryText}
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            clearButtonMode="always"
            autoCorrect={false}
            autoCapitalize="none"
            returnKeyType="search"
            keyboardAppearance="dark"
          />
        </View>
      )}
      {currentUser && searchTerm ? (
        <LibrarySearchResults
          key={JSON.stringify([currentUser.id, searchTerm])}
          term={searchTerm}
          featured={featured}
          collections={collections}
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
          <TabContentPlaceholder covers />
        </View>
      ) : (
        <FlatList
          ref={listRef}
          data={gridItems}
          numColumns={2}
          keyExtractor={(item) => item.key}
          columnWrapperStyle={styles.gridRow}
          renderItem={({ item }) => (
            <View style={styles.gridCell}>
              {renderCollection(item)}
            </View>
          )}
          contentContainerStyle={[
            styles.scrollContent,
            { paddingBottom: currentTrack ? 100 : 70 },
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
              {renderCollectionPair(featured)}
              {history.length > 0 && (
                <View style={styles.historySection}>
                  <View style={styles.sectionHeader}>
                    <Text accessibilityRole="header" style={styles.sectionTitle}>
                      {translate('recentlyListened')}
                    </Text>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel={translate('libraryAllHistory')}
                      onPress={() => navigation.navigate('ListeningHistory')}
                      style={styles.historyToggle}
                    >
                      <Text style={[styles.historyToggleText, { color: actionColor }]}>
                        {translate('libraryAllHistory')}
                      </Text>
                    </TouchableOpacity>
                  </View>
                  <ScrollView
                    horizontal
                    scrollsToTop={false}
                    directionalLockEnabled
                    showsHorizontalScrollIndicator={false}
                    scrollEnabled={recentColumns.length > 1}
                    snapToInterval={columnWidth + 8}
                    decelerationRate="fast"
                    contentContainerStyle={styles.recentColumns}
                  >
                    {recentColumns.map((pair) => (
                      <View key={String(getTrackId(pair[0]))} style={[styles.recentList, { width: columnWidth }]}>
                        {pair.map((track) => (
                          <TrackCard
                            key={String(getTrackId(track))}
                            testID={`library-recent-track-${getTrackId(track)}`}
                            track={track}
                            current={areTrackIdsEqual(track, currentTrack)}
                            onPress={onPlayTrack}
                            onPressEllipsis={onPressEllipsis}
                            style={styles.groupedSurface}
                            swipe={false}
                          />
                        ))}
                      </View>
                    ))}
                  </ScrollView>
                </View>
              )}
              <Text accessibilityRole="header" style={[styles.sectionTitle, styles.savedTitle]}>
                {translate('librarySaved')}
              </Text>
              {savedFilters}
            </>
          }
          ListEmptyComponent={currentUser && collectionStatus === 'loading' ? (
            <TabContentPlaceholder covers />
          ) : (
            <Text style={styles.emptyText}>
              {translate(libraryFilters.find(({ value }) => value === filter).emptyLabel)}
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
  searchField: {
    marginHorizontal: 20,
    marginTop: 6,
    marginBottom: 8,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  searchInput: {
    flex: 1,
    minHeight: 44,
    color: libraryColors.text,
    fontSize: 17,
  },
  scrollContent: {
    paddingHorizontal: gridInset,
    paddingTop: 8,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    gap: 8,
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
  historySection: {
    marginBottom: 16,
  },
  historyToggle: {
    minHeight: 44,
    justifyContent: 'center',
    paddingLeft: 8,
  },
  historyToggleText: {
    fontSize: 13,
    fontWeight: '500',
  },
  recentColumns: {
    gap: 8,
  },
  recentList: {
    gap: 0,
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
  featuredRow: {
    flexDirection: 'row',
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
  playlistCardTitle: {
    color: libraryColors.text,
    fontSize: 15,
    fontWeight: '600',
    marginBottom: 2,
    textAlign: 'center',
  },
  playlistCardSubtitle: {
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
