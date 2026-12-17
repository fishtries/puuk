import { useTranslation } from '../localization/useLanguage';
import { musicLabel } from '../localization/musicLabel';
import React, { createContext, useCallback, useContext, useMemo } from 'react';
import { Platform, TouchableOpacity } from 'react-native';
import EntityPreviewMenu, { hasNativePreviewMenu } from './EntityPreviewMenu';
import { submitRecordingReview } from '../api/recordingReview';
import {
  SHARE_LINKS_ENABLED,
  presentShareEntity,
} from '../../utils/shareLinks';
import {
  getSelectableArtists,
  normalizeCredits,
} from '../domain/artistCredits';

export const TrackMenuContext = createContext(null);

export { hasNativePreviewMenu as hasNativeTrackMenu };

export function useTrackMenu(
  track,
  { actions, onSelect, onOpenFallback, previewAlbumTitle, enabled: enabledProp = true } = {},
) {
  const translate = useTranslation();
  const handlers = useContext(TrackMenuContext);
  const enabled =
    enabledProp &&
    Platform.OS === 'ios' &&
    Boolean(handlers || actions) &&
    actions?.length !== 0;

  const artists = useMemo(() => {
    if (!enabled) return [];
    return getSelectableArtists({
      artists: normalizeCredits(track.artists, track.artist_id, track.artist),
    });
  }, [enabled, track.artists, track.artist_id, track.artist]);

  const hasArtistPress = Boolean(handlers?.onArtistPress);
  const hasAlbumPress = Boolean(handlers?.onAlbumPress);

  const menuActions = useMemo(() => {
    if (!enabled) return null;
    const baseActions =
      actions ??
      [
        SHARE_LINKS_ENABLED && {
          id: 'share',
          title: translate('share'),
          image: 'square.and.arrow.up',
        },
        {
          id: 'play_next',
          title: translate('playNext'),
          image: 'text.line.first.and.arrowtriangle.forward',
        },
        {
          id: 'add_to_playlist',
          title: translate('addToPlaylist'),
          image: 'add-to-playlist',
        },
        { id: 'edit_track', title: translate('editTrack'), image: 'pencil' },
      ].filter(Boolean);

    const hasWrongVersion = baseActions.some((item) => item?.id === 'wrong_recording');
    const wrongVersionAction =
      track.audio_revision && !hasWrongVersion
        ? { id: 'wrong_recording', title: translate('wrongVersion'), image: 'flag' }
        : null;

    const regularActions = baseActions.filter((item) => !item?.attributes?.destructive);
    const destructiveActions = baseActions.filter((item) => item?.attributes?.destructive);

    const artistActions = hasArtistPress
      ? artists.map((artist) => ({
          id: `artist:${artist.id}`,
          title: artist.name,
        }))
      : [];
    const albumAction = track.album_id &&
      hasAlbumPress && {
        id: 'album',
        title: translate('goToAlbum'),
        subtitle: musicLabel(track.album, translate) || undefined,
        image: 'square.stack',
      };
    const artistAction = artistActions.length > 0 && {
      id: artistActions.length === 1 ? artistActions[0].id : 'artists',
      title: translate('goToArtist'),
      image: 'go-to-artist-singing',
      ...(artistActions.length > 1 ? { subactions: artistActions } : {}),
    };
    return [
      ...regularActions,
      ...[wrongVersionAction, albumAction, artistAction].filter(Boolean),
      ...destructiveActions,
    ];
  }, [
    enabled,
    actions,
    SHARE_LINKS_ENABLED,
    translate,
    hasArtistPress,
    hasAlbumPress,
    artists,
    track.album_id,
    track.album,
    track.audio_revision,
  ]);

  const preview = useMemo(() => {
    if (!enabled) return null;
    return {
      title: musicLabel(track.title, translate) || translate('unknownTrack'),
      subtitle:
        musicLabel(track.artist, translate) ||
        artists.map(({ name }) => name).join(', '),
      detail: musicLabel(previewAlbumTitle || track.album, translate),
      symbol: 'music.note',
    };
  }, [enabled, track.title, track.artist, track.album, previewAlbumTitle, artists, translate]);

  const fallbackHandler = handlers?.onOpenFallback;
  const openFallback = useMemo(() => {
    if (!enabled) return undefined;
    if (onOpenFallback) return onOpenFallback;
    return fallbackHandler ? () => fallbackHandler(track) : undefined;
  }, [enabled, onOpenFallback, fallbackHandler, track]);

  const selectAction = useCallback(
    (event) => {
      if (event === 'album') return handlers?.onAlbumPress?.(track.album_id);
      const artist = artists.find(({ id }) => event === `artist:${id}`);
      if (artist) return handlers?.onArtistPress?.(artist.id);
      if (event === 'wrong_recording') return submitRecordingReview(track, translate);
      if (onSelect) return onSelect(event);
      if (event === 'share') return presentShareEntity(track, 'track');
      if (event === 'play_next') return handlers?.onPlayNext?.(track);
      if (event === 'add_to_playlist') return handlers?.onAddToPlaylist?.(track);
      if (event === 'edit_track') return handlers?.onEditTrack?.(track);
    },
    [handlers, track, artists, onSelect, translate],
  );

  return { enabled, menuActions, preview, openFallback, selectAction };
}

export default function TrackRowMenu({
  track,
  as: Row = TouchableOpacity,
  menuStyle,
  previewArtwork,
  previewAlbumTitle,
  actions,
  onSelect,
  onOpenFallback,
  onMenuVisibilityChange,
  resolvedMenu,
  ...rowProps
}) {
  const translate = useTranslation();
  const computedMenu = useTrackMenu(track, {
    actions,
    onSelect,
    onOpenFallback,
    previewAlbumTitle,
    enabled: !resolvedMenu,
  });
  const { enabled, menuActions, preview, openFallback, selectAction } =
    resolvedMenu ?? computedMenu;

  if (!enabled) {
    return <Row {...rowProps} />;
  }

  return (
    <EntityPreviewMenu
      as={Row}
      menuStyle={menuStyle}
      {...rowProps}
      actions={menuActions}
      preview={preview}
      previewArtwork={previewArtwork}
      shareType="track"
      shareEntity={track}
      accessibilityActionName="track_actions"
      accessibilityActionLabel={translate('trackOptions')}
      onOpenFallback={openFallback}
      onMenuVisibilityChange={onMenuVisibilityChange}
      onSelect={selectAction}
    />
  );
}
