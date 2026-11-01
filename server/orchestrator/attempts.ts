// The attempt procedure for one ticket (docs/ORCHESTRATOR.md §6 item 6), as a pure transition function.
//
//   attempt 1: output 1 → checks → review → output 2 → checks → review → output 3 → checks → review
//              approved at any review → awaiting_merge
//              output 3 still needs changes, or the worker fails → attempt failed → CTO revision
//   attempt 2: same, with a fresh worker on a clean worktree (the failed branch is kept)
//              attempt 2 failed → escalated to the owner
// Pauses (usage limits, owner stops, waiting for the owner) never count as failures.
// Conflict rework (docs/ORCHESTRATOR.md §3.7f): an output produced only because the base branch moved and the change
// conflicts with it (base_update with reason 'conflict') does not count toward MAX_OUTPUTS. At most
// MAX_CONFLICT_REWORKS of them in a row are free; the next one counts like any rework and the CTO is told.

export const MAX_ATTEMPTS = 2;
export const MAX_OUTPUTS = 3;
/** Consecutive conflict-only reworks that do not count toward MAX_OUTPUTS (fixed). */
export const MAX_CONFLICT_REWORKS = 3;

export type Phase =
  | 'open'            // created from a Ready roadmap item, not started
  | 'working'         // a worker is producing output N
  | 'checking'        // tests/CI on output N
  | 'reviewing'       // reviewers on output N
  | 'cto_revision'    // attempt 1 failed; the CTO revises the ticket / model / effort
  | 'awaiting_merge'  // approved by every reviewer; merged by the CTO (eligible) or the owner (§8 O4)
  | 'merged'
  | 'escalated'       // waiting for the owner's decision
  | 'cancelled';

/**
 * Why a ticket is paused. None of these counts as a failure. `review_failed`: a reviewer could not deliver a verdict
 * (process error, no verdict submitted, no eligible reviewer); the worker's output is not judged until it is resumed.
 * `budget_exhausted`: the owner's Work budget (usage/budgets.ts) was reached; resumed by the app when the budget allows Work again.
 */
export type PauseReason = 'usage_limit' | 'budget_exhausted' | 'owner_stopped' | 'waiting_for_owner' | 'review_failed';

export interface TicketState {
  phase: Phase;
  attempt: number;          // 0 before the first start
  output: number;           // 0 before the first output
  paused: null | { reason: PauseReason; resumePhase: Phase };
  reachedReview: boolean;   // the ticket has gone to review at least once (roadmap → In review)
  /** Outputs of the current attempt produced only to resolve conflicts with a moved base (not counted toward MAX_OUTPUTS). */
  conflictReworks: number;
  /** Conflict-only reworks in a row (reset by any other rework and by a new attempt); capped by MAX_CONFLICT_REWORKS. */
  conflictStreak: number;
  /** Why the current output is being produced: 'conflict' = only to resolve conflicts with the moved base; null otherwise. */
  outputReason: 'conflict' | null;
}

/** Outputs of the current attempt that count toward MAX_OUTPUTS (conflict-only reworks excluded). */
export const countedOutputs = (s: Pick<TicketState, 'output'> & Partial<Pick<TicketState, 'conflictReworks'>>) => s.output - (s.conflictReworks ?? 0);

export type TicketEvent =
  | { type: 'start' }
  | { type: 'output_ready' }
  | { type: 'checks_passed' }
  | { type: 'checks_failed'; detail: string }
  | { type: 'review_approved' }
  | { type: 'review_changes'; findings: string[] }
  | { type: 'worker_failed'; reason: string }
  | { type: 'cto_revised' }
  | { type: 'escalate'; reason: string }          // the CTO may escalate at any time
  | { type: 'pause'; reason: PauseReason }
  | { type: 'resume' }
  /**
   * The output can no longer be merged as it is: the base branch moved and it conflicts (`reason: 'conflict'`, found by
   * git before the checks, before the owner is offered it, or at merge time), or the checks fail on the merge result
   * (`reason: 'checks'`). The worker gets the new base merged into its worktree and produces the next output. A conflict
   * rework does not count toward MAX_OUTPUTS (up to MAX_CONFLICT_REWORKS in a row).
   */
  | { type: 'base_update'; baseSha: string; findings: string[]; reason: 'conflict' | 'checks' }
  /** The CTO asks for changes to an output that awaits merge (ticket_rework): its findings go to the worker as the next output. */
  | { type: 'cto_rework'; findings: string[] }
  /** The owner rejected the merge; their note goes to the worker as the next output's findings. */
  | { type: 'owner_rejected'; note: string }
  /** `by: 'owner'` may merge without passing checks (the owner's explicit override); a CTO merge always needs them. */
  | { type: 'merged'; mergeCommit: string; checksPassed: boolean; by: 'cto' | 'owner' }
  /**
   * Ends the ticket. `reason: 'no_changes'`: a docs ticket whose writer changed nothing (the controller's explicit outcome
   * for an empty output, docs/ORCHESTRATOR.md §3.7d); recorded in the ticket log with the event.
   */
  | { type: 'cancel'; reason?: 'no_changes' }
  /**
   * The owner relaxed the item's acceptance criteria (§2.2a): the current output, already recorded, is checked and reviewed
   * again against them, so finished work can merge without rework. Clears a pause; the item is In review (reachedReview).
   */
  | { type: 'recheck' };

