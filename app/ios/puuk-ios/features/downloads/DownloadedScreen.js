import { useCollectionCover } from '../../shared/media/collectionCover';
import React, { useContext, useLayoutEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  AppState,
  Platform,
  SectionList,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useIsFocused } from '@react-navigation/native';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import TrackCard, { TrackCardContext } from '../../shared/components/TrackCard';
import EntityPreviewMenu from '../../shared/components/EntityPreviewMenu';
import CoverImage, { DEFAULT_COVER } from '../../shared/media/CoverImage';
import { useCommittedCallback } from '../../hooks/useCommittedCallback';
import { getOfflineCoverUri } from '../../offline/artwork';
import { subscribeOfflineIndex } from '../../offline/session';
import { removeOfflineCollection } from '../../offline/collections';
import { isOfflineSessionCurrent, removeDownloadedTrack } from '../../offline';
import { musicLabel } from '../../shared/localization/musicLabel';
import { useLanguage, useTranslation } from '../../shared/localization/useLanguage';
import { libraryColors, useLibraryAccent } from '../library/libraryTheme';
import useDownloaded from './useDownloaded';

const DESTRUCTIVE_RED = '#FF453A';
const DIVIDER_COLOR = '#2C2C2E';
const coverEvents = new Set(['cover', 'missing', 'version', 'cache-cleared']);

export const formatBytes = (bytes, ru = false) => {
  const amount = ((bytes || 0) / 1024 ** 3).toFixed(2);
  if (!ru) return `${amount} GiB`;
  const grouped = amount.replace(/\B(?=(\d{3})+\.)/g, '\u00a0');
  return `${grouped.replace('.', ',')} ГиБ`;
};

export function reasonText(reason, ru) {
  const messages = {
    queued: ['Queued', 'В очереди'],
    transferring: ['Downloading', 'Загрузка'],
    verifying: ['Verifying', 'Проверка'],
    failed: ['Download failed', 'Ошибка загрузки'],
    cancelled: ['Download cancelled', 'Загрузка отменена'],
    ready: ['Ready', 'Готово'],
    space: ['Waiting for space', 'Ожидание свободного места'],
    network: ['Waiting for network', 'Ожидание сети'],
    retry: ['Waiting to retry', 'Ожидание повторной попытки'],
    unsupported: [
      'Downloads are not supported in this build',
      'Загрузки не поддерживаются в этой сборке',
    ],
    unavailable: ['Currently unavailable', 'Сейчас недоступно'],
    'insufficient-candidates': [
      'Not enough recommendations',
      'Недостаточно рекомендаций',
    ],
  };
  return messages[reason]?.[ru ? 1 : 0] || '';
}

function stateBadgeProps(state, accentColor) {
  if (state === 'failed') {
    return { name: 'alert-circle-outline', color: DESTRUCTIVE_RED };
  }
  if (state === 'transferring' || state === 'verifying') {
    return { name: 'cloud-download-outline', color: accentColor };
  }
  return { name: 'time-outline', color: libraryColors.secondaryText };
}

function clampRatio(value, total) {
  if (!total || total <= 0) return 0;
  return Math.max(0, Math.min(1, (value || 0) / total));
}

