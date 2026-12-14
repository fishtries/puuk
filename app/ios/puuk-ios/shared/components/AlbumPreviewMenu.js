import { useTranslation } from '../localization/useLanguage';
import { musicLabel } from '../localization/musicLabel';
import React from 'react';
import EntityPreviewMenu from './EntityPreviewMenu';

export default function AlbumPreviewMenu({ album, ...rowProps }) {
  const translate = useTranslation();
  return (
    <EntityPreviewMenu
      {...rowProps}
      openTitle={translate('openAlbum')}
      shareType="album"
      shareEntity={album}
      preview={{
        title: musicLabel(album.title, translate) || translate('unknownAlbum'),
        subtitle: musicLabel(album.album_artist || album.artist, translate),
        detail: album.year ? String(album.year) : undefined,
        symbol: 'opticaldisc',
      }}
    />
  );
}