export type Effect =
  | { type: 'roadmap'; status: 'in_progress' | 'in_review' | 'done'; evidence?: Record<string, unknown>; actor?: 'orchestrator' | 'owner' }
  | { type: 'create_worktree'; attempt: number }
  | { type: 'spawn_worker'; attempt: number }
  | { type: 'run_checks'; attempt: number; output: number }
  | { type: 'request_reviews'; attempt: number; output: number }
  | { type: 'send_to_worker'; attempt: number; nextOutput: number; findings: string[]; updateBase?: string; conflict?: boolean }
  /** MAX_CONFLICT_REWORKS conflict-only reworks in a row were used: this one counts like any rework, and the CTO is told. */
  | { type: 'conflict_limit'; attempt: number; reworks: number }
  | { type: 'attempt_failed'; attempt: number; reason: string; findings: string[] }
  | { type: 'notify_cto'; reason: string }
  | { type: 'escalate_to_owner'; reason: string }
  | { type: 'stop_worker'; attempt: number };

export class TicketTransitionError extends Error {}

export const initialTicketState = (): TicketState => ({ phase: 'open', attempt: 0, output: 0, paused: null, reachedReview: false, conflictReworks: 0, conflictStreak: 0, outputReason: null });

const TERMINAL: Phase[] = ['merged', 'cancelled'];
/** Phases from which `recheck` is accepted (paused or not): the current output has gone past the worker. */
export const RECHECK_FROM: Phase[] = ['checking', 'reviewing', 'awaiting_merge', 'escalated', 'cto_revision'];

export function transition(s0: TicketState, e: TicketEvent): { state: TicketState; effects: Effect[] } {
  // States stored before the conflict-rework fields existed read as zero / null.
  const s: TicketState = { ...s0, conflictReworks: s0.conflictReworks ?? 0, conflictStreak: s0.conflictStreak ?? 0, outputReason: s0.outputReason ?? null };
  const bad = (why = `"${e.type}" is not allowed while ${s.phase}${s.paused ? ' (paused)' : ''}`) => { throw new TicketTransitionError(why); };
  if (TERMINAL.includes(s.phase)) bad();

  // Pauses: counters are untouched; only resume, cancel and escalate are accepted meanwhile.
  if (s.paused) {
    if (e.type === 'resume') return { state: { ...s, phase: s.paused.resumePhase, paused: null }, effects: [] };
    if (e.type !== 'cancel' && e.type !== 'escalate' && e.type !== 'recheck') bad();
  }

  switch (e.type) {
    case 'pause':
      if (['open', 'escalated', 'awaiting_merge'].includes(s.phase)) bad();
      return { state: { ...s, paused: { reason: e.reason, resumePhase: s.phase } }, effects: e.reason === 'owner_stopped' ? [{ type: 'stop_worker', attempt: s.attempt }] : [] };
    case 'resume':
      return bad('not paused');
    case 'start':
      if (s.phase !== 'open') bad();
      return { state: { ...s, phase: 'working', attempt: 1, output: 1, conflictReworks: 0, conflictStreak: 0, outputReason: null },
        effects: [{ type: 'roadmap', status: 'in_progress' }, { type: 'create_worktree', attempt: 1 }, { type: 'spawn_worker', attempt: 1 }] };
    case 'output_ready':
      if (s.phase !== 'working') bad();
      return { state: { ...s, phase: 'checking' }, effects: [{ type: 'run_checks', attempt: s.attempt, output: s.output }] };
    case 'checks_passed':
      if (s.phase !== 'checking') bad();
      return { state: { ...s, phase: 'reviewing', reachedReview: true },
        effects: [...(s.reachedReview ? [] : [{ type: 'roadmap' as const, status: 'in_review' as const }]), { type: 'request_reviews', attempt: s.attempt, output: s.output }] };
    case 'checks_failed':
      if (s.phase !== 'checking') bad();
      return requiresChanges(s, [`Checks failed: ${e.detail}`]);
    case 'review_changes':
      if (s.phase !== 'reviewing') bad();
      return requiresChanges(s, e.findings);
    case 'review_approved':
      if (s.phase !== 'reviewing') bad();
      return { state: { ...s, phase: 'awaiting_merge' }, effects: [] };
    case 'worker_failed':
      if (!['working', 'checking', 'reviewing'].includes(s.phase)) bad();
      return attemptFailed(s, e.reason, []);
    case 'cto_revised':
      if (s.phase !== 'cto_revision') bad();
      return { state: { ...s, phase: 'working', attempt: s.attempt + 1, output: 1, conflictReworks: 0, conflictStreak: 0, outputReason: null },
        effects: [{ type: 'create_worktree', attempt: s.attempt + 1 }, { type: 'spawn_worker', attempt: s.attempt + 1 }] };
    case 'escalate':
      if (s.phase === 'escalated') bad();
      return { state: { ...s, phase: 'escalated', paused: null }, effects: [{ type: 'escalate_to_owner', reason: e.reason }] };
    case 'base_update':
      // A conflict is also found before the checks run, so the output is rebased before it is reviewed (§3.7f).
      if (s.phase !== 'awaiting_merge' && !(e.reason === 'conflict' && s.phase === 'checking')) bad();
      return e.reason === 'conflict' ? conflictRework(s, e.findings, e.baseSha) : requiresChanges(s, e.findings, e.baseSha);
    case 'cto_rework':
      if (s.phase !== 'awaiting_merge') bad();
      return requiresChanges(s, e.findings.map(f => `The CTO asked for changes before merging: ${f}`));
    case 'owner_rejected':
      if (s.phase !== 'awaiting_merge') bad();
      return requiresChanges(s, [`The owner rejected the merge${e.note ? `: ${e.note}` : '.'}`]);
    case 'merged':
      if (s.phase !== 'awaiting_merge') bad();
      if (!e.mergeCommit) bad('merged requires a merge commit');
      if (e.by !== 'owner' && e.checksPassed !== true) bad('a CTO merge requires passing checks');
      // Done with evidence (orchestrator actor) when checks passed; an owner override without passing checks is the owner's own Done.
      return { state: { ...s, phase: 'merged' }, effects: [e.checksPassed
        ? { type: 'roadmap', status: 'done', evidence: { mergeCommit: e.mergeCommit, checksPassed: true } }
        : { type: 'roadmap', status: 'done', evidence: { mergeCommit: e.mergeCommit, checksPassed: false }, actor: 'owner' }] };
    case 'recheck':
      if (!RECHECK_FROM.includes(s.phase)) bad();
      return { state: { ...s, phase: 'checking', paused: null, reachedReview: true }, effects: [{ type: 'run_checks', attempt: s.attempt, output: s.output }] };
    case 'cancel':
      return { state: { ...s, phase: 'cancelled', paused: null }, effects: s.phase === 'working' ? [{ type: 'stop_worker', attempt: s.attempt }] : [] };
  }
}

