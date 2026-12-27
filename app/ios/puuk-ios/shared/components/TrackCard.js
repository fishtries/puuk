import React, { createContext, useCallback, useContext, useRef, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { MenuView } from '@react-native-menu/menu';
import { useCommittedCallback } from '../../hooks/useCommittedCallback';
import TrackRowMenu, {
  hasNativeTrackMenu,
  TrackMenuContext,
  useTrackMenu,
} from './TrackRowMenu';
import CoverImage from '../media/CoverImage';
import { areTrackIdsEqual } from '../domain/trackAdapter';
import { useTranslation } from '../localization/useLanguage';
import { musicLabel } from '../localization/musicLabel';

export const TrackCardContext = createContext(null);
// Buffering should only update listeners that display loading feedback.
export const PlaybackLoadingContext = createContext(false);
export const TrackSwipeEdgesContext = createContext(false);

export default React.memo(function TrackCard({
  track,
  current,
  playing,
  liked,
  onFavorite,
  showFavoriteButton = true,
  upcoming = false,
  accentColor,
  onPress,
  onPressEllipsis,
  ...rowProps
}) {
  const player = useContext(TrackCardContext);
  const activeTrack = player?.currentTrack;
  const sameEntry =
    track.playlist_entry_id == null ||
    activeTrack?.playlist_entry_id == null ||
    track.playlist_entry_id === activeTrack.playlist_entry_id;
  const selected = !upcoming && (current ?? (sameEntry && areTrackIdsEqual(track, activeTrack)));
  const isPlaying = selected && (playing ?? player?.isPlaying);
  const isLiked = player?.getLiked?.(track, liked) ?? liked ?? !!track.is_liked;
  const favorite = useCommittedCallback(player?.toggleLike ?? onFavorite);
  const openMenu = useCommittedCallback(onPressEllipsis);
  const play = useCommittedCallback(() => {
    if (selected && player?.togglePlayPause) player.togglePlayPause();
    else onPress?.(track);
  });
  const showHeart = !upcoming && showFavoriteButton && isLiked && favorite;
  const accent = isPlaying || showHeart ? accentColor ?? player?.accentColor ?? '#FFDAB9' : undefined;

  return (
    <TrackCardRow
      {...rowProps}
      track={track}
      upcoming={upcoming}
      selected={selected}
      isPlaying={isPlaying}
      isLiked={upcoming ? undefined : isLiked}
      showHeart={showHeart}
      accent={accent}
      favorite={favorite}
      onPress={play}
      onPressEllipsis={openMenu}
    />
  );
});

const TrackCardRow = React.memo(function TrackCardRow({
  track,
  coverSource,
  onCoverError,
  onPress,
  onPressEllipsis,
  number,
  meta,
  detail,
  accessory,
  menuControl,
  menuProps,
  style,
  swipe = true,
  swipeRemove,
  swipeEnabled = true,
  disabled = false,
  upcoming,
  selected,
  isPlaying,
  isLiked,
  showHeart,
  favorite,
  accent,
  testID,
  playTestID,
  menuTestID,
  accessibilityLabel,
  menuLabel,
}) {
  const menus = useContext(TrackMenuContext);
  const swipeFromEdges = useContext(TrackSwipeEdgesContext);
  const translate = useTranslation();
  const swipeRef = useRef(null);
  const [menuVisible, setMenuVisible] = useState(false);
  const title = musicLabel(track.title, translate) || translate('unknownTrack');
  const artist = musicLabel(track.artist, translate) || translate('unknownArtist');
  const menu = onPressEllipsis ?? menus?.onOpenFallback;
  const trackMenu = useTrackMenu(track, {
    ...menuProps,
    enabled: !upcoming && !disabled,
  });
  const handleOpenEllipsisMenu = useCallback(() => setMenuVisible(true), []);
  const handleCloseEllipsisMenu = useCallback(() => setMenuVisible(false), []);
  const handleEllipsisAction = useCallback(
    ({ nativeEvent: { event } }) => trackMenu.selectAction(event),
    [trackMenu.selectAction],
  );
  const play = () => {
    if (swipeRef.current?.close()) return;
    onPress();
  };
  const playLabel = accessibilityLabel ?? translate('playItemBy', { title, artist });
  const buttonProps = {
    accessibilityRole: 'button',
    accessibilityState: { disabled, selected },
    accessibilityLabel: isPlaying ? `${translate('pause')}, ${title}, ${artist}` : playLabel,
    accessibilityValue: selected ? { text: translate(isPlaying ? 'playing' : 'paused') } : undefined,
    activeOpacity: 0.6,
    style: styles.hit,
    disabled,
    onPress: play,
    testID: playTestID,
  };
  const info = (
    <>
      {number != null ? (
        <Text style={styles.number}>{number}</Text>
      ) : (
        <CoverImage source={coverSource ?? track.coverArt} style={styles.cover} onError={onCoverError} />
      )}
      <View style={styles.copy}>
        <Text style={[styles.title, isPlaying && { color: accent }]} numberOfLines={1} ellipsizeMode="tail">
          {title}
        </Text>
        <View style={styles.meta}>
          <Text style={styles.artist} numberOfLines={1}>
            {artist}
          </Text>
          {meta ? (
            <Text style={styles.detail} numberOfLines={1}>
              {' '}
              · {meta}
            </Text>
          ) : null}
        </View>
      </View>
    </>
  );
  const row = (
    <View testID={testID} style={[styles.row, style, selected && styles.selected]}>
      {upcoming || disabled ? (
        <TouchableOpacity {...buttonProps} onLongPress={upcoming ? () => menu?.(track) : undefined}>
          {info}
        </TouchableOpacity>
      ) : (
        <TrackRowMenu
          {...menuProps}
          track={track}
          resolvedMenu={trackMenu}
          menuStyle={styles.hitArea}
          onMenuVisibilityChange={setMenuVisible}
          {...buttonProps}
        >
          {info}
        </TrackRowMenu>
      )}
      {detail ? <Text style={styles.detail}>{detail}</Text> : null}
      {accessory}
      {showHeart && (
        <TouchableOpacity
          style={styles.control}
          accessibilityRole="button"
          accessibilityLabel={translate('removeFromFavorites')}
          accessibilityState={{ selected: isLiked }}
          onPress={() => favorite(track, isLiked)}
        >
          <Ionicons
            name="heart"
            color={accent}
            size={20}
          />
        </TouchableOpacity>
      )}
      {menuControl ??
        (trackMenu.enabled && hasNativeTrackMenu() && trackMenu.menuActions?.length > 0 ? (
          <MenuView
            accessible
            accessibilityRole="button"
            accessibilityLabel={menuLabel ?? translate('trackOptions')}
            testID={menuTestID}
            actions={trackMenu.menuActions}
            themeVariant="dark"
            shouldOpenOnLongPress={false}
            onOpenMenu={handleOpenEllipsisMenu}
            onCloseMenu={handleCloseEllipsisMenu}
            onPressAction={handleEllipsisAction}
          >
            <View accessible={false} style={styles.control}>
              <Ionicons accessible={false} name="ellipsis-horizontal" size={20} color="#aaaaaf" />
            </View>
          </MenuView>
        ) : (
          menu && (
            <TouchableOpacity
              style={styles.control}
              accessibilityRole="button"
              testID={menuTestID}
              accessibilityLabel={menuLabel ?? translate('trackOptions')}
              onPress={() => menu(track)}
            >
              <Ionicons name="ellipsis-horizontal" size={20} color="#aaaaaf" />
            </TouchableOpacity>
          )
        ))}
    </View>
  );
  const canSwipe = upcoming ? swipeRemove : menus?.onPlayNext && menus?.onAddToPlaylist && favorite;
  if (!swipe || disabled || !canSwipe) return row;
  const TrackCardSwipe = require('./TrackCardSwipe').default;
  if (upcoming) {
    return (
      <TrackCardSwipe ref={swipeRef} enabled={swipeEnabled} dismissOnAction trailing={[swipeRemove]}>
        {row}
      </TrackCardSwipe>
    );
  }
  const next = {
    icon: 'play-skip-forward', color: '#5a5a5a',
    label: translate('playNext'), caption: translate('queueNextShort'),
    onPress: () => menus.onPlayNext(track),
  };
  const heart = {
    icon: isLiked ? 'heart' : 'heart-outline', color: '#b16909',
    label: translate(isLiked ? 'removeFromFavorites' : 'addToFavorites'), caption: translate('favorites'),
    onPress: () => favorite(track, isLiked),
  };
  const playlist = {
    icon: 'list', color: '#5a5a5a',
    label: translate('addToPlaylist'), caption: translate('playlist'),
    onPress: () => menus.onAddToPlaylist(track),
  };
  return (
    <TrackCardSwipe
      ref={swipeRef}
      enabled={swipeEnabled && !menuVisible}
      fromEdges={swipeFromEdges}
      leading={swipeRemove ? [swipeRemove, playlist] : [playlist, heart]}
      trailing={[next]}
    >
      {row}
    </TrackCardSwipe>
  );
});

const styles = StyleSheet.create({
  row: {
    minHeight: 68,
    marginBottom: 2,
    paddingLeft: 12,
    paddingRight: 2,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: 12,
  },
  selected: { backgroundColor: '#28282a' },
  hitArea: { flex: 1, minWidth: 0 },
  hit: {
    flex: 1,
    minWidth: 0,
    minHeight: 68,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 9,
    gap: 9,
  },
  cover: { width: 50, height: 50, borderRadius: 8, backgroundColor: '#1c1c1e' },
  number: { width: 50, textAlign: 'center', color: '#aaaab0', fontSize: 17, fontVariant: ['tabular-nums'] },
  copy: { flex: 1, minWidth: 0, gap: 1 },
  title: { color: '#fff', fontSize: 16, fontWeight: '500' },
  meta: { flexDirection: 'row', alignItems: 'baseline' },
  artist: { color: '#aaaab0', fontSize: 14, flexShrink: 1 },
  detail: { color: '#aaaab0', fontSize: 12, flexShrink: 1 },
  control: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
});
