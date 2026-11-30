import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MergeProcess } from '#build';
import { createTaskWorktree, execBin, initRepo, localMergeCommands, localMergeProblem, type GitCommand } from '#git';

async function git(cwd: string, ...args: string[]): Promise<string> {
  const res = await execBin('git', args, { cwd });
  assert.equal(res.code, 0, `git ${args.join(' ')}: ${res.stderr}`);
  return res.stdout.trim();
}

test('what Assembly Line writes to its Blueprint directory does not block the next local merge', async () => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-merge-')));
  try {
    await initRepo(repo, 'main');
    await git(repo, 'config', 'user.name', 'T');
    await git(repo, 'config', 'user.email', 't@example.com');
    fs.mkdirSync(path.join(repo, '.assembly-line'));
    const map = path.join(repo, '.assembly-line', 'map.md');
    fs.writeFileSync(map, 'map v1\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    await git(repo, 'add', '-A');
    await git(repo, 'commit', '-m', 'init');
    const branch = async (id: string, file: string, text: string) => {
      const wt = await createTaskWorktree(repo, id, 'main');
      fs.mkdirSync(path.dirname(path.join(wt.worktreePath, file)), { recursive: true });
      fs.writeFileSync(path.join(wt.worktreePath, file), text);
      await git(wt.worktreePath, 'add', '-A');
      await git(wt.worktreePath, 'commit', '-m', id);
      return { branch: wt.branch, expectedHead: await git(wt.worktreePath, 'rev-parse', 'HEAD') };
    };
    const merge = async (b: { branch: string; expectedHead: string }): Promise<{ ok: boolean; error?: string }> => {
      const input = { repoPath: repo, baseBranch: 'main', blueprintDir: '.assembly-line', message: 'm', baseSha: null, ...b };
      const problem = await localMergeProblem(input);
      if (problem !== null) return { ok: false, error: problem };
      const of = (c: GitCommand) => ({ ...c, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
      const { merge: command, check, abort } = localMergeCommands(input);
      const res = await (await MergeProcess.start()).run(of(command), { check: of(check), equals: b.expectedHead, command: of(abort) }, { timeoutMs: 30_000, graceMs: 1_000 });
      return { ok: res.code === 0, error: res.said };
    };

    const first = await branch('tsk_1', 'one.txt', '1\n');
    const second = await branch('tsk_2', 'two.txt', '2\n');
    const onMap = await branch('tsk_3', '.assembly-line/map.md', 'map from a branch\n');
    assert.equal((await merge(first)).ok, true);
    fs.writeFileSync(map, 'map v2, written after the merge\n');
    assert.deepEqual([(await merge(second)).ok, fs.readFileSync(path.join(repo, 'two.txt'), 'utf8')], [true, '2\n']);
    assert.equal(fs.readFileSync(map, 'utf8'), 'map v2, written after the merge\n');

    // A branch that changes that file itself: git refuses, and nothing is lost.
    const refused = await merge(onMap);
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /map\.md/);
    assert.equal(fs.readFileSync(map, 'utf8'), 'map v2, written after the merge\n');
    assert.equal(await git(repo, 'status', '--porcelain', '--untracked-files=no'), 'M .assembly-line/map.md');

    // The owner's own changes elsewhere still stand in the way.
    fs.writeFileSync(path.join(repo, 'a.txt'), 'mine\n');
    assert.match((await merge(await branch('tsk_4', 'four.txt', '4\n'))).error!, /uncommitted changes/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
