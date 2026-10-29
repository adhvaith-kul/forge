// Project roadmap (docs/ORCHESTRATOR.md §2). Every change is an append-only event; permissions per actor are
// enforced here, never by prompt. Parents' statuses and progress are derived from leaves by fixed rules.
import { newId, nowIso, json, type Db, tx } from '../db/index.ts';

export const LEVELS = ['phase', 'feature', 'subfeature', 'step'] as const;
export type Level = typeof LEVELS[number];
export const STATUSES = ['planned', 'specified', 'ready', 'in_progress', 'in_review', 'done', 'dropped'] as const;
export type Status = typeof STATUSES[number];

export type LinkType = 'spec' | 'knowledge' | 'message' | 'ticket' | 'pr' | 'commit';
export interface Link { type: LinkType; ref: string; section?: string; version?: number; note?: string }

export interface Item {
  id: string; projectId: string; parentId: string | null; level: Level; title: string; summary: string; position: number;
  status: Status; acceptance: string[]; dependsOn: string[]; links: Link[]; createdBy: string; createdInDiscussion: string | null;
  createdAt: string; updatedAt: string; deletedAt: string | null;
}

export interface TreeNode extends Item {
  /** Own status for leaves; derived for parents (fixed rules in `derive`). */
  effectiveStatus: Status;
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

type Row = Record<string, any>;
const mapItem = (r: Row): Item => ({
  id: r.id, projectId: r.project_id, parentId: r.parent_id, level: r.level, title: r.title, summary: r.summary, position: r.position,
  status: r.status, acceptance: json(r.acceptance, []), dependsOn: json(r.depends_on, []), links: json(r.links, []),
  createdBy: r.created_by, createdInDiscussion: r.created_in_discussion, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at,
});
const mapEvent = (r: Row): RoadmapEvent => ({
  seq: r.seq, id: r.id, projectId: r.project_id, itemId: r.item_id, actor: r.actor, action: r.action, before: json(r.before, null),
  after: json(r.after, null), reason: r.reason, evidence: json(r.evidence, {}), runId: r.run_id, discussionId: r.discussion_id,
  undoOf: r.undo_of, undoneBy: r.undone_by, at: r.at,
});

const rank = (s: Status) => STATUSES.indexOf(s);
const actorId = (a: Actor) => a.kind === 'owner' ? 'owner' : a.kind === 'model' ? a.participantId : `orchestrator:${a.runId}`;
/** Statuses a discussion model may still edit (anything later is approved for or under implementation). */
const MODEL_EDITABLE: Status[] = ['planned', 'specified'];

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
      if (!children.length) return { ...i, effectiveStatus: i.status, derived: false, children, progress: i.status === 'dropped' ? { done: 0, total: 0 } : { done: i.status === 'done' ? 1 : 0, total: 1 } };
      const leaves = children.flatMap(leafStatuses);
      const progress = children.reduce((p, c) => ({ done: p.done + c.progress.done, total: p.total + c.progress.total }), { done: 0, total: 0 });
      return { ...i, effectiveStatus: derive(leaves), derived: true, children, progress };
    };
    return (byParent.get(null) ?? []).sort((a, b) => a.position - b.position).map(build);
  }

  /**
   * Next up (fixed rule): leaf items In progress in roadmap order, then In review, then Ready whose dependencies are all Done,
   * then Specified. At most `limit`.
   */
  nextUp(projectId: string, limit = 5): TreeNode[] {
    const flat: TreeNode[] = [];
    const walk = (n: TreeNode) => { if (!n.children.length) flat.push(n); n.children.forEach(walk); };
    this.tree(projectId).forEach(walk);
    const doneIds = new Set(flat.filter(n => n.status === 'done').map(n => n.id));
    const depsDone = (n: TreeNode) => n.dependsOn.every(d => doneIds.has(d) || this.item(d)?.deletedAt);
    const pick = [
      ...flat.filter(n => n.status === 'in_progress'),
      ...flat.filter(n => n.status === 'in_review'),
      ...flat.filter(n => n.status === 'ready' && depsDone(n)),
      ...flat.filter(n => n.status === 'specified'),
    ];
    return pick.slice(0, limit);
  }

  events(projectId: string, opts: { afterSeq?: number; limit?: number; runId?: string } = {}) {
    if (opts.runId) return this.db.prepare('SELECT * FROM roadmap_events WHERE run_id=? ORDER BY seq').all(opts.runId).map(mapEvent);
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
    afterId?: string | null; status?: Status; reason?: string }): Item {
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
      const position = this.positionAfter(projectId, parent?.id ?? null, input.afterId);
      const id = newId('rm_'); const now = nowIso();
      this.db.prepare(`INSERT INTO roadmap_items (id, project_id, parent_id, level, title, summary, position, status, acceptance, created_by,
        created_in_discussion, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, projectId, parent?.id ?? null, input.level,
        title.slice(0, 200), (input.summary ?? '').trim(), position, status, JSON.stringify(cleanList(input.acceptance)), actorId(actor),
        actor.kind === 'model' ? actor.discussionId : null, now, now);
      const item = this.item(id)!;
      this.record(projectId, item.id, actor, 'create', null, item, input.reason);
      return item;
    });
  }

  update(id: string, actor: Actor, patch: { title?: string; summary?: string; acceptance?: string[]; dependsOn?: string[] }, reason?: string): Item {
    return tx(this.db, () => {
      const before = this.mustLive(id);
      if (actor.kind === 'model') this.requireModelEditable(before, 'edit');
      if (actor.kind === 'orchestrator') throw new RoadmapError('The orchestrator does not edit titles, acceptance criteria or structure; ask the owner.', 403);
      if (patch.dependsOn) for (const d of patch.dependsOn) this.mustLive(d, before.projectId);
      const n = {
        title: patch.title !== undefined ? patch.title.trim().slice(0, 200) : before.title,
        summary: patch.summary !== undefined ? patch.summary.trim() : before.summary,
        acceptance: patch.acceptance !== undefined ? cleanList(patch.acceptance) : before.acceptance,
        dependsOn: patch.dependsOn !== undefined ? [...new Set(patch.dependsOn.filter(d => d !== id))] : before.dependsOn,
      };
      if (!n.title) throw new RoadmapError('title must not be empty');
      this.db.prepare('UPDATE roadmap_items SET title=?, summary=?, acceptance=?, depends_on=?, updated_at=? WHERE id=?')
        .run(n.title, n.summary, JSON.stringify(n.acceptance), JSON.stringify(n.dependsOn), nowIso(), id);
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
      this.db.prepare('UPDATE roadmap_items SET status=?, updated_at=? WHERE id=?').run(status, nowIso(), id);
      const after = this.item(id)!;
      this.record(before.projectId, id, actor, 'status', before, after, reason, evidence);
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

  /** Owner: any item (and its sub-items). Models: only planned items they created in this discussion, without sub-items. */
  delete(id: string, actor: Actor, reason?: string) {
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
      const stamp = (itemId: string) => {
        for (const c of this.liveChildren(itemId)) stamp(c.id);
        const b = this.item(itemId)!;
        this.db.prepare('UPDATE roadmap_items SET deleted_at=?, updated_at=? WHERE id=?').run(now, now, itemId);
        this.record(b.projectId, itemId, actor, 'delete', b, this.item(itemId), reason, { deleteBatch });
      };
      stamp(id);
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
          deleted_at=?, updated_at=? WHERE id=?`).run(before.parentId, before.title, before.summary, before.position, before.status,
          JSON.stringify(before.acceptance), JSON.stringify(before.dependsOn), JSON.stringify(before.links), before.deletedAt, now, ev.itemId);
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
      if (to === 'specified' && item.status === 'planned') {
        if (!item.acceptance.length) throw new RoadmapError('Add acceptance criteria before marking it specified.');
        if (!item.links.some(l => l.type === 'spec')) throw new RoadmapError('Link the spec section (roadmap_link type "spec") before marking it specified.');
        return;
      }
      if (to === 'planned' && item.status === 'specified') return;
      throw new RoadmapError(`Discussion models can only move items between planned and specified. "${to}" is set by the owner${['in_progress', 'in_review', 'done'].includes(to) ? ' (or, later, the orchestrator)' : ''}.`, 403);
    }
    // Orchestrator (future): only along the build pipeline, with evidence for Done.
    const allowed: Partial<Record<Status, Status>> = { ready: 'in_progress', in_progress: 'in_review', in_review: 'done' };
    if (allowed[item.status] !== to) throw new RoadmapError(`The orchestrator cannot move an item from ${item.status} to ${to}.`, 403);
    if (to === 'done' && !(evidence.mergeCommit && evidence.checksPassed === true)) throw new RoadmapError('Done requires evidence: mergeCommit and checksPassed.', 403);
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

