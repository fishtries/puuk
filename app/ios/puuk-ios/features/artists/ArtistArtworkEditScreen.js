import { useLanguage, useTranslation } from '../../shared/localization/useLanguage';
import { localizedErrorMessage } from '../../shared/localization/errorMessage';
import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Image,
  Switch,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { pickArtistPhoto } from '../../shared/media/pickArtwork';
import { SafeAreaView } from 'react-native-safe-area-context';
import {
  deleteArtistArtwork,
  updateArtistArtwork,
  importArtistMetadata,
  getArtistArtworkUrl,
} from '../../shared/api/artists';
import ArtistProfileInfo from './ArtistProfileInfo';
import { renameArtist } from '../../shared/api/artistCredits';
import ArtistPortraitCredit from './ArtistPortraitCredit';
import TrackEditSearchSheet from '../library/TrackEditSearchSheet';
import CoverImage from '../../shared/media/CoverImage';

const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5 MiB per Contract 4.4
const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
];
const ALLOWED_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp'];

export default function ArtistArtworkEditScreen({
  route,
  navigation,
  currentUser,
}) {
  const translate = useTranslation();
  const language = useLanguage();
  const { artistId, artist } = route?.params || {};
  const effectiveUser = currentUser ?? route?.params?.currentUser;

  const [currentArtworkUrl, setCurrentArtworkUrl] = useState(() => {
    if (artist?.artwork_url) return artist.artwork_url;
    if (artist?.artwork_version > 0 && artistId) {
      return getArtistArtworkUrl(artistId, artist.artwork_version);
    }
    return null;
  });
  const [currentArtworkVersion, setCurrentArtworkVersion] = useState(
    artist?.artwork_version || 0,
  );
  const [asset, setAsset] = useState(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [selectedProfile, setSelectedProfile] = useState(null);
  const [includePortrait, setIncludePortrait] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [statusMessage, setStatusMessage] = useState(null);
  const [artistName, setArtistName] = useState(() => artist?.name?.trim() || '');
  const [nameDraft, setNameDraft] = useState(artistName);
  const [renaming, setRenaming] = useState(false);

  // Contract 6.1 / 6.3: UI entry condition for admins. Server authorization is the source of truth.
  const isAdmin = effectiveUser?.role === 'admin';
  if (!isAdmin) {
    return (
      <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
        <View style={styles.header}>
          <TouchableOpacity
            onPress={() => navigation.goBack()}
            accessibilityRole="button"
            accessibilityLabel={translate('back')}
            style={styles.iconButton}
          >
            <Ionicons name="chevron-back" size={26} color="#fff" />
          </TouchableOpacity>
          <Text
            style={styles.headerTitle}
            numberOfLines={1}
            ellipsizeMode="tail"
          >{translate('editArtist')}</Text>
          <View style={styles.iconButton} />
        </View>
        <View
          style={styles.adminRestrictedContainer}
          testID="admin-restricted-view"
        >
          <Ionicons name="lock-closed-outline" size={48} color="#8e8e93" />
          <Text style={styles.restrictedTitle}>{translate('accessRestricted')}</Text>
          <Text style={styles.restrictedText}>{translate('adminArtworkOnly')}</Text>
          <TouchableOpacity
            style={styles.actionButton}
            onPress={() => navigation.goBack()}
            accessibilityRole="button"
            accessibilityLabel={translate('goBack')}
          >
            <Text style={styles.actionButtonText}>{translate('goBack')}</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const validateAsset = (selectedAsset) => {
    if (!selectedAsset) {
      return translate('fileNotSelected');
    }

    // Size validation: <= 5 MiB
    if (selectedAsset.fileSize && selectedAsset.fileSize > MAX_FILE_SIZE) {
      return translate('imageTooLarge');
    }

    // Format validation: JPEG, PNG, WebP
    const mime = (selectedAsset.mimeType || '').toLowerCase();
    const ext = (selectedAsset.fileName || selectedAsset.uri || '')
      .split('.')
      .pop()
      ?.toLowerCase();

    if (mime && !ALLOWED_MIME_TYPES.includes(mime)) {
      return translate('imageFormatUnsupported');
    }
    if (!mime && ext && !ALLOWED_EXTENSIONS.includes(ext)) {
      return translate('imageFormatUnsupported');
    }

    return null;
  };

  const pickImage = async () => {
    setStatusMessage(null);
    try {
      const selectedAsset = await pickArtistPhoto();
      if (!selectedAsset) return;
      const validationError = validateAsset(selectedAsset);
      if (validationError) {
        setStatusMessage({ type: 'error', text: validationError });
        Alert.alert(translate('validationError'), validationError);
        return;
      }

      setAsset(selectedAsset);
      setStatusMessage(null);
    } catch {
      const msg = translate('chooseImageFailed');
      setStatusMessage({ type: 'error', text: msg });
      Alert.alert(translate('error'), msg);
    }
  };

  const save = async () => {
    if ((!asset?.uri && !selectedProfile) || isSaving || isDeleting) return;
    setStatusMessage(null);

    const validationError = !selectedProfile && validateAsset(asset);
    if (validationError) {
      setStatusMessage({ type: 'error', text: validationError });
      Alert.alert(translate('validationError'), validationError);
      return;
    }

    setIsSaving(true);
    try {
      if (selectedProfile) {
        const { provider, provider_id } = selectedProfile;
        const result = await importArtistMetadata(artistId, provider_id, includePortrait, provider);
        if (result?.artwork_version != null) {
          route?.params?.onArtworkUpdated?.({
            artwork_version: result.artwork_version,
            artwork_url: getArtistArtworkUrl(artistId, result.artwork_version),
          });
        }
        navigation.goBack();
        return;
      }
      // Contract 4.4: multipart upload with field 'file'
      const result = await updateArtistArtwork(artistId, {
        uri: asset.uri,
        name: asset.fileName || 'artist-artwork.jpg',
        type: asset.mimeType || 'image/jpeg',
      });

      // Contract 4.4 / 6.4: cache-busting via artwork_version from the API response
      const newVersion = result?.artwork_version ?? currentArtworkVersion + 1;
      const newUrl = getArtistArtworkUrl(artistId, newVersion);

      setCurrentArtworkVersion(newVersion);
      setCurrentArtworkUrl(newUrl);
      setAsset(null);
      setStatusMessage({
        type: 'success',
        text: translate('artworkUpdated'),
      });

      if (typeof route?.params?.onArtworkUpdated === 'function') {
        route.params.onArtworkUpdated({
          artwork_version: newVersion,
          artwork_url: newUrl,
        });
      }

      navigation.goBack();
    } catch (error) {
      let msg = localizedErrorMessage(error?.message, translate(selectedProfile ? 'artistImportFailed' : 'saveArtworkFailed'), language);
      if (error?.status === 413) {
        msg = translate('imageTooLarge');
      } else if (error?.status === 415) {
        msg = translate('imageFormatUnsupported');
      } else if (error?.status === 403) {
        msg = translate('adminAccessRequired');
      } else if (error?.status === 404 && !selectedProfile) {
        msg = translate('artistNotFoundMessage');
      }
      setStatusMessage({ type: 'error', text: msg });
      Alert.alert(translate('saveFailed'), msg);
    } finally {
      setIsSaving(false);
    }
  };

  const remove = () => {
    if (isSaving || isDeleting) return;
    Alert.alert(
      translate('removeImagePrompt'),
      translate('defaultArtworkHint'),
      [
        { text: translate('cancel'), style: 'cancel' },
        {
          text: translate('remove'),
          style: 'destructive',
          onPress: async () => {
            setIsDeleting(true);
            setStatusMessage(null);
            try {
              // Contract 4.4: DELETE /api/artists/{artist_id}/artwork
              await deleteArtistArtwork(artistId);
              setCurrentArtworkVersion(0);
              setCurrentArtworkUrl(null);
              setAsset(null);
              setStatusMessage({
                type: 'success',
                text: translate('imageRemoved'),
              });

              if (typeof route?.params?.onArtworkUpdated === 'function') {
                route.params.onArtworkUpdated({
                  artwork_version: 0,
                  artwork_url: null,
                });
              }

              navigation.goBack();
            } catch (error) {
              let msg = localizedErrorMessage(error?.message, translate('removeArtworkFailed'), language);
              if (error?.status === 403) {
                msg = translate('adminAccessRequired');
              } else if (error?.status === 404) {
                msg = translate('artistNotFoundMessage');
              }
              setStatusMessage({ type: 'error', text: msg });
              Alert.alert(translate('removeFailed'), msg);
            } finally {
              setIsDeleting(false);
            }
          },
        },
      ],
    );
  };

  const busy = isSaving || isDeleting || renaming;
  const hasArtwork = Boolean(currentArtworkVersion > 0 || currentArtworkUrl);
  const newName = nameDraft.trim();
  const canRename = Boolean(newName && newName !== artistName && !busy);
  const saveName = async () => {
    if (!canRename) return;
    setRenaming(true);
    setStatusMessage(null);
    try {
      const updated = await renameArtist(artistId, newName, artistName);
      setArtistName(updated.name);
      setNameDraft(updated.name);
      setStatusMessage({ type: 'success', text: translate('artistRenamed') });
    } catch (error) {
      const fallback = translate(
        error?.code === 'artist_name_taken' ? 'artistNameTaken'
          : error?.code === 'artist_name_changed' ? 'artistNameChanged' : 'artistRenameFailed',
      );
      setStatusMessage({ type: 'error', text: fallback });
    } finally {
      setRenaming(false);
    }
  };

  const profile = selectedProfile?.portrait_only ? artist?.profile : selectedProfile ?? artist?.profile;
  const previewUri = selectedProfile
    ? (includePortrait ? selectedProfile.cover_url : null)
    : asset?.uri;
  const photoActionLabel = translate(
    selectedProfile ? 'cancelImport' : asset ? 'chooseAnotherPhoto' : 'chooseImage',
  );
  const canSave = Boolean(asset?.uri || selectedProfile) && !busy;

  return (
    <SafeAreaView style={styles.container} edges={['top', 'bottom']}>
      <View style={styles.header}>
        <TouchableOpacity
          onPress={() => navigation.goBack()}
          accessibilityRole="button"
          accessibilityLabel={translate('back')}
          style={styles.iconButton}
        >
          <Ionicons name="chevron-back" size={26} color="#fff" />
        </TouchableOpacity>
        <Text style={styles.headerTitle} numberOfLines={1} ellipsizeMode="tail">
          {translate('editArtist')}
        </Text>
        <View style={styles.iconButton} />
      </View>

      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.nameEditor}>
          <Text style={styles.artistName}>{translate('artistName')}</Text>
          <TextInput
            value={nameDraft}
            style={styles.artistNameInput}
            accessibilityLabel={translate('artistName')}
            editable={!busy}
            maxLength={300}
            autoCorrect={false}
            onChangeText={setNameDraft}
          />
          {newName !== artistName && (
            <TouchableOpacity style={styles.action} accessibilityRole="button"
              onPress={saveName} disabled={!canRename}
              accessibilityState={{ disabled: !canRename, busy: renaming }}>
              <Text style={styles.actionText}>{translate('renameArtistInTracks')}</Text>
            </TouchableOpacity>
          )}
        </View>

        <View style={styles.previewFrame}>
          {previewUri ? (
            <Image
              source={{ uri: previewUri }}
              style={styles.preview}
              testID={selectedProfile ? 'preview-imported-image' : 'preview-local-image'}
              accessibilityLabel={translate('selectedImage')}
            />
          ) : currentArtworkUrl ? (
            <CoverImage
              source={currentArtworkUrl}
              style={styles.preview}
              testID="preview-server-artwork"
              accessibilityLabel={translate('currentArtistArtwork')}
            />
          ) : (
            <View style={styles.placeholder} testID="preview-placeholder">
              <Ionicons name="person" size={52} color="#8e8e93" />
            </View>
          )}
        </View>

        <ArtistPortraitCredit
          credit={previewUri ? selectedProfile?.portrait_credit : artist?.portrait_credit}
        />
        {asset && !selectedProfile ? (
          <Text style={styles.selectedBadge} numberOfLines={1}>{translate('newImageSelected')}</Text>
        ) : null}

        {selectedProfile?.cover_url && !selectedProfile.portrait_only ? (
          <View style={styles.portraitChoice}>
            <Text style={styles.actionText}>{translate('importArtistPortrait')}</Text>
            <Switch
              accessibilityLabel={translate('importArtistPortrait')}
              value={includePortrait}
              onValueChange={setIncludePortrait}
              disabled={busy}
            />
          </View>
        ) : null}

        {statusMessage ? (
          <View
            style={[
              styles.statusBanner,
              statusMessage.type === 'error'
                ? styles.errorBanner
                : styles.successBanner,
            ]}
            testID={
              statusMessage.type === 'error' ? 'error-banner' : 'success-banner'
            }
          >
            <Ionicons
              name={
                statusMessage.type === 'error'
                  ? 'alert-circle-outline'
                  : 'checkmark-circle-outline'
              }
              size={18}
              color={statusMessage.type === 'error' ? '#ff453a' : '#30d158'}
            />
            <Text
              style={[
                styles.statusText,
                statusMessage.type === 'error'
                  ? styles.errorText
                  : styles.successText,
              ]}
              numberOfLines={2}
            >
              {statusMessage.text}
            </Text>
          </View>
        ) : null}

        <TouchableOpacity
          style={styles.action}
          onPress={selectedProfile ? () => setSelectedProfile(null) : pickImage}
          disabled={busy}
          accessibilityRole="button"
          accessibilityLabel={photoActionLabel}
          testID="pick-image-button"
        >
          <Ionicons name={selectedProfile ? 'close-outline' : 'image-outline'} size={20} color="#fff" />
          <Text style={styles.actionText}>
            {photoActionLabel}
          </Text>
        </TouchableOpacity>

        {artistName ? (
          <TouchableOpacity
            style={styles.searchAction}
            onPress={() => setSearchOpen(true)}
            disabled={busy}
            accessibilityRole="button"
            testID="artist-web-search"
          >
            <Ionicons name="search-outline" size={18} color="#fff" accessible={false} />
            <Text style={styles.actionText}>{translate('searchArtistPhoto')}</Text>
          </TouchableOpacity>
        ) : null}

        {hasArtwork && !selectedProfile ? (
          <TouchableOpacity
            style={styles.removeAction}
            onPress={remove}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={translate('removeImage')}
            testID="remove-artwork-button"
          >
            {isDeleting ? (
              <ActivityIndicator color="#ff453a" size="small" />
            ) : (
              <Text style={styles.removeText}>{translate('removeImage')}</Text>
            )}
          </TouchableOpacity>
        ) : null}
        {profile ? <ArtistProfileInfo key={`${profile.provider}:${profile.provider_id}`} profile={profile} /> : null}
      </ScrollView>

      {searchOpen && (
        <TrackEditSearchSheet
          kind="artist"
          initialQuery={artistName || ''}
          accentColor="#FFDAB9"
          onClose={() => setSearchOpen(false)}
          onSelect={(result) => {
            setSelectedProfile(result);
            setIncludePortrait(Boolean(result.cover_url));
            setStatusMessage(null);
            setSearchOpen(false);
          }}
        />
      )}
      <View style={styles.footer}>
        <TouchableOpacity
          style={[styles.saveButton, !canSave && styles.saveDisabled]}
          onPress={save}
          disabled={!canSave}
          accessibilityRole="button"
          accessibilityLabel={translate('save')}
          testID="save-artwork-button"
        >
          {isSaving ? (
            <View style={styles.savingRow}>
              <ActivityIndicator color="#111" size="small" />
              <Text style={styles.saveText}>{translate('savingImage')}</Text>
            </View>
          ) : (
            <Text style={styles.saveText}>{translate('save')}</Text>
          )}
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#000',
  },
  header: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: '#29292b',
  },
  iconButton: {
    width: 42,
    height: 42,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerTitle: {
    flex: 1,
    textAlign: 'center',
    color: '#fff',
    fontSize: 17,
    fontWeight: '600',
  },
  content: {
    flexGrow: 1,
    alignItems: 'center',
    paddingHorizontal: 24,
    paddingTop: 24,
  },
  nameEditor: {
    alignSelf: 'stretch',
    gap: 6,
    marginBottom: 16,
  },
  artistName: {
    color: '#8e8e93',
    fontSize: 15,
    fontWeight: '500',
  },
  artistNameInput: {
    color: '#fff',
    backgroundColor: '#1c1c1e',
    borderRadius: 10,
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 17,
  },
  previewFrame: {
    width: 240,
    maxWidth: '100%',
    aspectRatio: 1,
    borderRadius: 12,
    overflow: 'hidden',
    backgroundColor: '#1c1c1e',
  },
  preview: {
    width: '100%',
    height: '100%',
  },
  placeholder: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  selectedBadge: {
    marginTop: 10,
    color: '#8e8e93',
    fontSize: 13,
  },
  statusBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: 8,
    maxWidth: '100%',
  },
  errorBanner: {
    backgroundColor: 'rgba(255, 69, 58, 0.15)',
  },
  successBanner: {
    backgroundColor: 'rgba(48, 209, 88, 0.15)',
  },
  statusText: {
    fontSize: 13,
    flex: 1,
  },
  errorText: {
    color: '#ff453a',
  },
  successText: {
    color: '#30d158',
  },
  action: {
    marginTop: 20,
    minHeight: 48,
    paddingHorizontal: 18,
    flexDirection: 'row',
    gap: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#252527',
    borderRadius: 8,
  },
  actionText: {
    flexShrink: 1,
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
  portraitChoice: {
    flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 12, minHeight: 44,
  },
  searchAction: {
    minHeight: 44,
    marginTop: 4,
    paddingHorizontal: 12,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  removeAction: {
    marginTop: 16,
    minHeight: 44,
    justifyContent: 'center',
    paddingHorizontal: 12,
  },
  removeText: {
    color: '#ff453a',
    fontSize: 15,
    fontWeight: '500',
  },
  footer: {
    paddingHorizontal: 24,
    paddingTop: 8,
    paddingBottom: 16,
  },
  saveButton: {
    minHeight: 50,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#f2f2f7',
    borderRadius: 8,
  },
  saveDisabled: {
    opacity: 0.45,
  },
  savingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  saveText: {
    color: '#111',
    fontSize: 16,
    fontWeight: '700',
  },
  adminRestrictedContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
    gap: 12,
  },
  restrictedTitle: {
    color: '#fff',
    fontSize: 18,
    fontWeight: '600',
    marginTop: 8,
  },
  restrictedText: {
    color: '#8e8e93',
    fontSize: 14,
    textAlign: 'center',
    lineHeight: 20,
  },
  actionButton: {
    marginTop: 16,
    backgroundColor: '#252527',
    paddingHorizontal: 20,
    paddingVertical: 12,
    borderRadius: 8,
  },
  actionButtonText: {
    color: '#fff',
    fontSize: 15,
    fontWeight: '600',
  },
});
