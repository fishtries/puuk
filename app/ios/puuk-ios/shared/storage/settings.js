import { DEFAULT_OFFLINE_BUDGET_BYTES, DEFAULT_WAVE_RESERVE_MINUTES, normalizeOfflineSetting } from '../../offline/policy';
import * as SecureStore from 'expo-secure-store';
import { DeviceEventEmitter } from 'react-native';
import { DEFAULT_SERVER_URL, setServerUrl } from '../api/api';
import { parseServerOrigin } from '../api/serverOrigin';
import { TRANSLATIONS, translateMessage } from '../localization/translations';
import { normalizeTrack } from '../domain/trackAdapter';

const SETTINGS_KEY = 'puuk_app_settings';

export const DEFAULT_SETTINGS = {
  language: 'en', // 'en' | 'ru'
  accentColor: '#FFDAB9',
  audioQuality: 'high', // 'high' (320k) | 'medium' (256k) | 'low' (128k)
  hapticsEnabled: true,
  soundCheck: true,
  smoothLyricScroll: false,
  accentMixCovers: false,
  tabBarStyle: 'fade',
  crossfade: false,
  genreMixEndMode: 'suggest',
  allowCellularDownloads: true,
  offlineBudgetBytes: DEFAULT_OFFLINE_BUDGET_BYTES,
  waveReserveMinutes: DEFAULT_WAVE_RESERVE_MINUTES,
  serverUrl: DEFAULT_SERVER_URL,
};

const normalizeTabBarStyle = value => value === 'pill' ? 'pill' : DEFAULT_SETTINGS.tabBarStyle;
const normalizeLanguage = (language) => language === 'ru' ? 'ru' : DEFAULT_SETTINGS.language;

let cachedSettings = { ...DEFAULT_SETTINGS };

export { TRANSLATIONS };

export function t(key, language = cachedSettings.language, values) {
  return translateMessage(key, language, values);
}

const SECURE_STORE_OPTIONS = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

let savingServer = false;
export const getSettings = () => ({ ...cachedSettings, savingServer });

const notifySettingsChanged = (change) =>
  DeviceEventEmitter.emit('PUUK_SETTINGS_CHANGED', { ...getSettings(), ...change });

let pendingSave = Promise.resolve();

export const loadSettings = async () => {
  try {
    const raw = await SecureStore.getItemAsync(SETTINGS_KEY, SECURE_STORE_OPTIONS);
    if (raw) {
      const parsed = JSON.parse(raw);
      cachedSettings = { ...DEFAULT_SETTINGS, ...parsed };
      cachedSettings.serverUrl = parseServerOrigin(cachedSettings.serverUrl);
      cachedSettings.language = normalizeLanguage(cachedSettings.language);
      cachedSettings.tabBarStyle = normalizeTabBarStyle(cachedSettings.tabBarStyle);
      if (!['suggest', 'parent', 'stop'].includes(cachedSettings.genreMixEndMode)) cachedSettings.genreMixEndMode = 'suggest';
      for (const key of ['offlineBudgetBytes', 'waveReserveMinutes'])
        cachedSettings[key] = normalizeOfflineSetting(key, cachedSettings[key]);
    }
  } catch (e) {
    // Never silently switch the login destination when Keychain is unavailable.
    cachedSettings.serverUrl = null;
    console.warn('[Settings load error]');
  }
  notifySettingsChanged();
  return { ...cachedSettings };
};

export const updateSetting = async (key, value, { onSignOut } = {}) => {
  if (key === 'serverUrl') {
    const origin = parseServerOrigin(value);
    if (!origin || savingServer) throw new Error('Invalid server change');
    if (origin === cachedSettings.serverUrl) return getSettings();
    savingServer = true;
    const save = pendingSave.then(async () => {
      await SecureStore.setItemAsync(
        SETTINGS_KEY, JSON.stringify({ ...cachedSettings, serverUrl: origin }), SECURE_STORE_OPTIONS,
      );
      cachedSettings.serverUrl = origin;
      setServerUrl(origin, { onSignOut });
    });
    pendingSave = save.catch(() => {});
    notifySettingsChanged();
    try {
      await save;
    } finally {
      savingServer = false;
      notifySettingsChanged({ key, value: cachedSettings.serverUrl });
    }
    return getSettings();
  }
  value = key === 'language' ? normalizeLanguage(value) : normalizeOfflineSetting(key, value);
  if (key === 'tabBarStyle') value = normalizeTabBarStyle(value);
  if (key === 'genreMixEndMode' && !['suggest', 'parent', 'stop'].includes(value)) value = 'suggest';
  cachedSettings[key] = value;
  pendingSave = pendingSave
    .then(() => SecureStore.setItemAsync(SETTINGS_KEY, JSON.stringify(cachedSettings), SECURE_STORE_OPTIONS))
    .catch((error) => console.warn('[Settings save error]', error));
  notifySettingsChanged({ key, value });
  await pendingSave;
  return { ...cachedSettings };
};

export const addSettingsListener = (callback) => {
  const sub = DeviceEventEmitter.addListener('PUUK_SETTINGS_CHANGED', callback);
  return () => sub.remove();
};

const LAST_TRACK_KEY = 'puuk_last_track_v1';
let cachedLastTrack = null;

export const getSavedLastTrack = async () => {
  if (cachedLastTrack) return cachedLastTrack;
  try {
    const raw = await SecureStore.getItemAsync(
      LAST_TRACK_KEY,
      SECURE_STORE_OPTIONS,
    );
    if (raw) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (parseErr) {
        console.warn('[Last track parse error]', parseErr);
        await clearSavedLastTrack();
        return null;
      }
      const normalized = normalizeTrack(parsed, {
        serverUrl: cachedSettings.serverUrl || DEFAULT_SERVER_URL,
      });
      if (normalized) {
        cachedLastTrack = normalized;
        return cachedLastTrack;
      }
      // If stored data has no valid identifier, clear corrupt record
      await clearSavedLastTrack();
      return null;
    }
  } catch (e) {
    console.warn('[Last track read error]', e);
  }
  return null;
};

export const clearSavedLastTrack = async () => {
  cachedLastTrack = null;
  try {
    await SecureStore.deleteItemAsync(LAST_TRACK_KEY, SECURE_STORE_OPTIONS);
  } catch (e) {
    console.warn('[Last track clear error]', e);
  }
};

export const setSavedLastTrack = async (track) => {
  const normalized = normalizeTrack(track, {
    serverUrl: cachedSettings.serverUrl || DEFAULT_SERVER_URL,
  });
  if (!normalized) {
    await clearSavedLastTrack();
    return null;
  }
  cachedLastTrack = normalized;
  try {
    await SecureStore.setItemAsync(
      LAST_TRACK_KEY,
      JSON.stringify(normalized),
      SECURE_STORE_OPTIONS,
    );
  } catch (e) {
    console.warn('[Last track save error]', e);
  }
  return cachedLastTrack;
};
