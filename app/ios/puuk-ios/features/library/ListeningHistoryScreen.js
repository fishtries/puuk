import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Alert, DeviceEventEmitter, FlatList, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { authFetch, getAuthSessionGeneration, SERVER_URL } from '../../shared/api/api';
import { fetchCatalogWithCache, removeCachedCatalog, DEFAULT_TTL_MS } from '../../shared/api/apiCache';
import { areTrackIdsEqual, getTrackId, normalizeTrack } from '../../shared/domain/trackAdapter';
import { useLanguage, useTranslation } from '../../shared/localization/useLanguage';
import { useLibraryListening } from './LibraryListeningContext';
import { libraryColors, useLibraryAccent } from './libraryTheme';
import TrackCard, { TrackCardContext } from '../../shared/components/TrackCard';
import { translateMessage } from '../../shared/localization/translations';

// Adjacent plays often share a calendar day. Keep one label per screen,
// checking local time on every read so a time-zone change still takes effect.
function calendarLabel(language) {
  let day;
  let label;
  return date => {
    const current = date.toDateString();
    if (day !== current) {
      label = date.toLocaleDateString(language, { day: 'numeric', month: 'short' });
      day = current;
    }
    return label;
  };
}

function formatRelativeTime(dateStr, language, formatDate) {
  if (!dateStr) return '';
  try {
    const utcDate = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dateStr)
      ? dateStr.replace(' ', 'T') + 'Z' : dateStr;
    const date = new Date(utcDate);
    if (!Number.isFinite(date.getTime())) return '';
    const now = new Date();
    const diffSec = Math.floor((now - date) / 1000);

    if (diffSec < 60) return translateMessage('justNow', language);
    if (diffSec < 3600) return translateMessage('minutesAgo', language, { count: Math.floor(diffSec / 60) });
    if (diffSec < 86400) return translateMessage('hoursAgo', language, { count: Math.floor(diffSec / 3600) });
    if (diffSec < 172800) return translateMessage('yesterday', language);
    return formatDate(date);
  } catch (e) {
    return '';
  }
}

const isPage = (page) => Array.isArray(page?.items) && 'next_cursor' in page;
const historyKey = track => track.history_id == null ? `recent-${getTrackId(track)}` : String(track.history_id);

function normalizePage(page) {
  return {
    ...page,
    items: page.items.map((track) => normalizeTrack(track, { serverUrl: SERVER_URL })).filter(Boolean),
  };
}

const HistoryTrack = React.memo(function HistoryTrack({ track, toggleVisibility, translate, ...props }) {
  const swipeRemove = useMemo(() => track.history_id != null ? {
    icon: 'trash', color: '#b10620', label: translate('removeHistoryEntry'), caption: translate('remove'),
    onPress: () => toggleVisibility(track, false).catch(() => Alert.alert(translate('removeFailed'))),
  } : undefined, [track, toggleVisibility, translate]);
  return <TrackCard {...props} track={track} swipe={track.history_id != null} swipeRemove={swipeRemove} />;
});

