// Agents' roadmap proposals (docs/ARCHITECTURE.md §6.8b; server/core/roadmapProposals.ts): a member who is not its room's
// lead proposes one roadmap write call — the tool's name and its arguments. Plan lists the pending ones with one readable
// line each, written here from the tool and its arguments by an explicit rule per tool (never from the rationale's text).
import type { RoadmapLevel, RoadmapStatus } from './types.ts';

export const ROADMAP_WRITE_TOOLS = ['roadmap_add_item', 'roadmap_update_item', 'roadmap_move_item', 'roadmap_set_status', 'roadmap_link', 'roadmap_delete_item'] as const;
export type RoadmapWriteTool = typeof ROADMAP_WRITE_TOOLS[number];

export interface RoadmapProposal {
  id: string; projectId: string; groupId: string; discussionId: string; participantId: string; runId: string | null;
  tool: RoadmapWriteTool; args: Record<string, unknown>; rationale: string; status: 'pending' | 'accepted' | 'rejected';
  resolvedBy: string | null; resolutionNote: string; result: string | null; createdAt: string; resolvedAt: string | null;
}

/** How the line names the things a call refers to: an item's title, a document's title (undefined: not found). */
export interface ProposalNames { item: (id: string) => string | undefined; doc: (id: string) => string | undefined }

const LEVEL: Record<RoadmapLevel, string> = { phase: 'phase', feature: 'feature', subfeature: 'subfeature', step: 'step' };
const STATUS: Partial<Record<RoadmapStatus, string>> = { planned: 'Planned', specified: 'Specified', designed: 'Designed' };
const LINK_KIND: Record<string, string> = { spec: 'the spec', design: 'the design', tech: 'the technical design', knowledge: 'knowledge', message: 'a message' };
/** The fields roadmap_update_item can change, in its schema's order, with how the line names them. */
const UPDATE_FIELDS: [key: string, name: string][] = [
  ['summary', 'summary'], ['acceptance', 'acceptance criteria'], ['depends_on', 'dependencies'],
];

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
const q = (t: string) => `‘${t}’`;

/** One readable line for a proposed call, e.g. "Add step ‘X’ under ‘Y’", "Move ‘X’ to the top", "Set ‘X’ to Specified". */
export function proposalLine(p: Pick<RoadmapProposal, 'tool' | 'args'>, names: ProposalNames): string {
  const a = p.args;
  const item = (key: string) => { const id = str(a[key]); return id ? q(names.item(id) ?? id) : 'an item'; };
  switch (p.tool) {
    case 'roadmap_add_item': {
      const level = LEVEL[str(a.level) as RoadmapLevel] ?? 'item';
      const parent = str(a.parent_id);
      return `Add ${level} ${q(str(a.title) || 'untitled')}${parent ? ` under ${item('parent_id')}` : ''}`;
    }
    case 'roadmap_update_item': {
      const parts: string[] = [];
      if (str(a.title)) parts.push(`rename to ${q(str(a.title))}`);
      if (typeof a.has_ui === 'boolean') parts.push(a.has_ui ? 'mark as having a UI' : 'mark as having no UI');
      if (typeof a.needs_tech_design === 'boolean') parts.push(a.needs_tech_design ? 'mark as needing a technical design' : 'mark as not needing a technical design');
      const fields = UPDATE_FIELDS.filter(([k]) => a[k] !== undefined && a[k] !== null).map(([, n]) => n);
      if (fields.length) parts.push(`edit the ${fields.join(', ')}`);
      return `Edit ${item('item_id')}${parts.length ? `: ${parts.join('; ')}` : ''}`;
    }
    case 'roadmap_move_item': {
      const parent = str(a.new_parent_id), after = str(a.after_id);
      const where = [parent ? `under ${item('new_parent_id')}` : '', after === 'start' ? 'to the top' : after ? `after ${item('after_id')}` : 'to the end'];
      return `Move ${item('item_id')} ${where.filter(Boolean).join(', ')}`;
    }
    case 'roadmap_set_status':
      return `Set ${item('item_id')} to ${STATUS[str(a.status) as RoadmapStatus] ?? str(a.status)}`;
    case 'roadmap_link': {
      const type = str(a.type), ref = str(a.ref), section = str(a.section);
      const doc = type === 'spec' || type === 'design' || type === 'tech' ? names.doc(ref) : undefined;
      return `Link ${item('item_id')} to ${LINK_KIND[type] ?? type}${doc ? ` ${q(doc)}` : ''}${section ? ` › ${section}` : ''}`;
    }
    case 'roadmap_delete_item':
      return `Delete ${item('item_id')}`;
  }
  return p.tool;
}