function requiresChanges(s: TicketState, findings: string[], updateBase?: string): { state: TicketState; effects: Effect[] } {
  if (countedOutputs(s) < MAX_OUTPUTS) {
    return { state: { ...s, phase: 'working', output: s.output + 1, conflictStreak: 0, outputReason: null },
      effects: [{ type: 'send_to_worker', attempt: s.attempt, nextOutput: s.output + 1, findings, ...(updateBase ? { updateBase } : {}) }] };
  }
  return attemptFailed(s, `Output ${MAX_OUTPUTS} still required changes`, findings);
}

/**
 * The output conflicts with the moved base: the worker resolves the conflicts as an extra output that does not count
 * toward MAX_OUTPUTS. After MAX_CONFLICT_REWORKS in a row, the next one counts like any rework (so an attempt stays
 * bounded) and the CTO is told (conflict_limit), so it can serialise the tickets that collide.
 */
function conflictRework(s: TicketState, findings: string[], baseSha: string): { state: TicketState; effects: Effect[] } {
  if (s.conflictStreak < MAX_CONFLICT_REWORKS) {
    return { state: { ...s, phase: 'working', output: s.output + 1, conflictReworks: s.conflictReworks + 1, conflictStreak: s.conflictStreak + 1, outputReason: 'conflict' },
      effects: [{ type: 'send_to_worker', attempt: s.attempt, nextOutput: s.output + 1, findings, updateBase: baseSha, conflict: true }] };
  }
  const r = requiresChanges(s, findings, baseSha);
  return { state: r.state, effects: [{ type: 'conflict_limit', attempt: s.attempt, reworks: s.conflictStreak }, ...r.effects] };
}

function attemptFailed(s: TicketState, reason: string, findings: string[]): { state: TicketState; effects: Effect[] } {
  const failed: Effect = { type: 'attempt_failed', attempt: s.attempt, reason, findings };
  if (s.attempt < MAX_ATTEMPTS) {
    return { state: { ...s, phase: 'cto_revision' }, effects: [failed, { type: 'notify_cto', reason }] };
  }
  return { state: { ...s, phase: 'escalated' }, effects: [failed, { type: 'escalate_to_owner', reason: `Attempt ${s.attempt} failed: ${reason}` }] };
}
