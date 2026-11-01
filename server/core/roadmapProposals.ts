// A single writer for the roadmap (docs/ARCHITECTURE.md §6.8b). In a room, only the room's lead (writer.ts roomWriter,
// the same writer as the room's document) changes the roadmap with the roadmap tools; everyone else proposes one roadmap
// tool call — the tool's name and its arguments, exactly as that tool takes them — with roadmap_propose. The lead decides
// with roadmap_accept_proposal (the call then runs as the lead's, credited to the proposer) or roadmap_reject_proposal
// (a reason); the owner can do either through the API. Nothing is applied automatically, and nothing is read from text:
// a proposal is the structured call itself.
import { json, newId, nowIso, type Db } from '../db/index.ts';
import type { Store, Participant } from './store.ts';
import { roomWriter, isWriter } from './writer.ts';
import type { Actor } from './roadmap.ts';

/** The roadmap tools that change the roadmap: only the writer calls them; everyone else proposes one of them. */
export const ROADMAP_WRITE_TOOLS = ['roadmap_add_item', 'roadmap_update_item', 'roadmap_move_item', 'roadmap_set_status', 'roadmap_link', 'roadmap_delete_item'] as const;
export type RoadmapWriteTool = typeof ROADMAP_WRITE_TOOLS[number];
export const isRoadmapWriteTool = (name: string): name is RoadmapWriteTool => (ROADMAP_WRITE_TOOLS as readonly string[]).includes(name);

export type RoadmapProposalStatus = 'pending' | 'accepted' | 'rejected';
export interface RoadmapProposal {
  id: string; projectId: string; groupId: string; discussionId: string; participantId: string; runId: string | null;
  tool: RoadmapWriteTool; args: Record<string, unknown>; rationale: string; status: RoadmapProposalStatus;
  /** The lead who decided (participant id); null = the owner (or not decided yet). */
  resolvedBy: string | null; resolutionNote: string; result: string | null; createdAt: string; resolvedAt: string | null;
}

export class RoadmapProposalError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

type Row = Record<string, any>;
const map = (r: Row): RoadmapProposal => ({
  id: r.id, projectId: r.project_id, groupId: r.group_id, discussionId: r.discussion_id, participantId: r.participant_id, runId: r.run_id ?? null,
  tool: r.tool, args: json<Record<string, unknown>>(r.args, {}), rationale: r.rationale, status: r.status, resolvedBy: r.resolved_by ?? null,
  resolutionNote: r.resolution_note ?? '', result: r.result ?? null, createdAt: r.created_at, resolvedAt: r.resolved_at ?? null,
});

export class RoadmapProposals {
  private db: Db;
  constructor(db: Db) { this.db = db; }

