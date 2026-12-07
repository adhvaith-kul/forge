import { z } from 'zod';
import { REVIEW_COMMENT_LIMITS, ReviewCommentStatusSchema } from './reviewComments.ts';

/** Bounds for the persistent task event log (TigerStyle: nothing is unbounded). */
export const TASK_EVENT_LIMITS = {
  maxText: 4_000,
  /** Newest events kept per task; older ones are dropped. */
  maxPerTask: 5_000,
  maxPage: 1_000,
  /** The worker's text is written as one `agent_text` event per this many ms or chars, whichever comes first. */
  agentTextMs: 1_000,
  agentTextChars: 2_000,
  maxToolName: 200,
  /** A tool event's id, kind and status; its input (as JSON) and output. */
  maxToolField: 200,
  maxToolInput: 1_000,
  maxToolOutput: 2_000,
} as const;

/** `text` cut to `max` characters, ending in `…` when cut, and never through a surrogate pair. */
export function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, safeCut(text, max - 1))}…`;
}

/** The largest index ≤ `at` that does not leave half of a surrogate pair at the end. */
export function safeCut(text: string, at: number): number {
  const code = text.charCodeAt(at - 1);
  return code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

export const TaskEventLevelSchema = z.enum(['info', 'warn', 'error']);
export type TaskEventLevel = z.infer<typeof TaskEventLevelSchema>;

const base = {
  id: z.string().min(1),
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  /** Position in the task's log: 1, 2, 3… without gaps. */
  seq: z.number().int().positive(),
  /** Which run of the task wrote it: 1 for the first recorded run. 0 = outside any recorded run. */
  run: z.number().int().nonnegative(),
  at: z.string().min(1),
  level: TaskEventLevelSchema,
  text: z.string().max(TASK_EVENT_LIMITS.maxText),
};

function eventOf<K extends string, D extends z.ZodType>(kind: K, data: D) {
  return z.object({ ...base, kind: z.literal(kind), data });
}

const NoData = z.object({}).strict();

export const TaskEventSchema = z.discriminatedUnion('kind', [
  /** The run was accepted. `reason` is what asked for it; `inboxId` the Inbox item that did, if any. */
  eventOf(
    'run_started',
    z.object({
      reason: z.enum(['run', 'retry', 'changes']),
      inboxId: z.string().nullable(),
      provider: z.string(),
      model: z.string(),
    }),
  ),
  eventOf('log', NoData),
  /**
   * A tool call starting or ending. Detail where the runtime gives it (absent in events written before it was kept):
   * the call's `id` and `kind`, its `input` as JSON, and at its end its `output` and `status` (e.g. `completed`,
   * `failed`, `cancelled`, `interrupted`, `unfinished`), each bounded.
   */
  eventOf(
    'tool',
    z.object({
      name: z.string(),
      phase: z.enum(['start', 'end']),
      id: z.string().max(TASK_EVENT_LIMITS.maxToolField).optional(),
      kind: z.string().max(TASK_EVENT_LIMITS.maxToolField).optional(),
      status: z.string().max(TASK_EVENT_LIMITS.maxToolField).optional(),
      input: z.string().max(TASK_EVENT_LIMITS.maxToolInput).optional(),
      output: z.string().max(TASK_EVENT_LIMITS.maxToolOutput).optional(),
    }),
  ),
  /** A piece of the worker's own text, in order. */
  eventOf('agent_text', NoData),
  /** A piece of the worker's reasoning, in order (where its provider sends it). */
  eventOf('agent_thought', NoData),
  eventOf('commit', z.object({ sha: z.string().nullable(), committed: z.boolean(), files: z.number().int().nonnegative() })),
  /** One per check. */
  eventOf(
    'verification',
    z.object({
      command: z.string(),
      checkKind: z.enum(['shell', 'http', 'playwright', 'devtools']),
      passed: z.boolean(),
      skipped: z.boolean(),
      exitCode: z.number().int(),
      vaultHandle: z.string().nullable(),
      durationMs: z.number(),
    }),
  ),
  eventOf('diffmap', z.object({ nodes: z.number().int().nonnegative() })),
  eventOf(
    'review',
    z.object({
      reviewId: z.string(),
      verdict: z.enum(['approve', 'request_changes', 'flag_human']),
      provider: z.string(),
      model: z.string(),
      family: z.string(),
      findings: z.number().int().nonnegative(),
    }),
  ),
  eventOf('pr', z.object({ action: z.enum(['opened', 'pushed']), number: z.number().int().positive(), url: z.string().nullable() })),
  /** A sign-off or blocker was raised in the Inbox. How it was resolved is on the Inbox item itself. */
  eventOf('signoff', z.object({ inboxId: z.string(), itemKind: z.enum(['signoff', 'blocker']) })),
  /** Written with the `run_started` of the run it asked for. The comments it sent carry that run in `sentRun`. */
  eventOf('changes_requested', z.object({ inboxId: z.string().nullable(), note: z.string().max(TASK_EVENT_LIMITS.maxText).nullable() })),
  /**
   * The run handed feedback to its worker (a `feedback_returned` of the same run takes that back). `requestRun` is the run it was asked for with (of its `changes_requested`
   * event; of its `run_started` event for a retry), also when a later run sends it again.
   */
  eventOf(
    'feedback_sent',
    z.object({
      requestRun: z.number().int().positive(),
      inboxId: z.string().nullable(),
      hasNote: z.boolean(),
      commentIds: z.array(z.string()).max(REVIEW_COMMENT_LIMITS.maxPerTask),
    }),
  ),
  /** The worker showed no activity before its turn failed or the server ended: what this run sent did not reach it. */
  eventOf('feedback_returned', z.object({ requestRun: z.number().int().positive() })),
  eventOf('merged', z.object({ mode: z.enum(['github', 'local', 'none']), headSha: z.string().nullable(), override: z.boolean() })),
  /** A merge that was begun did not happen: nothing holds the task any more. */
  eventOf('merge_dropped', z.object({ mode: z.enum(['github', 'local']), headSha: z.string() })),
  /** The worktree was not removed after the merge: what is counted would have been lost. */
  eventOf('worktree_kept', z.object({ files: z.number().int().nonnegative(), commits: z.number().int().nonnegative() })),
  /** Someone had the worktree removed with what it held. */
  eventOf('worktree_removed', z.object({ files: z.number().int().nonnegative(), commits: z.number().int().nonnegative() })),
  /** The run ended without a reviewed result; the task is blocked. `phase` is where it ended. */
  eventOf('failed', z.object({ phase: z.string() })),
]);
export type TaskEvent = z.infer<typeof TaskEventSchema>;
export type TaskEventKind = TaskEvent['kind'];

/** What a writer provides; the log assigns id, seq and time. */
type InputOf<E> = E extends TaskEvent ? { kind: E['kind']; text: string; data: E['data']; level?: TaskEventLevel } : never;
export type TaskEventInput = InputOf<TaskEvent>;

/** `GET /api/tasks/:id/events`: oldest first. `firstSeq`/`lastSeq` bound the whole log (0 when empty). */
export interface TaskEventPage {
  events: TaskEvent[];
  hasMore: boolean;
  firstSeq: number;
  lastSeq: number;
}

/** A comment as it was before a send. */
export const SentCommentSchema = z.object({
  id: z.string(),
  status: ReviewCommentStatusSchema,
  sentRun: z.number().int().positive().nullable(),
});
export type SentComment = z.infer<typeof SentCommentSchema>;

/**
 * Feedback a run was accepted with and whose worker has not finished its turn with it yet. The task's next run
 * sends it again, whatever starts that run, so an early failure or a restart never loses a request.
 */
export const OwedFeedbackSchema = z
  .object({
    /** The run that took the open comments last (they carry it in `sentRun`). */
    run: z.number().int().positive(),
    /** The run it was asked for with; stays when another run sends it again. Not recorded by older builds. */
    requestRun: z.number().int().positive().optional(),
    reason: z.enum(['retry', 'changes']),
    /** The Inbox item it came from; null when the sign-off had been dismissed. */
    inboxId: z.string().nullable(),
    note: z.string().nullable(),
    /**
     * Set from the moment `run` sends it until the worker's turn shows activity or completes (then it was delivered),
     * or fails without any (then everything goes back to this): `run` and the comments as they were before.
     */
    pending: z
      .object({ run: z.number().int().positive(), comments: z.array(SentCommentSchema).max(REVIEW_COMMENT_LIMITS.maxPerTask) })
      .nullable()
      .default(null),
  })
  .transform((owed) => ({ ...owed, requestRun: owed.requestRun ?? owed.run }));
export type OwedFeedback = z.infer<typeof OwedFeedbackSchema>;
