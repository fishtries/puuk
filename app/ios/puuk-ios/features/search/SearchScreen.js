import { useTranslation } from '../../shared/localization/useLanguage';
import { musicLabel } from '../../shared/localization/musicLabel';
import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  ActivityIndicator,
  Keyboard,
  Platform,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useCommittedCallback } from '../../hooks/useCommittedCallback';
import SearchBar from '../../shared/components/SearchBar';
import TabContentPlaceholder from '../../shared/components/TabContentPlaceholder';
import SearchTrackCard from './SearchTrackCard';
import { useSearchHistory, findingKey } from './useSearchHistory';
import { LinearGradient } from 'expo-linear-gradient';
import AlbumPreviewMenu from '../../shared/components/AlbumPreviewMenu';
import ArtistPreviewMenu from '../../shared/components/ArtistPreviewMenu';
import CoverImage from '../../shared/media/CoverImage';
import Animated, {
  FadeIn,
  FadeInRight,
  FadeOut,
} from 'react-native-reanimated';
import { authFetch, SERVER_URL } from '../../shared/api/api';
import {
  getSettings,
  addSettingsListener,
} from '../../shared/storage/settings';
import {
  areTrackIdsEqual,
  getTrackId,
  normalizeTrack,
} from '../../shared/domain/trackAdapter';
import { createGenreScroll, GenreMixSearchSection } from './GenreMixScreens';
import { searchGenreStyles } from '../../shared/api/genreMixes';

const emptyResults = { tracks: [], albums: [], artists: [], bestMatch: null };
const previewTrackCount = 3;
const albumCoverSize = 126;
const artistId = (artist) => artist.artist_id ?? artist.id;
const AnimatedTouchable = Animated.createAnimatedComponent(TouchableOpacity);
const historyEntering = FadeIn.duration(180);
const historyExiting = FadeOut.duration(140);

// ─── Artist Card ──────────────────────────────────────────────────────────
const ArtistCard = ({ artist, onPress, index, accentColor, translate }) => (
  <ArtistPreviewMenu
    artist={artist}
    as={AnimatedTouchable}
    entering={FadeInRight.delay(index * 35).duration(300)}
    style={styles.artistCard}
    activeOpacity={0.7}
    onPress={() => onPress(artist)}
    accessibilityRole="button"
    accessibilityLabel={translate('artistCard', { name: musicLabel(artist.name, translate) })}
    testID={`artist-card-${artist.artist_id || artist.id}`}
  >
    <View style={styles.artistAvatar}>
      {(artist.artwork_url || artist.coverArt) ? (
        <CoverImage source={artist.artwork_url || artist.coverArt} style={styles.artistImage} />
      ) : (
        <View style={styles.artistPlaceholder}>
          <Ionicons name="person" size={32} color={accentColor} />
        </View>
      )}
    </View>
    <Text style={styles.artistName} numberOfLines={1} ellipsizeMode="tail">
      {musicLabel(artist.name, translate)}
    </Text>
  </ArtistPreviewMenu>
);

// ─── Album Card ───────────────────────────────────────────────────────────
const AlbumCard = ({ album, onPress, index, translate }) => (
  <AlbumPreviewMenu
    as={AnimatedTouchable}
    album={album}
    entering={FadeInRight.delay(index * 35).duration(300)}
    style={styles.albumCard}
    activeOpacity={0.7}
    onPress={() => onPress(album)}
    accessibilityRole="button"
    accessibilityLabel={translate('albumCard', {
      title: musicLabel(album.title, translate),
      artist: musicLabel(album.artist, translate),
    })}
    testID={`album-card-${album.id}`}
  >
    <View style={styles.albumCoverContainer}>
      <CoverImage source={album.coverArt} style={styles.albumImage} previewWidth={albumCoverSize} />
    </View>
    <Text style={styles.albumTitle} numberOfLines={1} ellipsizeMode="tail">
      {musicLabel(album.title, translate)}
    </Text>
    <Text style={styles.albumArtist} numberOfLines={1} ellipsizeMode="tail">
      {musicLabel(album.artist, translate)}
    </Text>
  </AlbumPreviewMenu>
);

