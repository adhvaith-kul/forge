import assert from 'node:assert/strict';
import test from 'node:test';
import { excerptOf as serverExcerptOf } from '#git';
import type { InboxItem, ReviewComment, ReviewVerdict, Task, TaskEvent, VerificationResult } from '#shared';
import type { TaskDiff, TaskDiffFile } from '../apps/web/src/api.ts';
import { checksStatus } from '../apps/web/src/pr/checks.ts';
import { byStatus, commentPlace, commentRules, includesOpen, placeDrafts } from '../apps/web/src/pr/comments.ts';
import { canComment, diffStep, fileNote, filesLabel, isTaskDiff, mergeTarget, patchBytes, pathLabel, shortSha, startsCollapsed } from '../apps/web/src/pr/diff.ts';
import { directoriesOf, treePaths } from '../apps/web/src/pr/fileTree.ts';
import { canRequestChanges, eventLine, mergeState, overlapsOf, primaryAction, resolutionAction, tabStates, workerOf, workingOn } from '../apps/web/src/pr/page.ts';
import { commentLines, excerptOf, hasLine, hunksIn, nearestRow, parseFilePatch } from '../apps/web/src/pr/patch.ts';
import { logAsText, logRows } from '../apps/web/src/pr/runLog.ts';
import { buildTimeline } from '../apps/web/src/pr/timeline.ts';
import type { CommentDraft } from '../apps/web/src/shell/commentDrafts.ts';
import type { TaskLog } from '../apps/web/src/shell/taskEvents.ts';

// Two hunks: lines 10-13 (old) / 10-14 (new), and 40-42 / 41-43.
const PATCH = [
  'diff --git a/src/a.ts b/src/a.ts',
  'index 111..222 100644',
  '--- a/src/a.ts',
  '+++ b/src/a.ts',
  '@@ -10,4 +10,5 @@ function a() {',
  ' ctx ten',
  '-old eleven',
  '+new eleven',
  '+new twelve',
  ' ctx thirteen',
  ' ctx fourteen',
  '@@ -40,3 +41,3 @@',
  ' ctx forty-one',
  '-old forty-one',
  '+new forty-two',
  ' ctx forty-three',
  '\\ No newline at end of file',
  '',
].join('\n');
const patch = parseFilePatch(PATCH);

const draft = (over: Partial<CommentDraft> = {}): CommentDraft => ({
  id: 'd1',
  taskId: 't1',
  baseSha: 'b1',
  headSha: 'h1',
  rev: 1,
  begunAt: 1,
  file: 'src/a.ts',
  side: 'additions',
  lineStart: 11,
  lineEnd: 11,
  excerpt: 'new eleven',
  body: 'x',
  saving: false,
  error: null,
  diffChanged: false,
  ...over,
});

const task = (over: Partial<Task> = {}): Task => ({
  id: 't1',
  projectId: 'p1',
  initiativeId: null,
  title: 'Task',
  description: '',
  track: 'feature',
  status: 'pr_open',
  acceptanceCriteria: [],
  verificationOracle: null,
  dependsOn: [],
  branch: 'al/x',
  worktreePath: '/w',
  mergeIntent: null,
  mergeSteps: [],
  prNumber: null,
  prUrl: null,
  ciStatus: 'none',
  changedFiles: [],
  verifications: [],
  diffmap: null,
  reviews: [],
  headSha: 'h1',
  baseSha: 'b1',
  blockedReason: null,
  retryCount: 0,
  createdBy: 'human:local',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...over,
});

const comment = (over: Partial<ReviewComment> = {}): ReviewComment => ({
  id: 'c1',
  projectId: 'p1',
  taskId: 't1',
  baseSha: 'b1',
  headSha: 'h1',
  file: 'src/a.ts',
  side: 'additions',
  lineStart: 11,
  lineEnd: 11,
  excerpt: 'new eleven',
  body: 'why',
  authorId: 'human:local',
  status: 'open',
  sentRun: null,
  firstSentRun: null,
  createdAt: '2026-01-01T03:00:00.000Z',
  updatedAt: '2026-01-01T03:00:00.000Z',
  ...over,
});

const verification = (over: Partial<VerificationResult> = {}): VerificationResult => ({
  command: 'npm test',
  kind: 'shell',
  passed: true,
  exitCode: 0,
  summary: 'Passed',
  durationMs: 10,
  ranAt: '2026-01-01T01:00:00.000Z',
  ...over,
});

