import React from 'react';
import Renderer, { act } from 'react-test-renderer';
import { Alert, TextInput, Text, TouchableOpacity } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { prepareOfflineStorage } from '../../../offline/storage';
import * as api from '../../../shared/api/api';
import { parseServerOrigin } from '../../../shared/api/serverOrigin';
import { getSettings, loadSettings, t, updateSetting } from '../../../shared/storage/settings';
import { reportLogout } from '../logoutNotice';
import { resolveCoverUri } from '../../../shared/media/CoverImage';
import AccountScreen from '../AccountScreen';
import { ServerRow } from '../SettingsPage';

const mockStore = new Map();
jest.mock('expo-secure-store', () => ({
  getItemAsync: jest.fn(async key => mockStore.get(key) ?? null),
  setItemAsync: jest.fn(async (key, value) => { mockStore.set(key, value); }),
  deleteItemAsync: jest.fn(async key => { mockStore.delete(key); }),
}));
jest.mock('../../../offline', () => ({}));
jest.mock('../../../offline/storage', () => ({ prepareOfflineStorage: jest.fn().mockResolvedValue(true) }));
jest.mock('@expo/vector-icons', () => ({ Ionicons: 'Icon' }));
jest.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));

const originalFetch = global.fetch;
const initial = 'https://library.example';
const settingsKey = 'puuk_app_settings';
let tree;
let prompt;
let alert;

const serverRow = () => tree.root.findByType(ServerRow);
const serverTexts = () => serverRow().findAllByType(Text).map(node => node.props.children);
const button = label => tree.root.findAllByType(TouchableOpacity).find(node =>
  node.findAllByType(Text).some(text => text.props.children === label));
function submitServer(url) {
  serverRow().findByType(TouchableOpacity).props.onPress();
  return prompt.mock.lastCall[2][1].onPress(url);
}

beforeEach(async () => {
  global.fetch = jest.fn(async () => { throw new Error('No network'); });
  mockStore.clear();
  mockStore.set(settingsKey, JSON.stringify({ serverUrl: initial }));
  api.setServerUrl((await loadSettings()).serverUrl, { bootstrap: true });
  prompt = jest.spyOn(Alert, 'prompt').mockImplementation(() => {});
  alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  await act(async () => { tree = Renderer.create(<AccountScreen />); });
});

