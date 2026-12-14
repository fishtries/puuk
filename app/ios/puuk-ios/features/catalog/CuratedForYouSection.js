import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  TouchableOpacity,
  Image,
  DeviceEventEmitter,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, { FadeInRight, useReducedMotion } from 'react-native-reanimated';
import * as Haptics from 'expo-haptics';
import { useTranslation } from '../../shared/localization/useLanguage';
import { useMixCover } from '../../shared/media/mixCover';
import { formatMixTitle } from '../../shared/localization/formatMixTitle';
import EntityPreviewMenu from '../../shared/components/EntityPreviewMenu';
import { fetchPersonalizedRecommendations } from '../../shared/api/recommendations';
import { getSettings, addSettingsListener } from '../../shared/storage/settings';
import {
  getAuthToken,
  addAuthListener,
  getCachedUser,
  isNetworkError,
} from '../../shared/api/api';
import { getCachedCatalog, setCachedCatalog } from '../../shared/api/apiCache';
import { syncStateManager } from '../../shared/sync/syncState';

const AnimatedTouchable = Animated.createAnimatedComponent(TouchableOpacity);
const CARD_GRADIENT_COLORS = ['transparent', 'rgba(0, 0, 0, 0.35)'];
const CARD_GRADIENT_LOCATIONS = [0.55, 1];
const PLAY_BUTTON_HIT_SLOP = { top: 8, bottom: 8, left: 8, right: 8 };

function areCuratedSectionsEqual(prev, next) {
  if (prev === next) return true;
  if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) {
    return false;
  }
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a?.id !== b?.id ||
      a?.genre !== b?.genre ||
      a?.title !== b?.title ||
      (a?.tracks?.length || 0) !== (b?.tracks?.length || 0)
    ) {
      return false;
    }
    const aTracks = a?.tracks || [];
    const bTracks = b?.tracks || [];
    for (let j = 0; j < aTracks.length; j++) {
      if (aTracks[j]?.id !== bTracks[j]?.id) return false;
    }
  }
  return true;
}

// Match subgenres before their broader families (cloud rap before rap, etc.).
const GENRE_ARTWORK_RULES = [
  ['cloud-rap', /cloud[ -]?rap/i],
  ['trap', /trap/i],
  ['breakbeat', /break/i],
  ['liquid-dnb', /liquid/i],
  ['jungle', /jungle|джангл/i],
  ['drum-and-bass', /drum|d[ -]?n[ -]?b|d&b/i],
  ['techno', /techno/i],
  ['shoegaze', /shoegaze/i],
  ['hyperpop', /hyper[ -]?pop/i],
  ['ambient', /ambient|chill|downtempo|drone|new age|lo-?fi|meditat/i],
  ['electronic', /electro|house|trance|idm|synth|dubstep|club|dance(?!hall)|garage|ukg/i],
  ['hip-hop', /hip[ -]?hop|rap|drill|grime|boom bap|phonk/i],
  ['pop', /pop|dream/i],
  ['latin', /latin|reggaeton|salsa|bossa|afrobeat/i],
  ['rock', /rock|metal|punk|grunge|alternative|indie/i],
  ['folk-country', /folk|country|acoustic|americana|singer/i],
  ['funk-disco', /funk|disco|boogie/i],
  ['rnb-soul', /r&b|rnb|soul|gospel/i],
  ['jazz', /jazz|fusion|bebop|blues|swing/i],
  ['reggae', /reggae|dub|ska|dancehall/i],
  ['soundtracks', /soundtrack|score|classical|orchestral|cinematic|stage|screen/i],
];

export function selectCuratedArtwork(sections) {
  if (!Array.isArray(sections)) return [];
  const matches = sections.map(section => {
    const label = section?.genre?.trim() || section?.title || '';
    return GENRE_ARTWORK_RULES.find(([, pattern]) => pattern.test(label))?.[0];
  });
  // An unknown genre must not take the artwork of a later exact match.
  const available = GENRE_ARTWORK_RULES.map(([key]) => key).filter(key => !matches.includes(key));
  const used = new Set();
  return matches.map((key, index) => {
    const choice = key && !used.has(key) ? key
      : available.shift() ?? GENRE_ARTWORK_RULES[index % GENRE_ARTWORK_RULES.length][0];
    used.add(choice);
    return choice;
  });
}

let memoryCachedSections = null;