const review = (over: Partial<ReviewVerdict> = {}): ReviewVerdict => ({
  id: 'r1',
  taskId: 't1',
  reviewerProvider: 'codex-acp',
  reviewerModel: 'gpt',
  reviewerFamily: 'openai',
  verdict: 'approve',
  intentScore: 5,
  simplicityScore: 5,
  summary: 'Fine',
  findings: [],
  createdAt: '2026-01-01T02:00:00.000Z',
  ...over,
});

const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  id: 'i1',
  projectId: 'p1',
  kind: 'signoff',
  title: 'Ready to merge',
  body: '',
  entityType: 'task',
  entityId: 't1',
  options: [
    { id: 'merge', label: 'Approve & Merge', consequence: '' },
    { id: 'request_changes', label: 'Request changes', consequence: '' },
  ],
  payload: null,
  status: 'open',
  chosenOption: null,
  resolutionNote: null,
  requestedBy: 'agent:reviewer:openai',
  resolvedBy: null,
  createdAt: '2026-01-01T02:30:00.000Z',
  resolvedAt: null,
  ...over,
});

// ---------------------------------------------------------------------------
// Patches
// ---------------------------------------------------------------------------

test('a patch is read the way the server reads it: the same lines have the same text on both sides', () => {
  for (const side of ['additions', 'deletions'] as const) {
    for (let a = 8; a <= 45; a++) {
      for (let b = a; b <= Math.min(a + 5, 46); b++) {
        assert.equal(excerptOf(patch, side, a, b), serverExcerptOf(PATCH, side, a, b), `${side} ${a}-${b}`);
      }
    }
  }
  assert.equal(hasLine(patch, 'additions', 12), true);
  assert.equal(hasLine(patch, 'deletions', 14), false);
});

test('content that looks like a header is content', () => {
  const tricky = parseFilePatch(['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', '--- a/y', '+++ b/y', ' @@ -1 +1 @@', ''].join('\n'));
  assert.equal(tricky.hunks.length, 1);
  assert.deepEqual(tricky.hunks[0]!.rows.map((r) => r.text), ['-- a/y', '++ b/y', '@@ -1 +1 @@']);
});

test('comment lines: one line, and a range on the side it started on', () => {
  const lines = (anchor: [number, 'additions' | 'deletions'], end: [number, 'additions' | 'deletions']) => {
    const r = commentLines('src/a.ts', patch, { line: anchor[0], side: anchor[1] }, { line: end[0], side: end[1] });
    return r && [r.side, r.lineStart, r.lineEnd];
  };
  assert.deepEqual(lines([11, 'additions'], [11, 'additions']), ['additions', 11, 11]);
  assert.deepEqual(lines([11, 'additions'], [13, 'additions']), ['additions', 11, 13]);
  assert.deepEqual(lines([13, 'additions'], [11, 'additions']), ['additions', 11, 13], 'dragged upwards');
  // From a removed line down into added ones: the removed side's lines between them.
  assert.deepEqual(lines([11, 'deletions'], [13, 'additions']), ['deletions', 11, 12]);
  assert.deepEqual(lines([12, 'additions'], [11, 'deletions']), ['additions', 11, 12]);
  // A range never leaves its hunk, and a line the patch does not show cannot start one.
  assert.deepEqual(lines([13, 'additions'], [43, 'additions']), ['additions', 13, 14]);
  assert.deepEqual(lines([42, 'additions'], [10, 'additions']), ['additions', 41, 42]);
  assert.equal(lines([30, 'additions'], [31, 'additions']), null);
});

test('a range covers at most 20 lines, from where it started', () => {
  const long = parseFilePatch(`--- a/x\n+++ b/x\n@@ -0,0 +1,30 @@\n${Array.from({ length: 30 }, (_, i) => `+l${i + 1}`).join('\n')}\n`);
  const span = (a: number, b: number) => {
    const r = commentLines('x', long, { line: a, side: 'additions' }, { line: b, side: 'additions' })!;
    return [r.lineStart, r.lineEnd];
  };
  assert.deepEqual(span(2, 30), [2, 21]);
  assert.deepEqual(span(30, 2), [11, 30]);
});

