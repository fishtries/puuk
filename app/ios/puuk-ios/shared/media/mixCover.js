import { useSyncExternalStore } from 'react';
import convert from 'color-convert';
import { addSettingsListener, getSettings } from '../storage/settings';
import { indexedCover } from './indexedCover';

const covers = {
  'ambient': {
    original: require('../../assets/curated/ambient.jpg'),
    template: () => require('../../assets/curated/ambient.json'),
  },
  'breakbeat': {
    original: require('../../assets/curated/breakbeat.jpg'),
    template: () => require('../../assets/curated/breakbeat.json'),
  },
  'cloud-rap': {
    original: require('../../assets/curated/cloud-rap.jpg'),
    template: () => require('../../assets/curated/cloud-rap.json'),
  },
  'drum-and-bass': {
    original: require('../../assets/curated/drum-and-bass.jpg'),
    template: () => require('../../assets/curated/drum-and-bass.json'),
  },
  'electronic': {
    original: require('../../assets/curated/electronic.jpg'),
    template: () => require('../../assets/curated/electronic.json'),
  },
  'folk-country': {
    original: require('../../assets/curated/folk-country.jpg'),
    template: () => require('../../assets/curated/folk-country.json'),
  },
  'funk-disco': {
    original: require('../../assets/curated/funk-disco.jpg'),
    template: () => require('../../assets/curated/funk-disco.json'),
  },
  'hip-hop': {
    original: require('../../assets/curated/hip-hop.jpg'),
    template: () => require('../../assets/curated/hip-hop.json'),
  },
  'hyperpop': {
    original: require('../../assets/curated/hyperpop.jpg'),
    template: () => require('../../assets/curated/hyperpop.json'),
  },
  'jazz': {
    original: require('../../assets/curated/jazz.jpg'),
    template: () => require('../../assets/curated/jazz.json'),
  },
  'jungle': {
    original: require('../../assets/curated/jungle.jpg'),
    template: () => require('../../assets/curated/jungle.json'),
  },
  'latin': {
    original: require('../../assets/curated/latin.jpg'),
    template: () => require('../../assets/curated/latin.json'),
  },
  'liquid-dnb': {
    original: require('../../assets/curated/liquid-dnb.jpg'),
    template: () => require('../../assets/curated/liquid-dnb.json'),
  },
  'pop': {
    original: require('../../assets/curated/pop.jpg'),
    template: () => require('../../assets/curated/pop.json'),
  },
  'reggae': {
    original: require('../../assets/curated/reggae.jpg'),
    template: () => require('../../assets/curated/reggae.json'),
  },
  'rnb-soul': {
    original: require('../../assets/curated/rnb-soul.jpg'),
    template: () => require('../../assets/curated/rnb-soul.json'),
  },
  'rock': {
    original: require('../../assets/curated/rock.jpg'),
    template: () => require('../../assets/curated/rock.json'),
  },
  'shoegaze': {
    original: require('../../assets/curated/shoegaze.jpg'),
    template: () => require('../../assets/curated/shoegaze.json'),
  },
  'soundtracks': {
    original: require('../../assets/curated/soundtracks.jpg'),
    template: () => require('../../assets/curated/soundtracks.json'),
  },
  'techno': {
    original: require('../../assets/curated/techno.jpg'),
    template: () => require('../../assets/curated/techno.json'),
  },
  'trap': {
    original: require('../../assets/curated/trap.jpg'),
    template: () => require('../../assets/curated/trap.json'),
  },
};

// A dark plum shadow, coral midtone and peach highlight, shifted together
// around the selected hue. Keep enough contrast even with a black accent.
const [peachHue, peachSaturation] = convert.hex.hsv.raw('#FFDAB9');
const stops = ['#260F28', '#772245', '#E46567', '#FFA468', '#FFF1DA'].map(
  color => convert.hex.hsv.raw(color),
);
const cache = new Map();

function gradient(accent) {
  const [hue, saturation, brightness] = convert.hex.hsv.raw(accent);
  // Preserve the full plum-to-peach range near the default accent. For
  // distant hues keep the shadows close to the picked color.
  const distance = Math.abs((hue - peachHue + 540) % 360 - 180);
  const spread = Math.max(0.18, 1 - distance / 65);
  return stops.map(([h, s, v]) => convert.hsv.rgb(
    (hue + ((h - peachHue + 540) % 360 - 180) * spread + 360) % 360,
    Math.min(100, s * Math.min(1.3, saturation / peachSaturation)),
    v * (0.7 + 0.003 * brightness),
  ));
}

export function mixCoverSource(key, accent) {
  const cover = covers[key];
  if (!cover) return null;
  if (!/^#[0-9a-f]{6}$/i.test(accent)) return cover.original;
  const cached = cache.get(key);
  if (cached?.accent === accent) return cached.source;
  const colors = gradient(accent);
  const source = indexedCover(cover.template(), gray => {
    const position = gray / 255 * (colors.length - 1);
    const i = Math.min(Math.floor(position), colors.length - 2);
    return colors[i].map((start, channel) =>
      Math.round(start + (colors[i + 1][channel] - start) * (position - i)),
    );
  });
  cache.set(key, { accent, source });
  return source;
}

function readMixAccent() {
  const { accentMixCovers, accentColor } = getSettings();
  return accentMixCovers === true ? accentColor : null;
}

export function useMixCover(key) {
  const accent = useSyncExternalStore(addSettingsListener, readMixAccent);
  return mixCoverSource(key, accent);
}
