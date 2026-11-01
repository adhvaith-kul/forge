// The CTO's durable state (docs/ORCHESTRATOR.md §3.2): settings and session, the wake queue, its chat, and the
// memory tables the owner can inspect (decisions, notes with an audit log, questions, status posts).
// Everything here is plain records written by explicit tool calls or owner actions. Nothing is summarised.
import { json, newId, nowIso, tx, type Db } from '../../db/index.ts';
import { isCreditModel } from '../../providers/claude-cli/models.ts';

type Row = Record<string, any>;

export const NOTE_MAX_CHARS = 2000;
export const NOTE_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
export const DEFAULT_CTO_MODEL = 'claude-opus-5-5';
export const DEFAULT_CTO_EFFORT = 'high';

export class CtoError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export const CTO_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** Validates the CTO's model and effort (also used for the app-wide default in Settings). Throws CtoError. */
export function checkCtoChoice(p: { model?: string; effort?: string }) {
  if (p.model !== undefined) {
    if (!/^[A-Za-z0-9._:[\]-]{1,100}$/.test(p.model)) throw new CtoError('Invalid model id.');
    if (isCreditModel(p.model)) throw new CtoError(`Model ${p.model} may bill usage credits; the CTO never uses it.`);
  }
  if (p.effort !== undefined && !CTO_EFFORTS.includes(p.effort)) throw new CtoError('effort must be low, medium, high, xhigh or max.');
}

export interface CtoState {
  projectId: string; model: string; effort: string; maxCompactions: number | null; repoId: string | null;
  sessionId: string | null; generation: number; compactions: number; rotateReason: string | null; donePhases: string[];
  lastError: string | null; updatedAt: string;
}
export type CtoEventKind =
  | 'owner_message' | 'discussion_mention' | 'worker_finished' | 'worker_failed' | 'worker_waiting'
  | 'review_verdict' | 'ci_completed' | 'question_answered' | 'schedule'
  // O3: the ticket procedure reports each step (all written by the app from recorded facts).
  | 'review_failed' | 'attempt_failed' | 'ticket_escalated' | 'ticket_paused' | 'merge_readiness'
  // O4: merges (by the CTO or the owner), refusals at the re-check, the owner's rejections and reverts.
  | 'merged' | 'merge_refused' | 'merge_rejected' | 'merge_reverted'
  // S4: specialists. QA tests ready (red check passed) or failed; a worker's change to the QA tests undone; the writer's output.
  | 'qa_ready' | 'qa_failed' | 'qa_tests_protected' | 'writer_done'
  // Build → Define feedback (§2.2a): a worker's typed spec gaps; the owner resolved a blocked item without a question.
  | 'spec_gap_reported' | 'block_resolved'
  // §3.7f: an output sent back only to resolve conflicts with the moved base; the free conflict reworks in a row used up.
  | 'conflict_rework' | 'conflict_rework_limit';
export interface CtoEvent { seq: number; projectId: string; kind: CtoEventKind; payload: Record<string, any>; createdAt: string; turnId: string | null; deliveredAt: string | null }
export interface CtoTurn { id: string; projectId: string; rootId: string; sessionId: string; fresh: boolean; startSeq: number; status: 'running' | 'done' | 'failed'; createdAt: string; endedAt: string | null }
export interface CtoMessage { id: string; projectId: string; role: 'owner' | 'cto' | 'app'; text: string; turnId: string | null; createdAt: string }
export interface Decision { id: string; projectId: string; text: string; rationale: string; decidedBy: 'owner' | 'cto'; pinned: boolean; supersedes: string | null; supersededBy: string | null; turnId: string | null; createdAt: string }
export interface Note { key: string; body: string; updatedBy: 'owner' | 'cto'; updatedAt: string }
export interface NoteLog { seq: number; key: string; before: string | null; after: string | null; actor: string; turnId: string | null; at: string }
export interface Question { id: string; projectId: string; text: string; options: string[]; blocksTickets: string[]; /** superseded: closed without an answer because another question about the same blocked item was answered (supersededBy). */
  status: 'open' | 'answered' | 'superseded'; answerOption: number | null; answerText: string | null; turnId: string | null; createdAt: string; answeredAt: string | null;
  supersededBy: string | null }
export interface StatusPost { id: string; projectId: string; text: string; turnId: string | null; eventSeqs: number[]; createdAt: string }
export interface ReviewRequest { id: string; projectId: string; ticketId: string; harness: string; model: string; effort: string | null; status: string; turnId: string | null; createdAt: string }

