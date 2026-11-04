// Merging (docs/ORCHESTRATOR.md §6 item 5, §8 O4). The app merges; models never run git.
//
//   approved output ─► merge row (ready_to_merge | awaiting_owner)
//        CTO merge_ticket (ready_to_merge only)  ─┐
//        owner approve (bound to the commit SHA) ─┴► per-project queue ─► re-check ─► merge in a scratch worktree
//                                                    ─► checks on the merge result (OS sandbox) ─► move the base branch (CAS)
//
// Where: the project's base branch in the app's own clone (<dataDir>/repos/<id>, refs/heads/<branch>). Never the
// owner's checkout, never a push: the owner pulls merged work from the clone when they choose.
// Re-check at merge time, from recorded facts only:
//   - every merge-policy reason (settings, reviews, checks, protected paths, "needs owner") is evaluated again. A CTO
//     merge needs none; an owner approval covers exactly the reason codes the owner was shown, nothing new.
//   - conflicts with the current base, or checks failing on the merge result, send the ticket back to its worker
//     (the new base is merged into its worktree) as the next output, within the attempt procedure.
import { newId, nowIso, type Db } from '../db/index.ts';
import type { EventBus } from '../core/events.ts';
import { blockQuestionIds, type Blocked, type Roadmap } from '../core/roadmap.ts';
import { untrusted } from '../core/tools.ts';
import type { Tickets, Ticket } from './tickets.ts';
import { mapMerge, type TicketController, type MergeRow, type MergeCheck } from './controller.ts';
import type { OrchSettingsStore } from './settings.ts';
import type { Worktrees } from './worktrees.ts';
import { runSandboxed, sandboxAvailable, type CheckRun } from './sandbox.ts';
import type { CtoEventKind } from './cto/memory.ts';

export type MergeRefusalCode = 'blocked' | 'not_ready' | 'needs_owner_approval' | 'ineligible' | 'conflict' | 'checks_failed' | 'no_repository' | 'stale' | 'base_moved' | 'error';
export type MergeResult =
  | { ok: true; mergeId: string; mergeCommit: string; checks: MergeCheck['status'] }
  | { ok: false; code: MergeRefusalCode; message: string; reasons?: string[] };

export class MergeError extends Error {
  readonly status: number;
  constructor(message: string, status = 409) { super(message); this.status = status; }
}

/** A revert refused because it conflicts with later changes: the conflicting files and the later merges that touched them. */
export class RevertConflictError extends MergeError {
  readonly conflicts: string[];
  readonly laterMerges: { ticketId: string; title: string; mergeCommit: string; files: string[] }[];
  constructor(message: string, conflicts: string[], laterMerges: RevertConflictError['laterMerges']) {
    super(message, 409);
    this.conflicts = conflicts;
    this.laterMerges = laterMerges;
  }
}

export interface MergerOptions {
  db: Db;
  tickets: Tickets;
  controller: TicketController;
  settings: OrchSettingsStore;
  worktrees: Worktrees;
  roadmap: Roadmap;
  bus: EventBus;
  dataDir: string;
  notify: (projectId: string, kind: CtoEventKind, payload: Record<string, unknown>, dedupeKey: string) => void;
}

const PENDING = ['ready_to_merge', 'awaiting_owner'];

export class MergeExecutor {
  private readonly o: MergerOptions;
  /** One merge (or revert) per project at a time, in request order. */
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(o: MergerOptions) { this.o = o; }

  // ------------------------------------------------------------------------------------------- records

