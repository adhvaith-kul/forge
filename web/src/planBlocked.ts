// Plan's blocked steps (docs/DESIGN.md → Plan; docs/ORCHESTRATOR.md §2.2a): Build stopped and the step waits for the
// owner. Everything here reads the item's explicit `blocked` marker and the Inbox's explicit question ids; no text is parsed.
import type { BlockReason, BlockResolution, InboxItem, RoadmapBlocked, RoadmapNode } from './types.ts';

/** Why Build stopped, one fixed phrase per reason (the row's tooltip and the details' first line). */
export const BLOCK_REASON_LABEL: Record<BlockReason, string> = {
  escalated: 'The CTO escalated its ticket',
  attempts_failed: 'Its ticket failed twice',
  cancelled: 'Its ticket was cancelled',
  spec_issue: 'The CTO raised an issue with its documents',
};
const TARGET_NOUN = { spec: 'spec', design: 'design', tech: 'technical design' } as const;

/** The reason as a sentence; a spec issue names the document kind it is about. */
export function blockReasonText(b: RoadmapBlocked): string {
  if (b.reason === 'spec_issue' && b.target) return `The CTO raised an issue with its ${TARGET_NOUN[b.target]}`;
  return BLOCK_REASON_LABEL[b.reason];
}

/** The row marker's tooltip: the reason, then what clears it. */
export function blockedTip(b: RoadmapBlocked): string {
  return `Blocked: ${blockReasonText(b)}. Waits for you: ${blockQuestionIds(b).length ? 'answer its question in its details or the Inbox' : 'choose how to go on in its details'}.`;
}

/** The owner's options, in the order of a blocking question's (server/core/roadmap.ts BLOCK_OPTION_LABELS). */
export const BLOCK_OPTION_LABELS: Record<BlockResolution, string> = {
  clarify: 'Clarify the requirement', relax: 'Relax an acceptance criterion', change_approach: 'Change the approach', drop: 'Drop the item',
};
/** The room that owns each kind of document (a Clarify answer is posted there; server feedback.ts). */
export const TARGET_ROOM: Record<'spec' | 'design' | 'tech', string> = { spec: 'the Product room', design: 'the Design room', tech: 'the Engineering room' };

/** What each resolution needs and does (server/core/roadmap.ts BLOCK_TRANSITIONS.resolve), in words. */
export const BLOCK_NEEDS: Record<BlockResolution, (room: string) => string> = {
  clarify: room => `Needs your clarification (text). It goes to ${room} to update the document; the item goes back to Specified and its ticket is cancelled.`,
  relax: () => 'Needs the new acceptance criteria (edit the list). Work already done is kept: an approved output stays mergeable, rework in progress goes on, and a finished output is checked and reviewed again against them. With no output yet, the ticket is cancelled and the item is Ready.',
  change_approach: () => 'Nothing more. The CTO tries another way; an escalated ticket is cancelled, a running one goes on.',
  drop: () => 'Nothing more. The item is dropped and its ticket cancelled.',
};

/** Relax's criteria as sent: each row trimmed, empty rows dropped. */
export const cleanCriteria = (xs: string[]) => xs.map(x => x.trim()).filter(Boolean);

/** Every question linked to the block, the first one first (server blockQuestionIds). */
export function blockQuestionIds(b: RoadmapBlocked): string[] {
  const ids = b.questionIds ?? [];
  return b.questionId && !ids.includes(b.questionId) ? [b.questionId, ...ids] : ids;
}

/** The Inbox item of the block's first open question (by its explicit question id), or undefined. */
export function blockInboxItem(b: RoadmapBlocked, items: readonly InboxItem[] | undefined): InboxItem | undefined {
  const ids = blockQuestionIds(b);
  return items?.find(i => i.kind === 'cto_question' && ids.includes(i.questionId));
}

/** The steps (leaves) that carry a block marker, in tree order. */
export function blockedSteps(tree: readonly RoadmapNode[]): RoadmapNode[] {
  const out: RoadmapNode[] = [];
  const walk = (n: RoadmapNode) => { if (!n.children.length) { if (n.blocked) out.push(n); } else n.children.forEach(walk); };
  tree.forEach(walk);
  return out;
}