const mapState = (r: Row): CtoState => ({ projectId: r.project_id, model: r.model, effort: r.effort, maxCompactions: r.max_compactions, repoId: r.repo_id,
  sessionId: r.session_id, generation: r.generation, compactions: r.compactions, rotateReason: r.rotate_reason, donePhases: json(r.done_phases, []),
  lastError: r.last_error, updatedAt: r.updated_at });
const mapEvent = (r: Row): CtoEvent => ({ seq: r.seq, projectId: r.project_id, kind: r.kind, payload: json(r.payload, {}), createdAt: r.created_at, turnId: r.turn_id, deliveredAt: r.delivered_at });
const mapTurn = (r: Row): CtoTurn => ({ id: r.id, projectId: r.project_id, rootId: r.root_id, sessionId: r.session_id, fresh: !!r.fresh, startSeq: r.start_seq, status: r.status, createdAt: r.created_at, endedAt: r.ended_at });
const mapMessage = (r: Row): CtoMessage => ({ id: r.id, projectId: r.project_id, role: r.role, text: r.text, turnId: r.turn_id, createdAt: r.created_at });
const mapDecision = (r: Row): Decision => ({ id: r.id, projectId: r.project_id, text: r.text, rationale: r.rationale, decidedBy: r.decided_by, pinned: !!r.pinned,
  supersedes: r.supersedes, supersededBy: r.superseded_by, turnId: r.turn_id, createdAt: r.created_at });
const mapQuestion = (r: Row): Question => ({ id: r.id, projectId: r.project_id, text: r.text, options: json(r.options, []), blocksTickets: json(r.blocks_tickets, []),
  status: r.status, answerOption: r.answer_option, answerText: r.answer_text, turnId: r.turn_id, createdAt: r.created_at, answeredAt: r.answered_at,
  supersededBy: r.superseded_by ?? null });
/** Why an answer to a question that is not open is refused. */
export const closedMessage = (q: Question) => q.status === 'superseded'
  ? `This question was closed: question ${q.supersededBy} about the same blocked item was answered.` : 'This question was already answered.';
const mapPost = (r: Row): StatusPost => ({ id: r.id, projectId: r.project_id, text: r.text, turnId: r.turn_id, eventSeqs: json(r.event_seqs, []), createdAt: r.created_at });
const mapReview = (r: Row): ReviewRequest => ({ id: r.id, projectId: r.project_id, ticketId: r.ticket_id, harness: r.harness, model: r.model, effort: r.effort,
  status: r.status, turnId: r.turn_id, createdAt: r.created_at });

export class CtoMemory {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  // ------------------------------------------------------------------------------------ settings and session

