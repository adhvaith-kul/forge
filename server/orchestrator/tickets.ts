// Tickets: one per Ready roadmap leaf. State changes only through the pure attempt procedure (attempts.ts);
// each change is logged with before/after, and roadmap effects are applied as the orchestrator actor, so
// the roadmap's own permission rules (ready → in_progress → in_review → done, done needs evidence) still hold.
import { json, newId, nowIso, tx, type Db } from '../db/index.ts';
import { BLOCK_TRANSITIONS, RoadmapError, indexNodes, unfinishedDependencies, type Roadmap } from '../core/roadmap.ts';
import { initialTicketState, transition, type Effect, type TicketEvent, type TicketState } from './attempts.ts';

export interface Ticket {
  id: string; projectId: string; roadmapItemId: string; title: string; state: TicketState;
  /** Written by the CTO (ticket_create / ticket_update); given to every worker on the ticket. */
  instructions: string;
  escalation: EscalationPackage | null; createdAt: string; updatedAt: string;
  /** The owner (or the CTO) marked this ticket "needs owner": it is never merge-eligible (§6.5). */
  needsOwner: boolean;
  /** What the controller redoes when the current pause ends (set together with the pause). */
  resumeAction: ResumeAction | null;
  /** 'step': cut from a Ready roadmap step. 'docs': the technical writer's docs update after merges (never moves roadmap items). */
  kind: TicketKind;
  /** Docs tickets: the merge commits (and their tickets) the update covers. */
  docsSources: { ticketId: string; mergeCommit: string }[];
  /** The CTO explicitly asked for the security reviewer on this ticket. */
  securityRequested: boolean;
}
export type TicketKind = 'step' | 'docs';

/**
 * The inheritance rule for docs tickets (docs/ORCHESTRATOR.md §3.7b). Copied from the merged tickets: the project, the
 * first one's roadmap item (context only) and the merges. Never copied — each starts at these values: "needs owner"
 * (an owner-merge flag belongs to the reviewed code change, not to its documentation), the CTO's security request and
 * the ticket instructions. The owner (or the CTO) can still set "needs owner" on the docs ticket itself.
 */
export const DOCS_TICKET_FIELDS = { needsOwner: false, securityRequested: false, instructions: '' } as const;
export type ResumeAction =
  | { type: 'run_checks' }
  | { type: 'request_reviews' }
  | { type: 'resume_worker'; message: string };
export interface Attempt {
  id: string; ticketId: string; number: number; workerNodeId: string | null; worktreePath: string | null; branch: string | null;
  baseSha: string | null; outcome: 'approved' | 'failed' | null; failureReason: string | null; findings: string[];
  createdAt: string; endedAt: string | null;
  gitDir: string | null; harness: 'claude_code' | 'codex' | null; model: string | null; effort: string | null; prompt: string | null;
  /** The CTO's token_cap for this attempt's workers (worker_spawn), or null. Stored so it survives restarts. */
  tokenCap: number | null;
}
export interface EscalationPackage { reason: string; at: string; attempts: { number: number; outcome: string | null; failureReason: string | null; findings: string[]; branch: string | null }[] }
export interface LogEntry { seq: number; event: TicketEvent; before: TicketState; after: TicketState; at: string }

type Row = Record<string, any>;
const mapTicket = (r: Row): Ticket => ({ id: r.id, projectId: r.project_id, roadmapItemId: r.roadmap_item_id, title: r.title, instructions: r.instructions ?? '',
  state: { ...initialTicketState(), ...json(r.state, {}) }, escalation: json(r.escalation, null), createdAt: r.created_at, updatedAt: r.updated_at,
  needsOwner: r.needs_owner === 1, resumeAction: json(r.resume_action, null), kind: r.kind === 'docs' ? 'docs' : 'step',
  docsSources: json(r.docs_sources, []), securityRequested: r.security_requested === 1 });
const mapAttempt = (r: Row): Attempt => ({ id: r.id, ticketId: r.ticket_id, number: r.number, workerNodeId: r.worker_node_id,
  worktreePath: r.worktree_path, branch: r.branch, baseSha: r.base_sha, outcome: r.outcome, failureReason: r.failure_reason,
  findings: json(r.findings, []), createdAt: r.created_at, endedAt: r.ended_at,
  gitDir: r.git_dir ?? null, harness: r.harness ?? null, model: r.model ?? null, effort: r.effort ?? null, prompt: r.prompt ?? null, tokenCap: r.token_cap ?? null });