function SearchEntity({ type, item, featured, onPress, translate }) {
  const isAlbum = type === 'album';
  const title = musicLabel(isAlbum ? item.title : item.name, translate);
  const detail = isAlbum ? musicLabel(item.album_artist || item.artist, translate) : null;
  const image = item.artwork_url || item.coverArt;
  const accessibilityLabel = isAlbum
    ? translate('albumCard', { title, artist: detail })
    : translate('artistCard', { name: title });
  const pressProps = { onPress: () => onPress(item), activeOpacity: 0.7, accessibilityRole: 'button', accessibilityLabel };
  const contents = featured ? (
    <>
      {image && <CoverImage source={image} style={StyleSheet.absoluteFill} />}
      <LinearGradient
        colors={['rgba(0,0,0,0.12)', 'rgba(0,0,0,0.88)']}
        style={StyleSheet.absoluteFill}
        pointerEvents="none"
      />
      <View style={styles.featuredText}>
        <Text style={styles.entityDetail} numberOfLines={1}>{translate(type)}{isAlbum && detail ? ` · ${detail}` : ''}</Text>
        <Text style={styles.featuredTitle} numberOfLines={2}>{title}</Text>
      </View>
      <Ionicons name="chevron-forward" size={19} color="#FFF" />
    </>
  ) : (
    <>
      <CoverImage source={image} style={[styles.findingCover, !isAlbum && styles.artistFindingCover]} />
      <View style={styles.entityText}>
        <Text style={styles.entityTitle} numberOfLines={1}>{title}</Text>
        <Text style={styles.entityDetail} numberOfLines={1}>{translate(type)}{isAlbum && detail ? ` · ${detail}` : ''}</Text>
      </View>
      <Ionicons name="chevron-forward" size={19} color="#AEAEB2" />
    </>
  );
  const style = featured ? styles.featured : styles.findingRow;
  return isAlbum ? (
    <AlbumPreviewMenu album={item} style={style} {...pressProps}>{contents}</AlbumPreviewMenu>
  ) : (
    <ArtistPreviewMenu artist={item} style={style} {...pressProps}>{contents}</ArtistPreviewMenu>
  );
}

function fallbackBestMatch(results, query) {
  const fold = (value) => value?.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() ?? '';
  const term = fold(query);
  const named = [
    ...results.tracks.map((item) => ({ type: 'track', id: getTrackId(item), name: item.title })),
    ...results.albums.map((item) => ({ type: 'album', id: item.id, name: item.title })),
    ...results.artists.map((item) => ({ type: 'artist', id: artistId(item), name: item.name })),
  ];
  const exact = named.filter((item) => fold(item.name) === term);
  if (exact.length) return exact.length === 1 ? exact[0] : null;
  const prefixes = term.length >= 2 ? named.filter((item) => fold(item.name).startsWith(term)) : [];
  return prefixes.length === 1 ? prefixes[0] : null;
}