  row(id: string): MergeRow | undefined { const r = this.o.db.prepare('SELECT * FROM ticket_merges WHERE id=?').get(id); return r ? mapMerge(r as Record<string, unknown>) : undefined; }
  /** The ticket's merge candidate that has not been decided yet. */
  pending(ticketId: string): MergeRow | undefined {
    const r = this.o.db.prepare(`SELECT * FROM ticket_merges WHERE ticket_id=? AND status IN ('ready_to_merge','awaiting_owner','merging') ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(ticketId);
    return r ? mapMerge(r as Record<string, unknown>) : undefined;
  }
  list(projectId: string): MergeRow[] {
    return this.o.db.prepare('SELECT * FROM ticket_merges WHERE project_id=? ORDER BY created_at DESC, rowid DESC').all(projectId).map(r => mapMerge(r as Record<string, unknown>));
  }

  /**
   * The open block on the ticket's roadmap item (§2.2a), if any. While it is open the ticket's change is held: the CTO's
   * merge_ticket refuses it, no merge runs (CTO, owner, or a queued request), and it is not offered to the owner as a merge
   * decision. The ready output waits as it is; once the owner resolves the block it is mergeable again (no rework).
   */
  heldBy(ticketId: string): { itemId: string; itemTitle: string; blocked: Blocked } | null {
    const t = this.o.tickets.get(ticketId);
    const item = t ? this.o.roadmap.item(t.roadmapItemId) : undefined;
    return item && !item.deletedAt && item.blocked ? { itemId: item.id, itemTitle: item.title, blocked: item.blocked } : null;
  }
  /**
   * Why a held change is not merged, and how the hold clears. The CTO's copy names the ticket, item and question ids (it
   * acts on them with its tools); the owner's copy names the step by title only (the Inbox and the ticket link the rest).
   */
  private holdMessage(ticketId: string, h: NonNullable<ReturnType<MergeExecutor['heldBy']>>, to: 'cto' | 'owner' = 'cto'): string {
    const why = `${h.blocked.reason.replace('_', ' ')}: ${h.blocked.detail.slice(0, 300)}`;
    if (to === 'owner') {
      return `Not merged: its roadmap step "${h.itemTitle}" is blocked (${why}). It merges once you resolve the block` +
        `${blockQuestionIds(h.blocked).length ? ' by answering its question in the Inbox' : ' from Plan'}; the approved output waits as it is, no rework needed.`;
    }
    const qs = blockQuestionIds(h.blocked);
    return `Ticket ${ticketId} is held: its roadmap item "${h.itemTitle}" [${h.itemId}] is blocked (${why}). ` +
      `It merges only after the owner resolves the block${qs.length ? ` by answering question ${qs.map(q => `[${q}]`).join(' or ')}` : ' from Plan'}; the approved output waits as it is, no rework needed.`;
  }
  /** Merge candidates the owner decides now: awaiting_owner and not held by a block. */
  ownerCandidates(projectId: string): MergeRow[] {
    return this.o.controller.merges(projectId, 'awaiting_owner').filter(m => !this.heldBy(m.ticketId));
  }

  /** Everything the owner's merge card shows: the candidate, its ticket, reviews (verdicts + findings), checks, files. */
  card(m: MergeRow) {
    const t = this.o.tickets.get(m.ticketId);
    const s = this.o.settings.get(m.projectId);
    const reviews = this.o.controller.reviews(m.ticketId).filter(r => r.round && r.attempt === m.attempt && r.output === m.output && r.status !== 'cancelled')
      .map(r => ({ reviewer: r.reviewer, role: r.role, model: r.model, status: r.status, findings: r.verdict?.findings ?? [], flagForOwner: r.verdict?.flag_for_owner ?? false, flagReason: r.verdict?.flag_reason ?? null }));
    const check = this.o.controller.checks(m.ticketId).filter(c => c.attempt === m.attempt && c.output === m.output).at(-1);
    const protectedPaths = m.reasonCodes.filter(c => c.startsWith('protected:')).map(c => c.slice('protected:'.length));
    return {
      ...m, ticketTitle: t?.title ?? m.ticketId, roadmapItemId: t?.roadmapItemId ?? null, mergePolicy: s.mergePolicy,
      heldBy: (() => { const h = this.heldBy(m.ticketId); return h ? { itemId: h.itemId, reason: h.blocked.reason, questionIds: blockQuestionIds(h.blocked) } : null; })(),
      reviews, checks: check ? { status: check.status, results: check.results.map(r => ({ command: r.command, exitCode: r.exitCode, timedOut: r.timedOut, tail: r.tail.slice(-1500) })) } : null,
      files: m.changedPaths.map(p => ({ path: p, protected: protectedPaths.includes(p) })),
    };
  }

  // ------------------------------------------------------------------------------------------- requests

  /** The CTO's merge_ticket: only a ready_to_merge candidate, under the "CTO merges eligible changes" policy. */
  async ctoMerge(projectId: string, ticketId: string): Promise<MergeResult> {
    const t = this.o.tickets.get(ticketId);
    if (!t || t.projectId !== projectId) return { ok: false, code: 'not_ready', message: `Ticket ${ticketId} not found in this project.` };
    const m = this.pending(t.id);
    if (t.state.phase !== 'awaiting_merge' || !m) return { ok: false, code: 'not_ready', message: `Ticket ${t.id} has no approved output waiting to merge (it is ${t.state.phase.replace('_', ' ')}).` };
    if (m.status === 'merging') return { ok: false, code: 'not_ready', message: `Ticket ${t.id} is being merged already.` };
    const held = this.heldBy(t.id);
    if (held) return { ok: false, code: 'blocked', message: this.holdMessage(t.id, held) };
    if (m.status === 'awaiting_owner') return { ok: false, code: 'needs_owner_approval', message: 'This change waits for the owner\'s approval.', reasons: m.reasons };
    this.o.db.prepare("UPDATE ticket_merges SET requested_by='cto', requested_at=? WHERE id=?").run(nowIso(), m.id);
    return this.enqueue(projectId, () => this.execute(m.id, 'cto', []));
  }

  /**
   * The owner's decision on a candidate, bound to its commit. Approve covers exactly the reasons shown on the card
   * (an explicit override of the policy); it runs the same executor. Reject sends the owner's note to the worker.
   * An approval is first checked against the current base tip (git merge-tree, exact, §3.7g): a change that no longer
   * applies cleanly is refused with a plain message and goes back to its worker as a conflict rework. Otherwise it
   * returns once the request is queued; the merge runs in the project's queue (`settled` resolves with its result).
   */
  async ownerDecide(ticketId: string, d: { decision: 'approve' | 'reject'; commitSha: string; note?: string }): Promise<{ merge: MergeRow; settled: Promise<MergeResult> }> {
    const check = () => {
      const t = this.o.tickets.get(ticketId);
      if (!t) throw new MergeError('Ticket not found.', 404);
      const m = this.pending(t.id);
      if (t.state.phase !== 'awaiting_merge' || !m) throw new MergeError('This ticket has no change waiting to merge.');
      if (m.status === 'merging') throw new MergeError('This change is being merged already.');
      if (m.commitSha !== d.commitSha) throw new MergeError(`The change to merge is now ${m.commitSha.slice(0, 12)}, not ${String(d.commitSha).slice(0, 12)}; review it again.`);
      const held = d.decision === 'approve' ? this.heldBy(t.id) : null;
      if (held) throw new MergeError(this.holdMessage(t.id, held, 'owner'));
      return { t, m };
    };
    let { t, m } = check();
    const note = d.note?.trim() || null;
    if (d.decision === 'approve') {
      const c = await this.o.controller.conflicts(t, m.commitSha);
      ({ t, m } = check()); // nothing changed while git ran
      if (c?.paths.length) {
        this.o.controller.conflictRework(t, m.commitSha, c.base, c.paths, 'at_approval', m.id);
        this.changed(t);
        throw new MergeError(`Not merged: this change no longer applies cleanly to ${c.base.branch} (now ${c.base.tip.slice(0, 12)}), which moved after it was reviewed; ` +
          `it conflicts in ${c.paths.join(', ')}. Nothing was merged. The ticket went back to its worker to resolve the conflicts on the new base ` +
          '(this rework does not count toward its outputs), and it will be checked and reviewed again. Nothing is waiting for you on this ticket now.');
      }
    }
    if (d.decision === 'reject') {
      this.o.db.prepare("UPDATE ticket_merges SET status='rejected', note=?, outcome='Rejected by the owner.' WHERE id=?").run(note, m.id);
      this.o.tickets.apply(t.id, { type: 'owner_rejected', note: note ?? '' }, 'owner');
      this.o.notify(t.projectId, 'merge_rejected', { ticketId: t.id, commitSha: m.commitSha, note }, `merge_rejected:${m.id}`);
      this.changed(t);
      return { merge: this.row(m.id)!, settled: Promise.resolve({ ok: false, code: 'not_ready', message: 'Rejected.' }) };
    }
    this.o.db.prepare("UPDATE ticket_merges SET requested_by='owner', requested_at=?, override_codes=?, note=? WHERE id=?").run(nowIso(), JSON.stringify(m.reasonCodes), note, m.id);
    const settled = this.enqueue(t.projectId, () => this.execute(m.id, 'owner', m.reasonCodes));
    return { merge: this.row(m.id)!, settled };
  }

  /**
   * The owner reverts a merged change: a revert commit on the base branch. A step ticket's roadmap item goes back to
   * Ready; a docs ticket has no step of its own (its item is context only), so no roadmap item changes.
   */
  revert(ticketId: string): Promise<MergeRow> {
    const m = this.o.db.prepare("SELECT * FROM ticket_merges WHERE ticket_id=? AND status='merged' ORDER BY merged_at DESC LIMIT 1").get(ticketId);
    if (!m) throw new MergeError('This ticket has no merged change to revert.', 404);
    const row = mapMerge(m as Record<string, unknown>);
    return this.enqueue(row.projectId, async () => {
      const cur = this.row(row.id)!;
      if (cur.status !== 'merged' || !cur.mergeCommit) throw new MergeError('This change is not merged.');
      const base = await this.o.controller.base(cur.projectId);
      if (!base) throw new MergeError('The project repository is not available.');
      const r = await this.o.worktrees.withScratch(base.clonePath, cur.projectId, `revert-${cur.id}`, base.tip, dir => this.o.worktrees.revertMerge(dir, cur.mergeCommit!))
        .catch(e => { throw new MergeError(`Could not revert: ${(e as Error).message}`); });
      if (!r.ok) throw await this.revertConflict(cur, base.clonePath, r.conflicts);
      const revertSha = r.sha;
      await this.o.worktrees.moveBase(base.clonePath, base.branch, revertSha, base.tip, `Assembly Line: revert ticket ${cur.ticketId}`)
        .catch(() => { throw new MergeError('The base branch moved during the revert; try again.'); });
      this.o.db.prepare("UPDATE ticket_merges SET status='reverted', revert_commit=?, reverted_at=? WHERE id=?").run(revertSha, nowIso(), cur.id);
      const t = this.o.tickets.get(cur.ticketId)!;
      const item = t.kind === 'step' ? this.o.roadmap.item(t.roadmapItemId) : undefined;
      if (item && !item.deletedAt && item.status === 'done') this.o.roadmap.setStatus(item.id, { kind: 'owner' }, 'ready', `Merge ${cur.mergeCommit.slice(0, 12)} reverted by the owner`);
      this.o.notify(cur.projectId, 'merge_reverted', { ticketId: cur.ticketId, kind: t.kind, mergeCommit: cur.mergeCommit, revertCommit: revertSha }, `merge_reverted:${cur.id}`);
      this.changed(t);
      this.o.bus.emit({ type: 'roadmap.updated', projectId: cur.projectId });
      // The base moved: candidates that no longer apply cleanly go back to their workers (§3.7g).
      this.o.controller.recheckCandidates(cur.projectId);
      return this.row(cur.id)!;
    });
  }

  /**
   * A revert that conflicts: nothing was committed and the base branch did not move (the scratch checkout is discarded).
   * The error names the later merges (recorded merge rows of this project, merged after this one) whose merge commits
   * changed a conflicting file, and what the owner can do. Files no recorded merge touched are listed as other changes.
   */
  private async revertConflict(cur: MergeRow, clonePath: string, conflicts: string[]): Promise<RevertConflictError> {
    const later = this.list(cur.projectId).filter(m => m.status === 'merged' && m.id !== cur.id && m.mergeCommit && m.mergedAt && cur.mergedAt && m.mergedAt >= cur.mergedAt)
      .sort((a, b) => (a.mergedAt! < b.mergedAt! ? 1 : -1));
    const merges: RevertConflictError['laterMerges'] = [];
    for (const m of later) {
      let changed: string[] = [];
      try { changed = await this.o.worktrees.mergeChanged(clonePath, m.mergeCommit!); } catch { continue; }
      const files = changed.filter(p => conflicts.includes(p));
      if (files.length) merges.push({ ticketId: m.ticketId, title: this.o.tickets.get(m.ticketId)?.title ?? m.ticketId, mergeCommit: m.mergeCommit!, files });
    }
    const covered = new Set(merges.flatMap(m => m.files));
    const other = conflicts.filter(p => !covered.has(p));
    const title = this.o.tickets.get(cur.ticketId)?.title ?? cur.ticketId;
    const message = [
      `Reverting "${title}" (merge ${cur.mergeCommit!.slice(0, 12)}) conflicts with later changes to the same files, so nothing was reverted; the base branch is unchanged.`,
      ...(merges.length ? ['Later merges that changed those files (newest first):', ...merges.map(m => `- "${m.title}" (ticket ${m.ticketId}, merge ${m.mergeCommit.slice(0, 12)}): ${m.files.join(', ')}`)] : []),
      ...(other.length ? [`Also changed later outside Assembly Line's merges: ${other.join(', ')}`] : []),
      merges.length
        ? 'What you can do: revert those later merges first (newest first), then revert this one; or keep this merge and ask the CTO for a ticket that removes the change.'
        : 'What you can do: keep this merge and ask the CTO for a ticket that removes the change.',
    ].join('\n');
    return new RevertConflictError(message, conflicts, merges);
  }

