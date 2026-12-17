import React, { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { authFetch, SERVER_URL } from '../../shared/api/api';
import { mergeTracks } from '../../shared/api/apiCache';
import TrackCard from '../../shared/components/TrackCard';
import { areTrackIdsEqual, getTrackId, normalizeTrack } from '../../shared/domain/trackAdapter';
import { useTranslation } from '../../shared/localization/useLanguage';
import { libraryColors, useLibraryAccent } from './libraryTheme';

const matches = (value, term) => Boolean(value?.toLowerCase().includes(term));

export default function LibrarySearchResults({
  bottomInset = 0,
  term, featured, collections, collectionStatus, onRetryCollections,
  favorites, downloads, renderCollectionPair, listRef,
  currentTrack, onPlayTrack, onPressEllipsis,
}) {
  const translate = useTranslation();
  const accent = useLibraryAccent();
  const [request, setRequest] = useState({ offset: 0 });
  const [tracks, setTracks] = useState([]);
  const [nextOffset, setNextOffset] = useState(null);
  const [status, setStatus] = useState('loading');

  // Changing the account or query unmounts these results and cancels all pages.
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const path = `/api/library/search/tracks?q=${encodeURIComponent(term)}&offset=${request.offset}`;
        const response = await authFetch(path, { signal: controller.signal });
        if (!response.ok) throw new Error('Library search failed');
        const page = await response.json();
        const results = page.tracks.map((track) => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean);
        if (controller.signal.aborted) return;
        setTracks((previous) => previous.concat(results));
        setNextOffset(page.next_offset);
        setStatus('ready');
      } catch {
        if (!controller.signal.aborted) setStatus('error');
      }
    };
    const timer = setTimeout(load, request.offset === 0 ? 250 : 0);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [term, request]);

  const localTracks = useMemo(() => [...favorites, ...(downloads ?? [])].filter((track) =>
    matches(track.title, term) || matches(track.artist, term) ||
    track.artists?.some((artist) => matches(artist.name, term))), [term, favorites, downloads]);
  const foundTracks = useMemo(() => mergeTracks(localTracks, tracks), [localTracks, tracks]);

  const rows = [];
  const matchingCollections = [...featured, ...collections].filter(({ title, entity }) =>
    matches(title, term) || matches(entity?.album_artist || entity?.artist, term));
  if (matchingCollections.length) {
    rows.push({ key: 'libraryCollections', type: 'heading' });
    for (let i = 0; i < matchingCollections.length; i += 2) {
      const pair = matchingCollections.slice(i, i + 2);
      rows.push({ key: `pair-${pair[0].key}`, type: 'pair', pair });
    }
  }
  if (foundTracks.length) {
    rows.push({ key: 'tracks', type: 'heading' });
    for (const track of foundTracks) rows.push({ key: `track-${getTrackId(track)}`, type: 'track', track });
  }

  const renderItem = ({ item }) => {
    if (item.type === 'heading') {
      return <Text accessibilityRole="header" style={styles.heading}>{translate(item.key)}</Text>;
    }
    if (item.type === 'pair') return renderCollectionPair(item.pair);
    return (
      <TrackCard
        track={item.track}
        current={areTrackIdsEqual(item.track, currentTrack)}
        onPress={onPlayTrack}
        onPressEllipsis={onPressEllipsis}
      />
    );
  };
  const loading = status === 'loading' || collectionStatus === 'loading';
  const showError = status === 'error' || collectionStatus === 'error';
  function loadPage(offset) {
    setStatus('loading');
    setRequest({ offset });
  }
  function retry() {
    if (collectionStatus === 'error') onRetryCollections();
    if (status === 'error') loadPage(request.offset);
  }
  let footer = null;
  if (loading) {
    footer = <ActivityIndicator style={styles.activity} color={accent} />;
  } else if (showError || nextOffset != null) {
    footer = (
      <View>
        {showError && <Text style={styles.message}>{translate('librarySearchIncomplete')}</Text>}
        <TouchableOpacity
          accessibilityRole="button"
          style={styles.action}
          onPress={showError ? retry : () => loadPage(nextOffset)}
        >
          <Text style={{ color: accent }}>{translate(showError ? 'retry' : 'libraryMoreTracks')}</Text>
        </TouchableOpacity>
      </View>
    );
  }
  return (
    <FlatList
      ref={listRef}
      data={rows}
      keyExtractor={(item) => item.key}
      renderItem={renderItem}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag"
      automaticallyAdjustKeyboardInsets
      contentContainerStyle={[styles.results, { paddingBottom: bottomInset + 16 }]}
      ListEmptyComponent={!loading && !showError ? <Text style={styles.message}>{translate('noSearchResults')}</Text> : null}
      ListFooterComponent={footer}
    />
  );
}

const styles = StyleSheet.create({
  results: { paddingHorizontal: 20 },
  heading: { color: libraryColors.text, fontSize: 17, fontWeight: '600', marginVertical: 8 },
  message: { color: libraryColors.secondaryText, textAlign: 'center', marginTop: 24 },
  activity: { marginVertical: 20 },
  action: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});
