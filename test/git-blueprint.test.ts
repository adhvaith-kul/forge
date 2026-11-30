import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_MEMORY_MD_BYTES,
  commitWorktreeChanges,
  createTaskWorktree,
  detectFileOverlaps,
  execBin,
  initRepo,
  inspectRepo,
  parseGitHubSlug,
  readRepoBlueprintFiles,
  removeTaskWorktree,
  renderCommitDiff,
  writeBlueprintToRepo,
} from '#git';

test('parseGitHubSlug parses SSH and HTTPS remotes', () => {
  assert.equal(parseGitHubSlug('git@github.com:founder/app.git'), 'founder/app');
  assert.equal(parseGitHubSlug('https://github.com/founder/app.git'), 'founder/app');
  assert.equal(parseGitHubSlug('https://gitlab.com/founder/app.git'), null);
});

test('git worktree lifecycle, changed files, overlap detection, and Blueprint repo sync', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'al-v2-git-'));
  try {
    await initRepo(tmp, 'main');
    await execBin('git', ['config', 'user.name', 'Test'], { cwd: tmp });
    await execBin('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp });
    fs.writeFileSync(path.join(tmp, 'README.md'), '# Demo\n');
    await execBin('git', ['add', '-A'], { cwd: tmp });
    await execBin('git', ['commit', '-m', 'init'], { cwd: tmp });

    const info = await inspectRepo(tmp);
    assert.equal(info.isGitRepo, true);
    assert.equal(info.defaultBranch, 'main');

    // Sync Blueprint + memory.md to .assembly-line/ and verify import round-trip
    const rel = writeBlueprintToRepo(tmp, '.assembly-line', {
      kind: 'memory',
      slug: 'memory',
      title: 'Project Memory',
      content: '# Project Memory\n- Keep modules flat.',
      version: 1,
      approvedVersion: 1,
    });
    assert.equal(rel, path.join('.assembly-line', 'memory.md'));

    // Enforce TigerStyle memory.md size cap
    assert.throws(
      () =>
        writeBlueprintToRepo(tmp, '.assembly-line', {
          kind: 'memory',
          slug: 'memory',
          title: 'Too Big',
          content: 'x'.repeat(MAX_MEMORY_MD_BYTES + 100),
          version: 2,
          approvedVersion: 2,
        }),
      /MEMORY_CAP_EXCEEDED/,
    );

    const imported = readRepoBlueprintFiles(tmp, '.assembly-line');
    assert.equal(imported.length, 1);
    assert.equal(imported[0]!.kind, 'memory');
    assert.ok(imported[0]!.content.includes('Keep modules flat.'));

    // Task worktree creation & commit
    const wt = await createTaskWorktree(tmp, 'tsk_abc', 'main');
    assert.equal(wt.branch, 'al/tsk_abc');
    fs.writeFileSync(path.join(wt.worktreePath, 'feature.ts'), 'export const x = 42;\n');
    const commit = await commitWorktreeChanges(wt.worktreePath, 'feat: add feature');
    assert.equal(commit.committed, true);
    const changed = await renderCommitDiff(tmp, { baseSha: wt.baseSha, headSha: commit.sha });
    assert.deepEqual(changed.files.map((f) => f.path), ['feature.ts']);
    assert.deepEqual(await commitWorktreeChanges(wt.worktreePath, 'again'), { committed: false, sha: commit.sha });

    // Overlap detection
    const overlaps = detectFileOverlaps([
      { id: 't1', title: 'Task 1', changedFiles: ['src/a.ts', 'src/shared.ts'] },
      { id: 't2', title: 'Task 2', changedFiles: ['src/b.ts', 'src/shared.ts'] },
    ]);
    assert.equal(overlaps.length, 1);
    assert.equal(overlaps[0]!.file, 'src/shared.ts');

    assert.deepEqual(await removeTaskWorktree({ repoPath: tmp, worktreePath: wt.worktreePath, branch: wt.branch }, commit.sha), { removed: true });
    assert.equal(fs.existsSync(wt.worktreePath), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
