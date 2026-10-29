// Structured project knowledge with provenance and owner approval. Models can only propose.
import { newId, nowIso, json, type Db, tx } from '../db/index.ts';
import { ftsQuery } from './store.ts';

export const KB_KINDS = ['objective', 'requirement', 'constraint', 'decision', 'rejected', 'question', 'disagreement', 'discovery', 'status'] as const;
export type KbKind = typeof KB_KINDS[number];
export type KbStatus = 'proposed' | 'approved' | 'rejected' | 'superseded';
export interface Evidence { type: 'message' | 'source' | 'artifact' | 'repo'; ref: string; note?: string }
export interface KbItem {
  id: string; projectId: string; kind: KbKind; title: string; body: string; status: KbStatus; supersededBy: string | null;
  evidence: Evidence[]; proposedBy: string; discussionId: string | null; createdAt: string; updatedAt: string; approvedAt: string | null;
}

export const KIND_LABELS: Record<KbKind, string> = {
  objective: 'Objectives', requirement: 'Requirements', constraint: 'Constraints', decision: 'Decisions',
  rejected: 'Rejected alternatives', question: 'Open questions', disagreement: 'Unresolved disagreements',
  discovery: 'Technical discoveries', status: 'Status',
};

type Row = Record<string, any>;
const map = (r: Row): KbItem => ({
  id: r.id, projectId: r.project_id, kind: r.kind, title: r.title, body: r.body, status: r.status, supersededBy: r.superseded_by,
  evidence: json(r.evidence, []), proposedBy: r.proposed_by, discussionId: r.discussion_id, createdAt: r.created_at,
  updatedAt: r.updated_at, approvedAt: r.approved_at,
});

