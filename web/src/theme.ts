// Appearance: the colour scheme (Tokyo Night, Kanagawa, Catppuccin) and the mode (follow the system, light or dark).
// Stored per browser in localStorage; applied as data-palette / data-mode on <html>, which select a block in palettes.css.
import { useSyncExternalStore } from 'react';

export type Palette = 'tokyonight' | 'kanagawa' | 'catppuccin';
export type ModePref = 'system' | 'light' | 'dark';
export type Appearance = { palette: Palette; mode: ModePref };

export const PALETTES: { id: Palette; label: string; dark: string; light: string }[] = [
  { id: 'tokyonight', label: 'Tokyo Night', dark: 'Night', light: 'Day' },
  { id: 'kanagawa', label: 'Kanagawa', dark: 'Wave', light: 'Lotus' },
  { id: 'catppuccin', label: 'Catppuccin', dark: 'Mocha', light: 'Latte' },
];
export const MODES: { id: ModePref; label: string }[] = [
  { id: 'system', label: 'System' }, { id: 'light', label: 'Light' }, { id: 'dark', label: 'Dark' },
];

const KEY = 'al.appearance';
const DEFAULT: Appearance = { palette: 'tokyonight', mode: 'system' };
const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;

function read(): Appearance {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<Appearance> | null;
    return {
      palette: PALETTES.some(p => p.id === v?.palette) ? v!.palette! : DEFAULT.palette,
      mode: MODES.some(m => m.id === v?.mode) ? v!.mode! : DEFAULT.mode,
    };
  } catch { return DEFAULT; }
}

let current = read();
const listeners = new Set<() => void>();

/** The mode actually shown: the stored choice, or the system setting when following it. */
export function resolvedMode(a: Appearance = current): 'light' | 'dark' {
  return a.mode === 'system' ? (media?.matches === false ? 'light' : 'dark') : a.mode;
}

function apply() {
  const root = document.documentElement;
  root.dataset.palette = current.palette;
  root.dataset.mode = resolvedMode();
}

export function setAppearance(next: Partial<Appearance>) {
  current = { ...current, ...next };
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* storage unavailable: the choice lasts this session */ }
  apply();
  listeners.forEach(l => l());
}

/** Applies the stored appearance and follows system changes. Call once, before the first render. */
export function initAppearance() {
  apply();
  media?.addEventListener('change', () => { if (current.mode === 'system') { apply(); listeners.forEach(l => l()); } });
}

export function useAppearance(): Appearance {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => current);
}
