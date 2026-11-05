// Project roadmap (docs/ORCHESTRATOR.md §2). Every change is an append-only event; permissions per actor are
// enforced here, never by prompt. Parents' statuses and progress are derived from leaves by fixed rules.
import { newId, nowIso, json, type Db, tx } from '../db/index.ts';

export const LEVELS = ['phase', 'feature', 'subfeature', 'step'] as const;
export type Level = typeof LEVELS[number];
export const STATUSES = ['planned', 'specified', 'designed', 'ready', 'in_progress', 'in_review', 'done', 'dropped'] as const;
export type Status = typeof STATUSES[number];

export type LinkType = 'spec' | 'design' | 'tech' | 'knowledge' | 'message' | 'ticket' | 'pr' | 'commit';
export interface Link { type: LinkType; ref: string; section?: string; version?: number; note?: string }

export interface Item {
  id: string; projectId: string; parentId: string | null; level: Level; title: string; summary: string; position: number;
  status: Status; acceptance: string[]; dependsOn: string[]; links: Link[]; createdBy: string; createdInDiscussion: string | null;
  /** Explicit: the item has a user interface, so it passes through Design (status `designed`) before Ready. */
  hasUi: boolean;
  /** Explicit: Ready needs an approved technical design (a `tech` link to a technical design document). */
  needsTechDesign: boolean;
  /** Explicit: Build cannot go on with this item until the owner resolves it (§2.2a). Null when not blocked. */
  blocked: Blocked | null;
  createdAt: string; updatedAt: string; deletedAt: string | null;
}

/**
 * Build → Define feedback (docs/ORCHESTRATOR.md §2.2a). A blocked item carries an explicit marker next to its status:
 * why Build stopped, since when, the ticket and the owner's Inbox question it belongs to. Set only by the orchestrator
 * (BLOCK_TRANSITIONS.block); cleared only by the owner's resolution (BLOCK_TRANSITIONS.resolve).
 */
export const BLOCK_REASONS = ['escalated', 'attempts_failed', 'cancelled', 'spec_issue'] as const;
export type BlockReason = typeof BLOCK_REASONS[number];
export interface Blocked {
  reason: BlockReason; since: string; ticketId: string | null;
  /** The first Inbox question about the block (null for a block without one, e.g. a cancelled ticket). */
  questionId: string | null;
  /**
   * Every Inbox question linked to this block, in order (the first one included): a later escalation of the item's ticket
   * while it is blocked adds its question here. Answering any one resolves the block; the others are closed as superseded.
   * Markers written before this field existed have only `questionId` (blockQuestionIds reads both).
   */
  questionIds?: string[];
  /** spec_issue: which linked document the issue is about (spec | design | tech); null for other reasons. */
  target?: 'spec' | 'design' | 'tech' | null;
  /** spec_issue: the linked document and section the issue is about. */
  documentId?: string | null; section?: string | null;
  /** spec_issue: the CTO's message in the room that owns the document. */
  messageId: string | null;
  /** The escalation reason or the issue text. */
  detail: string;
}
/** Every question linked to a block, the first one first (explicit fields only). */
export function blockQuestionIds(b: Blocked): string[] {
  const ids = b.questionIds ?? [];
  return b.questionId && !ids.includes(b.questionId) ? [b.questionId, ...ids] : ids;
}
export const BLOCK_RESOLUTIONS = ['clarify', 'relax', 'change_approach', 'drop'] as const;
export type BlockResolution = typeof BLOCK_RESOLUTIONS[number];
/** The owner's options, in this order, on every blocking Inbox question (the answer's option index picks the resolution). */
export const BLOCK_OPTION_LABELS: Record<BlockResolution, string> = {
  clarify: 'Clarify the requirement', relax: 'Relax an acceptance criterion', change_approach: 'Change the approach', drop: 'Drop the item',
};

/**
 * The one table of feedback transitions (§2.2a). `to: null` = the status does not change.
 *   block    who: the orchestrator. `from`: the statuses the item may have; `to`: where it goes.
 *   resolve  who: the owner. `to`: where it goes; `needs`: what the owner must give; `cancelTicket`: which open ticket of
 *            the item the app cancels ('any' open ticket; only an 'escalated' one — an escalated ticket cannot go on; or
 *            'without_output' — one Relax does not keep). `keep` (Relax, owner decisions 2026-11-01): an open ticket is kept
 *            by its phase (orchestrator/feedback.ts relaxKeep) and the item goes to `keep[how]` instead of `to`:
 *              recheck    a finished output (checking, reviewing, escalated, CTO revision) goes back through checks and
 *                         review against the new criteria (ticket event `recheck`);
 *              continue   a worker producing a later output (rework) goes on; its next output is reviewed against the new
 *                         criteria (reviewers read the item's criteria when the round starts). `null`: the ticket's own
 *                         status — In review once it has reached review, otherwise In progress;
 *              mergeable  an output approved by every reviewer and waiting to merge stays mergeable as it is (the
 *                         criteria only got looser): no recheck, its merge candidate is kept.
 */
export type RelaxKeep = 'recheck' | 'continue' | 'mergeable';
export const BLOCK_TRANSITIONS: {
  block: Record<BlockReason, { from: Status[]; to: Status | null }>;
  resolve: Record<BlockResolution, { to: Status | null; needs: ('text' | 'acceptance')[]; cancelTicket: 'any' | 'escalated' | 'without_output'; keep?: Record<RelaxKeep, Status | null> }>;
} = {
  block: {
    escalated:       { from: ['ready', 'in_progress', 'in_review'], to: 'ready' },
    attempts_failed: { from: ['ready', 'in_progress', 'in_review'], to: 'ready' },
    cancelled:       { from: ['in_progress', 'in_review'], to: 'ready' },
    spec_issue:      { from: ['ready', 'in_progress', 'in_review'], to: null },
  },
  resolve: {
    clarify:         { to: 'specified', needs: ['text'], cancelTicket: 'any' },
    // A kept ticket (see `keep` above) is not cancelled; anything else open is (the item is Ready for a new ticket).
    relax:           { to: 'ready', needs: ['acceptance'], cancelTicket: 'without_output', keep: { recheck: 'in_review', continue: null, mergeable: 'in_review' } },
    change_approach: { to: null, needs: [], cancelTicket: 'escalated' },
    drop:            { to: 'dropped', needs: [], cancelTicket: 'any' },
  },
};

/** The product stage an item is in (docs/ORCHESTRATOR.md §2.6), from its status and hasUi by a fixed table. */
export type Stage = 'define' | 'design' | 'plan' | 'build' | 'done' | 'dropped';
export function stageOf(i: { status: Status; hasUi: boolean }): Stage {
  switch (i.status) {
    case 'planned': return 'define';
    case 'specified': return i.hasUi ? 'design' : 'plan';
    case 'designed': return 'plan';
    case 'ready': case 'in_progress': case 'in_review': return 'build';
    case 'done': return 'done';
    case 'dropped': return 'dropped';
  }
}
/** Statuses before an item is approved for implementation; forward moves out of these pass the gates. */
const PRE_READY: Status[] = ['planned', 'specified', 'designed'];

export interface TreeNode extends Item {
  /** Own status for leaves; derived for parents (fixed rules in `derive`). */
  effectiveStatus: Status;
  /** Stage of the effective status (leaves: own; parents: derived status, hasUi of the parent itself). */
  stage: Stage;
  derived: boolean;
  progress: { done: number; total: number };
  children: TreeNode[];
}

export interface RoadmapEvent {
  seq: number; id: string; projectId: string; itemId: string; actor: string; action: string; before: unknown; after: unknown;
  reason: string; evidence: Record<string, unknown>; runId: string | null; discussionId: string | null;
  undoOf: string | null; undoneBy: string | null; at: string;
}