test('hunks by range: only those showing one of the lines, as they are in the patch', () => {
  assert.equal(hunksIn(patch, 12, 12)!.includes('@@ -40,3'), false);
  assert.equal(hunksIn(patch, 14, 41)!, PATCH);
  assert.equal(hunksIn(patch, 43, 60)!.includes('@@ -10,4'), false);
  assert.equal(hunksIn(patch, 15, 40), null);
  // What is left is still a patch of its own.
  assert.equal(excerptOf(parseFilePatch(hunksIn(patch, 42, 42)!), 'additions', 42, 42), 'new forty-two');
});

// ---------------------------------------------------------------------------
// Diffs and comments
// ---------------------------------------------------------------------------

const diffFile = (over: Partial<TaskDiffFile> = {}): TaskDiffFile => ({
  path: 'src/a.ts',
  oldPath: null,
  status: 'modified',
  additions: 3,
  deletions: 2,
  binary: false,
  tooLarge: false,
  patch: PATCH,
  ...over,
});

const diff = (over: Partial<TaskDiff> = {}): TaskDiff => ({
  files: [],
  truncated: false,
  totalAdditions: 0,
  totalDeletions: 0,
  baseRef: 'main',
  headRef: 'h1',
  baseSha: 'b1',
  headSha: 'h1',
  commentable: true,
  patchesOmitted: false,
  ...over,
});

test('a pair’s diff is kept; another pair is loaded, unless text is being written on the one shown', () => {
  assert.equal(diffStep(null, task(), true), 'load');
  assert.equal(diffStep(diff(), task(), true), 'keep');
  assert.equal(diffStep(diff(), task({ headSha: 'h2' }), false), 'load');
  assert.equal(diffStep(diff(), task({ headSha: 'h2' }), true), 'stale');
  assert.equal(diffStep(diff({ commentable: false }), task(), false), 'load');
  // The server filled in the base of an older task after it was loaded here.
  assert.equal(isTaskDiff(diff(), task({ baseSha: null })), true);
  assert.equal(isTaskDiff(diff(), task({ baseSha: 'b2' })), false);
});

test('comments can be written on a recorded pair while the task awaits merge or is blocked', () => {
  assert.equal(canComment(task(), diff()), true);
  assert.equal(canComment(task({ status: 'blocked' }), diff()), true);
  assert.equal(canComment(task({ status: 'building' }), diff()), false);
  assert.equal(canComment(task({ status: 'merged' }), diff()), false);
  assert.equal(canComment(task(), diff({ commentable: false })), false);
  assert.equal(canComment(task(), null), false);
});

test('large files start collapsed; only full commit ids are shortened', () => {
  assert.equal(startsCollapsed(diffFile({ additions: 250, deletions: 250 })), false);
  assert.equal(startsCollapsed(diffFile({ additions: 251, deletions: 250 })), true);
  assert.equal(shortSha('a'.repeat(40)), 'aaaaaaa');
  assert.equal(shortSha('main'), 'main');
});

test('a file without lines says why, and is not folded away for its size', () => {
  assert.equal(fileNote(diffFile()), null);
  assert.equal(fileNote(diffFile({ binary: true, additions: 0, deletions: 0 })), 'Binary file');
  assert.equal(fileNote(diffFile({ tooLarge: true, additions: 90_000 })), 'Too large to show');
  assert.equal(fileNote(diffFile({ status: 'renamed', oldPath: 'src/old.ts', additions: 0, deletions: 0 })), 'No lines changed');
  assert.equal(startsCollapsed(diffFile({ tooLarge: true, additions: 90_000 })), false);
});

test('a renamed file is named by both paths; a cut list of files says there are more', () => {
  assert.equal(pathLabel(diffFile()), 'src/a.ts');
  assert.equal(pathLabel(diffFile({ status: 'renamed', oldPath: 'src/old.ts' })), 'src/old.ts → src/a.ts');
  assert.equal(filesLabel(diff({ files: [diffFile()] })), '1 file');
  assert.equal(filesLabel(diff({ files: [diffFile(), diffFile()] })), '2 files');
  assert.equal(filesLabel(diff({ files: [diffFile()], truncated: true })), '1+ files');
});

test('a comment is current only on exactly its own pair', () => {
  assert.equal(commentPlace(comment(), diff()), 'current');
  assert.equal(commentPlace(comment(), diff({ headSha: 'h2' })), 'outdated');
  assert.equal(commentPlace(comment(), diff({ baseSha: 'b2' })), 'outdated');
  assert.equal(commentPlace(comment({ baseSha: '' }), diff({ baseSha: null })), 'outdated');
  assert.equal(commentPlace(comment(), null), 'unknown');
});

