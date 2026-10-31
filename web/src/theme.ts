// Appearance (Settings → Appearance): colour scheme and light/dark mode, interface and document fonts, text size, line
// spacing, density and motion. Saved on the server (GET/PATCH /settings/appearance) and mirrored to localStorage only
// so the first paint uses the last choice. Applied as attributes and variables on <html>:
//   data-palette / data-mode → a block in palettes.css; data-density, data-motion; --font-ui, --font-serif, --fs, --ls, --dn.
import { useSyncExternalStore } from 'react';
import { DEFAULT_DOC_FONT, DEFAULT_UI_FONT, canvasMeasure, fontStack, isFontInstalled, type DocFontId, type FontChoice, type UiFontId } from './fonts.ts';
import { loadBundled } from './fontLoaders.ts';

export type Palette = 'tokyonight' | 'kanagawa' | 'catppuccin';
export type ModePref = 'system' | 'light' | 'dark';
export type TextSize = 90 | 100 | 110 | 120;
export type LineSpacing = 'tight' | 'normal' | 'relaxed';
export type Density = 'grid' | 'compact' | 'comfortable';
export type MotionPref = 'system' | 'reduce' | 'full';
export interface Appearance {
  palette: Palette; mode: ModePref;
  uiFont: FontChoice<UiFontId>; docFont: FontChoice<DocFontId>;
  textSize: TextSize; lineSpacing: LineSpacing; density: Density; motion: MotionPref;
}

export const PALETTES: { id: Palette; label: string; dark: string; light: string }[] = [
  { id: 'tokyonight', label: 'Tokyo Night', dark: 'Night', light: 'Day' },
  { id: 'kanagawa', label: 'Kanagawa', dark: 'Wave', light: 'Lotus' },
  { id: 'catppuccin', label: 'Catppuccin', dark: 'Mocha', light: 'Latte' },
];
export const MODES: { id: ModePref; label: string }[] = [
  { id: 'system', label: 'System' }, { id: 'light', label: 'Light' }, { id: 'dark', label: 'Dark' },
];
export const TEXT_SIZES: { id: TextSize; label: string }[] = [
  { id: 90, label: 'Small' }, { id: 100, label: 'Default' }, { id: 110, label: 'Large' }, { id: 120, label: 'Larger' },
];
export const LINE_SPACINGS: { id: LineSpacing; label: string; factor: number }[] = [
  { id: 'tight', label: 'Tight', factor: 0.9 }, { id: 'normal', label: 'Default', factor: 1 }, { id: 'relaxed', label: 'Relaxed', factor: 1.15 },
];
export const DENSITIES: { id: Density; label: string; factor: number }[] = [
  // Grid: the strict character grid (tokens.css :root[data-density="grid"]); its spacing is set there, so the factor is 1.
  { id: 'grid', label: 'Grid', factor: 1 }, { id: 'compact', label: 'Compact', factor: 0.75 }, { id: 'comfortable', label: 'Comfortable', factor: 1 },
];
export const MOTIONS: { id: MotionPref; label: string }[] = [
  { id: 'system', label: 'Follow the system' }, { id: 'reduce', label: 'Reduce motion' }, { id: 'full', label: 'Full motion' },
];

const KEY = 'al.appearance';
export const DEFAULT_APPEARANCE: Appearance = {
  palette: 'tokyonight', mode: 'system', uiFont: { kind: 'bundled', id: DEFAULT_UI_FONT }, docFont: { kind: 'bundled', id: DEFAULT_DOC_FONT },
  textSize: 100, lineSpacing: 'normal', density: 'grid', motion: 'system',
};
const media = typeof matchMedia === 'function' ? matchMedia('(prefers-color-scheme: dark)') : null;
const motionMedia = typeof matchMedia === 'function' ? matchMedia('(prefers-reduced-motion: reduce)') : null;

const isFont = (v: unknown): v is FontChoice<string> => !!v && typeof v === 'object'
  && (((v as any).kind === 'bundled' && typeof (v as any).id === 'string') || ((v as any).kind === 'installed' && typeof (v as any).name === 'string'));

/** Accepts only known values; anything else keeps the default (the server validates the same lists). */
function normalize(v: Partial<Appearance> | null | undefined): Appearance {
  const pick = <T>(x: unknown, list: { id: T }[], d: T) => (list.some(o => o.id === x) ? x as T : d);
  return {
    palette: pick(v?.palette, PALETTES, DEFAULT_APPEARANCE.palette),
    mode: pick(v?.mode, MODES, DEFAULT_APPEARANCE.mode),
    uiFont: isFont(v?.uiFont) ? v!.uiFont as FontChoice<UiFontId> : DEFAULT_APPEARANCE.uiFont,
    docFont: isFont(v?.docFont) ? v!.docFont as FontChoice<DocFontId> : DEFAULT_APPEARANCE.docFont,
    textSize: pick(v?.textSize, TEXT_SIZES, DEFAULT_APPEARANCE.textSize),
    lineSpacing: pick(v?.lineSpacing, LINE_SPACINGS, DEFAULT_APPEARANCE.lineSpacing),
    density: pick(v?.density, DENSITIES, DEFAULT_APPEARANCE.density),
    motion: pick(v?.motion, MOTIONS, DEFAULT_APPEARANCE.motion),
  };
}

