import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { createTaskWorktree, execBin, initRepo } from '#git';
import { DefaultRuntimeRegistry, type RuntimeRegistry } from '#runtime';
import type { BlueprintDoc, BlueprintKind, Task } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

// What is on disk: a file is only written over when SQLite has its text, and one document has one physical file.

interface Answer {
  status: number;
  code?: string;
  error?: string;
  doc: BlueprintDoc;
  docs: BlueprintDoc[];
  task: Task;
  pendingFiles: number;
}

const HEADER = /^<!--\n {2}Assembly Line Blueprint · /;

function setup(t: { after: (fn: () => unknown) => void }, runtime?: RuntimeRegistry) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'al-bpdisk-')));
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const instance = createApp({ dbPath: ':memory:', runtime });
  t.after(async () => {
    mock.restoreAll();
    await instance.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { app, store, db } = instance;
  const project = store.createProject({ name: 'D', repoPath: repo, settings: { defaultBranch: 'main' } });
  const post = async (url: string, body: object = {}): Promise<Answer> => {
    const res = await app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...((await res.json()) as Omit<Answer, 'status'>) };
  };
  const file = (rel: string) => path.join(repo, '.assembly-line', rel);
  return {
    ...instance,
    dir,
    repo,
    project,
    post,
    file,
    read: (rel: string) => fs.readFileSync(file(rel), 'utf8'),
    put: (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
      fs.writeFileSync(file(rel), text);
    },
    save: (kind: BlueprintKind, slug: string, content: string, over: object = {}) => post(`/api/projects/${project.id}/blueprint`, { kind, slug, title: `${kind} ${slug}`, content, ...over }),
    approve: (doc: BlueprintDoc) => post(`/api/blueprint/${doc.id}/approve`, { version: doc.version }),
    importRepo: () => post(`/api/projects/${project.id}/blueprint/import`),
    retry: () => post(`/api/projects/${project.id}/blueprint/write-files`),
    queued: () => store.listQueuedBlueprintFiles(project.id).map((r) => r.docId),
    /** Everything a refused change must leave alone, the repo included. */
    snapshot: () => JSON.stringify([store.listBlueprintDocs(project.id), store.listQueuedBlueprintFiles(project.id), (fs.readdirSync(repo, { recursive: true }) as string[]).sort()]),
  };
}

function refused(answer: Answer, code: string, ...says: string[]): void {
  assert.deepEqual([answer.status, answer.code], [code === 'BLUEPRINT_PATH_ESCAPE' ? 400 : 409, code], answer.error ?? `answered ${answer.status}`);
  for (const text of says) assert.ok(answer.error!.includes(text), answer.error);
}

// ---- The text on disk ----------------------------------------------------------

