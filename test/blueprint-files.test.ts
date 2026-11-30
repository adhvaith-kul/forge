import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BlueprintWriter } from '#blueprint';
import { BuildOrchestrator } from '#build';
import { ContextEngine } from '#context';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeRegistry, type RuntimeTurnRequest } from '#runtime';
import type { BlueprintDoc, ServerEvent } from '#shared';
import { openDatabase, Store, type Db } from '#store';
import { StudioService } from '#studio';
import { createApp } from '../apps/server/src/app.ts';

const CRASH = fileURLToPath(new URL('./fixtures/approve-and-die.ts', import.meta.url));
const json = (method: string, body?: unknown) => ({ method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Every file under `dir`, relative to it. */
function filesIn(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true, withFileTypes: true }) as fs.Dirent[])
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)))
    .sort();
}

const waitingRows = (db: Db) => (db.prepare('SELECT doc_id FROM blueprint_file_outbox').all() as Array<{ doc_id: string }>).map((r) => r.doc_id);

/** A project whose initiative is ready to approve: a spec draft, and a design doc with v1 approved and v2 drafted. */
async function readyToApprove() {
  const root = tmp('al-bpfiles-');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  const dbPath = path.join(root, 'al.sqlite');
  const db = openDatabase(dbPath);
  const store = new Store(db);
  const studio = new StudioService({ store, runtime: new DefaultRuntimeRegistry(), context: new ContextEngine(store) });
  const project = store.createProject({ name: 'Crash', repoPath: repo });
  const initiative = studio.createInitiative({ projectId: project.id, title: 'Funnel', intent: 'x' });
  await studio.draftScope(initiative.id);
  await studio.draftArchitecture(initiative.id);
  const doc = { projectId: project.id, initiativeId: initiative.id, kind: 'design' as const, slug: 'flows', title: 'Flows' };
  studio.saveBlueprintDoc({ ...doc, content: '# Flows v1', approve: true });
  studio.saveBlueprintDoc({ ...doc, content: '# Flows v2' });
  db.close();
  return {
    dbPath,
    projectId: project.id,
    initiativeId: initiative.id,
    blueprintDir: path.join(repo, '.assembly-line'),
    cleanup: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

for (const step of ['before-commit', 'after-commit', 'after-rename'] as const) {
  test(`Blueprint files: killed ${step} of an approval, the files and SQLite agree after a restart`, async () => {
    const { dbPath, projectId, initiativeId, blueprintDir, cleanup } = await readyToApprove();
    try {
      const child = spawnSync(process.execPath, [CRASH, dbPath, initiativeId, step], { encoding: 'utf8' });
      assert.equal(child.signal, 'SIGKILL', child.stderr);

      const { app, db, store, dispose } = createApp({ dbPath });
      const design = store.listBlueprintDocs(projectId, 'design')[0]!;
      const spec = store.listBlueprintDocs(projectId, 'spec')[0]!;
      const read = (...p: string[]) => fs.readFileSync(path.join(blueprintDir, ...p), 'utf8');
      const approved = step !== 'before-commit';

      assert.equal(store.getInitiative(initiativeId)!.phase, approved ? 'build' : 'architecture');
      assert.equal(store.listTasks(projectId).length > 0, approved);
      assert.equal(design.approvedVersion, approved ? 2 : 1);
      assert.equal(spec.approvedVersion, approved ? spec.version : null);
      assert.deepEqual(filesIn(blueprintDir), approved ? ['design/flows.md', `spec/${spec.slug}.md`] : ['design/flows.md'], 'and no temporary files');
      assert.match(read('design', 'flows.md'), approved ? /Flows v2/ : /Flows v1/);
      if (approved) assert.ok(read('spec', `${spec.slug}.md`).includes(spec.content.trim()));
      assert.deepEqual(waitingRows(db), []);

      // Importing brings in what was approved, never what was not.
      assert.equal((await app.request(`/api/projects/${projectId}/blueprint/import`, json('POST'))).status, 200);
      assert.equal(store.getApprovedBlueprintContent(design.id)!.content, approved ? '# Flows v2' : '# Flows v1');
      assert.equal(store.getApprovedBlueprintContent(spec.id)?.content, approved ? spec.content.trim() : undefined);
      await dispose();
      db.close();
    } finally {
      cleanup();
    }
  });
}

test('Blueprint files: a file that cannot be written at the start stays outstanding, and the server starts', async () => {
  const { dbPath, projectId, initiativeId, blueprintDir, cleanup } = await readyToApprove();
  const logged = mock.method(console, 'error', () => {});
  try {
    assert.equal(spawnSync(process.execPath, [CRASH, dbPath, initiativeId, 'after-commit']).signal, 'SIGKILL');
    const design = path.join(blueprintDir, 'design', 'flows.md');
    fs.rmSync(design);
    fs.mkdirSync(design);
    const first = createApp({ dbPath });
    assert.equal(waitingRows(first.db).length, 1);
    assert.match(String(logged.mock.calls[0]!.arguments[0]), /design\/flows\.md/);
    const refused = await first.app.request(`/api/projects/${projectId}/blueprint/import`, json('POST'));
    assert.deepEqual([refused.status, ((await refused.json()) as { code: string }).code], [409, 'BLUEPRINT_FILES_PENDING']);
    await first.dispose();
    first.db.close();

    fs.rmdirSync(design);
    const second = createApp({ dbPath });
    assert.deepEqual(waitingRows(second.db), []);
    assert.match(fs.readFileSync(design, 'utf8'), /Flows v2/);
    await second.dispose();
    second.db.close();
  } finally {
    logged.mock.restore();
    cleanup();
  }
});

/** An app over an in-memory database and a real (empty) repo directory. */
function setup(events: string[] = []) {
  const repo = tmp('al-bpapp-');
  const instance = createApp({ dbPath: ':memory:' });
  const project = instance.store.createProject({ name: 'P', repoPath: repo });
  const file = (...p: string[]) => path.join(repo, '.assembly-line', ...p);
  const save = (kind: BlueprintDoc['kind'], slug: string, content: string, approve = true) =>
    instance.app.request(
      `/api/projects/${project.id}/blueprint`,
      json('POST', { kind, slug, title: slug, content, approve, baseVersion: instance.store.getBlueprintDocBySlug(project.id, kind, slug)?.version }),
    );
  return { ...instance, repo, project, file, save, events, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

test('Blueprint files: a rename that fails after the commit keeps its row, is logged, and the call succeeds', async () => {
  const { app, db, store, project, file, save, cleanup } = setup();
  const logged = mock.method(console, 'error', () => {});
  try {
    await save('design', 'flows', '# one');
    const rename = mock.method(fs, 'renameSync', () => {
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    });
    const res = await save('design', 'flows', '# two');
    rename.mock.restore();
    assert.equal(res.status, 201);
    const { doc } = (await res.json()) as { doc: BlueprintDoc };
    assert.equal(doc.approvedVersion, 2);
    assert.deepEqual(waitingRows(db), [doc.id]);
    assert.match(fs.readFileSync(file('design', 'flows.md'), 'utf8'), /# one/);
    assert.deepEqual(filesIn(file()), ['design/flows.md']);
    assert.equal(logged.mock.callCount(), 1);
    assert.match(String(logged.mock.calls[0]!.arguments[0]), /design\/flows\.md.*EBUSY/);

    // Import writes it first, so it imports the approved text and not the old file.
    assert.equal((await app.request(`/api/projects/${project.id}/blueprint/import`, json('POST'))).status, 200);
    assert.deepEqual(waitingRows(db), []);
    assert.match(fs.readFileSync(file('design', 'flows.md'), 'utf8'), /# two/);
    assert.equal(store.getApprovedBlueprintContent(doc.id)!.content, '# two');
  } finally {
    logged.mock.restore();
    cleanup();
  }
});

test('Blueprint files: Import is refused while an approved file cannot be written, and imports nothing', async () => {
  const { app, db, store, project, file, save, cleanup } = setup();
  const logged = mock.method(console, 'error', () => {});
  try {
    const { doc } = (await (await save('design', 'flows', '# one')).json()) as { doc: BlueprintDoc };
    const rename = mock.method(fs, 'renameSync', () => {
      throw new Error('EBUSY');
    });
    await save('design', 'flows', '# two');
    rename.mock.restore();
    // Its place is taken by a directory meanwhile.
    fs.rmSync(file('design', 'flows.md'));
    fs.mkdirSync(file('design', 'flows.md', 'x'), { recursive: true });
    fs.mkdirSync(file('spec'), { recursive: true });
    fs.writeFileSync(file('spec', 'other.md'), '# Other');

    const res = await app.request(`/api/projects/${project.id}/blueprint/import`, json('POST'));
    assert.equal(res.status, 409);
    const body = (await res.json()) as { code: string; error: string };
    assert.equal(body.code, 'BLUEPRINT_FILES_PENDING');
    assert.match(body.error, /\.assembly-line\/design\/flows\.md/);
    assert.deepEqual(store.listBlueprintDocs(project.id).map((d) => d.id), [doc.id]);
    assert.equal(store.getBlueprintDoc(doc.id)!.version, 2);
    assert.deepEqual(waitingRows(db), [doc.id]);

    fs.rmSync(file('design', 'flows.md'), { recursive: true });
    assert.equal((await app.request(`/api/projects/${project.id}/blueprint/import`, json('POST'))).status, 200);
    assert.deepEqual(waitingRows(db), []);
    assert.equal(store.listBlueprintDocs(project.id).length, 2);
    assert.equal(store.getApprovedBlueprintContent(doc.id)!.content, '# two');
  } finally {
    logged.mock.restore();
    cleanup();
  }
});

test('Blueprint files: stale temporary files go at the start and before an Import; nothing else does', async () => {
  const { app, project, file, save, cleanup } = setup();
  try {
    await save('design', 'flows', '# one');
    const stale = [file('design', 'flows.md.tmp-4242'), file('design', 'flows.md.tmp-4242-7'), file('memory.md.tmp-1-1')];
    const mine = [file('design', 'notes.tmp-1'), file('design', 'flows.md.tmp-x'), file('design', 'flows.md.bak')];
    for (const f of [...stale, ...mine]) fs.writeFileSync(f, 'x');
    await app.request(`/api/projects/${project.id}/blueprint/import`, json('POST'));
    assert.deepEqual(stale.filter((f) => fs.existsSync(f)), []);
    assert.deepEqual(mine.filter((f) => !fs.existsSync(f)), []);
  } finally {
    cleanup();
  }
});

test('Blueprint files: events go out only once the change is committed, and the last save of a doc in a unit wins', async () => {
  const { BlueprintWriter } = await import('#blueprint');
  const repo = tmp('al-bpunit-');
  try {
    const db = openDatabase(':memory:');
    const store = new Store(db);
    const project = store.createProject({ name: 'U', repoPath: repo });
    const seen: Array<[string, boolean]> = [];
    const writer = new BlueprintWriter({ store, onUpdated: (_p, id) => seen.push([id, db.isTransaction]) });
    const input = { projectId: project.id, kind: 'design' as const, slug: 'd', title: 'D', authorId: 'human:t', approve: true };
    const doc = writer.unit(() => {
      writer.save({ ...input, content: '# one' });
      assert.throws(
        () =>
          writer.unit(() => {
            writer.save({ ...input, content: '# never' });
            writer.save({ ...input, slug: 'e', content: '# never' });
            throw new Error('inner');
          }),
        /inner/,
      );
      assert.deepEqual(seen, []);
      return writer.save({ ...input, content: '# two' });
    });
    assert.deepEqual(seen, [[doc.id, false], [doc.id, false]]);
    assert.deepEqual(filesIn(path.join(repo, '.assembly-line')), ['design/d.md']);
    assert.match(fs.readFileSync(path.join(repo, '.assembly-line', 'design', 'd.md'), 'utf8'), /# two/);
    assert.equal(doc.version, 2);
    assert.equal(store.listBlueprintDocs(project.id).length, 1);
    assert.deepEqual(waitingRows(db), []);
    // Files move after the unit commits, so a unit cannot be part of a transaction it does not control.
    assert.throws(() => store.transaction(() => writer.unit(() => 1)), /BLUEPRINT_UNIT_NESTED/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// One writer: the orchestrator's writes are atomic with the Inbox item they belong to
// ---------------------------------------------------------------------------

function inboxSetup() {
  const repo = tmp('al-bpinbox-');
  const db = openDatabase(':memory:');
  const store = new Store(db);
  const runtime = new DefaultRuntimeRegistry();
  const context = new ContextEngine(store);
  const build = new BuildOrchestrator({ store, runtime, context });
  const studio = new StudioService({ store, runtime, context });
  const project = store.createProject({ name: 'I', repoPath: repo });
  const file = (...p: string[]) => path.join(repo, '.assembly-line', ...p);
  studio.saveBlueprintDoc({ projectId: project.id, kind: 'memory', slug: 'memory', title: 'Memory', content: '# Memory' });
  const item = (payload: { type: 'memory_proposal'; convention: string; rationale: string } | null) =>
    store.createInboxItem({
      projectId: project.id,
      kind: 'decision',
      title: 'Choose',
      body: 'x',
      entityType: 'initiative',
      entityId: 'i',
      options: [{ id: 'add_memory', label: 'Add', consequence: 'c' }, { id: 'other', label: 'Other', consequence: 'c' }],
      payload,
      requestedBy: 'agent:x',
    });
  return { repo, db, store, build, project, file, item, cleanup: () => fs.rmSync(repo, { recursive: true, force: true }) };
}

test('Resolving a decision and logging it happen together or not at all', async () => {
  const { store, db, build, project, file, item, cleanup } = inboxSetup();
  try {
    const decision = item(null);
    fs.mkdirSync(file('decisions.md'));
    await assert.rejects(build.resolveInbox(decision.id, { chosenOption: 'other' }), /not a regular file/);
    assert.equal(store.getInboxItem(decision.id)!.status, 'open');
    assert.equal(store.getBlueprintDocBySlug(project.id, 'decisions', 'decisions'), undefined);
    fs.rmdirSync(file('decisions.md'));
    await build.resolveInbox(decision.id, { chosenOption: 'other' });
    assert.equal(store.getInboxItem(decision.id)!.status, 'resolved');
    assert.match(fs.readFileSync(file('decisions.md'), 'utf8'), /Choose/);
    assert.deepEqual(waitingRows(db), []);
  } finally {
    cleanup();
  }
});

test('Accepting a memory proposal, logging the decision and resolving its item happen together or not at all', async () => {
  const { store, db, build, project, file, item, cleanup } = inboxSetup();
  try {
    const proposal = item({ type: 'memory_proposal', convention: 'Use tabs', rationale: 'r' });
    const before = fs.readFileSync(file('memory.md'), 'utf8');
    fs.mkdirSync(file('decisions.md'));
    await assert.rejects(build.resolveInbox(proposal.id, { chosenOption: 'add_memory' }), /not a regular file/);
    assert.equal(store.getInboxItem(proposal.id)!.status, 'open');
    assert.ok(!store.getApprovedBlueprintDocBySlug(project.id, 'memory', 'memory')!.content.includes('Use tabs'));
    assert.equal(fs.readFileSync(file('memory.md'), 'utf8'), before);
    assert.deepEqual(filesIn(file()), ['memory.md']);
    fs.rmdirSync(file('decisions.md'));
    await build.resolveInbox(proposal.id, { chosenOption: 'add_memory' });
    assert.match(fs.readFileSync(file('memory.md'), 'utf8'), /Use tabs/);
    assert.deepEqual(waitingRows(db), []);
  } finally {
    cleanup();
  }
});

test('The orchestrator’s Blueprint writes are announced', async () => {
  const instance = createApp({ dbPath: ':memory:' });
  const running = instance.listen(0, '127.0.0.1');
  const { default: WebSocket } = await import('ws');
  try {
    await new Promise<void>((resolve) => (running.server.listening ? resolve() : running.server.once('listening', () => resolve())));
    const base = `127.0.0.1:${(running.server.address() as { port: number }).port}`;
    const project = instance.store.createProject({ name: 'E', repoPath: '/tmp/al-bp-nonexistent' });
    const events: ServerEvent[] = [];
    const ws = new WebSocket(`ws://${base}/ws`);
    ws.on('message', (data) => events.push(JSON.parse(String(data)) as ServerEvent));
    await new Promise((resolve) => ws.once('open', resolve));
    const item = instance.store.createInboxItem({ projectId: project.id, kind: 'decision', title: 'T', body: 'b', entityType: 'initiative', entityId: 'i', options: [{ id: 'a', label: 'A', consequence: 'c' }], requestedBy: 'x' });
    await fetch(`http://${base}/api/inbox/${item.id}/resolve`, json('POST', { chosenOption: 'a' }));
    const log = instance.store.getBlueprintDocBySlug(project.id, 'decisions', 'decisions')!;
    const until = Date.now() + 3000;
    while (!events.some((e) => e.type === 'blueprint.updated' && e.docId === log.id)) {
      assert.ok(Date.now() < until, JSON.stringify(events));
      await new Promise((r) => setTimeout(r, 10));
    }
    ws.close();
  } finally {
    await running.close();
    await instance.dispose();
  }
});

// ---------------------------------------------------------------------------
// The plan lock covers the Living Spec
// ---------------------------------------------------------------------------

test('While a model call writes a plan, its spec doc cannot be saved, approved or imported from outside', async () => {
  const repo = tmp('al-bplock-');
  const fake = new FakeRuntime();
  let hold: Promise<void> | null = null;
  const real = new DefaultRuntimeRegistry();
  const runtime: RuntimeRegistry = {
    detectProviders: () => real.detectProviders(),
    tierOf: () => 'owned',
    familyOf: (p) => real.familyOf(p),
    runTurn: async (req: RuntimeTurnRequest) => {
      if (hold) await hold;
      return fake.runTurn(req);
    },
  };
  const { app, store, studio, dispose } = createApp({ dbPath: ':memory:', runtime });
  try {
    const project = store.createProject({ name: 'L', repoPath: repo });
    const initiative = studio.createInitiative({ projectId: project.id, title: 'Funnel', intent: 'x' });
    const other = studio.createInitiative({ projectId: project.id, title: 'Other', intent: 'x' });
    await studio.draftScope(initiative.id);
    await studio.draftArchitecture(initiative.id);
    const spec = store.listBlueprintDocs(project.id, 'spec')[0]!;
    studio.approveBlueprintDoc(spec.id);
    const otherSpec = studio.saveBlueprintDoc({ projectId: project.id, initiativeId: other.id, kind: 'spec', slug: 'other', title: 'Other', content: '# Other' });

    let release!: () => void;
    hold = new Promise((r) => (release = r));
    const call = studio.draftArchitecture(initiative.id);
    const save = (body: { kind: BlueprintDoc['kind']; slug: string; title: string; content: string; initiativeId?: string }) =>
      app.request(`/api/projects/${project.id}/blueprint`, json('POST', { ...body, baseVersion: store.getBlueprintDocBySlug(project.id, body.kind, body.slug)?.version }));
    const refused = async (res: Response) => {
      assert.equal(res.status, 409);
      assert.equal(((await res.json()) as { code: string }).code, 'PLAN_BUSY');
    };
    await refused(await save({ kind: 'spec', slug: spec.slug, title: spec.title, content: '# Outside' }));
    await refused(await save({ kind: 'spec', slug: 'second', title: 'Second', content: '# Outside', initiativeId: initiative.id }));
    await refused(await app.request(`/api/blueprint/${spec.id}/approve`, json('POST', {})));
    await refused(await app.request(`/api/projects/${project.id}/blueprint/import`, json('POST')));
    assert.deepEqual(store.getBlueprintDoc(spec.id), { ...spec, approvedVersion: spec.version, repoFilePath: `.assembly-line/spec/${spec.slug}.md`, updatedAt: store.getBlueprintDoc(spec.id)!.updatedAt });
    assert.equal(store.listBlueprintDocs(project.id).length, 2);

    // Everything else stays open.
    assert.equal((await save({ kind: 'design', slug: 'd', title: 'D', content: '# D', initiativeId: initiative.id })).status, 201);
    assert.equal((await save({ kind: 'spec', slug: 'other', title: 'Other', content: '# Other 2' })).status, 201);
    assert.equal((await app.request(`/api/blueprint/${otherSpec.id}/approve`, json('POST', {}))).status, 200);

    release();
    hold = null;
    await call;
    assert.ok(store.getBlueprintDoc(spec.id)!.content.includes('Build Modules'));
    assert.equal((await app.request(`/api/projects/${project.id}/blueprint/import`, json('POST'))).status, 200);
    assert.equal((await save({ kind: 'spec', slug: spec.slug, title: spec.title, content: '# Outside' })).status, 201);
  } finally {
    await dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('Blueprint files: with the repo directory missing, approvals are kept and their files wait for it', async () => {
  const root = tmp('al-bpoffline-');
  const instance = createApp({ dbPath: ':memory:' });
  const { app, store, db } = instance;
  try {
    const repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    const project = store.createProject({ name: 'Offline', repoPath: repo });
    const post = async (url: string, body?: object) => {
      const res = await app.request(`/api/projects/${project.id}/blueprint${url}`, json('POST', body));
      return { status: res.status, ...((await res.json()) as { code?: string; error?: string; doc: BlueprintDoc; pendingFiles?: number }) };
    };
    const pending = async () => ((await (await app.request(`/api/projects/${project.id}/blueprint`)).json()) as { pendingFiles: number }).pendingFiles;
    const doc = { kind: 'spec', slug: 'pay', title: 'Pay' };
    const { doc: first } = await post('', { ...doc, content: '# v1', approve: true });
    assert.equal(await pending(), 0);

    // The disk is not there: a save that approves, an approval, and a kind that is approved by saving.
    fs.renameSync(repo, `${repo}-away`);
    const { doc: saved } = await post('', { ...doc, content: '# v2', approve: true, baseVersion: 1 });
    assert.deepEqual([saved.version, saved.approvedVersion], [2, 2]);
    await post('', { kind: 'design', slug: 'flows', title: 'Flows', content: '# F' });
    const flows = store.getBlueprintDocBySlug(project.id, 'design', 'flows')!;
    const approved = await app.request(`/api/blueprint/${flows.id}/approve`, json('POST', { version: 1 }));
    assert.equal(approved.status, 200);
    await post('', { kind: 'memory', slug: 'memory', title: 'Memory', content: '# M' });
    assert.deepEqual(waitingRows(db).sort(), [first.id, flows.id, store.getBlueprintDocBySlug(project.id, 'memory', 'memory')!.id].sort());
    assert.equal(await pending(), 3);
    assert.ok(!fs.existsSync(repo), 'nothing makes the directory');

    for (const url of ['/import', '/write-files']) {
      const refused = await post(url);
      assert.deepEqual([refused.status, refused.code], [409, 'BLUEPRINT_FILES_PENDING'], url);
      assert.match(refused.error!, /does not exist/);
    }
    assert.equal(await pending(), 3);

    // It is back, with the old text: that must not come back as approved.
    fs.renameSync(`${repo}-away`, repo);
    const written = await post('/write-files');
    assert.deepEqual([written.status, written.pendingFiles], [200, 0]);
    assert.match(fs.readFileSync(path.join(repo, '.assembly-line/spec/pay.md'), 'utf8'), /# v2/);
    assert.match(fs.readFileSync(path.join(repo, '.assembly-line/design/flows.md'), 'utf8'), /# F/);
    assert.deepEqual(waitingRows(db), []);
    assert.equal((await post('/import')).status, 200);
    assert.equal(store.getBlueprintDoc(first.id)!.content, '# v2');
    assert.equal((await post('/write-files')).pendingFiles, 0, 'there may be nothing to write');
  } finally {
    await instance.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Blueprint files: approving a plan works with the repo directory missing; any other staging failure still refuses', async () => {
  const s = await readyToApprove();
  const repo = path.dirname(s.blueprintDir);
  fs.renameSync(repo, `${repo}-away`);
  const instance = createApp({ dbPath: s.dbPath });
  try {
    const { app, store, db } = instance;
    const approve = () => app.request(`/api/initiatives/${s.initiativeId}/approve`, json('POST', { planRevision: store.getInitiative(s.initiativeId)!.planRevision }));
    // Something that is there but cannot be written into is not a missing repo.
    fs.writeFileSync(repo, 'a file');
    assert.notEqual((await approve()).status, 200);
    assert.equal(store.getInitiative(s.initiativeId)!.phase, 'architecture');
    assert.deepEqual(waitingRows(db), []);
    fs.unlinkSync(repo);

    assert.equal((await approve()).status, 200);
    const rows = waitingRows(db);
    assert.equal(rows.length, 2);
    for (const id of rows) assert.equal(store.getBlueprintDoc(id)!.approvedVersion, store.getBlueprintDoc(id)!.version);
    assert.ok(store.listTasks(s.projectId).length > 0);
  } finally {
    await instance.dispose();
  }
  // Each written file is announced, so a window that says it is pending hears of it.
  const db = openDatabase(s.dbPath);
  try {
    const events: string[] = [];
    const writer = new BlueprintWriter({ store: new Store(db), onUpdated: (_p, id) => events.push(id), log: () => {} });
    writer.recover();
    assert.equal(waitingRows(db).length, 2, 'still missing at the next start');
    assert.deepEqual(events, []);
    fs.renameSync(`${repo}-away`, repo);
    writer.recover();
    assert.deepEqual(waitingRows(db), []);
    assert.equal(events.length, 2);
    assert.match(fs.readFileSync(path.join(s.blueprintDir, 'design/flows.md'), 'utf8'), /Flows v2/);
  } finally {
    db.close();
    s.cleanup();
  }
});
