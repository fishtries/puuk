import { collectionCoverForAccent } from '../collectionCover';
import convert from 'color-convert';

describe.each([
  ['favorites', require('../../../assets/favorites-cover.jpg'), require('../../../assets/favorites-indexed.json')],
  ['downloads', require('../../../assets/downloads-cover.jpg'), require('../../../assets/downloads-indexed.json')],
  ['imports', require('../../../assets/imports-cover.jpg'), require('../../../assets/imports-indexed.json')],
])('%s collection cover', (collection, original, indexed) => {
  const template = Buffer.from(indexed, 'base64');
  test('peach and missing settings use the original artwork', () => {
    expect(collectionCoverForAccent(collection, '#ffdab9')).toBe(original);
    expect(collectionCoverForAccent(collection, undefined)).toBe(original);
  });

  test.each(['#007AFF', '#FA243C', '#7C5CFC', '#1A4945', '#777777', '#000000', '#FFFFFF'])(
    'the artwork keeps its pixel data and takes the hue of %s', accent => {
      const { uri } = collectionCoverForAccent(collection, accent);
      const cover = Buffer.from(uri.split(',')[1], 'base64');
      expect(cover.subarray(0, 13).equals(template.subarray(0, 13))).toBe(true);
      expect(cover.subarray(781).equals(template.subarray(781))).toBe(true);
      const [targetHue, saturation] = convert.hex.hsv.raw(accent);
      // Compare the warmest highlight with the chosen accent.
      let brightest = 13;
      for (let i = 13; i < 781; i += 3)
        if (template[i + 1] > template[brightest + 1]) brightest = i;
      const [hue, sat, value] = convert.rgb.hsv.raw(...cover.subarray(brightest, brightest + 3));
      if (saturation) expect(Math.abs((hue - targetHue + 540) % 360 - 180)).toBeLessThan(20);
      else expect(sat).toBe(0);
      expect(value).toBeGreaterThan(45);
    },
  );
});
