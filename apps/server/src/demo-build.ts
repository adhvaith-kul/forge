import type { ReviewComment, Task, TaskEventInput } from '#shared';
import type { Store } from '#store';
import { BRANCH_FILES, DEMO_BRANCH_TEST_COUNT, lineSpan, type DemoRepo } from './demo-repo.ts';

const MINUTE_MS = 60_000;
/** How long ago the demo task's two runs started. */
const RUN_1_AGO_MIN = 190;
const RUN_2_AGO_MIN = 45;

export function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * MINUTE_MS).toISOString();
}

export const DEMO_REVIEW_TIMES = { run1: minutesAgo(RUN_1_AGO_MIN - 8), run2: minutesAgo(RUN_2_AGO_MIN - 9) };

/** What `npm test` on the demo branch printed, as the Verification Runner would have kept it. */
export function demoTestOutput(store: Store, projectId: string): string {
  const names = [...BRANCH_FILES['test/funnel.test.js']!.matchAll(/^test\('([^']+)'/gm)].map((m) => m[1]!);
  const lines = [
    '> pulsemetrics@0.3.0 test',
    '> node --test',
    '',
    ...names.map((name, i) => `✔ ${name} (${(0.4 + i * 0.9).toFixed(1)}ms)`),
    `ℹ tests ${names.length}`,
    `ℹ pass ${names.length}`,
    'ℹ fail 0',
    'ℹ duration_ms 180',
  ];
  return store.putVaultEntry({
    projectId,
    sourceTool: 'shell',
    label: 'npm test',
    summary: `npm test (${lines.length} lines)`,
    rawContent: lines.join('\n'),
  }).handle;
}

/** A comment on the one line of `file` (as it is on the branch) that contains `needle`. */
function seedComment(
  store: Store,
  task: Task,
  input: { baseSha: string; headSha: string; file: keyof typeof BRANCH_FILES; needle: string; body: string; at: string },
): ReviewComment {
  const line = lineSpan(input.file, input.needle).startLine;
  return store.comments.create({
    projectId: task.projectId,
    taskId: task.id,
    baseSha: input.baseSha,
    headSha: input.headSha,
    file: input.file,
    side: 'additions',
    lineStart: line,
    lineEnd: line,
    excerpt: BRANCH_FILES[input.file]!.split('\n')[line - 1]!,
    body: input.body,
    authorId: 'human:local',
    at: input.at,
  }).comment;
}

/**
 * The seeded task's history: run 1 was sent back with a note and a comment on its commit, run 2 answered both and
 * waits for sign-off with one open comment on its own commit. Events, comments and Inbox items agree.
 */
export function seedBuildHistory(
  store: Store,
  input: { task: Task; repo: DemoRepo; signoffId: string; firstSignoffId: string; note: string; vaultHandle: string },
): void {
  const { task, repo } = input;
  const outdated = seedComment(store, task, {
    baseSha: repo.baseSha,
    headSha: repo.firstSha,
    file: 'src/db/funnel-query.js',
    needle: 'SELECT session, name FROM events',
    body: 'This trusts `session` to rotate daily, but the hash on this branch never does. DP1 has to land with it.',
    at: minutesAgo(RUN_2_AGO_MIN + 12),
  });
  store.comments.markSent([outdated.id], 2);
  store.comments.confirmSent([outdated.id], 2);
  seedComment(store, task, {
    baseSha: repo.baseSha,
    headSha: repo.headSha,
    file: 'src/ingest/session-hash.js',
    needle: "digest('hex').slice(0, 16)",
    body: '16 hex characters is 64 bits. Fine at this volume, but say so next to it so nobody shortens it further.',
    at: minutesAgo(4),
  });

  const at = (ago: number, run: number, event: TaskEventInput) => store.taskEvents.append(task.id, run, event, minutesAgo(ago));
  const log = (ago: number, run: number, text: string) => at(ago, run, { kind: 'log', text, data: {} });
  const tool = (ago: number, run: number, name: string) => {
    at(ago, run, { kind: 'tool', text: name, data: { name, phase: 'start' } });
    at(ago, run, { kind: 'tool', text: name, data: { name, phase: 'end' } });
  };
  const said = (ago: number, run: number, text: string) => at(ago, run, { kind: 'agent_text', text, data: {} });
  const worker = { provider: 'fake', model: 'fake-studio-v2' };
  const check = (ago: number, run: number, text: string, vaultHandle: string | null = null) =>
    at(ago, run, {
      kind: 'verification',
      text,
      data: { command: 'npm test', checkKind: 'shell', passed: true, skipped: false, exitCode: 0, vaultHandle, durationMs: 180 },
    });
  const review = (ago: number, run: number, reviewId: string, text: string, findings: number) =>
    at(ago, run, {
      kind: 'review',
      text,
      data: { reviewId, verdict: 'approve', provider: 'codex-acp', model: 'gpt-5.3-codex', family: 'openai', findings },
    });

  const r1 = RUN_1_AGO_MIN;
  at(r1, 1, { kind: 'run_started', text: 'Run 1 started (fake · fake-studio-v2)', data: { reason: 'run', inboxId: null, ...worker } });
  log(r1, 1, 'Creating isolated git worktree from main...');
  log(r1, 1, 'Running worker (fake · fake-studio-v2)...');
  said(r1 - 1, 1, 'Reading the draft funnel query first. It counts each step on its own, so a deep link straight to checkout still converts.');
  tool(r1 - 1, 1, 'read_file');
  tool(r1 - 4, 1, 'write_file');
  said(r1 - 5, 1, 'The query is now one ordered pass per session, and funnels outside 2–5 distinct steps are rejected before any SQL runs.');
  at(r1 - 6, 1, { kind: 'commit', text: `Commit ${repo.firstSha.slice(0, 7)} · 1 file(s)`, data: { sha: repo.firstSha, committed: true, files: 1 } });
  check(r1 - 6, 1, 'npm test: Passed (180ms)');
  at(r1 - 7, 1, { kind: 'diffmap', text: 'Replaces the unordered draft funnel with a strictly ordered, bounded query.', data: { nodes: 1 } });
  review(r1 - 8, 1, 'rev_demo_0', 'The ordered query is right, but the branch covers DP2 only.', 1);
  at(r1 - 8, 1, { kind: 'signoff', text: 'Ready to merge (run 1)', data: { inboxId: input.firstSignoffId, itemKind: 'signoff' } });

  const r2 = RUN_2_AGO_MIN;
  at(r2, 2, { kind: 'changes_requested', text: 'Changes requested', data: { inboxId: input.firstSignoffId, note: input.note } });
  at(r2, 2, { kind: 'run_started', text: 'Run 2 started (fake · fake-studio-v2)', data: { reason: 'changes', inboxId: input.firstSignoffId, ...worker } });
  log(r2, 2, 'Reusing worktree (continuing the previous attempt).');
  log(r2, 2, 'Running worker (fake · fake-studio-v2)...');
  at(r2, 2, {
    kind: 'feedback_sent',
    text: 'Feedback sent to the worker',
    data: { requestRun: 2, inboxId: input.firstSignoffId, hasNote: true, commentIds: [outdated.id] },
  });
  log(r2, 2, 'Sent 1 review comment(s) to the worker.');
  said(r2 - 1, 2, 'The salt belongs in the hasher, so the query never sees a raw IP. Keying the HMAC with the UTC day makes sessions unlinkable across days.');
  tool(r2 - 2, 2, 'write_file');
  tool(r2 - 4, 2, 'write_file');
  said(r2 - 5, 2, 'Added tests for rotation, the step bounds, the deep link, an empty window, and the 20k-event budget.');
  at(r2 - 6, 2, { kind: 'commit', text: `Commit ${repo.headSha.slice(0, 7)} · 3 file(s)`, data: { sha: repo.headSha, committed: true, files: 3 } });
  check(r2 - 6, 2, `npm test: Passed · ${DEMO_BRANCH_TEST_COUNT}/${DEMO_BRANCH_TEST_COUNT} node:test cases green`, input.vaultHandle);
  at(r2 - 7, 2, { kind: 'diffmap', text: 'Rotates session hashes daily and keeps the ordered, bounded funnel query.', data: { nodes: 3 } });
  review(r2 - 9, 2, 'rev_demo_1', 'Tightly scoped. The DP1/DP2 boundary matches the Axiomatic Design Matrix.', 1);
  at(r2 - 9, 2, { kind: 'signoff', text: 'Ready to merge (run 2)', data: { inboxId: input.signoffId, itemKind: 'signoff' } });
}
