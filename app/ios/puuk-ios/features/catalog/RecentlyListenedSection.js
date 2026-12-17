import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';
import { useLibraryAccent } from '../library/libraryTheme';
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
  navigation,
  tracks = [],
  isLoading = false,
  currentTrack = null,
  isPlaying = false,
  onPlayTrack,
  onPressEllipsis,
}) {
  const translate = useTranslation();
  const accent = useLibraryAccent();
  const allHistory = translate('libraryAllHistory');

  return (
    <HomeTrackShelf
      title={translate('homeRecentlyListened')}
      subtitle={tracks?.length || isLoading ? translate('homeRecentlySubtitle') : null}
      headerAction={navigation?.navigate && (
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={allHistory}
          onPress={() => navigation.navigate('ListeningHistory')}
          style={styles.historyButton}
        >
          <Text style={[styles.historyText, { color: accent }]}>{allHistory}</Text>
        </TouchableOpacity>
      )}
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

const styles = StyleSheet.create({
  historyButton: {
    minHeight: 44,
    justifyContent: 'center',
    paddingLeft: 8,
    maxWidth: '40%',
  },
  historyText: {
    fontSize: 13,
    fontWeight: '500',
  },
});
