// The CTO's wake policy (docs/ORCHESTRATOR.md §3.4). Every event kind is classified here, explicitly; nothing is
// inferred from names or text. Each CTO turn re-reads its whole context, so the CTO is woken only for events that
// need its decision; the rest are queued and delivered, in order and exactly once, with the next wake.
//
//   immediate  the owner is waiting: start a turn now (and take everything queued with it)
//   batched    needs a CTO decision: start a turn after WAKE_BATCH_MS, collecting whatever else arrives meanwhile
//   queued     information only (the app's procedure handles it): never starts a turn on its own
import type { CtoEvent, CtoEventKind } from './memory.ts';

export type WakeRule = 'immediate' | 'batched' | 'queued';

/** The batching window for `batched` events (fixed; tests override it through CtoServiceOptions.wakeBatchMs). */
export const WAKE_BATCH_MS = 10_000;

/** One entry per event kind. `merge_readiness` and `worker_finished` depend on an explicit payload field (see below). */
export const WAKE_POLICY: Record<CtoEventKind, WakeRule | ((payload: Record<string, unknown>) => WakeRule)> = {
  owner_message: 'immediate',          // the owner wrote in the CTO chat
  discussion_mention: 'immediate',     // the owner wrote @CTO in a discussion
  question_answered: 'batched',        // the owner answered the CTO's question
  schedule: 'batched',                 // an owner-configured scheduled time
  worker_failed: 'batched',            // a ticket's worker failed or was stopped
  worker_waiting: 'batched',           // a ticket's worker is waiting for input
  attempt_failed: 'batched',           // an attempt used up its outputs: the CTO revises the ticket or escalates
  ticket_escalated: 'batched',         // escalated to the owner (the CTO keeps the owner informed)
  ticket_paused: 'batched',            // paused (usage limit, owner stop, review failure, app error)
  review_verdict: 'batched',           // every selected reviewer has decided on an output (or an advisory review the CTO asked for)
  review_failed: 'batched',            // a review could not complete; the ticket is paused until resumed
  merge_readiness: p => (p.eligible === true ? 'batched' : 'queued'), // eligible: the CTO may merge it; otherwise it waits for the owner
  merged: 'batched',                   // a merge landed (by the CTO or the owner): dependent steps may start
  merge_refused: 'batched',            // the merge re-check refused it
  merge_rejected: 'batched',           // the owner rejected a merge
  merge_reverted: 'batched',           // the owner reverted a merge
  // The procedure commits the output, runs checks and starts reviews by itself — but only for a turn it handles (the
  // explicit `procedureHandles` field, TicketController.procedureHandlesTurn). Any other finished turn (e.g. a worker
  // whose ticket awaits merge, or one ending with an error there) is recorded nowhere, so it wakes the CTO (demo
  // 2026-11-01: two such queued events left the CTO idle for 10 minutes).
  worker_finished: p => (p.procedureHandles === false ? 'batched' : 'queued'),
  ci_completed: 'queued',              // the procedure acts on the check result by itself (pass → review, fail → back to the worker)
  qa_ready: 'batched',                 // a ticket's acceptance tests are ready (they fail on the base): its worker can start now
  qa_failed: 'batched',                // QA could not produce valid failing tests: retry (qa_request) or start without them, with a reason
  qa_tests_protected: 'queued',        // the app undid a worker's change to the QA tests and told the worker (the procedure handles it)
  writer_done: 'queued',               // the technical writer produced an output (it goes through checks, review and merge by itself)
  spec_gap_reported: 'batched',        // a worker reported a gap in the spec/design/tech design: the CTO may raise it (spec_issue_raise)
  block_resolved: 'batched',           // the owner resolved a blocked item directly (not by answering a question): the CTO picks the work up again
  conflict_rework: 'queued',           // an output went back to its worker only to resolve conflicts with the moved base (the procedure handles it)
  conflict_rework_limit: 'batched',    // the free conflict reworks in a row are used up: the CTO should serialise the tickets that collide
};

export function wakeRule(e: Pick<CtoEvent, 'kind' | 'payload'>): WakeRule {
  const r = WAKE_POLICY[e.kind];
  return typeof r === 'function' ? r(e.payload ?? {}) : r;
}
