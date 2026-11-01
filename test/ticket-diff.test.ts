// Build › Tickets › Changes: the owner's diff of a ticket's change (orchestrator/ticketDiff.ts, GET /tickets/:id/diff).
// Real git in temp dirs. The rule under test: the diff is three-dot (against the merge base with the current base
// branch, or with the base just before the merge once merged), so work merged into main after the ticket's attempt
// started never shows as deletions.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { newId } from '../server/db/index.ts';
import { FILE_DIFF_LIMIT, diffTarget, parseDiffFiles } from '../server/orchestrator/ticketDiff.ts';

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

test('parseDiffFiles reads git\'s -z numstat and name-status formats (binary files have no line counts)', () => {
  const numstat = '3\t1\tsrc/a.ts\0' + '0\t12\told.txt\0' + '-\t-\tlogo.png\0' + '1\t0\tdir with space/b c.md\0';
  const names = 'M\0src/a.ts\0D\0old.txt\0A\0logo.png\0A\0dir with space/b c.md\0';
  assert.deepEqual(parseDiffFiles(numstat, names), [
    { path: 'src/a.ts', status: 'modified', additions: 3, deletions: 1, binary: false },
    { path: 'old.txt', status: 'deleted', additions: 0, deletions: 12, binary: false },
    { path: 'logo.png', status: 'added', additions: null, deletions: null, binary: true },
    { path: 'dir with space/b c.md', status: 'added', additions: 1, deletions: 0, binary: false },
  ]);
  assert.deepEqual(parseDiffFiles('', ''), []);
});

test('diffTarget: the asked output, else the undecided candidate, else the merged one, else the newest output', () => {
  const outputs = [{ attempt: 1, output: 1, commitSha: 'a1' }, { attempt: 1, output: 2, commitSha: 'a2' }, { attempt: 2, output: 1, commitSha: 'b1' }];
  assert.deepEqual(diffTarget({ outputs: [], merges: [] }), { ok: false, status: 404, message: 'This ticket has no output yet.' });
  assert.deepEqual(diffTarget({ outputs, merges: [] }), { ok: true, commitSha: 'b1', attempt: 2, output: 1, mergedAs: null }, 'newest output');
  assert.equal((diffTarget({ outputs, merges: [{ commitSha: 'a2', status: 'awaiting_owner', mergeCommit: null }] }) as any).commitSha, 'a2', 'the change waiting for a decision');
  assert.deepEqual(diffTarget({ outputs, merges: [{ commitSha: 'a2', status: 'superseded', mergeCommit: null }, { commitSha: 'b1', status: 'merged', mergeCommit: 'm1' }] }),
    { ok: true, commitSha: 'b1', attempt: 2, output: 1, mergedAs: 'm1' });
  assert.deepEqual(diffTarget({ outputs, merges: [{ commitSha: 'a1', status: 'merged', mergeCommit: 'm0' }], commit: 'a1' }),
    { ok: true, commitSha: 'a1', attempt: 1, output: 1, mergedAs: 'm0' }, 'an explicit output');
  assert.equal(diffTarget({ outputs, merges: [], commit: 'zzz' }).ok, false, 'only the ticket\'s own outputs');
});

const dataDir = tmp('al-diff-');
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), new FakeProvider(() => ({ text: 'claude' }), 'claude-cli')],
});
after(async () => { await app.close(); });
const api = async (p: string) => {
  const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, { headers: { 'x-al-token': 'tok' } });
  return { status: res.status, body: await res.json() as any };
};

