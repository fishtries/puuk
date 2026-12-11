import React, { useCallback, useMemo, useRef } from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import * as Haptics from 'expo-haptics';
import { useTranslation } from '../../shared/localization/useLanguage';
import { useCollectionCover } from '../../shared/media/collectionCover';
import CoverImage from '../../shared/media/CoverImage';
import EntityPreviewMenu from '../../shared/components/EntityPreviewMenu';
import { getSettings } from '../../shared/storage/settings';

const PinnedCard = React.memo(function PinnedCard({
  title,
  countLabel,
  cover,
  symbol,
  testID,
  onPress,
}) {
  const handlePress = useCallback(() => {
    if (getSettings().hapticsEnabled ?? true) {
      Haptics.selectionAsync().catch(() => {});
    }
    onPress?.();
  }, [onPress]);

  const preview = useMemo(
    () => ({
      title,
      subtitle: countLabel,
      symbol,
    }),
    [title, countLabel, symbol],
  );

  return (
    <EntityPreviewMenu
      style={styles.card}
      activeOpacity={0.78}
      onPress={handlePress}
      preview={preview}
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${countLabel}`}
      testID={testID}
    >
      <View style={styles.coverWrapper}>
        <CoverImage
          source={cover}
          style={styles.coverImage}
          accessible={false}
        />
      </View>
      <Text style={styles.cardTitle} numberOfLines={1}>
        {title}
      </Text>
      <Text style={styles.cardSubtitle} numberOfLines={1}>
        {countLabel}
      </Text>
    </EntityPreviewMenu>
  );
});

const PinnedShelfSection = React.memo(function PinnedShelfSection({
  favoritesCount = 0,
  offlineCount = 0,
  botImportsCount = 0,
  botImportTracks = [],
  navigation,
}) {
  const translate = useTranslation();
  const favoritesCover = useCollectionCover('favorites');
  const downloadsCover = useCollectionCover('downloads');
  const importsCover = useCollectionCover('imports');
  const botImportTracksRef = useRef(botImportTracks);
  botImportTracksRef.current = botImportTracks;

  const openFavorites = useCallback(() => {
    navigation?.navigate('Playlist', {
      playlistId: 'favorites',
      playlistName: translate('favorites'),
    });
  }, [navigation, translate]);

  const openOffline = useCallback(() => {
    navigation?.navigate('Downloaded');
  }, [navigation]);

  const openBotImports = useCallback(() => {
    const tracks = botImportTracksRef.current;
    navigation?.navigate('Playlist', {
      playlistId: 'bot-imports',
      playlistName: translate('botImportsTitle'),
      tracks: tracks.length > 0 ? tracks : undefined,
      isReadOnly: true,
    });
  }, [navigation, translate]);

  return (
    <View style={styles.container} testID="pinned-shelf-section">
      <View style={styles.sectionHeader}>
        <View style={styles.headerTitleCol}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>
            {translate('homePinnedTitle')}
          </Text>
          <Text style={styles.sectionSubtitle}>
            {translate('homePinnedSubtitle')}
          </Text>
        </View>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollList}
      >
        <PinnedCard
          title={translate('homePinnedFavorites')}
          countLabel={translate('trackCount', { count: favoritesCount })}
          cover={favoritesCover}
          symbol="heart.fill"
          testID="pinned-card-favorites"
          onPress={openFavorites}
        />
        <PinnedCard
          title={translate('homePinnedOffline')}
          countLabel={translate('trackCount', { count: offlineCount })}
          cover={downloadsCover}
          symbol="arrow.down.circle"
          testID="pinned-card-offline"
          onPress={openOffline}
        />
        <PinnedCard
          title={translate('homePinnedBotImports')}
          countLabel={translate('trackCount', { count: botImportsCount })}
          cover={importsCover}
          symbol="paperplane.fill"
          testID="pinned-card-bot-imports"
          onPress={openBotImports}
        />
      </ScrollView>
    </View>
  );
});

export default PinnedShelfSection;

const styles = StyleSheet.create({
  container: {
    marginBottom: 28,
  },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-end',
    paddingHorizontal: 20,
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
    paddingHorizontal: 20,
    gap: 12,
    paddingBottom: 4,
  },
  card: {
    width: 124,
  },
  coverWrapper: {
    width: 124,
    height: 124,
    borderRadius: 18,
    backgroundColor: '#16161a',
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  coverImage: {
    width: '100%',
    height: '100%',
  },
  cardTitle: {
    fontSize: 15,
    fontWeight: '600',
    color: '#ffffff',
    marginTop: 10,
    letterSpacing: -0.2,
  },
  cardSubtitle: {
    fontSize: 12,
    fontWeight: '400',
    color: 'rgba(255, 255, 255, 0.48)',
    marginTop: 2,
  },
});
