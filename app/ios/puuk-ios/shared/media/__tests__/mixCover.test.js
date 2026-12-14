import { mixCoverSource } from '../mixCover';
import { getSettings, loadSettings, updateSetting } from '../../storage/settings';

let mockSaved;
jest.mock('expo-secure-store', () => ({
  setItemAsync: async (_, value) => { mockSaved = value; },
  getItemAsync: async () => mockSaved,
}));

test('old installations keep genre colors and the new preference survives reload', async () => {
  mockSaved = JSON.stringify({ accentColor: '#FFDAB9' });
  await loadSettings();
  expect(getSettings().accentMixCovers).toBe(false);
  await updateSetting('accentMixCovers', true);
  expect(JSON.parse(mockSaved).accentMixCovers).toBe(true);
  await loadSettings();
  expect(getSettings().accentMixCovers).toBe(true);
});

test('each accent reuses the same pixels and only changes the palette', () => {
  const template = Buffer.from(require('../../../assets/curated/cloud-rap.json'), 'base64');
  for (const accent of ['#FFDAB9', '#007AFF', '#000000', '#FFFFFF']) {
    const image = mixCoverSource('cloud-rap', accent);
    const bytes = Buffer.from(image.uri.split(',')[1], 'base64');
    expect(bytes.subarray(781).equals(template.subarray(781))).toBe(true);
    expect(bytes.subarray(13, 781).equals(template.subarray(13, 781))).toBe(false);
    expect(mixCoverSource('cloud-rap', accent)).toBe(image);
  }
  expect(mixCoverSource('cloud-rap', null)).toBe(require('../../../assets/curated/cloud-rap.jpg'));
});

test('a blue accent retains blue shadows and highlights', () => {
  const { uri } = mixCoverSource('trap', '#007AFF');
  const bytes = Buffer.from(uri.split(',')[1], 'base64');
  for (let i = 13; i < 781; i += 3) {
    expect(bytes[i + 2]).toBeGreaterThanOrEqual(Math.max(bytes[i], bytes[i + 1]));
  }
});
