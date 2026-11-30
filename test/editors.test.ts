import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createTaskWorktree, execBin, initRepo } from '#git';
import { createApp } from '../apps/server/src/app.ts';
import { availableEditors, openInEditor, type EditorEnvironment, type EditorLaunch } from '../apps/server/src/editors.ts';

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function script(dir: string, name: string, body = 'exit 0', mode = 0o755): void {
  fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode });
}

test('editors: only the fixed table, found on PATH or as a macOS app', () => {
  const bin = tmp('al-editors-bin-');
  const apps = tmp('al-editors-apps-');
  try {
    const on = (platform: NodeJS.Platform, over: Partial<EditorEnvironment> = {}) =>
      availableEditors({ platform, path: bin, applicationDirs: [apps], ...over });
    assert.deepEqual(on('darwin'), []);
    script(bin, 'open');
    script(bin, 'xdg-open');
    script(bin, 'code');
    script(bin, 'cursor', 'exit 0', 0o644); // not executable
    fs.mkdirSync(path.join(bin, 'zed')); // a directory
    script(bin, 'vim'); // not in the table
    fs.mkdirSync(path.join(apps, 'Cursor.app'));
    fs.mkdirSync(path.join(apps, 'Visual Studio Code.app'));

    assert.deepEqual(on('darwin'), [
      { id: 'vscode', label: 'VS Code', bin: path.join(bin, 'code'), args: [] },
      { id: 'cursor', label: 'Cursor', bin: path.join(bin, 'open'), args: ['-a', path.join(apps, 'Cursor.app')] },
      { id: 'files', label: 'Finder', bin: path.join(bin, 'open'), args: [] },
    ]);
    assert.deepEqual(on('linux').map((e) => [e.id, e.bin]), [['vscode', path.join(bin, 'code')], ['files', path.join(bin, 'xdg-open')]]);
    assert.deepEqual(on('win32').map((e) => e.id), ['vscode']);
    assert.deepEqual(on('linux', { path: `.:${path.relative(process.cwd(), bin)}::` }), [], 'relative PATH entries are never used');
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
    fs.rmSync(apps, { recursive: true, force: true });
  }
});

test('open in editor: the path is one literal argument, secrets are not passed on, failures are reported', async () => {
  const dir = tmp('al editors; $(x) ');
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'secret';
  try {
    script(dir, 'ed', 'printf "%s|" "$#" "$@" "$GH_TOKEN" > "$(dirname "$0")/seen"');
    script(dir, 'bad', 'echo "no display" >&2; exit 3');
    const launch = (name: string, args: string[] = []): EditorLaunch => ({ id: name, label: 'Ed', bin: path.join(dir, name), args });
    assert.equal(await openInEditor(launch('ed', ['-a', 'App']), dir), null);
    assert.equal(fs.readFileSync(path.join(dir, 'seen'), 'utf8'), `3|-a|App|${dir}||`);
    assert.equal(await openInEditor(launch('bad'), dir), 'Ed did not open: no display');
    assert.match((await openInEditor(launch('missing'), dir))!, /did not open/);
  } finally {
    if (saved === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('routes: list, open the proved worktree, 400 unavailable, 409 no worktree', async () => {
  const repo = tmp('al-editors-repo-');
  const opened: Array<[string, string]> = [];
  let failure: string | null = null;
  const instance = createApp({
    dbPath: ':memory:',
    editors: {
      list: () => [{ id: 'vscode', label: 'VS Code', bin: '/usr/bin/true', args: [] }],
      open: async (editor, dir) => {
        opened.push([editor.id, dir]);
        return failure;
      },
    },
  });
  try {
    await initRepo(repo, 'main');
    await execBin('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-m', 'init'], { cwd: repo });
    const { app, store } = instance;
    const project = store.createProject({ name: 'E', repoPath: repo });
    const task = store.createTask({ projectId: project.id, title: 'T' });
    const open = async (body: unknown, id = task.id) => {
      const res = await app.request(`/api/tasks/${id}/open-editor`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      return [res.status, ((await res.json()) as { code?: string }).code];
    };
    assert.deepEqual(await (await app.request('/api/editors')).json(), { editors: [{ id: 'vscode', label: 'VS Code' }] });
    assert.deepEqual(await open({ editor: 'vscode' }), [409, 'WORKTREE_MISSING']);
    store.updateTask(task.id, { worktreePath: path.join(repo, '.assembly-line-worktrees', 'nope') });
    assert.deepEqual(await open({ editor: 'vscode' }), [409, 'WORKTREE_MISSING']);
    store.updateTask(task.id, { worktreePath: os.homedir() });
    assert.deepEqual(await open({ editor: 'vscode' }), [400, 'WORKTREE_SAFETY']);

    const wt = await createTaskWorktree(repo, task.id, 'main');
    store.updateTask(task.id, { worktreePath: wt.worktreePath });
    assert.deepEqual(await open({ editor: 'zed' }), [400, 'EDITOR_UNAVAILABLE']);
    assert.deepEqual(await open({ editor: '/bin/sh' }), [400, 'EDITOR_UNAVAILABLE']);
    assert.deepEqual(await open({ editor: 'vscode', path: '/' }), [400, 'INVALID_INPUT']);
    assert.deepEqual(await open({}), [400, 'INVALID_INPUT']);
    assert.equal((await open({ editor: 'vscode' }, 'nope'))[0], 404);
    assert.deepEqual(opened, []);
    assert.deepEqual(await open({ editor: 'vscode' }), [200, undefined]);
    assert.deepEqual(opened, [['vscode', wt.worktreePath]]);
    failure = 'VS Code did not open: x';
    assert.deepEqual(await open({ editor: 'vscode' }), [502, 'EDITOR_FAILED']);
  } finally {
    await instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