/** Who is acting. Models act through tools during a run; the owner through the API. */
export type Actor =
  | { kind: 'owner' }
  | { kind: 'model'; participantId: string; discussionId: string; runId: string }
  | { kind: 'orchestrator'; runId: string };

export class RoadmapError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

/**
 * Plan's readiness model (docs/DESIGN.md → Plan). Fixed rules over explicit fields; the same gate code as setStatus, so the
 * preview never disagrees with the refusal.
 *   Gates (the roadmap's columns): spec = acceptance criteria + a spec link + an approved spec; design (items with a UI) =
 *   a link to an approved design document; tech (items that need a technical design) = a link to an approved technical
 *   design. Each is pass, fail or na (not needed).
 *   Steps ("Path to Ready"): one line per requirement, each with the explicit action that fixes it.
 */
export type GateKey = 'spec' | 'design' | 'tech';
export type GateState = 'pass' | 'fail' | 'na';
export type StepKey = 'acceptance' | 'spec_link' | 'spec_approved' | 'design_link' | 'design_approved' | 'tech_link' | 'tech_approved';
/** The action that fixes a failing step. Approvals are the owner's; the rest the owner or an agent can do. */
export type StepFix = 'edit_acceptance' | 'link_spec' | 'approve_spec' | 'link_design' | 'approve_design' | 'link_tech' | 'approve_tech';
export interface ReadyStep {
  key: StepKey; gate: GateKey; label: string; passed: boolean;
  /** The step can't be checked until the one before it passes (e.g. "Spec approved" before a spec is linked). */
  pending: boolean;
  /** What is missing, in the gate's own words (only when failing). */
  missing?: string;
  fix: StepFix;
  /** Only the owner can do this step (an approval). */
  ownerOnly: boolean;
  /** The linked document the step is about (approvals), for "Review and approve". */
  documentId?: string;
}
/** Plan's views (fixed rules in Roadmap.readiness); "All" is every item. */
export type PlanView = 'needs_you' | 'blocked' | 'building';
export const PLAN_VIEWS: PlanView[] = ['needs_you', 'blocked', 'building'];
export interface Readiness {
  itemId: string;
  gates: Record<GateKey, GateState>;
  steps: ReadyStep[];
  /** The owner can mark it Ready now (Mark Ready passes every gate). */
  canMarkReady: boolean;
  /** Dependencies that are not finished (unfinishedDependencies), in dependsOn order. */
  blockedBy: string[];
  /** Live items that depend on this one. */
  blocks: string[];
  views: PlanView[];
}
export interface BatchResult { id: string; title: string; ok: boolean; error?: string }

type Row = Record<string, any>;
const mapItem = (r: Row): Item => ({
  id: r.id, projectId: r.project_id, parentId: r.parent_id, level: r.level, title: r.title, summary: r.summary, position: r.position,
  status: r.status, acceptance: json(r.acceptance, []), dependsOn: json(r.depends_on, []), links: json(r.links, []),
  createdBy: r.created_by, createdInDiscussion: r.created_in_discussion, hasUi: !!r.has_ui, needsTechDesign: !!r.needs_tech_design, blocked: json(r.blocked, null), createdAt: r.created_at, updatedAt: r.updated_at,
  deletedAt: r.deleted_at,
});
const mapEvent = (r: Row): RoadmapEvent => ({
  seq: r.seq, id: r.id, projectId: r.project_id, itemId: r.item_id, actor: r.actor, action: r.action, before: json(r.before, null),
  after: json(r.after, null), reason: r.reason, evidence: json(r.evidence, {}), runId: r.run_id, discussionId: r.discussion_id,
  undoOf: r.undo_of, undoneBy: r.undone_by, at: r.at,
});

const rank = (s: Status) => STATUSES.indexOf(s);
const actorId = (a: Actor) => a.kind === 'owner' ? 'owner' : a.kind === 'model' ? a.participantId : `orchestrator:${a.runId}`;
/** Statuses a discussion model may still edit (anything later is approved for or under implementation). */
const MODEL_EDITABLE: Status[] = ['planned', 'specified', 'designed'];

/**
 * Derived status of a parent from its non-deleted leaf descendants (docs/ORCHESTRATOR.md §2.2):
 * all dropped → dropped; all done/dropped with ≥1 done → done; any in_progress/in_review/done → in_progress;
 * otherwise the least advanced status among the non-dropped leaves.
 */
export function derive(leaves: Status[]): Status {
  if (!leaves.length) return 'planned';
  if (leaves.every(s => s === 'dropped')) return 'dropped';
  if (leaves.every(s => s === 'done' || s === 'dropped')) return 'done';
  if (leaves.some(s => s === 'in_progress' || s === 'in_review' || s === 'done')) return 'in_progress';
  return leaves.filter(s => s !== 'dropped').reduce((a, b) => (rank(b) < rank(a) ? b : a));
}

export class Roadmap {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  // ------------------------------------------------------------------ reads

  item(id: string) { const r = this.db.prepare('SELECT * FROM roadmap_items WHERE id=?').get(id); return r ? mapItem(r) : undefined; }

  items(projectId: string) {
    return this.db.prepare('SELECT * FROM roadmap_items WHERE project_id=? AND deleted_at IS NULL ORDER BY position').all(projectId).map(mapItem);
  }

  /** The whole tree in roadmap order, with derived statuses and progress. */
  tree(projectId: string): TreeNode[] {
    const all = this.items(projectId);
    const byParent = new Map<string | null, Item[]>();
    for (const i of all) {
      const k = i.parentId;
      if (!byParent.has(k)) byParent.set(k, []);
      byParent.get(k)!.push(i);
    }
    const build = (i: Item): TreeNode => {
      const children = (byParent.get(i.id) ?? []).sort((a, b) => a.position - b.position).map(build);
      if (!children.length) return { ...i, effectiveStatus: i.status, stage: stageOf(i), derived: false, children, progress: i.status === 'dropped' ? { done: 0, total: 0 } : { done: i.status === 'done' ? 1 : 0, total: 1 } };
      const leaves = children.flatMap(leafStatuses);
      const progress = children.reduce((p, c) => ({ done: p.done + c.progress.done, total: p.total + c.progress.total }), { done: 0, total: 0 });
      const effectiveStatus = derive(leaves);
      return { ...i, effectiveStatus, stage: stageOf({ status: effectiveStatus, hasUi: i.hasUi }), derived: true, children, progress };
    };
    return (byParent.get(null) ?? []).sort((a, b) => a.position - b.position).map(build);
  }

  /**
   * Next up (fixed rule): leaf items In progress in roadmap order, then In review, then Ready whose dependencies are all Done,
   * then Designed (waiting for the owner's Ready), then Specified. At most `limit`.
   */
  nextUp(projectId: string, limit = 5): TreeNode[] {
    const flat: TreeNode[] = [];
    const walk = (n: TreeNode) => { if (!n.children.length) flat.push(n); n.children.forEach(walk); };
    const tree = this.tree(projectId);
    tree.forEach(walk);
    const nodes = indexNodes(tree);
    const pick = [
      ...flat.filter(n => n.status === 'in_progress'),
      ...flat.filter(n => n.status === 'in_review'),
      ...flat.filter(n => n.status === 'ready' && !unfinishedDependencies(n, nodes).length),
      ...flat.filter(n => n.status === 'designed'),
      ...flat.filter(n => n.status === 'specified'),
    ];
    return pick.slice(0, limit);
  }

