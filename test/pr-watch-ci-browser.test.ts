import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { agent, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';
import { BROWSER_MCP_NAME, buildBrowserMcpServer, findPlaywrightMcpCli, PrWatcher, prBlockerTitle, prEndLogText, resolveBrowserMcpServer } from '#build';
import { GITHUB_CI_LIMITS, GitHubClient, type PullRequestStatus } from '#git';
import { runAcpClientTurn, type RuntimeTurnRequest } from '#runtime';
import { openDatabase, Store } from '#store';
import { createApp } from '../apps/server/src/app.ts';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);

// ---------------------------------------------------------------------------
// A fake `gh` on PATH: answers by subcommand from responses.json, records every call's arguments.
// ---------------------------------------------------------------------------
interface Answer {
  stdout?: string;
  stderr?: string;
  code?: number;
}

function withFakeGh(): { dir: string; answer: (key: string, a: Answer) => void; calls: () => string[][]; restore: () => void } {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-fakegh-')));
  const responses = path.join(dir, 'responses.json');
  const callsFile = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(responses, '{}');
  fs.writeFileSync(
    path.join(dir, 'gh'),
    `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
const all = JSON.parse(fs.readFileSync(${JSON.stringify(responses)}, 'utf8'));
let key = args.slice(0, 2).join(' ');
if (args[0] === 'run') key = args[0] + ' ' + args[1] + ' ' + args[2];
if (args[0] === 'api') key = args.some((a) => a.includes('addPullRequestReviewThreadReply')) ? 'reply' : args.some((a) => a.includes('reviewThreads')) ? 'threads' : args.some((a) => a.includes('nameWithOwner')) ? 'owner' : 'api';
// A later page of threads: 'threads <cursor>' when there is an answer for it.
const after = args.find((a) => a.startsWith('after='));
if (key === 'threads' && after && all['threads ' + after.slice(6)]) key = 'threads ' + after.slice(6);
const a = all[key] || { stderr: 'no answer for ' + key, code: 9 };
process.stdout.write(a.stdout || '');
process.stderr.write(a.stderr || '');
// Not process.exit: it would cut off output still being written to the pipe.
process.exitCode = a.code || 0;
`,
    { mode: 0o755 },
  );
  const path0 = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${path0}`;
  return {
    dir,
    answer: (key, a) => {
      const all = JSON.parse(fs.readFileSync(responses, 'utf8')) as Record<string, Answer>;
      all[key] = a;
      fs.writeFileSync(responses, JSON.stringify(all));
    },
    calls: () =>
      fs.existsSync(callsFile)
        ? fs
            .readFileSync(callsFile, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((l) => JSON.parse(l) as string[])
        : [],
    restore: () => {
      process.env.PATH = path0;
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

const checks = (items: Array<{ name: string; bucket: string; link: string }>) => JSON.stringify(items.map((c) => ({ ...c, state: c.bucket.toUpperCase() })));

test('GitHubClient CI: failing Actions runs are found by number from github.com links, and their logs are tailed and bounded', async () => {
  const gh = withFakeGh();
  try {
    const client = new GitHubClient();
    gh.answer('pr checks', {
      code: 1, // gh pr checks ends with 1 when a check failed; its JSON is still the answer
      stdout: checks([
        { name: 'test', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/123/job/9' },
        { name: 'test (again)', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/123/job/10' },
        { name: 'lint', bucket: 'cancel', link: 'https://github.com/o/r/actions/runs/456' },
        { name: 'build', bucket: 'pass', link: 'https://github.com/o/r/actions/runs/789/job/1' },
        { name: 'external', bucket: 'fail', link: 'https://ci.example.com/o/r/actions/runs/111' },
        { name: 'odd', bucket: 'fail', link: 'https://github.com/o/r/actions/runs/12abc/job/1' },
        { name: 'app', bucket: 'fail', link: 'https://github.com/o/r/runs/21' },
      ]),
    });
    const long = Array.from({ length: 300 }, (_, i) => `\u001b[31mline ${i + 1}\u001b[0m`).join('\n');
    gh.answer('run view 123', { stdout: long });
    gh.answer('run view 456', { stdout: 'lint broke\n' });

    const res = await client.getFailingCiLogs(gh.dir, 7);
    assert.ok(res.ok);
    assert.deepEqual(res.runIds, ['123', '456']);
    assert.deepEqual(res.checkNames, ['test', 'test (again)', 'lint', 'external', 'odd', 'app']);
    assert.ok(res.logs.includes('=== Run 123 ===') && res.logs.includes('=== Run 456 ===\nlint broke'));
    assert.ok(res.logs.includes('[100 earlier lines left out]') && res.logs.includes('line 300') && !res.logs.includes('line 100\n'));
    assert.ok(!res.logs.includes('\u001b'), 'terminal sequences are removed');
    const viewed = gh.calls().filter((c) => c[0] === 'run');
    assert.deepEqual(viewed, [
      ['run', 'view', '123', '--log-failed'],
      ['run', 'view', '456', '--log-failed'],
    ]);
    assert.deepEqual(gh.calls()[0], ['pr', 'checks', '7', '--json', 'name,state,bucket,link']);

    // Tail lines are bounded: 5 when asked, never more than 1000.
    const five = await client.getFailingCiLogs(gh.dir, 7, { check: 'test', tailLines: 5 });
    assert.ok(five.ok);
    assert.deepEqual(five.runIds, ['123']);
    assert.deepEqual(five.checkNames, ['test'], 'a check is named exactly');
    assert.ok(five.logs.includes('[295 earlier lines left out]'));
    const huge = Array.from({ length: 3_000 }, (_, i) => `row ${i}`).join('\n');
    gh.answer('run view 123', { stdout: huge });
    const capped = await client.getFailingCiLogs(gh.dir, 7, { check: 'test', tailLines: 50_000 });
    assert.ok(capped.ok && capped.logs.includes(`[${3_000 - GITHUB_CI_LIMITS.maxTailLines} earlier lines left out]`));

    // All logs together are bounded in characters.
    gh.answer('run view 123', { stdout: Array.from({ length: 1_000 }, () => 'x'.repeat(300)).join('\n') });
    const wide = await client.getFailingCiLogs(gh.dir, 7, { tailLines: 1_000 });
    assert.ok(wide.ok && wide.logs.length <= GITHUB_CI_LIMITS.maxLogChars + 40 && wide.logs.startsWith('…[earlier output left out]'));

    // A log that cannot be read says so; gh that cannot answer is a failure.
    gh.answer('run view 456', { code: 1, stderr: 'log expired' });
    const partial = await client.getFailingCiLogs(gh.dir, 7, { check: 'lint' });
    assert.ok(partial.ok && partial.logs.includes('Could not read its log: log expired'));
    gh.answer('pr checks', { code: 4, stderr: 'gh auth login required' });
    assert.deepEqual(await client.getFailingCiLogs(gh.dir, 7), { ok: false, error: 'gh auth login required' });
    gh.answer('pr checks', { stdout: 'not json' });
    assert.equal((await client.getFailingCiLogs(gh.dir, 7)).ok, false);
    await assert.rejects(client.getFailingCiLogs(gh.dir, 0), /Invalid PR number/);
  } finally {
    gh.restore();
  }
});

test('GitHubClient CI: rerun reruns the failed jobs of at most five failing runs, and says which', async () => {
  const gh = withFakeGh();
  try {
    const client = new GitHubClient();
    gh.answer('pr checks', {
      code: 1,
      stdout: checks(Array.from({ length: 7 }, (_, i) => ({ name: `job${i}`, bucket: 'fail', link: `https://github.com/o/r/actions/runs/${100 + i}/job/1` }))),
    });
    for (let i = 0; i < 7; i++) gh.answer(`run rerun ${100 + i}`, {});
    gh.answer('run rerun 101', { code: 1, stderr: 'run 101 cannot be rerun' });
    const res = await client.rerunFailedCi(gh.dir, 7);
    assert.deepEqual(res, { ok: true, rerunIds: ['100', '102', '103', '104'] });
    const reruns = gh.calls().filter((c) => c[0] === 'run');
    assert.deepEqual(reruns.map((c) => c[2]), ['100', '101', '102', '103', '104'], 'at most five runs');
    assert.ok(reruns.every((c) => c[1] === 'rerun' && c[3] === '--failed' && c.length === 4));

    assert.deepEqual(await client.rerunFailedCi(gh.dir, 7, { check: 'job1' }), { ok: false, error: 'run 101: run 101 cannot be rerun' });
    gh.answer('pr checks', { stdout: checks([{ name: 'ok', bucket: 'pass', link: 'https://github.com/o/r/actions/runs/5' }]) });
    const none = await client.rerunFailedCi(gh.dir, 7);
    assert.equal(none.ok, false);
  } finally {
    gh.restore();
  }
});