test('GET /tickets/:id/diff is three-dot against current main; once merged, against main just before the merge; files load one by one', async () => {
  const project = app.store.createProject({ name: 'Diffs' });
  const src = tmp('al-diff-src-');
  const g = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
  g(src, 'init', '-q', '-b', 'main'); g(src, 'config', 'user.email', 't@t'); g(src, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(src, 'README.md'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(src, 'app.ts'), 'export const a = 1;\n');
  g(src, 'add', '.'); g(src, 'commit', '-qm', 'init');
  const { repo, done } = app.repos.connect(project.id, { localPath: src });
  await done;
  await app.cto.updateSettings(project.id, { repoId: repo.id });
  app.orchSettings.update(project.id, { reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }], protectedGlobs: ['migrations/'], specialists: { qa: { enabled: false }, security: { enabled: false } } }, { openrouterReady: false });
  const owner = { kind: 'owner' as const };
  const phase = app.roadmap.add(project.id, owner, { level: 'phase', title: 'Core' });
  const item = app.roadmap.add(project.id, owner, { parentId: phase.id, level: 'feature', title: 'Scores', acceptance: ['Stores scores'] });
  app.roadmap.markReadyWithoutApproval(item.id, 'test setup');
  const ticket = app.tickets.create(project.id, item.id);
  // The attempt is recorded without the live procedure (no worker or reviewers start).
  const saved = app.tickets.effectListeners.splice(0);
  try { app.tickets.apply(ticket.id, { type: 'start' } as never, 'test'); } finally { app.tickets.effectListeners.push(...saved); }

  // The ticket's output, from main at that time.
  const base = (await app.controller.base(project.id))!;
  const wt = await app.worktrees.create({ repoPath: base.clonePath, projectId: project.id, ticketId: ticket.id, attempt: 1, baseRef: base.tip });
  fs.writeFileSync(path.join(wt.path, 'app.ts'), 'export const a = 2;\nexport const b = 3;\n');
  fs.mkdirSync(path.join(wt.path, 'migrations'));
  fs.writeFileSync(path.join(wt.path, 'migrations', '001.sql'), 'CREATE TABLE s (id TEXT);\n');
  fs.writeFileSync(path.join(wt.path, 'big.txt'), 'x'.repeat(FILE_DIFF_LIMIT + 10_000) + '\n');
  const sha = await app.worktrees.commitOutput({ path: wt.path, gitDir: wt.gitDir! }, 'output 1');
  app.tickets.recordAttempt(ticket.id, 1, { worktreePath: wt.path, branch: wt.branch, baseSha: wt.baseSha, gitDir: wt.gitDir, harness: 'claude_code', model: 'm', effort: null });
  app.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, report, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(newId('to_'), ticket.id, 1, 1, sha, null, null, new Date().toISOString());

  // Main moves on afterwards (another ticket merged): README changes on the base branch only.
  const advance = async (file: string, text: string, msg: string) => {
    const b = (await app.controller.base(project.id))!;
    const next = await app.worktrees.withScratch(b.clonePath, project.id, newId('s').replace(/[^A-Za-z0-9_-]/g, ''), b.tip, async dir => {
      fs.writeFileSync(path.join(dir, file), text);
      g(dir, 'add', '.'); g(dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg);
      return g(dir, 'rev-parse', 'HEAD');
    });
    await app.worktrees.moveBase(b.clonePath, b.branch, next, b.tip, msg);
    return next;
  };
  await advance('README.md', 'one\ntwo\nthree\nfour (merged later)\n', 'later merge');

  const d = await api(`/tickets/${ticket.id}/diff`);
  assert.equal(d.status, 200, JSON.stringify(d.body));
  assert.equal(d.body.commit, sha);
  assert.equal(d.body.base.kind, 'current');
  assert.equal(d.body.mergeBase, wt.baseSha, 'the merge base is where the attempt started');
  assert.deepEqual(d.body.files.map((f: any) => [f.path, f.status, f.additions, f.deletions, f.protected]), [
    ['app.ts', 'modified', 2, 1, false],
    ['big.txt', 'added', 1, 0, false],
    ['migrations/001.sql', 'added', 1, 0, true],
  ], 'README (changed on main later) is not part of the change: three-dot, not two-dot');
  // A two-dot diff from the current tip would have shown the later README change being undone.
  const twoDot = g(base.clonePath, 'diff', '--name-only', (await app.controller.base(project.id))!.tip, sha);
  assert.ok(twoDot.split('\n').includes('README.md'), 'sanity: the two-dot diff does include README');

  const f = await api(`/tickets/${ticket.id}/diff/file?path=${encodeURIComponent('app.ts')}`);
  assert.equal(f.status, 200);
  assert.equal(f.body.truncated, false);
  assert.match(f.body.patch, /^-export const a = 1;$/m);
  assert.match(f.body.patch, /^\+export const b = 3;$/m);
  const big = await api(`/tickets/${ticket.id}/diff/file?path=big.txt`);
  assert.equal(big.body.truncated, true, 'a file over the limit is flagged, never shown as if complete');
  assert.equal(big.body.limit, FILE_DIFF_LIMIT);
  assert.equal((await api(`/tickets/${ticket.id}/diff/file?path=README.md`)).status, 404, 'only files of the change');
  assert.equal((await api(`/tickets/${ticket.id}/diff?commit=${'0'.repeat(40)}`)).status, 404);

  // Merge it (as the merger does: a no-ff merge on the base branch), then main moves on again.
  const b = (await app.controller.base(project.id))!;
  const before = b.tip;
  const mergeSha = await app.worktrees.withScratch(b.clonePath, project.id, 'merge-test', b.tip, async dir => {
    const r = await app.worktrees.mergeCommit(dir, sha, 'Merge ticket');
    assert.ok(r.ok);
    return (r as { sha: string }).sha;
  });
  await app.worktrees.moveBase(b.clonePath, b.branch, mergeSha, b.tip, 'merge');
  app.db.prepare(`INSERT INTO ticket_merges (id, ticket_id, project_id, attempt, output, commit_sha, eligible, reasons, reason_codes, status, base_sha, changed_paths, diff_stat, created_at, merge_commit, merged_by, merged_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(newId('tm_'), ticket.id, project.id, 1, 1, sha, 1, '[]', '[]', 'merged', before, '[]', null, new Date().toISOString(), mergeSha, 'owner', new Date().toISOString());
  await advance('app.ts', 'export const a = 9;\n', 'a later change to the same file');

  const m = await api(`/tickets/${ticket.id}/diff`);
  assert.equal(m.body.mergedAs, mergeSha);
  assert.deepEqual(m.body.base, { branch: b.branch, sha: before, kind: 'before_merge' });
  assert.deepEqual(m.body.files.map((x: any) => x.path), ['app.ts', 'big.txt', 'migrations/001.sql'], 'what the merge brought in, not what came after');
  const mf = await api(`/tickets/${ticket.id}/diff/file?path=app.ts`);
  assert.match(mf.body.patch, /^\+export const b = 3;$/m);
  assert.doesNotMatch(mf.body.patch, /a = 9/);

  // The reviewers the output needs: the owner's selection (the rule reviewers are off here).
  const rv = await api(`/tickets/${ticket.id}/reviewers`);
  assert.deepEqual(rv.body.reviewers, [{ key: 'gpt', kind: 'gpt', role: null, model: 'gpt-5.5' }]);
});
