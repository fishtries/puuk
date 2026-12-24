import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useCommittedCallback } from '../../hooks/useCommittedCallback';
import { authFetch, SERVER_URL } from '../../shared/api/api';
import { mergeTracks } from '../../shared/api/apiCache';
import { areTrackIdsEqual, getTrackId, normalizeTrack } from '../../shared/domain/trackAdapter';
import { useTranslation } from '../../shared/localization/useLanguage';
import { libraryColors, useLibraryAccent } from '../library/libraryTheme';
import SearchTrackCard from './SearchTrackCard';
import { useSearchHistory } from './useSearchHistory';

const trackKey = track => String(getTrackId(track));

export default function SearchTracksScreen({ route, currentTrack, isPlaying, onPlayTrack, onPressEllipsis }) {
  const { query } = route.params;
  const { save } = useSearchHistory();
  const translate = useTranslation();
  const accent = useLibraryAccent();
  const { bottom } = useSafeAreaInsets();
  const [tracks, setTracks] = useState([]);
  const [nextOffset, setNextOffset] = useState(0);
  const [status, setStatus] = useState('loading');
  const request = useRef(null);

  const load = useCallback(async (offset) => {
    if (request.current || offset == null) return;
    const controller = new AbortController();
    request.current = controller;
    setStatus('loading');
    try {
      const response = await authFetch(
        `/api/search/tracks?q=${encodeURIComponent(query)}&offset=${offset}`,
        { signal: controller.signal },
      );
      if (!response.ok) throw new Error('Search tracks unavailable');
      const page = await response.json();
      if (!Array.isArray(page.tracks) || !('next_offset' in page)) throw new Error('Invalid search page');
      if (controller.signal.aborted) return;
      const items = page.tracks.map((track) => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean);
      setTracks((previous) => mergeTracks(previous, items));
      setNextOffset(page.next_offset);
      setStatus('ready');
    } catch {
      if (!controller.signal.aborted) setStatus('error');
    } finally {
      if (request.current === controller) request.current = null;
    }
  }, [query]);

  useEffect(() => {
    load(0);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load]);

  const play = useCommittedCallback(track => {
    save(query, { type: 'track', item: track });
    onPlayTrack?.(track, { source: 'search' });
  });
  const currentId = getTrackId(currentTrack);
  const renderTrack = useCallback(({ item }) => {
    const current = areTrackIdsEqual(currentId, item);
    return (
      <SearchTrackCard
        track={item}
        current={current}
        playing={current && isPlaying}
        onPlayTrack={play}
        onPressEllipsis={onPressEllipsis}
      />
    );
  }, [currentId, isPlaying, play, onPressEllipsis]);

  return (
    <FlatList
      strictMode
      style={styles.screen}
      contentContainerStyle={[styles.content, { paddingBottom: bottom + (currentTrack ? 100 : 20) }]}
      data={tracks}
      keyExtractor={trackKey}
      renderItem={renderTrack}
      onEndReached={() => { if (status === 'ready') load(nextOffset); }}
      onEndReachedThreshold={0.45}
      ListHeaderComponent={<Text style={styles.query} numberOfLines={2}>{query}</Text>}
      ListEmptyComponent={status === 'ready' ? <Text style={styles.note}>{translate('noSearchResults')}</Text> : null}
      ListFooterComponent={status === 'error' ? (
        <View style={styles.footer}>
          <Text accessibilityRole="alert" style={styles.note}>{translate('searchFailed')}</Text>
          <TouchableOpacity accessibilityRole="button" onPress={() => load(nextOffset)} style={styles.retry}>
            <Text style={{ color: accent }}>{translate('tryAgain')}</Text>
          </TouchableOpacity>
        </View>
      ) : status === 'loading' ? <ActivityIndicator color={accent} style={styles.footer} /> : null}
    />
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: libraryColors.background },
  content: { paddingHorizontal: 20 },
  query: { color: libraryColors.secondaryText, fontSize: 15, paddingVertical: 12 },
  note: { color: libraryColors.secondaryText, textAlign: 'center' },
  footer: { alignItems: 'center', paddingVertical: 14 },
  retry: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 },
});