// ─── Main SearchScreen ─────────────────────────────────────────────
export default function SearchScreen({
  bottomInset = 0,
  navigation,
  onPlayTrack,
  onPressEllipsis,
  currentTrack,
  isPlaying,
  onOpenGenre,
  returningGenreId,
  genreCatalog = null,
  genreCatalogLoading = false,
  genreCatalogError = false,
  genreOffline = false,
  isFocused = true,
  onRetryGenreCatalog,
}) {
  const translate = useTranslation();
  const [accentColor, setAccentColor] = useState(
    () => getSettings().accentColor || '#FFDAB9',
  );
  const [searchQuery, setSearchQuery] = useState('');
  // The keyboard can close while the user is still browsing search history.
  const [searchActive, setSearchActive] = useState(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [searchVisible, setSearchVisible] = useState(isFocused);
  const [results, setResults] = useState(emptyResults);
  const { history, isRestoring, save, clear } = useSearchHistory();
  const [clearError, setClearError] = useState(false);
  const [isSearching, setIsSearching] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [searchError, setSearchError] = useState(null);
  const [genreScroll] = useState(createGenreScroll);

  const searchTimerRef = useRef(null);
  const searchInputRef = useRef(null);
  const scrollViewRef = useRef(null);
  const abortControllerRef = useRef(null);
  const latestRequestIdRef = useRef(0);
  const matchedGenreStyles = useMemo(() => searchGenreStyles(genreCatalog, searchQuery), [genreCatalog, searchQuery]);

  useEffect(() => {
    const unsub = addSettingsListener((s) => {
      if (s.accentColor) setAccentColor(s.accentColor);
    });
    return unsub;
  }, []);

  useEffect(() => {
    const unsubscribePress = navigation.addListener('tabPress', () => {
      if (!navigation.isFocused()) {
        Keyboard.dismiss();
        return;
      }
      scrollViewRef.current?.scrollTo({ y: 0, animated: true });
      searchInputRef.current?.focus();
    });
    setSearchVisible(navigation.isFocused?.() ?? isFocused);
    const unsubscribeFocus = navigation.addListener('focus', () => setSearchVisible(true));
    const unsubscribeBlur = navigation.addListener('blur', () => {
      setSearchActive(false);
      setSearchVisible(false);
      searchInputRef.current?.blur();
      setInputFocused(false);
    });
    return () => {
      unsubscribePress();
      unsubscribeFocus();
      unsubscribeBlur();
    };
  }, [navigation, isFocused]);

  useEffect(() => {
    const hidden = Keyboard.addListener('keyboardDidHide', () => {
      if (searchInputRef.current?.isFocused()) searchInputRef.current.blur();
    });
    return () => hidden.remove();
  }, []);

  // Cleanup timer and abort in-flight fetch on unmount
  useEffect(() => {
    return () => {
      if (searchTimerRef.current) clearTimeout(searchTimerRef.current);
      if (abortControllerRef.current) abortControllerRef.current.abort();
      latestRequestIdRef.current += 1;
    };
  }, []);

  const cancelSearch = useCallback(() => {
    clearTimeout(searchTimerRef.current);
    abortControllerRef.current?.abort();
    latestRequestIdRef.current += 1;
  }, []);

  const performSearch = useCallback(async (query) => {
    const trimmed = query.trim();
    if (!trimmed) return;
    cancelSearch();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const requestId = latestRequestIdRef.current;
    setIsSearching(true);
    setSearchError(null);
    try {
      const response = await authFetch(
        `/api/search?q=${encodeURIComponent(trimmed)}&limit=30`,
        { signal: controller.signal },
      );
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (requestId !== latestRequestIdRef.current) return;
      const parsed = {
        tracks: (Array.isArray(data) ? data : data?.tracks ?? [])
          .map((track) => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean),
        albums: data?.albums ?? [],
        artists: data?.artists ?? [],
      };
      setResults({
        ...parsed,
        bestMatch: data?.best_match === undefined ? fallbackBestMatch(parsed, trimmed) : data.best_match,
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      console.warn('Search error:', error);
      setResults(emptyResults);
      setSearchError(true);
    } finally {
      if (requestId === latestRequestIdRef.current) {
        setIsSearching(false);
        setHasSearched(true);
      }
    }
  }, [cancelSearch]);

  const handleSearchChange = useCallback((text) => {
    cancelSearch();
    setSearchQuery(text);
    setHasSearched(false);
    setSearchError(null);
    const hasText = Boolean(text.trim());
    setIsSearching(hasText);
    scrollViewRef.current?.scrollTo({ y: 0, animated: false });
    if (hasText) {
      setSearchActive(true);
      searchTimerRef.current = setTimeout(() => performSearch(text), 350);
    }
  }, [cancelSearch, performSearch]);

  const handleClearSearch = useCallback(() => {
    handleSearchChange('');
    setSearchActive(true);
    searchInputRef.current?.focus();
  }, [handleSearchChange]);

  const handleCancelSearch = useCallback(() => {
    handleSearchChange('');
    setSearchActive(false);
    setInputFocused(false);
    searchInputRef.current?.blur();
    Keyboard.dismiss();
  }, [handleSearchChange]);

  const submitQuery = (query) => {
    if (!query.trim()) return;
    save(query);
    Keyboard.dismiss();
    performSearch(query);
  };

  const handleTrackPress = useCommittedCallback((track) => {
    save(searchQuery, { type: 'track', item: track });
    Keyboard.dismiss();
    onPlayTrack?.(track, { source: 'search' });
  });

  const handleAlbumPress = (album) => {
    save(searchQuery, { type: 'album', item: album });
    Keyboard.dismiss();
    navigation.navigate('Album', { albumId: album.id, albumTitle: album.title, coverArt: album.coverArt });
  };

  const handleArtistPress = (artist) => {
    const id = artistId(artist);
    if (id == null) return;
    save(searchQuery, { type: 'artist', item: artist });
    Keyboard.dismiss();
    navigation.navigate('ArtistDetail', { artistId: id });
  };

  const totalResults = results.tracks.length + results.albums.length + results.artists.length;
  const groups = [
    { type: 'track', items: results.tracks, id: getTrackId, onPress: handleTrackPress },
    { type: 'album', items: results.albums, id: (album) => album.id, onPress: handleAlbumPress },
    { type: 'artist', items: results.artists, id: artistId, onPress: handleArtistPress },
  ];
  const bestGroup = groups.find(({ type }) => type === results.bestMatch?.type);
  const bestItem = bestGroup?.items.find((item) => String(bestGroup.id(item)) === String(results.bestMatch.id));
  const remaining = (group) => group.items.filter((item) => item !== bestItem);
  const [tracks, albums, artists] = groups.map(remaining);
  const renderTrack = (track) => {
    const current = areTrackIdsEqual(currentTrack, track);
    return (
      <SearchTrackCard
        key={String(getTrackId(track))}
        track={track}
        current={current}
        playing={current && isPlaying}
        accentColor={accentColor}
        style={styles.trackRow}
        onPlayTrack={handleTrackPress}
        onPressEllipsis={onPressEllipsis}
      />
    );
  };
  const renderEntity = (type, item, featured = false) => (
    <SearchEntity
      key={findingKey({ type, item })}
      type={type}
      item={item}
      featured={featured}
      translate={translate}
      onPress={type === 'album' ? handleAlbumPress : handleArtistPress}
    />
  );
  const heading = (label) => <Text accessibilityRole="header" style={styles.sectionTitle}>{translate(label)}</Text>;
  const hasHistory = history.queries.length > 0 || history.findings.length > 0;
  const hasQuery = Boolean(searchQuery.trim());
  const showStart = !hasQuery && !searchActive;
  const showHistory = !hasQuery && searchActive;
  const historyHeader = (title, label, section) => (
    <View style={styles.historyHeader}>
      <Text accessibilityRole="header" style={[styles.sectionTitle, styles.historyTitle]}>
        {translate(title)}
      </Text>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={translate(label)}
        onPress={async () => setClearError(!(await clear(section)))}
        style={styles.clearHistoryButton}
      >
        <Text style={{ color: accentColor }}>{translate('clear')}</Text>
      </TouchableOpacity>
    </View>
  );

  return (
    <View style={styles.container}>
      {/* ── Search Bar ── */}
      <SearchBar
        ref={searchInputRef}
        value={searchQuery}
        onChangeText={handleSearchChange}
        onClear={handleClearSearch}
        placeholder={translate('searchPlaceholder')}
        accessibilityLabel={translate('searchMusic')}
        onFocus={() => {
          setSearchActive(true);
          setInputFocused(true);
        }}
        onBlur={() => setInputFocused(false)}
        onSubmitEditing={() => submitQuery(searchQuery)}
        showCancel={searchActive || hasQuery}
        onCancel={handleCancelSearch}
        accentColor={accentColor}
      />

      {/* ── Content ── */}
      <ScrollView
        ref={scrollViewRef}
        style={styles.scrollView}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: inputFocused ? 16 : bottomInset + 16 },
        ]}
        showsVerticalScrollIndicator={false}
        onScroll={genreScroll.onScroll}
        scrollEventThrottle={100}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
        alwaysBounceVertical
        automaticallyAdjustKeyboardInsets
      >
        {showHistory && isRestoring && <TabContentPlaceholder />}
        {showHistory && clearError && (
          <Text accessibilityRole="alert" style={styles.historyError}>
            {translate('searchClearHistoryFailed')}
          </Text>
        )}
        {showHistory && !isRestoring && !hasHistory && !clearError && (
          <Animated.View
            entering={historyEntering}
            exiting={historyExiting}
            style={styles.historyEmpty}
            testID="search-history-empty"
          >
            <Text style={styles.historyEmptyText}>{translate('searchInstructions')}</Text>
          </Animated.View>
        )}
        {showHistory && !isRestoring && hasHistory && (
          <>
            {history.queries.length > 0 && (
              <Animated.View
                entering={historyEntering}
                exiting={historyExiting}
                style={styles.sectionBlock}
              >
                {historyHeader('searchHistory', 'searchClearHistory', 'queries')}
                {history.queries.map((query) => (
                  <TouchableOpacity
                    key={query}
                    style={styles.queryRow}
                    accessibilityRole="button"
                    accessibilityLabel={translate('repeatSearch', { query })}
                    onPress={() => {
                      scrollViewRef.current?.scrollTo({ y: 0, animated: false });
                      setSearchQuery(query);
                      submitQuery(query);
                    }}
                  >
                    <Ionicons name="time-outline" size={19} color="#AEAEB2" />
                    <Text numberOfLines={1} style={[styles.entityTitle, styles.entityText]}>{query}</Text>
                    <Ionicons name="chevron-forward" size={17} color="#AEAEB2" />
                  </TouchableOpacity>
                ))}
              </Animated.View>
            )}
            {history.findings.length > 0 && (
              <Animated.View
                entering={historyEntering}
                exiting={historyExiting}
                style={styles.sectionBlock}
              >
                {historyHeader('searchRecentFindings', 'searchClearRecentFindings', 'findings')}
                {history.findings.map(({ type, item }) => type === 'track' ? renderTrack(item) : renderEntity(type, item))}
              </Animated.View>
            )}
          </>
        )}
        {showStart && <GenreMixSearchSection catalog={genreCatalog} loading={genreCatalogLoading} error={genreCatalogError} offline={genreOffline} onRetry={onRetryGenreCatalog} onOpen={onOpenGenre} returningGenreId={returningGenreId} genreScroll={genreScroll} isActive={searchVisible} />}
        {!!searchQuery.trim() && matchedGenreStyles.length > 0 && (
          <View style={styles.sectionBlock} testID="genre-style-results">
            <Text accessibilityRole="header" style={styles.sectionTitle}>{translate('genreMixStyles')}</Text>
            {matchedGenreStyles.map((style) => {
              const label = (getSettings().language === 'ru' ? style.name_ru : style.name_en) || style.name_en || style.name_ru;
              return <TouchableOpacity key={style.id} style={styles.queryRow} accessibilityRole="button" accessibilityLabel={label} onPress={() => onOpenGenre?.(style)}>
                <Ionicons name="musical-note" size={19} color={accentColor} />
                <Text numberOfLines={1} style={[styles.entityTitle, styles.entityText]}>{label}</Text>
                <Ionicons name="chevron-forward" size={17} color="#AEAEB2" />
              </TouchableOpacity>;
            })}
          </View>
        )}

        {/* Loading */}
        {isSearching && (
          <Animated.View
            entering={FadeIn.duration(200)}
            style={styles.loadingState}
          >
            <ActivityIndicator color={accentColor} size="small" />
            <Text style={styles.loadingText}>{translate('searching')}</Text>
          </Animated.View>
        )}

        {!isSearching && !searchError && hasSearched && totalResults > 0 && (
          <View style={styles.resultsWrapper}>
            {bestItem && (
              <View style={styles.sectionBlock}>
                {heading('searchBestMatch')}
                {bestGroup.type === 'track' ? renderTrack(bestItem) : renderEntity(bestGroup.type, bestItem, true)}
              </View>
            )}
            {tracks.length > 0 && (
              <View style={styles.sectionBlock}>
                <View style={styles.sectionHeader}>
                  {heading('tracks')}
                  {tracks.length > previewTrackCount && (
                    <TouchableOpacity
                      accessibilityRole="button"
                      style={styles.allTracksButton}
                      onPress={() => {
                        save(searchQuery);
                        Keyboard.dismiss();
                        navigation.navigate('SearchTracks', { query: searchQuery.trim() });
                      }}
                    >
                      <Text style={{ color: accentColor }}>{translate('searchAllTracks')}</Text>
                      <Ionicons name="chevron-forward" size={15} color={accentColor} />
                    </TouchableOpacity>
                  )}
                </View>
                {tracks.slice(0, previewTrackCount).map(renderTrack)}
              </View>
            )}
            {albums.length > 0 && (
              <View style={styles.sectionBlock}>
                {heading('albums')}
                <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.horizontalScroll}>
                  {albums.map((album, index) => (
                    <AlbumCard key={album.id} album={album} onPress={handleAlbumPress} index={index} translate={translate} />
                  ))}
                </ScrollView>
              </View>
            )}
            {artists.length > 0 && (
              <View style={styles.sectionBlock}>
                {heading('artists')}
                <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={styles.horizontalScroll}>
                  {artists.map((artist, index) => (
                    <ArtistCard key={artistId(artist)} artist={artist} onPress={handleArtistPress} index={index} accentColor={accentColor} translate={translate} />
                  ))}
                </ScrollView>
              </View>
            )}
          </View>
        )}

        {/* Empty results */}
        {!isSearching && !searchError && hasSearched && totalResults === 0 && matchedGenreStyles.length === 0 && (
          <Animated.View
            entering={FadeIn.duration(400)}
            style={styles.emptyState}
            testID="empty-state"
          >
            <Ionicons name="musical-notes-outline" size={48} color="#333" />
            <Text style={styles.emptyTitle}>{translate('noSearchResults')}</Text>
            <Text style={styles.emptyHint}>{translate('searchSuggestions')}</Text>
          </Animated.View>
        )}

        {/* Error state */}
        {!isSearching && !!searchError && (
          <Animated.View
            entering={FadeIn.duration(400)}
            style={styles.errorState}
            testID="error-state"
            accessibilityRole="alert"
          >
            <Ionicons name="alert-circle-outline" size={48} color="#8e8e93" />
            <Text style={styles.errorTitle}>{translate('searchUnavailable')}</Text>
            <Text style={styles.errorHint}>{translate('searchFailed')}</Text>
            <TouchableOpacity
              style={styles.retryButton}
              onPress={() => performSearch(searchQuery)}
              accessibilityRole="button"
              accessibilityLabel={translate('retrySearch')}
              hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            >
              <Text style={[styles.retryText, { color: accentColor }]}>{translate('tryAgain')}</Text>
            </TouchableOpacity>
          </Animated.View>
        )}
      </ScrollView>
    </View>
  );
}

