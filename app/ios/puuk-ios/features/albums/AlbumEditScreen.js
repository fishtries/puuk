import { localizedErrorMessage } from '../../shared/localization/errorMessage';
import { useLanguage, useTranslation } from '../../shared/localization/useLanguage';
import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  Alert,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  DeviceEventEmitter,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { pickCover } from '../../shared/media/pickArtwork';
import CoverImage from '../../shared/media/CoverImage';
import { authFetch, parseApiErrorMessage } from '../../shared/api/api';
import { normalizeAlbum } from '../../shared/domain/artistCredits';
import ArtistCreditsEditor from '../../shared/components/ArtistCreditsEditor';
import TrackOrderEditor, { TrackOrderButton } from '../../shared/components/TrackOrderEditor';
import { getTrackId } from '../../shared/domain/trackAdapter';
import { getOfflineSession } from '../../offline';
import { refreshSavedCollection } from '../../offline/collections';

export default function AlbumEditScreen({ route, navigation }) {
  const language = useLanguage();
  const translate = useTranslation();
  const { albumId, album: initialAlbum } = route.params;

  const edited = useRef({});
  const mark = (field, setter) => (value) => { edited.current[field] = true; setter(value); };
  const [title, setTitle] = useState(initialAlbum?.title || '');
  const [credits, setCredits] = useState(normalizeAlbum(initialAlbum));
  const [creditsOpen, setCreditsOpen] = useState(false);
  const [year, setYear] = useState(initialAlbum?.year ? String(initialAlbum.year) : '');

  const [coverAction, setCoverAction] = useState('keep');
  const [coverPreview, setCoverPreview] = useState(initialAlbum?.coverArt || null);
  const [coverBase64, setCoverBase64] = useState(null);

  const [trackCount, setTrackCount] = useState(initialAlbum?.track_count || 0);
  const [tracks, setTracks] = useState([]);
  const [canReorder, setCanReorder] = useState(false);
  const [editingOrder, setEditingOrder] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const loadAlbum = useCallback((signal) => {
    return authFetch(`/api/albums/${albumId}`, { signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (signal?.aborted || !data?.album) return;
        const a = data.album;
        if (!edited.current.title) setTitle(a.title || '');
        if (!edited.current.credits) setCredits(normalizeAlbum(a));
        if (!edited.current.year) setYear(a.year ? String(a.year) : '');
        if (!edited.current.cover) setCoverPreview(a.coverArt || null);
        setTrackCount(a.track_count || (data.tracks ? data.tracks.length : 0));
        setTracks(Array.isArray(data.tracks) ? data.tracks.filter((track) => getTrackId(track) !== null) : []);
        setCanReorder(Boolean(a.can_reorder));
      })
      .catch(() => {});
  }, [albumId]);
  useEffect(() => {
    const request = new AbortController();
    void loadAlbum(request.signal);
    return () => request.abort();
  }, [loadAlbum]);

  const saveAlbumOrder = async (draft, original, signal) => {
    const ids = (items) => items.map((track) => String(getTrackId(track)));
    const response = await authFetch(`/api/albums/${encodeURIComponent(String(albumId))}/track-order`, {
      method: 'PUT',
      signal,
      body: { track_ids: ids(draft), expected_track_ids: ids(original) },
    });
    if (response.status === 409) return null;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    if (!result.album || !Array.isArray(result.tracks)) throw new Error('Invalid album response');
    return result;
  };
  const applySavedOrder = ({ album, tracks: orderedTracks }) => {
    setTracks(orderedTracks);
    setEditingOrder(false);
    DeviceEventEmitter.emit('PUUK_ALBUM_UPDATED', { previousAlbumId: albumId, album, tracks: orderedTracks });
    const session = getOfflineSession();
    if (session) {
      void refreshSavedCollection(session, { kind: 'album', collectionId: albumId }, {
        title: album.title,
        tracks: orderedTracks,
      }).catch(() => {});
    }
  };

  const handlePickCover = async () => {
    try {
      const cover = await pickCover();
      if (!cover) return;
      edited.current.cover = true;
      setCoverPreview(cover.uri);
      setCoverBase64(cover.dataUri);
      setCoverAction('replace');
    } catch {
      Alert.alert(translate('error'), translate('imagePickFailed'));
    }
  };

  const handleRemoveCover = () => {
    setCoverBase64(null);
    edited.current.cover = true;
    setCoverPreview(null);
    setCoverAction(coverAction === 'remove' ? 'keep' : 'remove');
  };

  const handleSave = async () => {
    if (!title.trim()) {
      Alert.alert(translate('error'), translate('albumTitleRequired'));
      return;
    }

    setIsSaving(true);
    try {
      const payload = {
        title: title.trim(),
        year: year.trim() || null,
        cover_action: coverAction,
        cover_base64: coverAction === 'replace' ? coverBase64 : null,
      };

      const res = await authFetch(`/api/albums/${albumId}`, { method: 'PATCH', body: payload });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(parseApiErrorMessage(errData, translate('albumUpdateFailed')));
      }

      const result = await res.json();
      DeviceEventEmitter.emit('PUUK_ALBUM_UPDATED', {
        previousAlbumId: Number(albumId),
        album: result.album,
      });

      if (result.status === 'partial') {
        Alert.alert(
          translate('partiallySaved'),
          translate('albumTracksUpdateFailed', { tracks: translate('trackCount', { count: result.failed_tracks?.length || 0 }) }),
          [{ text: translate('ok'), onPress: () => navigation.goBack() }]
        );
      } else {
        Alert.alert(translate('done'), result.merged ? translate('albumsMerged') : translate('albumUpdated'), [
          { text: translate('ok'), onPress: () => navigation.goBack() },
        ]);
      }
    } catch (e) {
      const msg = e?.message || (typeof e === 'string' ? e : parseApiErrorMessage(e, translate('albumUpdateFailed')));
      Alert.alert(translate('error'), localizedErrorMessage(msg, translate('albumUpdateFailed'), language));
    } finally {
      setIsSaving(false);
    }
  };

  if (editingOrder) {
    return (
      <TrackOrderEditor
        tracks={tracks}
        saveOrder={saveAlbumOrder}
        onCancel={() => setEditingOrder(false)}
        onSaved={applySavedOrder}
        onConflict={() => {
          setEditingOrder(false);
          void loadAlbum();
        }}
      />
    );
  }

  return (
    <KeyboardAvoidingView
      style={styles.container}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={styles.header}>
        <TouchableOpacity style={styles.backButton} onPress={() => navigation.goBack()}>
          <Ionicons name="chevron-back" size={28} color="#fff" />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>{translate('editAlbum')}</Text>
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.warningBox}>
          <Ionicons name="information-circle-outline" size={16} color="#FFDAB9" />
          <Text style={styles.warningText}>
            {translate('albumTagWriteHint', { count: trackCount > 0 ? ` (${trackCount})` : '' })}
          </Text>
        </View>

        <View style={styles.fieldGroup}>
          <Text style={styles.label}>{translate('albumTitleLabel')}</Text>
          <TextInput
            style={styles.input}
            value={title}
            onChangeText={mark('title', setTitle)}
            placeholder={translate('albumTitle')}
            placeholderTextColor="#555"
          />
        </View>

        <View style={styles.fieldGroup}>
          <Text style={styles.label}>{translate('albumArtists')}</Text>
          <TouchableOpacity accessibilityRole="button" accessibilityLabel={translate('editArtists')} style={styles.input} onPress={() => { edited.current.credits = true; setCreditsOpen(true); }}>
            <Text style={{ color: '#fff' }}>{translate('editCreditsFrom', { artists: credits?.artists?.map((a) => a.name).join(', ') || translate('addArtists') })}</Text>
          </TouchableOpacity>
          <ArtistCreditsEditor visible={creditsOpen} onClose={() => setCreditsOpen(false)} entity={{ ...credits, title }} entityId={albumId} scope="album" onSaved={(dto) => { edited.current.credits = true; setCredits(normalizeAlbum(dto)); Alert.alert(translate('saved'), translate('creditsAlreadySaved')); }} />
        </View>

        <View style={styles.fieldGroup}>
          <Text style={styles.label}>{translate('year')}</Text>
          <TextInput
            style={styles.input}
            value={year}
            onChangeText={mark('year', setYear)}
            placeholder="1997"
            placeholderTextColor="#555"
            keyboardType="numbers-and-punctuation"
          />
        </View>

        {canReorder && tracks.length > 1 && !isSaving && (
          <TrackOrderButton onPress={() => setEditingOrder(true)} />
        )}

        <View style={styles.coverSection}>
          <TouchableOpacity style={styles.coverWrapper} activeOpacity={0.85} onPress={handlePickCover}>
            {coverPreview ? (
              <CoverImage source={coverPreview} style={styles.coverImage} />
            ) : (
              <View style={styles.coverPlaceholder}>
                <Ionicons name="image-outline" size={32} color="#555" />
              </View>
            )}
          </TouchableOpacity>

          <View style={styles.coverButtons}>
            <TouchableOpacity style={styles.coverBtn} onPress={handlePickCover}>
              <Ionicons name="image-outline" size={16} color="#fff" />
              <Text style={styles.coverBtnText}>{translate('choose')}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.coverBtn} onPress={handleRemoveCover}>
              <Ionicons name="trash-outline" size={16} color="#ff6b6b" />
              <Text style={[styles.coverBtnText, { color: '#ff6b6b' }]}>{translate('remove')}</Text>
            </TouchableOpacity>
          </View>
        </View>

        <TouchableOpacity
          style={[styles.saveButton, isSaving && styles.saveButtonDisabled]}
          onPress={handleSave}
          disabled={isSaving}
        >
          {isSaving ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.saveButtonText}>{translate('saveAlbum')}</Text>
          )}
        </TouchableOpacity>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#1c1c1e',
  },
  backButton: { marginRight: 16 },
  headerTitle: { fontSize: 20, fontWeight: 'bold', color: '#fff', flex: 1 },
  scrollContent: { padding: 20, gap: 18, paddingBottom: 80 },
  warningBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    padding: 12,
    borderRadius: 10,
    backgroundColor: '#141414',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#262626',
  },
  warningText: { color: '#b0b0b0', fontSize: 13, flex: 1, lineHeight: 18 },
  fieldGroup: { gap: 8 },
  label: { color: '#8e8e93', fontSize: 13, fontWeight: '600' },
  input: {
    height: 46,
    paddingHorizontal: 14,
    borderRadius: 10,
    backgroundColor: '#141414',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#262626',
    color: '#fff',
    fontSize: 15,
  },
  coverSection: { alignItems: 'center', gap: 16, marginTop: 8 },
  coverWrapper: {
    width: 200,
    height: 200,
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: '#1c1c1e',
  },
  coverImage: { width: '100%', height: '100%' },
  coverPlaceholder: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  coverButtons: { flexDirection: 'row', gap: 12 },
  coverBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderRadius: 10,
    backgroundColor: '#141414',
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: '#262626',
  },
  coverBtnText: { color: '#fff', fontSize: 13, fontWeight: '600' },
  saveButton: {
    height: 50,
    borderRadius: 12,
    backgroundColor: '#6C3AED',
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: 8,
  },
  saveButtonDisabled: { opacity: 0.6 },
  saveButtonText: { color: '#fff', fontSize: 16, fontWeight: '700' },
});
