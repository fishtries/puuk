import React, { useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  FlatList,
  ScrollView,
  useWindowDimensions,
} from 'react-native';
import TrackCard from '../../shared/components/TrackCard';
import { areTrackIdsEqual, getTrackId } from '../../shared/domain/trackAdapter';

const COLUMN_GAP = 10;
const HORIZONTAL_PADDING = 20;
const SKELETON_ROWS = [1, 2];

function ShelfColumnSeparator() {
  return <View style={styles.separator} />;
}

/**
 * Splits tracks into columns where each column contains `rowsCount` stacked tracks.
 */
export function chunkTracksIntoColumns(tracks, rowsCount = 2) {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const columns = [];
  for (let i = 0; i < tracks.length; i += rowsCount) {
    columns.push(tracks.slice(i, i + rowsCount));
  }
  return columns;
}

export const HomeShelfTrackRow = React.memo(function HomeShelfTrackRow({
  track,
  currentTrack,
  isPlaying,
  isCurrent,
  isRowPlaying,
  onPlayTrack,
  onPressEllipsis,
  cardTestIDPrefix = 'home-shelf-card',
  menuTestIDPrefix = 'home-shelf-ellipsis',
}) {
  const trackId = getTrackId(track);
  const resolvedCurrent =
    isCurrent !== undefined ? Boolean(isCurrent) : areTrackIdsEqual(track, currentTrack);
  const resolvedPlaying =
    isRowPlaying !== undefined ? Boolean(isRowPlaying) : Boolean(isPlaying);
  return (
    <TrackCard
      track={track}
      onPress={onPlayTrack}
      onPressEllipsis={onPressEllipsis}
      current={resolvedCurrent}
      playing={resolvedPlaying}
      swipe={false}
      style={styles.trackCard}
      playTestID={`${cardTestIDPrefix}-${trackId}`}
      menuTestID={`${menuTestIDPrefix}-${trackId}`}
    />
  );
});

const HomeShelfColumn = React.memo(function HomeShelfColumn({
  columnTracks,
  colIndex,
  width,
  activeTrackId,
  isPlaying,
  onPlayTrack,
  onPressEllipsis,
  columnTestIDPrefix,
  cardTestIDPrefix,
  menuTestIDPrefix,
}) {
  const columnStyle = useMemo(() => [styles.column, { width }], [width]);

  return (
    <View style={columnStyle} testID={`${columnTestIDPrefix}-${colIndex}`}>
      {columnTracks.map((track) => {
        const trackId = getTrackId(track);
        const key = String(trackId);
        const isCurrent =
          activeTrackId !== null && trackId !== null && key === activeTrackId;
        return (
          <HomeShelfTrackRow
            key={key}
            track={track}
            isCurrent={isCurrent}
            isRowPlaying={isCurrent && isPlaying}
            onPlayTrack={onPlayTrack}
            onPressEllipsis={onPressEllipsis}
            cardTestIDPrefix={cardTestIDPrefix}
            menuTestIDPrefix={menuTestIDPrefix}
          />
        );
      })}
    </View>
  );
});

/**
 * Reusable Home screen track shelf matching slides 03 & 04
 * ("recently listened" and "from the vault"):
 * lowercase title + muted subtitle + stacked dark rounded TrackCards.
 */
