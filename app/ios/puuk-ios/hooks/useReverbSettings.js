import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import { nativeEQ } from '../features/equalizer/equalizer';
import {
  addSettingsListener,
  getSettings,
  updateSetting,
} from '../shared/storage/settings';
import { normalizeReverbSettings, sameReverbSettings } from '../utils/reverb';

const readSettings = () => getSettings().reverbSettings;

// Only the room persists. Mix stays local to the current track.
export default function useReverbSettings() {
  const saved = useSyncExternalStore(addSettingsListener, readSettings);
  const settings = useMemo(() => normalizeReverbSettings(saved), [saved]);
  const applied = useRef(null);
  const apply = useCallback((next) => {
    if (!nativeEQ?.configureReverb || sameReverbSettings(applied.current, next))
      return;
    nativeEQ.configureReverb(
      next.roomSize,
      next.decayTenths,
      next.brightness,
      next.preDelayMs,
    );
    applied.current = next;
  }, []);

  // loadSettings completes after the player mounts.
  useEffect(() => apply(settings), [apply, settings]);

  const onSettingsChange = useCallback(
    (value, { commit = true } = {}) => {
      const next = normalizeReverbSettings(value);
      apply(next);
      if (commit && !sameReverbSettings(next, readSettings())) {
        void updateSetting('reverbSettings', next);
      }
    },
    [apply],
  );

  return {
    settings,
    onSettingsChange: nativeEQ?.configureReverb ? onSettingsChange : null,
  };
}
