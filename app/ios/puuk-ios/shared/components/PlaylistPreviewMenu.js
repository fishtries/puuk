import React from 'react';
import { useTranslation } from '../localization/useLanguage';
import EntityPreviewMenu from './EntityPreviewMenu';

export default function PlaylistPreviewMenu({ playlist, ...rowProps }) {
  const translate = useTranslation();
  return (
    <EntityPreviewMenu
      {...rowProps}
      preview={{
        title: playlist.name || translate('playlist'),
        subtitle: playlist.track_count == null
          ? translate('playlist')
          : translate('trackCount', { count: playlist.track_count }),
        symbol: 'music.note.list',
      }}
    />
  );
}
