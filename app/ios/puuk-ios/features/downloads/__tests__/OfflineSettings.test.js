import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { ActionSheetIOS, Switch } from 'react-native';
import OfflineSettings from '../../auth/OfflineSettings';
import {
  readStorageBudget,
  readOfflineWaveStatus,
  setOfflineStorageLimit,
  setWaveReserveTarget,
  setCellularDownloads,
} from '../../../offline/availability';
let mockSession = {};
let mockListener;
let mockActive = true;
jest.mock('../../../hooks/useAppActive', () => () => mockActive);
jest.mock('../../../offline', () => ({ getOfflineSession: () => mockSession }));
jest.mock('../../../offline/availability', () => ({
  readStorageBudget: jest.fn(async () => ({
    usedBytes: 0,
    limitBytes: 5 * 1024 ** 3,
  })),
  readOfflineWaveStatus: jest.fn(async () => ({
    readyMinutes: 10,
    targetMinutes: 60,
    pauseReason: 'network',
  })),
  subscribeOfflineAvailability: (listener) => {
    mockListener = listener;
    return () => {
      mockListener = null;
    };
  },
  setOfflineStorageLimit: jest.fn(),
  setWaveReserveTarget: jest.fn(),
  setCellularDownloads: jest.fn(),
}));
jest.mock('../DownloadedScreen', () => ({
  formatBytes: (bytes) => `${bytes / 1024 ** 3} GiB`,
  reasonText: (reason) => (reason === 'network' ? 'Waiting for network' : ''),
}));
const settings = {
  offlineBudgetBytes: 5 * 1024 ** 3,
  waveReserveMinutes: 60,
  allowCellularDownloads: true,
};
test('limit, reserve and cellular actions remain independent and show waiting', async () => {
  let tree, callback;
  jest
    .spyOn(ActionSheetIOS, 'showActionSheetWithOptions')
    .mockImplementation((_, cb) => {
      callback = cb;
    });
  await act(async () => {
    tree = TestRenderer.create(
      <OfflineSettings settings={settings} lang="en" accent="#fff" visible />,
    );
  });
  expect(JSON.stringify(tree.toJSON())).toContain('Waiting for network');
  await act(async () => {
    tree.root
      .findByProps({ accessibilityLabel: 'Storage limit' })
      .props.onPress();
    callback(1);
  });
  expect(setOfflineStorageLimit).toHaveBeenCalledWith(1024 ** 3);
  expect(setWaveReserveTarget).not.toHaveBeenCalled();
  await act(async () => {
    tree.root
      .findByProps({ accessibilityLabel: 'Wave reserve target' })
      .props.onPress();
    callback(2);
  });
  expect(setWaveReserveTarget).toHaveBeenCalledWith(30);
  await act(async () =>
    tree.root.findByType(Switch).props.onValueChange(false),
  );
  expect(setCellularDownloads).toHaveBeenCalledWith(false);
  act(() => tree.unmount());
});

describe('live storage usage', () => {
  let tree, bytes;
  const draw = () =>
    act(async () => {
      const screen = (
        <OfflineSettings settings={settings} lang="en" accent="#fff" visible />
      );
      if (tree) tree.update(screen);
      else tree = TestRenderer.create(screen);
    });
  const event = (type) =>
    act(async () => {
      mockListener({ type, session: mockSession });
    });
  const inventory = () => ({
    mediaBytes: 1024 ** 3,
    cacheBytes: 0,
    transferBytes: 0,
    usedBytes: 1024 ** 3,
    limitBytes: 5 * 1024 ** 3,
    readProgressUsedBytes: () => bytes,
  });
  beforeEach(() => {
    jest.clearAllMocks();
    mockSession = {};
    bytes = 1024 ** 3;
    readStorageBudget.mockImplementation(async () => inventory());
  });
  afterEach(() => {
    mockActive = true;
    act(() => tree.unmount());
    tree = null;
  });

  test('progress updates both byte labels from the same baseline without another inventory', async () => {
    await draw();
    for (let i = 1; i <= 32; ++i) {
      bytes = 1024 ** 3 * (1 + i / 64);
      await event('transfer-progress');
    }
    expect(readStorageBudget).toHaveBeenCalledTimes(1);
    expect(readOfflineWaveStatus).toHaveBeenCalledTimes(1);
    const text = JSON.stringify(tree.toJSON());
    expect(text).toContain('1.5 GiB');
    expect(text).toContain('0.5 GiB');
    bytes = null;
    await event('transfer-progress');
    expect(readStorageBudget).toHaveBeenCalledTimes(2);
    await event('budget');
    expect(readOfflineWaveStatus).toHaveBeenCalledTimes(3);
  });

  test('a burst while reading needs one follow-up and background notifications stop', async () => {
    let finish;
    readStorageBudget.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = done;
        }),
    );
    await draw();
    for (let i = 0; i < 30; i++)
      await event(i === 1 ? 'published' : 'transfer-progress');
    expect(readStorageBudget).toHaveBeenCalledTimes(1);
    await act(async () => finish(inventory()));
    expect(readStorageBudget).toHaveBeenCalledTimes(2);
    const listener = mockListener;
    mockActive = false;
    await draw();
    expect(mockListener).toBeNull();
    await act(async () => listener({ type: 'published' }));
    expect(readStorageBudget).toHaveBeenCalledTimes(2);
    mockActive = true;
    await draw();
    expect(readStorageBudget).toHaveBeenCalledTimes(3);
  });

  test('ongoing publications do not starve a completed read, and a failed progress reader rescans', async () => {
    let first, second;
    readStorageBudget
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            first = done;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((done) => {
            second = done;
          }),
      );
    await draw();
    await event('published');
    await act(async () => first(inventory()));
    expect(JSON.stringify(tree.toJSON())).toContain('1 GiB');
    await act(async () =>
      second({
        ...inventory(),
        usedBytes: 2 * 1024 ** 3,
        readProgressUsedBytes: () => {
          throw new Error('file moved');
        },
      }),
    );
    expect(JSON.stringify(tree.toJSON())).toContain('2 GiB');
    await event('transfer-progress');
    expect(readStorageBudget).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(tree.toJSON())).toContain('1 GiB');
  });

  test('a pending read from a closed account never overwrites a new owner', async () => {
    let finish;
    readStorageBudget.mockImplementationOnce(
      () =>
        new Promise((done) => {
          finish = done;
        }),
    );
    await draw();
    mockSession = null;
    await event('closed');
    mockSession = {};
    await event('opened');
    await act(async () => finish({ ...inventory(), usedBytes: 4 * 1024 ** 3 }));
    const text = JSON.stringify(tree.toJSON());
    expect(text).toContain('1 GiB');
    expect(text).not.toContain('4 GiB');
  });
});