  /** Waits for the project's queued merges (tests). */
  async idle(projectId: string) { while (this.queues.get(projectId)) await this.queues.get(projectId); }
  /** Waits for every project's queued merges (app.close, before the db closes). */
  async idleAll() { while (this.queues.size) await Promise.all([...this.queues.values()]); }

  private enqueue<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(projectId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const settled = next.catch(() => undefined);
    this.queues.set(projectId, settled);
    void settled.then(() => { if (this.queues.get(projectId) === settled) this.queues.delete(projectId); });
    return next;
  }

  // ------------------------------------------------------------------------------------------- the executor

  private async execute(mergeId: string, by: 'cto' | 'owner', override: string[]): Promise<MergeResult> {
    const m = this.row(mergeId);
    const t = m && this.o.tickets.get(m.ticketId);
    if (!m || !t) return { ok: false, code: 'stale', message: 'The merge request no longer exists.' };
    const out = this.o.controller.currentOutput(t);
    if (!PENDING.includes(m.status) || t.state.phase !== 'awaiting_merge' || !out || out.commitSha !== m.commitSha) {
      return { ok: false, code: 'stale', message: by === 'cto' ? `Ticket ${t.id} changed since this merge was requested.` : 'Not merged: the ticket changed since this merge was requested.' };
    }
    const prevStatus = m.status;
    // A block raised after the request was queued holds it too: the candidate stays as it was.
    const held = this.heldBy(t.id);
    if (held) return { ok: false, code: 'blocked', message: this.holdMessage(t.id, held, by) };
    this.o.db.prepare("UPDATE ticket_merges SET status='merging' WHERE id=?").run(m.id);
    this.changed(t);
    const backTo = (status: string, why: string) => { this.o.db.prepare('UPDATE ticket_merges SET status=?, outcome=? WHERE id=?').run(status, why, m.id); this.changed(t); };
    try {
      const base = await this.o.controller.base(t.projectId);
      if (!base) { backTo(prevStatus, 'The project repository is not available.'); return { ok: false, code: 'no_repository', message: 'The project repository is not available.' }; }

      // 1. Every policy reason again, now. Conflicts are found by merging (step 2).
      const facts = await this.o.controller.mergeFacts(t, out, base.tip);
      const fresh = facts.reasons.filter(r => r.code !== 'not_clean' && !override.includes(r.code));
      if (fresh.length) {
        const all = facts.reasons.filter(r => r.code !== 'not_clean');
        this.o.db.prepare(`UPDATE ticket_merges SET status='awaiting_owner', eligible=0, reasons=?, reason_codes=?, base_sha=?, changed_paths=?, diff_stat=?,
          requested_by=NULL, requested_at=NULL, override_codes=NULL, outcome=? WHERE id=?`)
          .run(JSON.stringify(all.map(r => r.text)), JSON.stringify(all.map(r => r.code)), base.tip, JSON.stringify(facts.changedPaths), facts.diffStat,
            `Re-check before merging found ${fresh.length === 1 ? 'a reason' : 'reasons'} not covered: ${fresh.map(r => r.text).join(' ')}`, m.id);
        this.o.notify(t.projectId, 'merge_refused', { ticketId: t.id, commitSha: m.commitSha, by, reasons: fresh.map(r => r.text), outcome: 'waits for the owner' }, `merge_refused:${m.id}:${newId('x')}`);
        this.changed(t);
        return { ok: false, code: 'ineligible', message: 'Not merged: the re-check found reasons this change needs the owner.', reasons: fresh.map(r => r.text) };
      }

      // 2. Merge in a scratch worktree at the base tip, then the checks on the merge result.
      const settings = this.o.settings.get(t.projectId);
      const outputCheck = this.o.controller.checks(t.id).filter(c => c.attempt === out.attempt && c.output === out.output).at(-1);
      const r = await this.o.worktrees.withScratch(base.clonePath, t.projectId, `merge-${m.id}`, base.tip, async dir => {
        const merged = await this.o.worktrees.mergeCommit(dir, m.commitSha, `Merge ticket ${t.id}: ${t.title.replace(/\s+/g, ' ').slice(0, 120)}\n\nAttempt ${m.attempt}, output ${m.output} (${m.commitSha}). Merged by Assembly Line for the ${by === 'cto' ? 'CTO' : 'owner'}.`);
        if (!merged.ok) return { merged };
        let checks: MergeCheck;
        if (!settings.checkCommands.length) checks = { status: 'not_configured', results: [] };
        else if (outputCheck?.status === 'passed' && await this.o.worktrees.sameTree(base.clonePath, merged.sha, m.commitSha)) checks = { status: 'same_tree', results: [] };
        else {
          const avail = sandboxAvailable();
          if (!avail.ok) return { merged, checks: { status: 'failed' as const, results: [{ command: '(sandbox)', exitCode: null, timedOut: false, tail: `Not run: ${avail.reason}` }] } };
          const results: CheckRun[] = [];
          for (const c of settings.checkCommands) {
            const res = await runSandboxed(c, { worktree: dir, dataDir: this.o.dataDir, readable: settings.readablePaths });
            results.push(res);
            if (res.exitCode !== 0) break;
          }
          checks = { status: results.length === settings.checkCommands.length && results.every(x => x.exitCode === 0) ? 'passed' : 'failed', results };
        }
        return { merged, checks };
      });

      if (!r.merged.ok) {
        if (!r.merged.conflicts.length) { backTo(prevStatus, `Could not merge: ${r.merged.error}`); return { ok: false, code: 'error', message: `Could not merge: ${r.merged.error}` }; }
        // §3.7g: a conflict-only rework (not counted toward the worker's outputs).
        const why = this.o.controller.conflictRework(t, m.commitSha, base, r.merged.conflicts, 'at_merge', m.id);
        this.changed(t);
        return { ok: false, code: 'conflict', message: `Not merged: ${why} The ticket went back to its worker to resolve the conflicts (this rework does not count toward its outputs).` };
      }
      const checks = r.checks!;
      this.o.db.prepare('UPDATE ticket_merges SET merge_checks=? WHERE id=?').run(JSON.stringify(checks), m.id);
      const checksPassed = checks.status === 'passed' || checks.status === 'same_tree';
      if (checks.status === 'failed' && !(by === 'owner' && override.includes('ci_failed'))) {
        const bad = checks.results.at(-1)!;
        const why = `Checks fail on the merge result with ${base.branch} (${base.tip.slice(0, 12)}): ${bad.command} ${bad.timedOut ? 'timed out' : `exited with ${bad.exitCode}`}.`;
        this.sendBack(t, m, base.tip, why, [`Checks failed after merging the current base branch: ${bad.command} ${bad.timedOut ? 'timed out' : `exited with ${bad.exitCode}`}\n${untrusted('check-output', bad.tail.slice(-2000))}`]);
        return { ok: false, code: 'checks_failed', message: `Not merged: ${why} The ticket went back to its worker.` };
      }

      // 3. Move the base branch (compare-and-swap), then record everything.
      try { await this.o.worktrees.moveBase(base.clonePath, base.branch, r.merged.sha, base.tip, `Assembly Line: merge ticket ${t.id}`); }
      catch { backTo(prevStatus, 'The base branch moved during the merge; request it again.'); return { ok: false, code: 'base_moved', message: 'The base branch moved during the merge; request it again.' }; }
      const now = nowIso();
      this.o.db.prepare("UPDATE ticket_merges SET status='merged', merge_commit=?, merged_by=?, merged_at=?, outcome=NULL WHERE id=?").run(r.merged.sha, by, now, m.id);
      this.o.tickets.apply(t.id, { type: 'merged', mergeCommit: r.merged.sha, checksPassed, by }, by === 'cto' ? 'cto:merge' : 'owner');
      await this.cleanup(t, base.clonePath);
      this.o.notify(t.projectId, 'merged', { ticketId: t.id, title: t.title, mergeCommit: r.merged.sha, branch: base.branch, by, checks: checks.status }, `merged:${m.id}`);
      this.changed(t);
      // The base moved: other candidates that no longer apply cleanly go back to their workers before anyone decides on them (§3.7g).
      this.o.controller.recheckCandidates(t.projectId);
      return { ok: true, mergeId: m.id, mergeCommit: r.merged.sha, checks: checks.status };
    } catch (e) {
      const cur = this.row(m.id);
      if (cur?.status === 'merging') backTo(prevStatus, `Merge failed: ${(e as Error).message}`);
      return { ok: false, code: 'error', message: `Merge failed: ${(e as Error).message}` };
    }
  }

