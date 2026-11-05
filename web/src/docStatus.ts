// A document's status as one fact for its one-line header (docs/DESIGN.md → Documents): from the head and approved
// version numbers only. Pure — tested in test/doc-status.test.ts.

export interface DocStatus {
  kind: 'approved' | 'draft';
  /** "✓ Approved v11", "Draft v12" (the dot is drawn by Status). */
  text: string;
  /** The detail behind the one fact. */
  tip: string;
}

export function docStatus(head: number, approved: number | null | undefined): DocStatus {
  if (approved === head) return { kind: 'approved', text: `✓ Approved v${head}`, tip: `Version ${head} is approved` };
  if (!approved) return { kind: 'draft', text: `Draft v${head}`, tip: 'Not approved yet. Approve a version to track changes from it.' };
  return { kind: 'draft', text: `Draft v${head}`, tip: `Version ${approved} is approved; the latest draft has changes since then` };
}

/** Review's label in a folded document bar, where it carries the changed sections' count: "Review 3 changes". */
export function reviewLabel(changed: number): string {
  return changed > 0 ? `Review ${changed} change${changed === 1 ? '' : 's'}` : 'Review changes';
}
