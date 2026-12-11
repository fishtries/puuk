import React, { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { requireOptionalNativeModule } from 'expo';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { authFetch, parseApiErrorMessage } from '../../shared/api/api';
import { mediaDelivery } from '../../shared/api/media';
import { localizedErrorMessage } from '../../shared/localization/errorMessage';
import { useLanguage, useTranslation } from '../../shared/localization/useLanguage';
import { colors } from './trackEditScreenStyles';

const formatBytes = (bytes) => {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
};

export default function TrackReplaceSheet({
  trackId,
  accentColor,
  onClose,
  onReplaced,
}) {
  const insets = useSafeAreaInsets();
  const translate = useTranslation();
  const language = useLanguage();
  const [mode, setMode] = useState('link');
  const [linkUrl, setLinkUrl] = useState('');
  const [selectedFile, setSelectedFile] = useState(null);
  const [keepMetadata, setKeepMetadata] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorText, setErrorText] = useState('');
  const abortRef = useRef(null);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const handlePickFile = async () => {
    setErrorText('');
    const picker = requireOptionalNativeModule('ExpoDocumentPicker');
    if (!picker || typeof picker.getDocumentAsync !== 'function') {
      Alert.alert(translate('replaceTrack'), translate('replaceTrackFileUnavailable'));
      return;
    }
    try {
      const result = await picker.getDocumentAsync({
        type: ['audio/*'],
        multiple: false,
        copyToCacheDirectory: true,
      });
      if (!result || result.canceled) return;
      const asset = Array.isArray(result.assets) ? result.assets[0] : result;
      if (asset?.uri) {
        setSelectedFile({
          uri: asset.uri,
          name: asset.name || 'audio',
          mimeType: asset.mimeType || 'application/octet-stream',
          size: asset.size || 0,
        });
      }
    } catch {
      setErrorText(translate('replaceTrackFailed'));
    }
  };

  const handleSubmit = async () => {
    if (isSubmitting) return;
    if (mode === 'file' && !selectedFile) {
      setErrorText(translate('replaceTrackNeedFile'));
      return;
    }
    if (mode === 'link' && !linkUrl.trim()) {
      setErrorText(translate('replaceTrackNeedLink'));
      return;
    }

    Keyboard.dismiss();
    setErrorText('');
    setIsSubmitting(true);
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const metadataMode = keepMetadata ? 'keep' : 'from_audio';
      let body;
      if (mode === 'file') {
        const form = new FormData();
        form.append('file', {
          uri: selectedFile.uri,
          name: selectedFile.name || 'audio.mp3',
          type: selectedFile.mimeType || 'application/octet-stream',
        });
        form.append('metadata_mode', metadataMode);
        body = form;
      } else {
        body = {
          url: linkUrl.trim(),
          metadata_mode: metadataMode,
        };
      }

      const res = await authFetch(
        `/api/tracks/${encodeURIComponent(String(trackId))}/replace`,
        {
          method: 'POST',
          body,
          timeout: 180000,
          signal: controller.signal,
        },
      );

      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(parseApiErrorMessage(errData, translate('replaceTrackFailed')));
      }

      const data = await res.json().catch(() => ({}));
      if (!data?.track) {
        throw new Error(translate('replaceTrackFailed'));
      }

      mediaDelivery.invalidateTrack(trackId);
      onReplaced(data.track);
    } catch (e) {
      if (e?.name === 'AbortError') return;
      const msg = e?.message || parseApiErrorMessage(e, translate('replaceTrackFailed'));
      setErrorText(localizedErrorMessage(msg, translate('replaceTrackFailed'), language));
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setIsSubmitting(false);
    }
  };

  return (
    <Modal
      visible
      transparent
      animationType="slide"
      onRequestClose={() => !isSubmitting && onClose()}
    >
      <KeyboardAvoidingView
        style={styles.backdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <Pressable
          style={StyleSheet.absoluteFill}
          onPress={() => !isSubmitting && onClose()}
        />
        <View
          style={[
            styles.sheet,
            { paddingBottom: Math.max(insets.bottom, 18) },
          ]}
        >
          <View style={styles.header}>
            <Text style={styles.title}>{translate('replaceTrack')}</Text>
            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={translate('close')}
              style={styles.closeBtn}
              onPress={onClose}
              disabled={isSubmitting}
            >
              <Ionicons name="close" size={22} color={colors.text} />
            </TouchableOpacity>
          </View>

          <ScrollView
            style={styles.body}
            contentContainerStyle={styles.bodyContent}
            keyboardShouldPersistTaps="handled"
          >
            <View accessibilityRole="tablist" style={styles.modeTabs}>
              {[
                { id: 'link', label: translate('replaceTrackByLink'), icon: 'link-outline' },
                { id: 'file', label: translate('replaceTrackByFile'), icon: 'document-outline' },
              ].map((item) => {
                const active = mode === item.id;
                return (
                  <TouchableOpacity
                    key={item.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    style={[styles.modeTab, active && styles.modeTabActive]}
                    onPress={() => {
                      setMode(item.id);
                      setErrorText('');
                    }}
                    disabled={isSubmitting}
                  >
                    <Ionicons
                      name={item.icon}
                      size={16}
                      color={active ? accentColor : colors.secondary}
                    />
                    <Text style={[styles.modeTabText, active && { color: accentColor }]}>
                      {item.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>

            {mode === 'link' ? (
              <View style={styles.card}>
                <Text style={styles.label}>{translate('replaceTrackLinkLabel')}</Text>
                <View style={styles.inputRow}>
                  <TextInput
                    accessibilityLabel={translate('replaceTrackLinkLabel')}
                    style={styles.input}
                    value={linkUrl}
                    onChangeText={(val) => {
                      setLinkUrl(val);
                      if (errorText) setErrorText('');
                    }}
                    placeholder={translate('replaceTrackLinkPlaceholder')}
                    placeholderTextColor={colors.secondary}
                    keyboardType="url"
                    autoCapitalize="none"
                    autoCorrect={false}
                    editable={!isSubmitting}
                  />
                  {Boolean(linkUrl) && (
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel={translate('close')}
                      style={styles.clearBtn}
                      onPress={() => setLinkUrl('')}
                      disabled={isSubmitting}
                    >
                      <Ionicons name="close-circle" size={18} color={colors.secondary} />
                    </TouchableOpacity>
                  )}
                </View>
                <Text style={styles.hint}>{translate('replaceTrackLinkHint')}</Text>
              </View>
            ) : (
              <View style={styles.card}>
                <TouchableOpacity
                  accessibilityRole="button"
                  accessibilityLabel={
                    selectedFile
                      ? translate('replaceTrackChangeFile')
                      : translate('replaceTrackChooseFile')
                  }
                  style={styles.filePickerBtn}
                  onPress={handlePickFile}
                  disabled={isSubmitting}
                >
                  <Ionicons name="musical-notes-outline" size={20} color={accentColor} />
                  <Text style={[styles.filePickerBtnText, { color: accentColor }]}>
                    {selectedFile
                      ? translate('replaceTrackChangeFile')
                      : translate('replaceTrackChooseFile')}
                  </Text>
                </TouchableOpacity>
                {selectedFile ? (
                  <View style={styles.selectedFileRow}>
                    <View style={styles.selectedFileInfo}>
                      <Text style={styles.selectedFileName} numberOfLines={1}>
                        {selectedFile.name}
                      </Text>
                      {selectedFile.size > 0 && (
                        <Text style={styles.hint}>{formatBytes(selectedFile.size)}</Text>
                      )}
                    </View>
                    <TouchableOpacity
                      accessibilityRole="button"
                      accessibilityLabel={translate('remove')}
                      onPress={() => setSelectedFile(null)}
                      disabled={isSubmitting}
                      style={styles.clearBtn}
                    >
                      <Ionicons name="close" size={18} color={colors.secondary} />
                    </TouchableOpacity>
                  </View>
                ) : (
                  <Text style={styles.hint}>{translate('replaceTrackFileHint')}</Text>
                )}
              </View>
            )}

            <View style={styles.toggleRow}>
              <View style={styles.toggleTexts}>
                <Text style={styles.toggleTitle}>{translate('replaceTrackKeepMetadata')}</Text>
                <Text style={styles.hint}>{translate('replaceTrackKeepMetadataHint')}</Text>
              </View>
              <Switch
                value={keepMetadata}
                onValueChange={setKeepMetadata}
                disabled={isSubmitting}
                trackColor={{ false: colors.control, true: accentColor }}
              />
            </View>

            {Boolean(errorText) && (
              <Text accessibilityLiveRegion="polite" style={styles.errorText}>
                {errorText}
              </Text>
            )}

            <TouchableOpacity
              accessibilityRole="button"
              accessibilityLabel={translate('replaceTrackAction')}
              accessibilityState={{ disabled: isSubmitting, busy: isSubmitting }}
              style={[
                styles.submitBtn,
                { backgroundColor: accentColor, opacity: isSubmitting ? 0.7 : 1 },
              ]}
              onPress={handleSubmit}
              disabled={isSubmitting}
            >
              {isSubmitting ? (
                <ActivityIndicator color={colors.saveText} />
              ) : (
                <Text style={styles.submitBtnText}>{translate('replaceTrack')}</Text>
              )}
            </TouchableOpacity>
          </ScrollView>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.6)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: colors.background,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    maxHeight: '85%',
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: colors.outline,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 20,
    paddingVertical: 14,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: colors.separator,
  },
  title: {
    color: colors.text,
    fontSize: 17,
    fontWeight: '700',
  },
  closeBtn: {
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flexGrow: 0,
  },
  bodyContent: {
    padding: 20,
    gap: 14,
  },
  modeTabs: {
    flexDirection: 'row',
    gap: 4,
    padding: 3,
    borderRadius: 12,
    backgroundColor: colors.control,
  },
  modeTab: {
    flex: 1,
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
    borderRadius: 9,
  },
  modeTabActive: {
    backgroundColor: colors.selected,
  },
  modeTabText: {
    color: colors.secondary,
    fontSize: 14,
    fontWeight: '600',
  },
  card: {
    backgroundColor: colors.surface,
    borderRadius: 14,
    padding: 14,
    gap: 10,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.separator,
  },
  label: {
    color: colors.secondary,
    fontSize: 13,
  },
  inputRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.control,
    borderRadius: 10,
    paddingHorizontal: 12,
    minHeight: 44,
  },
  input: {
    flex: 1,
    color: colors.text,
    fontSize: 15,
    paddingVertical: 10,
  },
  clearBtn: {
    minWidth: 32,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
  hint: {
    color: colors.secondary,
    fontSize: 12,
    lineHeight: 17,
  },
  filePickerBtn: {
    minHeight: 48,
    borderRadius: 10,
    backgroundColor: colors.control,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 12,
  },
  filePickerBtnText: {
    fontSize: 15,
    fontWeight: '600',
  },
  selectedFileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: colors.control,
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  selectedFileInfo: {
    flex: 1,
    gap: 2,
  },
  selectedFileName: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
  },
  toggleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    backgroundColor: colors.surface,
    borderRadius: 14,
    padding: 14,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.separator,
  },
  toggleTexts: {
    flex: 1,
    gap: 3,
  },
  toggleTitle: {
    color: colors.text,
    fontSize: 14,
    fontWeight: '600',
  },
  errorText: {
    color: colors.danger,
    fontSize: 13,
    lineHeight: 18,
  },
  submitBtn: {
    minHeight: 48,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  submitBtnText: {
    color: colors.saveText,
    fontSize: 15,
    fontWeight: '700',
  },
});
