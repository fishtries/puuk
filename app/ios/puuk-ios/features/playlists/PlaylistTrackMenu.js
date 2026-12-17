import { useTranslation } from '../../shared/localization/useLanguage';
import { musicLabel } from '../../shared/localization/musicLabel';
import React, { useContext } from 'react';
import { ActionSheetIOS, Alert, Platform } from 'react-native';
import TrackCard from '../../shared/components/TrackCard';
import { TrackMenuContext } from '../../shared/components/TrackRowMenu';
import { submitRecordingReview } from '../../shared/api/recordingReview';
import { SHARE_LINKS_ENABLED, presentShareEntity } from '../../utils/shareLinks';

export default function PlaylistTrackMenu({
  track,
  isFavorites,
  onAddToPlaylist,
  onEditTrack,
  onRemove,
  ...playbackProps
}) {
  const translate = useTranslation();
  const menu = useContext(TrackMenuContext);
  const actions = [
    SHARE_LINKS_ENABLED && {
      id: 'share',
      title: translate('share'),
      image: 'square.and.arrow.up',
    },
    menu?.onPlayNext && {
      id: 'play_next',
      title: translate('playNext'),
      image: 'text.line.first.and.arrowtriangle.forward',
    },
    onAddToPlaylist && {
      id: 'add_to_playlist',
      title: translate('addToPlaylist'),
      image: 'add-to-playlist',
    },
    onEditTrack && {
      id: 'edit_track',
      title: translate('editTrack'),
      image: 'pencil',
    },
    track.audio_revision && {
      id: 'wrong_recording',
      title: translate('wrongVersion'),
      image: 'flag',
    },
    onRemove && {
      id: 'remove',
      title: isFavorites ? translate('removeFromFavorites') : translate('removeFromPlaylist'),
      image: 'trash',
      attributes: { destructive: true },
    },
  ].filter(Boolean);

  const selectAction = (id) => {
    if (id === 'play_next') return menu.onPlayNext(track);
    if (id === 'share') return presentShareEntity(track, 'track');
    if (id === 'add_to_playlist') return onAddToPlaylist?.(track);
    if (id === 'wrong_recording') return submitRecordingReview(track, translate);
    if (id === 'edit_track') return onEditTrack?.(track);
    if (id === 'remove') return onRemove?.(track);
  };

  const label = translate('actionsFor', { title: musicLabel(track.title, translate) });

  const openFallbackMenu = () => {
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          options: [translate('cancel'), ...actions.map((action) => action.title)],
          cancelButtonIndex: 0,
          destructiveButtonIndex: actions.flatMap((action, index) =>
            action.attributes?.destructive ? [index + 1] : [],
          ),
          userInterfaceStyle: 'dark',
        },
        (index) => selectAction(actions[index - 1]?.id),
      );
      return;
    }

    Alert.alert(
      track.title,
      undefined,
      [
        ...actions.map((action) => ({
          text: action.title,
          style: action.attributes?.destructive ? 'destructive' : 'default',
          onPress: () => selectAction(action.id),
        })),
        { text: translate('cancel'), style: 'cancel' },
      ],
      { cancelable: true },
    );
  };

  return (
    <TrackCard
      {...playbackProps}
      track={track}
      liked={isFavorites || track.is_liked}
      showFavoriteButton={!isFavorites}
      menuLabel={label}
      onPressEllipsis={actions.length > 0 ? openFallbackMenu : undefined}
      menuProps={{ actions, onSelect: selectAction, onOpenFallback: openFallbackMenu }}
    />
  );
}
