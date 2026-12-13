import React, { useEffect, useState } from 'react';
import {
  ActionSheetIOS,
  Alert,
  Platform,
  ScrollView,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import {
  getSettings,
  updateSetting,
  addSettingsListener,
  t,
} from '../../shared/storage/settings';
import { parseServerOrigin } from '../../shared/api/serverOrigin';
import { reportLogout } from './logoutNotice';
import styles from './settingsStyles';

export function usePageSettings() {
  const [settings, setSettings] = useState(getSettings);
  useEffect(() => addSettingsListener(setSettings), []);
  return settings;
}

export function SettingsPage({
  navigation,
  title,
  lang,
  children,
  scrollEnabled = true,
}) {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.page, { paddingTop: insets.top }]}>
      {navigation && (
        <TouchableOpacity
          style={styles.backButton}
          accessibilityRole="button"
          accessibilityLabel={t('back', lang)}
          onPress={() => navigation.goBack()}
        >
          <Ionicons name="chevron-back" size={25} color="#fff" />
        </TouchableOpacity>
      )}
      <ScrollView
        scrollEnabled={scrollEnabled}
        contentContainerStyle={[
          styles.scrollContent,
          { paddingBottom: Math.max(insets.bottom, 20) },
        ]}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
      >
        <Text accessibilityRole="header" style={styles.pageTitle}>
          {title}
        </Text>
        {children}
      </ScrollView>
    </View>
  );
}

export function ServerRow({ lang, disabled = false }) {
  const { serverUrl, savingServer } = usePageSettings();
  const handleChangeServerUrl = () => {
    if (Platform.OS === 'ios') {
      Alert.prompt(
        t('serverUrl', lang),
        t('serverUrlPrompt', lang),
        [
          { text: t('cancel', lang), style: 'cancel' },
          {
            text: t('ok', lang),
            onPress: async (url) => {
              const origin = parseServerOrigin(url);
              if (!origin) {
                Alert.alert(t('serverUrl', lang), t('invalidServerUrl', lang));
                return;
              }
              try {
                await updateSetting('serverUrl', origin, { onSignOut: reportLogout });
              } catch {
                Alert.alert(t('serverUrl', lang), t('serverSaveFailed', lang));
              }
            },
          },
        ],
        'plain-text',
        serverUrl || '',
        'url',
      );
    }
  };

  return (
    <TouchableOpacity
      style={styles.rowItem}
      onPress={handleChangeServerUrl}
      accessibilityRole="button"
      disabled={disabled || savingServer}
      activeOpacity={0.7}
    >
      <View style={[styles.rowIconBox, { backgroundColor: '#5AC8FA' }]}>
        <Ionicons name="cloud-outline" size={18} color="#fff" />
      </View>
      <View style={{ flex: 1 }}>
        <Text style={[styles.rowLabel, { flex: 0 }]}>{t('serverUrl', lang)}</Text>
        <Text style={styles.rowValue}>
          {savingServer ? t('serverSaving', lang) : serverUrl || t('chooseHttpsServer', lang)}
        </Text>
      </View>
      <Ionicons name="chevron-forward" size={16} color="#636366" />
    </TouchableOpacity>
  );
}

export function LanguageRow({ lang }) {
  const handleChangeLanguage = () => {
    ActionSheetIOS.showActionSheetWithOptions(
      {
        options: [
          t('cancel', lang),
          lang === 'ru' ? 'Английский 🇬🇧' : 'English 🇬🇧',
          lang === 'ru' ? 'Русский 🇷🇺' : 'Russian 🇷🇺',
        ],
        cancelButtonIndex: 0,
        title: t('language', lang),
      },
      async (buttonIndex) => {
        if (buttonIndex === 1) await updateSetting('language', 'en');
        if (buttonIndex === 2) await updateSetting('language', 'ru');
      },
    );
  };

  return (
    <TouchableOpacity
      style={styles.rowItem}
      onPress={handleChangeLanguage}
      activeOpacity={0.7}
    >
      <View style={[styles.rowIconBox, { backgroundColor: '#007AFF' }]}>
        <Ionicons name="globe-outline" size={18} color="#fff" />
      </View>
      <Text style={styles.rowLabel}>{t('language', lang)}</Text>
      <Text style={styles.rowValue}>
        {t('languageName', lang)}
      </Text>
      <Ionicons name="chevron-forward" size={16} color="#636366" />
    </TouchableOpacity>
  );
}
