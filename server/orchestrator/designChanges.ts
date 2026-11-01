// Design changes in Build (docs/ORCHESTRATOR.md §3.7c). The approved design is binding for a ticket whose roadmap item
// links it: the worker's brief states it as binding, and the CTO's free-text instructions and messages are delivered
// under that rule. Nothing reads the CTO's text to detect a contradiction; instead the only way to change a linked design
// is this explicit request, which becomes an owner question with two fixed options:
//   option 0 "Approve this change to the design"  → approved: it joins the binding design (worker brief, reviewers)
//   option 1 "Keep the approved design"           → rejected: the design stays as approved
// A request is decided only by choosing one of the options (a free-text-only answer is refused).
import { newId, nowIso, type Db } from '../db/index.ts';
import { untrusted } from '../core/tools.ts';

export const DESIGN_CHANGE_OPTIONS = ['Approve this change to the design', 'Keep the approved design'] as const;

export interface DesignChange {
  id: string; projectId: string; ticketId: string; itemId: string; change: string; reason: string; questionId: string;
  status: 'pending' | 'approved' | 'rejected'; ownerNote: string | null; createdAt: string; decidedAt: string | null;
}

type Row = Record<string, any>;
const map = (r: Row): DesignChange => ({ id: r.id, projectId: r.project_id, ticketId: r.ticket_id, itemId: r.item_id, change: r.change, reason: r.reason,
  questionId: r.question_id, status: r.status, ownerNote: r.owner_note ?? null, createdAt: r.created_at, decidedAt: r.decided_at ?? null });

export class DesignChanges {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  record(c: { projectId: string; ticketId: string; itemId: string; change: string; reason: string; questionId: string }): DesignChange {
    const id = newId('dc_');
    this.db.prepare('INSERT INTO design_changes (id, project_id, ticket_id, item_id, change, reason, question_id, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, c.projectId, c.ticketId, c.itemId, c.change, c.reason, c.questionId, nowIso());
    return this.get(id)!;
  }
  get(id: string): DesignChange | undefined { const r = this.db.prepare('SELECT * FROM design_changes WHERE id=?').get(id); return r ? map(r as Row) : undefined; }
  forQuestion(questionId: string): DesignChange | undefined {
    const r = this.db.prepare('SELECT * FROM design_changes WHERE question_id=?').get(questionId);
    return r ? map(r as Row) : undefined;
  }
  forTicket(ticketId: string, status?: DesignChange['status']): DesignChange[] {
    return this.db.prepare(`SELECT * FROM design_changes WHERE ticket_id=? ${status ? 'AND status=?' : ''} ORDER BY created_at, rowid`)
      .all(...(status ? [ticketId, status] : [ticketId])).map(r => map(r as Row));
  }
  /** The owner's answer: option 0 approves, option 1 keeps the design (fixed mapping, DESIGN_CHANGE_OPTIONS). */
  decide(questionId: string, option: number, note: string | null): DesignChange {
    const c = this.forQuestion(questionId);
    if (!c) throw new Error('Not a design change request.');
    if (option !== 0 && option !== 1) throw new Error('Choose one of the two options.');
    this.db.prepare("UPDATE design_changes SET status=?, owner_note=?, decided_at=? WHERE id=? AND status='pending'").run(option === 0 ? 'approved' : 'rejected', note, nowIso(), c.id);
    return this.get(c.id)!;
  }
}

/** How approved changes read wherever the binding design is shown (worker brief, findings, reviewers). */
export function renderApprovedChanges(changes: DesignChange[]): string {
  if (!changes.length) return '';
  return `Changes to the design the owner approved for this ticket (binding, part of the design):\n${changes
    .map(c => `- ${c.decidedAt?.slice(0, 10) ?? ''} ${untrusted('design-change', c.change)}${c.ownerNote ? ` (the owner's note: ${c.ownerNote})` : ''}`).join('\n')}`;
}