test('what may be done with a comment follows its status and whether a worker ever got it', () => {
  assert.deepEqual(commentRules(comment()), { canEdit: true, canDelete: true, canResolve: true, canReopen: false });
  assert.deepEqual(commentRules(comment({ firstSentRun: 2 })), { canEdit: false, canDelete: false, canResolve: true, canReopen: false });
  assert.deepEqual(commentRules(comment({ status: 'sent', sentRun: 2, firstSentRun: 2 })), { canEdit: false, canDelete: false, canResolve: true, canReopen: false });
  // Sent, and not known yet whether the worker got it.
  assert.deepEqual(commentRules(comment({ status: 'sent', sentRun: 2, firstSentRun: null })), { canEdit: false, canDelete: false, canResolve: true, canReopen: false });
  assert.deepEqual(commentRules(comment({ status: 'resolved' })), { canEdit: false, canDelete: false, canResolve: false, canReopen: true });
});

test('comment lists: by status, and counted', () => {
  const list = [comment({ id: 'a', status: 'resolved' }), comment({ id: 'b' }), comment({ id: 'c', status: 'sent' }), comment({ id: 'd' })];
  assert.deepEqual(byStatus(list).map((c) => c.id), ['b', 'd', 'c', 'a']);
  assert.equal(includesOpen(list), 'Includes 2 open comments');
  assert.equal(includesOpen([comment()]), 'Includes 1 open comment');
  assert.equal(includesOpen([]), null);
  assert.equal(includesOpen(null), null);
});

test('drafts are on the shown diff only when they were begun on it; others can be placed where their exact text is', () => {
  const shown = diff();
  const on = draft({ id: 'on' });
  const empty = draft({ id: 'empty', headSha: 'h0', body: ' ' });
  const others = [
    draft({ id: 'same', headSha: 'h0', lineStart: 12, lineEnd: 12, excerpt: 'new twelve' }),
    draft({ id: 'range', headSha: 'h0', lineStart: 11, lineEnd: 12, excerpt: 'new eleven\nnew twelve' }),
    draft({ id: 'changed', headSha: 'h0', lineStart: 13, lineEnd: 13, excerpt: 'something else' }),
    draft({ id: 'gone', baseSha: 'b0', file: 'src/gone.ts' }),
    draft({ id: 'taken', headSha: 'h0' }), // on the lines `on` is written on
    draft({ id: 'saving', headSha: 'h0', lineStart: 12, lineEnd: 12, excerpt: 'new twelve', saving: true }),
  ];
  const patchOf = (file: string) => (file === 'src/a.ts' ? patch : null);
  const result = placeDrafts([on, empty, ...others], shown, patchOf);
  assert.deepEqual(result.placed.map((d) => d.id), ['on']);
  assert.deepEqual(result.unplaced.map((u) => [u.draft.id, u.placeable]), [
    ['same', true],
    ['range', true],
    ['changed', false],
    ['gone', false],
    ['taken', false],
    ['saving', false],
  ]);
  // Not a recorded pair: nothing can be placed on it, and nothing is on it.
  const branch = placeDrafts([on, others[0]!], diff({ commentable: false }), patchOf);
  assert.deepEqual([branch.placed, branch.unplaced.map((u) => u.placeable)], [[], [false, false]]);
});

test('merging names the commit that is shown, and waits for it to be reviewed when another one is recorded', () => {
  assert.deepEqual(mergeTarget(task(), null), { headSha: 'h1', blocked: null });
  assert.deepEqual(mergeTarget(task(), diff()), { headSha: 'h1', blocked: null });
  assert.deepEqual(mergeTarget(task({ headSha: 'h2' }), diff()), { headSha: 'h1', blocked: 'Reload the changes to review the new commit' });
  // The branch as it is now is no commit's diff: what the header shows counts.
  assert.deepEqual(mergeTarget(task({ headSha: 'h2' }), diff({ commentable: false, headSha: null })), { headSha: 'h2', blocked: null });
  assert.deepEqual(mergeTarget(task({ headSha: null }), null), { headSha: null, blocked: null });
});