// ─── Styles ────────────────────────────────────────────────────────
const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },
  // ── Scroll ──
  scrollView: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    paddingHorizontal: 20,
  },
  trackRow: {
    paddingLeft: 0,
  },

  // ── Section ──
  resultsWrapper: {
    marginTop: 4,
  },
  sectionBlock: {
    marginBottom: 24,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: '600',
    color: '#ffffff',
    letterSpacing: -0.3,
    marginBottom: 12,
  },
  sectionHeader: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between', gap: 12 },
  historyHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  historyTitle: { flexShrink: 1, marginBottom: 0 },
  clearHistoryButton: {
    minWidth: 44,
    minHeight: 44,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 6,
  },
  historyError: { color: '#FF9491', marginVertical: 8 },
  historyEmpty: {
    paddingTop: 32,
    paddingHorizontal: 16,
    alignItems: 'center',
  },
  historyEmptyText: {
    color: '#8E8E93',
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  allTracksButton: { flexDirection: 'row', gap: 4, minHeight: 44, alignItems: 'center', paddingLeft: 8 },
  queryRow: {
    flexDirection: 'row', alignItems: 'center', minHeight: 44, paddingVertical: 6, gap: 12,
    borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: '#323234',
  },
  featured: {
    minHeight: 116, borderRadius: 13, borderCurve: 'continuous', overflow: 'hidden', backgroundColor: '#252426',
    flexDirection: 'row', alignItems: 'flex-end', padding: 14,
  },
  featuredText: { flex: 1, gap: 4 },
  featuredTitle: { fontSize: 26, letterSpacing: -0.6, fontWeight: '700', color: '#FFF' },
  findingRow: { minHeight: 68, flexDirection: 'row', alignItems: 'center', gap: 9 },
  findingCover: { width: 50, height: 50, borderRadius: 8 },
  artistFindingCover: { borderRadius: 25 },
  entityText: { flex: 1 },
  entityTitle: { color: '#F6F6F7', fontSize: 15, fontWeight: '600' },
  entityDetail: { color: '#C4C4C8', fontSize: 13, marginTop: 1 },
  horizontalScroll: {
    gap: 14,
    paddingBottom: 4,
  },

  // ── Artist Card ──
  artistCard: {
    width: 96,
    alignItems: 'center',
  },
  artistAvatar: {
    width: 78,
    height: 78,
    borderRadius: 39,
    overflow: 'hidden',
    backgroundColor: '#1c1c22',
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#2c2c36',
  },
  artistImage: {
    width: '100%',
    height: '100%',
  },
  artistPlaceholder: {
    width: '100%',
    height: '100%',
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#1c1917',
  },
  artistName: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600',
    textAlign: 'center',
    width: '100%',
  },

  // ── Album Card ──
  albumCard: {
    width: albumCoverSize,
  },
  albumCoverContainer: {
    width: albumCoverSize,
    height: albumCoverSize,
    borderRadius: 14,
    backgroundColor: '#1c1c22',
    overflow: 'hidden',
    marginBottom: 8,
    position: 'relative',
    borderWidth: 1,
    borderColor: '#2a2a34',
  },
  albumImage: {
    width: '100%',
    height: '100%',
  },
  albumTitle: {
    color: '#ffffff',
    fontSize: 13,
    fontWeight: '600',
    marginBottom: 2,
    width: '100%',
  },
  albumArtist: {
    color: '#8E8E93',
    fontSize: 11,
    width: '100%',
  },

  // ── Loading ──
  loadingState: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingTop: 60,
    gap: 10,
  },
  loadingText: {
    color: '#8e8e93',
    fontSize: 14,
  },

  // ── Empty ──
  emptyState: {
    alignItems: 'center',
    paddingTop: 80,
    gap: 8,
    paddingHorizontal: 20,
  },
  emptyTitle: {
    fontSize: 18,
    color: '#8e8e93',
    fontWeight: '600',
    marginTop: 8,
  },
  emptyHint: {
    fontSize: 13,
    color: '#8E8E93',
    textAlign: 'center',
    lineHeight: 18,
  },

  // ── Error ──
  errorState: {
    alignItems: 'center',
    paddingTop: 80,
    gap: 8,
    paddingHorizontal: 20,
  },
  errorTitle: {
    fontSize: 18,
    color: '#ff453a',
    fontWeight: '600',
    marginTop: 8,
  },
  errorHint: {
    fontSize: 13,
    color: '#8e8e93',
    textAlign: 'center',
    lineHeight: 18,
  },
  retryButton: {
    marginTop: 12,
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 8,
    backgroundColor: '#1c1c22',
    borderWidth: 1,
    borderColor: '#2c2c36',
  },
  retryText: {
    fontSize: 14,
    fontWeight: '600',
  },
});