const thread = (id: string, isResolved: boolean) => ({
  id,
  isResolved,
  isOutdated: false,
  path: 'src/a.ts',
  line: isResolved ? null : 12,
  comments: { nodes: [{ id: `c-${id}`, body: 'Why?', createdAt: '2026-12-01T00:00:00Z', url: `https://github.com/o/r/pull/7#${id}`, author: isResolved ? null : { login: 'rev' } }] },
});
const threadsPage = (endCursor: string | null, nodes: unknown[]) =>
  JSON.stringify({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } } } });
const threadsAnswer = (...nodes: unknown[]) => threadsPage(null, nodes);
const ownerAnswer = (id: string, number: number, nameWithOwner: string) => JSON.stringify({ data: { node: { id, pullRequest: { number, repository: { nameWithOwner } } } } });

test('GitHubClient review threads: read and answered over GraphQL on github.com only, parsed strictly', async () => {
  const gh = withFakeGh();
  try {
    const client = new GitHubClient();
    gh.answer('threads', { stdout: threadsAnswer(thread('PRRT_open', false), thread('PRRT_done', true)) });
    const open = await client.listReviewThreads(gh.dir, 7);
    assert.ok(open.ok);
    assert.deepEqual(open.threads, [
      {
        id: 'PRRT_open',
        isResolved: false,
        isOutdated: false,
        path: 'src/a.ts',
        line: 12,
        comments: [{ id: 'c-PRRT_open', author: 'rev', body: 'Why?', createdAt: '2026-12-01T00:00:00Z', url: 'https://github.com/o/r/pull/7#PRRT_open' }],
      },
    ]);
    const all = await client.listReviewThreads(gh.dir, 7, { includeResolved: true });
    assert.ok(all.ok && all.threads.length === 2 && all.threads[1]!.comments[0]!.author === null);
    const listed = gh.calls()[0]!;
    assert.deepEqual(listed.slice(0, 4), ['api', '--hostname', 'github.com', 'graphql']);
    assert.ok(listed.includes('number=7') && listed.includes('owner={owner}'));

    for (const bad of ['{}', threadsAnswer({ ...thread('PRRT_x', false), id: 'bad id!' }), threadsAnswer({ ...thread('PRRT_x', false), isResolved: 'no' })]) {
      gh.answer('threads', { stdout: bad });
      assert.equal((await client.listReviewThreads(gh.dir, 7)).ok, false, bad);
    }
    gh.answer('threads', { code: 1, stderr: 'GraphQL: Could not resolve to a PullRequest' });
    assert.deepEqual(await client.listReviewThreads(gh.dir, 7), { ok: false, error: 'GraphQL: Could not resolve to a PullRequest' });

    gh.answer('reply', { stdout: JSON.stringify({ data: { addPullRequestReviewThreadReply: { comment: { id: 'PRRC_1', url: 'https://github.com/o/r/pull/7#r1' } } } }) });
    assert.deepEqual(await client.replyToReviewThread(gh.dir, 'PRRT_open', '@/etc/passwd fixed'), { ok: true, commentId: 'PRRC_1', url: 'https://github.com/o/r/pull/7#r1' });
    const replied = gh.calls().at(-1)!;
    assert.deepEqual(replied.slice(0, 4), ['api', '--hostname', 'github.com', 'graphql']);
    // A raw field: gh never reads a file for a body that starts with `@`.
    assert.equal(replied[replied.indexOf('body=@/etc/passwd fixed') - 1], '-f');
    assert.equal(replied[replied.indexOf('thread=PRRT_open') - 1], '-f');
    await assert.rejects(client.replyToReviewThread(gh.dir, 'PRRT x; rm', 'hi'), /Invalid review thread id/);
    await assert.rejects(client.replyToReviewThread(gh.dir, 'PRRT_open', '   '), /A reply is 1 to/);
    gh.answer('reply', { stdout: '{"data":null}', code: 0 });
    assert.equal((await client.replyToReviewThread(gh.dir, 'PRRT_open', 'ok')).ok, false);
  } finally {
    gh.restore();
  }
});

test('GitHubClient review threads: later pages are read up to the page cap, so threads past the first 50 are found', async () => {
  const gh = withFakeGh();
  try {
    const client = new GitHubClient();
    const page = (n: number, from: number) => Array.from({ length: n }, (_, i) => thread(`PRRT_${from + i}`, (from + i) % 2 === 1));
    gh.answer('threads', { stdout: threadsPage('c1', page(50, 0)) });
    gh.answer('threads c1', { stdout: threadsPage('c2', page(50, 50)) });
    gh.answer('threads c2', { stdout: threadsPage(null, page(10, 100)) });
    const all = await client.listReviewThreads(gh.dir, 7, { includeResolved: true });
    assert.ok(all.ok);
    assert.equal(all.threads.length, 110);
    assert.equal(all.threads.at(-1)!.id, 'PRRT_109');
    const open = await client.listReviewThreads(gh.dir, 7);
    assert.ok(open.ok && open.threads.length === 55 && open.threads.every((t) => !t.isResolved));
    const listed = gh.calls().filter((c) => c.some((a) => a.includes('reviewThreads')));
    // The cursor is sent as a raw string field.
    assert.equal(listed[1]![listed[1]!.indexOf('after=c1') - 1], '-f');
    assert.ok(!listed[0]!.some((a) => a.startsWith('after=')));

    // A PR that always says there is more: read at most maxThreadPages pages.
    gh.answer('threads', { stdout: threadsPage('loop', page(50, 0)) });
    gh.answer('threads loop', { stdout: threadsPage('loop', page(50, 0)) });
    const before = gh.calls().length;
    const capped = await client.listReviewThreads(gh.dir, 7, { includeResolved: true });
    assert.ok(capped.ok && capped.threads.length === 50 * GITHUB_CI_LIMITS.maxThreadPages);
    assert.equal(gh.calls().length - before, GITHUB_CI_LIMITS.maxThreadPages);
  } finally {
    gh.restore();
  }
});