export const CuratedMixCard = React.memo(function CuratedMixCard({
  section,
  index,
  artwork,
  hapticsEnabled = true,
  reduceMotion = false,
  onPress,
  onPlayPress,
}) {
  const translate = useTranslation();
  const cover = useMixCover(artwork);
  const title = formatMixTitle(section, translate).toLowerCase();
  const subtitle = translate('homePersonalizedMix');
  const trackCount = section.tracks?.length || 0;
  const trackCountLabel = translate('trackCount', { count: trackCount });

  const handleCardPress = useCallback(() => {
    if (hapticsEnabled) {
      Haptics.selectionAsync().catch(() => {});
    }
    onPress?.(section, artwork);
  }, [hapticsEnabled, onPress, section, artwork]);

  const handlePlay = useCallback(
    (e) => {
      e?.stopPropagation?.();
      if (hapticsEnabled) {
        Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      }
      if (onPlayPress) {
        onPlayPress(section, artwork);
      } else {
        onPress?.(section, artwork);
      }
    },
    [hapticsEnabled, onPlayPress, onPress, section, artwork],
  );

  const preview = useMemo(
    () => ({
      title,
      subtitle,
      detail: trackCountLabel,
      symbol: 'music.note.list',
    }),
    [title, subtitle, trackCountLabel],
  );

  const entering = useMemo(
    () =>
      reduceMotion
        ? undefined
        : FadeInRight.delay(Math.min(index * 45, 270)).duration(320),
    [reduceMotion, index],
  );

  return (
    <EntityPreviewMenu
      as={AnimatedTouchable}
      entering={entering}
      style={styles.card}
      activeOpacity={0.78}
      onPress={handleCardPress}
      preview={preview}
      accessibilityRole="button"
      accessibilityLabel={`${title}, ${subtitle}, ${trackCountLabel}`}
      testID={`curated-mix-card-${section.id || index}`}
    >
      <View style={styles.coverWrapper}>
        <Image
          accessible={false}
          source={cover}
          resizeMode="cover"
          style={styles.coverImage}
          testID={`curated-mix-artwork-${section.id || index}`}
        />
        <LinearGradient
          colors={CARD_GRADIENT_COLORS}
          locations={CARD_GRADIENT_LOCATIONS}
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
        />
        <TouchableOpacity
          style={styles.playButtonOverlay}
          activeOpacity={0.8}
          onPress={handlePlay}
          accessibilityRole="button"
          accessibilityLabel={translate('playNamed', { title })}
          hitSlop={PLAY_BUTTON_HIT_SLOP}
          testID={`curated-mix-play-${section.id || index}`}
        >
          <Ionicons
            name="play"
            size={15}
            color="#ffffff"
            style={styles.playIconOffset}
          />
        </TouchableOpacity>
      </View>

      <Text style={styles.cardTitle} numberOfLines={1}>
        {title}
      </Text>
      <Text style={styles.cardSubtitle} numberOfLines={1}>
        {subtitle}
      </Text>
    </EntityPreviewMenu>
  );
});

