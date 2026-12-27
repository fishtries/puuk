import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';

function subscribe(notify) {
  const listener = AppState.addEventListener('change', notify);
  return () => listener.remove();
}

// iOS can report null until the first native state reaches JS at launch.
const active = () =>
  AppState.currentState !== 'inactive' &&
  AppState.currentState !== 'background';

export default function useAppActive() {
  return useSyncExternalStore(subscribe, active);
}