test('a merge that was begun is in flight, or nobody knows what came of it', () => {
  const intent = { mode: 'github', headSha: 'h1', baseBranch: 'main', baseHead: null, override: false, resolution: null, startedAt: '', runner: null, accepted: false, problem: null } as const;
  assert.equal(mergeState(task()), null);
  assert.equal(mergeState(task({ mergeIntent: intent })), 'merging');
  assert.equal(mergeState(task({ mergeIntent: { ...intent, problem: 'GitHub could not be read' } })), 'unknown');
});

test('timeline: what became of a merge and of its worktree', () => {
  const rows = buildTimeline(
    [
      event('merge_dropped', { mode: 'local', headSha: 'abcdef1234' }, { seq: 1, text: 'The merge of abcdef1 did not happen: main does not contain it', level: 'warn' }),
      event('merged', { mode: 'local', headSha: 'abcdef1234', override: false }, { seq: 2 }),
      event('worktree_kept', { files: 2, commits: 0 }, { seq: 3, text: 'Worktree kept: 2 uncommitted files' }),
      event('worktree_removed', { files: 2, commits: 1 }, { seq: 4 }),
      event('worktree_removed', { files: 0, commits: 0 }, { seq: 5 }),
    ],
    [],
    [],
    task({ status: 'merged' }),
  );
  assert.deepEqual(rows.map((r) => [r.kind, r.sentence, r.body?.type === 'text' ? r.body.text : null]), [
    ['failed', 'did not merge the change', 'The merge of abcdef1 did not happen: main does not contain it'],
    ['merged', 'merged the change', null],
    ['worktree', 'kept the worktree', 'Worktree kept: 2 uncommitted files'],
    ['worktree', 'removed the worktree with 2 uncommitted files and 1 commit', null],
    ['worktree', 'removed the worktree', null],
  ]);
  // Merged into the wrong branch: the owner has something to undo.
  const dropped = (level: 'warn' | 'error') => buildTimeline([event('merge_dropped', { mode: 'local', headSha: 'abcdef1234' }, { level })], [], [], task())[0]?.tone;
  assert.deepEqual([dropped('warn'), dropped('error')], ['warn', 'bad']);
});

test('settling an Inbox item asks for the same thing as its button on the task’s page', () => {
  const of = (ids: Array<string | null>) => ids.map((id) => resolutionAction(id));
  assert.deepEqual(of(['merge', 'override_merge', 'request_changes', 'rework', 'retry', 'add_memory', null]), ['merge', 'merge', 'changes', 'changes', 'run', 'resolve', 'resolve']);
});

test('a diff’s text is counted as UTF-8', () => {
  assert.equal(patchBytes(diff({ files: [diffFile({ patch: 'aé' }), diffFile({ patch: '' }), diffFile({ patch: '😀' })] })), 7);
});

test('the row beside: the same one, else the nearest with a line, the upper of two', () => {
  assert.equal(nearestRow([0, 1, 2, 24, 25], 2), 2);
  assert.equal(nearestRow([0, 1, 2, 24, 25], 12), 2);
  assert.equal(nearestRow([0, 1, 2, 24, 25], 14), 3);
  assert.equal(nearestRow([0, 4], 2), 0);
  assert.equal(nearestRow([], 2), null);
});

test('checks as one line: the latest review counts, earlier ones are superseded', () => {
  assert.equal(checksStatus(task()), null);
  assert.deepEqual(checksStatus(task({ verifications: [verification(), verification()], reviews: [review({ verdict: 'request_changes' }), review()] })), {
    state: 'pass',
    label: 'All 3 checks passed',
  });
  assert.equal(checksStatus(task({ verifications: [verification({ passed: false }), verification()] }))!.label, '1 of 2 failing');
  assert.equal(checksStatus(task({ reviews: [review({ verdict: 'flag_human' })] }))!.label, '1 of 1 pending');
  assert.equal(checksStatus(task({ verifications: [verification({ skipped: true }), verification()] }))!.label, '1 of 2 passed, 1 skipped');
  assert.equal(checksStatus(task({ verifications: [verification()] }))!.label, '1 check passed');
});

test('the tree gives only a file that is also a directory another name', () => {
  assert.deepEqual(directoriesOf(['a/b/c.ts', 'd.ts']), ['a/', 'a/b/']);
  const tree = treePaths(['a', 'a/b.ts', 'c.ts']);
  assert.deepEqual(tree.paths.slice(1), ['a/b.ts', 'c.ts']);
  assert.notEqual(tree.toTree('a'), 'a');
  assert.equal(tree.fromTree(tree.toTree('a')), 'a');
  assert.equal(tree.fromTree('a/'), null);
});

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