function readLocal(): Appearance {
  try { return normalize(JSON.parse(localStorage.getItem(KEY) ?? 'null')); } catch { return DEFAULT_APPEARANCE; }
}
function writeLocal() {
  try { localStorage.setItem(KEY, JSON.stringify(current)); } catch { /* storage unavailable: the server copy still holds the choice */ }
}

let current = readLocal();
/** Installed fonts that passed / failed the explicit check, by name (checked once per name per page load). */
const installedCheck = new Map<string, boolean>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(l => l());

export function installedFontOk(name: string): boolean {
  if (!installedCheck.has(name)) installedCheck.set(name, typeof document === 'undefined' ? false : isFontInstalled(name, canvasMeasure));
  return installedCheck.get(name)!;
}

/** The mode actually shown: the stored choice, or the system setting when following it. */
export function resolvedMode(a: Appearance = current): 'light' | 'dark' {
  return a.mode === 'system' ? (media?.matches === false ? 'light' : 'dark') : a.mode;
}
/** Whether motion is reduced: the explicit choice, or the OS setting when following it. */
export function reducedMotion(a: Appearance = current): boolean {
  return a.motion === 'reduce' || (a.motion === 'system' && motionMedia?.matches === true);
}
/** For scrollIntoView: smooth only when motion is not reduced. */
export function scrollMotion(): ScrollBehavior { return reducedMotion() ? 'auto' : 'smooth'; }

function apply() {
  const root = document.documentElement;
  root.dataset.palette = current.palette;
  root.dataset.mode = resolvedMode();
  root.dataset.motion = reducedMotion() ? 'reduce' : 'full';
  root.dataset.density = current.density;
  const ui = current.uiFont, doc = current.docFont;
  if (ui.kind === 'bundled') void loadBundled(ui.id).catch(() => {});
  if (doc.kind === 'bundled') void loadBundled(doc.id).catch(() => {});
  root.style.setProperty('--font-ui', fontStack('ui', ui, ui.kind === 'installed' ? installedFontOk(ui.name) : true));
  root.style.setProperty('--font-serif', fontStack('doc', doc, doc.kind === 'installed' ? installedFontOk(doc.name) : true));
  root.style.setProperty('--fs', String(current.textSize / 100));
  root.style.setProperty('--ls', String(LINE_SPACINGS.find(l => l.id === current.lineSpacing)!.factor));
  root.style.setProperty('--dn', String(DENSITIES.find(d => d.id === current.density)!.factor));
}

// ---------------------------------------------------------------------------------------- saving to the server

type Saver = (patch: Partial<Appearance>) => Promise<unknown>;
let saver: Saver | null = null;
let onSaveError: (e: Error) => void = () => {};
let pending: Partial<Appearance> = {};
let timer: ReturnType<typeof setTimeout> | undefined;
/** Wires the server save (set once by the store, which owns the API client and toasts). */
export function connectAppearanceSaver(save: Saver, onError: (e: Error) => void) { saver = save; onSaveError = onError; }

function scheduleSave(patch: Partial<Appearance>) {
  pending = { ...pending, ...patch };
  clearTimeout(timer);
  timer = setTimeout(() => {
    const p = pending; pending = {};
    if (saver) void saver(p).catch(e => onSaveError(e as Error));
  }, 250);
}

/** The owner changes the appearance: applied at once, mirrored locally, saved on the server. */
export function setAppearance(next: Partial<Appearance>) {
  current = normalize({ ...current, ...next });
  writeLocal();
  apply();
  notify();
  scheduleSave(next);
}

/** The server's saved appearance (on load, or after another window changed it). Not saved back. */
export function receiveAppearance(server: Partial<Appearance>) {
  if (Object.keys(pending).length) return; // the owner's own unsaved change wins; its save follows
  const next = normalize(server);
  if (JSON.stringify(next) === JSON.stringify(current)) return;
  current = next;
  writeLocal();
  apply();
  notify();
}

/** Re-runs the installed-font check for a name (after the owner installs it) and re-applies. */
export function recheckInstalledFont(name: string): boolean {
  installedCheck.delete(name);
  const ok = installedFontOk(name);
  apply();
  notify();
  return ok;
}

/** Applies the stored appearance and follows system changes. Call once, before the first render. */
export function initAppearance() {
  apply();
  const follow = () => { apply(); notify(); };
  media?.addEventListener('change', () => { if (current.mode === 'system') follow(); });
  motionMedia?.addEventListener('change', () => { if (current.motion === 'system') follow(); });
}

export function useAppearance(): Appearance {
  return useSyncExternalStore(cb => { listeners.add(cb); return () => listeners.delete(cb); }, () => current);
}
