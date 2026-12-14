import React from 'react';
import { useTranslation } from '../localization/useLanguage';
import { musicLabel } from '../localization/musicLabel';
import EntityPreviewMenu from './EntityPreviewMenu';

export default function ArtistPreviewMenu({ artist, ...rowProps }) {
  const translate = useTranslation();
  return (
    <EntityPreviewMenu
      {...rowProps}
      openTitle={translate('goToArtist')}
      shareType="artist"
      shareEntity={{ share_id: artist.share_id, id: artist.artist_id ?? artist.id }}
      preview={{
        title: musicLabel(artist.name, translate) || translate('unknownArtist'),
        subtitle: translate('artist'),
        detail: typeof artist.track_count === 'number'
          ? translate('trackCount', { count: artist.track_count })
          : undefined,
        symbol: 'music.mic',
      }}
    />
  );
}