type EventOf<K extends TaskEvent['kind']> = Extract<TaskEvent, { kind: K }>;
let seq = 0;
function event<K extends TaskEvent['kind']>(kind: K, data: EventOf<K>['data'], over: Partial<EventOf<K>> = {}): TaskEvent {
  seq += 1;
  return {
    id: `e${seq}`,
    projectId: 'p1',
    taskId: 't1',
    seq,
    run: 1,
    at: `2026-01-01T01:00:${String(seq).padStart(2, '0')}.000Z`,
    level: 'info',
    text: '',
    kind,
    data,
    ...over,
  } as TaskEvent;
}
const started = (run = 1, over: Partial<EventOf<'run_started'>> = {}) =>
  event('run_started', { reason: 'run', inboxId: null, provider: 'claude-acp', model: 'm1' }, { run, ...over });

test('one primary action per status', () => {
  assert.deepEqual(
    (['backlog', 'ready', 'building', 'verifying', 'reviewing', 'pr_open', 'merged', 'blocked'] as const).map(primaryAction),
    [null, 'run', null, null, null, 'merge', null, 'run_again'],
  );
});

test('Request Changes: awaiting merge, or blocked with an open blocker of its own that offers rework', () => {
  const blocker = item({ kind: 'blocker', options: [{ id: 'rework', label: '', consequence: '' }] });
  const blocked = task({ status: 'blocked' });
  assert.equal(canRequestChanges(task(), []), true);
  assert.equal(canRequestChanges(blocked, []), false);
  assert.equal(canRequestChanges(blocked, [blocker]), true);
  assert.equal(canRequestChanges(blocked, [{ ...blocker, status: 'resolved' }]), false);
  assert.equal(canRequestChanges(blocked, [{ ...blocker, entityId: 't2' }]), false);
  assert.equal(canRequestChanges(blocked, [{ ...blocker, options: [{ id: 'retry', label: '', consequence: '' }] }]), false);
  assert.equal(canRequestChanges(task({ status: 'building' }), [blocker]), false);
});

test('tabs: what will apply later is disabled with a reason, what never will is hidden', () => {
  const log = (events: TaskEvent[], loaded = true): TaskLog => ({ events, loaded, complete: loaded, loadingOlder: false, error: null });
  const fresh = task({ status: 'ready', branch: null });
  assert.deepEqual(tabStates(fresh, log([]), []), {
    summary: 'available',
    diffmap: { disabledReason: 'Drawn after the worker finishes' },
    timeline: { disabledReason: 'Nothing has happened yet' },
    code: { disabledReason: 'No branch yet' },
  });
  assert.equal(tabStates(fresh, log([started()]), null).timeline, 'available');
  assert.equal(tabStates(fresh, log([], false), null).timeline, 'available', 'not known yet');
  assert.equal(tabStates(fresh, log([]), [comment()]).timeline, 'available');
  assert.equal(tabStates({ ...fresh, reviews: [review()] }, log([]), null).timeline, 'available');
  const merged = tabStates(task({ status: 'merged', branch: null }), log([]), []);
  assert.deepEqual([merged.diffmap, merged.code], ['hidden', 'hidden']);
  assert.equal(tabStates(task(), log([]), []).code, 'available');
});

test('working: since the latest run started, and the latest event as one line', () => {
  assert.deepEqual(workingOn([]), { since: null, line: null });
  const events = [started(1), started(2), event('agent_text', {}, { text: 'first\n\nsecond line\n' })];
  assert.deepEqual(workingOn(events), { since: events[1]!.at, line: 'second line' });
  assert.equal(eventLine(event('log', {}, { text: '' })), '');
});

test('the worker is the latest run’s, else its session’s, else the configured one', () => {
  const session = { provider: 'codex-acp', model: 's' };
  const configured = { provider: 'fake', model: 'c' };
  assert.deepEqual(workerOf([started()], session, configured), { provider: 'claude-acp', model: 'm1' });
  assert.deepEqual(workerOf([], session, configured), session);
  assert.deepEqual(workerOf([], undefined, configured), configured);
  assert.equal(workerOf([], undefined, undefined), null);
});

