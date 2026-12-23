import { useSyncExternalStore } from 'react';
import type { GlobalSettings } from '../bridge';

export type ThemePreference = GlobalSettings['theme'];
export type ResolvedTheme = 'light' | 'dark';

export interface AnsiPalette {
  background: string;
  foreground: string;
  cursor: string;
  cursorAccent: string;
  selectionBackground: string;
  black: string;
  red: string;
  green: string;
  yellow: string;
  blue: string;
  magenta: string;
  cyan: string;
  white: string;
  brightBlack: string;
  brightRed: string;
  brightGreen: string;
  brightYellow: string;
  brightBlue: string;
  brightMagenta: string;
  brightCyan: string;
  brightWhite: string;
}

/** High-contrast (>= 4.5:1) ANSI 16-color palettes for light and dark surfaces. */
export const ANSI_PALETTE: Record<ResolvedTheme, AnsiPalette> = {
  light: {
    background: '#ffffff',
    foreground: '#1f2328',
    cursor: 'rgba(240, 90, 40, 0.85)',
    cursorAccent: '#0d1117',
    selectionBackground: 'rgba(9, 105, 218, 0.22)',
    black: '#24292f',
    red: '#cf222e',
    green: '#116329',
    yellow: '#9a6700',
    blue: '#0969da',
    magenta: '#8250df',
    cyan: '#1b7c83',
    white: '#6e7781',
    brightBlack: '#57606a',
    brightRed: '#a40e26',
    brightGreen: '#1a7f37',
    brightYellow: '#7d4e00',
    brightBlue: '#218bff',
    brightMagenta: '#a475f9',
    brightCyan: '#3192aa',
    brightWhite: '#8c959f',
  },
  dark: {
    background: '#0d1117',
    foreground: '#e6edf3',
    cursor: 'rgba(240, 90, 40, 0.85)',
    cursorAccent: '#0d1117',
    selectionBackground: 'rgba(88, 166, 255, 0.28)',
    black: '#484f58',
    red: '#ff7b72',
    green: '#3fb950',
    yellow: '#d29922',
    blue: '#58a6ff',
    magenta: '#bc8cff',
    cyan: '#39c5cf',
    white: '#b1bac4',
    brightBlack: '#6e7681',
    brightRed: '#ffa198',
    brightGreen: '#56d364',
    brightYellow: '#e3b341',
    brightBlue: '#79c0ff',
    brightMagenta: '#d2a8ff',
    brightCyan: '#56d4dd',
    brightWhite: '#f0f6fc',
  },
};

const mediaQuery: MediaQueryList | null =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

function subscribe(onChange: () => void): () => void {
  if (!mediaQuery) return () => {};
  mediaQuery.addEventListener('change', onChange);
  return () => mediaQuery.removeEventListener('change', onChange);
}

function getSystemDark(): boolean {
  return mediaQuery ? mediaQuery.matches : false;
}

export function resolveTheme(preference: ThemePreference, systemDark = getSystemDark()): ResolvedTheme {
  return preference === 'system' ? (systemDark ? 'dark' : 'light') : preference;
}

export function useTheme(preference: ThemePreference): ResolvedTheme {
  const dark = useSyncExternalStore(subscribe, getSystemDark, () => false);
  return resolveTheme(preference, dark);
}

export function applyThemeToDocument(theme: ResolvedTheme): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme;
  try {
    localStorage.setItem('serialduo:v3:resolved-theme', theme);
  } catch {
    // Ignore storage errors in restricted WebViews.
  }
}