const HomeTrackShelf = React.memo(function HomeTrackShelf({
  title,
  subtitle,
  headerAction,
  tracks = [],
  isLoading = false,
  currentTrack = null,
  isPlaying = false,
  onPlayTrack,
  onPressEllipsis,
  sectionTestID,
  skeletonTestID,
  columnTestIDPrefix = 'home-shelf-column',
  cardTestIDPrefix = 'home-shelf-card',
  menuTestIDPrefix = 'home-shelf-ellipsis',
}) {
  const windowDims = useWindowDimensions();
  const screenWidth = windowDims?.width || 390;

  const columns = useMemo(() => chunkTracksIntoColumns(tracks, 2), [tracks]);
  const hasTracks = Array.isArray(tracks) && tracks.length > 0;
  const fullColumnWidth = Math.max(240, screenWidth - HORIZONTAL_PADDING * 2);

  // Full width when there is a single pair; slight peek of the next pair when scrollable.
  const columnWidth = useMemo(() => {
    return columns.length > 1
      ? Math.round(fullColumnWidth * 0.92)
      : fullColumnWidth;
  }, [columns.length, fullColumnWidth]);

  const itemStride = columnWidth + COLUMN_GAP;

  const trackIdSet = useMemo(() => {
    const ids = new Set();
    if (Array.isArray(tracks)) {
      for (let i = 0; i < tracks.length; i++) {
        const id = getTrackId(tracks[i]);
        if (id !== null) ids.add(String(id));
      }
    }
    return ids;
  }, [tracks]);

  const activeTrackId = useMemo(() => {
    const id = getTrackId(currentTrack);
    if (id === null) return null;
    const key = String(id);
    return trackIdSet.has(key) ? key : null;
  }, [currentTrack, trackIdSet]);

  const effectiveIsPlaying = activeTrackId !== null && Boolean(isPlaying);

  const renderColumn = useCallback(
    ({ item: columnTracks, index: colIndex }) => {
      let columnActiveId = null;
      if (activeTrackId !== null) {
        for (let i = 0; i < columnTracks.length; i++) {
          const id = getTrackId(columnTracks[i]);
          if (id !== null && String(id) === activeTrackId) {
            columnActiveId = activeTrackId;
            break;
          }
        }
      }
      return (
        <HomeShelfColumn
          columnTracks={columnTracks}
          colIndex={colIndex}
          width={columnWidth}
          activeTrackId={columnActiveId}
          isPlaying={columnActiveId !== null && effectiveIsPlaying}
          onPlayTrack={onPlayTrack}
          onPressEllipsis={onPressEllipsis}
          columnTestIDPrefix={columnTestIDPrefix}
          cardTestIDPrefix={cardTestIDPrefix}
          menuTestIDPrefix={menuTestIDPrefix}
        />
      );
    },
    [
      columnWidth,
      columnTestIDPrefix,
      activeTrackId,
      effectiveIsPlaying,
      onPlayTrack,
      onPressEllipsis,
      cardTestIDPrefix,
      menuTestIDPrefix,
    ],
  );

  const keyExtractor = useCallback((column, colIdx) => {
    const ids = column.map((t) => getTrackId(t)).join('_');
    return ids || String(colIdx);
  }, []);

  const getItemLayout = useCallback(
    (_data, index) => ({
      length: columnWidth,
      offset: itemStride * index,
      index,
    }),
    [columnWidth, itemStride],
  );

  const skeletonColumnStyle = useMemo(
    () => [styles.column, { width: fullColumnWidth }],
    [fullColumnWidth],
  );

  if (!isLoading && !hasTracks && !headerAction) {
    return null;
  }

  return (
    <View style={styles.container} testID={sectionTestID}>
      <View style={styles.sectionHeader}>
        <View style={styles.headerTitleCol}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>
            {title}
          </Text>
          {Boolean(subtitle) && (
            <Text style={styles.sectionSubtitle}>{subtitle}</Text>
          )}
        </View>
        {headerAction}
      </View>

      {isLoading && !hasTracks ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.scrollList}
        >
          <View style={skeletonColumnStyle} testID={skeletonTestID}>
            {SKELETON_ROWS.map((key) => (
              <View key={key} style={styles.skeletonCard}>
                <View style={styles.skeletonCover} />
                <View style={styles.skeletonInfo}>
                  <View style={[styles.skeletonLine, styles.skeletonTitleLine]} />
                  <View style={[styles.skeletonLine, styles.skeletonSubtitleLine]} />
                </View>
              </View>
            ))}
          </View>
        </ScrollView>
      ) : hasTracks ? (
        <FlatList
          horizontal
          showsHorizontalScrollIndicator={false}
          scrollEnabled={columns.length > 1}
          initialNumToRender={2}
          maxToRenderPerBatch={1}
          windowSize={3}
          data={columns}
          keyExtractor={keyExtractor}
          getItemLayout={getItemLayout}
          renderItem={renderColumn}
          ItemSeparatorComponent={ShelfColumnSeparator}
          contentContainerStyle={styles.scrollList}
          snapToInterval={columns.length > 1 ? itemStride : undefined}
          decelerationRate="fast"
          snapToAlignment="start"
        />
      ) : null}
    </View>
  );
});

export default HomeTrackShelf;

const styles = StyleSheet.create({
  container: {
    marginBottom: 28,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    paddingHorizontal: HORIZONTAL_PADDING,
    marginBottom: 14,
  },
  headerTitleCol: {
    flex: 1,
  },
  sectionTitle: {
    fontSize: 22,
    fontWeight: '700',
    color: '#ffffff',
    letterSpacing: -0.4,
  },
  sectionSubtitle: {
    fontSize: 13,
    fontWeight: '400',
    color: 'rgba(255, 255, 255, 0.48)',
    letterSpacing: -0.1,
    marginTop: 3,
  },
  scrollList: {
    paddingHorizontal: HORIZONTAL_PADDING,
    paddingBottom: 2,
  },
  separator: {
    width: COLUMN_GAP,
  },
  column: {
    flexDirection: 'column',
    gap: 10,
  },
  trackCard: {
    backgroundColor: '#131315',
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
    marginBottom: 0,
  },
  skeletonCard: {
    minHeight: 68,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#131315',
    borderRadius: 14,
    paddingHorizontal: 12,
    paddingVertical: 9,
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.06)',
  },
  skeletonCover: {
    width: 50,
    height: 50,
    borderRadius: 8,
    backgroundColor: '#222226',
  },
  skeletonInfo: {
    flex: 1,
    marginLeft: 9,
    justifyContent: 'center',
  },
  skeletonLine: {
    borderRadius: 4,
    backgroundColor: '#222226',
  },
  skeletonTitleLine: {
    width: '68%',
    height: 14,
  },
  skeletonSubtitleLine: {
    width: '42%',
    height: 12,
    marginTop: 6,
  },
});