const CuratedForYouSection = React.memo(function CuratedForYouSection({
  currentUser,
  navigation,
  onPlayTrackList,
  sections: propSections,
}) {
  const translate = useTranslation();
  const reduceMotion = useReducedMotion();
  const [sections, setSections] = useState(() => {
    if (Array.isArray(propSections)) return propSections;
    if (Array.isArray(memoryCachedSections)) return memoryCachedSections;
    return [];
  });
  const [hapticsEnabled, setHapticsEnabled] = useState(
    () => getSettings().hapticsEnabled ?? true,
  );
  const abortControllerRef = useRef(null);

  useEffect(() => {
    return addSettingsListener((s) => {
      if (typeof s.hapticsEnabled === 'boolean') {
        setHapticsEnabled(s.hapticsEnabled);
      }
    });
  }, []);

  useEffect(() => {
    if (Array.isArray(propSections)) {
      setSections(propSections);
    }
  }, [propSections]);

  const loadRecommendations = useCallback(
    async (isForced = false) => {
      if (propSections !== undefined) return;

      const user = currentUser || getCachedUser();
      if (!user && !(await getAuthToken())) {
        setSections((prev) => (prev.length === 0 ? prev : []));
        return;
      }

      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
      const controller = new AbortController();
      abortControllerRef.current = controller;

      const resolvedUserId = user?.id ?? user?.user_id;
      const cacheOptions =
        resolvedUserId !== undefined
          ? { ttlMs: 10 * 60 * 1000, userId: resolvedUserId }
          : { ttlMs: 10 * 60 * 1000 };

      if (!isForced) {
        try {
          const cached = await getCachedCatalog('genre_mixes', cacheOptions);
          if (controller.signal.aborted) return;
          if (cached && Array.isArray(cached.data) && cached.data.length > 0) {
            memoryCachedSections = cached.data;
            setSections((prev) =>
              areCuratedSectionsEqual(prev, cached.data) ? prev : cached.data,
            );
            if (!cached.isStale) return;
          }
        } catch {}
      }

      syncStateManager.startOperation('genre_mixes', {
        retryFn: () => loadRecommendations(true),
      });

      try {
        const response = await fetchPersonalizedRecommendations({
          limit: 20,
          sections: 3,
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          const resultSections = Array.isArray(response.sections)
            ? response.sections
            : [];
          memoryCachedSections = resultSections;
          setSections((prev) =>
            areCuratedSectionsEqual(prev, resultSections) ? prev : resultSections,
          );
          setCachedCatalog(
            'genre_mixes',
            resultSections,
            resolvedUserId !== undefined ? { userId: resolvedUserId } : undefined,
          ).catch(() => {});
          syncStateManager.finishOperation('genre_mixes', { success: true });
        }
      } catch (e) {
        if (e?.name === 'AbortError' || controller.signal.aborted) {
          syncStateManager.cancelOperation('genre_mixes');
          return;
        }
        console.warn('[CuratedForYouSection error]', e);
        if (!memoryCachedSections) {
          setSections((prev) => (prev.length === 0 ? prev : []));
        }
        syncStateManager.finishOperation('genre_mixes', {
          success: false,
          status: e?.status,
          isServer: e?.status >= 500,
          isNetwork: isNetworkError(e),
          messageKey:
            e?.status >= 500
              ? 'serverTemporarilyUnavailable'
              : 'mixesLoadFailed',
        });
      }
    },
    [currentUser, propSections],
  );

  useEffect(() => {
    loadRecommendations();

    const unsubAuth = addAuthListener(() => {
      loadRecommendations();
    });

    const subRefresh = DeviceEventEmitter.addListener(
      'PUUK_REFRESH_RECOMMENDATIONS',
      () => loadRecommendations(true),
    );

    return () => {
      unsubAuth();
      subRefresh.remove();
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [loadRecommendations]);

  const handleOpenMix = useCallback(
    (section, artwork) => {
      const mixTitle = formatMixTitle(section, translate);
      if (navigation && typeof navigation.navigate === 'function') {
        navigation.navigate('Playlist', {
          playlistId: section.id,
          playlistName: mixTitle,
          tracks: section.tracks,
          genreMix: { genre: section.genre, title: section.title, coverKey: artwork },
          isReadOnly: true,
        });
      } else if (onPlayTrackList && section.tracks?.length > 0) {
        onPlayTrackList(section.tracks, 0);
      }
    },
    [navigation, onPlayTrackList, translate],
  );

  const handlePlayMix = useCallback(
    (section, artwork) => {
      if (onPlayTrackList && section.tracks?.length > 0) {
        onPlayTrackList(section.tracks, 0);
      } else {
        handleOpenMix(section, artwork);
      }
    },
    [onPlayTrackList, handleOpenMix],
  );

  const artworks = useMemo(() => selectCuratedArtwork(sections), [sections]);

  if (!sections || sections.length === 0) {
    return null;
  }

  return (
    <View style={styles.container} testID="curated-for-you-section">
      <View style={styles.sectionHeader}>
        <View style={styles.headerTitleCol}>
          <Text accessibilityRole="header" style={styles.sectionTitle}>
            {translate('homeCuratedTitle')}
          </Text>
          <Text style={styles.sectionSubtitle}>
            {translate('homeCuratedSubtitle')}
          </Text>
        </View>
      </View>

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.scrollList}
      >
        {sections.map((section, index) => (
          <CuratedMixCard
            key={section.id || `curated-${index}`}
            section={section}
            index={index}
            artwork={artworks[index]}
            hapticsEnabled={hapticsEnabled}
            reduceMotion={Boolean(reduceMotion)}
            onPress={handleOpenMix}
            onPlayPress={handlePlayMix}
          />
        ))}
      </ScrollView>
    </View>
  );
});

export default CuratedForYouSection;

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
    width: 152,
  },
  coverWrapper: {
    width: 152,
    height: 152,
    borderRadius: 18,
    backgroundColor: '#16161a',
    overflow: 'hidden',
    position: 'relative',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.08)',
  },
  coverImage: {
    width: '100%',
    height: '100%',
  },
  playButtonOverlay: {
    position: 'absolute',
    bottom: 10,
    right: 10,
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(0, 0, 0, 0.58)',
    borderWidth: 1,
    borderColor: 'rgba(255, 255, 255, 0.16)',
    justifyContent: 'center',
    alignItems: 'center',
  },
  playIconOffset: {
    marginLeft: 2,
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