test('overlaps: each other task once, with the files it shares with this one', () => {
  const overlaps = [
    { file: 'a', taskIds: ['t1', 't2'], taskTitles: ['One', 'Two'] },
    { file: 'b', taskIds: ['t2', 't1', 't3'], taskTitles: ['Two', 'One', 'Three'] },
    { file: 'c', taskIds: ['t2', 't3'], taskTitles: ['Two', 'Three'] },
  ];
  assert.deepEqual(overlapsOf('t1', overlaps), [
    { taskId: 't2', title: 'Two', files: ['a', 'b'] },
    { taskId: 't3', title: 'Three', files: ['b'] },
  ]);
  assert.deepEqual(overlapsOf('t9', overlaps), []);
});

test('the run log separates runs and copies what is loaded', () => {
  const events = [event('log', {}, { run: 0, text: 'before' }), started(1, { text: 'Run 1' }), event('tool', { name: 'read_file', phase: 'end' }), started(2, { text: 'Run 2' })];
  assert.deepEqual(logRows(events).map((r) => (r.type === 'run' ? `run ${r.run}` : r.kind)), ['run 0', 'log', 'run 1', 'run_started', 'tool', 'run 2', 'run_started']);
  assert.equal(logAsText(events).split('\n').length, 7);
  assert.ok(logAsText(events).includes('INFO tool read_file finished'));
  assert.equal(logAsText([]), '');
});

test('pieces of the worker’s text that follow each other are one row', () => {
  const text = (t: string, run = 1) => event('agent_text', {}, { run, text: t });
  const rows = logRows([text('Set'), text('tle it.'), event('log', {}, { text: 'x' }), text('More'), text('Other run', 2)]);
  assert.deepEqual(rows.map((r) => (r.type === 'run' ? `run ${r.run}` : r.text)), ['run 1', 'Settle it.', 'x', 'More', 'run 2', 'Other run']);
});

// ---------------------------------------------------------------------------
// Timeline
// ---------------------------------------------------------------------------

const checkEvent = (command: string, passed: boolean, run = 1) =>
  event('verification', { command, checkKind: 'shell', passed, skipped: false, exitCode: 0, vaultHandle: null, durationMs: 1 }, { run, text: `${command}: ok` });

test('timeline: milestones in order; log, tool and text events are not in it', () => {
  seq = 0;
  const events = [
    started(),
    event('log', {}, { text: 'x' }),
    event('tool', { name: 'a', phase: 'start' }),
    event('agent_text', {}, { text: 'x' }),
    event('commit', { sha: 'abcdef1234', committed: true, files: 2 }),
    checkEvent('a', true),
    checkEvent('b', false),
    event('diffmap', { nodes: 3 }, { text: 'summary' }),
    event('review', { reviewId: 'r1', verdict: 'approve', provider: 'codex-acp', model: 'gpt', family: 'openai', findings: 0 }),
    event('pr', { action: 'opened', number: 7, url: null }),
    event('signoff', { inboxId: 'i1', itemKind: 'signoff' }, { text: 'Ready to merge' }),
    event('failed', { phase: 'commit' }, { text: 'why' }),
    event('merged', { mode: 'local', headSha: 'abcdef1234', override: false }, { run: 0 }),
  ];
  const rows = buildTimeline(events, [], [item()], task({ reviews: [review()] }));
  assert.deepEqual(rows.map((r) => r.kind), ['run', 'commit', 'checks', 'diffmap', 'review', 'pr', 'signoff', 'failed', 'merged']);
  assert.deepEqual(rows.map((r) => r.sentence), [
    'started run 1',
    'committed 2 files',
    'ran 2 checks: 1 failed',
    'drew the Diffmap · 3 stops',
    'approved the change',
    'opened PR #7',
    'asked for sign-off',
    'run 1 failed during commit',
    'merged the change',
  ]);
  assert.equal(rows[1]!.detail, 'abcdef1');
  assert.deepEqual(rows[2]!.body, { type: 'checks', checks: [{ command: 'a', state: 'pass', summary: 'ok' }, { command: 'b', state: 'fail', summary: 'ok' }] });
  assert.equal(rows[4]!.body!.type, 'review');
});

test('timeline: each run’s checks are one row', () => {
  const events = [checkEvent('a', true, 1), checkEvent('b', true, 1), checkEvent('a', true, 2)];
  assert.deepEqual(buildTimeline(events, [], [], task()).map((r) => r.sentence), ['ran 2 checks: all passed', 'ran 1 check: passed']);
});

