import { useSyncExternalStore } from 'react';
import convert from 'color-convert';
import { fromByteArray, toByteArray } from 'base64-js';
import { addSettingsListener, getSettings } from '../storage/settings';

const artwork = {
  favorites: {
    original: require('../../assets/favorites-cover.jpg'),
    indexed: () => require('../../assets/favorites-indexed.json'),
  },
  downloads: {
    original: require('../../assets/downloads-cover.jpg'),
    indexed: () => require('../../assets/downloads-indexed.json'),
  },
  imports: {
    original: require('../../assets/imports-cover.jpg'),
    indexed: () => require('../../assets/imports-indexed.json'),
  },
};
const peach = '#FFDAB9';
const [peachHue, peachSaturation] = convert.hex.hsv.raw(peach);
const cache = new Map();

// Each 512px template uses one global GIF palette. Recoloring its entries
// preserves the contours and blur without processing individual pixels.
export function collectionCoverForAccent(collection, accent) {
  const { original, indexed } = artwork[collection];
  if (!/^#[0-9a-f]{6}$/i.test(accent) || accent.toUpperCase() === peach) return original;
  const cached = cache.get(collection);
  if (cached?.accent === accent) return cached.source;
  const template = indexed();
  const [hue, saturation, brightness] = convert.hex.hsv.raw(accent);
  // Keep the shadows and the glow in the same color family. The light core
  // stays less saturated than the rim, even for a fully saturated accent.
  const saturationScale = Math.min(1.35, saturation / peachSaturation);
  const valueScale = 0.55 + 0.45 * brightness / 100;
  const paletteOffset = 13; // GIF header and logical screen descriptor
  const paletteEnd = paletteOffset + 256 * 3;
  // Include two image bytes so the base64 prefix ends on a three-byte boundary.
  const prefixLength = Math.ceil(paletteEnd / 3) * 4;
  const prefix = toByteArray(template.slice(0, prefixLength));
  for (let i = paletteOffset; i < paletteEnd; i += 3) {
    const [h, s, v] = convert.rgb.hsv.raw(prefix[i], prefix[i + 1], prefix[i + 2]);
    const hueOffset = (h - peachHue + 540) % 360 - 180;
    const rgb = convert.hsv.rgb(
      (hue + hueOffset * 0.22 + 360) % 360,
      Math.min(100, s * saturationScale),
      v * valueScale,
    );
    prefix.set(rgb, i);
  }
  const header = fromByteArray(prefix);
  const source = { uri: 'data:image/gif;base64,' + header + template.slice(prefixLength) };
  cache.set(collection, { accent, source });
  return source;
}

const readAccent = () => getSettings().accentColor;

export function useCollectionCover(collection) {
  const accent = useSyncExternalStore(addSettingsListener, readAccent);
  return collectionCoverForAccent(collection, accent);
}
