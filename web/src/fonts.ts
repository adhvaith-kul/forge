// Fonts (Settings → Appearance). The bundled sets come from @fontsource packages (open licences, see NOTICE) and are
// loaded only when chosen; nothing is fetched from the network. An installed font is used only after an explicit
// check that the Mac actually has it; otherwise the default font stays (no "similar" font is ever substituted).

export type UiFontId = 'jetbrains-mono' | 'ibm-plex-mono' | 'iosevka' | 'fira-code' | 'geist-mono' | 'commit-mono';
export type DocFontId = 'ibm-plex-serif' | 'source-serif-4' | 'literata' | 'newsreader';
export type FontChoice<Id extends string> = { kind: 'bundled'; id: Id } | { kind: 'installed'; name: string };

interface FontDef<Id extends string> { id: Id; label: string; family: string; note?: string; load: () => Promise<unknown> }

// The weights the design uses: interface 400 / 400 italic / 700; documents 400 / 400 italic / 600.
// JetBrains Mono and IBM Plex Serif are imported statically in main.tsx (the defaults paint without waiting).
export const UI_FONTS: FontDef<UiFontId>[] = [
  { id: 'jetbrains-mono', label: 'JetBrains Mono', family: 'JetBrains Mono', note: 'default', load: async () => {} },
  { id: 'ibm-plex-mono', label: 'IBM Plex Mono', family: 'IBM Plex Mono', load: () => Promise.all([
    import('@fontsource/ibm-plex-mono/latin-400.css'), import('@fontsource/ibm-plex-mono/latin-400-italic.css'), import('@fontsource/ibm-plex-mono/latin-700.css')]) },
  { id: 'iosevka', label: 'Iosevka', family: 'Iosevka', note: 'narrow', load: () => Promise.all([
    import('@fontsource/iosevka/latin-400.css'), import('@fontsource/iosevka/latin-400-italic.css'), import('@fontsource/iosevka/latin-700.css')]) },
  { id: 'fira-code', label: 'Fira Code', family: 'Fira Code', note: 'no italic', load: () => Promise.all([
    import('@fontsource/fira-code/latin-400.css'), import('@fontsource/fira-code/latin-700.css')]) },
  { id: 'geist-mono', label: 'Geist Mono', family: 'Geist Mono', load: () => Promise.all([
    import('@fontsource/geist-mono/latin-400.css'), import('@fontsource/geist-mono/latin-400-italic.css'), import('@fontsource/geist-mono/latin-700.css')]) },
  { id: 'commit-mono', label: 'Commit Mono', family: 'Commit Mono', load: () => Promise.all([
    import('@fontsource/commit-mono/latin-400.css'), import('@fontsource/commit-mono/latin-400-italic.css'), import('@fontsource/commit-mono/latin-700.css')]) },
];

export const DOC_FONTS: FontDef<DocFontId>[] = [
  { id: 'ibm-plex-serif', label: 'IBM Plex Serif', family: 'IBM Plex Serif', note: 'default', load: async () => {} },
  { id: 'source-serif-4', label: 'Source Serif', family: 'Source Serif 4', load: () => Promise.all([
    import('@fontsource/source-serif-4/latin-400.css'), import('@fontsource/source-serif-4/latin-400-italic.css'), import('@fontsource/source-serif-4/latin-600.css')]) },
  { id: 'literata', label: 'Literata', family: 'Literata', load: () => Promise.all([
    import('@fontsource/literata/latin-400.css'), import('@fontsource/literata/latin-400-italic.css'), import('@fontsource/literata/latin-600.css')]) },
  { id: 'newsreader', label: 'Newsreader', family: 'Newsreader', load: () => Promise.all([
    import('@fontsource/newsreader/latin-400.css'), import('@fontsource/newsreader/latin-400-italic.css'), import('@fontsource/newsreader/latin-600.css')]) },
];

export const DEFAULT_UI_FONT: UiFontId = 'jetbrains-mono';
export const DEFAULT_DOC_FONT: DocFontId = 'ibm-plex-serif';
/** Same rule as the server: a family name of letters, digits, spaces, dots, hyphens and underscores (no quotes). */
export const INSTALLED_FONT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

// Fallbacks after the chosen family: the system mono / serif stacks the design already used.
const UI_FALLBACK = 'ui-monospace, "SF Mono", Menlo, monospace';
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

/** Loads a bundled font's files (lazily, once). */
const loaded = new Map<string, Promise<unknown>>();
export function loadBundled(kind: 'ui' | 'doc', id: string): Promise<unknown> {
  const def = (kind === 'ui' ? UI_FONTS : DOC_FONTS).find(f => f.id === id);
  if (!def) return Promise.resolve();
  const key = `${kind}:${id}`;
  if (!loaded.has(key)) loaded.set(key, def.load().catch(e => { loaded.delete(key); throw e; }));
  return loaded.get(key)!;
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