  /**
   * Readiness of every leaf (Plan's columns, views and "Path to Ready") and blocked-by/blocks for every item, in one pass.
   * Views (fixed rules, leaves only):
   *   needs_you  Planned/Specified/Designed and everything still missing is an approval only the owner gives (nothing
   *              missing = ready to mark).
   *   blocked    an explicit blocked marker (§2.2a: Build stopped and waits for the owner), an unfinished dependency
   *              (Planned … Ready), or Specified/Designed with a step an agent (or the owner) still has to do: acceptance
   *              criteria or a link. (A Planned item missing those is still being defined: it is in All, not Blocked.)
   *   building   Ready, In progress or In review.
   */
  readiness(projectId: string, tree: TreeNode[] = this.tree(projectId)): Record<string, Readiness> {
    const nodes = indexNodes(tree);
    const blocks = new Map<string, string[]>();
    for (const n of nodes.values()) for (const d of n.dependsOn) if (nodes.has(d)) blocks.set(d, [...(blocks.get(d) ?? []), n.id]);
    const out: Record<string, Readiness> = {};
    for (const n of nodes.values()) {
      const blockedBy = unfinishedDependencies(n, nodes);
      const leaf = !n.children.length;
      const steps = leaf && n.status !== 'dropped' ? this.readySteps(n) : [];
      const gate = (g: GateKey): GateState => {
        const s = steps.filter(x => x.gate === g);
        return !s.length ? 'na' : s.every(x => x.passed) ? 'pass' : 'fail';
      };
      const pre = leaf && PRE_READY.includes(n.status);
      const canMarkReady = pre && this.readyMissing(n).length === 0;
      const failing = steps.filter(x => !x.passed && !x.pending);
      const views: PlanView[] = [];
      if (pre && failing.every(x => x.ownerOnly) && !steps.some(x => x.pending)) views.push('needs_you');
      if (leaf && (n.blocked || (blockedBy.length && (pre || n.status === 'ready')) || (n.status !== 'planned' && pre && failing.some(x => !x.ownerOnly)))) views.push('blocked');
      if (leaf && ['ready', 'in_progress', 'in_review'].includes(n.status)) views.push('building');
      out[n.id] = { itemId: n.id, gates: { spec: gate('spec'), design: gate('design'), tech: gate('tech') }, steps, canMarkReady,
        blockedBy, blocks: blocks.get(n.id) ?? [], views };
    }
    return out;
  }

  /** The "Path to Ready" checklist of a leaf, from its explicit fields and its linked documents' approvals. */
  private readySteps(item: Item): ReadyStep[] {
    const steps: ReadyStep[] = [];
    const step = (s: Omit<ReadyStep, 'pending' | 'ownerOnly'> & { pending?: boolean; ownerOnly?: boolean }) => {
      const out: ReadyStep = { pending: false, ownerOnly: false, ...s };
      if (out.passed) delete out.missing;
      steps.push(out);
    };
    step({ key: 'acceptance', gate: 'spec', label: 'Acceptance criteria', passed: item.acceptance.length > 0, missing: 'acceptance criteria', fix: 'edit_acceptance' });
    const specs = item.links.filter(l => l.type === 'spec').map(l => ({ l, d: this.doc(l.ref, item.projectId) }));
    step({ key: 'spec_link', gate: 'spec', label: 'Spec section linked', passed: specs.length > 0, missing: 'a link to its spec section', fix: 'link_spec' });
    const specOk = specs.find(x => x.d && x.d.approvedNumber != null);
    step({ key: 'spec_approved', gate: 'spec', label: 'Spec approved', passed: !!specOk, pending: !specs.length, ownerOnly: true, fix: 'approve_spec',
      documentId: (specOk ?? specs.find(x => x.d))?.l.ref,
      missing: !specs.length ? 'an approved spec' : specs[0].d ? `an approved version of the spec "${specs[0].d.title}"` : `the linked spec document (${specs[0].l.ref} not found)` });
    const docGate = (type: 'design' | 'tech', noun: string, linkKey: StepKey, approvedKey: StepKey, linkFix: StepFix, approveFix: StepFix) => {
      const links = item.links.filter(l => l.type === type).map(l => ({ l, d: this.doc(l.ref, item.projectId) }));
      const ofKind = links.filter(x => x.d?.kind === type);
      const wrong = links[0] && !ofKind.length
        ? (!links[0].d ? `the linked ${noun} (${links[0].l.ref} not found)` : `a ${noun} document ("${links[0].d.title}" is a ${links[0].d.kind} document)`) : undefined;
      const Noun = `${noun[0].toUpperCase()}${noun.slice(1)}`;
      step({ key: linkKey, gate: type, label: `${Noun} linked`, passed: ofKind.length > 0, missing: wrong ?? `a link to its ${noun}`, fix: linkFix });
      const ok = ofKind.find(x => x.d!.approvedNumber != null);
      step({ key: approvedKey, gate: type, label: `${Noun} approved`, passed: !!ok, pending: !ofKind.length, ownerOnly: true, fix: approveFix,
        documentId: (ok ?? ofKind[0])?.l.ref, missing: ofKind[0] ? `an approved version of the ${noun} "${ofKind[0].d!.title}"` : `an approved ${noun}` });
    };
    if (item.hasUi) docGate('design', 'design', 'design_link', 'design_approved', 'link_design', 'approve_design');
    if (item.needsTechDesign) docGate('tech', 'technical design', 'tech_link', 'tech_approved', 'link_tech', 'approve_tech');
    return steps;
  }

  /**
   * What Mark Ready still needs (empty: allowed), from the same gates setStatus applies. An item with a UI that is not
   * Designed yet passes the Designed gate first (Mark Ready records both moves).
   */
  private readyMissing(item: Item): string[] {
    if (item.hasUi && item.status !== 'designed') {
      const designed = this.gateFor(item, 'designed', { kind: 'owner' })?.missing ?? [];
      const ready = this.gateFor({ ...item, status: 'designed' }, 'ready', { kind: 'owner' })?.missing ?? [];
      return [...new Set([...designed, ...ready])];
    }
    return this.gateFor(item, 'ready', { kind: 'owner' })?.missing ?? [];
  }

  /**
   * Owner: mark a leaf Ready through the gates. A UI item not Designed yet is moved to Designed first (both moves are
   * recorded; if Ready is refused, neither is applied). The refusal names every missing piece.
   */
  markReady(id: string, reason = 'Marked Ready'): Item {
    return tx(this.db, () => {
      const item = this.mustLive(id);
      if (this.liveChildren(id).length) throw new RoadmapError(`"${item.title}" has sub-items; its status is derived from them.`);
      if (!PRE_READY.includes(item.status)) throw new RoadmapError(`"${item.title}" is already ${STATUS_WORD[item.status]}.`, 409);
      const missing = this.readyMissing(item);
      if (missing.length) throw new RoadmapError(gateMessage(item, 'ready', missing), 409);
      if (item.hasUi && item.status !== 'designed') this.setStatus(id, { kind: 'owner' }, 'designed', reason);
      return this.setStatus(id, { kind: 'owner' }, 'ready', reason);
    });
  }

  /** Owner: Mark Ready for several items, each on its own (one refusal never blocks the others). */
  markReadyMany(projectId: string, ids: string[], reason?: string): BatchResult[] {
    return [...new Set(ids)].map(id => {
      const item = this.item(id);
      if (!item || item.deletedAt || item.projectId !== projectId) return { id, title: '', ok: false, error: 'Roadmap item not found.' };
      try { this.markReady(id, reason); return { id, title: item.title, ok: true }; }
      catch (e) { if (e instanceof RoadmapError) return { id, title: item.title, ok: false, error: e.message }; throw e; }
    });
  }