// Share a lookup between a collection header and its mounted rows. The source
// URL includes the track ID and any version. Never retain a scrolled-out file.
function createMountedCovers(session) {
  const entries = new Map();
  let paused = false;

  function update(entry, failed) {
    const { uri, listeners } = entry;
    const local = isOfflineSessionCurrent(session) ? getOfflineCoverUri(uri) : null;
    // A still-present corrupt file would be selected again by CoverImage for
    // an unversioned URL. Wait for a file event or reactivation before retry.
    const broken = local && local === failed;
    const source = broken ? DEFAULT_COVER : local ?? uri;
    if (entry.value?.source === source) return;
    const value = { session, uri, source };
    if (local && !broken) {
      value.local = local;
      value.onError = () => {
        if (entry.value === value && listeners.size) update(entry, local);
      };
    }
    entry.value = value;
    listeners.forEach(listener => listener(value));
  }

  function refresh() {
    entries.forEach(entry => update(entry));
  }

  return {
    session,
    observe(uri, listener) {
      if (typeof uri !== 'string' || !uri) return;
      let entry = entries.get(uri);
      if (!entry) {
        const trackId = uri.split(/[?#]/, 1)[0].split('/').pop();
        entry = { uri, trackId, listeners: new Set() };
        entries.set(uri, entry);
        update(entry);
      }
      entry.listeners.add(listener);
      listener(entry.value);
      return () => {
        entry.listeners.delete(listener);
        if (!entry.listeners.size) entries.delete(uri);
      };
    },
    listen() {
      if (paused) refresh();
      const subscription = AppState.addEventListener('change', state => {
        if (state === 'active') refresh();
      });
      const unsubscribe = subscribeOfflineIndex(event => {
        if (!coverEvents.has(event.type)) return;
        if (event.session && !isOfflineSessionCurrent(event.session)) return;
        if (event.type === 'cache-cleared') return refresh();
        const id = String(event.mediaKey?.trackId ?? event.trackId);
        for (const entry of entries.values()) {
          if (entry.trackId === id) update(entry);
        }
      });
      return () => {
        paused = true;
        subscription.remove();
        unsubscribe();
      };
    },
  };
}

function useDownloadedCover(covers, uri) {
  const [value, setValue] = useState(null);
  useLayoutEffect(() => covers.observe(uri, setValue), [covers, uri]);
  if (!uri || typeof uri !== 'string') return { source: uri };
  return value?.session === covers.session && value?.uri === uri
    ? value
    : { source: DEFAULT_COVER };
}

const DownloadedSectionHeader = React.memo(function DownloadedSectionHeader({
  collection,
  title,
  navigation,
  ru,
  accentColor,
  favoritesCover,
  covers,
}) {
  const text = (en, russian) => (ru ? russian : en);
  const { key, progress } = collection;
  const isAlbum = key.kind === 'album';
  const isFavorites = key.kind === 'favorites';
  const cover = useDownloadedCover(covers, isFavorites ? null : collection.tracks[0]?.coverArt);
  const artwork = isFavorites ? favoritesCover : cover.source;
  const isIncomplete = progress.total > progress.ready;
  const collectionRatio = clampRatio(progress.ready, progress.total);
  const hasFooterAction = !isFavorites;
  const closesCard = collection.tracks.length === 0 && !hasFooterAction;
  const open = () =>
    isAlbum
      ? navigation.navigate('Album', {
          albumId: key.collectionId,
          albumTitle: title,
        })
      : navigation.navigate('Playlist', {
          playlistId: isFavorites ? 'favorites' : key.collectionId,
          playlistName: title,
        });

  return (
    <View
      style={[
        s.card,
        s.cardHeader,
        closesCard && s.cardBottom,
      ]}
    >
      <EntityPreviewMenu
        shareType={isAlbum ? 'album' : undefined}
        shareEntity={isAlbum ? { id: key.collectionId } : undefined}
        accessibilityRole="button"
        style={s.sectionHeaderButton}
        accessibilityLabel={`${title}, ${progress.ready} / ${progress.total}`}
        onPress={open}
        preview={{
          title,
          subtitle: `${progress.ready} / ${progress.total} ${text('ready', 'готово')}`,
          symbol: isAlbum
            ? 'opticaldisc'
            : isFavorites
              ? 'heart.fill'
              : 'music.note.list',
        }}
        previewArtwork={artwork}
      >
        <View style={s.sectionHeaderRow}>
          {artwork ? (
            <CoverImage
              source={artwork}
              onError={cover.onError}
              style={s.sectionCover}
              accessible={false}
            />
          ) : (
            <View style={[s.sectionCover, s.sectionCoverFallback]}>
              <Ionicons
                name={
                  isAlbum
                    ? 'disc-outline'
                    : isFavorites
                      ? 'heart'
                      : 'musical-notes-outline'
                }
                size={18}
                color={libraryColors.secondaryText}
              />
            </View>
          )}
          <View style={s.sectionHeaderCopy}>
            <Text style={s.title} numberOfLines={1}>
              {title}
            </Text>
            <Text style={s.sectionMeta}>
              {progress.ready} / {progress.total} {text('ready', 'готово')}
            </Text>
          </View>
          <Ionicons
            name="chevron-forward"
            size={18}
            color={libraryColors.secondaryText}
          />
        </View>
      </EntityPreviewMenu>

      {progress.total === 0 && (
        <Text style={s.sectionNotice}>
          {text(
            'No tracks in this collection.',
            'В этой коллекции пока нет треков.',
          )}
        </Text>
      )}

      {isIncomplete && (
        <View style={s.sectionProgressBlock}>
          <View style={s.sectionProgressTrack}>
            <View
              style={[
                s.sectionProgressFill,
                {
                  width: `${Math.round(collectionRatio * 100)}%`,
                  backgroundColor: accentColor,
                },
              ]}
            />
          </View>
          <Text style={s.sectionNotice}>
            {text(
              'Some tracks are not ready yet.',
              'Некоторые треки ещё не готовы.',
            )}
          </Text>
        </View>
      )}
    </View>
  );
});

const DownloadedTrack = React.memo(function DownloadedTrack({
  track,
  state,
  closesCard,
  ru,
  accentColor,
  covers,
  sectionIndex,
  index,
  playTracks,
  showUndo,
}) {
  const translate = useTranslation();
  const text = (en, russian) => (ru ? russian : en);
  const { session } = covers;
  const cover = useDownloadedCover(covers, track.coverArt);
  const menuProps = useMemo(() => ({ previewArtwork: cover.local }), [cover.local]);
  const trackId = track.id ?? track.track_id;
  const swipeRemove = useMemo(() => ({
    icon: 'trash',
    color: '#b10620',
    label: translate('removeDownload'),
    caption: translate('remove'),
    onPress: async () => {
      try {
        const undo = await removeDownloadedTrack(session, trackId);
        if (undo && isOfflineSessionCurrent(session)) showUndo?.('downloadRemoved', undo);
      } catch {
        if (isOfflineSessionCurrent(session)) Alert.alert(translate('removeFailed'));
      }
    },
  }), [session, trackId, translate, showUndo]);
  const isReady = state === 'ready';
  const status =
    reasonText(state, ru) ||
    text('Status unavailable', 'Статус недоступен');
  const badge = !isReady ? stateBadgeProps(state, accentColor) : null;

  return (
    <View
      style={[
        s.cardBody,
        closesCard && s.cardBottom,
      ]}
    >
      <TrackCard
        track={track}
        coverSource={cover.source}
        onCoverError={cover.onError}
        meta={isReady ? undefined : status}
        disabled={!isReady}
        style={!isReady ? s.pendingTrack : s.readyTrack}
        accessory={
          badge ? (
            <View style={s.stateBadge} accessible={false}>
              <Ionicons name={badge.name} size={18} color={badge.color} />
            </View>
          ) : null
        }
        swipeRemove={swipeRemove}
        menuProps={menuProps}
        accessibilityLabel={
          isReady
            ? `${text('Play', 'Воспроизвести')} ${musicLabel(track.title, translate)}, ${musicLabel(track.artist, translate) || ''}`
            : `${musicLabel(track.title, translate)}, ${musicLabel(track.artist, translate) || ''}, ${status}`
        }
        onPress={() => playTracks(sectionIndex, index)}
      />
    </View>
  );
});

export default function DownloadedScreen({
  navigation,
  onPlayTrackList,
  isCovered = false,
}) {
  const player = useContext(TrackCardContext);
  const insets = useContext(SafeAreaInsetsContext);
  const accentColor = useLibraryAccent();
  const favoritesCover = useCollectionCover('favorites');
  const downloadsCover = useCollectionCover('downloads');
  const focused = useIsFocused();
  const active = focused && !isCovered;
  const data = useDownloaded(active);
  const session = data?.session;
  const covers = useMemo(() => createMountedCovers(session), [session]);
  useLayoutEffect(() => {
    if (active && session) return covers.listen();
  }, [active, covers, session]);
  const showUndo = useCommittedCallback(player?.showUndo);
  const [busy, setBusy] = useState(null);
  const ru = useLanguage() === 'ru';
  const translate = useTranslation();
  const text = (en, russian) => (ru ? russian : en);

  const remove = async (item) => {
    setBusy(item.key.collectionId);
    try {
      const ok = await removeOfflineCollection(data.session, item.key);
      if (!ok && isOfflineSessionCurrent(data.session)) throw new Error();
    } catch (_) {
      Alert.alert(
        text('Could not remove download', 'Не удалось удалить загрузку'),
      );
    } finally {
      setBusy(null);
    }
  };

  const sections = useMemo(
    () =>
      (data?.collections || []).map((collection, sectionIndex) => {
        const ready = [];
        const readyIndexes = collection.tracks.map((track, index) => {
          if (collection.progress.tracks[index]?.state !== 'ready') return -1;
          ready.push(track);
          return ready.length - 1;
        });
        return {
          key: `${collection.key.kind}:${collection.key.collectionId}`,
          sectionIndex,
          collection,
          data: collection.tracks,
          ready,
          readyIndexes,
        };
      }),
    [data?.collections],
  );

  // A sibling may finish downloading while the row remains mounted.
  const playTracks = useCommittedCallback((sectionIndex, index) => {
    const section = sections[sectionIndex];
    const readyIndex = section?.readyIndexes[index];
    if (readyIndex >= 0) onPlayTrackList?.(section.ready, readyIndex);
  });

  const uniqueReadyCount = useMemo(() => {
    const ids = new Set();
    for (const section of sections) {
      for (const track of section.ready) {
        const id = track.id ?? track.track_id;
        if (id != null) ids.add(String(id));
      }
    }
    return ids.size;
  }, [sections]);

  const collectionTitle = (item) =>
    item.key.kind === 'favorites'
      ? text('Favorites', 'Избранное')
      : item.title || text('Untitled', 'Без названия');

  const topPadding = (insets?.top || (Platform.OS === 'ios' ? 44 : 16)) + 8;
  const bottomPadding =
    Math.max(insets?.bottom || 0, 20) + (player?.currentTrack ? 120 : 88);

  const usedBytes = data?.usedBytes ?? data?.budget?.usedBytes ?? 0;
  const limitBytes = data?.budget?.limitBytes ?? 0;
  const overLimit = (data?.budget?.overLimitBytes ?? 0) > 0;
  const storageRatio = clampRatio(usedBytes, limitBytes);
  const waveReadyMinutes = Math.floor(data?.wave?.readyMinutes ?? 0);
  const waveTargetMinutes = data?.wave?.targetMinutes ?? 0;
  const waveRatio = clampRatio(waveReadyMinutes, waveTargetMinutes);
  const wavePauseLabel = reasonText(data?.wave?.pauseReason, ru);
  const budgetPauseLabel = reasonText(data?.budget?.pauseReason, ru);

  const header = (
    <>
      <View style={s.overview}>
        <CoverImage source={downloadsCover} style={s.cover} accessible={false} />
        <View style={s.overviewCopy}>
          <Text accessibilityRole="header" style={s.heading}>
            {text('Downloaded', 'Скачанное')}
          </Text>
          {data && uniqueReadyCount > 0 && (
            <Text style={s.overviewMeta}>
              {translate('trackCount', { count: uniqueReadyCount })}
            </Text>
          )}
        </View>
      </View>

      {data === undefined ? (
        <ActivityIndicator
          accessibilityRole="progressbar"
          accessibilityLabel={translate('loading')}
          color={accentColor}
        />
      ) : !data ? (
        <View style={s.emptyCard}>
          <Ionicons
            name="cloud-offline-outline"
            size={32}
            color={libraryColors.secondaryText}
          />
          <Text style={s.emptyText}>
            {text(
              'Offline library is unavailable. Sign in to access downloads.',
              'Офлайн-библиотека недоступна. Войдите, чтобы открыть загрузки.',
            )}
          </Text>
        </View>
      ) : (
        <>
          {data.downloadStatus === 'unsupported' && (
            <View style={s.banner}>
              <Ionicons
                name="information-circle-outline"
                size={18}
                color={accentColor}
                style={s.bannerIcon}
              />
              <Text style={[s.bannerText, { color: accentColor }]}>
                {reasonText('unsupported', ru)}
              </Text>
            </View>
          )}

          {overLimit && (
            <View style={[s.banner, s.bannerDanger]}>
              <Ionicons
                name="alert-circle-outline"
                size={18}
                color={DESTRUCTIVE_RED}
                style={s.bannerIcon}
              />
              <Text style={[s.bannerText, { color: DESTRUCTIVE_RED }]}>
                {text(
                  'Over the limit. Remove selected downloads below or change the limit in settings.',
                  'Лимит превышен. Удалите выбранные загрузки ниже или измените лимит в настройках.',
                )}
              </Text>
            </View>
          )}

          {!!budgetPauseLabel && (
            <View style={s.banner}>
              <Ionicons
                name="pause-circle-outline"
                size={18}
                color={accentColor}
                style={s.bannerIcon}
              />
              <Text style={[s.bannerText, { color: accentColor }]}>
                {budgetPauseLabel}
              </Text>
            </View>
          )}

          <View style={s.summaryCard}>
            {data.budget && (
              <View style={s.meterBlock}>
                <View style={s.meterRow}>
                  <Text style={s.meterLabel}>
                    {text('On this device', 'На устройстве')}
                  </Text>
                  <Text style={[s.meterValue, overLimit && { color: DESTRUCTIVE_RED }]}>
                    {formatBytes(usedBytes, ru)} / {formatBytes(limitBytes, ru)}
                  </Text>
                </View>
                <View style={s.meterTrack}>
                  <View
                    style={[
                      s.meterFill,
                      {
                        width: `${Math.round(storageRatio * 100)}%`,
                        backgroundColor: overLimit ? DESTRUCTIVE_RED : accentColor,
                      },
                    ]}
                  />
                </View>
              </View>
            )}

            {data.wave && (
              <View style={[s.meterBlock, data.budget && s.meterDivider]}>
                <View style={s.meterRow}>
                  <Text style={s.meterLabel}>
                    {text('My Wave ready', 'Запас «Моей Волны»')}
                  </Text>
                  <Text style={s.meterValue}>
                    {waveReadyMinutes} / {waveTargetMinutes} {text('min', 'мин')}
                  </Text>
                </View>
                <View style={s.meterTrack}>
                  <View
                    style={[
                      s.meterFill,
                      {
                        width: `${Math.round(waveRatio * 100)}%`,
                        backgroundColor: accentColor,
                      },
                    ]}
                  />
                </View>
                {!!wavePauseLabel && (
                  <Text style={s.meterSubnote}>{wavePauseLabel}</Text>
                )}
              </View>
            )}

            <TouchableOpacity
              accessibilityRole="button"
              onPress={() => navigation.navigate('OfflineSettings')}
              style={[
                s.settingsRow,
                (data.budget || data.wave) && s.meterDivider,
              ]}
            >
              <View style={s.settingsRowLeft}>
                <Ionicons
                  name="options-outline"
                  size={18}
                  color={accentColor}
                />
                <Text style={[s.action, { color: accentColor }]}>
                  {text('Storage settings', 'Настройки памяти')}
                </Text>
              </View>
              <Ionicons
                name="chevron-forward"
                size={18}
                color={libraryColors.secondaryText}
              />
            </TouchableOpacity>
          </View>

          {data.collections.length === 0 && (
            <View style={s.emptyCard}>
              <Ionicons
                name="arrow-down-circle-outline"
                size={34}
                color={libraryColors.secondaryText}
              />
              <Text style={s.emptyText}>
                {text(
                  'No downloads yet. Save an album or playlist to listen offline.',
                  'Пока нет загрузок. Сохраните альбом или плейлист для прослушивания без сети.',
                )}
              </Text>
            </View>
          )}
        </>
      )}
    </>
  );

  return (
    <View style={s.container}>
      <View style={[s.backBar, { paddingTop: topPadding }]} testID="downloaded-back-bar">
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={text('Back', 'Назад')}
          onPress={() => navigation.goBack()}
          style={s.back}
        >
          <Ionicons name="chevron-back" size={24} color={accentColor} />
        </TouchableOpacity>
      </View>
      <SectionList
        style={s.list}
        contentInsetAdjustmentBehavior="never"
        sections={sections}
        keyExtractor={(track, index) => `${track.id}:${index}`}
        stickySectionHeadersEnabled={false}
        contentContainerStyle={[
          s.content,
          { paddingBottom: bottomPadding },
        ]}
        ListHeaderComponent={header}
        renderSectionHeader={({ section: { collection } }) => (
          <DownloadedSectionHeader
            collection={collection}
            title={collectionTitle(collection)}
            navigation={navigation}
            ru={ru}
            accentColor={accentColor}
            favoritesCover={favoritesCover}
            covers={covers}
          />
        )}
        renderItem={({ item: track, index, section }) => (
          <DownloadedTrack
            track={track}
            state={section.collection.progress.tracks[index]?.state || 'queued'}
            closesCard={index === section.data.length - 1 && section.collection.key.kind === 'favorites'}
            ru={ru}
            accentColor={accentColor}
            covers={covers}
            sectionIndex={section.sectionIndex}
            index={index}
            playTracks={playTracks}
            showUndo={showUndo}
          />
        )}
        renderSectionFooter={({ section: { collection } }) => {
          if (collection.key.kind === 'favorites') return null;
          const isRemoving = busy === collection.key.collectionId;
          return (
            <View style={[s.card, s.cardFooter, s.cardBottom]}>
              <TouchableOpacity
                accessibilityRole="button"
                style={s.removeRow}
                accessibilityLabel={`${text('Remove download', 'Удалить загрузку')}: ${collectionTitle(collection)}`}
                disabled={busy !== null}
                onPress={() => remove(collection)}
              >
                <Ionicons
                  name="trash-outline"
                  size={17}
                  color={DESTRUCTIVE_RED}
                />
                <Text style={s.removeText}>
                  {isRemoving
                    ? text('Removing…', 'Удаление…')
                    : text('Remove from device', 'Удалить с устройства')}
                </Text>
              </TouchableOpacity>
            </View>
          );
        }}
      />
    </View>
  );
}

const s = StyleSheet.create({
  container: { flex: 1, backgroundColor: libraryColors.background },
  backBar: { backgroundColor: libraryColors.background, paddingHorizontal: 20 },
  list: { flex: 1, overflow: 'hidden' },
  content: { paddingHorizontal: 20 },
  back: {
    minHeight: 44,
    justifyContent: 'center',
    alignSelf: 'flex-start',
    minWidth: 44,
    marginLeft: -8,
  },
  overview: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    marginTop: 4,
    marginBottom: 16,
  },
  overviewCopy: { flex: 1, minWidth: 0, gap: 4 },
  cover: {
    width: 82,
    height: 82,
    borderRadius: 12,
    borderCurve: 'continuous',
  },
  heading: {
    fontSize: 28,
    fontWeight: '700',
    letterSpacing: -0.4,
    color: libraryColors.text,
  },
  overviewMeta: {
    fontSize: 14,
    color: libraryColors.secondaryText,
    fontVariant: ['tabular-nums'],
  },
  banner: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: 'rgba(255, 218, 185, 0.10)',
    borderRadius: 12,
    borderCurve: 'continuous',
    paddingHorizontal: 14,
    paddingVertical: 11,
    marginBottom: 10,
  },
  bannerDanger: {
    backgroundColor: 'rgba(255, 69, 58, 0.14)',
  },
  bannerIcon: { marginTop: 1 },
  bannerText: {
    flex: 1,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: '500',
  },
  summaryCard: {
    backgroundColor: libraryColors.surface,
    borderRadius: 14,
    borderCurve: 'continuous',
    paddingHorizontal: 14,
    marginBottom: 8,
  },
  meterBlock: {
    paddingVertical: 12,
    gap: 8,
  },
  meterDivider: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: DIVIDER_COLOR,
  },
  meterRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 12,
  },
  meterLabel: {
    color: libraryColors.text,
    fontSize: 14,
    fontWeight: '500',
    flexShrink: 1,
  },
  meterValue: {
    color: libraryColors.secondaryText,
    fontSize: 13,
    fontWeight: '500',
    fontVariant: ['tabular-nums'],
  },
  meterTrack: {
    height: 5,
    borderRadius: 3,
    backgroundColor: DIVIDER_COLOR,
    overflow: 'hidden',
  },
  meterFill: {
    height: '100%',
    borderRadius: 3,
  },
  meterSubnote: {
    color: libraryColors.secondaryText,
    fontSize: 12,
  },
  settingsRow: {
    minHeight: 46,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  settingsRowLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flexShrink: 1,
  },
  action: { fontSize: 15, fontWeight: '600' },
  emptyCard: {
    backgroundColor: libraryColors.surface,
    borderRadius: 14,
    borderCurve: 'continuous',
    paddingHorizontal: 20,
    paddingVertical: 28,
    alignItems: 'center',
    gap: 10,
    marginTop: 10,
  },
  emptyText: {
    color: libraryColors.secondaryText,
    fontSize: 14,
    lineHeight: 20,
    textAlign: 'center',
  },
  card: {
    backgroundColor: libraryColors.surface,
    paddingHorizontal: 14,
  },
  cardHeader: {
    borderTopLeftRadius: 14,
    borderTopRightRadius: 14,
    borderCurve: 'continuous',
    paddingTop: 12,
    paddingBottom: 8,
    marginTop: 14,
  },
  cardBody: {
    backgroundColor: libraryColors.surface,
    paddingHorizontal: 4,
  },
  cardFooter: {
    paddingTop: 2,
    paddingBottom: 4,
  },
  cardBottom: {
    borderBottomLeftRadius: 14,
    borderBottomRightRadius: 14,
    borderCurve: 'continuous',
    paddingBottom: 6,
  },
  sectionHeaderButton: {
    minHeight: 44,
    justifyContent: 'center',
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  sectionCover: {
    width: 40,
    height: 40,
    borderRadius: 8,
    borderCurve: 'continuous',
    backgroundColor: '#2C2C2E',
  },
  sectionCoverFallback: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  sectionHeaderCopy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  title: {
    color: libraryColors.text,
    fontSize: 16,
    fontWeight: '600',
    flexShrink: 1,
  },
  sectionMeta: {
    color: libraryColors.secondaryText,
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  sectionProgressBlock: {
    marginTop: 10,
    gap: 6,
  },
  sectionProgressTrack: {
    height: 3,
    borderRadius: 2,
    backgroundColor: DIVIDER_COLOR,
    overflow: 'hidden',
  },
  sectionProgressFill: {
    height: '100%',
    borderRadius: 2,
  },
  sectionNotice: {
    color: libraryColors.secondaryText,
    fontSize: 13,
    marginTop: 4,
  },
  readyTrack: {
    marginBottom: 0,
  },
  pendingTrack: {
    marginBottom: 0,
    opacity: 0.72,
  },
  stateBadge: {
    width: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  removeRow: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: DIVIDER_COLOR,
    marginTop: 4,
  },
  removeText: {
    color: DESTRUCTIVE_RED,
    fontSize: 15,
    fontWeight: '600',
  },
});