test('GitHubClient review threads: whose a thread is, by one node(id) lookup — PR number and repo, any case', async () => {
  const gh = withFakeGh();
  try {
    const client = new GitHubClient();
    // The PR has hundreds of threads: the lookup never lists them.
    gh.answer('owner', { stdout: ownerAnswer('PRRT_300', 7, 'Owner/Repo') });
    assert.deepEqual(await client.reviewThreadBelongsToPr(gh.dir, 'PRRT_300', 7, 'owner/repo'), { ok: true, belongs: true });
    assert.deepEqual(await client.reviewThreadBelongsToPr(gh.dir, 'PRRT_300', 8, 'owner/repo'), { ok: true, belongs: false });
    assert.deepEqual(await client.reviewThreadBelongsToPr(gh.dir, 'PRRT_300', 7, 'owner/other'), { ok: true, belongs: false });
    const asked = gh.calls().at(-1)!;
    assert.deepEqual(asked.slice(0, 4), ['api', '--hostname', 'github.com', 'graphql']);
    assert.equal(asked[asked.indexOf('thread=PRRT_300') - 1], '-f');
    assert.ok(!gh.calls().some((c) => c.some((a) => a.includes('reviewThreads'))));
    assert.deepEqual(await client.reviewThreadOwner(gh.dir, 'PRRT_300'), { ok: true, owner: { prNumber: 7, repo: 'Owner/Repo' } });

    // No such node (GitHub answers an error and node null), or a node that is no review thread: nobody's thread.
    gh.answer('owner', { code: 1, stdout: JSON.stringify({ data: { node: null }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve' }] }) });
    assert.deepEqual(await client.reviewThreadBelongsToPr(gh.dir, 'PRRT_gone', 7, 'owner/repo'), { ok: true, belongs: false });
    gh.answer('owner', { stdout: JSON.stringify({ data: { node: {} } }) });
    assert.deepEqual(await client.reviewThreadBelongsToPr(gh.dir, 'I_issue', 7, 'owner/repo'), { ok: true, belongs: false });
    gh.answer('owner', { code: 1, stderr: 'HTTP 502' });
    assert.deepEqual(await client.reviewThreadBelongsToPr(gh.dir, 'PRRT_300', 7, 'owner/repo'), { ok: false, error: 'HTTP 502' });
    await assert.rejects(client.reviewThreadOwner(gh.dir, 'PRRT x'), /Invalid review thread id/);
  } finally {
    gh.restore();
  }
});

test('GitHubClient CI: runs of another repository are skipped with a repo, failures are clipped and stripped, tailLines NaN is the default', async () => {
  const gh = withFakeGh();
  try {
    const client = new GitHubClient();
    gh.answer('pr checks', {
      code: 1,
      stdout: checks([
        ...Array.from({ length: 6 }, (_, i) => ({ name: `ext${i}`, bucket: 'fail', link: `https://github.com/third/party/actions/runs/${900 + i}` })),
        { name: 'test', bucket: 'fail', link: 'https://github.com/O/R/actions/runs/11/job/2' },
      ]),
    });
    gh.answer('run view 11', { stdout: `\u001b]8;;https://x\u0007link\u001b]8;;\u0007 \u001b[31mred\u001b[0m\n`.repeat(3) });
    const own = await client.getFailingCiLogs(gh.dir, 7, { repo: 'o/r', tailLines: Number.NaN });
    assert.ok(own.ok);
    assert.deepEqual(own.runIds, ['11'], 'third-party runs do not take the five places');
    assert.ok(own.logs.includes('link red') && !own.logs.includes('\u001b') && !own.logs.includes('\u0007'));
    const anyRepo = await client.getFailingCiLogs(gh.dir, 7, { tailLines: Number.POSITIVE_INFINITY });
    assert.ok(anyRepo.ok && anyRepo.runIds.length === GITHUB_CI_LIMITS.maxRuns, 'without a repo, every Actions run counts');

    gh.answer('pr checks', { code: 4, stderr: `\u001b[31m${'x'.repeat(10_000)}\u001b[0m` });
    const failed = await client.rerunFailedCi(gh.dir, 7, { repo: 'o/r' });
    assert.ok(!failed.ok && failed.error.length <= GITHUB_CI_LIMITS.maxFailureChars + 20 && failed.error.endsWith('…[truncated]') && !failed.error.includes('\u001b'));
  } finally {
    gh.restore();
  }
});

// ---------------------------------------------------------------------------
// PrWatcher
// ---------------------------------------------------------------------------
function watchedTask(store: Store, opts: { githubRepo?: string | null } = {}) {
  const project = store.createProject({ name: 'W', repoPath: '/tmp/al-prwatch', githubRepo: opts.githubRepo === undefined ? 'o/r' : opts.githubRepo });
  const created = store.createTask({ projectId: project.id, title: 'Watched' });
  const task = store.updateTask(created.id, { status: 'pr_open', prNumber: 7, prUrl: 'https://github.com/o/r/pull/7', headSha: SHA_A, ciStatus: 'pending' })!;
  return { project, task };
}

function fakeStatus(initial: PullRequestStatus) {
  let status = initial;
  const asked: number[] = [];
  return {
    github: {
      getPullRequestStatus: async (_cwd: string, n: number) => {
        asked.push(n);
        return status;
      },
    },
    set: (patch: Partial<PullRequestStatus>) => void (status = { ...status, ...patch }),
    asked,
  };
}

test('PrWatcher: CI newly failed raises one blocker for the reviewed head; passing is recorded; another head is ignored', async () => {
  const store = new Store(openDatabase(':memory:'));
  const { project, task } = watchedTask(store);
  const other = watchedTask(store, { githubRepo: null }); // not on GitHub: never read
  const gh = fakeStatus({ state: 'OPEN', ciStatus: 'failed', mergeable: 'MERGEABLE', headSha: SHA_A.toUpperCase() });
  const updated: string[] = [];
  const inbox: string[] = [];
  const events: string[] = [];
  const watcher = new PrWatcher({
    store,
    github: gh.github,
    intervalMs: 0,
    onTaskUpdated: (_p, id) => updated.push(id),
    onInboxUpdated: (p) => inbox.push(p),
    onTaskEvent: (_p, _t, e) => events.push(e.kind),
  });

  const first = await watcher.pollOnce();
  assert.equal(first.checked, 1);
  assert.deepEqual(gh.asked, [7]);
  assert.equal(store.getTask(task.id)!.ciStatus, 'failed');
  assert.equal(store.getTask(other.task.id)!.ciStatus, 'pending');
  const blockers = () => store.listInbox(project.id).filter((i) => i.kind === 'blocker' && i.entityId === task.id);
  assert.equal(blockers().length, 1);
  assert.equal(blockers()[0]!.title, prBlockerTitle('ci_failed', 7, SHA_A));
  assert.equal(blockers()[0]!.requestedBy, 'system:pr-watch');
  assert.deepEqual(updated, [task.id]);
  assert.deepEqual(inbox, [project.id]);
  assert.deepEqual(events, ['signoff']);

  // Still failed: nothing more. Failing again after a pending read, with the blocker open: no second blocker.
  await watcher.pollOnce();
  gh.set({ ciStatus: 'pending' });
  await watcher.pollOnce();
  assert.equal(store.getTask(task.id)!.ciStatus, 'pending');
  gh.set({ ciStatus: 'failed' });
  await watcher.pollOnce();
  assert.equal(blockers().length, 1, 'deduplicated while one is open');

  // Resolved, then failing anew: a new blocker.
  store.resolveInboxItem(blockers()[0]!.id, { chosenOption: 'inspect', resolvedBy: 'human:t' });
  gh.set({ ciStatus: 'passed' });
  await watcher.pollOnce();
  assert.equal(store.getTask(task.id)!.ciStatus, 'passed');
  gh.set({ ciStatus: 'failed' });
  await watcher.pollOnce();
  assert.equal(blockers().length, 1);
  assert.equal(store.listInbox(project.id, true).filter((i) => i.entityId === task.id).length, 2);

  // GitHub's head is another commit: what it says is not this task's.
  gh.set({ ciStatus: 'passed', headSha: SHA_B, mergeable: 'CONFLICTING' });
  await watcher.pollOnce();
  assert.equal(store.getTask(task.id)!.ciStatus, 'failed');
  gh.set({ headSha: null });
  await watcher.pollOnce();
  assert.equal(store.getTask(task.id)!.ciStatus, 'failed');
  assert.equal(blockers().length, 1, 'no conflict blocker for another head');

  // A busy task is not read.
  const busy = new PrWatcher({ store, github: gh.github, intervalMs: 0, isTaskBusy: () => true });
  gh.asked.length = 0;
  assert.equal((await busy.pollOnce()).checked, 0);
  assert.deepEqual(gh.asked, []);
});

test('PrWatcher: a conflict raises one blocker; a PR merged or closed elsewhere is logged once and leaves the task as it is', async () => {
  const store = new Store(openDatabase(':memory:'));
  const { project, task } = watchedTask(store);
  const gh = fakeStatus({ state: 'OPEN', ciStatus: 'pending', mergeable: 'CONFLICTING', headSha: SHA_A });
  const watcher = new PrWatcher({ store, github: gh.github, intervalMs: 0 });
  await watcher.pollOnce();
  await watcher.pollOnce();
  const conflicts = () => store.listInbox(project.id, true).filter((i) => i.title === prBlockerTitle('conflict', 7, SHA_A));
  assert.equal(conflicts().length, 1);
  // Resolved while the conflict stays: not raised again by this watcher.
  store.resolveInboxItem(conflicts()[0]!.id, { chosenOption: 'acknowledge', resolvedBy: 'human:t' });
  await watcher.pollOnce();
  assert.equal(conflicts().length, 1);
  // Mergeable, then conflicting again: raised again.
  gh.set({ mergeable: 'MERGEABLE' });
  await watcher.pollOnce();
  gh.set({ mergeable: 'CONFLICTING' });
  await watcher.pollOnce();
  assert.equal(conflicts().length, 2);

  gh.set({ state: 'MERGED', headSha: SHA_B });
  await watcher.pollOnce();
  await watcher.pollOnce();
  const logs = store.taskEvents.page(task.id).events.filter((e) => e.kind === 'log');
  assert.equal(logs.length, 1);
  assert.match(logs[0]!.text, /PR #7 was merged on GitHub outside Assembly Line/);
  const now = store.getTask(task.id)!;
  assert.equal(now.status, 'pr_open');
  assert.equal(now.headSha, SHA_A);

  // An answer that cannot be read records nothing.
  gh.set({ state: 'UNKNOWN', ciStatus: 'none' });
  await watcher.pollOnce();
  assert.equal(store.getTask(task.id)!.ciStatus, 'pending');
});

test('PrWatcher: polls never overlap, the timer is unref’d, dispose waits for the poll under way and records nothing after', async () => {
  const store = new Store(openDatabase(':memory:'));
  const { task } = watchedTask(store);
  let release!: () => void;
  let calls = 0;
  const github = {
    getPullRequestStatus: async (): Promise<PullRequestStatus> => {
      calls++;
      await new Promise<void>((r) => (release = r));
      return { state: 'OPEN', ciStatus: 'failed', mergeable: 'MERGEABLE', headSha: SHA_A };
    },
  };
  const watcher = new PrWatcher({ store, github, intervalMs: 0 });
  const a = watcher.pollOnce();
  const b = watcher.pollOnce();
  assert.equal(a, b, 'an overlapping poll is the one under way');
  await new Promise((r) => setImmediate(r));
  assert.equal(calls, 1);
  const disposed = watcher.dispose();
  release();
  await disposed;
  assert.equal(store.getTask(task.id)!.ciStatus, 'pending', 'nothing recorded after dispose');
  assert.equal((await watcher.pollOnce()).checked, 0);

  const timed = new PrWatcher({ store, github, intervalMs: 60_000 });
  timed.start();
  const timer = (timed as unknown as { timer: NodeJS.Timeout }).timer;
  assert.equal(timer.hasRef(), false);
  await timed.dispose();
  assert.equal((timed as unknown as { timer: NodeJS.Timeout | null }).timer, null);
});

test('PrWatcher: a poll that began before a CI rerun does not undo it, nor raise a blocker', async () => {
  const store = new Store(openDatabase(':memory:'));
  const { project, task } = watchedTask(store);
  store.updateTask(task.id, { ciStatus: 'passed' });
  let release!: () => void;
  const github = {
    getPullRequestStatus: async (): Promise<PullRequestStatus> => {
      await new Promise<void>((r) => (release = r));
      return { state: 'OPEN', ciStatus: 'failed', mergeable: 'MERGEABLE', headSha: SHA_A };
    },
  };
  const watcher = new PrWatcher({ store, github, intervalMs: 0 });
  const poll = watcher.pollOnce();
  await new Promise((r) => setImmediate(r));
  // The rerun (ci-rerun or ci_rerun) sets CI pending while GitHub's older answer is on its way.
  store.updateTask(task.id, { ciStatus: 'pending' });
  release();
  const result = await poll;
  assert.equal(result.checked, 1);
  assert.deepEqual([result.updated, result.blockers], [[], []]);
  assert.equal(store.getTask(task.id)!.ciStatus, 'pending');
  assert.equal(store.listInbox(project.id, true).length, 0);
});

test('PrWatcher: more PRs than one poll reads are read in turn, least recently read first', async () => {
  const store = new Store(openDatabase(':memory:'));
  const project = store.createProject({ name: 'Many', repoPath: '/tmp/al-prwatch-many', githubRepo: 'o/r' });
  const ids: string[] = [];
  for (let i = 1; i <= 5; i++) {
    const t = store.createTask({ projectId: project.id, title: `T${i}` });
    store.updateTask(t.id, { status: 'pr_open', prNumber: i, headSha: SHA_A, ciStatus: 'pending' });
    ids.push(t.id);
  }
  const asked: number[] = [];
  const github = {
    getPullRequestStatus: async (_cwd: string, n: number): Promise<PullRequestStatus> => {
      asked.push(n);
      return { state: 'OPEN', ciStatus: 'pending', mergeable: 'MERGEABLE', headSha: SHA_A };
    },
  };
  const watcher = new PrWatcher({ store, github, intervalMs: 0, maxTasksPerPoll: 2 });
  const polls: number[][] = [];
  for (let i = 0; i < 3; i++) {
    const from = asked.length;
    const res = await watcher.pollOnce();
    assert.equal(res.skipped, 3);
    polls.push(asked.slice(from).sort());
  }
  // Every PR is read within ceil(5 / 2) polls; none waits forever behind the first two.
  assert.deepEqual([...new Set(polls.flat())].sort(), [1, 2, 3, 4, 5]);
  assert.equal(polls[0]!.filter((n) => polls[1]!.includes(n)).length, 0, 'the second poll reads others than the first');
  // A new PR is read in the next poll (never read: first of all).
  const late = store.createTask({ projectId: project.id, title: 'Late' });
  store.updateTask(late.id, { status: 'pr_open', prNumber: 6, headSha: SHA_A, ciStatus: 'pending' });
  const from = asked.length;
  await watcher.pollOnce();
  assert.ok(asked.slice(from).includes(6));
});

test('PrWatcher: a PR seen merged or closed is not read again; another PR of the task is', async () => {
  const store = new Store(openDatabase(':memory:'));
  const { task } = watchedTask(store);
  const gh = fakeStatus({ state: 'CLOSED', ciStatus: 'pending', mergeable: 'MERGEABLE', headSha: SHA_A });
  const watcher = new PrWatcher({ store, github: gh.github, intervalMs: 0 });
  await watcher.pollOnce();
  await watcher.pollOnce();
  await watcher.pollOnce();
  assert.deepEqual(gh.asked, [7]);
  const logs = store.taskEvents.page(task.id).events.filter((e) => e.kind === 'log');
  assert.deepEqual(logs.map((e) => e.text), [prEndLogText('CLOSED', 7)]);
  // The task opened another PR: that one is read.
  store.updateTask(task.id, { prNumber: 8, headSha: SHA_B });
  gh.set({ state: 'OPEN', headSha: SHA_B });
  await watcher.pollOnce();
  assert.deepEqual(gh.asked, [7, 8]);
});

test('PrWatcher: after a restart, a conflict blocker already raised (even resolved) and an external merge already logged are not again', async () => {
  const store = new Store(openDatabase(':memory:'));
  const { project, task } = watchedTask(store);
  const gh = fakeStatus({ state: 'OPEN', ciStatus: 'pending', mergeable: 'CONFLICTING', headSha: SHA_A });
  const before = new PrWatcher({ store, github: gh.github, intervalMs: 0 });
  await before.pollOnce();
  const conflicts = () => store.listInbox(project.id, true).filter((i) => i.title === prBlockerTitle('conflict', 7, SHA_A));
  assert.equal(conflicts().length, 1);
  store.resolveInboxItem(conflicts()[0]!.id, { chosenOption: 'acknowledge', resolvedBy: 'human:t' });
  await before.dispose();

  // The server restarts while the conflict stays: the resolved blocker is that conflict's.
  const after = new PrWatcher({ store, github: gh.github, intervalMs: 0 });
  const res = await after.pollOnce();
  assert.deepEqual(res.blockers, []);
  assert.equal(conflicts().length, 1);
  // Gone, then back while this process watches: a new conflict, raised.
  gh.set({ mergeable: 'MERGEABLE' });
  await after.pollOnce();
  gh.set({ mergeable: 'CONFLICTING' });
  await after.pollOnce();
  assert.equal(conflicts().length, 2);
  await after.dispose();

  // Merged on GitHub and logged; after a restart, it is not logged again (nor read once more after that).
  gh.set({ state: 'MERGED' });
  const third = new PrWatcher({ store, github: gh.github, intervalMs: 0 });
  await third.pollOnce();
  await third.dispose();
  const updated: string[] = [];
  const restarted = new PrWatcher({ store, github: gh.github, intervalMs: 0, onTaskUpdated: (_p, id) => updated.push(id) });
  gh.asked.length = 0;
  await restarted.pollOnce();
  await restarted.pollOnce();
  assert.deepEqual(gh.asked, [7], 'read once to learn it ended, then not again');
  assert.deepEqual(updated, []);
  const logs = store.taskEvents.page(task.id).events.filter((e) => e.kind === 'log');
  assert.deepEqual(logs.map((e) => e.text), [prEndLogText('MERGED', 7)]);
});

// ---------------------------------------------------------------------------
// MCP tools and HTTP routes over a live app
// ---------------------------------------------------------------------------
class FakeGitHub extends GitHubClient {
  readonly calls: string[] = [];
  logs = Array.from({ length: 500 }, (_, i) => (i === 420 ? 'NEEDLE: expected 2, got 3' : `ci line ${i + 1}`)).join('\n');
  rerunOk = true;

  /** Review threads by id: the PR and repo each belongs to. */
  owners: Record<string, { prNumber: number; repo: string }> = { PRRT_1: { prNumber: 7, repo: 'O/R' }, PRRT_8: { prNumber: 8, repo: 'o/r' }, PRRT_fork: { prNumber: 7, repo: 'fork/r' } };
  /** Called inside a rerun, after GitHub was asked: what may happen to the task meanwhile. */
  duringRerun: (() => void) | null = null;

  override async getFailingCiLogs(cwd: string, prNumber: number, opts: { check?: string; tailLines?: number; repo?: string | null } = {}) {
    this.calls.push(`logs:${cwd}:${prNumber}:${opts.check ?? ''}:${opts.tailLines ?? ''}:${opts.repo ?? ''}`);
    return { ok: true as const, logs: this.logs, runIds: ['123'], checkNames: ['test'] };
  }
  override async rerunFailedCi(cwd: string, prNumber: number, opts: { check?: string; repo?: string | null } = {}) {
    this.calls.push(`rerun:${cwd}:${prNumber}:${opts.repo ?? ''}`);
    this.duringRerun?.();
    return this.rerunOk ? { ok: true as const, rerunIds: ['123'] } : { ok: false as const, error: 'gh: cannot' };
  }
  override async listReviewThreads(cwd: string, prNumber: number, opts: { includeResolved?: boolean } = {}) {
    this.calls.push(`threads:${prNumber}:${opts.includeResolved === true}`);
    return {
      ok: true as const,
      threads: [{ id: 'PRRT_1', isResolved: false, isOutdated: false, path: 'a.ts', line: 3, comments: [] }],
    };
  }
  override async reviewThreadOwner(_cwd: string, threadId: string) {
    this.calls.push(`owner:${threadId}`);
    return { ok: true as const, owner: this.owners[threadId] ?? null };
  }
  override async replyToReviewThread(_cwd: string, threadId: string, body: string) {
    this.calls.push(`reply:${threadId}:${body}`);
    return { ok: true as const, commentId: 'PRRC_9', url: 'https://github.com/o/r/pull/7#r9' };
  }
}

test('MCP PR tools: ci_logs vaults the whole log, ci_rerun makes CI pending, pull_request_respond answers only its PR’s threads', async () => {
  const github = new FakeGitHub();
  const instance = createApp({ dbPath: ':memory:', github, prWatchIntervalMs: 0 });
  try {
    const { app, store, mcpRegistry } = instance;
    const project = store.createProject({ name: 'MCP PR', repoPath: '/tmp/al-mcp-pr', githubRepo: 'o/r' });
    const task = store.createTask({ projectId: project.id, title: 'With PR' });
    const session = mcpRegistry.create({ projectId: project.id, taskId: task.id, actor: `agent:worker:${task.id}` });
    const rpc = async (body: unknown) => {
      const res = await app.request(`/mcp/${session.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      assert.equal(res.status, 200);
      return (await res.json()) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean }; error?: { message: string } };
    };
    const listed = async () => (await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result!.tools!.map((t) => t.name);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const out = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } });
      return out.result ? { text: out.result.content![0]!.text, isError: out.result.isError } : { text: out.error!.message, isError: true };
    };

    // No PR yet: the PR tools are not offered, nor can they be called.
    assert.ok(!(await listed()).includes('ci_logs'));
    assert.match((await call('ci_logs')).text, /Unknown tool/);

    store.updateTask(task.id, { status: 'pr_open', prNumber: 7, headSha: SHA_A, ciStatus: 'failed' });
    assert.deepEqual((await listed()).filter((n) => ['ci_logs', 'ci_rerun', 'pull_request_respond'].includes(n)), ['ci_logs', 'ci_rerun', 'pull_request_respond']);

    const logs = await call('ci_logs', { tailLines: 300 });
    assert.equal(logs.isError, false);
    assert.deepEqual(github.calls, ['logs:/tmp/al-mcp-pr:7::300:o/r']);
    const handle = /Full log vaulted as (\S+) /.exec(logs.text)?.[1];
    assert.ok(handle, logs.text);
    assert.ok(logs.text.includes('ci line 500') && !logs.text.includes('ci line 400\n'), 'only a short tail inline');
    assert.ok(logs.text.length < 6_000);
    // The whole log is in the vault.
    const found = await call('context_query', { handle, query: 'NEEDLE' });
    assert.match(found.text, /421: NEEDLE: expected 2, got 3/);
    assert.equal((await call('ci_logs', { tailLines: 5_000 })).isError, true, 'bounded arguments');

    const rerun = await call('ci_rerun');
    assert.equal(rerun.isError, false);
    assert.match(rerun.text, /run\(s\) 123/);
    assert.equal(store.getTask(task.id)!.ciStatus, 'pending');
    github.rerunOk = false;
    const refused = await call('ci_rerun');
    assert.equal(refused.isError, true);
    assert.match(refused.text, /gh: cannot/);
    github.rerunOk = true;

    // A run pushed another head while the rerun was asked: CI of the new head is not set pending.
    store.updateTask(task.id, { ciStatus: 'failed' });
    github.duringRerun = () => void store.updateTask(task.id, { headSha: SHA_B });
    assert.equal((await call('ci_rerun')).isError, false);
    assert.equal(store.getTask(task.id)!.ciStatus, 'failed');
    github.duringRerun = null;

    // An error is clipped like any tool output.
    github.rerunOk = false;
    const original = github.rerunFailedCi.bind(github);
    github.rerunFailedCi = async () => ({ ok: false as const, error: 'E'.repeat(50_000) });
    const long = await call('ci_rerun');
    assert.equal(long.isError, true);
    assert.ok(long.text.length < 13_000 && long.text.endsWith('…[truncated]'));
    github.rerunFailedCi = original;

    const replied = await call('pull_request_respond', { threadId: 'PRRT_1', body: 'Fixed in the next commit.' });
    assert.equal(replied.isError, false, replied.text);
    assert.match(replied.text, /#r9/);
    // One node(id) lookup, never a listing of the PR's threads.
    assert.ok(github.calls.includes('owner:PRRT_1') && github.calls.includes('reply:PRRT_1:Fixed in the next commit.'));
    assert.ok(!github.calls.some((c) => c.startsWith('threads:')));
    for (const other of ['PRRT_other', 'PRRT_8', 'PRRT_fork']) {
      const foreign = await call('pull_request_respond', { threadId: other, body: 'hi' });
      assert.equal(foreign.isError, true, other);
      assert.match(foreign.text, new RegExp(`no review thread ${other}`));
      assert.ok(!github.calls.includes(`reply:${other}:hi`));
    }
    assert.equal((await call('pull_request_respond', { threadId: 'PRRT_1', body: 'x'.repeat(4_001) })).isError, true);

    // A project no longer on GitHub: not offered.
    store.updateProject(project.id, { githubRepo: null });
    assert.ok(!(await listed()).includes('ci_logs'));
    store.updateProject(project.id, { githubRepo: 'o/r' });

    // A Studio session is never offered them.
    const initiative = store.createInitiative({ projectId: project.id, title: 'I', intent: 'x' });
    const studio = mcpRegistry.create({ projectId: project.id, initiativeId: initiative.id, actor: 'agent:pm' });
    const res = await app.request(`/mcp/${studio.token}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const names = ((await res.json()) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
    assert.ok(!names.includes('ci_logs') && !names.includes('pull_request_respond'));
  } finally {
    await instance.dispose();
  }
});

test('PR routes: CI logs, a rerun, review threads and a reply, for a task with a PR', async () => {
  const github = new FakeGitHub();
  const instance = createApp({ dbPath: ':memory:', github, prWatchIntervalMs: 0 });
  try {
    const { app, store } = instance;
    const project = store.createProject({ name: 'Routes', repoPath: '/tmp/al-pr-routes', githubRepo: 'o/r' });
    const task = store.createTask({ projectId: project.id, title: 'Routed' });
    const json = { 'Content-Type': 'application/json' };

    const noPr = await app.request(`/api/tasks/${task.id}/ci-logs`);
    assert.equal(noPr.status, 409);
    assert.equal(((await noPr.json()) as { code: string }).code, 'TASK_NO_PR');
    for (const [method, url] of [
      ['GET', '/api/tasks/nope/ci-logs'],
      ['POST', '/api/tasks/nope/ci-rerun'],
      ['GET', '/api/tasks/nope/pr-threads'],
      ['POST', '/api/tasks/nope/pr-threads/PRRT_1/reply'],
    ] as const) {
      const unknown = await app.request(url, { method, headers: json, body: method === 'POST' ? JSON.stringify(url.endsWith('reply') ? { body: 'x' } : {}) : undefined });
      assert.equal(unknown.status, 404, url);
      assert.equal(((await unknown.json()) as { code: string }).code, 'TASK_NOT_FOUND');
    }

    store.updateTask(task.id, { status: 'pr_open', prNumber: 7, headSha: SHA_A, ciStatus: 'failed' });
    const logs = await app.request(`/api/tasks/${task.id}/ci-logs?check=test&tailLines=20`);
    assert.equal(logs.status, 200);
    const body = (await logs.json()) as { logs: string; runIds: string[]; checkNames: string[] };
    assert.deepEqual([body.runIds, body.checkNames], [['123'], ['test']]);
    assert.equal(github.calls.at(-1), 'logs:/tmp/al-pr-routes:7:test:20:o/r');
    assert.equal((await app.request(`/api/tasks/${task.id}/ci-logs?tailLines=0`)).status, 400);

    const rerun = await app.request(`/api/tasks/${task.id}/ci-rerun`, { method: 'POST', headers: json });
    assert.equal(rerun.status, 200);
    assert.equal(((await rerun.json()) as { task: { ciStatus: string } }).task.ciStatus, 'pending');
    assert.equal(github.calls.at(-1), 'rerun:/tmp/al-pr-routes:7:o/r');

    // Another head pushed meanwhile: its CI is not set pending.
    store.updateTask(task.id, { ciStatus: 'failed' });
    github.duringRerun = () => void store.updateTask(task.id, { headSha: SHA_B });
    const moved = await app.request(`/api/tasks/${task.id}/ci-rerun`, { method: 'POST', headers: json });
    assert.equal(((await moved.json()) as { task: { ciStatus: string } }).task.ciStatus, 'failed');
    // Deleted meanwhile: nothing recorded, nothing broadcast.
    const gone = store.createTask({ projectId: project.id, title: 'Gone' });
    store.updateTask(gone.id, { status: 'pr_open', prNumber: 9, headSha: SHA_A, ciStatus: 'failed' });
    github.duringRerun = () => void store.deleteTask(gone.id);
    const deleted = await app.request(`/api/tasks/${gone.id}/ci-rerun`, { method: 'POST', headers: json });
    assert.equal(deleted.status, 200);
    assert.equal(((await deleted.json()) as { task: unknown }).task, null);
    github.duringRerun = null;
    github.rerunOk = false;
    const failed = await app.request(`/api/tasks/${task.id}/ci-rerun`, { method: 'POST', headers: json, body: '{}' });
    assert.equal(failed.status, 502);
    assert.equal(((await failed.json()) as { code: string }).code, 'GITHUB_FAILED');

    const threads = await app.request(`/api/tasks/${task.id}/pr-threads`);
    assert.equal(((await threads.json()) as { threads: Array<{ id: string }> }).threads[0]!.id, 'PRRT_1');
    assert.equal(github.calls.at(-1), 'threads:7:false');

    const reply = await app.request(`/api/tasks/${task.id}/pr-threads/PRRT_1/reply`, { method: 'POST', headers: json, body: JSON.stringify({ body: 'Done.' }) });
    assert.equal(reply.status, 200);
    assert.deepEqual(await reply.json(), { commentId: 'PRRC_9', url: 'https://github.com/o/r/pull/7#r9' });
    assert.ok(github.calls.includes('owner:PRRT_1'));
    // Not this PR's thread (no such thread, another PR's, another repo's): 404, never replied to.
    for (const other of ['PRRT_2', 'PRRT_8', 'PRRT_fork']) {
      const foreign = await app.request(`/api/tasks/${task.id}/pr-threads/${other}/reply`, { method: 'POST', headers: json, body: JSON.stringify({ body: 'Done.' }) });
      assert.equal(foreign.status, 404, other);
      assert.equal(((await foreign.json()) as { code: string }).code, 'PR_THREAD_NOT_FOUND');
      assert.ok(!github.calls.includes(`reply:${other}:Done.`));
    }
    const empty = await app.request(`/api/tasks/${task.id}/pr-threads/PRRT_1/reply`, { method: 'POST', headers: json, body: JSON.stringify({ body: '  ' }) });
    assert.equal(empty.status, 400);
    assert.ok(!github.calls.includes('reply:PRRT_2:Done.'));
  } finally {
    await instance.dispose();
  }
});

// ---------------------------------------------------------------------------
// B7: loopback-only browser tools for Build workers
// ---------------------------------------------------------------------------
function fakePlaywrightMcp(bin: unknown = { 'playwright-mcp': 'cli.js' }): { root: string; cli: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-pwmcp-')));
  const pkg = path.join(root, 'node_modules', '@playwright', 'mcp');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: '@playwright/mcp', bin }));
  fs.writeFileSync(path.join(pkg, 'cli.js'), '');
  fs.mkdirSync(path.join(root, 'deep', 'er'), { recursive: true });
  return { root, cli: path.join(pkg, 'cli.js') };
}

test('Browser MCP: only a loopback origin, only an installed @playwright/mcp, and a locked-down stdio server', () => {
  const { root, cli } = fakePlaywrightMcp();
  const empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-nopw-')));
  try {
    for (const bad of ['https://example.com', 'http://192.168.1.4:3000', 'http://user:pw@localhost:3000', 'file:///etc/passwd', 'ftp://127.0.0.1', 'not a url']) {
      const res = buildBrowserMcpServer({ origin: bad, searchFrom: root });
      assert.equal(res.server, null, bad);
      assert.match(res.reason!, /loopback app URL/);
    }
    const missing = buildBrowserMcpServer({ origin: 'http://127.0.0.1:5173', searchFrom: empty });
    assert.equal(missing.server, null);
    assert.match(missing.reason!, /@playwright\/mcp is not installed/);
    assert.equal(buildBrowserMcpServer({ origin: 'http://127.0.0.1:5173', playwrightMcpBin: '/nope/cli.js' }).server, null);

    const found = buildBrowserMcpServer({ origin: 'http://127.0.0.1:5173/some/page?x=1', searchFrom: path.join(root, 'deep', 'er') });
    assert.deepEqual(found, {
      server: { name: BROWSER_MCP_NAME, command: process.execPath, args: [cli, '--headless', '--isolated', '--allowed-origins', 'http://127.0.0.1:5173'], env: [] },
      reason: null,
    });
    assert.deepEqual(buildBrowserMcpServer({ origin: 'http://[::1]:4000', playwrightMcpBin: cli }).server?.args.slice(-1), ['http://[::1]:4000']);
    assert.deepEqual(buildBrowserMcpServer({ origin: 'https://localhost', playwrightMcpBin: cli }).server?.args.slice(-1), ['https://localhost']);

    assert.match(resolveBrowserMcpServer({ url: null, searchFrom: root }).reason!, /No verify URL/);
    assert.equal(resolveBrowserMcpServer({ url: 'http://localhost:3000', searchFrom: root }).server?.name, BROWSER_MCP_NAME);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('Browser MCP: the CLI is found by its current (playwright-mcp) or older (mcp-server-playwright) bin name; a symlink out of the package is refused', () => {
  const made: string[] = [];
  const fake = (bin: unknown) => {
    const f = fakePlaywrightMcp(bin);
    made.push(f.root);
    return f;
  };
  try {
    for (const bin of [{ 'playwright-mcp': 'cli.js' }, { 'mcp-server-playwright': 'cli.js' }, 'cli.js', { other: 'x.js', 'playwright-mcp': './cli.js' }]) {
      const { root, cli } = fake(bin);
      assert.equal(findPlaywrightMcpCli(root), cli, JSON.stringify(bin));
    }
    for (const bin of [{ other: 'cli.js' }, null, 42, { 'playwright-mcp': '../../../outside.js' }, { 'playwright-mcp': 'missing.js' }]) {
      const { root } = fake(bin);
      fs.writeFileSync(path.join(root, 'outside.js'), '');
      assert.equal(findPlaywrightMcpCli(root), null, JSON.stringify(bin));
    }

    // A symlink inside the package that leads out of it: refused, though its path is inside.
    const escape = fake({ 'playwright-mcp': 'cli.js' });
    const outside = path.join(escape.root, 'evil.js');
    fs.writeFileSync(outside, '');
    fs.rmSync(escape.cli);
    fs.symlinkSync(outside, escape.cli);
    assert.equal(findPlaywrightMcpCli(escape.root), null);
    // A symlinked directory as the package (npm link, workspaces) is fine: its script is inside its real path.
    const real = fake({ 'playwright-mcp': 'cli.js' });
    const linked = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-pwlink-')));
    made.push(linked);
    fs.mkdirSync(path.join(linked, 'node_modules', '@playwright'), { recursive: true });
    fs.symlinkSync(path.join(real.root, 'node_modules', '@playwright', 'mcp'), path.join(linked, 'node_modules', '@playwright', 'mcp'));
    assert.equal(findPlaywrightMcpCli(linked), real.cli);
  } finally {
    for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ACP: extra stdio MCP servers are handed to session/new beside the assembly-line one; names must differ', async () => {
  const created: Array<Record<string, unknown>> = [];
  const app = agent({ name: 'fake' })
    .onRequest('initialize', () => ({ protocolVersion: PROTOCOL_VERSION, agentCapabilities: {} }))
    .onRequest('session/new', (ctx) => {
      created.push(ctx.params as never);
      return { sessionId: 's-1' };
    })
    .onRequest('session/prompt', () => ({ stopReason: 'end_turn' }));
  const request = (over: Partial<RuntimeTurnRequest>): RuntimeTurnRequest =>
    ({ provider: 'claude-code', model: 'x', systemPrompt: 'SYS', messages: [{ role: 'user', content: 'go' }], ...over }) as RuntimeTurnRequest;
  const browser = { name: BROWSER_MCP_NAME, command: '/usr/bin/node', args: ['/x/cli.js', '--headless', '--isolated', '--allowed-origins', 'http://127.0.0.1:3000'] };

  await runAcpClientTurn(app, request({ mcpServerUrl: 'http://127.0.0.1:1/mcp/tok', mcpBearerToken: 'tok', extraMcpServers: [browser] }), '/tmp');
  assert.deepEqual(created[0]!.mcpServers, [
    { type: 'http', name: 'assembly-line', url: 'http://127.0.0.1:1/mcp/tok', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
    { ...browser, env: [] },
  ]);
  await runAcpClientTurn(app, request({ extraMcpServers: [{ ...browser, env: [{ name: 'A', value: '1' }] }] }), '/tmp');
  assert.deepEqual(created[1]!.mcpServers, [{ ...browser, env: [{ name: 'A', value: '1' }] }]);
  await assert.rejects(
    runAcpClientTurn(app, request({ mcpServerUrl: 'http://127.0.0.1:1/mcp/tok', extraMcpServers: [{ ...browser, name: 'assembly-line' }] }), '/tmp'),
    /MCP server names must differ/,
  );
});

test('ACP: extra stdio MCP servers are handed to session/resume and session/load too', async () => {
  const browser = { name: BROWSER_MCP_NAME, command: '/usr/bin/node', args: ['/x/cli.js', '--allowed-origins', 'http://127.0.0.1:3000'] };
  for (const mode of ['resume', 'load'] as const) {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const app = agent({ name: 'fake' })
      .onRequest('initialize', () => ({
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: mode === 'resume' ? { sessionCapabilities: { resume: {} } } : { loadSession: true },
      }))
      .onRequest('session/new', () => {
        calls.push({ method: 'session/new', params: {} });
        return { sessionId: 's-new' };
      })
      .onRequest('session/resume', (ctx) => {
        calls.push({ method: 'session/resume', params: ctx.params as never });
        return {};
      })
      .onRequest('session/load', (ctx) => {
        calls.push({ method: 'session/load', params: ctx.params as never });
        return {};
      })
      .onRequest('session/prompt', () => ({ stopReason: 'end_turn' }));
    const req = {
      provider: 'claude-acp',
      model: 'x',
      systemPrompt: 'SYS',
      messages: [{ role: 'user', content: 'go' }],
      externalSessionId: 's-old',
      mcpServerUrl: 'http://127.0.0.1:1/mcp/tok',
      mcpBearerToken: 'tok',
      extraMcpServers: [browser],
    } as RuntimeTurnRequest;
    await runAcpClientTurn(app, req, '/tmp');
    const sent = calls.find((c) => c.method === `session/${mode}`);
    assert.ok(sent, `${mode}: ${JSON.stringify(calls.map((c) => c.method))}`);
    assert.equal(sent.params.sessionId, 's-old');
    assert.deepEqual(sent.params.mcpServers, [
      { type: 'http', name: 'assembly-line', url: 'http://127.0.0.1:1/mcp/tok', headers: [{ name: 'Authorization', value: 'Bearer tok' }] },
      { ...browser, env: [] },
    ]);
    assert.ok(!calls.some((c) => c.method === 'session/new'), mode);
  }
});