export class KbError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export class Knowledge {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  /** Create an item. Owner-created items may start approved; model-created items are always 'proposed'. */
  create(i: { projectId: string; kind: KbKind; title: string; body?: string; evidence?: Evidence[]; proposedBy: string;
    discussionId?: string | null; status?: 'proposed' | 'approved' }): KbItem {
    if (!KB_KINDS.includes(i.kind)) throw new KbError(`kind must be one of ${KB_KINDS.join(', ')}`);
    if (!i.title.trim()) throw new KbError('title is required');
    const status = i.proposedBy === 'owner' ? (i.status ?? 'approved') : 'proposed';
    return tx(this.db, () => {
      const id = newId('kb_'); const now = nowIso();
      this.db.prepare(`INSERT INTO kb_items (id, project_id, kind, title, body, status, evidence, proposed_by, discussion_id, created_at, updated_at, approved_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, i.projectId, i.kind, i.title.trim().slice(0, 300), (i.body ?? '').trim(), status,
        JSON.stringify(i.evidence ?? []), i.proposedBy, i.discussionId ?? null, now, now, status === 'approved' ? now : null);
      this.history(id, i.proposedBy, 'create', null, this.get(id));
      return this.get(id)!;
    });
  }

  get(id: string) { const r = this.db.prepare('SELECT * FROM kb_items WHERE id=?').get(id); return r ? map(r) : undefined; }

  list(projectId: string, f: { status?: KbStatus[]; kind?: KbKind[] } = {}) {
    return this.db.prepare('SELECT * FROM kb_items WHERE project_id=? ORDER BY created_at').all(projectId).map(map)
      .filter(i => (!f.status || f.status.includes(i.status)) && (!f.kind || f.kind.includes(i.kind)));
  }

  search(projectId: string, q: string, limit = 20) {
    return this.db.prepare(`SELECT k.*, snippet(kb_fts, 1, '[', ']', '…', 20) snip FROM kb_fts JOIN kb_items k ON k.rowid = kb_fts.rowid
      WHERE kb_fts MATCH ? AND k.project_id=? ORDER BY rank LIMIT ?`).all(ftsQuery(q), projectId, limit)
      .map(r => ({ item: map(r), snippet: r.snip as string }));
  }

  /** Owner-only transitions. */
  setStatus(id: string, status: 'approved' | 'rejected' | 'proposed', actor = 'owner') {
    const before = this.mustGet(id);
    const now = nowIso();
    this.db.prepare('UPDATE kb_items SET status=?, updated_at=?, approved_at=? WHERE id=?')
      .run(status, now, status === 'approved' ? now : null, id);
    const after = this.get(id)!;
    this.history(id, actor, status === 'approved' ? 'approve' : status === 'rejected' ? 'reject' : 'reopen', before, after);
    return after;
  }

  edit(id: string, patch: { title?: string; body?: string; kind?: KbKind; evidence?: Evidence[] }, actor = 'owner') {
    const before = this.mustGet(id);
    if (patch.kind && !KB_KINDS.includes(patch.kind)) throw new KbError('invalid kind');
    const n = { ...before };
    for (const [k, v] of Object.entries(patch)) if (v !== undefined) (n as Record<string, unknown>)[k] = v;
    this.db.prepare('UPDATE kb_items SET title=?, body=?, kind=?, evidence=?, updated_at=? WHERE id=?')
      .run(n.title, n.body, n.kind, JSON.stringify(n.evidence), nowIso(), id);
    const after = this.get(id)!;
    this.history(id, actor, 'edit', before, after);
    return after;
  }

  /** Replace an approved item with a new one; the old one is kept as superseded. */
  supersede(id: string, replacement: { title: string; body?: string; evidence?: Evidence[] }, actor = 'owner') {
    return tx(this.db, () => {
      const old = this.mustGet(id);
      const next = this.create({ projectId: old.projectId, kind: old.kind, title: replacement.title, body: replacement.body,
        evidence: replacement.evidence ?? old.evidence, proposedBy: actor, discussionId: old.discussionId, status: 'approved' });
      this.db.prepare(`UPDATE kb_items SET status='superseded', superseded_by=?, updated_at=? WHERE id=?`).run(next.id, nowIso(), id);
      this.history(id, actor, 'supersede', old, this.get(id));
      return next;
    });
  }

  historyOf(id: string) {
    return this.db.prepare('SELECT * FROM kb_history WHERE item_id=? ORDER BY at').all(id)
      .map(r => ({ id: r.id as string, actor: r.actor as string, action: r.action as string, before: json(r.before as string, null), after: json(r.after as string, null), at: r.at as string }));
  }

  private history(itemId: string, actor: string, action: string, before: unknown, after: unknown) {
    this.db.prepare('INSERT INTO kb_history (id, item_id, actor, action, before, after, at) VALUES (?,?,?,?,?,?,?)')
      .run(newId('kbh_'), itemId, actor, action, before ? JSON.stringify(before) : null, after ? JSON.stringify(after) : null, nowIso());
  }

  private mustGet(id: string) { const i = this.get(id); if (!i) throw new KbError('Knowledge item not found', 404); return i; }
}

/**
 * Parse a wrap-up synthesis into knowledge proposals (no model call). Bullets under known headings
 * become items; every item cites the synthesis message.
 */
export function proposalsFromSynthesis(markdown: string): { kind: KbKind; title: string; body: string }[] {
  const headingKinds: [RegExp, KbKind][] = [
    [/proposed decisions?|decisions?/i, 'decision'],
    [/open questions?|unresolved questions?/i, 'question'],
    [/disagreements?|differences of opinion/i, 'disagreement'],
    [/conclusions?|findings?/i, 'discovery'],
    [/rejected|alternatives considered/i, 'rejected'],
    [/next steps?/i, 'status'],
  ];
  const out: { kind: KbKind; title: string; body: string }[] = [];
  let kind: KbKind | null = null;
  let current: { kind: KbKind; title: string; body: string } | null = null;
  const flush = () => { if (current) out.push({ ...current, body: current.body.trim() }); current = null; };
  for (const line of markdown.split('\n')) {
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      flush();
      kind = headingKinds.find(([re]) => re.test(h[1]))?.[1] ?? null;
      continue;
    }
    if (!kind) continue;
    const b = line.match(/^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (b) {
      flush();
      const text = b[1].trim();
      // "**Title**: details" / "**Title** — details" → title + body; other bold usage stays part of the title.
      const m = text.match(/^\*\*(.+?)\*\*\s*(?::|—|–|-\s)\s*(.*)$/);
      const title = (m ? m[1] : text).replace(/[*_`]/g, '').slice(0, 200);
      current = { kind, title, body: m ? m[2] : (text.length > 200 ? text : '') };
    } else if (current && line.trim()) {
      current.body += `\n${line.trim()}`;
    }
  }
  flush();
  return out.filter(i => i.title.length > 2);
}