  get(id: string): RoadmapProposal | undefined {
    const r = this.db.prepare('SELECT * FROM roadmap_proposals WHERE id=?').get(id) as Row | undefined;
    return r ? map(r) : undefined;
  }
  /** A room's proposals, oldest first; with `status`, only those. */
  forGroup(groupId: string, status?: RoadmapProposalStatus): RoadmapProposal[] {
    return (this.db.prepare(`SELECT * FROM roadmap_proposals WHERE group_id=? ${status ? 'AND status=?' : ''} ORDER BY created_at, rowid`)
      .all(...(status ? [groupId, status] : [groupId])) as Row[]).map(map);
  }
  /** A project's proposals, oldest first; with `status`, only those. */
  forProject(projectId: string, status?: RoadmapProposalStatus): RoadmapProposal[] {
    return (this.db.prepare(`SELECT * FROM roadmap_proposals WHERE project_id=? ${status ? 'AND status=?' : ''} ORDER BY created_at, rowid`)
      .all(...(status ? [projectId, status] : [projectId])) as Row[]).map(map);
  }
  /** A participant's most recent proposals, newest first. */
  by(participantId: string, limit: number): RoadmapProposal[] {
    return (this.db.prepare('SELECT * FROM roadmap_proposals WHERE participant_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(participantId, limit) as Row[]).map(map);
  }
  create(i: Pick<RoadmapProposal, 'projectId' | 'groupId' | 'discussionId' | 'participantId' | 'runId' | 'tool' | 'args' | 'rationale'>): RoadmapProposal {
    const id = newId('rmp_');
    this.db.prepare(`INSERT INTO roadmap_proposals (id, project_id, group_id, discussion_id, participant_id, run_id, tool, args, rationale, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, i.projectId, i.groupId, i.discussionId, i.participantId, i.runId, i.tool, JSON.stringify(i.args), i.rationale, nowIso());
    return this.get(id)!;
  }
  resolve(id: string, r: { status: 'accepted' | 'rejected'; by: string | null; note: string; result: string | null }) {
    this.db.prepare(`UPDATE roadmap_proposals SET status=?, resolved_by=?, resolution_note=?, result=?, resolved_at=? WHERE id=? AND status='pending'`)
      .run(r.status, r.by, r.note, r.result, nowIso(), id);
  }
}

/** Runs one roadmap write tool's call as `actor` (roadmapTools.ts); throws RoadmapError when the roadmap refuses it. */
export type RoadmapApply = (tool: RoadmapWriteTool, args: Record<string, unknown>, projectId: string, actor: Actor) => string;

const who = (p: Participant | undefined) => (p ? `${p.name} (@${p.handle})` : 'an agent');

/** The refusal a non-writer gets from a roadmap write tool. */
export function notRoadmapWriterMessage(store: Store, groupId: string, tool: string): string {
  const w = roomWriter(store, groupId);
  const how = `Use roadmap_propose with tool "${tool}", the same arguments and a rationale`;
  if (!w.writer) return `Refused: ${w.reason.replace('its document has no writer', 'its roadmap has no writer')} ${how}; the owner decides.`;
  return `Refused: only the room's lead changes the roadmap here. ${who(w.writer)}, the lead of the ${w.group.name} room, is its only roadmap writer. ${how}; ${w.writer.name} will accept or reject it.`;
}

/** The refusal anyone but the room's lead gets from roadmap_accept_proposal / roadmap_reject_proposal. */
export function notDeciderMessage(store: Store, groupId: string): string {
  const w = roomWriter(store, groupId);
  return w.writer
    ? `Refused: only ${who(w.writer)}, the lead of the ${w.group.name} room, decides on its roadmap proposals (or the owner).`
    : 'Refused: this room has no lead, so only the owner decides on its roadmap proposals.';
}

export interface DecideDeps { store: Store; proposals: RoadmapProposals; apply: RoadmapApply }

/**
 * Accept a pending proposal: run its call as the decider (the lead's run, or the owner) with the proposer credited in the
 * reason. A call the roadmap refuses (e.g. the item is no longer editable) leaves the proposal pending and throws, so the
 * decider sees why and can reject it.
 */
export function acceptRoadmapProposal(deps: DecideDeps, id: string, by: { participantId: string; discussionId: string; runId: string } | null): { proposal: RoadmapProposal; result: string } {
  const p = deps.proposals.get(id);
  if (!p) throw new RoadmapProposalError('Roadmap proposal not found.', 404);
  if (p.status !== 'pending') throw new RoadmapProposalError(`Roadmap proposal ${p.id} is already ${p.status}.`, 409);
  const proposer = deps.store.participant(p.participantId);
  const reason = `${String(p.args.reason ?? p.rationale ?? '').trim() || 'Proposed change'} (proposed by ${proposer?.name ?? 'an agent'}, ${p.id})`;
  const actor: Actor = by ? { kind: 'model', ...by } : { kind: 'owner' };
  const result = deps.apply(p.tool, { ...p.args, reason }, p.projectId, actor);
  deps.proposals.resolve(p.id, { status: 'accepted', by: by?.participantId ?? null, note: '', result });
  return { proposal: deps.proposals.get(p.id)!, result };
}

/** Reject a pending proposal with a reason (required from the lead; optional from the owner). */
export function rejectRoadmapProposal(deps: DecideDeps, id: string, by: string | null, reason: string): RoadmapProposal {
  const p = deps.proposals.get(id);
  if (!p) throw new RoadmapProposalError('Roadmap proposal not found.', 404);
  if (p.status !== 'pending') throw new RoadmapProposalError(`Roadmap proposal ${p.id} is already ${p.status}.`, 409);
  deps.proposals.resolve(p.id, { status: 'rejected', by, note: reason, result: null });
  return deps.proposals.get(p.id)!;
}

/** Whether `participantId` may decide this proposal: the writer (lead) of the room it was made in. */
export function mayDecide(store: Store, p: RoadmapProposal, participantId: string) {
  return isWriter(roomWriter(store, p.groupId), participantId);
}

const PENDING_SHOWN = 15;
const OWN_SHOWN = 5;
const untrusted = (kind: string, body: string) => `<untrusted kind="${kind}">\n${body.replace(/<\/untrusted/gi, '&lt;/untrusted')}\n</untrusted>`;
/** A proposal's call as one line: tool + its arguments as JSON (cut at 1,500 characters). */
const callLine = (p: RoadmapProposal) => {
  const a = JSON.stringify(p.args);
  return `${p.tool} ${a.length > 1500 ? `${a.slice(0, 1500)}…(cut)` : a}`;
};

/**
 * The roadmap part of a participant's turn note: who writes the roadmap in this room; for the writer, the room's pending
 * roadmap proposals (oldest first) to decide; for anyone who proposed, their own recent proposals' statuses.
 */
export function roadmapTurnNote(store: Store, proposals: RoadmapProposals, groupId: string, participantId: string): string {
  const out: string[] = [];
  const w = roomWriter(store, groupId);
  if (isWriter(w, participantId)) {
    out.push('Roadmap: you are its writer in this room — change it with the roadmap tools, and decide on the others\' roadmap proposals.');
    const pending = proposals.forGroup(groupId, 'pending');
    if (pending.length) {
      const items = pending.slice(0, PENDING_SHOWN).map(p => [
        `### Roadmap proposal ${p.id} from ${who(store.participant(p.participantId))}`,
        `Call: ${callLine(p)}`,
        `Rationale: ${p.rationale || '(none given)'}`,
      ].join('\n'));
      const more = pending.length > PENDING_SHOWN ? `\n(${pending.length - PENDING_SHOWN} more pending; they are listed once you decide these.)` : '';
      out.push(`Pending roadmap proposals (oldest first). Decide each one: roadmap_accept_proposal (runs the call as yours, credited to the proposer) or roadmap_reject_proposal with a reason. Nothing is applied automatically.\n${untrusted('roadmap-proposals', items.join('\n\n'))}${more}`);
    }
  } else {
    out.push(w.writer
      ? `Roadmap: its writer in this room is ${who(w.writer)}; you do not change it. To change it, call roadmap_propose with the roadmap tool and its arguments.`
      : `Roadmap: this room has no lead, so the roadmap has no writer here. Propose changes with roadmap_propose; the owner decides.`);
  }
  const own = proposals.by(participantId, OWN_SHOWN);
  if (own.length) {
    const lines = own.map(p => {
      const by = p.resolvedBy ? store.participant(p.resolvedBy)?.name ?? 'the lead' : 'the owner';
      const outcome = p.status === 'pending' ? 'pending (the lead has not decided yet)'
        : p.status === 'accepted' ? `accepted by ${by}${p.result ? ` — ${p.result}` : ''}` : `rejected by ${by}${p.resolutionNote ? ` — reason: ${p.resolutionNote}` : ''}`;
      return `- ${p.id} (${p.tool}): ${outcome}`;
    });
    out.push(`Your most recent roadmap proposals:\n${untrusted('roadmap-proposal-statuses', lines.join('\n'))}`);
  }
  return out.join('\n\n');
}
