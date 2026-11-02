// A reply's footer row (docs/DESIGN.md → Message anatomy): everything the reply changed, on one wrapping row. Consecutive
// versions of the same document (by artifactId) — and of the same mockup screen (by document + screen) — merge into one
// range "v10 → v11" whose diff runs from before the first to the last. Pure — tested in test/message-footer.test.ts.

export interface DocEditRef { artifactId: string; versionId: string; number: number; title: string; created?: boolean; sections?: string[] }
export interface DocRange {
  artifactId: string; title: string; from: number; to: number;
  /** The first and last version this reply wrote: the diff runs from the first one's parent to the last one. */
  fromVersionId: string; toVersionId: string;
  /** The reply created the document (its first version). */
  created: boolean;
  /** The section paths the reply's versions changed, in first-touched order (undefined when none of them recorded any). */
  sections?: string[];
}

/** One entry per document, in the order the reply first touched it; versions merged into a from → to range. */
export function mergeDocEdits(edits: readonly DocEditRef[]): DocRange[] {
  const out: DocRange[] = [];
  const byDoc = new Map<string, DocRange>();
  for (const e of edits) {
    const r = byDoc.get(e.artifactId);
    if (!r) {
      const n: DocRange = { artifactId: e.artifactId, title: e.title, from: e.number, to: e.number, fromVersionId: e.versionId, toVersionId: e.versionId, created: !!e.created,
        ...(e.sections ? { sections: [...new Set(e.sections)] } : {}) };
      byDoc.set(e.artifactId, n);
      out.push(n);
      continue;
    }
    if (e.sections) r.sections = [...new Set([...(r.sections ?? []), ...e.sections])];
    if (e.number < r.from) { r.from = e.number; r.fromVersionId = e.versionId; }
    if (e.number > r.to) { r.to = e.number; r.toVersionId = e.versionId; r.title = e.title; }
    r.created ||= !!e.created;
  }
  return out;
}

/** "v3", or "v10 → v11" for a range. */
export const versionRange = (from: number, to: number) => (from === to ? `v${to}` : `v${from} → v${to}`);

export interface MockupEditRef { documentId: string; screen: string; title: string; version: number; created?: boolean }
export interface MockupRange { documentId: string; screen: string; title: string; from: number; to: number; created: boolean }

/** One entry per mockup screen (document + screen), versions merged into a range, in first-touched order. */
export function mergeMockupEdits(edits: readonly MockupEditRef[]): MockupRange[] {
  const out: MockupRange[] = [];
  const byScreen = new Map<string, MockupRange>();
  for (const e of edits) {
    const key = `${e.documentId}\u0000${e.screen}`;
    const r = byScreen.get(key);
    if (!r) { const n = { documentId: e.documentId, screen: e.screen, title: e.title, from: e.version, to: e.version, created: !!e.created }; byScreen.set(key, n); out.push(n); continue; }
    r.from = Math.min(r.from, e.version);
    if (e.version > r.to) { r.to = e.version; r.title = e.title; }
    r.created ||= !!e.created;
  }
  return out;
}

/** How many expanded replies are remembered (the oldest are forgotten first). */
export const EXPANDED_CAP = 500;
/** The remembered expanded replies after expanding (on) or collapsing one: most recent last, no duplicates, capped. */
export function setExpandedIn(list: readonly string[], id: string, on: boolean, cap = EXPANDED_CAP): string[] {
  const rest = list.filter(x => x !== id);
  return (on ? [...rest, id] : rest).slice(-cap);
}