  /**
   * The events the owner can undo right now, by the same rules undo() applies: not undone, not itself an undo or restore,
   * not made by Build (the orchestrator), the item's latest change, and (for an added item) no sub-items since.
   */
  undoable(projectId: string, events: RoadmapEvent[]): Set<string> {
    const latest = new Map<string, number>();
    for (const r of this.db.prepare('SELECT item_id, MAX(seq) seq FROM roadmap_events WHERE project_id=? AND undone_by IS NULL AND undo_of IS NULL GROUP BY item_id').all(projectId) as Row[]) latest.set(r.item_id, r.seq);
    return new Set(events.filter(e => !e.undoneBy && e.action !== 'undo' && e.action !== 'restore' && !NOT_UNDONE.includes(e.action) && !e.actor.startsWith('orchestrator:')
      && latest.get(e.itemId) === e.seq && (e.action !== 'create' || !this.liveChildren(e.itemId).length)).map(e => e.id));
  }

  events(projectId: string, opts: { afterSeq?: number; limit?: number; runId?: string; discussionId?: string } = {}) {
    if (opts.runId) return this.db.prepare('SELECT * FROM roadmap_events WHERE run_id=? ORDER BY seq').all(opts.runId).map(mapEvent);
    // The changes made in one discussion (its models' tool calls record the discussion on each event).
    if (opts.discussionId) {
      return this.db.prepare('SELECT * FROM roadmap_events WHERE project_id=? AND discussion_id=? AND seq > ? ORDER BY seq DESC LIMIT ?')
        .all(projectId, opts.discussionId, opts.afterSeq ?? 0, opts.limit ?? 200).map(mapEvent).reverse();
    }
    return this.db.prepare('SELECT * FROM roadmap_events WHERE project_id=? AND seq > ? ORDER BY seq DESC LIMIT ?')
      .all(projectId, opts.afterSeq ?? 0, opts.limit ?? 200).map(mapEvent).reverse();
  }

