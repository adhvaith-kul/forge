// Fonts (Settings → Appearance). The bundled sets come from @fontsource packages (open licences, see NOTICE) and are
// loaded only when chosen; nothing is fetched from the network. An installed font is used only after an explicit
// check that the Mac actually has it; otherwise the default font stays (no "similar" font is ever substituted).

export type UiFontId = 'inter' | 'jetbrains-mono' | 'ibm-plex-mono' | 'iosevka' | 'fira-code' | 'geist-mono' | 'commit-mono';
export type DocFontId = 'ibm-plex-serif' | 'source-serif-4' | 'literata' | 'newsreader';
export type FontChoice<Id extends string> = { kind: 'bundled'; id: Id } | { kind: 'installed'; name: string };

interface FontDef<Id extends string> { id: Id; label: string; family: string; note?: string }

// The files for each font are loaded by fontLoaders.ts (web build only).
export const UI_FONTS: FontDef<UiFontId>[] = [
  { id: 'inter', label: 'Inter', family: 'Inter Variable', note: 'default' },
  { id: 'jetbrains-mono', label: 'JetBrains Mono', family: 'JetBrains Mono', note: 'monospace' },
  { id: 'ibm-plex-mono', label: 'IBM Plex Mono', family: 'IBM Plex Mono' },
  { id: 'iosevka', label: 'Iosevka', family: 'Iosevka', note: 'narrow' },
  { id: 'fira-code', label: 'Fira Code', family: 'Fira Code', note: 'no italic' },
  { id: 'geist-mono', label: 'Geist Mono', family: 'Geist Mono' },
  { id: 'commit-mono', label: 'Commit Mono', family: 'Commit Mono' },
];

export const DOC_FONTS: FontDef<DocFontId>[] = [
  { id: 'ibm-plex-serif', label: 'IBM Plex Serif', family: 'IBM Plex Serif', note: 'default' },
  { id: 'source-serif-4', label: 'Source Serif', family: 'Source Serif 4' },
  { id: 'literata', label: 'Literata', family: 'Literata' },
  { id: 'newsreader', label: 'Newsreader', family: 'Newsreader' },
];

export const DEFAULT_UI_FONT: UiFontId = 'inter';
export const DEFAULT_DOC_FONT: DocFontId = 'ibm-plex-serif';
/** Same rule as the server: a family name of letters, digits, spaces, dots, hyphens and underscores (no quotes). */
export const INSTALLED_FONT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

// Fallbacks after the chosen family: the system sans / serif stacks.
const UI_FALLBACK = '-apple-system, BlinkMacSystemFont, system-ui, sans-serif';
const DOC_FALLBACK = '"Iowan Old Style", Georgia, serif';

const familyOf = <Id extends string>(defs: FontDef<Id>[], id: Id, d: Id) => (defs.find(f => f.id === id) ?? defs.find(f => f.id === d)!).family;

/**
 * The CSS font-family for a choice. An installed font comes first, then the default bundled font: if the font is
 * missing at render time, the browser falls through to exactly the default, never to a guessed alternative.
 * `installedOk` is the result of `isFontInstalled`; a font that failed the check is left out entirely.
 */
export function fontStack(kind: 'ui' | 'doc', choice: FontChoice<string>, installedOk = true): string {
  const defs = (kind === 'ui' ? UI_FONTS : DOC_FONTS) as FontDef<string>[];
  const def = kind === 'ui' ? DEFAULT_UI_FONT : DEFAULT_DOC_FONT;
  const fallback = kind === 'ui' ? UI_FALLBACK : DOC_FALLBACK;
  const base = `"${familyOf(defs, def, def)}", ${fallback}`;
  if (choice.kind === 'bundled') return `"${familyOf(defs, choice.id, def)}", ${choice.id === def ? fallback : base}`;
  if (!installedOk || !INSTALLED_FONT_NAME.test(choice.name)) return base;
  return `"${choice.name}", ${base}`;
}

/** Measures the width of a sample string in a CSS font (e.g. `72px "Name", monospace`). */
export type Measure = (cssFont: string) => number;

const GENERIC = ['monospace', 'serif', 'sans-serif'] as const;
/**
 * Whether a font family is installed: the sample is measured in "<name>, <generic>" and in "<generic>" alone, for
 * three generic families. If every pair measures the same, the name resolved to nothing and the font is not
 * installed. (document.fonts.check() is not used: it reports true for any family that needs no download, including
 * families that do not exist.)
 */
export function isFontInstalled(name: string, measure: Measure): boolean {
  if (!INSTALLED_FONT_NAME.test(name)) return false;
  return GENERIC.some(g => measure(`72px "${name}", ${g}`) !== measure(`72px ${g}`));
}

const SAMPLE = 'mmmmmmmmmmlli1|WW@#0Oo — Aa Bb';
let canvas: HTMLCanvasElement | null = null;
/** The browser measurement for isFontInstalled (a canvas 2D context). */
export const canvasMeasure: Measure = cssFont => {
  canvas ??= document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return 0;
  ctx.font = cssFont;
  return ctx.measureText(SAMPLE).width;
};