function leafStatuses(n: TreeNode): Status[] { return n.children.length ? n.children.flatMap(leafStatuses) : [n.status]; }
const cleanList = (xs: unknown) => (Array.isArray(xs) ? xs.map(x => String(x).trim()).filter(Boolean).slice(0, 50) : []);
const clean = (l: Link): Link => ({ type: l.type, ref: String(l.ref), ...(l.section ? { section: String(l.section) } : {}),
  ...(l.version != null ? { version: Number(l.version) } : {}), ...(l.note ? { note: String(l.note).slice(0, 200) } : {}) });

/** Deterministic summary of a run's roadmap changes for the message chip, e.g. "added 2 features, updated 1 step". */
export function summarizeEvents(events: RoadmapEvent[]): string {
  const counts = new Map<string, number>();
  const verb: Record<string, string> = { create: 'added', update: 'updated', move: 'moved', status: 'changed status of', link: 'linked', delete: 'removed' };
  for (const e of events) {
    const level = ((e.after ?? e.before) as Item | null)?.level ?? 'item';
    const key = `${verb[e.action] ?? e.action}|${level}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([k, n]) => { const [v, l] = k.split('|'); return `${v} ${n} ${l}${n === 1 ? '' : (l === 'subfeature' ? 's' : 's')}`; }).join(', ');
}