  lastSeq(projectId: string): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq),0) n FROM roadmap_events WHERE project_id=?').get(projectId) as Row).n;
  }
  seenSeq(projectId: string): number {
    return ((this.db.prepare('SELECT last_seq FROM roadmap_seen WHERE project_id=?').get(projectId) as Row | undefined)?.last_seq) ?? 0;
  }
  markSeen(projectId: string, seq: number) {
    this.db.prepare('INSERT INTO roadmap_seen (project_id, last_seq) VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET last_seq=MAX(last_seq, excluded.last_seq)').run(projectId, seq);
  }

  // ------------------------------------------------------------------ writes

  add(projectId: string, actor: Actor, input: { parentId?: string | null; level: Level; title: string; summary?: string; acceptance?: string[];
    afterId?: string | null; status?: Status; hasUi?: boolean; needsTechDesign?: boolean; reason?: string }): Item {
    return tx(this.db, () => {
      if (!LEVELS.includes(input.level)) throw new RoadmapError(`level must be one of ${LEVELS.join(', ')}`);
      const title = input.title?.trim();
      if (!title) throw new RoadmapError('title is required');
      const parent = input.parentId ? this.mustLive(input.parentId, projectId) : null;
      const expected = parent ? LEVELS[LEVELS.indexOf(parent.level) + 1] : 'phase';
      if (!expected) throw new RoadmapError('steps cannot have children');
      if (input.level !== expected) throw new RoadmapError(parent ? `A ${input.level} cannot go under a ${parent.level}; children of a ${parent.level} are ${expected}s.` : 'Top-level items must be phases.');
      if (actor.kind === 'model' && parent) this.requireModelEditable(parent, 'add children to');
      if (actor.kind === 'orchestrator' && input.level !== 'step') throw new RoadmapError('The orchestrator may only add steps.', 403);
      const status = input.status ?? 'planned';
      if (actor.kind !== 'owner' && status !== 'planned') throw new RoadmapError('New items start as planned; use roadmap_set_status to mark one specified.', 403);
      if (!STATUSES.includes(status)) throw new RoadmapError(`status must be one of ${STATUSES.join(', ')}`);
      // A new item has no spec link or approvals yet, so it can only start at a status that needs none.
      if (!['planned', 'dropped'].includes(status)) throw new RoadmapError(`New items start as planned (link the spec, then move it on); "${status}" needs approvals a new item cannot have.`);
      const position = this.positionAfter(projectId, parent?.id ?? null, input.afterId);
      const id = newId('rm_'); const now = nowIso();
      this.db.prepare(`INSERT INTO roadmap_items (id, project_id, parent_id, level, title, summary, position, status, acceptance, created_by,
        created_in_discussion, has_ui, needs_tech_design, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, projectId, parent?.id ?? null, input.level,
        title.slice(0, 200), (input.summary ?? '').trim(), position, status, JSON.stringify(cleanList(input.acceptance)), actorId(actor),
        actor.kind === 'model' ? actor.discussionId : null, input.hasUi ? 1 : 0, input.needsTechDesign ? 1 : 0, now, now);
      const item = this.item(id)!;
      this.record(projectId, item.id, actor, 'create', null, item, input.reason);
      return item;
    });
  }

  update(id: string, actor: Actor, patch: { title?: string; summary?: string; acceptance?: string[]; dependsOn?: string[]; hasUi?: boolean; needsTechDesign?: boolean }, reason?: string): Item {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      if (actor.kind === 'model') this.requireModelEditable(before, 'edit');
      if (actor.kind === 'orchestrator') throw new RoadmapError('The orchestrator does not edit titles, acceptance criteria or structure; ask the owner.', 403);
      if (patch.dependsOn) for (const d of patch.dependsOn) this.mustLive(d, before.projectId);
      if (patch.hasUi !== undefined && patch.hasUi !== before.hasUi && !['planned', 'specified'].includes(before.status)) {
        throw new RoadmapError(`"Has a UI" can only change while the item is planned or specified ("${before.title}" is ${label(before.status)}); move it back to specified first.`, 409);
      }
      if (patch.needsTechDesign !== undefined && patch.needsTechDesign !== before.needsTechDesign && !['planned', 'specified'].includes(before.status)) {
        throw new RoadmapError(`"Needs technical design" can only change while the item is planned or specified ("${before.title}" is ${label(before.status)}); move it back to specified first.`, 409);
      }
      const n = {
        title: patch.title !== undefined ? patch.title.trim().slice(0, 200) : before.title,
        summary: patch.summary !== undefined ? patch.summary.trim() : before.summary,
        acceptance: patch.acceptance !== undefined ? cleanList(patch.acceptance) : before.acceptance,
        dependsOn: patch.dependsOn !== undefined ? [...new Set(patch.dependsOn.filter(d => d !== id))] : before.dependsOn,
        hasUi: patch.hasUi !== undefined ? patch.hasUi : before.hasUi,
        needsTechDesign: patch.needsTechDesign !== undefined ? patch.needsTechDesign : before.needsTechDesign,
      };
      if (!n.title) throw new RoadmapError('title must not be empty');
      this.db.prepare('UPDATE roadmap_items SET title=?, summary=?, acceptance=?, depends_on=?, has_ui=?, needs_tech_design=?, updated_at=? WHERE id=?')
        .run(n.title, n.summary, JSON.stringify(n.acceptance), JSON.stringify(n.dependsOn), n.hasUi ? 1 : 0, n.needsTechDesign ? 1 : 0, nowIso(), id);
      const after = this.item(id)!;
      this.record(before.projectId, id, actor, 'update', before, after, reason);
      return after;
    });
  }

  /** Reorder, or move under another parent of the same level. `afterId: null` = first. */
  move(id: string, actor: Actor, to: { parentId?: string | null; afterId?: string | null }, reason?: string): Item {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      if (actor.kind === 'model') this.requireModelEditable(before, 'move');
      if (actor.kind === 'orchestrator') throw new RoadmapError('The orchestrator does not change roadmap structure.', 403);
      const parentId = to.parentId === undefined ? before.parentId : to.parentId;
      if (parentId !== before.parentId) {
        const oldParent = before.parentId ? this.item(before.parentId)! : null;
        const newParent = parentId ? this.mustLive(parentId, before.projectId) : null;
        if ((oldParent?.level ?? null) !== (newParent?.level ?? null)) throw new RoadmapError('Items can only move under a parent of the same level.');
        if (newParent && actor.kind === 'model') this.requireModelEditable(newParent, 'move items into');
      }
      const position = this.positionAfter(before.projectId, parentId, to.afterId, id);
      this.db.prepare('UPDATE roadmap_items SET parent_id=?, position=?, updated_at=? WHERE id=?').run(parentId, position, nowIso(), id);
      const after = this.item(id)!;
      this.record(before.projectId, id, actor, 'move', before, after, reason);
      return after;
    });
  }

  setStatus(id: string, actor: Actor, status: Status, reason?: string, evidence: Record<string, unknown> = {}): Item {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      if (!STATUSES.includes(status)) throw new RoadmapError(`status must be one of ${STATUSES.join(', ')}`);
      if (this.liveChildren(id).length) throw new RoadmapError(`"${before.title}" has sub-items; its status is derived from them.`);
      if (status === before.status) return before;
      this.checkTransition(before, status, actor, evidence);
      const gate = this.gateFor(before, status, actor);
      if (gate && gate.missing.length) throw new RoadmapError(gateMessage(before, status, gate.missing), 409);
      // The approved versions the gate relied on are recorded on the links (design) and in the event's evidence.
      const links = gate ? before.links.map(l => ((l.type === 'design' || l.type === 'tech') && gate.designVersions[l.ref] != null ? { ...l, version: gate.designVersions[l.ref] } : l)) : before.links;
      this.db.prepare('UPDATE roadmap_items SET status=?, links=?, updated_at=? WHERE id=?').run(status, JSON.stringify(links), nowIso(), id);
      const after = this.item(id)!;
      this.record(before.projectId, id, actor, 'status', before, after, reason, gate ? { ...evidence, ...gate.evidence } : evidence);
      return after;
    });
  }

  /** What a move to `status` would still need (empty: allowed). For the UI to show before the owner tries. */
  gateCheck(id: string, status: Status, actor: Actor = { kind: 'owner' }): string[] {
    const item = this.mustLive(id);
    return this.gateFor(item, status, actor)?.missing ?? [];
  }

  /**
   * Owner only, explicit and audited: mark a leaf Ready although its approvals are missing. Requires a reason; recorded as
   * its own action (`ready_override`) with the missing approvals listed, so it is never mistaken for a gated Ready.
   */
  markReadyWithoutApproval(id: string, reason: string): Item {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      const why = (reason ?? '').trim();
      if (!why) throw new RoadmapError('A reason is required to mark an item Ready without its approvals.');
      if (this.liveChildren(id).length) throw new RoadmapError(`"${before.title}" has sub-items; its status is derived from them.`);
      if (!PRE_READY.includes(before.status)) throw new RoadmapError(`"${before.title}" is already ${label(before.status)}.`, 409);
      const missing = this.gateFor(before, 'ready', { kind: 'owner' })?.missing ?? [];
      this.db.prepare('UPDATE roadmap_items SET status=?, updated_at=? WHERE id=?').run('ready', nowIso(), id);
      const after = this.item(id)!;
      this.record(before.projectId, id, { kind: 'owner' }, 'ready_override', before, after, why, { override: true, missing });
      return after;
    });
  }

  /**
   * The orchestrator blocks a leaf (BLOCK_TRANSITIONS.block): sets the marker and, where the table says so, moves the
   * status back (In progress / In review → Ready: nothing is being built any more). Recorded as one `block` event.
   * An item that is already blocked keeps its first marker (returned unchanged).
   */
  block(id: string, actor: Actor, b: { reason: BlockReason; ticketId?: string | null; questionId?: string | null; messageId?: string | null; target?: Blocked['target']; documentId?: string | null; section?: string | null; detail: string }): Item {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      if (actor.kind !== 'orchestrator') throw new RoadmapError('Only the orchestrator blocks roadmap items.', 403);
      if (!BLOCK_REASONS.includes(b.reason)) throw new RoadmapError(`reason must be one of ${BLOCK_REASONS.join(', ')}`);
      if (this.liveChildren(id).length) throw new RoadmapError(`"${before.title}" has sub-items; only leaf items are blocked.`);
      const rule = BLOCK_TRANSITIONS.block[b.reason];
      if (before.blocked) {
        // Already blocked: the first marker stays; a new question is linked to it (answering any one resolves the block),
        // and the status still follows this reason's row, so an escalated ticket on an item blocked by a spec issue still
        // sends it back to Ready.
        const ids = blockQuestionIds(before.blocked);
        const addQuestion = !!b.questionId && !ids.includes(b.questionId);
        const move = !!rule.to && before.status !== rule.to && rule.from.includes(before.status);
        if (!addQuestion && !move) return before;
        const marker: Blocked = addQuestion
          ? { ...before.blocked, questionId: before.blocked.questionId ?? b.questionId!, questionIds: [...ids, b.questionId!] }
          : before.blocked;
        this.db.prepare('UPDATE roadmap_items SET status=?, blocked=?, updated_at=? WHERE id=?').run(move ? rule.to : before.status, JSON.stringify(marker), nowIso(), id);
        const after = this.item(id)!;
        this.record(before.projectId, id, actor, 'block', before, after, `Still blocked; ${label(b.reason as never)}: ${String(b.detail ?? '').slice(0, 200)}`,
          { blocked: before.blocked, also: { reason: b.reason, ticketId: b.ticketId ?? null, questionId: b.questionId ?? null } });
        return after;
      }
      if (!rule.from.includes(before.status)) {
        throw new RoadmapError(`"${before.title}" is ${label(before.status)}; only ${rule.from.map(label).join(', ')} items are blocked for ${label(b.reason as never)}.`, 409);
      }
      const blocked: Blocked = { reason: b.reason, since: nowIso(), ticketId: b.ticketId ?? null, questionId: b.questionId ?? null,
        questionIds: b.questionId ? [b.questionId] : [], target: b.target ?? null, documentId: b.documentId ?? null, section: b.section ?? null, messageId: b.messageId ?? null,
        detail: String(b.detail ?? '').slice(0, 2000) };
      this.db.prepare('UPDATE roadmap_items SET status=?, blocked=?, updated_at=? WHERE id=?').run(rule.to ?? before.status, JSON.stringify(blocked), nowIso(), id);
      const after = this.item(id)!;
      this.record(before.projectId, id, actor, 'block', before, after, `Blocked (${label(b.reason as never)}): ${blocked.detail}`, { blocked });
      return after;
    });
  }

  /**
   * The owner resolves a blocked leaf (BLOCK_TRANSITIONS.resolve): clears the marker, applies the resolution's status
   * (moving back is never gated) and, for relax, the owner's new acceptance criteria; the saved answer is linked
   * (`knowledge`). Recorded as one `unblock` event whose evidence names the resolution, the answer and the question.
   * Cancelling the item's ticket is the orchestrator's part (orchestrator/feedback.ts), after this.
   */
  resolveBlock(id: string, r: { resolution: BlockResolution; text?: string | null; acceptance?: string[]; knowledgeId?: string | null; questionId?: string | null;
    /** The item's open ticket is kept (the row's `keep`): the item goes to `status`, which the caller took from `keep`. */
    kept?: { ticketId: string; as: RelaxKeep; status: Status } | null }): Item {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      if (!before.blocked) throw new RoadmapError(`"${before.title}" is not blocked.`, 409);
      const missing = blockResolutionMissing(r);
      if (missing) throw new RoadmapError(missing);
      const rule = BLOCK_TRANSITIONS.resolve[r.resolution];
      const acceptance = r.resolution === 'relax' ? cleanList(r.acceptance) : before.acceptance;
      const links = r.knowledgeId && !before.links.some(l => l.type === 'knowledge' && l.ref === r.knowledgeId)
        ? [...before.links, clean({ type: 'knowledge', ref: r.knowledgeId, note: `The owner's answer: ${BLOCK_OPTION_LABELS[r.resolution]}` })] : before.links;
      this.db.prepare('UPDATE roadmap_items SET status=?, acceptance=?, links=?, blocked=NULL, updated_at=? WHERE id=?')
        .run((r.kept ? r.kept.status : rule.to) ?? before.status, JSON.stringify(acceptance), JSON.stringify(links), nowIso(), id);
      const after = this.item(id)!;
      this.record(before.projectId, id, { kind: 'owner' }, 'unblock', before, after, `Resolved: ${BLOCK_OPTION_LABELS[r.resolution]}`,
        { resolution: r.resolution, blocked: before.blocked, questionId: r.questionId ?? before.blocked.questionId, knowledgeId: r.knowledgeId ?? null,
          ...(r.text ? { answer: r.text } : {}), ...(r.kept ? { keptTicket: r.kept.ticketId, keptAs: r.kept.as } : {}) });
      return after;
    });
  }

  addLink(id: string, actor: Actor, link: Link, reason?: string): Item {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      if (actor.kind === 'model') {
        if (['ticket', 'pr', 'commit'].includes(link.type)) throw new RoadmapError('Only the orchestrator links tickets, PRs and commits.', 403);
        if (['done', 'dropped'].includes(before.status) && !this.liveChildren(id).length) throw new RoadmapError('Finished items are not changed by discussion models.', 403);
      }
      if (!link.ref) throw new RoadmapError('link ref is required');
      if (before.links.some(l => l.type === link.type && l.ref === link.ref && (l.section ?? '') === (link.section ?? ''))) return before;
      const links = [...before.links, clean(link)];
      this.db.prepare('UPDATE roadmap_items SET links=?, updated_at=? WHERE id=?').run(JSON.stringify(links), nowIso(), id);
      const after = this.item(id)!;
      this.record(before.projectId, id, actor, 'link', before, after, reason);
      return after;
    });
  }

  /**
   * Owner: any item (and its sub-items). Models: only planned items they created in this discussion, without sub-items.
   * Returns the item's own delete event (its undo restores the sub-items removed with it).
   */
  delete(id: string, actor: Actor, reason?: string): { eventId: string } {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      const kids = this.liveChildren(id);
      if (actor.kind === 'model') {
        if (before.createdBy !== actor.participantId || before.createdInDiscussion !== actor.discussionId || before.status !== 'planned' || kids.length) {
          throw new RoadmapError('Discussion models can delete only planned items they created in this discussion and that have no sub-items. Ask the owner to remove it.', 403);
        }
      }
      if (actor.kind === 'orchestrator') throw new RoadmapError('The orchestrator does not delete roadmap items.', 403);
      const now = nowIso();
      // Every event of one delete carries the same batch id, so undo restores exactly the sub-items it removed.
      const deleteBatch = newId('rmb_');
      const stamp = (itemId: string): string => {
        for (const c of this.liveChildren(itemId)) stamp(c.id);
        const b = this.item(itemId)!;
        this.db.prepare('UPDATE roadmap_items SET deleted_at=?, updated_at=? WHERE id=?').run(now, now, itemId);
        return this.record(b.projectId, itemId, actor, 'delete', b, this.item(itemId), reason, { deleteBatch });
      };
      return { eventId: stamp(id) };
    });
  }

  /**
   * Owner undo: applies the inverse of an event as a new event (history is never rewritten).
   * Refused if the item changed after that event (undo the later change first).
   */
  undo(eventId: string, reason = 'Undo') {
    return tx(this.db, () => {
      const r = this.db.prepare('SELECT * FROM roadmap_events WHERE id=?').get(eventId);
      if (!r) throw new RoadmapError('Event not found', 404);
      const ev = mapEvent(r);
      if (ev.undoneBy) throw new RoadmapError('That change was already undone.', 409);
      if (ev.action === 'undo' || ev.action === 'restore') throw new RoadmapError('An undo is not undone; make the change again instead.', 409);
      if (NOT_UNDONE.includes(ev.action)) throw new RoadmapError('Blocking and resolving follow Build and the owner\'s answer; they are not undone on the roadmap.', 409);
      // Build's moves (Ready → In progress → In review → Done) follow a ticket; undoing one here would leave the ticket behind.
      if (ev.actor.startsWith('orchestrator:')) throw new RoadmapError('This change came from Build (a ticket moved the item); it follows the ticket and is not undone on the roadmap.', 409);
      const later = this.db.prepare('SELECT COUNT(*) n FROM roadmap_events WHERE item_id=? AND seq > ? AND undone_by IS NULL AND undo_of IS NULL').get(ev.itemId, ev.seq) as Row;
      if (later.n > 0) throw new RoadmapError('This item changed afterwards; undo the later change first.', 409);
      const current = this.item(ev.itemId)!;
      const before = ev.before as Item | null;
      const now = nowIso();
      if (ev.action === 'create') {
        if (this.liveChildren(ev.itemId).length) throw new RoadmapError('Remove its sub-items first.', 409);
        this.db.prepare('UPDATE roadmap_items SET deleted_at=?, updated_at=? WHERE id=?').run(now, now, ev.itemId);
      } else if (before) {
        this.db.prepare(`UPDATE roadmap_items SET parent_id=?, title=?, summary=?, position=?, status=?, acceptance=?, depends_on=?, links=?,
          has_ui=?, needs_tech_design=?, deleted_at=?, updated_at=? WHERE id=?`).run(before.parentId, before.title, before.summary, before.position, before.status,
          JSON.stringify(before.acceptance), JSON.stringify(before.dependsOn), JSON.stringify(before.links), before.hasUi ? 1 : 0,
          (before as Item).needsTechDesign ? 1 : 0, before.deletedAt, now, ev.itemId);
      }
      const after = this.item(ev.itemId)!;
      const undoId = this.record(current.projectId, ev.itemId, { kind: 'owner' }, ev.action === 'delete' ? 'restore' : 'undo', current, after, reason, {}, ev.id);
      this.db.prepare('UPDATE roadmap_events SET undone_by=? WHERE id=?').run(undoId, ev.id);
      if (ev.action === 'delete') {
        // Restore the sub-items removed by the same delete: its batch id (events from before batch ids: same actor and timestamp).
        const batch = (ev.evidence as { deleteBatch?: unknown } | null)?.deleteBatch;
        const cascade = (typeof batch === 'string'
          ? this.db.prepare(`SELECT * FROM roadmap_events WHERE project_id=? AND action='delete' AND json_extract(evidence, '$.deleteBatch')=? AND undone_by IS NULL AND id != ?`).all(ev.projectId, batch, ev.id)
          : this.db.prepare(`SELECT * FROM roadmap_events WHERE project_id=? AND action='delete' AND at=? AND actor=? AND undone_by IS NULL AND id != ?`).all(ev.projectId, ev.at, ev.actor, ev.id)
        ).map(mapEvent);
        const isDescendant = (itemId: string): boolean => {
          let p = this.item(itemId)?.parentId ?? null;
          while (p) { if (p === ev.itemId) return true; p = this.item(p)?.parentId ?? null; }
          return false;
        };
        for (const c of cascade) {
          if (!isDescendant(c.itemId)) continue;
          const cur = this.item(c.itemId)!;
          this.db.prepare('UPDATE roadmap_items SET deleted_at=NULL, updated_at=? WHERE id=?').run(now, c.itemId);
          const uid = this.record(cur.projectId, c.itemId, { kind: 'owner' }, 'restore', cur, this.item(c.itemId), reason, {}, c.id);
          this.db.prepare('UPDATE roadmap_events SET undone_by=? WHERE id=?').run(uid, c.id);
        }
      }
      return after;
    });
  }

  /** Compact outline for the project briefing: phases and features with statuses and progress, plus Next up. */
  outline(projectId: string, maxChars = 4000): string {
    const tree = this.tree(projectId);
    if (!tree.length) return '';
    const label = (s: Status) => s.replace('_', ' ');
    const lines: string[] = [];
    for (const p of tree) {
      lines.push(`- [${p.id}] Phase: ${p.title} — ${label(p.effectiveStatus)} (${p.progress.done}/${p.progress.total} done)`);
      for (const f of p.children) lines.push(`  - [${f.id}] ${f.title} — ${label(f.effectiveStatus)}${f.children.length ? ` (${f.progress.done}/${f.progress.total})` : ''}`);
    }
    const next = this.nextUp(projectId);
    if (next.length) lines.push(`Next up: ${next.map(n => `${n.title} [${n.id}] (${label(n.status)})`).join('; ')}`);
    let text = lines.join('\n');
    if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n…(use roadmap_read for the rest)`;
    return text;
  }

  // ------------------------------------------------------------------ rules & helpers

  private checkTransition(item: Item, to: Status, actor: Actor, evidence: Record<string, unknown>) {
    if (actor.kind === 'owner') return;                       // the owner may set any status, including reopening
    if (actor.kind === 'model') {
      // Forward one step (the gates in gateFor check what each needs) or back one step; nothing beyond designed.
      const allowed: [Status, Status][] = [['planned', 'specified'], ['specified', 'planned'], ['specified', 'designed'], ['designed', 'specified']];
      if (allowed.some(([a, b]) => a === item.status && b === to)) return;
      throw new RoadmapError(`Discussion models can move items between planned, specified and designed only (one step at a time). "${to}" is set by the owner${['in_progress', 'in_review', 'done'].includes(to) ? ' (or the orchestrator)' : ''}.`, 403);
    }
    // Orchestrator (future): only along the build pipeline, with evidence for Done.
    const allowed: Partial<Record<Status, Status>> = { ready: 'in_progress', in_progress: 'in_review', in_review: 'done' };
    if (allowed[item.status] !== to) throw new RoadmapError(`The orchestrator cannot move an item from ${item.status} to ${to}.`, 403);
    if (to === 'in_progress' && item.blocked) throw new RoadmapError(`"${item.title}" is blocked (${item.blocked.reason.replace('_', ' ')}); the owner resolves it first.`, 409);
    if (to === 'done' && !(evidence.mergeCommit && evidence.checksPassed === true)) throw new RoadmapError('Done requires evidence: mergeCommit and checksPassed.', 403);
  }

  /**
   * The approval gates (docs/ORCHESTRATOR.md §2.6), for every actor including the owner. Only forward moves out of the
   * pre-Ready statuses are gated; moving back, dropping and the orchestrator's build pipeline (from Ready on) are not.
   *   → specified: acceptance criteria and a spec link.
   *   → designed: specified's needs, "has a UI", and a design link whose document is a design document with an approved version.
   *   → ready or later: a spec link whose document has an approved version; with a UI, the item must be designed and its
   *     design link's document still approved; with "needs technical design", a tech link whose document is a technical
   *     design document with an approved version. Returns null when the move is not gated.
   */
  private gateFor(item: Item, to: Status, actor: Actor): { missing: string[]; designVersions: Record<string, number>; evidence: Record<string, unknown> } | null {
    if (actor.kind === 'orchestrator') return null;
    if (!PRE_READY.includes(item.status) || rank(to) <= rank(item.status) || to === 'dropped') return null;
    const missing: string[] = [];
    const designVersions: Record<string, number> = {};
    const evidence: Record<string, unknown> = {};
    const specLinks = item.links.filter(l => l.type === 'spec');
    if (!item.acceptance.length) missing.push('acceptance criteria');
    if (!specLinks.length) missing.push('a link to its spec section');
    const designOk = () => {
      if (!item.hasUi) { missing.push('"has a UI" set (only items with a UI are designed)'); return; }
      const designLinks = item.links.filter(l => l.type === 'design');
      if (!designLinks.length) { missing.push('a link to its design'); return; }
      const approved = designLinks.map(l => ({ l, d: this.doc(l.ref, item.projectId) })).filter(x => x.d && x.d.kind === 'design' && x.d.approvedNumber != null);
      if (!approved.length) {
        // Name the most specific gap: an unapproved design document if one is linked, else what the first link is.
        const docs = designLinks.map(l => ({ l, d: this.doc(l.ref, item.projectId) }));
        const design = docs.find(x => x.d?.kind === 'design');
        const first = docs[0];
        missing.push(design ? `an approved version of the design "${design.d!.title}"`
          : !first.d ? `the linked design document (${first.l.ref} not found)` : `a design document ("${first.d.title}" is a ${first.d.kind} document)`);
        return;
      }
      for (const x of approved) designVersions[x.l.ref] = x.d!.approvedNumber!;
      evidence.designApproved = approved.map(x => ({ document: x.l.ref, version: x.d!.approvedNumber }));
    };
    if (to === 'designed') { designOk(); return { missing, designVersions, evidence }; }
    if (to === 'specified') return { missing, designVersions, evidence };
    // → ready, in_progress, in_review or done
    if (specLinks.length) {
      const approved = specLinks.map(l => ({ l, d: this.doc(l.ref, item.projectId) })).filter(x => x.d && x.d.approvedNumber != null);
      if (!approved.length) {
        const d = this.doc(specLinks[0].ref, item.projectId);
        missing.push(d ? `an approved version of the spec "${d.title}"` : `the linked spec document (${specLinks[0].ref} not found)`);
      } else evidence.specApproved = approved.map(x => ({ document: x.l.ref, version: x.d!.approvedNumber }));
    }
    if (item.hasUi) {
      if (item.status !== 'designed') missing.push('to be designed first (it has a UI)');
      else designOk();
    }
    if (item.needsTechDesign) {
      const techLinks = item.links.filter(l => l.type === 'tech');
      if (!techLinks.length) missing.push('a link to its technical design');
      else {
        const docs = techLinks.map(l => ({ l, d: this.doc(l.ref, item.projectId) }));
        const approved = docs.filter(x => x.d && x.d.kind === 'tech' && x.d.approvedNumber != null);
        if (!approved.length) {
          const tech = docs.find(x => x.d?.kind === 'tech');
          const first = docs[0];
          missing.push(tech ? `an approved version of the technical design "${tech.d!.title}"`
            : !first.d ? `the linked technical design (${first.l.ref} not found)` : `a technical design document ("${first.d.title}" is a ${first.d.kind} document)`);
        } else {
          for (const x of approved) designVersions[x.l.ref] = x.d!.approvedNumber!;
          evidence.techApproved = approved.map(x => ({ document: x.l.ref, version: x.d!.approvedNumber }));
        }
      }
    }
    return { missing, designVersions, evidence };
  }

  /** A linked document (same project): its kind and approved version number, read from the artifacts tables. */
  private doc(id: string, projectId: string): { title: string; kind: string; approvedNumber: number | null } | undefined {
    const r = this.db.prepare(`SELECT a.title, a.kind, v.number AS approved FROM artifacts a LEFT JOIN artifact_versions v ON v.id = a.approved_version_id
      WHERE a.id = ? AND a.project_id = ?`).get(id, projectId) as Row | undefined;
    return r ? { title: r.title, kind: r.kind, approvedNumber: r.approved ?? null } : undefined;
  }

  private requireModelEditable(item: Item, verb: string) {
    const effective = this.liveChildren(item.id).length ? derive(this.leafStatuses(item.id)) : item.status;
    if (!MODEL_EDITABLE.includes(effective)) throw new RoadmapError(`Discussion models can't ${verb} "${item.title}" because it is ${effective.replace('_', ' ')}; ask the owner.`, 403);
  }

  private leafStatuses(id: string): Status[] {
    const kids = this.liveChildren(id);
    if (!kids.length) return [this.item(id)!.status];
    return kids.flatMap(k => this.leafStatuses(k.id));
  }

  private liveChildren(id: string) {
    return this.db.prepare('SELECT * FROM roadmap_items WHERE parent_id=? AND deleted_at IS NULL ORDER BY position').all(id).map(mapItem);
  }

  private mustLive(id: string, projectId?: string) {
    const i = this.item(id);
    if (!i || i.deletedAt || (projectId && i.projectId !== projectId)) throw new RoadmapError(`Roadmap item ${id} not found`, 404);
    return i;
  }

  /** Position directly after `afterId` among the parent's children (undefined = end, null = first). */
  private positionAfter(projectId: string, parentId: string | null, afterId: string | null | undefined, movingId?: string): number {
    const sibs = this.db.prepare(`SELECT id, position FROM roadmap_items WHERE project_id=? AND parent_id IS ? AND deleted_at IS NULL ORDER BY position`)
      .all(projectId, parentId).filter((s: Row) => s.id !== movingId) as { id: string; position: number }[];
    if (afterId === undefined) return (sibs.at(-1)?.position ?? 0) + 1;
    if (afterId === null) return (sibs[0]?.position ?? 1) - 1;
    const i = sibs.findIndex(s => s.id === afterId);
    if (i < 0) throw new RoadmapError('afterId must be a sibling in the same parent');
    const next = sibs[i + 1];
    return next ? (sibs[i].position + next.position) / 2 : sibs[i].position + 1;
  }

  private record(projectId: string, itemId: string, actor: Actor, action: string, before: unknown, after: unknown, reason?: string,
    evidence: Record<string, unknown> = {}, undoOf?: string): string {
    const id = newId('rme_');
    this.db.prepare(`INSERT INTO roadmap_events (id, project_id, item_id, actor, action, before, after, reason, evidence, run_id, discussion_id, undo_of, at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, projectId, itemId, actorId(actor), action, before ? JSON.stringify(before) : null,
      after ? JSON.stringify(after) : null, (reason ?? '').slice(0, 300), JSON.stringify(evidence),
      actor.kind === 'model' || actor.kind === 'orchestrator' ? actor.runId : null, actor.kind === 'model' ? actor.discussionId : null,
      undoOf ?? null, nowIso());
    return id;
  }
}

/** Every node of a tree by id (parents carry their derived status). Only live items are in a tree. */
export function indexNodes(tree: TreeNode[]): Map<string, TreeNode> {
  const out = new Map<string, TreeNode>();
  const walk = (n: TreeNode) => { out.set(n.id, n); n.children.forEach(walk); };
  tree.forEach(walk);
  return out;
}

/**
 * The one dependency rule (Plan's "Blocked by", Next up, ticket creation and the stage counts): a dependency is finished
 * when its status (derived, for a parent) is Done, or it was removed from the roadmap. Anything else blocks — a Dropped
 * dependency too, so the owner removes that dependency explicitly instead of the app guessing it no longer matters.
 */
export function unfinishedDependencies(item: { dependsOn: string[] }, nodes: Map<string, TreeNode>): string[] {
  return item.dependsOn.filter(d => { const n = nodes.get(d); return !!n && n.effectiveStatus !== 'done'; });
}

/** Events that follow Build or the owner's answer to it; never undone on the roadmap. */
const NOT_UNDONE = ['block', 'unblock'];

/** What a resolution still needs from the owner (BLOCK_TRANSITIONS.resolve `needs`), as a refusal; undefined when complete. */
export function blockResolutionMissing(r: { resolution: unknown; text?: string | null; acceptance?: unknown }): string | undefined {
  if (!BLOCK_RESOLUTIONS.includes(r.resolution as BlockResolution)) return `resolution must be one of ${BLOCK_RESOLUTIONS.join(', ')}.`;
  const res = r.resolution as BlockResolution;
  const needs = BLOCK_TRANSITIONS.resolve[res].needs;
  if (needs.includes('text') && !(typeof r.text === 'string' && r.text.trim())) return `"${BLOCK_OPTION_LABELS[res]}" needs your clarification as text.`;
  if (needs.includes('acceptance') && !cleanList(r.acceptance).length) return `"${BLOCK_OPTION_LABELS[res]}" needs the new acceptance criteria (acceptance: a list of criteria).`;
  return undefined;
}

function leafStatuses(n: TreeNode): Status[] { return n.children.length ? n.children.flatMap(leafStatuses) : [n.status]; }
const label = (s: Status) => s.replace('_', ' ');
const STATUS_WORD: Record<Status, string> = { planned: 'Planned', specified: 'Specified', designed: 'Designed', ready: 'Ready', in_progress: 'In progress',
  in_review: 'In review', done: 'Done', dropped: 'Dropped' };
/** One specific refusal listing every missing approval, e.g. `Can't mark "X" Ready yet: it needs an approved version of the spec "Y".` */
function gateMessage(item: Item, to: Status, missing: string[]): string {
  return `Can't mark "${item.title}" ${STATUS_WORD[to]} yet: it needs ${missing.length > 1 ? `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}` : missing[0]}.`;
}
const cleanList = (xs: unknown) => (Array.isArray(xs) ? xs.map(x => String(x).trim()).filter(Boolean).slice(0, 50) : []);
const clean = (l: Link): Link => ({ type: l.type, ref: String(l.ref), ...(l.section ? { section: String(l.section) } : {}),
  ...(l.version != null ? { version: Number(l.version) } : {}), ...(l.note ? { note: String(l.note).slice(0, 200) } : {}) });

/** Deterministic summary of a run's roadmap changes for the message chip, e.g. "added 2 features, updated 1 step". */
export function summarizeEvents(events: RoadmapEvent[]): string {
  const counts = new Map<string, number>();
  const verb: Record<string, string> = { create: 'added', update: 'updated', move: 'moved', status: 'changed status of', link: 'linked', delete: 'removed',
    ready_override: 'marked Ready without approval', restore: 'restored', undo: 'undid a change to', block: 'blocked', unblock: 'resolved the block on' };
  for (const e of events) {
    const level = ((e.after ?? e.before) as Item | null)?.level ?? 'item';
    const key = `${verb[e.action] ?? e.action}|${level}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => { const [v, l] = k.split('|'); return `${v} ${n} ${l}${n === 1 ? '' : (l === 'subfeature' ? 's' : 's')}`; }).join(', ');
}