export class TicketError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export class Tickets {
  readonly db: Db;
  readonly roadmap: Roadmap;
  onChange: (t: Ticket) => void = () => {};
  /**
   * Every applied event's side effects, after its transaction commits, whoever applied it (CTO tools, the controller,
   * the owner). The controller performs them; create_worktree/spawn_worker are done by the CTO's worker_spawn itself.
   */
  readonly effectListeners: ((t: Ticket, effects: Effect[], event: TicketEvent) => void)[] = [];
  /** Every new ticket, after its transaction commits (the QA specialist starts here). */
  readonly createListeners: ((t: Ticket) => void)[] = [];
  constructor(db: Db, roadmap: Roadmap) { this.db = db; this.roadmap = roadmap; }

  get(id: string): Ticket | undefined { const r = this.db.prepare('SELECT * FROM tickets WHERE id=?').get(id); return r ? mapTicket(r) : undefined; }
  list(projectId: string): Ticket[] { return this.db.prepare('SELECT * FROM tickets WHERE project_id=? ORDER BY created_at').all(projectId).map(mapTicket); }
  attempts(ticketId: string): Attempt[] { return this.db.prepare('SELECT * FROM ticket_attempts WHERE ticket_id=? ORDER BY number').all(ticketId).map(mapAttempt); }
  log(ticketId: string): LogEntry[] {
    return this.db.prepare('SELECT * FROM ticket_log WHERE ticket_id=? ORDER BY seq').all(ticketId)
      .map((r: Row) => ({ seq: r.seq, event: json(r.event, {} as TicketEvent), before: json(r.before, initialTicketState()), after: json(r.after, initialTicketState()), at: r.at }));
  }

  /** A ticket is cut from a Ready leaf item that has no open ticket. */
  create(projectId: string, roadmapItemId: string, title?: string): Ticket {
    const t = tx(this.db, () => {
      const item = this.roadmap.item(roadmapItemId);
      if (!item || item.deletedAt || item.projectId !== projectId) throw new TicketError('Roadmap item not found.', 404);
      if (item.status !== 'ready') throw new TicketError(`Only Ready items become tickets ("${item.title}" is ${item.status.replace('_', ' ')}).`, 409);
      if (item.blocked) throw new TicketError(`"${item.title}" is blocked (${item.blocked.reason.replace('_', ' ')}): it waits for the owner's answer${item.blocked.questionId ? ` to question ${item.blocked.questionId}` : ''}.`, 409);
      const kids = this.db.prepare('SELECT 1 FROM roadmap_items WHERE parent_id=? AND deleted_at IS NULL LIMIT 1').get(roadmapItemId);
      if (kids) throw new TicketError('Tickets are cut from leaf items; this item has sub-items.', 409);
      const open = this.list(projectId).find(t => t.roadmapItemId === roadmapItemId && !['merged', 'cancelled'].includes(t.state.phase));
      if (open) throw new TicketError('This item already has an open ticket.', 409);
      // Dependencies first (roadmap.ts unfinishedDependencies, the rule Plan's "Blocked by" shows): a step is not started
      // while anything it depends on is unfinished. The refusal names each one, so the CTO (and the owner) see why.
      const nodes = indexNodes(this.roadmap.tree(projectId));
      const waiting = unfinishedDependencies(item, nodes).map(d => nodes.get(d)!);
      if (waiting.length) {
        throw new TicketError(`"${item.title}" depends on unfinished work: ${waiting.map(w => `"${w.title}" (${w.effectiveStatus.replace('_', ' ')})`).join(', ')}. `
          + 'Its ticket can be cut once every dependency is Done (or the owner removes the dependency in Plan).', 409);
      }
      const id = newId('t_'); const now = nowIso();
      this.db.prepare('INSERT INTO tickets (id, project_id, roadmap_item_id, title, state, created_at, updated_at) VALUES (?,?,?,?,?,?,?)')
        .run(id, projectId, roadmapItemId, title?.trim() || item.title, JSON.stringify(initialTicketState()), now, now);
      return this.get(id)!;
    });
    for (const l of this.createListeners) l(t);
    return t;
  }

