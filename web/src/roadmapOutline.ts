// The roadmap outline in the sidebar (docs/DESIGN.md → Roadmap outline): phases, and the features of expanded phases.
// Explicit expansion rules, no guessing. Pure — tested in test/roadmap-outline.test.ts.
//   - A phase shows its features when the owner opened it, or when it is the current phase (the first phase that is
//     neither done nor dropped) and the owner has not closed it.
//   - Steps and subfeatures never appear in the outline; Plan shows the whole tree.
//   - A row is marked changed when it, or anything under it, has a change the owner has not seen.
import type { RoadmapNode, RoadmapStatus } from './types.ts';

export interface OutlinePrefs { open: string[]; closed: string[] }
export interface OutlineRow {
  id: string; level: 'phase' | 'feature'; title: string; status: RoadmapStatus; progress: { done: number; total: number };
  expandable: boolean; expanded: boolean; changed: boolean;
}

const finished = (s: RoadmapStatus) => s === 'done' || s === 'dropped';

/** The current phase: the first one in roadmap order that is neither done nor dropped. */
export function currentPhaseId(tree: readonly RoadmapNode[]): string | null {
  return tree.find(p => !finished(p.effectiveStatus))?.id ?? null;
}

export function isExpanded(phaseId: string, current: string | null, prefs: OutlinePrefs): boolean {
  if (prefs.open.includes(phaseId)) return true;
  return phaseId === current && !prefs.closed.includes(phaseId);
}

const touches = (n: RoadmapNode, changed: ReadonlySet<string>): boolean => changed.has(n.id) || n.children.some(c => touches(c, changed));

export function outlineRows(tree: readonly RoadmapNode[], prefs: OutlinePrefs, changed: ReadonlySet<string> = new Set()): OutlineRow[] {
  const current = currentPhaseId(tree);
  const rows: OutlineRow[] = [];
  for (const p of tree) {
    const features = p.children.filter(c => c.level === 'feature');
    const expanded = features.length > 0 && isExpanded(p.id, current, prefs);
    rows.push({ id: p.id, level: 'phase', title: p.title, status: p.effectiveStatus, progress: p.progress, expandable: features.length > 0, expanded, changed: touches(p, changed) });
    if (expanded) {
      for (const f of features) {
        rows.push({ id: f.id, level: 'feature', title: f.title, status: f.effectiveStatus, progress: f.progress, expandable: false, expanded: false, changed: touches(f, changed) });
      }
    }
  }
  return rows;
}

/** The owner toggled a phase: record the choice explicitly, so the default (current phase) never overrides it. */
export function togglePhase(prefs: OutlinePrefs, phaseId: string, expandedNow: boolean): OutlinePrefs {
  const open = prefs.open.filter(x => x !== phaseId);
  const closed = prefs.closed.filter(x => x !== phaseId);
  return expandedNow ? { open, closed: [...closed, phaseId] } : { open: [...open, phaseId], closed };
}
