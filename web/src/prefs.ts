// Saved preferences (localStorage, best effort): JSON under `al.<key>`, with the pre-rename `fo.<key>` read as a
// fallback so older preferences carry over. Its own module with no imports, so it is fully evaluated before any module
// that imports it runs: the store reads preferences while it initialises (the Plan and Design view choices, the
// sidebar), and a helper defined later in store.ts would still be in its temporal dead zone at that point (the read
// threw, the catch swallowed it, and every initial read returned its default).
const PREFIX = 'al.';
/** Prefix used before the rename to Assembly Line; read as a fallback so existing preferences carry over. */
const LEGACY_PREFIX = 'fo.';

export function readPref<T>(k: string, d: T): T {
  try {
    const v = localStorage.getItem(PREFIX + k) ?? localStorage.getItem(LEGACY_PREFIX + k);
    return v == null ? d : JSON.parse(v) as T;
  } catch { return d; }
}
export function writePref(k: string, v: unknown) { try { localStorage.setItem(PREFIX + k, JSON.stringify(v)); } catch { /* ignore */ } }
