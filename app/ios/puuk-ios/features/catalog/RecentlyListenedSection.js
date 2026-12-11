import React from 'react';
import { useTranslation } from '../../shared/localization/useLanguage';
import HomeTrackShelf, {
  chunkTracksIntoColumns,
  HomeShelfTrackRow,
} from './HomeTrackShelf';

export { chunkTracksIntoColumns };
export const chunkTracksIntoPages = chunkTracksIntoColumns;

export const RecentlyListenedTrackRow = React.memo(function RecentlyListenedTrackRow(props) {
  return (
    <HomeShelfTrackRow
      {...props}
      cardTestIDPrefix="recently-listened-card"
      menuTestIDPrefix="recently-listened-ellipsis"
    />
  );
});

export const RecentlyListenedCard = RecentlyListenedTrackRow;

const RecentlyListenedSection = React.memo(function RecentlyListenedSection({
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
      title={translate('homeRecentlyListened')}
      subtitle={translate('homeRecentlySubtitle')}
      tracks={tracks}
      isLoading={isLoading}
      currentTrack={currentTrack}
      isPlaying={isPlaying}
      onPlayTrack={onPlayTrack}
      onPressEllipsis={onPressEllipsis}
      sectionTestID="recently-listened-section"
      skeletonTestID="recently-listened-skeleton"
      columnTestIDPrefix="recently-listened-column"
      cardTestIDPrefix="recently-listened-card"
      menuTestIDPrefix="recently-listened-ellipsis"
    />
  );
});

export default RecentlyListenedSection;
