import { useTranslation } from '../localization/useLanguage';
import { musicLabel } from '../localization/musicLabel';
import React, { createContext, useContext } from 'react';
import { Platform, TouchableOpacity } from 'react-native';
import EntityPreviewMenu, { hasNativePreviewMenu } from './EntityPreviewMenu';
import {
  formatTrackShareUrl,
  SHARE_LINKS_ENABLED,
  presentShareEntity,
} from '../../utils/shareLinks';
import {
  getSelectableArtists,
  normalizeCredits,
} from '../domain/artistCredits';

export const TrackMenuContext = createContext(null);

export { hasNativePreviewMenu as hasNativeTrackMenu };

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
  ...rowProps
}) {
  const translate = useTranslation();
  const handlers = useContext(TrackMenuContext);
  if (
    Platform.OS !== 'ios' ||
    (!handlers && !actions) ||
    actions?.length === 0
  ) {
    return <Row {...rowProps} />;
  }

  const openFallback =
    onOpenFallback ??
    (handlers?.onOpenFallback && (() => handlers.onOpenFallback(track)));

  const trackActions =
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

  const artists = getSelectableArtists({
    artists: normalizeCredits(track.artists, track.artist_id, track.artist),
  });
  const artistActions = handlers?.onArtistPress
    ? artists.map((artist) => ({
        id: `artist:${artist.id}`,
        title: artist.name,
      }))
    : [];
  const albumAction = track.album_id &&
    handlers?.onAlbumPress && {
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
  const menuActions = [
    ...trackActions,
    ...[albumAction, artistAction].filter(Boolean),
  ];

  const selectAction = (event) => {
    if (event === 'album') return handlers?.onAlbumPress?.(track.album_id);
    const artist = artists.find(({ id }) => event === `artist:${id}`);
    if (artist) return handlers?.onArtistPress?.(artist.id);
    if (onSelect) return onSelect(event);
    if (event === 'share') return presentShareEntity(track, 'track');
    if (event === 'play_next') return handlers?.onPlayNext?.(track);
    if (event === 'add_to_playlist') return handlers?.onAddToPlaylist?.(track);
    if (event === 'edit_track') return handlers?.onEditTrack?.(track);
  };

  let dragUrl;
  if (SHARE_LINKS_ENABLED) {
    try {
      dragUrl = formatTrackShareUrl(track);
    } catch {
      // Some local tracks have no shareable catalog ID.
    }
  }

  return (
    <EntityPreviewMenu
      as={Row}
      menuStyle={menuStyle}
      {...rowProps}
      actions={menuActions}
      preview={{
        title: musicLabel(track.title, translate) || translate('unknownTrack'),
        subtitle: musicLabel(track.artist, translate) || artists.map(({ name }) => name).join(', '),
        detail: musicLabel(previewAlbumTitle || track.album, translate),
        symbol: 'music.note',
      }}
      previewArtwork={previewArtwork}
      trackMenu
      accessibilityActionName="track_actions"
      accessibilityActionLabel={translate('trackOptions')}
      onOpenFallback={openFallback}
      onMenuVisibilityChange={onMenuVisibilityChange}
      onSelect={selectAction}
      dragUrl={dragUrl}
    />
  );
}
