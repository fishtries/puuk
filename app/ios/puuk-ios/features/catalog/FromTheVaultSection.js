import React from 'react';
import { useTranslation } from '../../shared/localization/useLanguage';
import HomeTrackShelf from './HomeTrackShelf';

const FromTheVaultSection = React.memo(function FromTheVaultSection({
  tracks = [],
  isLoading = false,
  currentTrack = null,
  isPlaying = false,
  onPlayTrack,
  onPressEllipsis,
}) {
  const translate = useTranslation();

  return (
    <HomeTrackShelf
      title={translate('homeVaultTitle')}
      subtitle={translate('homeVaultSubtitle')}
      tracks={tracks}
      isLoading={isLoading}
      currentTrack={currentTrack}
      isPlaying={isPlaying}
      onPlayTrack={onPlayTrack}
      onPressEllipsis={onPressEllipsis}
      sectionTestID="from-the-vault-section"
      skeletonTestID="from-the-vault-skeleton"
      columnTestIDPrefix="from-the-vault-column"
      cardTestIDPrefix="from-the-vault-card"
      menuTestIDPrefix="from-the-vault-ellipsis"
    />
  );
});

export default FromTheVaultSection;
