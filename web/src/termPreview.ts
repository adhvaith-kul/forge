// Terminal-aesthetic proposal (docs/DESIGN-TERMINAL.md): dev-only preview of three directions.
// `?theme=a|b|c` selects one for this browser tab (kept in sessionStorage so in-app navigation keeps it);
// `?theme=off` clears it. Without either, the current UI is unchanged.
export type TermTheme = 'a' | 'b' | 'c';
const KEY = 'al.termPreview';

export function termTheme(): TermTheme | null {
  const q = new URLSearchParams(location.search).get('theme');
  try {
    if (q === 'off') { sessionStorage.removeItem(KEY); return null; }
    if (q === 'a' || q === 'b' || q === 'c') { sessionStorage.setItem(KEY, q); return q; }
    const kept = sessionStorage.getItem(KEY);
    return kept === 'a' || kept === 'b' || kept === 'c' ? kept : null;
  } catch {
    return q === 'a' || q === 'b' || q === 'c' ? q : null;
  }
}

/** Loads the shared terminal layer plus one direction's fonts and tokens, then marks <html>. */
export async function loadTermTheme(theme: TermTheme): Promise<void> {
  await import('./styles/term/term-base.css');
  if (theme === 'a') {
    await Promise.all([
      import('@fontsource/jetbrains-mono/latin-400.css'), import('@fontsource/jetbrains-mono/latin-700.css'),
      import('@fontsource/jetbrains-mono/latin-400-italic.css'), import('./styles/term/term-a.css'),
    ]);
  } else if (theme === 'b') {
    await Promise.all([
      import('@fontsource/ibm-plex-mono/latin-600.css'), import('@fontsource/ibm-plex-mono/latin-400-italic.css'),
      import('./styles/term/term-b.css'),
    ]);
  } else {
    await Promise.all([
      import('@fontsource/courier-prime/latin-400.css'), import('@fontsource/courier-prime/latin-700.css'),
      import('@fontsource/courier-prime/latin-400-italic.css'), import('./styles/term/term-c.css'),
    ]);
  }
  document.documentElement.dataset.term = theme;
}
