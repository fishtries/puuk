import { fromByteArray, toByteArray } from 'base64-js';

// The bundled GIFs have a single 256-entry global palette. Decode only
// the prefix, keeping its length aligned to a complete base64 group.
export function indexedCover(template, colorForPixel) {
  const offset = 13;
  const end = offset + 256 * 3;
  const length = Math.ceil(end / 3) * 4;
  const prefix = toByteArray(template.slice(0, length));
  for (let i = offset; i < end; i += 3) {
    prefix.set(colorForPixel(prefix[i], prefix[i + 1], prefix[i + 2]), i);
  }
  return { uri: 'data:image/gif;base64,' + fromByteArray(prefix) + template.slice(length) };
}
