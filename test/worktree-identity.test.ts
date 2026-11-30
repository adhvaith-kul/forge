import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTaskWorktree, execBin, initRepo } from '#git';
import type { WorktreeContents } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

// Only the task's own worktree is ever removed, and only as what was listed: whatever else is in its place stays.

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

/** A merged task A whose worktree was kept, and another task B whose worktree holds work that is nowhere else. */
async function fixture() {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-identity-')));
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await git(repo, 'config', k, v);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'init');
  const instance = createApp({ dbPath: ':memory:' });
  const { store, app } = instance;
  const project = store.createProject({ name: 'P', repoPath: repo, settings: { defaultBranch: 'main' } });
  const add = async (title: string, text: string) => {
    const { id } = store.createTask({ projectId: project.id, title });
    const wt = await createTaskWorktree(repo, id, 'main');
    fs.writeFileSync(path.join(wt.worktreePath, `${title}.txt`), text);
    await git(wt.worktreePath, 'add', '-A');
    await git(wt.worktreePath, 'commit', '-q', '-m', title);
    const headSha = await git(wt.worktreePath, 'rev-parse', 'HEAD');
    store.updateTask(id, { status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, headSha, baseSha: wt.baseSha });
    return { id, dir: wt.worktreePath, branch: wt.branch, headSha };
  };
  const a = await add('A', 'a\n');
  const b = await add('B', 'b\n');
  fs.writeFileSync(path.join(b.dir, 'only-here.txt'), 'precious\n');
  store.updateTask(a.id, { status: 'merged' });
  await git(repo, 'merge', '-q', '--no-ff', '-m', 'A', a.headSha);
  const send = async (method: string, url: string, body?: unknown) => {
    const res = await app.request(url, { method, headers: { 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, ...((await res.json()) as { code?: string; error?: string; worktree?: WorktreeContents | null }) };
  };
  return {
    repo, store, a, b,
    admin: (t: { dir: string }) => path.join(repo, '.git', 'worktrees', path.basename(t.dir)),
    list: async () => (await send('GET', `/api/tasks/${a.id}/worktree`)).worktree!,
    remove: (fingerprint?: string) => send('POST', `/api/tasks/${a.id}/worktree/remove`, { force: true, ...(fingerprint === undefined ? {} : { fingerprint }) }),
    /** Neither the listing nor any removal does anything, and both say why. */
    assertRefused: async (why: RegExp) => {
      const { worktree } = await send('GET', `/api/tasks/${a.id}/worktree`);
      assert.match(worktree!.problem ?? 'no problem', why);
      for (const fingerprint of [undefined, '', worktree!.fingerprint, 'x']) {
        const res = await send('POST', `/api/tasks/${a.id}/worktree/remove`, { force: true, ...(fingerprint === undefined ? {} : { fingerprint }) });
        assert.deepEqual([res.status, res.code], [409, 'WORKTREE_NOT_VERIFIED'], `${fingerprint}: ${res.error}`);
        assert.match(res.error!, why);
      }
      // The same holds for the automatic cleanup.
      store.setMergeSteps(a.id, [{ kind: 'worktree', attempts: 0, error: null }]);
      await send('POST', `/api/tasks/${a.id}/merge-steps/worktree/retry`);
      assert.notEqual(store.getTask(a.id)!.worktreePath, null);
    },
    close: async () => {
      await instance.dispose();
      fs.rmSync(repo, { recursive: true, force: true });
    },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const on = (name: string, fn: (f: Fixture) => Promise<void>) =>
  test(name, async () => {
    const f = await fixture();
    try {
      await fn(f);
    } finally {
      await f.close();
    }
  });

const precious = (dir: string) => fs.readFileSync(path.join(dir, 'only-here.txt'), 'utf8');

on('another worktree reached through a link in A’s place is not A’s', async (f) => {
  fs.renameSync(f.a.dir, `${f.a.dir}-away`);
  fs.symlinkSync(f.b.dir, f.a.dir);
  await f.assertRefused(/link/);
  assert.equal(precious(f.b.dir), 'precious\n');
  assert.ok(fs.existsSync(`${f.a.dir}-away`));
});

on('another worktree moved into A’s place is not A’s, also once git has taken note of where it is', async (f) => {
  fs.renameSync(f.a.dir, `${f.a.dir}-away`);
  fs.renameSync(f.b.dir, f.a.dir);
  await f.assertRefused(/not this task/);
  // Told to, git notes a moved worktree's new place.
  await git(f.a.dir, 'worktree', 'repair');
  assert.match(fs.readFileSync(path.join(f.admin(f.b), 'gitdir'), 'utf8'), new RegExp(path.basename(f.a.dir)));
  await f.assertRefused(/not this task|more than one/);
  assert.equal(precious(f.a.dir), 'precious\n');
});

on('another branch, or none, in A’s worktree: it is not only A’s any more', async (f) => {
  await git(f.a.dir, 'checkout', '-q', '--detach');
  await f.assertRefused(/not on/);
  await git(f.a.dir, 'checkout', '-q', '-b', 'mine');
  await f.assertRefused(/not on/);
  await git(f.a.dir, 'checkout', '-q', f.a.branch);
  f.store.updateTask(f.a.id, { branch: null });
  await f.assertRefused(/no branch/);
  f.store.updateTask(f.a.id, { branch: f.a.branch });
  assert.equal((await f.remove((await f.list()).fingerprint)).status, 200);
  assert.equal(fs.existsSync(f.a.dir), false);
});

on('a locked worktree, a plain folder, a file, a copy and another repo stay', async (f) => {
  await git(f.repo, 'worktree', 'lock', '--reason', 'in use', f.a.dir);
  await f.assertRefused(/locked/);
  await git(f.repo, 'worktree', 'unlock', f.a.dir);

  fs.renameSync(f.a.dir, `${f.a.dir}-away`);
  fs.mkdirSync(f.a.dir);
  fs.writeFileSync(path.join(f.a.dir, 'mine.txt'), 'mine\n');
  await f.assertRefused(/not this task/);
  fs.rmSync(f.a.dir, { recursive: true });
  fs.writeFileSync(f.a.dir, 'a file\n');
  await f.assertRefused(/not a folder/);
  fs.rmSync(f.a.dir);
  await initRepo(f.a.dir, 'main');
  await f.assertRefused(/not this task/);
  fs.rmSync(f.a.dir, { recursive: true });

  // A copy of it, with its `.git` file: git's record is of the other folder.
  fs.renameSync(`${f.a.dir}-away`, f.a.dir);
  await git(f.repo, 'worktree', 'move', f.a.dir, `${f.a.dir}-moved`);
  fs.cpSync(`${f.a.dir}-moved`, f.a.dir, { recursive: true });
  await f.assertRefused(/not this task/);
  assert.ok(fs.existsSync(path.join(f.a.dir, 'A.txt')));
});

on('a path outside the worktrees folder, or the folder itself being a link, is refused', async (f) => {
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-out-')));
  fs.writeFileSync(path.join(outside, 'keep'), 'x');
  for (const p of [outside, path.join(f.a.dir, '..', '..'), path.dirname(f.a.dir), f.repo]) {
    f.store.updateTask(f.a.id, { worktreePath: p });
    await f.assertRefused(/worktrees folder|WORKTREE_SAFETY/);
  }
  f.store.updateTask(f.a.id, { worktreePath: f.a.dir });
  const root = path.dirname(f.a.dir);
  fs.renameSync(root, `${root}-real`);
  fs.symlinkSync(`${root}-real`, root);
  await f.assertRefused(/symlink|link/);
  assert.ok(fs.existsSync(path.join(outside, 'keep')));
});

on('contents that could not be inspected are never removed, not even forced', async (f) => {
  f.store.updateTask(f.a.id, { headSha: 'f'.repeat(40) });
  await f.assertRefused(/could not be checked/);
  f.store.updateTask(f.a.id, { headSha: null });
  await f.assertRefused(/no merged commit/);
  assert.ok(fs.existsSync(path.join(f.a.dir, 'A.txt')));
});

on('what is removed is what was listed: an empty, missing or other fingerprint never matches', async (f) => {
  fs.writeFileSync(path.join(f.a.dir, 'notes.md'), 'x\n');
  const seen = await f.list();
  assert.equal(seen.problem, null);
  assert.ok(seen.fingerprint.length > 20);
  for (const wrong of [undefined, '', 'x', seen.fingerprint.slice(1)]) {
    const res = await f.remove(wrong);
    assert.deepEqual([res.status, res.code], [409, 'WORKTREE_CHANGED'], `${wrong}`);
  }
  // The same files on another commit are something else.
  await git(f.a.dir, 'commit', '-q', '--allow-empty', '-m', 'empty');
  assert.notEqual((await f.list()).fingerprint, seen.fingerprint);
  assert.equal((await f.remove(seen.fingerprint)).code, 'WORKTREE_CHANGED');
  await git(f.a.dir, 'reset', '-q', '--hard', 'HEAD~1');
  assert.equal((await f.list()).fingerprint, seen.fingerprint);
  // And so is the same content in another folder, put in its place after it was listed.
  fs.renameSync(f.a.dir, `${f.a.dir}-away`);
  fs.cpSync(`${f.a.dir}-away`, f.a.dir, { recursive: true });
  const swapped = await f.remove(seen.fingerprint);
  assert.equal(swapped.status, 409, swapped.error);
  assert.ok(fs.existsSync(path.join(f.a.dir, 'notes.md')));
  fs.rmSync(f.a.dir, { recursive: true });
  fs.renameSync(`${f.a.dir}-away`, f.a.dir);
  assert.equal((await f.remove((await f.list()).fingerprint)).status, 200);
});

on('a folder that is gone: only its own registration goes, and the task forgets the path', async (f) => {
  fs.rmSync(f.a.dir, { recursive: true });
  const gone = await f.list();
  assert.deepEqual([gone.missing, gone.problem], [true, null]);
  assert.equal((await f.remove(undefined)).code, 'WORKTREE_CHANGED');
  assert.equal((await f.remove(gone.fingerprint)).status, 200);
  assert.equal(f.store.getTask(f.a.id)!.worktreePath, null);
  assert.ok(!(await git(f.repo, 'worktree', 'list')).includes(path.basename(f.a.dir)));
  assert.ok((await git(f.repo, 'worktree', 'list')).includes(path.basename(f.b.dir)));

  // Nothing is registered there: there is nothing to remove.
  f.store.updateTask(f.a.id, { worktreePath: f.a.dir });
  assert.equal((await f.remove((await f.list()).fingerprint)).status, 200);
  assert.equal(f.store.getTask(f.a.id)!.worktreePath, null);

  // Registered for another branch: not A's to remove.
  f.store.updateTask(f.a.id, { worktreePath: f.b.dir });
  fs.renameSync(f.b.dir, `${f.b.dir}-unplugged`);
  await f.assertRefused(/not on/);
  fs.renameSync(`${f.b.dir}-unplugged`, f.b.dir);
  assert.equal(precious(f.b.dir), 'precious\n');
});

on('a path recorded through the repo’s other name is the same place', async (f) => {
  const alias = `${f.repo}-alias`;
  fs.symlinkSync(f.repo, alias);
  try {
    const project = f.store.getProject(f.store.getTask(f.a.id)!.projectId)!;
    f.store.updateProject(project.id, { repoPath: alias });
    f.store.updateTask(f.a.id, { worktreePath: path.join(alias, '.assembly-line-worktrees', path.basename(f.a.dir)) });
    const seen = await f.list();
    assert.equal(seen.problem, null);
    assert.equal((await f.remove(seen.fingerprint)).status, 200);
  } finally {
    fs.rmSync(alias);
  }
});