afterEach(async () => {
  await act(async () => tree.unmount());
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

test('the full, normalized HTTPS destination is visible, persisted and used for login', async () => {
  expect(serverTexts()).toContain(initial);
  await act(async () => submitServer(' Songs.Example:8443/ '));
  const expected = 'https://songs.example:8443';
  expect(api.SERVER_URL).toBe(expected);
  expect(JSON.parse(mockStore.get(settingsKey)).serverUrl).toBe(expected);
  expect(serverTexts()).toContain(expected);
  await act(async () => tree.root.findByType(TextInput).props.onChangeText('123456'));
  await act(async () => button('Sign In with Code').props.onPress());
  expect(global.fetch).toHaveBeenCalledWith(expected + '/api/auth/verify-code',
    expect.objectContaining({ method: 'POST', redirect: 'error', credentials: 'omit' }));
});

test.each(['http://music.example', 'https://music.example/path', 'https://music.example/x/..',
  'https://.', 'music..example', 'https://-invalid.example', 'host-.example', '127.1',
  'https://name@music.example', '//music.example', 'https://music.example?q=1',
  'https://music.example#fragment', 'https://music.example:65536', '', 'https://music.example\\track'])(
  'invalid address %s cannot replace either the displayed or the active origin', async input => {
    await act(async () => submitServer(input));
    expect(alert).toHaveBeenCalled();
    expect(api.setServerUrl(input)).toBe(false);
    expect(api.SERVER_URL).toBe(initial);
    expect(getSettings().serverUrl).toBe(initial);
    expect(serverTexts()).toContain(initial);
    expect(JSON.parse(mockStore.get(settingsKey)).serverUrl).toBe(initial);
    expect(global.fetch).not.toHaveBeenCalled();
  });

test('normalize case and default port, support explicit TLS ports and IPv6', () => {
  expect(parseServerOrigin('localhost:8443')).toBe('https://localhost:8443');
  expect(parseServerOrigin('https://music.example.')).toBe('https://music.example.');
  expect(parseServerOrigin('HTTPS://Music.Example:443/')).toBe('https://music.example');
  expect(parseServerOrigin('[::1]:9443')).toBe('https://[::1]:9443');
  expect(parseServerOrigin('192.168.1.50:8443')).toBe('https://192.168.1.50:8443');
  expect(resolveCoverUri('http://elsewhere.example/image.jpg')).toBe('');
  expect(resolveCoverUri('http://legacy.example/api/cover/42')).toBe(initial + '/api/cover/42');
  expect(require('../../../app.json').expo.ios.infoPlist.NSAppTransportSecurity.NSAllowsArbitraryLoads).toBe(false);
});

test('server change clears both hidden and visible login fields', async () => {
  await act(async () => tree.root.findByType(TextInput).props.onChangeText('123'));
  await act(async () => button('Password').props.onPress());
  const inputs = () => tree.root.findAllByType(TextInput);
  await act(async () => {
    inputs()[0].props.onChangeText('listener');
    inputs()[1].props.onChangeText('test');
  });
  await act(async () => submitServer('https://other.example'));
  expect(inputs().map(input => input.props.value)).toEqual(['', '']);
  await act(async () => button('Telegram OTP').props.onPress());
  expect(tree.root.findByType(TextInput).props.value).toBe('');
});

test('Keychain error keeps the previous server and reports the failure', async () => {
  SecureStore.setItemAsync.mockRejectedValueOnce(new Error('storage error'));
  await act(async () => submitServer('https://other.example'));
  expect(alert).toHaveBeenCalled();
  expect(serverTexts()).toContain(initial);
  expect(api.SERVER_URL).toBe(initial);
  expect(getSettings().savingServer).toBe(false);
});

test('a concurrent settings save cannot revert a server change or permit login mid-save', async () => {
  let release;
  SecureStore.setItemAsync.mockImplementationOnce((key, value) =>
    new Promise(resolve => { release = () => { mockStore.set(key, value); resolve(); }; }));
  let changed;
  await act(async () => { changed = submitServer('https://new.example'); });
  expect(button('Sign In with Code').props.disabled).toBe(true);
  expect(api.SERVER_URL).toBe(initial);
  await act(async () => {
    const sound = updateSetting('soundCheck', false);
    release();
    await Promise.all([changed, sound]);
  });
  expect(JSON.parse(mockStore.get(settingsKey))).toMatchObject({ serverUrl: 'https://new.example', soundCheck: false });
  expect(api.SERVER_URL).toBe('https://new.example');
  expect(button('Sign In with Code').props.disabled).toBe(false);
});

test('an old HTTP setting blocks restore and login until the user picks a valid address', async () => {
  mockStore.set(settingsKey, JSON.stringify({ serverUrl: 'http://old.example' }));
  mockStore.set('puuk_auth_token', 'old');
  await act(async () => {
    api.setServerUrl((await loadSettings()).serverUrl, { bootstrap: true });
  });
  expect(button('Sign In with Code').props.disabled).toBe(true);
  expect((await api.restoreLocalSession()).hasToken).toBe(false);
  await expect(api.loginWithPassword('listener', 'test')).rejects.toThrow();
  expect(global.fetch).not.toHaveBeenCalled();
  await act(async () => submitServer(initial));
  expect(button('Sign In with Code').props.disabled).toBe(false);
  expect((await api.restoreLocalSession()).hasToken).toBe(false);
});

test('a different active API cannot receive a code typed for the displayed origin', async () => {
  await act(async () => tree.root.findByType(TextInput).props.onChangeText('123456'));
  const submit = button('Sign In with Code').props.onPress;
  api.setServerUrl('https://different.example');
  await act(async () => submit());
  expect(global.fetch).not.toHaveBeenCalled();
});

test('unreadable Keychain blocks the default server until an address is selected', async () => {
  SecureStore.getItemAsync.mockRejectedValueOnce(new Error('locked'));
  await act(async () => {
    api.setServerUrl((await loadSettings()).serverUrl, { bootstrap: true });
  });
  expect(getSettings().serverUrl).toBeNull();
  expect(button('Sign In with Code').props.disabled).toBe(true);
  await expect(api.loginWithCode('123456')).rejects.toThrow();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('HTTP from the build environment cannot silently forward a login to a fallback server', async () => {
  const before = process.env.EXPO_PUBLIC_API_URL;
  let isolatedApi;
  try {
    process.env.EXPO_PUBLIC_API_URL = 'http://example.test';
    jest.isolateModules(() => { isolatedApi = require('../../../shared/api/api'); });
    expect(isolatedApi.DEFAULT_SERVER_URL).toBeNull();
    await expect(isolatedApi.loginWithPassword('listener', 'test')).rejects.toThrow();
    expect(global.fetch).not.toHaveBeenCalled();
  } finally {
    if (before == null) delete process.env.EXPO_PUBLIC_API_URL;
    else process.env.EXPO_PUBLIC_API_URL = before;
  }
});

test('a storage failure preserves the code and lets the user retry without sending it twice', async () => {
  prepareOfflineStorage.mockRejectedValueOnce(Object.assign(new Error('Unavailable'), { code: 'ERR_OFFLINE_STORAGE' }));
  await act(async () => tree.root.findByType(TextInput).props.onChangeText('123456'));
  await act(async () => button('Sign In with Code').props.onPress());
  expect(global.fetch).not.toHaveBeenCalled();
  expect(tree.root.findByType(TextInput).props.value).toBe('123456');
  expect(tree.root.findByProps({ children: t('protectedStorageUnavailable') })).toBeTruthy();
  await act(async () => button('Sign In with Code').props.onPress());
  expect(global.fetch).toHaveBeenCalledTimes(1);
});

test('changing servers while local storage is being prepared never submits credentials', async () => {
  let ready;
  prepareOfflineStorage.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
  const login = api.loginWithCode('123456');
  api.setServerUrl('https://new.example', { bootstrap: true });
  ready(true);
  await expect(login).rejects.toMatchObject({ type: 'abort' });
  expect(global.fetch).not.toHaveBeenCalled();
});

test.each(['https://new.example', null])('server change to %s cancels login even if fetch ignores abort', async origin => {
  let complete;
  global.fetch.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const login = api.loginWithPassword('listener', 'test');
  await Promise.resolve();
  const signal = global.fetch.mock.calls[0][1].signal;
  api.setServerUrl(origin, { bootstrap: true });
  expect(signal.aborted).toBe(true);
  complete({ ok: true, json: async () => ({}) });
  await expect(login).rejects.toMatchObject({ type: 'abort' });
  expect(api.getCachedAuthToken()).toBeNull();
});

test('a redirected login response cannot create a session', async () => {
  const json = jest.fn();
  global.fetch.mockResolvedValueOnce({ ok: true, redirected: true, json });
  await expect(api.loginWithCode('123456')).rejects.toMatchObject({ type: 'abort' });
  expect(json).not.toHaveBeenCalled();
});

test('switching servers warns when logout of the previous account cannot be confirmed', async () => {
  await api.setAuthToken('legacy-unbound');
  await act(async () => submitServer('https://second.example'));
  expect(alert).toHaveBeenCalledWith(t('logOut'), t('logoutUnconfirmed'));
  expect(api.getCachedAuthToken()).toBeNull();
  expect(global.fetch).not.toHaveBeenCalled();
});

test('logout notices distinguish a queued request, a Keychain failure and a confirmed exit', async () => {
  await reportLogout(Promise.resolve('revoked'));
  expect(alert).not.toHaveBeenCalled();
  await reportLogout(Promise.resolve('pending'));
  expect(alert).toHaveBeenCalledWith(t('logOut'), t('logoutPending'));
  await reportLogout(Promise.reject(new Error('locked')));
  expect(alert).toHaveBeenCalledWith(t('logOut'), t('logoutStorageFailed'));
});