  state(projectId: string): CtoState {
    this.db.prepare('INSERT OR IGNORE INTO cto_state (project_id, updated_at) VALUES (?, ?)').run(projectId, nowIso());
    return mapState(this.db.prepare('SELECT * FROM cto_state WHERE project_id=?').get(projectId) as Row);
  }
  patchState(projectId: string, p: Partial<Omit<CtoState, 'projectId' | 'updatedAt'>>): CtoState {
    const cur = this.state(projectId);
    const n = { ...cur, ...Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined)) } as CtoState;
    this.db.prepare(`UPDATE cto_state SET model=?, effort=?, max_compactions=?, repo_id=?, session_id=?, generation=?, compactions=?, rotate_reason=?,
      done_phases=?, last_error=?, updated_at=? WHERE project_id=?`).run(n.model, n.effort, n.maxCompactions, n.repoId, n.sessionId, n.generation,
      n.compactions, n.rotateReason, JSON.stringify(n.donePhases), n.lastError, nowIso(), projectId);
    return this.state(projectId);
  }

  // ------------------------------------------------------------------------------------ wake queue

  /** Queues one event. A repeated dedupe key is ignored (returns undefined), so each fact is delivered once. */
  enqueue(projectId: string, kind: CtoEventKind, payload: Record<string, unknown>, dedupeKey?: string): CtoEvent | undefined {
    const r = this.db.prepare('INSERT OR IGNORE INTO cto_events (project_id, kind, payload, dedupe_key, created_at) VALUES (?,?,?,?,?)')
      .run(projectId, kind, JSON.stringify(payload), dedupeKey ?? null, nowIso());
    if (!r.changes) return undefined;
    return mapEvent(this.db.prepare('SELECT * FROM cto_events WHERE seq=?').get(Number(r.lastInsertRowid)) as Row);
  }
  pending(projectId: string): CtoEvent[] {
    return this.db.prepare('SELECT * FROM cto_events WHERE project_id=? AND turn_id IS NULL ORDER BY seq').all(projectId).map(mapEvent);
  }
  /** Marks every pending event as delivered to this turn, atomically. Each event can be claimed by exactly one turn. */
  claim(projectId: string, turnId: string): CtoEvent[] {
    return tx(this.db, () => {
      const evs = this.pending(projectId);
      const at = nowIso();
      for (const e of evs) this.db.prepare('UPDATE cto_events SET turn_id=?, delivered_at=? WHERE seq=? AND turn_id IS NULL').run(turnId, at, e.seq);
      return evs.map(e => ({ ...e, turnId, deliveredAt: at }));
    });
  }
  events(projectId: string, opts: { turnId?: string; limit?: number } = {}): CtoEvent[] {
    if (opts.turnId) return this.db.prepare('SELECT * FROM cto_events WHERE turn_id=? ORDER BY seq').all(opts.turnId).map(mapEvent);
    return this.db.prepare('SELECT * FROM (SELECT * FROM cto_events WHERE project_id=? ORDER BY seq DESC LIMIT ?) ORDER BY seq')
      .all(projectId, opts.limit ?? 200).map(mapEvent);
  }
  projectsWithPending(): string[] {
    return (this.db.prepare('SELECT DISTINCT project_id FROM cto_events WHERE turn_id IS NULL').all() as Row[]).map(r => r.project_id);
  }

  // ------------------------------------------------------------------------------------ turns

  beginTurn(t: { id: string; projectId: string; rootId: string; sessionId: string; fresh: boolean; startSeq: number }) {
    this.db.prepare('INSERT INTO cto_turns (id, project_id, root_id, session_id, fresh, start_seq, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(t.id, t.projectId, t.rootId, t.sessionId, t.fresh ? 1 : 0, t.startSeq, 'running', nowIso());
  }
  endTurn(id: string, status: 'done' | 'failed') { this.db.prepare("UPDATE cto_turns SET status=?, ended_at=? WHERE id=? AND status='running'").run(status, nowIso(), id); }
  turn(id: string): CtoTurn | undefined { const r = this.db.prepare('SELECT * FROM cto_turns WHERE id=?').get(id); return r ? mapTurn(r as Row) : undefined; }
  turns(projectId: string, limit = 50): CtoTurn[] {
    return this.db.prepare('SELECT * FROM (SELECT rowid r, * FROM cto_turns WHERE project_id=? ORDER BY rowid DESC LIMIT ?) ORDER BY r').all(projectId, limit).map(mapTurn);
  }
  /** Turns left running by a crash or restart are closed as failed (their events were already delivered). */
  failRunningTurns(): number { return Number(this.db.prepare("UPDATE cto_turns SET status='failed', ended_at=? WHERE status='running'").run(nowIso()).changes); }

  // ------------------------------------------------------------------------------------ chat

  addMessage(projectId: string, role: CtoMessage['role'], text: string, turnId?: string | null): CtoMessage {
    const id = newId('cm_');
    this.db.prepare('INSERT INTO cto_messages (id, project_id, role, text, turn_id, created_at) VALUES (?,?,?,?,?,?)').run(id, projectId, role, text, turnId ?? null, nowIso());
    return mapMessage(this.db.prepare('SELECT * FROM cto_messages WHERE id=?').get(id) as Row);
  }
  messages(projectId: string, limit = 200): CtoMessage[] {
    return this.db.prepare('SELECT * FROM (SELECT rowid r, * FROM cto_messages WHERE project_id=? ORDER BY rowid DESC LIMIT ?) ORDER BY r').all(projectId, limit).map(mapMessage);
  }

  // ------------------------------------------------------------------------------------ decisions

  recordDecision(projectId: string, d: { text: string; rationale?: string; decidedBy: 'owner' | 'cto'; pinned?: boolean; supersedes?: string; turnId?: string | null }): Decision {
    const text = d.text.trim();
    if (!text) throw new CtoError('A decision needs text.');
    if (text.length > 2000 || (d.rationale ?? '').length > 4000) throw new CtoError('Decision text is limited to 2000 characters and rationale to 4000.');
    return tx(this.db, () => {
      if (d.supersedes) {
        const old = this.decision(d.supersedes);
        if (!old || old.projectId !== projectId) throw new CtoError(`Decision ${d.supersedes} not found.`, 404);
        if (old.supersededBy) throw new CtoError(`Decision ${d.supersedes} was already superseded by ${old.supersededBy}.`, 409);
        if (old.decidedBy === 'owner' && d.decidedBy === 'cto') throw new CtoError('The CTO cannot supersede a decision the owner made; ask the owner with question_ask.', 403);
      }
      const id = newId('dec_');
      this.db.prepare('INSERT INTO cto_decisions (id, project_id, text, rationale, decided_by, pinned, supersedes, turn_id, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, projectId, text, d.rationale?.trim() ?? '', d.decidedBy, d.pinned ? 1 : 0, d.supersedes ?? null, d.turnId ?? null, nowIso());
      if (d.supersedes) this.db.prepare('UPDATE cto_decisions SET superseded_by=? WHERE id=?').run(id, d.supersedes);
      return this.decision(id)!;
    });
  }
  decision(id: string): Decision | undefined { const r = this.db.prepare('SELECT * FROM cto_decisions WHERE id=?').get(id); return r ? mapDecision(r as Row) : undefined; }
  decisions(projectId: string): Decision[] { return this.db.prepare('SELECT * FROM cto_decisions WHERE project_id=? ORDER BY created_at, rowid').all(projectId).map(mapDecision); }
  setPinned(id: string, pinned: boolean): Decision {
    const d = this.decision(id); if (!d) throw new CtoError('Decision not found.', 404);
    this.db.prepare('UPDATE cto_decisions SET pinned=? WHERE id=?').run(pinned ? 1 : 0, id);
    return this.decision(id)!;
  }

  // ------------------------------------------------------------------------------------ notes

  notes(projectId: string): Note[] {
    return (this.db.prepare('SELECT * FROM cto_notes WHERE project_id=? ORDER BY key').all(projectId) as Row[])
      .map(r => ({ key: r.key, body: r.body, updatedBy: r.updated_by, updatedAt: r.updated_at }));
  }
  /** Writes (or, with an empty body, deletes) one note. Every change is logged with before/after. */
  writeNote(projectId: string, key: string, body: string, actor: 'owner' | 'cto', turnId?: string | null): Note | null {
    if (!NOTE_KEY.test(key)) throw new CtoError('Note keys are 1–64 letters, digits, ".", "_" or "-".');
    if (body.length > NOTE_MAX_CHARS) throw new CtoError(`A note is limited to ${NOTE_MAX_CHARS} characters (got ${body.length}). Split it or shorten it.`);
    return tx(this.db, () => {
      const cur = this.db.prepare('SELECT body FROM cto_notes WHERE project_id=? AND key=?').get(projectId, key) as Row | undefined;
      const at = nowIso();
      if (!body.trim()) {
        if (!cur) return null;
        this.db.prepare('DELETE FROM cto_notes WHERE project_id=? AND key=?').run(projectId, key);
      } else {
        this.db.prepare(`INSERT INTO cto_notes (project_id, key, body, updated_by, updated_at) VALUES (?,?,?,?,?)
          ON CONFLICT(project_id, key) DO UPDATE SET body=excluded.body, updated_by=excluded.updated_by, updated_at=excluded.updated_at`).run(projectId, key, body, actor, at);
      }
      this.db.prepare('INSERT INTO cto_notes_log (project_id, key, before, after, actor, turn_id, at) VALUES (?,?,?,?,?,?,?)')
        .run(projectId, key, cur?.body ?? null, body.trim() ? body : null, actor, turnId ?? null, at);
      return body.trim() ? this.notes(projectId).find(n => n.key === key)! : null;
    });
  }
  notesLog(projectId: string): NoteLog[] {
    return (this.db.prepare('SELECT * FROM cto_notes_log WHERE project_id=? ORDER BY seq').all(projectId) as Row[])
      .map(r => ({ seq: r.seq, key: r.key, before: r.before, after: r.after, actor: r.actor, turnId: r.turn_id, at: r.at }));
  }

  // ------------------------------------------------------------------------------------ questions

  ask(projectId: string, q: { text: string; options?: string[]; blocksTickets?: string[]; turnId?: string | null }): Question {
    const text = q.text.trim();
    if (!text) throw new CtoError('A question needs text.');
    const options = (q.options ?? []).map(o => String(o).trim()).filter(Boolean);
    if (options.length > 6 || options.some(o => o.length > 300)) throw new CtoError('At most 6 options of up to 300 characters each.');
    const id = newId('q_');
    this.db.prepare('INSERT INTO cto_questions (id, project_id, text, options, blocks_tickets, turn_id, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, projectId, text, JSON.stringify(options), JSON.stringify(q.blocksTickets ?? []), q.turnId ?? null, nowIso());
    return this.question(id)!;
  }
  question(id: string): Question | undefined { const r = this.db.prepare('SELECT * FROM cto_questions WHERE id=?').get(id); return r ? mapQuestion(r as Row) : undefined; }
  questions(projectId: string, status?: Question['status']): Question[] {
    return this.db.prepare(`SELECT * FROM cto_questions WHERE project_id=? ${status ? 'AND status=?' : ''} ORDER BY created_at, rowid`)
      .all(...(status ? [projectId, status] : [projectId])).map(mapQuestion);
  }
  /** The owner answers with one of the options (by index), free text, or both. */
  answer(id: string, a: { option?: number; text?: string }): Question {
    const q = this.question(id);
    if (!q) throw new CtoError('Question not found.', 404);
    if (q.status !== 'open') throw new CtoError(closedMessage(q), 409);
    const option = a.option ?? null;
    if (option !== null && (!Number.isInteger(option) || option < 0 || option >= q.options.length)) throw new CtoError('No such option.');
    const text = a.text?.trim() || null;
    if (option === null && !text) throw new CtoError('Choose an option or write an answer.');
    this.db.prepare("UPDATE cto_questions SET status='answered', answer_option=?, answer_text=?, answered_at=? WHERE id=?").run(option, text, nowIso(), id);
    return this.question(id)!;
  }
  /** Closes an open question without an answer: another question about the same blocked item was answered (§2.2a). */
  supersede(id: string, by: string): boolean {
    return Number(this.db.prepare("UPDATE cto_questions SET status='superseded', superseded_by=?, answered_at=? WHERE id=? AND status='open'").run(by, nowIso(), id).changes) > 0;
  }

  // ------------------------------------------------------------------------------------ status posts

  post(projectId: string, text: string, turnId: string | null, eventSeqs: number[]): StatusPost {
    const t = text.trim();
    if (!t) throw new CtoError('A status post needs text.');
    if (t.length > 4000) throw new CtoError('Status posts are limited to 4000 characters.');
    const id = newId('sp_');
    this.db.prepare('INSERT INTO cto_status_posts (id, project_id, text, turn_id, event_seqs, created_at) VALUES (?,?,?,?,?,?)')
      .run(id, projectId, t, turnId, JSON.stringify(eventSeqs), nowIso());
    return mapPost(this.db.prepare('SELECT * FROM cto_status_posts WHERE id=?').get(id) as Row);
  }
  posts(projectId: string, limit = 50): StatusPost[] {
    return this.db.prepare('SELECT * FROM (SELECT rowid r, * FROM cto_status_posts WHERE project_id=? ORDER BY rowid DESC LIMIT ?) ORDER BY r').all(projectId, limit).map(mapPost);
  }

  // ------------------------------------------------------------------------------------ review requests (executed in O3)

  requestReview(projectId: string, r: { ticketId: string; harness: string; model: string; effort?: string; turnId?: string | null }): ReviewRequest {
    const id = newId('rr_');
    this.db.prepare('INSERT INTO cto_review_requests (id, project_id, ticket_id, harness, model, effort, turn_id, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(id, projectId, r.ticketId, r.harness, r.model, r.effort ?? null, r.turnId ?? null, nowIso());
    return mapReview(this.db.prepare('SELECT * FROM cto_review_requests WHERE id=?').get(id) as Row);
  }
  reviewRequests(projectId: string): ReviewRequest[] {
    return this.db.prepare('SELECT * FROM cto_review_requests WHERE project_id=? ORDER BY created_at, rowid').all(projectId).map(mapReview);
  }

  // ------------------------------------------------------------------------------------ discussion mentions

  recordMention(projectId: string, discussionId: string, messageId: string) {
    this.db.prepare('INSERT OR IGNORE INTO cto_discussion_mentions (message_id, project_id, discussion_id, created_at) VALUES (?,?,?,?)').run(messageId, projectId, discussionId, nowIso());
  }
  mention(messageId: string): { messageId: string; projectId: string; discussionId: string; replyMessageId: string | null } | undefined {
    const r = this.db.prepare('SELECT * FROM cto_discussion_mentions WHERE message_id=?').get(messageId) as Row | undefined;
    return r ? { messageId: r.message_id, projectId: r.project_id, discussionId: r.discussion_id, replyMessageId: r.reply_message_id } : undefined;
  }
  markMentionReplied(messageId: string, replyId: string) {
    this.db.prepare('UPDATE cto_discussion_mentions SET reply_message_id=? WHERE message_id=?').run(replyId, messageId);
  }
}