  /** Failing checks on the merge result: the worker gets the new base and the findings as its next output (counted). */
  private sendBack(t: Ticket, m: MergeRow, baseTip: string, why: string, findings: string[]) {
    this.o.db.prepare("UPDATE ticket_merges SET status='refused', outcome=? WHERE id=?").run(why, m.id);
    this.o.tickets.apply(t.id, { type: 'base_update', baseSha: baseTip, findings, reason: 'checks' }, 'merge');
    this.o.notify(t.projectId, 'merge_refused', { ticketId: t.id, commitSha: m.commitSha, reasons: [why], outcome: 'sent back to the worker' }, `merge_refused:${m.id}:${newId('x')}`);
    this.changed(t);
  }

  /** After a merge: the attempt's worktree and branch go (the merge commit keeps its history). */
  private async cleanup(t: Ticket, clonePath: string) {
    const a = this.o.tickets.attempt(t.id, t.state.attempt);
    if (a?.workerNodeId) await this.o.controller.stopAgent(a.workerNodeId);
    if (a?.worktreePath) await this.o.worktrees.remove(clonePath, a.worktreePath).catch(() => {});
    if (a?.branch) await this.o.worktrees.deleteBranch(clonePath, a.branch).catch(() => {});
  }

  private changed(t: Ticket) {
    this.o.bus.emit({ type: 'ticket.updated', projectId: t.projectId, ticketId: t.id });
    this.o.bus.emit({ type: 'cto.updated', projectId: t.projectId, what: 'merges' });
  }
}
