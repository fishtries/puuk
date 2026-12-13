import { isRunningInExpoGo, requireOptionalNativeModule } from 'expo';
import { openDatabaseAsync } from 'expo-sqlite';

const mockCreate = jest.fn();
jest.mock('react-native', () => ({ Platform: { OS: 'ios' } }));
jest.mock('expo', () => ({
  requireOptionalNativeModule: jest.fn(), isRunningInExpoGo: jest.fn(),
}));
jest.mock('expo-sqlite', () => ({ openDatabaseAsync: jest.fn() }));
jest.mock('expo-file-system', () => ({
  Paths: { document: 'file:///Documents', cache: 'file:///Library/Caches' },
  Directory: class {
    constructor(...parts) { this.uri = parts.map(p => p.uri || p).join('/'); }
    create() { mockCreate(this.uri); }
  },
}));

let storage;
let native;
beforeEach(() => {
  jest.clearAllMocks();
  isRunningInExpoGo.mockReturnValue(false);
  native = { prepareStorage: jest.fn().mockResolvedValue() };
  requireOptionalNativeModule.mockReturnValue(native);
  openDatabaseAsync.mockResolvedValue({
    execAsync: jest.fn(), getFirstAsync: jest.fn().mockResolvedValue({ user_version: 1 }),
  });
  jest.isolateModules(() => { storage = require('../storage'); });
});

test('opening the offline index and activation waits for a single protection check', async () => {
  let ready;
  native.prepareStorage.mockImplementationOnce(() => new Promise(resolve => { ready = resolve; }));
  const first = storage.prepareOfflineStorage();
  const second = storage.offlineDatabase();
  expect(openDatabaseAsync).not.toHaveBeenCalled();
  expect(native.prepareStorage).toHaveBeenCalledTimes(1);
  expect(mockCreate).not.toHaveBeenCalled();
  ready();
  await Promise.all([first, second]);
  expect(openDatabaseAsync).toHaveBeenCalledWith('index.sqlite', {}, 'file:///Documents/puuk-offline');
});

test('a failed attempt cannot write to an unprotected index or silently fall back to cache', async () => {
  native.prepareStorage.mockRejectedValueOnce(new Error('protection failed'));
  await expect(storage.offlineDatabase()).rejects.toMatchObject({
    message: 'protection failed', code: 'ERR_OFFLINE_STORAGE',
  });
  expect(openDatabaseAsync).not.toHaveBeenCalled();
  expect(mockCreate).not.toHaveBeenCalled();
  await storage.offlineDatabase();
  expect(native.prepareStorage).toHaveBeenCalledTimes(2);
  expect(openDatabaseAsync).toHaveBeenCalledTimes(1);
});

test('missing native module in a standalone app fails closed', async () => {
  requireOptionalNativeModule.mockReturnValue(null);
  await expect(storage.offlineDatabase()).rejects.toThrow('protection unavailable');
  expect(mockCreate).not.toHaveBeenCalled();
  expect(openDatabaseAsync).not.toHaveBeenCalled();
});

test('Expo Go keeps the existing development index when native modules are absent', async () => {
  isRunningInExpoGo.mockReturnValue(true);
  requireOptionalNativeModule.mockReturnValue(null);
  await storage.offlineDatabase();
  expect(mockCreate).toHaveBeenCalledWith('file:///Documents/puuk-offline');
  expect(openDatabaseAsync).toHaveBeenCalledWith('index.sqlite', {}, 'file:///Documents/puuk-offline');
});