test('timeline: how a sign-off or blocker was resolved is on its row', () => {
  const resolved = item({ status: 'resolved', chosenOption: 'request_changes', resolutionNote: ' fix it ', resolvedBy: 'human:local', resolvedAt: '2026-01-02T00:00:00.000Z' });
  const raised = event('signoff', { inboxId: 'i1', itemKind: 'signoff' }, { text: 'Ready' });
  const body = buildTimeline([raised], [], [resolved], task())[0]!.body;
  assert.deepEqual(body, {
    type: 'outcome',
    title: 'Ready',
    outcome: { status: 'resolved', choice: 'Request changes', note: 'fix it', by: 'human:local', at: '2026-01-02T00:00:00.000Z' },
  });
  // Not known while the Inbox history is not loaded.
  assert.deepEqual(buildTimeline([raised], [], [], task())[0]!.body, { type: 'outcome', title: 'Ready', outcome: null });
});

test('timeline: a request shows its note and the comments it sent, also when a later run sent them again', () => {
  const sent = [comment({ id: 'c1', status: 'sent', sentRun: 3, firstSentRun: 2 }), comment({ id: 'c2', status: 'sent', sentRun: 3, firstSentRun: 3 })];
  const events = [
    event('changes_requested', { inboxId: 'i1', note: 'do it' }, { run: 2 }),
    event('feedback_sent', { requestRun: 2, inboxId: 'i1', hasNote: true, commentIds: ['c1'] }, { run: 2 }),
    event('feedback_returned', { requestRun: 2 }, { run: 2 }),
    event('feedback_sent', { requestRun: 2, inboxId: 'i1', hasNote: true, commentIds: ['c1', 'c2', 'gone'] }, { run: 3 }),
  ];
  const row = buildTimeline(events, sent, [item({ status: 'resolved', resolvedBy: 'human:ana' })], task()).find((r) => r.kind === 'changes')!;
  assert.equal(row.actor, 'human:ana');
  assert.equal(row.sentence, 'requested changes · 2 comments');
  assert.deepEqual(row.body, { type: 'changes', note: 'do it', comments: sent, undelivered: false });
});

test('timeline: what a run took back was not delivered, until a later run sent it', () => {
  const c1 = comment({ id: 'c1' });
  const asked = event('changes_requested', { inboxId: 'i1', note: null }, { run: 2 });
  const sent = event('feedback_sent', { requestRun: 2, inboxId: 'i1', hasNote: false, commentIds: ['c1'] }, { run: 2 });
  const returned = event('feedback_returned', { requestRun: 2 }, { run: 2 });
  const body = (events: TaskEvent[]) => buildTimeline(events, [c1], [item()], task()).find((r) => r.kind === 'changes')!.body;
  assert.equal(body([asked]), null);
  assert.deepEqual(body([asked, sent]), { type: 'changes', note: null, comments: [c1], undelivered: false });
  assert.deepEqual(body([asked, sent, returned]), { type: 'changes', note: null, comments: [c1], undelivered: true });
  // The comment was withdrawn before the run that delivered the request.
  const again = event('feedback_sent', { requestRun: 2, inboxId: 'i1', hasNote: true, commentIds: [] }, { run: 3 });
  assert.equal(body([asked, sent, returned, again]), null);
});

test('timeline: before events existed, the task’s own records are shown, once', () => {
  const old = task({ verifications: [verification()], reviews: [review()] });
  const before = buildTimeline([], [comment()], [item(), item({ id: 'other', entityId: 't2' }), item({ id: 'd', kind: 'decision' })], old);
  assert.deepEqual(before.map((r) => [r.kind, r.at.slice(11, 16)]), [
    ['checks', '01:00'],
    ['review', '02:00'],
    ['signoff', '02:30'],
    ['comment', '03:00'],
  ]);
  const events = [
    checkEvent('npm test', true),
    event('review', { reviewId: 'r1', verdict: 'approve', provider: 'codex-acp', model: 'gpt', family: 'openai', findings: 0 }),
    event('signoff', { inboxId: 'i1', itemKind: 'signoff' }),
  ];
  assert.deepEqual(buildTimeline(events, [], [item()], old).map((r) => r.kind), ['checks', 'review', 'signoff']);
});
