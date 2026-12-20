export function normalizeReverbMix(value) {
  return Number.isFinite(value)
    ? Math.min(100, Math.max(0, Math.round(value)))
    : null;
}

// All four values use integer steps across the native bridge.
export const REVERB_PARAMETERS = [
  { key: 'roomSize', label: 'reverbRoomSize', min: 0, max: 100, initial: 50 },
  { key: 'decayTenths', label: 'reverbDecay', min: 2, max: 40, initial: 9 },
  {
    key: 'brightness',
    label: 'reverbBrightness',
    min: 0,
    max: 100,
    initial: 50,
  },
  { key: 'preDelayMs', label: 'reverbPreDelay', min: 0, max: 120, initial: 0 },
];

export function normalizeReverbSettings(input) {
  const settings = {};
  for (const { key, min, max, initial } of REVERB_PARAMETERS) {
    const value = input?.[key];
    settings[key] = Number.isFinite(value)
      ? Math.max(min, Math.min(max, Math.round(value)))
      : initial;
  }
  return settings;
}

export const DEFAULT_REVERB_SETTINGS = normalizeReverbSettings();

export function sameReverbSettings(a, b) {
  return REVERB_PARAMETERS.every(({ key }) => a?.[key] === b?.[key]);
}
