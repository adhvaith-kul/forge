// Orchestrator O4: merging. Fake Claude Code CLIs for workers and reviewers, real git in temp dirs, the real macOS
// sandbox for checks on the merge result. Merges land in the app's clone only; the owner's repository is never touched.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { sandboxAvailable } from '../server/orchestrator/sandbox.ts';

const FAKE_CLAUDE = path.resolve(import.meta.dirname, 'fixtures/fake-agent-claude.ts');
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.ts');
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const skip = !sandboxAvailable().ok;

const dataDir = tmp('al-merge-');
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), new FakeProvider(() => ({ text: 'claude' }), 'claude-cli')],
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000, ctoWakeBatchMs: 30 },
});
after(async () => { await app.close(); });

const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
    method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: await res.json() as any };
};
async function until<T>(fn: () => T | undefined | false, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 25));
  }
}
const readLog = (f: string): any[] => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const REVIEWER = [{ kind: 'claude', model: 'claude-opus-5-5' }];

/** A Work-mode project with its own repository (the "owner's checkout", src) connected and a fresh fake script. */
async function project(name: string, settings: Record<string, unknown>, script: Record<string, unknown[]>) {
  const scriptFile = path.join(tmp('al-mscript-'), 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  process.env.FAKE_SCRIPT = scriptFile;
  const logFile = path.join(path.dirname(scriptFile), 'log.jsonl');
  process.env.FAKE_LOG = logFile;
  const p = app.store.createProject({ name });
  app.store.setWorkMode(p.id, true);
  const src = tmp('al-msrc-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' }).toString().trim();
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(src, 'README.md'), 'hi\n'); g('add', '.'); g('commit', '-qm', 'init');
  const { repo, done: cloned } = app.repos.connect(p.id, { localPath: src });
  await cloned;
  await app.cto.updateSettings(p.id, { repoId: repo.id });
  // These tests cover merging; the S4 specialists (QA before workers, security by path rule) are tested in specialists.test.ts.
  const r = await api(`/projects/${p.id}/orchestrator/settings`, { method: 'PATCH', body: { specialists: { qa: { enabled: false }, security: { enabled: false } }, ...settings } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const phase = app.roadmap.add(p.id, { kind: 'owner' }, { level: 'phase', title: 'Core' });
  const tool = async (tname: string, args: Record<string, unknown>) => (await app.cto['execute'](p.id, { id: 'x', name: tname, arguments: args })).output;
  /** A Ready leaf item, its ticket, and attempt 1 started. Waits until the approved output is a merge candidate. */
  const ticket = async (title: string, until_: 'candidate' | 'started' = 'candidate') => {
    const item = app.roadmap.add(p.id, { kind: 'owner' }, { parentId: phase.id, level: 'feature', title, acceptance: ['It works'] });
    app.roadmap.markReadyWithoutApproval(item.id, 'test setup: no spec document');
    const t = app.tickets.create(p.id, item.id);
    assert.match(await tool('worker_spawn', { ticket_id: t.id, harness: 'claude_code', model: 'claude-sonnet-5-5', instructions: 'Build it' }), /^Started worker/);
    if (until_ === 'candidate') await candidate(t.id);
    return { item, t };
  };
  const clone = (...a: string[]) => execFileSync('git', a, { cwd: repo.clonePath, stdio: 'pipe' }).toString().trim();
  /** Ends the test: Work mode off first, so no step still in flight can start (or restart) an agent for the next test. */
  const done = async () => { app.store.setWorkMode(p.id, false); await app.controller.idle(); await app.merger.idle(p.id); await app.supervisor.stopAll(); };
  return { p, src, g, repo, clone, tool, ticket, done, log: () => readLog(logFile) };
}
const candidate = async (ticketId: string) => {
  await until(() => app.tickets.get(ticketId)!.state.phase === 'awaiting_merge' && app.merger.pending(ticketId), 'a merge candidate');
  await app.controller.idle();
  return app.merger.pending(ticketId)!;
};

test('eligible change: the CTO merges it into the base branch in the app\'s clone; Done with evidence; worktree and branch removed; owner\'s repo untouched; revert', { skip }, async () => {
  const s = await project('AutoMerge', { reviewers: REVIEWER, mergePolicy: 'cto_merges_eligible', checkCommands: ['test -f feature.txt'] },
    { worker: [{ write: { 'feature.txt': 'feature\n' } }] });
  const srcHead = s.g('rev-parse', 'HEAD');
  const { item, t } = await s.ticket('Feature');
  const m = app.merger.pending(t.id)!;
  assert.equal(m.status, 'ready_to_merge');
  assert.deepEqual(m.changedPaths, ['feature.txt']);
  assert.match(m.diffStat!, /1 file changed, 1 insertion/);
  const att = app.tickets.attempts(t.id)[0];

  const out = await s.tool('merge_ticket', { ticket_id: t.id });
  assert.match(out, /^Merged ticket t_\w+ as [0-9a-f]{40} \(checks on the merge result: same tree\)\. Its roadmap item is Done\.$/, out);
  const sha = out.match(/as ([0-9a-f]{40})/)![1];
  // A no-fast-forward merge commit on the clone's base branch: parents are the old base and the reviewed output.
  assert.equal(s.clone('rev-parse', 'refs/heads/main'), sha);
  assert.deepEqual(s.clone('rev-list', '--parents', '-n', '1', sha).split(' ').slice(1), [att.baseSha, m.commitSha]);
  assert.equal(s.clone('show', `${sha}:feature.txt`), 'feature');
  // Records: the ticket is merged, the roadmap item Done with the merge commit as evidence, the CTO is told.
  assert.equal(app.tickets.get(t.id)!.state.phase, 'merged');
  assert.equal(app.roadmap.item(item.id)!.status, 'done');
  const done = app.roadmap.events(s.p.id).filter(e => e.itemId === item.id && e.action === 'status').at(-1)!;
  assert.deepEqual(done.evidence, { mergeCommit: sha, checksPassed: true, ticketId: t.id });
  assert.match(done.actor, /^orchestrator/);
  const row = app.merger.row(m.id)!;
  assert.equal(row.status, 'merged'); assert.equal(row.mergedBy, 'cto'); assert.equal(row.mergeCommit, sha);
  assert.ok(app.ctoMemory.events(s.p.id, { limit: 500 }).some(e => e.kind === 'merged' && e.payload.mergeCommit === sha));
  // The attempt's worktree and branch are gone; the owner's own repository did not change.
  assert.equal(fs.existsSync(att.worktreePath!), false);
  assert.equal(s.clone('branch', '--list', att.branch!), '');
  assert.equal(s.g('rev-parse', 'HEAD'), srcHead);
  assert.equal(s.g('branch', '--list').trim(), '* main');
  // The merge feed says where the work is and how to bring it into a checkout.
  const feed = (await api(`/projects/${s.p.id}/merges`)).body;
  assert.equal(feed.merges[0].status, 'merged');
  assert.equal(feed.base.tip, sha);
  assert.equal(feed.base.aheadOfSynced, 2, 'the merge and the output commit are not upstream (never pushed)');
  assert.equal(feed.base.pullCommand, `git pull "${s.repo.clonePath}" main`);
  // The owner brings it in (their action), syncs, and the base branch is level with upstream again.
  s.g('pull', '-q', '--no-rebase', s.repo.clonePath, 'main');
  await app.repos.sync(s.repo.id);
  assert.equal((await api(`/projects/${s.p.id}/merges`)).body.base.aheadOfSynced, 0);

  // Revert: a revert commit on the base branch; the item goes back to Ready.
  const rv = await api(`/tickets/${t.id}/revert`, { method: 'POST' });
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  assert.equal(rv.body.merge.status, 'reverted');
  const tip = s.clone('rev-parse', 'refs/heads/main');
  assert.equal(tip, rv.body.merge.revertCommit);
  assert.throws(() => s.clone('show', `${tip}:feature.txt`), 'the revert removed the change');
  assert.equal(app.roadmap.item(item.id)!.status, 'ready');
  assert.ok(app.ctoMemory.events(s.p.id, { limit: 500 }).some(e => e.kind === 'merge_reverted'));
  assert.equal((await api(`/tickets/${t.id}/revert`, { method: 'POST' })).status, 404, 'nothing left to revert');
  await s.done();
});

test('the owner decides: the CTO cannot merge what waits for the owner; approval is bound to the commit; approve overrides the reasons shown; reject goes to the worker', { skip }, async () => {
  const s = await project('Owner', { reviewers: REVIEWER }, { worker: [{ write: { 'a.txt': 'a\n' } }, { write: { 'b.txt': 'b\n' } }, { write: { 'b.txt': 'b2\n' } }] });
  const A = await s.ticket('Approve me');
  const ma = app.merger.pending(A.t.id)!;
  assert.equal(ma.status, 'awaiting_owner');
  assert.deepEqual(ma.reasonCodes, ['policy_owner', 'ci_not_configured']);
  assert.match(await s.tool('merge_ticket', { ticket_id: A.t.id }), /^refused: needs_owner_approval — .*\n- Merge policy: the owner approves every merge\./);
  // The Review inbox has the card.
  const card = (await api(`/projects/${s.p.id}/review`)).body.merges.find((x: any) => x.ticketId === A.t.id);
  assert.equal(card.ticketTitle, 'Approve me');
  assert.deepEqual(card.reviews.map((r: any) => [r.reviewer, r.model, r.status]), [['claude', 'claude-opus-5-5', 'approved']]);
  assert.deepEqual(card.files, [{ path: 'a.txt', protected: false }]);
  assert.equal(card.checks.status, 'not_configured');
  // Bound to the commit SHA.
  assert.equal((await api(`/tickets/${A.t.id}/merge`, { method: 'POST', body: { decision: 'approve' } })).status, 400);
  assert.equal((await api(`/tickets/${A.t.id}/merge`, { method: 'POST', body: { decision: 'approve', commitSha: 'deadbeef' } })).status, 409);
  const ok = await api(`/tickets/${A.t.id}/merge`, { method: 'POST', body: { decision: 'approve', commitSha: ma.commitSha, note: 'fine without CI' } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  await app.merger.idle(s.p.id);
  const merged = app.merger.row(ma.id)!;
  assert.equal(merged.status, 'merged'); assert.equal(merged.mergedBy, 'owner');
  assert.deepEqual(merged.overrideCodes, ['policy_owner', 'ci_not_configured']);
  assert.equal(merged.mergeChecks!.status, 'not_configured');
  // No checks ran, so Done is the owner's (with the merge commit), not the orchestrator's evidence.
  const done = app.roadmap.events(s.p.id).filter(e => e.itemId === A.item.id && e.action === 'status').at(-1)!;
  assert.equal(done.actor, 'owner');
  assert.deepEqual(done.evidence, { mergeCommit: merged.mergeCommit, checksPassed: false, ticketId: A.t.id });

  // Reject: the note becomes the worker's findings for output 2; the candidate is closed.
  const B = await s.ticket('Reject me');
  const mb = app.merger.pending(B.t.id)!;
  const rj = await api(`/tickets/${B.t.id}/merge`, { method: 'POST', body: { decision: 'reject', commitSha: mb.commitSha, note: 'Name it c.txt' } });
  assert.equal(rj.status, 200, JSON.stringify(rj.body));
  assert.equal(app.merger.row(mb.id)!.status, 'rejected');
  assert.ok(app.ctoMemory.events(s.p.id, { limit: 500 }).some(e => e.kind === 'merge_rejected'));
  const again = await candidate(B.t.id);
  assert.equal(again.output, 2);
  assert.notEqual(again.id, mb.id);
  assert.match(s.log().filter(l => l.role === 'worker' && l.turn === 2).at(-1).text, /The owner rejected the merge: Name it c\.txt/);
  await s.done();
});

test('an approval covers exactly the reasons shown: a new reason found at merge time sends it back to the owner; merges queue one at a time per project', { skip }, async () => {
  const s = await project('Override', { reviewers: REVIEWER }, { worker: [{ write: { 'x.txt': 'x\n' } }] });
  const { t } = await s.ticket('Override');
  const m = app.merger.pending(t.id)!;
  // Hold the project's merge queue, approve (queued behind it), then change a setting without the API's re-evaluation.
  let release!: () => void;
  const held = app.merger['enqueue'](s.p.id, () => new Promise<void>(r => { release = r; }));
  const { settled } = await app.merger.ownerDecide(t.id, { decision: 'approve', commitSha: m.commitSha });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(app.merger.row(m.id)!.status, 'awaiting_owner', 'queued behind the running merge');
  app.orchSettings.update(s.p.id, { protectedGlobs: ['x.txt'] }, { openrouterReady: false });
  release(); await held;
  const r = await settled;
  assert.equal(r.ok, false);
  assert.equal(!r.ok && r.code, 'ineligible');
  assert.deepEqual(!r.ok && r.reasons, ['Touches protected path x.txt (rule "x.txt").']);
  const row = app.merger.row(m.id)!;
  assert.equal(row.status, 'awaiting_owner');
  assert.ok(row.reasonCodes.includes('protected:x.txt'));
  assert.equal(row.overrideCodes, null, 'the old approval is void');
  assert.equal(app.tickets.get(t.id)!.state.phase, 'awaiting_merge');
  await s.done();
});

test('protected paths: approved but waits for the owner, the CTO cannot merge it, the card marks the file', { skip }, async () => {
  const s = await project('Protected', { reviewers: REVIEWER, mergePolicy: 'cto_merges_eligible', checkCommands: ['true'] },
    { worker: [{ write: { 'package.json': '{"name":"x"}\n', 'src.txt': '1\n' } }] });
  const { t } = await s.ticket('Deps');
  const m = app.merger.pending(t.id)!;
  assert.equal(m.status, 'awaiting_owner');
  assert.deepEqual(m.reasonCodes, ['protected:package.json']);
  assert.match(await s.tool('merge_ticket', { ticket_id: t.id }), /^refused: needs_owner_approval/);
  const card = (await api(`/projects/${s.p.id}/review`)).body.merges[0];
  assert.deepEqual(card.files, [{ path: 'package.json', protected: true }, { path: 'src.txt', protected: false }]);
  assert.equal(card.checks.status, 'passed');
  // Switching the policy re-evaluates; the protected path still keeps it with the owner.
  await api(`/projects/${s.p.id}/orchestrator/settings`, { method: 'PATCH', body: { mergePolicy: 'owner_approves_all' } });
  await until(() => app.merger.pending(t.id)!.id !== m.id, 're-evaluated');
  await app.controller.idle();
  assert.deepEqual(app.merger.pending(t.id)!.reasonCodes, ['policy_owner', 'protected:package.json']);
  assert.equal(app.merger.row(m.id)!.status, 'superseded');
  await s.done();
});

test('the base moved and conflicts: refused, the new base is merged into the worker\'s worktree, its next output resolves it and merges', { skip }, async () => {
  const s = await project('Conflict', { reviewers: REVIEWER, mergePolicy: 'cto_merges_eligible', checkCommands: ['test -f app.txt'] },
    { worker: [{ write: { 'app.txt': 'worker\n' } }, { write: { 'app.txt': 'both\n' } }] });
  const { item, t } = await s.ticket('Conflicting');
  const first = app.merger.pending(t.id)!;
  // Upstream (the owner's repository) changes the same file; the app syncs.
  fs.writeFileSync(path.join(s.src, 'app.txt'), 'upstream\n'); s.g('add', '.'); s.g('commit', '-qm', 'upstream');
  await app.repos.sync(s.repo.id);
  const upstream = s.g('rev-parse', 'HEAD');

  const out = await s.tool('merge_ticket', { ticket_id: t.id });
  assert.match(out, /^refused: conflict — Not merged: It no longer merges cleanly into main .*conflicts in app\.txt\. The ticket went back to its worker to resolve the conflicts \(this rework does not count toward its outputs\)\./, out);
  assert.equal(app.merger.row(first.id)!.status, 'refused');
  assert.equal(s.clone('rev-parse', 'refs/heads/main'), upstream, 'nothing was merged');
  const tk = app.tickets.get(t.id)!;
  assert.equal(tk.state.output, 2);
  // §3.7g: a conflict-only rework, recorded as such, does not use up an output.
  assert.equal(tk.state.conflictReworks, 1);
  assert.equal(tk.state.outputReason, 'conflict');
  assert.ok(app.ctoMemory.events(s.p.id, { limit: 500 }).some(e => e.kind === 'conflict_rework' && e.payload.when === 'at_merge' && e.payload.counted === false));
  // The worker's message names the conflicts; its next output is a merge commit with the new base.
  const msg = await until(() => s.log().find(l => l.role === 'worker' && l.turn === 2), 'worker turn 2');
  assert.match(msg.text, /these files have conflict markers you must resolve:\n- app\.txt/);
  assert.match(msg.text, /does not count toward your 3 outputs/);
  const second = await candidate(t.id);
  assert.equal(second.output, 2);
  assert.deepEqual(app.controller.outputs(t.id).map(o => o.reason), [null, 'conflict']);
  assert.equal(app.tickets.attempts(t.id)[0].baseSha, upstream, 'the attempt now builds on the new base');
  assert.equal(s.clone('rev-list', '--parents', '-n', '1', second.commitSha).split(' ').length, 3, 'output 2 records the merge of the base');
  assert.deepEqual(second.changedPaths, ['app.txt']);
  assert.match(await s.tool('merge_ticket', { ticket_id: t.id }), /^Merged ticket/);
  assert.equal(s.clone('show', 'refs/heads/main:app.txt'), 'both');
  assert.equal(app.roadmap.item(item.id)!.status, 'done');
  await s.done();
});

test('the base moved cleanly but the checks fail on the merge result: refused and sent back to the worker', { skip }, async () => {
  const s = await project('ChecksNow', { reviewers: REVIEWER, mergePolicy: 'cto_merges_eligible', checkCommands: ['test ! -f broken.txt'] },
    { worker: [{ write: { 'feature.txt': '1\n' } }] });
  const { t } = await s.ticket('Feature');
  const m = app.merger.pending(t.id)!;
  fs.writeFileSync(path.join(s.src, 'broken.txt'), 'x\n'); s.g('add', '.'); s.g('commit', '-qm', 'upstream breaks the check');
  await app.repos.sync(s.repo.id);
  const tip = s.g('rev-parse', 'HEAD'); // upstream; the base branch fast-forwards to it
  const out = await s.tool('merge_ticket', { ticket_id: t.id });
  assert.match(out, /^refused: checks_failed — Not merged: Checks fail on the merge result with main .*test ! -f broken\.txt exited with 1\./, out);
  const row = app.merger.row(m.id)!;
  assert.equal(row.status, 'refused');
  assert.equal(row.mergeChecks!.status, 'failed');
  assert.equal(s.clone('rev-parse', 'refs/heads/main'), tip, 'the base branch did not move');
  assert.equal(app.tickets.get(t.id)!.state.phase, 'working');
  const msg = await until(() => s.log().find(l => l.role === 'worker' && l.turn === 2), 'worker turn 2');
  assert.match(msg.text, /merged into your directory without conflicts/);
  assert.match(msg.text, /Checks failed after merging the current base branch: test ! -f broken\.txt exited with 1/);
  await s.done();
});

test('two merges requested together run one after the other on the moving base', { skip }, async () => {
  const s = await project('Queue', { reviewers: REVIEWER, mergePolicy: 'cto_merges_eligible', checkCommands: ['true'] },
    { worker: [{ write: { 'one.txt': '1\n' } }, { write: { 'two.txt': '2\n' } }] });
  const A = await s.ticket('One');
  const B = await s.ticket('Two');
  const [ra, rb] = await Promise.all([s.tool('merge_ticket', { ticket_id: A.t.id }), s.tool('merge_ticket', { ticket_id: B.t.id })]);
  assert.match(ra, /^Merged ticket .* \(checks on the merge result: same tree\)/, ra);
  assert.match(rb, /^Merged ticket .* \(checks on the merge result: passed\)/, 'B merged onto A\'s merge, so its checks ran on the new tree');
  const shaA = ra.match(/as ([0-9a-f]{40})/)![1];
  const shaB = rb.match(/as ([0-9a-f]{40})/)![1];
  assert.equal(s.clone('rev-parse', 'refs/heads/main'), shaB);
  assert.equal(s.clone('rev-parse', `${shaB}^1`), shaA, 'B landed on top of A');
  assert.equal(s.clone('show', `${shaB}:one.txt`), '1');
  assert.equal(s.clone('show', `${shaB}:two.txt`), '2');
  await s.done();
});

test('a revert that conflicts with later merges: a clear error naming them and what to do; nothing changes; reverting newest first works', { skip }, async () => {
  const s = await project('RevertConflict', { reviewers: REVIEWER, mergePolicy: 'cto_merges_eligible', checkCommands: ['true'] },
    { worker: [{ write: { 'feature.txt': 'first\n' } }, { write: { 'feature.txt': 'second, rewritten\n', 'other.txt': 'x\n' } }] });
  const A = await s.ticket('Add the feature file');
  assert.match(await s.tool('merge_ticket', { ticket_id: A.t.id }), /^Merged ticket/);
  // B starts from the base with A merged and rewrites the same file.
  const B = await s.ticket('Rewrite the feature file');
  const rb = await s.tool('merge_ticket', { ticket_id: B.t.id });
  assert.match(rb, /^Merged ticket/, rb);
  const shaB = rb.match(/as ([0-9a-f]{40})/)![1];
  const tip = s.clone('rev-parse', 'refs/heads/main');

  const rv = await api(`/tickets/${A.t.id}/revert`, { method: 'POST' });
  assert.equal(rv.status, 409);
  const msg: string = rv.body.error ?? rv.body.message;
  assert.match(msg, /^Reverting "Add the feature file" \(merge [0-9a-f]{12}\) conflicts with later changes to the same files, so nothing was reverted; the base branch is unchanged\./);
  assert.ok(msg.includes(`- "Rewrite the feature file" (ticket ${B.t.id}, merge ${shaB.slice(0, 12)}): feature.txt`), msg);
  assert.match(msg, /What you can do: revert those later merges first \(newest first\), then revert this one; or keep this merge and ask the CTO for a ticket that removes the change\./);
  assert.doesNotMatch(msg, /hint:|CONFLICT|error: could not revert/, 'none of git\'s raw output');
  // Nothing changed: the base branch, the records, the clone's checkout, and no scratch checkout is left behind.
  assert.equal(s.clone('rev-parse', 'refs/heads/main'), tip);
  assert.equal(app.merger.list(s.p.id).find(m => m.ticketId === A.t.id && m.mergeCommit)!.status, 'merged');
  assert.equal(s.clone('status', '--porcelain'), '');
  assert.ok(!s.clone('worktree', 'list').includes('scratch-revert'), 'scratch checkout removed');
  // Doing what the error says works: B first, then A.
  assert.equal((await api(`/tickets/${B.t.id}/revert`, { method: 'POST' })).status, 200);
  assert.equal((await api(`/tickets/${A.t.id}/revert`, { method: 'POST' })).status, 200);
  assert.throws(() => s.clone('show', 'refs/heads/main:feature.txt'));
  await s.done();
});

test('nothing can push: no tool or code path runs git push or touches a remote', () => {
  const names = app.cto.toolSpecs().map(s => s.name);
  assert.ok(!names.some(n => /push|remote/i.test(n)), names.join(','));
  const files: string[] = [];
  const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (p.endsWith('.ts')) files.push(p); } };
  walk(path.resolve(import.meta.dirname, '../server'));
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    assert.ok(!/['"]push['"]/.test(src), `${path.relative(process.cwd(), f)} passes "push" to a command`);
  }
});

test('a step with an open block is held: no CTO merge, no owner merge decision, dependents wait; resolved, the same output merges (no rework)', { skip }, async () => {
  const s = await project('Held', { reviewers: REVIEWER, mergePolicy: 'cto_merges_eligible', checkCommands: ['test -f held.txt'] },
    { worker: [{ write: { 'held.txt': 'held\n' } }] });
  await app.rooms.ensure(s.p.id);
  const { item, t } = await s.ticket('Held step');
  const m = app.merger.pending(t.id)!;
  assert.equal(m.status, 'ready_to_merge');
  // A dependent step waits for this one by the dependency rule.
  const dependent = app.roadmap.add(s.p.id, { kind: 'owner' }, { parentId: item.parentId!, level: 'feature', title: 'After held', acceptance: ['x'] });
  app.roadmap.update(dependent.id, { kind: 'owner' }, { dependsOn: [item.id] });
  app.roadmap.markReadyWithoutApproval(dependent.id, 'test setup');
  // The CTO raises a spec issue on the step (its spec link).
  const define = app.rooms.roomOf(s.p.id, 'define')!;
  const spec = app.artifacts.create({ projectId: s.p.id, groupId: define.id, title: 'Held spec', content: '# Spec\n\n## Rules\n\nSome.\n', authorKind: 'owner' });
  app.roadmap.addLink(item.id, { kind: 'owner' }, { type: 'spec', ref: spec.artifact.id });
  const r = app.feedback.raiseSpecIssue(s.p.id, { itemId: item.id, target: 'spec', documentId: spec.artifact.id, text: 'Which rule wins?' });

  // Held: merge_ticket refuses, saying which block and how it clears; nothing merged; the candidate stays as it was.
  const out = await s.tool('merge_ticket', { ticket_id: t.id });
  assert.match(out, new RegExp(`^refused: blocked — Ticket ${t.id} is held: its roadmap item "Held step" \\[${item.id}\\] is blocked \\(spec issue: Which rule wins\\?\\)\\. It merges only after the owner resolves the block by answering question \\[${r.questionId}\\]`), out);
  assert.equal(app.merger.row(m.id)!.status, 'ready_to_merge');
  assert.equal(app.tickets.get(t.id)!.state.phase, 'awaiting_merge');
  // Not offered to the owner either: not in the Inbox or the Review list; an approval is refused.
  assert.ok(!(await api(`/projects/${s.p.id}/inbox`)).body.items.some((i: any) => i.kind === 'merge'));
  assert.equal((await api(`/projects/${s.p.id}/review`)).body.merges.length, 0);
  const approve = await api(`/tickets/${t.id}/merge`, { method: 'POST', body: { decision: 'approve', commitSha: m.commitSha } });
  assert.equal(approve.status, 409);
  assert.match(JSON.stringify(approve.body), /Not merged: its roadmap step \\"Held step\\" is blocked \(spec issue: Which rule wins\?\)\. It merges once you resolve the block by answering its question in the Inbox/);
  assert.ok(!JSON.stringify(approve.body).includes(item.id) && !JSON.stringify(approve.body).includes(t.id), 'the owner\'s copy names no ids');
  // Build's merge list shows it, marked held.
  const card = (await api(`/projects/${s.p.id}/merges`)).body.merges.find((x: any) => x.ticketId === t.id);
  assert.deepEqual(card.heldBy, { itemId: item.id, reason: 'spec_issue', questionIds: [r.questionId] });
  // The dependent step cannot get a ticket while this one is not Done.
  assert.match(await s.tool('ticket_create', { item_id: dependent.id, title: 'After' }), /dependenc/i);

  // The owner resolves the block (Change the approach keeps a running ticket): the same output merges, no rework.
  const ans = await api(`/cto/questions/${r.questionId}/answer`, { method: 'POST', body: { option: 2, text: 'Keep it as built.' } });
  assert.equal(ans.status, 200, JSON.stringify(ans.body));
  assert.equal(app.tickets.get(t.id)!.state.phase, 'awaiting_merge');
  const merged = await s.tool('merge_ticket', { ticket_id: t.id });
  assert.match(merged, /^Merged ticket/, merged);
  assert.equal(app.merger.row(m.id)!.commitSha, m.commitSha);
  assert.equal(app.tickets.attempts(t.id).length, 1, 'no new attempt');
  assert.equal(app.roadmap.item(item.id)!.status, 'done');
  assert.match(await s.tool('ticket_create', { item_id: dependent.id, title: 'After' }), /t_\w+/);
  await s.done();
});

// ------------------------------------------------------------------------------------------- §3.7g (demo 2026-11-01)

test('parallel tickets on the same file: the CTO sees exact changed files and shared files; after one merges, the other goes back before anyone decides on it', { skip }, async () => {
  const s = await project('SharedFiles', { reviewers: REVIEWER },
    { worker: [{ write: { 'app.txt': 'A\n' } }, { write: { 'app.txt': 'B\n', 'b.txt': 'b\n' } }, { write: { 'app.txt': 'A and B\n', 'b.txt': 'b\n' } }] });
  const A = await s.ticket('Ticket A');
  const B = await s.ticket('Ticket B');
  // Both wait for the owner; each output records the paths it changes (from git, exact).
  assert.deepEqual(app.controller.outputs(A.t.id)[0].changedPaths, ['app.txt']);
  assert.deepEqual(app.controller.outputs(B.t.id)[0].changedPaths, ['app.txt', 'b.txt']);
  const list = await s.tool('tickets_list', {});
  assert.match(list, new RegExp(`- \\[${A.t.id}\\] "Ticket A" \\(attempt 1, output 1, awaiting merge\\): app\\.txt`));
  assert.match(list, new RegExp(`- \\[${B.t.id}\\] "Ticket B" \\(attempt 1, output 1, awaiting merge\\): app\\.txt, b\\.txt`));
  assert.match(list, new RegExp(`Shared files \\(changed by more than one open ticket; merge those tickets one at a time\\):\\n- app\\.txt: \\[${A.t.id}\\], \\[${B.t.id}\\]`));
  assert.match(await s.tool('ticket_get', { ticket_id: B.t.id }), new RegExp(`Also changed by other open tickets:\\n- app\\.txt: \\[${A.t.id}\\] "Ticket A"`));
  assert.match(app.cto.brief(s.p.id), /Shared files \(changed by more than one open ticket/);
  assert.equal(app.merger.ownerCandidates(s.p.id).length, 2);

  // The owner merges A. B no longer applies cleanly, so it goes back to its worker at once (not counted) and is not offered.
  const mb = app.merger.pending(B.t.id)!;
  const ok = await api(`/tickets/${A.t.id}/merge`, { method: 'POST', body: { decision: 'approve', commitSha: app.merger.pending(A.t.id)!.commitSha } });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  await app.merger.idle(s.p.id);
  await until(() => app.merger.row(mb.id)!.status === 'refused', 'B sent back');
  assert.match(app.merger.row(mb.id)!.outcome!, /no longer merges cleanly into main .*conflicts in app\.txt/);
  assert.ok(!app.merger.ownerCandidates(s.p.id).some(m => m.ticketId === B.t.id), 'nothing about B waits for the owner');
  assert.equal(app.tickets.get(B.t.id)!.state.conflictReworks, 1);
  assert.ok(app.ctoMemory.events(s.p.id, { limit: 500 }).some(e => e.kind === 'conflict_rework' && e.payload.ticketId === B.t.id && e.payload.when === 'base_moved'));
  // Its resolved output is offered again, as output 2 of which only 1 counts.
  const again = await candidate(B.t.id);
  assert.equal(again.output, 2);
  assert.equal(again.status, 'awaiting_owner');
  assert.match(await s.tool('tickets_list', {}), /output 2 \(1 conflict rework, not counted\)/);
  await s.done();
});

test('an output that conflicts with the moved base is rebased before its checks and review (not counted)', { skip }, async () => {
  const s = await project('BeforeChecks', { reviewers: REVIEWER, mergePolicy: 'cto_merges_eligible', checkCommands: ['test -f app.txt'] },
    { worker: [{ write: { 'app.txt': 'A\n' } }, { write: { 'app.txt': 'B\n' }, sleep: 1500 }, { write: { 'app.txt': 'A then B\n' } }] });
  const A = await s.ticket('First');
  const B = await s.ticket('Second', 'started'); // from the base before A merges; its worker takes 1.5 s
  assert.match(await s.tool('merge_ticket', { ticket_id: A.t.id }), /^Merged ticket/);
  await until(() => app.tickets.get(B.t.id)!.state.output === 2, 'B sent back');
  assert.equal(app.tickets.get(B.t.id)!.state.outputReason, 'conflict');
  assert.equal(app.controller.checks(B.t.id).filter(c => c.output === 1).length, 0, 'output 1 was never checked');
  assert.equal(app.controller.reviews(B.t.id).filter(r => r.output === 1).length, 0, 'or reviewed');
  assert.ok(app.ctoMemory.events(s.p.id, { limit: 500 }).some(e => e.kind === 'conflict_rework' && e.payload.when === 'before_checks'));
  const second = await candidate(B.t.id);
  assert.equal(second.status, 'ready_to_merge');
  assert.match(await s.tool('merge_ticket', { ticket_id: B.t.id }), /^Merged ticket/);
  assert.equal(s.clone('show', 'refs/heads/main:app.txt'), 'A then B');
  await s.done();
});

test('the owner is never asked to approve a change that cannot merge: an approval that no longer applies is refused clearly and goes back to the worker', { skip }, async () => {
  const s = await project('ApproveStale', { reviewers: REVIEWER }, { worker: [{ write: { 'app.txt': 'worker\n' } }, { write: { 'app.txt': 'both\n' } }] });
  const { t } = await s.ticket('Stale');
  const m = app.merger.pending(t.id)!;
  assert.equal(m.status, 'awaiting_owner');
  // Upstream changes the same file after the card was offered; the app syncs.
  fs.writeFileSync(path.join(s.src, 'app.txt'), 'upstream\n'); s.g('add', '.'); s.g('commit', '-qm', 'upstream');
  await app.repos.sync(s.repo.id);
  const r = await api(`/tickets/${t.id}/merge`, { method: 'POST', body: { decision: 'approve', commitSha: m.commitSha } });
  assert.equal(r.status, 409);
  assert.match(r.body.error, /^Not merged: this change no longer applies cleanly to main \(now [0-9a-f]{12}\), which moved after it was reviewed; it conflicts in app\.txt\. Nothing was merged\. The ticket went back to its worker .*does not count toward its outputs.*Nothing is waiting for you on this ticket now\.$/);
  assert.equal(app.merger.row(m.id)!.status, 'refused');
  assert.equal(app.merger.row(m.id)!.requestedBy, null, 'the approval was never queued');
  assert.equal(app.tickets.get(t.id)!.state.phase, 'working');
  assert.equal(app.tickets.get(t.id)!.state.conflictReworks, 1);
  assert.equal(app.merger.ownerCandidates(s.p.id).length, 0);
  assert.ok(!(await api(`/projects/${s.p.id}/inbox`)).body.items.some((i: any) => i.kind === 'merge'));
  const again = await candidate(t.id);
  assert.equal(again.output, 2);
  await s.done();
});

test('a worker whose ticket awaits merge takes no messages; ticket_rework supersedes the candidate; a turn nobody records wakes the CTO', { skip }, async () => {
  const s = await project('AwaitingEdits', { reviewers: REVIEWER }, { worker: [{ write: { 'readme.md': 'one\n' } }, { write: { 'readme.md': 'one, fixed\n' } }, { write: { 'stray.md': 'x\n' } }] });
  const { t } = await s.ticket('Docs');
  const m = app.merger.pending(t.id)!;
  const worker = app.tickets.attempts(t.id)[0].workerNodeId!;
  // The demo's lost edits: the message is refused, with what to do instead.
  const refused = await s.tool('worker_message', { run_id: worker, text: 'Fix two README lines' });
  assert.match(refused, /^Refused: ticket t_\w+'s output 1 awaits merge\. .*call ticket_rework/, refused);
  // ticket_rework: the candidate is withdrawn; the findings are output 2, checked and reviewed again.
  const rw = await s.tool('ticket_rework', { ticket_id: t.id, findings: 'Fix two README lines' });
  assert.match(rw, /^Withdrew the merge candidate of ticket t_\w+ \(output 1\); your findings went to its worker as output 2/, rw);
  assert.equal(app.merger.row(m.id)!.status, 'superseded');
  const msg = await until(() => s.log().find(l => l.role === 'worker' && l.turn === 2), 'worker turn 2');
  assert.match(msg.text, /The CTO asked for changes before merging: Fix two README lines/);
  const second = await candidate(t.id);
  assert.equal(second.output, 2);
  assert.equal(app.tickets.get(t.id)!.state.conflictReworks, 0, 'a CTO rework counts like any rework');
  assert.match(await s.tool('ticket_rework', { ticket_id: t.id, findings: '' }), /findings is required/);

  // A turn the procedure does not handle (here the app itself sends to the idle worker while its ticket awaits merge):
  // worker_finished carries procedureHandles: false and starts a CTO turn instead of waiting in the queue.
  const node = app.tickets.attempts(t.id)[0].workerNodeId!;
  assert.ok(app.supervisor.send(node, 'Anything else?'));
  const ev = await until(() => app.ctoMemory.events(s.p.id, { limit: 500 }).find(e => e.kind === 'worker_finished' && e.payload.procedureHandles === false), 'unhandled turn event');
  assert.equal(ev.payload.ticketPhase, 'awaiting_merge');
  await until(() => app.ctoMemory.events(s.p.id, { limit: 500 }).find(e => e.seq === ev.seq && e.deliveredAt), 'delivered to a CTO turn');
  await s.done();
});
