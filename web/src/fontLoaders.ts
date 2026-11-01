// The bundled fonts' files (web build only: Vite turns each CSS import into a lazily loaded chunk with its woff2 files).
// The weights the design uses: 400 / 400 italic / 700. Geist and Geist Mono (the defaults) are imported statically in
// main.tsx, so they paint without waiting.
const LOADERS: Record<string, () => Promise<unknown>> = {
  'inter': () => import('@fontsource-variable/inter/wght.css'),
  'jetbrains-mono': () => Promise.all([
    import('@fontsource/jetbrains-mono/latin-400.css'), import('@fontsource/jetbrains-mono/latin-400-italic.css'), import('@fontsource/jetbrains-mono/latin-700.css')]),
  'ibm-plex-mono': () => Promise.all([
    import('@fontsource/ibm-plex-mono/latin-400.css'), import('@fontsource/ibm-plex-mono/latin-400-italic.css'), import('@fontsource/ibm-plex-mono/latin-700.css')]),
  'iosevka': () => Promise.all([
    import('@fontsource/iosevka/latin-400.css'), import('@fontsource/iosevka/latin-400-italic.css'), import('@fontsource/iosevka/latin-700.css')]),
  'fira-code': () => Promise.all([
    import('@fontsource/fira-code/latin-400.css'), import('@fontsource/fira-code/latin-700.css')]),
  'geist-mono': () => Promise.all([
    import('@fontsource/geist-mono/latin-400.css'), import('@fontsource/geist-mono/latin-400-italic.css'), import('@fontsource/geist-mono/latin-700.css')]),
  'commit-mono': () => Promise.all([
    import('@fontsource/commit-mono/latin-400.css'), import('@fontsource/commit-mono/latin-400-italic.css'), import('@fontsource/commit-mono/latin-700.css')]),
};

const loaded = new Map<string, Promise<unknown>>();
/** Loads a bundled font's files (lazily, once). Unknown ids and the two defaults need nothing. */
export function loadBundled(id: string): Promise<unknown> {
  const load = LOADERS[id];
  if (!load) return Promise.resolve();
  if (!loaded.has(id)) loaded.set(id, load().catch(e => { loaded.delete(id); throw e; }));
  return loaded.get(id)!;
}
