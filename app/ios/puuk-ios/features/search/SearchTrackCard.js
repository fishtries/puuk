import React from 'react';
import TrackCard from '../../shared/components/TrackCard';
import { musicLabel } from '../../shared/localization/musicLabel';
import { useTranslation } from '../../shared/localization/useLanguage';

export default React.memo(function SearchTrackCard({ track, onPlayTrack, ...props }) {
  const translate = useTranslation();
  return (
    <TrackCard
      {...props}
      track={track}
      onPress={onPlayTrack}
      accessibilityLabel={translate('playTrackBy', {
        title: musicLabel(track.title, translate),
        artist: musicLabel(track.artist, translate),
      })}
    />
  );
});
