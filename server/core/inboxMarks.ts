// The owner's marks on Inbox items (docs/DESIGN.md → Inbox, Linear's Inbox): Snooze until a time, or Dismiss. A mark is
// keyed by the item's stable id (`<kind>:<record id>`, server/http/api-inbox.ts) and lasts only while the item waits: once
// the item clears, its mark is deleted, so the same item coming back later is shown again. Which kinds may be dismissed
// is the fixed table below — never decided from an item's text.
import { nowIso, type Db } from '../db/index.ts';
import type { InboxKind } from '../http/api-inbox.ts';

/**
 * Whether the owner may dismiss an item of each kind. Approvals, merges and questions that block an agent can never be
 * dismissed: they clear only when the owner acts on them (snoozing them is allowed). The rest are notices of a state the
 * owner may choose to leave as it is.
 */
export const DISMISSABLE: Record<InboxKind, boolean> = {
  chapter_title: false,     // an approval: the owner confirms, edits or skips the title
  document_version: false,  // an approval
  design_version: false,    // an approval
  knowledge: false,         // an approval: Approve or Reject
  decision: false,          // a blocking question (the decision card has its own Dismiss, which tells the agent)
  cto_question: false,      // a blocking question
  worker_input: false,      // a blocking question: the agent waits for the reply
  merge: false,             // a merge
  ticket_escalated: false,  // the ticket waits for the owner
  agent_failed: true,       // a notice (dismissing it is the existing Dismiss of the failed agent)
  account: true,            // a notice: Settings › Accounts still shows the state
  budget: true,             // a notice: Work stays paused; Build settings › Budget still shows it
};

export interface InboxMark { itemId: string; snoozedUntil: string | null; dismissedAt: string | null }

export class InboxMarkError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

type Row = Record<string, any>;

export class InboxMarks {
  private readonly db: Db;
  constructor(db: Db) { this.db = db; }

  /** A project's marks by item id. */
  list(projectId: string): Map<string, InboxMark> {
    const rows = this.db.prepare('SELECT item_id, snoozed_until, dismissed_at FROM inbox_marks WHERE project_id=?').all(projectId) as Row[];
    return new Map(rows.map(r => [r.item_id, { itemId: r.item_id, snoozedUntil: r.snoozed_until, dismissedAt: r.dismissed_at }]));
  }

  /** Hide the item until `until` (an ISO time in the future). Replaces an earlier snooze. */
  snooze(projectId: string, itemId: string, until: string, now = new Date()) {
    const at = Date.parse(until);
    if (!Number.isFinite(at)) throw new InboxMarkError('until must be a date and time.');
    if (at <= now.getTime()) throw new InboxMarkError('Choose a time in the future to snooze until.');
    this.db.prepare(`INSERT INTO inbox_marks (project_id, item_id, snoozed_until, dismissed_at, created_at) VALUES (?, ?, ?, NULL, ?)
      ON CONFLICT(project_id, item_id) DO UPDATE SET snoozed_until=excluded.snoozed_until, dismissed_at=NULL`).run(projectId, itemId, new Date(at).toISOString(), nowIso());
  }

  /** Show a snoozed item again now. */
  unsnooze(projectId: string, itemId: string) {
    this.db.prepare('DELETE FROM inbox_marks WHERE project_id=? AND item_id=? AND dismissed_at IS NULL').run(projectId, itemId);
  }

  /** Hide the item while it keeps waiting. The caller checks the kind against DISMISSABLE. */
  dismiss(projectId: string, itemId: string) {
    this.db.prepare(`INSERT INTO inbox_marks (project_id, item_id, snoozed_until, dismissed_at, created_at) VALUES (?, ?, NULL, ?, ?)
      ON CONFLICT(project_id, item_id) DO UPDATE SET snoozed_until=NULL, dismissed_at=excluded.dismissed_at`).run(projectId, itemId, nowIso(), nowIso());
  }

  /** Delete the marks of items that no longer wait, and snoozes whose time has come. */
  prune(projectId: string, waiting: ReadonlySet<string>, now = new Date()) {
    for (const m of this.list(projectId).values()) {
      const due = m.snoozedUntil !== null && Date.parse(m.snoozedUntil) <= now.getTime();
      if (!waiting.has(m.itemId) || due) this.db.prepare('DELETE FROM inbox_marks WHERE project_id=? AND item_id=?').run(projectId, m.itemId);
    }
  }
}
