import { launchImageLibraryAsync } from 'expo-image-picker';

// The system picker grants access to the selected image only. A library
// permission check would block this flow for users who declined full access.
async function pickArtwork({ quality, base64 }) {
  const result = await launchImageLibraryAsync({
    mediaTypes: ['images'],
    allowsMultipleSelection: false,
    allowsEditing: true,
    aspect: [1, 1],
    quality,
    base64,
  });
  if (result.canceled) return null;
  const asset = result.assets?.[0];
  if (!asset?.uri || (base64 && !asset.base64)) {
    throw new Error('Missing image data');
  }
  return asset;
}

export async function pickCover() {
  const asset = await pickArtwork({ quality: 0.85, base64: true });
  if (!asset) return null;
  return { uri: asset.uri, dataUri: `data:image/jpeg;base64,${asset.base64}` };
}

export function pickArtistPhoto() {
  return pickArtwork({ quality: 0.9, base64: false });
}
