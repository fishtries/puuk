import { launchImageLibraryAsync } from 'expo-image-picker';
import { pickArtistPhoto, pickCover } from '../pickArtwork';

jest.mock('expo-image-picker', () => ({ launchImageLibraryAsync: jest.fn() }));

describe.each([
  ['cover', pickCover, 0.85, true],
  ['artist photo', pickArtistPhoto, 0.9, false],
])('%s picker', (_, pick, quality, base64) => {
  beforeEach(() => launchImageLibraryAsync.mockReset());

  test('requests one editable image and treats cancellation as no change', async () => {
    launchImageLibraryAsync.mockResolvedValueOnce({ canceled: true, assets: null });
    await expect(pick()).resolves.toBeNull();
    expect(launchImageLibraryAsync).toHaveBeenCalledWith({
      mediaTypes: ['images'],
      allowsMultipleSelection: false,
      allowsEditing: true,
      aspect: [1, 1],
      quality,
      base64,
    });
  });

  test('rejects unusable results before updating the preview', async () => {
    launchImageLibraryAsync.mockResolvedValueOnce({ canceled: false, assets: [{}] });
    await expect(pick()).rejects.toThrow('Missing image data');
  });

  test('reports a system picker failure without retrying', async () => {
    const error = new Error('Picker unavailable');
    launchImageLibraryAsync.mockRejectedValueOnce(error);
    await expect(pick()).rejects.toBe(error);
    expect(launchImageLibraryAsync).toHaveBeenCalledTimes(1);
  });
});
