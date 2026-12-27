import { createReadyVersionReader } from '../..';
import { notePlayableChange, watchPlayableFiles } from '../../playableFiles';
import { offlineFile } from '../../storage';

const mockSession = { owner: { origin: 'https://local.test', userId: 1 } };
const mockRow = {
  track_id: 'one',
  path: 'media/ab.mp3',
  bytes: 100,
  revision: 3,
  version: 'a'.repeat(64),
  desired_version: 'a'.repeat(64),
};
jest.mock('../../session', () => ({
  ownerKey: () => 'user',
  isOfflineSessionCurrent: (session) => session === mockSession,
}));
jest.mock('../../storage', () => ({
  offlineDatabase: async () => ({
    prepareSync: () => ({
      executeSync: () => ({ getAllSync: () => [mockRow] }),
      finalizeSync: () => {},
    }),
  }),
  offlineFile: jest.fn(() => ({ exists: true, size: 100 })),
}));
jest.mock('../../budget', () => ({}));
jest.mock('../../artworkFiles', () => ({}));

test('probes use the exact live watched path and revert to Expo after changes or close', async () => {
  const files = {
    ...watchPlayableFiles(mockSession, new Set(['one'])),
    session: mockSession,
  };
  const reader = createReadyVersionReader();
  const capture = () => reader.capture(mockSession, 'one', files);
  try {
    files.rows.set('one', { path: mockRow.path, bytes: mockRow.bytes });
    expect(await capture()).toMatchObject({
      expected: { version: mockRow.version, revision: 3 },
    });
    expect(offlineFile).not.toHaveBeenCalled();
    files.rows.set('one', { path: 'media/other.mp3', bytes: mockRow.bytes });
    await capture();
    files.rows.set('one', { path: mockRow.path, bytes: 999 });
    await capture();
    files.rows.set('one', { path: mockRow.path, bytes: mockRow.bytes });
    await reader.capture(mockSession, 'one', {
      ...files,
      session: { ...mockSession },
    });
    expect(offlineFile).toHaveBeenCalledTimes(3);
    notePlayableChange('one');
    await capture();
    expect(offlineFile).toHaveBeenCalledTimes(4);
    files.close();
    await capture();
    expect(offlineFile).toHaveBeenCalledTimes(5);
  } finally {
    files.close();
    reader.close();
  }
});