export default function ListeningHistoryScreen({ userId, currentTrack, isPlaying, onPlayTrack, onPressEllipsis }) {
  const translate = useTranslation();
  const language = useLanguage();
  const accentColor = useLibraryAccent();
  const { bottom } = useSafeAreaInsets();
  const { history, favorites, toggleFavorite } = useLibraryListening();
  const likedIds = useMemo(() => new Set(favorites.map((track) => String(getTrackId(track)))), [favorites]);
  const [page, setPage] = useState(null);
  const [loading, setLoading] = useState(null);
  const [failedRequest, setFailedRequest] = useState(null);
  const request = useRef(null);

  const load = useCallback(async (cursor = null, forceRefresh = false) => {
    if (userId == null || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setLoading(forceRefresh && !cursor ? 'refresh' : 'load');
    setFailedRequest(null);
    try {
      if (!cursor) {
        const result = await fetchCatalogWithCache('/api/history/plays', {
          key: 'history-plays', userId, serverUrl: SERVER_URL, ttlMs: DEFAULT_TTL_MS.history,
          forceRefresh, signal: controller.signal, validate: isPage, transform: normalizePage,
          onData: (data, meta) => {
            if (!controller.signal.aborted) {
              setPage((previous) => meta?.fromCache && previous ? previous : data);
            }
          },
        });
        if (result?.error) throw result.error;
      } else {
        const query = new URLSearchParams(cursor);
        const response = await authFetch(`/api/history/plays?${query}`, { signal: controller.signal });
        if (!response.ok) throw new Error('History page unavailable');
        const next = await response.json();
        if (!isPage(next)) throw new Error('Invalid history page');
        if (!controller.signal.aborted) {
          const normalized = normalizePage(next);
          setPage((previous) => ({
            items: [...previous.items, ...normalized.items],
            next_cursor: next.next_cursor,
          }));
        }
      }
    } catch {
      if (!controller.signal.aborted) setFailedRequest({ cursor });
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(null);
      }
    }
  }, [userId]);

  useEffect(() => {
    load();
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [load]);

  useEffect(() => {
    const deleted = DeviceEventEmitter.addListener('PUUK_TRACK_DELETED', ({ id }) => {
      setPage((current) => current && ({
        ...current, items: current.items.filter((item) => !areTrackIdsEqual(item, id)),
      }));
    });
    const updated = DeviceEventEmitter.addListener('PUUK_TRACK_UPDATED', (track) => {
      setPage((current) => current && ({
        ...current, items: current.items.map((item) => areTrackIdsEqual(item, track)
          ? { ...item, ...track, history_id: item.history_id, played_at: item.played_at } : item),
      }));
    });
    return () => { deleted.remove(); updated.remove(); };
  }, []);

  const showUndo = useContext(TrackCardContext)?.showUndo;
  const [hidden, setHidden] = useState(() => new Set());
  useEffect(() => {
    const sub = DeviceEventEmitter.addListener('PUUK_HISTORY_CHANGED', change => {
      if (change.userId !== userId) return;
      const { item, visible } = change;
      setHidden(previous => {
        const next = new Set(previous);
        if (visible) next.delete(item.history_id);
        else next.add(item.history_id);
        return next;
      });
      if (visible) {
        setPage(previous => {
          if (!previous || previous.items.some(row => row.history_id === item.history_id)) return previous;
          return { ...previous, items: [...previous.items, item].sort((a, b) =>
            Date.parse(b.played_at) - Date.parse(a.played_at) || b.history_id - a.history_id) };
        });
      }
    });
    return () => sub.remove();
  }, [userId]);
  const toggleVisibility = useCallback(async (item, visible) => {
    const generation = getAuthSessionGeneration();
    const response = await authFetch(`/api/history/plays/${item.history_id}`, {
      method: 'PUT', body: { visible },
    });
    if (!response.ok) throw new Error();
    if (generation !== getAuthSessionGeneration()) return;
    await Promise.all(['history', 'history-plays'].map(key =>
      removeCachedCatalog(key, { userId, serverUrl: SERVER_URL })));
    if (generation !== getAuthSessionGeneration()) return;
    DeviceEventEmitter.emit('PUUK_HISTORY_CHANGED', { userId, item, visible });
    if (!visible) showUndo?.('historyEntryRemoved', () => toggleVisibility(item, true));
  }, [showUndo, userId]);
  const items = page?.items ?? history;
  const tracks = useMemo(() => hidden.size ? items.filter(item => !hidden.has(item.history_id)) : items,
    [items, hidden]);
  const currentId = getTrackId(currentTrack);
  const formatDate = useMemo(() => calendarLabel(language), [language]);
  // Keep checking relative time on list updates, even when the item itself is unchanged.
  const renderTrack = useCallback(({ item }) => {
    const current = areTrackIdsEqual(currentId, item);
    return (
      <HistoryTrack
        track={item}
        toggleVisibility={toggleVisibility}
        translate={translate}
        meta={formatRelativeTime(item.played_at, language, formatDate)}
        current={current}
        playing={current && isPlaying}
        liked={likedIds.has(String(getTrackId(item)))}
        accentColor={accentColor}
        onPress={onPlayTrack}
        onFavorite={toggleFavorite}
        onPressEllipsis={onPressEllipsis}
      />
    );
  }, [currentId, toggleVisibility, translate, language, formatDate, isPlaying, likedIds, accentColor, onPlayTrack, toggleFavorite, onPressEllipsis]);

  return (
    <FlatList
      style={styles.screen}
      contentContainerStyle={[styles.list, { paddingBottom: bottom + (currentTrack ? 100 : 20) }]}
      data={tracks}
      keyExtractor={historyKey}
      renderItem={renderTrack}
      refreshing={loading === 'refresh'}
      onRefresh={() => load(null, true)}
      onEndReached={() => { if (page?.next_cursor && !failedRequest) load(page.next_cursor); }}
      onEndReachedThreshold={0.4}
      ListEmptyComponent={page && !failedRequest && <Text style={styles.note}>{translate('historyEmpty')}</Text>}
      ListFooterComponent={failedRequest ? (
        <View style={styles.status}>
          <Text style={styles.note}>{translate('historyLoadFailed')}</Text>
          <TouchableOpacity accessibilityRole="button" onPress={() => load(failedRequest.cursor, true)} style={styles.retry}>
            <Text style={{ color: accentColor }}>{translate('retry')}</Text>
          </TouchableOpacity>
        </View>
      ) : loading === 'load' ? <ActivityIndicator color={accentColor} /> : null}
    />
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: libraryColors.background },
  list: { paddingHorizontal: 20, paddingTop: 12 },
  note: { color: libraryColors.secondaryText, textAlign: 'center', marginVertical: 12 },
  status: { alignItems: 'center' },
  retry: { minHeight: 44, paddingHorizontal: 16, justifyContent: 'center' },
});
