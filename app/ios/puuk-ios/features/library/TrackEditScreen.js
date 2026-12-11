import { localizedErrorMessage } from '../../shared/localization/errorMessage';
import {
  useLanguage,
  useTranslation,
} from '../../shared/localization/useLanguage';
import React, { useState, useEffect, useRef } from 'react';
import {
  ActionSheetIOS,
  Keyboard,
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  DeviceEventEmitter,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import * as ImagePicker from 'expo-image-picker';
import CoverImage from '../../shared/media/CoverImage';
import {
  authFetch,
  SERVER_URL,
  parseApiErrorMessage,
} from '../../shared/api/api';
import {
  getSettings,
  addSettingsListener,
} from '../../shared/storage/settings';
import { getTrackId, normalizeTrack } from '../../shared/domain/trackAdapter';
import styles, { colors } from './trackEditScreenStyles';
import TrackEditSearchSheet from './TrackEditSearchSheet';
import TrackReplaceSheet from './TrackReplaceSheet';
import ArtistCreditsEditor from '../../shared/components/ArtistCreditsEditor';

export default function TrackEditScreen({ route, navigation }) {
  const insets = useSafeAreaInsets();
  const { fontScale, width } = useWindowDimensions();
  const language = useLanguage();
  const translate = useTranslation();
  const errorCopy = (message, key) =>
    localizedErrorMessage(message, translate(key), language);
  const routeTrack = route?.params?.track;
  const track =
    normalizeTrack(routeTrack, { serverUrl: SERVER_URL }) || routeTrack || {};
  const trackId = getTrackId(routeTrack);

  const [accentColor, setAccentColor] = useState(
    () => getSettings().accentColor || '#FFDAB9',
  );

  const edited = useRef({});
  const mark = (field, setter) => (value) => {
    edited.current[field] = true;
    setter(value);
  };

  // Track field states
  const [title, setTitle] = useState(track.title || '');
  const [credits, setCredits] = useState(track);
  const [creditsOpen, setCreditsOpen] = useState(false);
  const artist = credits.artist || '';
  const [album, setAlbum] = useState(track.album || '');
  const initialPosition =
    track.track_number !== undefined &&
    track.track_number !== null &&
    track.track_number !== ''
      ? String(track.track_number)
      : track.album_track_position !== undefined &&
          track.album_track_position !== null
        ? String(track.album_track_position)
        : '';
  const [albumPosition, setAlbumPosition] = useState(initialPosition);
  const [lyrics, setLyrics] = useState('');

  // Cover states
  const originalCover =
    track.coverArt ||
    (trackId !== null
      ? `${SERVER_URL}/api/cover/${encodeURIComponent(String(trackId))}`
      : null);
  const [coverPreview, setCoverPreview] = useState(originalCover);
  const [coverUrl, setCoverUrl] = useState(null);
  const [coverBase64, setCoverBase64] = useState(null);
  const [coverAction, setCoverAction] = useState('keep');

  const [section, setSection] = useState('metadata');
  const [searchOpen, setSearchOpen] = useState(false);
  const [replaceOpen, setReplaceOpen] = useState(false);
  const [selectedLrclib, setSelectedLrclib] = useState(null);
  const [searchQueries, setSearchQueries] = useState({});

  // Saving state
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);

  useEffect(() => {
    const unsub = addSettingsListener((s) => {
      if (s.accentColor) setAccentColor(s.accentColor);
    });
    return unsub;
  }, []);

  useEffect(() => {
    if (trackId === null) return;
    // Fetch fresh track details from server (album, lyrics, etc.)
    authFetch(`/api/tracks/${encodeURIComponent(String(trackId))}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) {
          if (data.title && !edited.current.title) setTitle(data.title);
          if (!edited.current.credits)
            setCredits(normalizeTrack(data, { serverUrl: SERVER_URL }) || data);
          if (
            !edited.current.album &&
            data.album &&
            data.album !== 'Unknown Album'
          )
            setAlbum(data.album);
          if (!edited.current.albumPosition) {
            const fetchedPos =
              data.track_number !== undefined &&
              data.track_number !== null &&
              data.track_number !== ''
                ? String(data.track_number)
                : data.album_track_position !== undefined &&
                    data.album_track_position !== null
                  ? String(data.album_track_position)
                  : '';
            if (fetchedPos) setAlbumPosition(fetchedPos);
          }
          if (data.lyrics && !edited.current.lyrics) setLyrics(data.lyrics);
          if (data.coverArt && !edited.current.cover) {
            // Append timestamp to avoid cached image if refreshed
            setCoverPreview(data.coverArt);
          }
        }
      })
      .catch(() => {});
  }, [trackId]);

  // Pick cover from photo library ("добавить обложку сам")
  const handlePickImage = async () => {
    try {
      const permission =
        await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) {
        Alert.alert(
          translate('permissionRequired'),
          translate('photoPermissionTrack'),
        );
        return;
      }

      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        allowsEditing: true,
        aspect: [1, 1],
        quality: 0.85,
        base64: true,
      });

      if (!result.canceled && result.assets && result.assets.length > 0) {
        const asset = result.assets[0];
        edited.current.cover = true;
        setCoverPreview(asset.uri);
        setCoverBase64(
          asset.base64 ? `data:image/jpeg;base64,${asset.base64}` : null,
        );
        setCoverUrl(null);
        setCoverAction('replace');
      }
    } catch (e) {
      console.warn('Image picker error:', e);
      Alert.alert(translate('error'), translate('imagePickFailed'));
    }
  };

  // Revert cover to original
  const handleRevertCover = () => {
    edited.current.cover = true;
    setCoverPreview(originalCover);
    setCoverUrl(null);
    setCoverBase64(null);
    setCoverAction('keep');
  };

  // Remove cover
  const handleRemoveCover = () => {
    setCoverBase64(null);
    setCoverUrl(null);
    edited.current.cover = true;
    setCoverPreview(null);
    setCoverAction(coverAction === 'remove' ? 'keep' : 'remove');
  };

  // Apply downloaded metadata result
  const handleApplyMetadata = (result) => {
    if (result.title) mark('title', setTitle)(result.title);
    if (result.album) mark('album', setAlbum)(result.album);
    if (result.track_number) {
      mark('albumPosition', setAlbumPosition)(String(result.track_number));
    }
    if (result.cover_url) {
      edited.current.cover = true;
      setCoverPreview(result.cover_url);
      setCoverUrl(result.cover_url);
      setCoverBase64(null);
      setCoverAction('replace');
    }
    const combined = `${result.artist || ''} ${result.title || ''}`.trim();
    if (combined) {
      setSearchQueries((queries) => ({ ...queries, lyrics: combined }));
    }
    setSearchOpen(false);
  };

  const handleSelectLyric = (result) => {
    mark('lyrics', setLyrics)(result.syncedLyrics || result.plainLyrics || '');
    const isKaraoke = Boolean(result.has_word_sync || result.hasWordSync);
    setSelectedLrclib(
      isKaraoke && (result.id || result.lyricsfile)
        ? { id: result.id ?? null, lyricsfile: result.lyricsfile ?? null }
        : null,
    );
    setSearchOpen(false);
  };

  // Save all changes
  const handleSave = async () => {
    if (trackId === null) {
      Alert.alert(translate('error'), translate('invalidTrackId'));
      return;
    }
    if (!title.trim()) {
      setSection('metadata');
      Alert.alert(translate('error'), translate('trackTitleRequired'));
      return;
    }

    Keyboard.dismiss();
    setIsSaving(true);
    try {
      const rawPos = albumPosition.trim();
      const posMatch = rawPos.match(/^\s*(\d+)/);
      const parsedPos = posMatch ? parseInt(posMatch[1], 10) : null;

      const payload = {
        title: title.trim(),
        album: album.trim() || 'Unknown Album',
        lyrics: lyrics || '',
        track_number: rawPos || null,
        album_track_position: parsedPos,
        cover_action: coverAction,
        cover_url: coverAction === 'replace' ? coverUrl : null,
        cover_base64: coverAction === 'replace' ? coverBase64 : null,
      };

      const res = await authFetch(
        `/api/tracks/${encodeURIComponent(String(trackId))}`,
        {
          method: 'PATCH',
          body: payload,
        },
      );

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(
          parseApiErrorMessage(errData, translate('updateTrackFailed')),
        );
      }

      const savedData = await res.json().catch(() => ({}));
      let updatedContentVersion = savedData?.track?.content_version ?? null;

      if (selectedLrclib) {
        let importBody = {
          ...(selectedLrclib.id ? { lrclib_id: selectedLrclib.id } : {}),
          ...(selectedLrclib.lyricsfile
            ? { lyricsfile: selectedLrclib.lyricsfile }
            : {}),
        };
        let importRes = await authFetch(
          `/api/tracks/${encodeURIComponent(String(trackId))}/word-lyrics/import-lrclib`,
          {
            method: 'POST',
            timeout: 20000,
            body: importBody,
          },
        ).catch(() => null);

        if ((!importRes || !importRes.ok) && !selectedLrclib.lyricsfile && selectedLrclib.id) {
          const directRes = await fetch(
            `https://lrclib.net/api/get/${selectedLrclib.id}`,
            { headers: { Accept: 'application/json' } },
          ).catch(() => null);
          const directJson = directRes?.ok ? await directRes.json().catch(() => null) : null;
          if (directJson?.lyricsfile) {
            importRes = await authFetch(
              `/api/tracks/${encodeURIComponent(String(trackId))}/word-lyrics/import-lrclib`,
              {
                method: 'POST',
                timeout: 20000,
                body: { lrclib_id: selectedLrclib.id, lyricsfile: directJson.lyricsfile },
              },
            );
          }
        }

        if (!importRes || !importRes.ok) {
          const importErr = importRes ? await importRes.json().catch(() => ({})) : {};
          throw new Error(
            parseApiErrorMessage(importErr, 'Karaoke lyrics import failed'),
          );
        }
        const importData = await importRes.json().catch(() => ({}));
        if (importData?.audio_sha256) {
          updatedContentVersion = importData.audio_sha256;
        }
      }

      // Notify rest of the app about update
      DeviceEventEmitter.emit('PUUK_TRACK_UPDATED', {
        ...track,
        ...credits,
        ...(savedData?.track || {}),
        id: trackId,
        track_id: trackId,
        title: title.trim(),
        album: album.trim() || 'Unknown Album',
        lyrics: lyrics || '',
        content_version: updatedContentVersion,
        track_number: rawPos || null,
        album_track_position: parsedPos,
        coverArt:
          coverAction === 'remove' ? null : coverPreview || track.coverArt,
      });
      if (edited.current.lyrics || selectedLrclib) {
        DeviceEventEmitter.emit('PUUK_LYRICS_UPDATED', {
          trackId: String(trackId),
          contentVersion: updatedContentVersion,
        });
      }

      Alert.alert(translate('success'), translate('trackUpdated'), [
        { text: translate('ok'), onPress: () => navigation.goBack() },
      ]);
    } catch (e) {
      const msg =
        e?.message ||
        (typeof e === 'string'
          ? e
          : parseApiErrorMessage(e, translate('updateTrackFailed')));
      Alert.alert(translate('error'), errorCopy(msg, 'updateTrackFailed'));
    } finally {
      setIsSaving(false);
    }
  };

  // Delete track from library (irreversible: Qdrant vector, audio file, DB row)
  const handleDelete = () => {
    if (trackId === null) {
      Alert.alert(translate('error'), translate('invalidTrackId'));
      return;
    }
    Alert.alert(
      translate('deleteTrack'),
      translate('deleteTrackPrompt', { title: title.trim() || track.title }),
      [
        { text: translate('cancel'), style: 'cancel' },
        {
          text: translate('delete'),
          style: 'destructive',
          onPress: async () => {
            setIsDeleting(true);
            try {
              const res = await authFetch(
                `/api/tracks/${encodeURIComponent(String(trackId))}`,
                { method: 'DELETE' },
              );
              if (!res.ok) {
                const errData = await res.json().catch(() => ({}));
                throw new Error(
                  parseApiErrorMessage(errData, translate('deleteTrackFailed')),
                );
              }
              DeviceEventEmitter.emit('PUUK_TRACK_DELETED', {
                id: trackId,
                track_id: trackId,
              });
              navigation.goBack();
            } catch (e) {
              const msg =
                e?.message ||
                (typeof e === 'string'
                  ? e
                  : parseApiErrorMessage(e, translate('deleteTrackFailed')));
              Alert.alert(
                translate('error'),
                errorCopy(msg, 'deleteTrackFailed'),
              );
            } finally {
              setIsDeleting(false);
            }
          },
        },
      ],
    );
  };

  const showActions = (heading, actions) => {
    Keyboard.dismiss();
    const cancel = translate('cancel');
    const destructiveButtonIndex = actions.findIndex(
      ({ destructive }) => destructive,
    );
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: heading,
          options: [...actions.map(({ label }) => label), cancel],
          cancelButtonIndex: actions.length,
          ...(destructiveButtonIndex >= 0 ? { destructiveButtonIndex } : {}),
          userInterfaceStyle: 'dark',
        },
        (index) => actions[index]?.onPress(),
      );
      return;
    }
    Alert.alert(
      heading,
      undefined,
      [
        ...actions.map(({ label, destructive, onPress }) => ({
          text: label,
          style: destructive ? 'destructive' : 'default',
          onPress,
        })),
        { text: cancel, style: 'cancel' },
      ],
      { cancelable: true },
    );
  };

  const showCoverActions = () => {
    const actions = [
      { label: translate('choosePhoto'), onPress: handlePickImage },
    ];
    if (coverPreview) {
      actions.push({
        label: translate('remove'),
        destructive: true,
        onPress: handleRemoveCover,
      });
    }
    if (coverAction !== 'keep') {
      actions.push({ label: translate('reset'), onPress: handleRevertCover });
    }
    showActions(translate('trackEditCover'), actions);
  };

  const showTrackActions = () =>
    showActions(translate('actions'), [
      { label: translate('choosePhoto'), onPress: handlePickImage },
      { label: translate('replaceTrackAction'), onPress: () => setReplaceOpen(true) },
      {
        label: translate('deleteTrack'),
        destructive: true,
        onPress: handleDelete,
      },
    ]);

  const handleTrackReplaced = (replaced) => {
    const normalized = normalizeTrack(replaced, { serverUrl: SERVER_URL }) || replaced;
    edited.current = {};
    setTitle(normalized.title || '');
    setCredits(normalized);
    setAlbum(
      normalized.album && normalized.album !== 'Unknown Album'
        ? normalized.album
        : '',
    );
    const nextPos =
      normalized.track_number !== undefined &&
      normalized.track_number !== null &&
      normalized.track_number !== ''
        ? String(normalized.track_number)
        : normalized.album_track_position !== undefined &&
            normalized.album_track_position !== null
          ? String(normalized.album_track_position)
          : '';
    setAlbumPosition(nextPos);
    setLyrics(normalized.lyrics || '');
    setCoverAction('keep');
    setCoverUrl(null);
    setCoverBase64(null);
    setCoverPreview(normalized.coverArt || originalCover);
    setSelectedLrclib(null);
    setReplaceOpen(false);

    const eventPayload = {
      ...track,
      ...normalized,
      id: trackId,
      track_id: trackId,
    };
    DeviceEventEmitter.emit('PUUK_TRACK_UPDATED', eventPayload);
    DeviceEventEmitter.emit('PUUK_TRACK_REPLACED', eventPayload);
    DeviceEventEmitter.emit('PUUK_LYRICS_UPDATED', {
      trackId: String(trackId),
      contentVersion: normalized.content_version ?? null,
    });
    Alert.alert(translate('success'), translate('replaceTrackSuccess'));
  };

  const changeSection = (nextSection) => {
    if (section !== nextSection) {
      Keyboard.dismiss();
      setSection(nextSection);
    }
  };

  const editingLyrics = section === 'lyrics';
  const busy = isSaving || isDeleting;
  const stackAlbumFields =
    (width - insets.left - insets.right - 68) / fontScale < 200;
  const searchLabel = translate(
    editingLyrics ? 'trackEditFindLyrics' : 'trackEditFindMetadata',
  );
  const lyricsFormat = selectedLrclib
    ? 'KARAOKE'
    : lyrics.trim()
      ? translate(/^\[\d+:\d+/m.test(lyrics) ? 'syncedLyrics' : 'plainLyrics')
      : null;

  return (
    <KeyboardAvoidingView
      style={[
        styles.container,
        {
          paddingTop: insets.top,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        },
      ]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.header}>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={translate('back')}
          style={styles.iconButton}
          onPress={() => navigation.goBack()}
        >
          <Ionicons name="chevron-back" size={23} color={colors.text} />
        </TouchableOpacity>
        <Text accessibilityRole="header" style={styles.headerTitle}>
          {translate('editTrack')}
        </Text>
        <TouchableOpacity
          accessibilityRole="button"
          accessibilityLabel={translate('actions')}
          style={styles.iconButton}
          onPress={showTrackActions}
          disabled={busy}
        >
          {isDeleting ? (
            <ActivityIndicator color={accentColor} />
          ) : (
            <Ionicons
              name="ellipsis-horizontal"
              size={23}
              color={colors.text}
            />
          )}
        </TouchableOpacity>
      </View>

      <ScrollView
        key={section}
        style={styles.scroll}
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'on-drag'}
      >
        {editingLyrics ? (
          <View style={styles.lyricsEditor}>
            <View style={styles.lyricsHeader}>
              <Text style={styles.lyricsTitle}>{translate('lyrics')}</Text>
              {lyricsFormat && <Text style={styles.label}>{lyricsFormat}</Text>}
            </View>
            <TextInput
              accessibilityLabel={translate('lyricsInput')}
              style={styles.lyricsInput}
              value={lyrics}
              onChangeText={(val) => {
                setSelectedLrclib(null);
                mark('lyrics', setLyrics)(val);
              }}
              multiline
              placeholder={translate('lyricsEmpty')}
              placeholderTextColor={colors.secondary}
              textAlignVertical="top"
            />
          </View>
        ) : (
          <>
            <View style={styles.coverRow}>
              <TouchableOpacity
                accessible={false}
                importantForAccessibility="no"
                style={styles.coverButton}
                onPress={showCoverActions}
              >
                {coverPreview ? (
                  <CoverImage source={coverPreview} style={styles.coverImage} />
                ) : (
                  <Ionicons
                    name="image-outline"
                    size={24}
                    color={colors.secondary}
                  />
                )}
              </TouchableOpacity>
              <View style={styles.coverDetails}>
                <Text style={styles.coverTitle}>
                  {translate('trackEditCover')}
                </Text>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel={translate('trackEditCoverAction')}
                  style={styles.coverAction}
                  onPress={showCoverActions}
                >
                  <Ionicons
                    name="image-outline"
                    size={16}
                    color={accentColor}
                  />
                  <Text
                    style={[styles.coverActionText, { color: accentColor }]}
                  >
                    {translate('trackEditChangeCover')}
                  </Text>
                </TouchableOpacity>
                {coverAction !== 'keep' && (
                  <Text accessibilityLiveRegion="polite" style={styles.label}>
                    {translate(
                      coverAction === 'replace'
                        ? 'newCoverReady'
                        : 'coverWillBeRemoved',
                    )}
                  </Text>
                )}
              </View>
            </View>
            <View style={styles.fields}>
              <View style={styles.field}>
                <Text style={styles.label}>{translate('trackTitleLabel')}</Text>
                <TextInput
                  accessibilityLabel={translate('trackTitleLabel')}
                  style={styles.fieldInput}
                  value={title}
                  onChangeText={mark('title', setTitle)}
                  placeholder={translate('trackTitle')}
                  placeholderTextColor={colors.secondary}
                />
              </View>
              <TouchableOpacity
                accessibilityRole="button"
                accessibilityLabel={translate('editArtists')}
                accessibilityValue={artist ? { text: artist } : undefined}
                style={styles.artistField}
                onPress={() => {
                  Keyboard.dismiss();
                  edited.current.credits = true;
                  setCreditsOpen(true);
                }}
              >
                <View style={styles.artistValue}>
                  <Text style={styles.label}>{translate('artists')}</Text>
                  <Text style={styles.fieldInput}>
                    {artist || translate('addArtists')}
                  </Text>
                </View>
                <Ionicons
                  name="chevron-forward"
                  size={16}
                  color={colors.secondary}
                />
              </TouchableOpacity>
              <View
                style={[
                  styles.albumRow,
                  stackAlbumFields && styles.stackedAlbumRow,
                ]}
              >
                <View style={[styles.field, styles.albumField]}>
                  <Text style={styles.label}>{translate('album')}</Text>
                  <TextInput
                    accessibilityLabel={translate('album')}
                    style={styles.fieldInput}
                    value={album}
                    onChangeText={mark('album', setAlbum)}
                    placeholder={translate('albumName')}
                    placeholderTextColor={colors.secondary}
                  />
                </View>
                <View
                  style={[
                    styles.field,
                    styles.positionField,
                    stackAlbumFields && styles.stackedPositionField,
                  ]}
                >
                  <Text style={styles.label}>
                    {translate('trackEditAlbumPosition')}
                  </Text>
                  <TextInput
                    accessibilityLabel={translate('albumPosition')}
                    style={styles.fieldInput}
                    value={albumPosition}
                    onChangeText={mark('albumPosition', setAlbumPosition)}
                    placeholder="–"
                    placeholderTextColor={colors.secondary}
                    keyboardType="numbers-and-punctuation"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>
              </View>
            </View>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={translate('replaceTrackAction')}
              style={styles.replaceRow}
              onPress={() => {
                Keyboard.dismiss();
                setReplaceOpen(true);
              }}
              disabled={busy}
            >
              <View style={styles.replaceRowContent}>
                <Ionicons name="swap-horizontal-outline" size={19} color={accentColor} />
                <Text style={styles.replaceRowText}>{translate('replaceTrack')}</Text>
              </View>
              <Ionicons name="chevron-forward" size={16} color={colors.secondary} />
            </TouchableOpacity>
          </>
        )}
      </ScrollView>

      <View
        style={[styles.dock, { paddingBottom: Math.max(insets.bottom, 14) }]}
      >
        <View accessibilityRole="tablist" style={styles.tabs}>
          {[
            { id: 'metadata', label: translate('trackEditMetadata') },
            { id: 'lyrics', label: translate('lyrics') },
          ].map(({ id, label }) => (
            <TouchableOpacity
              key={id}
              accessibilityRole="tab"
              accessibilityState={{ selected: section === id }}
              style={[styles.tab, section === id && styles.selectedTab]}
              onPress={() => changeSection(id)}
            >
              <Text
                style={[
                  styles.tabLabel,
                  section === id && { color: accentColor },
                ]}
              >
                {label}
              </Text>
            </TouchableOpacity>
          ))}
        </View>
        <View style={styles.dockActions}>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={searchLabel}
            style={styles.secondaryButton}
            onPress={() => {
              Keyboard.dismiss();
              setSearchOpen(true);
            }}
            disabled={busy}
          >
            {fontScale <= 1.3 && (
              <Ionicons name="search" size={17} color={colors.text} />
            )}
            <Text style={styles.secondaryButtonText}>{searchLabel}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            accessibilityRole="button"
            accessibilityLabel={translate('saveChanges')}
            accessibilityState={{ disabled: busy, busy: isSaving }}
            style={[styles.saveButton, { backgroundColor: accentColor }]}
            onPress={handleSave}
            disabled={busy}
          >
            {isSaving ? (
              <ActivityIndicator color={colors.saveText} />
            ) : (
              <Text style={styles.saveButtonText}>{translate('save')}</Text>
            )}
          </TouchableOpacity>
        </View>
      </View>

      {searchOpen && (
        <TrackEditSearchSheet
          kind={section}
          accentColor={accentColor}
          initialQuery={
            searchQueries[section] ?? [artist, title].filter(Boolean).join(' ')
          }
          onQueryChange={(query) =>
            setSearchQueries((queries) => ({ ...queries, [section]: query }))
          }
          onClose={() => setSearchOpen(false)}
          onSelect={editingLyrics ? handleSelectLyric : handleApplyMetadata}
        />
      )}
      {replaceOpen && trackId !== null && (
        <TrackReplaceSheet
          trackId={trackId}
          accentColor={accentColor}
          onClose={() => setReplaceOpen(false)}
          onReplaced={handleTrackReplaced}
        />
      )}
      <ArtistCreditsEditor
        visible={creditsOpen}
        onClose={() => setCreditsOpen(false)}
        entity={{ ...credits, title }}
        entityId={trackId}
        scope="track"
        onSaved={(dto) => {
          edited.current.credits = true;
          setCredits(dto);
          Alert.alert(translate('saved'), translate('creditsAlreadySaved'));
        }}
      />
    </KeyboardAvoidingView>
  );
}
