// The page header's status chip for each room's output while it is closed (decision 2; ui/ChatLayout.tsx OutputChip):
// the output's name and its state, from explicit fields only (version numbers, screen states, the server's Plan counts).
// A dot marks what waits for the owner (amber) or what is approved (green); a neutral fact has none (G13).
/** The tone of a status chip's dot: amber waits for you, green is approved; none for a neutral fact. */
export type ChipTone = 'draft' | 'approved' | null;

export interface Chip { text: string; tone: ChipTone; tip?: string }
/** A document's version numbers as the document list gives them (no head number: nothing written yet). */
export interface DocNumbers { headNumber?: number; approvedNumber?: number | null }

/** Define: "Spec v4 · Draft ●" (amber) until the latest version is approved, then "Spec v4 · Approved ●" (green). */
export function specChip(doc: DocNumbers | null): Chip {
  if (!doc?.headNumber) return { text: 'Spec · none yet', tone: null, tip: 'The PM drafts the spec once you describe the product' };
  if (doc.approvedNumber === doc.headNumber) return { text: `Spec v${doc.headNumber} · Approved`, tone: 'approved' };
  return { text: `Spec v${doc.headNumber} · Draft`, tone: 'draft',
    tip: doc.approvedNumber ? `Version ${doc.approvedNumber} is approved; v${doc.headNumber} has changes since` : 'Not approved yet' };
}

/**
 * Design: the document's version, then what waits: "Design v2 · 3 screens to approve ●", "Design v3 · Draft ●" (the
 * document changed, every screen approved), or "Design v2 · Approved ●".
 */
export function designChip(doc: DocNumbers | null, screens: readonly { state: 'approved' | 'changed' | 'new' }[]): Chip {
  if (!doc?.headNumber) return { text: 'Design · none yet', tone: null, tip: 'The Designer creates the design document when work begins' };
  const waiting = screens.filter(s => s.state !== 'approved').length;
  if (waiting) return { text: `Design v${doc.headNumber} · ${waiting} screen${waiting === 1 ? '' : 's'} to approve`, tone: 'draft' };
  if (doc.approvedNumber !== doc.headNumber) return { text: `Design v${doc.headNumber} · Draft`, tone: 'draft' };
  return { text: `Design v${doc.headNumber} · Approved`, tone: 'approved' };
}

/**
 * Plan: the view the output opens on. Roadmap: "Roadmap · 1 blocked ●" (amber: steps Build stopped on wait for you,
 * docs/ORCHESTRATOR.md §2.2a), else "Roadmap · 2 to mark Ready" (the server's toMarkReady count; neutral like the
 * sidebar's fact, G13), else "Roadmap"; Technical design: its version and state like the spec's.
 */
export function planChip(view: 'roadmap' | 'tech', toMarkReady: number, tech: DocNumbers | null, blocked = 0): Chip {
  if (view === 'tech') {
    if (!tech?.headNumber) return { text: 'Technical design · none yet', tone: null };
    return tech.approvedNumber === tech.headNumber ? { text: `Technical design v${tech.headNumber} · Approved`, tone: 'approved' }
      : { text: `Technical design v${tech.headNumber} · Draft`, tone: 'draft' };
  }
  if (blocked) return { text: `Roadmap · ${blocked} blocked`, tone: 'draft', tip: `Build stopped on ${blocked === 1 ? 'a step' : `${blocked} steps`}; ${blocked === 1 ? 'it waits' : 'they wait'} for your answer` };
  return toMarkReady ? { text: `Roadmap · ${toMarkReady} to mark Ready`, tone: null, tip: 'Steps whose every gate passes' } : { text: 'Roadmap', tone: null };
}
