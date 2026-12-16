import { useSyncExternalStore } from 'react';
import type { Preferences } from '../bridge';

const system = window.matchMedia('(prefers-color-scheme: dark)');

function subscribe(onChange: () => void) {
  system.addEventListener('change', onChange);
  return () => system.removeEventListener('change', onChange);
}

export function useTheme(preference: Preferences['theme']) {
  const dark = useSyncExternalStore(subscribe, () => system.matches);
  return preference === 'system' ? (dark ? 'dark' : 'light') : preference;
}