test('a file that was changed in the repo is not written over: the approval is refused whole', async (t) => {
  const { save, approve, importRepo, store, file, read, put, queued, snapshot } = setup(t);
  const { doc } = await save('spec', 'pay', '# v1', { approve: true });
  const edited = `${read('spec/pay.md')}\nEdited in git.\n`;
  put('spec/pay.md', edited);
  const { doc: draft } = await save('spec', 'pay', '# v2', { baseVersion: 1 });
  const before = snapshot();
  const says = '.assembly-line/spec/pay.md was changed in the repo. Sync it first.';
  refused(await approve(draft), 'BLUEPRINT_FILE_CHANGED', says);
  refused(await save('spec', 'pay', '# v3', { baseVersion: 2, approve: true }), 'BLUEPRINT_FILE_CHANGED', says);
  assert.equal(snapshot(), before);
  assert.equal(read('spec/pay.md'), edited);
  assert.deepEqual(queued(), []);
  assert.deepEqual(fs.readdirSync(file('spec')), ['pay.md'], 'no temporary files');

  // The kinds that are approved by saving.
  await save('memory', 'memory', '# Memory');
  put('memory.md', '# Memory\n- mine\n');
  refused(await save('memory', 'memory', '# Memory two', { baseVersion: 1 }), 'BLUEPRINT_FILE_CHANGED', 'memory.md');
  assert.equal(store.getBlueprintDocBySlug(doc.projectId, 'memory', 'memory')!.version, 1);

  // Imported, its text is known.
  assert.equal((await importRepo()).status, 200);
  const imported = store.getBlueprintDoc(doc.id)!;
  assert.match(imported.content, /^# v1\n+Edited in git\.$/);
  assert.equal((await save('spec', 'pay', '# v4', { baseVersion: imported.version, approve: true })).status, 201);
  assert.match(read('spec/pay.md'), HEADER);
  assert.match(read('spec/pay.md'), /# v4/);
});

test('a plan is not approved over a file that was changed in the repo, and nothing of it stays', async (t) => {
  const { studio, store, project, put, read, snapshot, post } = setup(t);
  const initiative = studio.createInitiative({ projectId: project.id, title: 'Export', intent: 'x' });
  await studio.draftScope(initiative.id);
  await studio.draftArchitecture(initiative.id);
  put('spec/export.md', '# Someone else’s\n');
  const before = snapshot();
  const approve = () => post(`/api/initiatives/${initiative.id}/approve`, { planRevision: store.getInitiative(initiative.id)!.planRevision });
  refused(await approve(), 'BLUEPRINT_FILE_CHANGED', 'spec/export.md');
  assert.equal(snapshot(), before);
  assert.equal(store.getInitiative(initiative.id)!.phase, 'architecture');
  assert.equal(store.listTasks(project.id).length, 0);
  assert.equal(read('spec/export.md'), '# Someone else’s\n');
  fs.unlinkSync(path.join(project.repoPath, '.assembly-line/spec/export.md'));
  assert.equal((await approve()).status, 200);
});

test('any text SQLite has is written over without asking', async (t) => {
  const { save, read, put, file } = setup(t);
  const say = async (version: number, content: string) => (await save('spec', 'pay', content, { baseVersion: version, approve: true })).status;
  await save('spec', 'pay', '# One\n\ntext', { approve: true });
  const committed = read('spec/pay.md');
  assert.equal(await say(1, '# Two'), 201);
  put('spec/pay.md', committed);
  assert.equal(await say(2, '# Three'), 201, 'an older committed version is on disk');
  put('spec/pay.md', committed.replaceAll('\n', '\r\n'));
  assert.equal(await say(3, '# Four'), 201, 'checked out with other line endings');
  put('spec/pay.md', '\n\n# Two   \n\n');
  assert.equal(await say(4, '# Five'), 201, 'without our header, and other space around it');
  put('spec/pay.md', '# Six');
  assert.equal(await say(5, '# Six'), 201, 'the text being written');
  fs.unlinkSync(file('spec/pay.md'));
  assert.equal(await say(6, '# Seven'), 201, 'nothing');
});

test('only the header this program wrote is taken off a file', async (t) => {
  const { save, importRepo, store, project, read, put } = setup(t);
  const { doc } = await save('spec', 'pay', '# Pay', { approve: true });
  // A comment of the owner's is text: before ours, after ours, or anywhere else.
  for (const [i, text] of ['<!-- owner: billing -->\n# Pay', '# Pay\n\n<!-- todo -->\ntext', '<!--\nAssembly Line is great\n-->\n# Pay'].entries()) {
    put('spec/pay.md', `${text}\n`);
    refused(await save('spec', 'pay', '# Over', { baseVersion: store.getBlueprintDoc(doc.id)!.version, approve: true }), 'BLUEPRINT_FILE_CHANGED');
    await importRepo();
    assert.equal(store.getBlueprintDoc(doc.id)!.content, text, String(i));
  }
  // Below our header too.
  await save('spec', 'pay', '<!-- mine -->\n# Pay', { baseVersion: store.getBlueprintDoc(doc.id)!.version, approve: true });
  assert.match(read('spec/pay.md'), HEADER);
  await importRepo();
  assert.equal(store.getBlueprintDoc(doc.id)!.content, '<!-- mine -->\n# Pay');
  assert.equal(store.listBlueprintDocs(project.id).length, 1);
});

test('a queued file that was changed in the repo: Retry leaves it, Import brings its text in as a version nobody approved', async (t) => {
  const { save, approve, importRepo, retry, queued, store, repo, read, put } = setup(t);
  const { doc } = await save('spec', 'pay', '# v1', { approve: true });
  const other = (await save('design', 'flows', '# F1', { approve: true })).doc;
  fs.renameSync(repo, `${repo}-away`);
  await save('spec', 'pay', '# v2', { baseVersion: 1, approve: true });
  await save('spec', 'pay', '# v3 draft', { baseVersion: 2 });
  fs.renameSync(`${repo}-away`, repo);
  const edited = read('spec/pay.md').replace('# v1', '# Edited in git');
  put('spec/pay.md', edited);
  put('design/flows.md', '# F from git\n');
  refused(await retry(), 'BLUEPRINT_FILES_PENDING', '.assembly-line/spec/pay.md was changed in the repo. Sync it first.');
  assert.equal(read('spec/pay.md'), edited);
  assert.deepEqual(queued(), [doc.id]);

  const imported = await importRepo();
  assert.equal(imported.status, 200, imported.error);
  const now = store.getBlueprintDoc(doc.id)!;
  assert.deepEqual([now.version, now.approvedVersion, now.content, now.updatedBy, now.title], [4, 2, '# Edited in git', 'system', 'spec pay']);
  assert.equal(store.listBlueprintVersions(doc.id)[0]!.summary, 'Imported from repository');
  assert.match(read('spec/pay.md'), /# v2\n$/, 'what is approved is written');
  assert.deepEqual(queued(), []);
  // Every other document as always.
  const flows = store.getBlueprintDoc(other.id)!;
  assert.deepEqual([flows.version, flows.approvedVersion, flows.content], [2, 2, '# F from git']);
  // It is a version like any other: it can be approved.
  assert.equal((await approve(now)).doc.approvedVersion, 4);
  assert.match(read('spec/pay.md'), /# Edited in git\n$/);
});

test('an Import that cannot keep the text of a changed file imports nothing and writes nothing', async (t) => {
  const { save, importRepo, queued, store, project, repo, read, put, snapshot } = setup(t);
  await save('memory', 'memory', '# M1');
  fs.renameSync(repo, `${repo}-away`);
  await save('memory', 'memory', '# M2', { baseVersion: 1 });
  fs.renameSync(`${repo}-away`, repo);
  const huge = `# ${'x'.repeat(20_000)}`;
  put('memory.md', huge);
  put('spec/new.md', '# New\n');
  const before = snapshot();
  const answer = await importRepo();
  assert.deepEqual([answer.status, answer.code], [400, 'MEMORY_CAP_EXCEEDED'], answer.error);
  assert.equal(snapshot(), before);
  assert.equal(read('memory.md'), huge);
  assert.equal(queued().length, 1);
  assert.equal(store.listBlueprintDocs(project.id).length, 1);
});

test('an Import of several changed files brings in all of them or none, and says which of them stopped it', async (t) => {
  const { save, importRepo, queued, store, repo, read, put, snapshot } = setup(t);
  const map = (await save('map', 'map', '# Map')).doc;
  await save('memory', 'memory', '# M1');
  fs.renameSync(repo, `${repo}-away`);
  await save('map', 'map', '# Map 2', { baseVersion: 1 });
  await save('memory', 'memory', '# M2', { baseVersion: 1 });
  fs.renameSync(`${repo}-away`, repo);
  const edited = read('map.md').replace('# Map', '# Map by hand');
  put('map.md', edited);
  put('memory.md', `# ${'x'.repeat(20_000)}`);
  const before = snapshot();
  assert.equal((await importRepo()).code, 'MEMORY_CAP_EXCEEDED');
  assert.equal(snapshot(), before, 'the map neither');
  assert.equal(read('map.md'), edited);
  // Without what stopped it, all of it comes in.
  put('memory.md', '# M by hand\n');
  assert.equal((await importRepo()).status, 200);
  assert.deepEqual(queued(), []);
  const now = store.getBlueprintDoc(map.id)!;
  assert.deepEqual([now.version, now.approvedVersion, now.content], [3, 2, '# Map by hand']);
  assert.match(read('map.md'), /# Map 2\n$/);
  assert.match(read('memory.md'), /# M2\n$/);
});

test('while an agent writes a plan, the changed text of its spec is not brought in', async (t) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const fake = new DefaultRuntimeRegistry();
  let hold = false;
  const runtime: RuntimeRegistry = {
    detectProviders: () => fake.detectProviders(),
    tierOf: (p) => fake.tierOf(p),
    familyOf: (p) => fake.familyOf(p),
    runTurn: async (req) => {
      if (hold) await gate;
      return fake.runTurn(req);
    },
  };
  const { studio, store, project, repo, put, approve, importRepo, queued } = setup(t, runtime);
  const initiative = studio.createInitiative({ projectId: project.id, title: 'Export', intent: 'x' });
  await studio.draftScope(initiative.id);
  await studio.draftArchitecture(initiative.id);
  const spec = store.listBlueprintDocs(project.id, 'spec')[0]!;
  fs.renameSync(repo, `${repo}-away`);
  assert.equal((await approve(spec)).status, 200);
  fs.renameSync(`${repo}-away`, repo);
  put(`spec/${spec.slug}.md`, '# Changed\n');
  hold = true;
  const redraft = studio.draftArchitecture(initiative.id);
  refused(await importRepo(), 'PLAN_BUSY');
  assert.deepEqual([queued(), store.getBlueprintDoc(spec.id)!.version], [[spec.id], spec.version]);
  release();
  await redraft;
  assert.equal((await importRepo()).status, 200);
  assert.equal(store.getBlueprintDoc(spec.id)!.content, '# Changed');
});

test('an edit between staging a file and putting it in place is not written over: its row stays', async (t) => {
  const { save, approve, importRepo, queued, store, file, read } = setup(t);
  const { doc } = await save('spec', 'pay', '# v1', { approve: true });
  const { doc: draft } = await save('spec', 'pay', '# v2', { baseVersion: 1 });
  const write = fs.writeFileSync.bind(fs) as typeof fs.writeFileSync;
  mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    write(...args);
    // Right after it was staged.
    if (String(args[0]).includes('.tmp-')) write(file('spec/pay.md'), '# Edited just now\n');
  });
  mock.method(console, 'error', () => {});
  const approved = await approve(draft);
  mock.restoreAll();
  assert.deepEqual([approved.status, approved.doc.approvedVersion], [200, 2], 'it was approved before');
  assert.equal(read('spec/pay.md'), '# Edited just now\n');
  assert.deepEqual(queued(), [doc.id]);
  assert.deepEqual(fs.readdirSync(file('spec')), ['pay.md']);
  assert.equal((await importRepo()).status, 200);
  const now = store.getBlueprintDoc(doc.id)!;
  assert.deepEqual([now.content, now.approvedVersion], ['# Edited just now', 2]);
  assert.match(read('spec/pay.md'), /# v2/);
});

test('after a merge, the map is not written over an edit of it: the step waits, and after an Import both are in the map', async (t) => {
  const { post, importRepo, store, project, repo, file, read, put } = setup(t);
  const git = async (cwd: string, ...args: string[]) => {
    const res = await execBin('git', args, { cwd });
    assert.equal(res.code, 0, res.stderr);
    return res.stdout.trim();
  };
  await initRepo(repo, 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com']] as const) await git(repo, 'config', k, v);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  await post(`/api/projects/${project.id}/blueprint`, { kind: 'map', slug: 'map', title: 'Map', content: '# Map' });
  await git(repo, 'add', '-A');
  await git(repo, 'commit', '-q', '-m', 'init');
  const { id } = store.createTask({ projectId: project.id, title: 'Add a line' });
  const wt = await createTaskWorktree(repo, id, 'main');
  fs.writeFileSync(path.join(wt.worktreePath, 'a.txt'), 'one\ntwo\n');
  await git(wt.worktreePath, 'commit', '-q', '-am', 'work');
  const headSha = await git(wt.worktreePath, 'rev-parse', 'HEAD');
  store.updateTask(id, {
    status: 'pr_open', branch: wt.branch, worktreePath: wt.worktreePath, headSha, baseSha: wt.baseSha,
    diffmap: { summary: 'Adds a line.', goals: [], nonGoals: [], mermaidDiagram: 'graph TD', generatedAt: '2026-11-30T00:00:00.000Z', nodes: [{ id: 'n', title: 'A line', kind: 'module', summary: 'More.', files: [{ path: 'a.txt', reason: 'here' }] }] },
  });
  const edited = read('map.md').replace('# Map', '# Map\n\nWritten by hand.');
  put('map.md', edited);

  const merged = await post(`/api/tasks/${id}/merge`, { headSha });
  assert.deepEqual([merged.status, merged.task.status], [200, 'merged'], merged.error);
  const steps = () => store.getTask(id)!.mergeSteps;
  assert.deepEqual(steps().map((s) => s.kind), ['map']);
  assert.match(steps()[0]!.error!, /map\.md was changed in the repo\. Sync it first\./);
  assert.equal(read('map.md'), edited);
  assert.equal(store.getBlueprintDocBySlug(project.id, 'map', 'map')!.version, 1);
  assert.equal((await importRepo()).status, 200);
  assert.deepEqual((await post(`/api/tasks/${id}/merge-steps/map/retry`)).task.mergeSteps, []);
  const map = store.getBlueprintDocBySlug(project.id, 'map', 'map')!;
  for (const text of [map.content, read('map.md')]) assert.ok(text.includes('Written by hand.') && text.includes('### Add a line'), text);
  assert.equal(map.approvedVersion, map.version);
  assert.deepEqual(fs.readdirSync(file('.')), ['map.md']);
});

// ---- One document per physical file ----------------------------------------------

test('no directory or file below the Blueprint root may be a link: nothing is written or read through one', async (t) => {
  const { save, approve, importRepo, retry, queued, store, project, file, read, repo, snapshot } = setup(t);
  const { doc: spec } = await save('spec', 'a', '# Spec', { approve: true });
  const { doc: design } = await save('design', 'a', '# Design');
  // Two kinds in one directory: both documents would be one file.
  fs.symlinkSync('spec', file('design'));
  const before = snapshot();
  refused(await approve(design), 'BLUEPRINT_PATH_ESCAPE', '.assembly-line/design', 'symbolic link');
  refused(await importRepo(), 'BLUEPRINT_PATH_ESCAPE', '.assembly-line/design');
  assert.equal(snapshot(), before);
  assert.match(read('spec/a.md'), /# Spec/);
  assert.equal(store.getBlueprintDoc(spec.id)!.content, '# Spec');

  // A queued row.
  fs.unlinkSync(file('design'));
  fs.renameSync(repo, `${repo}-away`);
  assert.equal((await approve(design)).status, 200);
  fs.renameSync(`${repo}-away`, repo);
  fs.symlinkSync('spec', file('design'));
  refused(await retry(), 'BLUEPRINT_FILES_PENDING', '.assembly-line/design', 'symbolic link');
  assert.equal((await importRepo()).code, 'BLUEPRINT_PATH_ESCAPE');
  assert.deepEqual(queued(), [design.id]);
  assert.match(read('spec/a.md'), /# Spec/);
  fs.unlinkSync(file('design'));
  assert.equal((await retry()).status, 200);
  assert.match(read('design/a.md'), /# Design/);

  // A file, inside the root or not, there or not.
  for (const to of ['a.md', '../design/a.md', 'nowhere.md']) {
    fs.symlinkSync(to, file('spec/link.md'));
    const same = snapshot();
    refused(await importRepo(), 'BLUEPRINT_PATH_ESCAPE', '.assembly-line/spec/link.md');
    refused(await save('spec', 'link', '# Over', { approve: true }), 'BLUEPRINT_PATH_ESCAPE', '.assembly-line/spec/link.md');
    assert.equal(snapshot(), same, to);
    fs.unlinkSync(file('spec/link.md'));
  }
  fs.symlinkSync('spec/a.md', file('memory.md'));
  refused(await importRepo(), 'BLUEPRINT_PATH_ESCAPE', '.assembly-line/memory.md');
  refused(await save('memory', 'memory', '# M'), 'BLUEPRINT_PATH_ESCAPE', '.assembly-line/memory.md');
  fs.unlinkSync(file('memory.md'));
  assert.equal((await importRepo()).status, 200);
  assert.equal(store.listBlueprintDocs(project.id).length, 2);
});

test('a directory swapped for a link between staging and putting in place is not written into', async (t) => {
  const { save, approve, queued, file, read } = setup(t);
  await save('spec', 'a', '# Spec', { approve: true });
  const { doc } = await save('design', 'a', '# Design', { approve: true });
  const { doc: draft } = await save('design', 'a', '# Design two', { baseVersion: 1 });
  const write = fs.writeFileSync.bind(fs) as typeof fs.writeFileSync;
  mock.method(fs, 'writeFileSync', (...args: Parameters<typeof fs.writeFileSync>) => {
    write(...args);
    if (!String(args[0]).includes('.tmp-')) return;
    fs.renameSync(file('design'), file('moved'));
    fs.symlinkSync('spec', file('design'));
  });
  mock.method(console, 'error', () => {});
  assert.equal((await approve(draft)).status, 200);
  mock.restoreAll();
  assert.match(read('spec/a.md'), /# Spec/);
  assert.deepEqual(queued(), [doc.id]);
});

test('stale temporary files are not looked for through a link', async (t) => {
  const { importRepo, file, put, repo } = setup(t);
  put('spec/a.md', '# A\n');
  fs.mkdirSync(path.join(repo, 'notes'));
  const mine = path.join(repo, 'notes', 'x.md.tmp-1-1');
  fs.writeFileSync(mine, 'mine');
  fs.symlinkSync('../notes', file('tech'));
  refused(await importRepo(), 'BLUEPRINT_PATH_ESCAPE', '.assembly-line/tech');
  assert.equal(fs.readFileSync(mine, 'utf8'), 'mine');
});

test('the Blueprint directory itself may be a link inside the repo, and two kinds never share a directory', async (t) => {
  const { save, approve, importRepo, repo, read, snapshot } = setup(t);
  fs.mkdirSync(path.join(repo, 'docs'));
  fs.symlinkSync('docs', path.join(repo, '.assembly-line'));
  const { doc } = await save('spec', 'a', '# Spec', { approve: true });
  assert.equal(doc.approvedVersion, 1);
  assert.match(fs.readFileSync(path.join(repo, 'docs/spec/a.md'), 'utf8'), /# Spec/);
  assert.equal((await importRepo()).status, 200);
  await save('design', 'a', '# Design', { approve: true });
  const { doc: draft } = await save('design', 'a', '# Design two', { baseVersion: 1 });

  // The same directory in some other way (a mount): told by device and inode.
  const before = snapshot();
  const lstat = fs.lstatSync.bind(fs) as (p: fs.PathLike, o?: object) => fs.Stats;
  mock.method(fs, 'lstatSync', (p: fs.PathLike, o?: object) => lstat(String(p).endsWith(`${path.sep}design`) ? String(p).replace(/design$/, 'spec') : p, o));
  refused(await approve(draft), 'BLUEPRINT_PATH_ESCAPE', 'design', 'spec', 'the same directory');
  refused(await importRepo(), 'BLUEPRINT_PATH_ESCAPE', 'the same directory');
  mock.restoreAll();
  assert.equal(snapshot(), before);
  assert.match(read('design/a.md'), /# Design\n/);
  assert.equal((await approve(draft)).status, 200);
});