  /**
   * A docs ticket (the technical writer). What it takes from the merged tickets it covers is fixed (DOCS_TICKET_FIELDS,
   * docs/ORCHESTRATOR.md §3.7b): the project, the roadmap item of the first one (context only; its procedure never moves
   * roadmap items, Tickets.apply skips their roadmap effects) and the merges themselves (`docs_sources`). Every flag
   * starts at its own default: not "needs owner", no security request, no instructions. The merge policy, protected
   * paths and the security path rule then apply to the docs change itself, like to any ticket.
   */
  createDocs(projectId: string, sources: { ticketId: string; mergeCommit: string }[], title: string): Ticket {
    if (!sources.length) throw new TicketError('A docs ticket covers at least one merge.');
    const first = this.get(sources[0].ticketId);
    if (!first || first.projectId !== projectId) throw new TicketError('Source ticket not found.', 404);
    const id = newId('t_'); const now = nowIso();
    this.db.prepare(`INSERT INTO tickets (id, project_id, roadmap_item_id, title, state, created_at, updated_at, kind, docs_sources, instructions, needs_owner, security_requested)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, projectId, first.roadmapItemId, title.slice(0, 200), JSON.stringify(initialTicketState()), now, now, 'docs', JSON.stringify(sources),
        DOCS_TICKET_FIELDS.instructions, DOCS_TICKET_FIELDS.needsOwner ? 1 : 0, DOCS_TICKET_FIELDS.securityRequested ? 1 : 0);
    return this.get(id)!;
  }

  setSecurityRequested(ticketId: string): Ticket {
    const t = this.get(ticketId);
    if (!t) throw new TicketError('Ticket not found.', 404);
    this.db.prepare('UPDATE tickets SET security_requested=1, updated_at=? WHERE id=?').run(nowIso(), t.id);
    const out = this.get(t.id)!;
    this.onChange(out);
    return out;
  }

  /**
   * Applies one procedure event. Roadmap and attempt bookkeeping happen here, in the same transaction;
   * the remaining effects (worktrees, workers, checks, reviews, CTO, owner) are returned for the controller.
   */
  apply(ticketId: string, event: TicketEvent, runId: string): { ticket: Ticket; effects: Effect[] } {
    const out = tx(this.db, () => {
      const t = this.get(ticketId);
      if (!t) throw new TicketError('Ticket not found.', 404);
      let r: ReturnType<typeof transition>;
      try { r = transition(t.state, event); } catch (e) { throw new TicketError((e as Error).message, 409); }
      const now = nowIso();
      let escalation: EscalationPackage | null = t.escalation;
      for (const fx of r.effects) {
        if (fx.type === 'roadmap') {
          if (t.kind === 'docs') continue; // docs tickets never move roadmap items
          const actor = fx.actor === 'owner' ? { kind: 'owner' as const } : { kind: 'orchestrator' as const, runId };
          try {
            this.roadmap.setStatus(t.roadmapItemId, actor, fx.status, fx.actor === 'owner' ? `Ticket ${t.id}, merged with the owner's approval` : `Ticket ${t.id}`, { ...(fx.evidence ?? {}), ticketId: t.id });
            // §2.5: the item links its tickets (when one starts) and its merge commits (when one lands); the evidence stays in the events.
            const orch = { kind: 'orchestrator' as const, runId };
            if (fx.status === 'in_progress') this.roadmap.addLink(t.roadmapItemId, orch, { type: 'ticket', ref: t.id, note: t.title }, `Ticket ${t.id} started`);
            const mergeCommit = fx.evidence?.mergeCommit;
            if (fx.status === 'done' && typeof mergeCommit === 'string') this.roadmap.addLink(t.roadmapItemId, orch, { type: 'commit', ref: mergeCommit, note: `Merge of ticket ${t.id}` }, `Ticket ${t.id} merged`);
          } catch (e) { if (e instanceof RoadmapError) throw new TicketError(`Roadmap refused: ${e.message}`, 409); throw e; }
        } else if (fx.type === 'create_worktree') {
          this.db.prepare('INSERT OR IGNORE INTO ticket_attempts (id, ticket_id, number, created_at) VALUES (?,?,?,?)').run(newId('ta_'), t.id, fx.attempt, now);
        } else if (fx.type === 'attempt_failed') {
          this.db.prepare("UPDATE ticket_attempts SET outcome='failed', failure_reason=?, findings=?, ended_at=? WHERE ticket_id=? AND number=?")
            .run(fx.reason, JSON.stringify(fx.findings), now, t.id, fx.attempt);
        } else if (fx.type === 'escalate_to_owner') {
          escalation = { reason: fx.reason, at: now, attempts: this.attempts(t.id).map(a => ({ number: a.number, outcome: a.outcome, failureReason: a.failureReason, findings: a.findings, branch: a.branch })) };
        }
      }
      if (event.type === 'recheck') {
        // The current output is judged again: its attempt is active again (it may have been marked failed or approved).
        this.db.prepare('UPDATE ticket_attempts SET outcome=NULL, ended_at=NULL WHERE ticket_id=? AND number=?').run(t.id, t.state.attempt);
      }
      if ((event.type === 'base_update' || event.type === 'owner_rejected' || event.type === 'cto_rework') && r.state.phase === 'working') {
        // The approved output goes back to its worker: the attempt is active again.
        this.db.prepare('UPDATE ticket_attempts SET outcome=NULL, ended_at=NULL WHERE ticket_id=? AND number=?').run(t.id, t.state.attempt);
      }
      // §2.2a: a step ticket cancelled while its item is In progress or In review leaves the item blocked (back to Ready),
      // until the owner resolves it. (A cancel after the owner's resolution finds the item already moved on.)
      if (event.type === 'cancel' && t.kind === 'step') {
        const item = this.roadmap.item(t.roadmapItemId);
        if (item && !item.deletedAt && !item.blocked && BLOCK_TRANSITIONS.block.cancelled.from.includes(item.status)) {
          this.roadmap.block(item.id, { kind: 'orchestrator', runId }, { reason: 'cancelled', ticketId: t.id, detail: `Ticket ${t.id} "${t.title}" was cancelled.` });
        }
      }
      if (event.type === 'review_approved') {
        this.db.prepare("UPDATE ticket_attempts SET outcome='approved', ended_at=? WHERE ticket_id=? AND number=?").run(now, t.id, t.state.attempt);
      }
      this.db.prepare('UPDATE tickets SET state=?, escalation=?, updated_at=? WHERE id=?').run(JSON.stringify(r.state), escalation ? JSON.stringify(escalation) : null, now, t.id);
      this.db.prepare('INSERT INTO ticket_log (ticket_id, event, before, after, at) VALUES (?,?,?,?,?)')
        .run(t.id, JSON.stringify(event), JSON.stringify(t.state), JSON.stringify(r.state), now);
      if (event.type === 'resume' || event.type === 'recheck' || ['merged', 'cancelled', 'escalated'].includes(r.state.phase)) this.db.prepare('UPDATE tickets SET resume_action=NULL WHERE id=?').run(t.id);
      return { ticket: this.get(t.id)!, effects: r.effects.filter(fx => fx.type !== 'roadmap') };
    });
    this.onChange(out.ticket);
    for (const l of this.effectListeners) l(out.ticket, out.effects, event);
    return out;
  }

  /** The CTO's instructions (and optionally title) for a ticket that is still open. */
  setInstructions(ticketId: string, instructions: string, title?: string): Ticket {
    const t = this.get(ticketId);
    if (!t) throw new TicketError('Ticket not found.', 404);
    if (['merged', 'cancelled'].includes(t.state.phase)) throw new TicketError(`Ticket is ${t.state.phase}.`, 409);
    if (instructions.length > 20_000) throw new TicketError('Instructions are limited to 20000 characters.');
    this.db.prepare('UPDATE tickets SET instructions=?, title=?, updated_at=? WHERE id=?').run(instructions, title?.trim() || t.title, nowIso(), t.id);
    const out = this.get(t.id)!;
    this.onChange(out);
    return out;
  }

  /** Records what the controller created for an attempt (worktree, branch, base commit, worker node, how it was started). */
  recordAttempt(ticketId: string, number: number, patch: {
    workerNodeId?: string; worktreePath?: string; branch?: string; baseSha?: string; gitDir?: string;
    harness?: 'claude_code' | 'codex'; model?: string | null; effort?: string | null; prompt?: string;
  }) {
    const a = this.attempts(ticketId).find(x => x.number === number);
    if (!a) throw new TicketError(`Attempt ${number} does not exist.`, 404);
    this.db.prepare('UPDATE ticket_attempts SET worker_node_id=?, worktree_path=?, branch=?, base_sha=?, git_dir=?, harness=?, model=?, effort=?, prompt=? WHERE id=?').run(
      patch.workerNodeId ?? a.workerNodeId, patch.worktreePath ?? a.worktreePath, patch.branch ?? a.branch, patch.baseSha ?? a.baseSha,
      patch.gitDir ?? a.gitDir, patch.harness ?? a.harness, patch.model !== undefined ? patch.model : a.model, patch.effort !== undefined ? patch.effort : a.effort,
      patch.prompt ?? a.prompt, a.id);
  }

  /** The CTO's per-worker token cap for one attempt (positive whole tokens). */
  setAttemptTokenCap(ticketId: string, number: number, cap: number) {
    if (!(Number.isInteger(cap) && cap > 0)) throw new TicketError('token_cap must be a positive number of tokens.');
    const r = this.db.prepare('UPDATE ticket_attempts SET token_cap=? WHERE ticket_id=? AND number=?').run(cap, ticketId, number);
    if (!r.changes) throw new TicketError(`Attempt ${number} does not exist.`, 404);
  }

  attempt(ticketId: string, number: number): Attempt | undefined { return this.attempts(ticketId).find(a => a.number === number); }

  /** Sets what to redo when the ticket's pause ends (only while paused). */
  setResumeAction(ticketId: string, action: ResumeAction) {
    this.db.prepare('UPDATE tickets SET resume_action=? WHERE id=?').run(JSON.stringify(action), ticketId);
  }

  setNeedsOwner(ticketId: string, on: boolean): Ticket {
    const t = this.get(ticketId);
    if (!t) throw new TicketError('Ticket not found.', 404);
    this.db.prepare('UPDATE tickets SET needs_owner=?, updated_at=? WHERE id=?').run(on ? 1 : 0, nowIso(), t.id);
    const out = this.get(t.id)!;
    this.onChange(out);
    return out;
  }
}
