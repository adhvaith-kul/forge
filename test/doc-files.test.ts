import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { BlueprintWriter } from '#blueprint';
import { DefaultRuntimeRegistry, FakeRuntime, type RuntimeRegistry } from '#runtime';
import type { BlueprintDoc, BlueprintKind } from '#shared';
import { openDatabase, Store } from '#store';
import { createApp } from '../apps/server/src/app.ts';

// One document per file of the repo, as a disk that ignores letter case has them.

interface Answer {
  status: number;
  code?: string;
  error?: string;
  doc: BlueprintDoc;
  docs: BlueprintDoc[];
}

function setup(t: { after: (fn: () => void) => void }, runtime?: RuntimeRegistry) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-docfiles-'));
  const instance = createApp({ dbPath: ':memory:', runtime });
  t.after(() => {
    void instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const { app, store } = instance;
  const project = store.createProject({ name: 'D', repoPath: repo });
  const post = async (url: string, body: object = {}): Promise<Answer> => {
    const res = await app.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: res.status, ...((await res.json()) as Omit<Answer, 'status'>) };
  };
  return {
    ...instance,
    project,
    repo,
    file: (rel: string) => path.join(repo, '.assembly-line', rel),
    save: (kind: BlueprintKind, slug: string, over: object = {}) => post(`/api/projects/${project.id}/blueprint`, { kind, slug, title: `${kind} ${slug}`, content: `# ${slug}`, ...over }),
    approve: (doc: BlueprintDoc) => post(`/api/blueprint/${doc.id}/approve`, { version: doc.version }),
    importRepo: () => post(`/api/projects/${project.id}/blueprint/import`),
  };
}

test('memory, map and decisions exist once, under their own name', async (t) => {
  const { save, store, project } = setup(t);
  for (const kind of ['memory', 'map', 'decisions'] as const) {
    const other = await save(kind, 'notes');
    assert.deepEqual([other.status, other.code], [400, 'DOC_SLUG_FIXED'], kind);
    const first = await save(kind, kind);
    assert.equal(first.status, 201);
    const again = await save(kind, kind);
    assert.deepEqual([again.status, again.code], [409, 'DOC_EXISTS']);
    const late = await save(kind, 'notes');
    assert.deepEqual([late.status, late.code], [400, 'DOC_SLUG_FIXED']);
    assert.equal((await save(kind, kind, { baseVersion: 1, content: '# two' })).status, 201);
    assert.equal(store.listBlueprintDocs(project.id, kind).length, 1);
  }
});

test('two documents never share a file', async (t) => {
  const { save, store, project, studio } = setup(t);
  const { doc } = await save('spec', 'pay-flow');
  for (const slug of ['Pay-Flow', 'pay flow', 'pay.flow', 'PAY/FLOW']) {
    const taken = await save('spec', slug, { approve: slug === 'pay flow' });
    assert.deepEqual([taken.status, taken.code], [409, 'DOC_PATH_TAKEN'], slug);
    assert.match(taken.error!, /spec\/pay-flow\.md/);
    assert.match(taken.error!, /spec pay-flow/, 'names the document that has it');
  }
  assert.deepEqual(store.listBlueprintDocs(project.id).map((d) => d.id), [doc.id]);
  assert.equal((await save('design', 'Pay-Flow')).status, 201, 'another directory is another file');
  assert.equal((await save('spec', 'pay_flow')).status, 201, 'so is another name');
  // The index says so too, whoever writes.
  assert.throws(() => store.db.prepare("UPDATE blueprint_docs SET file_key = 'spec/pay-flow.md' WHERE slug = 'pay_flow'").run(), /UNIQUE/);

  // A new Living Spec takes a free file, also when only letter case tells the names apart.
  await save('spec', 'Usage-Export');
  const initiative = studio.createInitiative({ projectId: project.id, title: 'Usage export', intent: 'x' });
  await studio.draftScope(initiative.id);
  await studio.draftArchitecture(initiative.id);
  const spec = store.listBlueprintDocs(project.id, 'spec').find((d) => d.initiativeId === initiative.id)!;
  assert.match(spec.slug, /^usage-export-[a-z0-9]+$/);
});

test('an import brings each file into the document that owns it', async (t) => {
  const { save, approve, importRepo, store, project, file } = setup(t);
  // A document whose name is not the file's name: its file is still its own.
  const { doc } = await save('spec', 'Pay Flow', { approve: true });
  assert.equal(doc.repoFilePath, path.join('.assembly-line', 'spec', 'pay-flow.md'));
  fs.writeFileSync(file('spec/pay-flow.md'), '# Edited in git\n');
  const { docs } = await importRepo();
  assert.deepEqual(docs.map((d) => d.id), [doc.id]);
  assert.equal(store.getBlueprintDoc(doc.id)!.content, '# Edited in git');
  assert.equal(store.listBlueprintDocs(project.id).length, 1);

  // Files with names of their own keep them when their documents are changed here.
  const names = ['Old Name.md', '设计.md', '规格.md', 'old-name.md'];
  for (const name of names) fs.writeFileSync(file(`spec/${name}`), `# ${name}\n`);
  const second = await importRepo();
  assert.equal(second.status, 200);
  for (const name of names) {
    const slug = name.slice(0, -3);
    const imported = second.docs.find((d) => d.slug === slug)!;
    const edited = await save('spec', slug, { baseVersion: imported.version, content: `# ${name} newer` });
    assert.equal((await approve(edited.doc)).status, 200, name);
    assert.match(fs.readFileSync(file(`spec/${name}`), 'utf8'), new RegExp(`# ${name} newer`));
  }
  assert.deepEqual(fs.readdirSync(file('spec')).sort(), ['pay-flow.md', ...names].sort());
  assert.equal((await importRepo()).docs.length, 5, 'and the next import finds one document per file');
  // Renamed in git, in letter case only: the same file on a disk that ignores it.
  fs.renameSync(file('spec/Old Name.md'), file('spec/OLD name.md'));
  const renamed = await importRepo();
  assert.equal(renamed.docs.length, 5);
  assert.equal(store.getBlueprintDocBySlug(project.id, 'spec', 'Old Name')!.repoFilePath, path.join('.assembly-line', 'spec', 'OLD name.md'));
  assert.equal((await save('spec', 'x', { title: 'X' })).status, 201);

  // A draft of that name takes the file that appears for it.
  const draft = await save('design', 'Draft Doc');
  fs.mkdirSync(file('design'));
  fs.writeFileSync(file('design/Draft Doc.md'), '# From git\n');
  await importRepo();
  const taken = store.getBlueprintDoc(draft.doc.id)!;
  assert.deepEqual([taken.content, taken.repoFilePath], ['# From git', path.join('.assembly-line', 'design', 'Draft Doc.md')]);
  assert.equal((await save('design', 'draft-doc')).status, 201, 'the name it would have had is free again');
});

test('files that are one document are not imported until one of them is gone', async (t) => {
  const { save, importRepo, store, project, file } = setup(t);
  t.after(() => mock.restoreAll());
  await save('spec', 'Pay Flow', { approve: true });
  fs.writeFileSync(file('spec/Pay Flow.md'), '# Other\n');
  const unchanged = JSON.stringify(store.listBlueprintDocs(project.id));
  const refused = async (...names: string[]) => {
    const answer = await importRepo();
    assert.deepEqual([answer.status, answer.code], [409, 'DOC_PATH_TAKEN']);
    for (const name of names) assert.ok(answer.error!.includes(name), answer.error);
    assert.equal(JSON.stringify(store.listBlueprintDocs(project.id)), unchanged);
  };
  // The document's own file, and the one it is named like.
  await refused('pay-flow.md', 'Pay Flow.md');
  fs.unlinkSync(file('spec/Pay Flow.md'));
  // Two files that only letter case tells apart (this disk may not be able to hold both).
  fs.writeFileSync(file('spec/New.md'), '# New\n');
  fs.writeFileSync(file('spec/new.md'), '# New\n');
  const readdir = fs.readdirSync.bind(fs) as (dir: string, opts?: object) => unknown;
  mock.method(fs, 'readdirSync', (dir: string, opts?: object) => (opts === undefined && dir.endsWith('spec') ? ['New.md', 'new.md'] : readdir(dir, opts)));
  await refused('New.md', 'new.md');
  mock.restoreAll();
  assert.equal((await importRepo()).status, 200);
});

test('a document never leaves the directory of its kind for the name its file had', async (t) => {
  const { save, approve, store, file, repo } = setup(t);
  const { doc } = await save('spec', 'a');
  for (const [at, to] of [
    ['.assembly-line/design/a.md', 'a.md'],
    ['../a.md', 'a.md'],
    ['README.md', 'a.md'],
    ['.assembly-line/spec/.md', 'a.md'],
    ['.assembly-line/spec/../../a.md', 'a.md'],
    ['/tmp/a.md', 'a.md'],
    ['/tmp/spec/b.md', 'b.md'],
    ['docs/old/spec/c.md', 'c.md'],
  ] as const) {
    store.setBlueprintRepoFilePath(doc.id, at);
    assert.equal((await approve(doc)).status, 200, at);
    assert.equal(store.getBlueprintDoc(doc.id)!.repoFilePath, `.assembly-line/spec/${to}`, at);
  }
  assert.deepEqual(fs.readdirSync(file('spec')).sort(), ['a.md', 'b.md', 'c.md']);
  assert.deepEqual(fs.readdirSync(repo), ['.assembly-line']);
});

test('SQLite migration: documents that share a file keep their content; one owns it, and only that one can be approved', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'al-docmig-'));
  try {
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const dbPath = path.join(dir, 'old.sqlite');
    const old = openDatabase(dbPath);
    const project = new Store(old).createProject({ name: 'M', repoPath: repo });
    // As earlier builds left it.
    old.exec('DROP INDEX IF EXISTS idx_blueprint_file');
    const columns = old.prepare('PRAGMA table_info(blueprint_docs)').all() as Array<{ name: string }>;
    if (columns.some((c) => c.name === 'file_key')) old.exec('ALTER TABLE blueprint_docs DROP COLUMN file_key');
    const add = (id: string, kind: string, slug: string, over: { repo?: string; approved?: boolean; at?: string } = {}) => {
      const at = over.at ?? `2026-01-01T00:00:0${id.length % 10}.000Z`;
      old
        .prepare(
          `INSERT INTO blueprint_docs (id, project_id, kind, slug, title, content, version, approved_version, repo_file_path, updated_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'h', ?, ?)`,
        )
        .run(id, project.id, kind, slug, `T ${id}`, `# ${id}`, over.approved ? 1 : null, over.repo ?? null, at, at);
      old.prepare("INSERT INTO blueprint_versions (id, doc_id, version, content, author_id, approved, created_at) VALUES (?, ?, 1, ?, 'h', ?, ?)").run(`v-${id}`, id, `# ${id}`, over.approved ? 1 : 0, at);
    };
    // Import has always written spec/a-b.md into "a-b", whichever is older or was written to the repo.
    add('older', 'spec', 'A B', { at: '2025-01-01T00:00:00.000Z', repo: '.assembly-line/spec/a-b.md', approved: true });
    add('named', 'spec', 'a-b', { at: '2026-01-01T00:00:00.000Z' });
    // Otherwise the one that was written to the repo, then the oldest.
    add('x1', 'spec', 'X Y', { at: '2025-01-01T00:00:00.000Z' });
    add('x2', 'spec', 'X.Y', { at: '2026-01-01T00:00:00.000Z', repo: '.assembly-line/spec/x-y.md' });
    // Files with names of their own are files of their own.
    add('z1', 'spec', '设计', { repo: '.assembly-line/spec/设计.md' });
    add('z2', 'spec', '规格', { repo: 'docs/al/spec/规格.md' });
    add('z3', 'spec', 'Caps', { repo: '.assembly-line/spec/Caps.md' });
    add('y1', 'spec', 'P.Q', { at: '2026-01-01T00:00:00.000Z' });
    add('y2', 'spec', 'P Q', { at: '2025-01-01T00:00:00.000Z' });
    add('mem', 'memory', 'memory');
    add('mem2', 'memory', 'conventions', { approved: true });
    add('map', 'map', 'codebase', { approved: true });
    add('alone', 'tech', 'plan');
    old.prepare("INSERT INTO blueprint_file_outbox (doc_id, version, created_at) VALUES ('older', 1, 'x'), ('map', 1, 'x')").run();
    old.close();

    const db = openDatabase(dbPath);
    const store = new Store(db);
    const keys = Object.fromEntries((db.prepare('SELECT id, file_key FROM blueprint_docs').all() as Array<{ id: string; file_key: string | null }>).map((r) => [r.id, r.file_key]));
    assert.deepEqual(keys, {
      older: null,
      named: 'spec/a-b.md',
      x1: null,
      x2: 'spec/x-y.md',
      y1: null,
      y2: 'spec/p-q.md',
      z1: 'spec/设计.md',
      z2: 'spec/规格.md',
      z3: 'spec/caps.md',
      mem: 'memory.md',
      mem2: null,
      map: 'map.md',
      alone: 'tech/plan.md',
    });
    for (const d of store.listBlueprintDocs(project.id)) assert.equal(d.content, `# ${d.id}`);
    assert.equal(store.getBlueprintDoc('map')!.slug, 'map', 'the only one of its kind has its name');
    assert.equal(store.getBlueprintDoc('mem2')!.slug, 'conventions');
    assert.equal(store.getBlueprintDoc('older')!.approvedVersion, 1);
    assert.deepEqual(store.listQueuedBlueprintFiles(project.id).map((r) => r.docId), ['map'], 'a file is only written for its owner');

    const writer = new BlueprintWriter({ store });
    const refusal = (fn: () => unknown) => {
      let message = '';
      assert.throws(fn, (e: Error & { code?: string }) => {
        message = e.message;
        return e.code === 'DOC_PATH_TAKEN';
      });
      return message;
    };
    assert.match(refusal(() => writer.approve('older')), /“T named”/);
    assert.match(refusal(() => writer.save({ projectId: project.id, kind: 'spec', slug: 'A B', title: 'T', content: 'x', approve: true })), /“T named”/);
    assert.match(refusal(() => writer.save({ projectId: project.id, kind: 'memory', slug: 'conventions', title: 'T', content: 'x' })), /“T mem”/);
    assert.equal(store.getBlueprintDoc('older')!.content, '# older');
    // Its draft can still be edited, and the owner approved.
    assert.equal(writer.save({ projectId: project.id, kind: 'spec', slug: 'A B', title: 'T older', content: '# more' }).version, 2);
    assert.equal(writer.approve('named').approvedVersion, 1);
    assert.match(fs.readFileSync(path.join(repo, '.assembly-line/spec/a-b.md'), 'utf8'), /# named/);
    db.close();
    openDatabase(dbPath).close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('what agents read as the project’s memory and map are the ones that own their file', async (t) => {
  const asked: string[] = [];
  const fake = new FakeRuntime();
  const families = new DefaultRuntimeRegistry();
  const runtime: RuntimeRegistry = {
    detectProviders: () => families.detectProviders(),
    tierOf: () => 'owned',
    familyOf: (p) => families.familyOf(p),
    runTurn: (req) => {
      asked.push(`${req.systemPrompt}\n${req.messages.map((m) => m.content).join('\n')}`);
      return fake.runTurn(req);
    },
  };
  const { store, project, studio, db } = setup(t, runtime);
  const at = '2030-01-01T00:00:00.000Z';
  for (const kind of ['memory', 'map'] as const) {
    studio.saveBlueprintDoc({ projectId: project.id, kind, slug: kind, title: kind, content: `# THE ${kind}` });
    // A duplicate an earlier build left, approved and newer.
    db.prepare(
      `INSERT INTO blueprint_docs (id, project_id, kind, slug, title, content, version, approved_version, updated_by, created_at, updated_at)
       VALUES (?, ?, ?, 'copy', 'Copy', '# COPY', 1, 1, 'h', ?, ?)`,
    ).run(`copy-${kind}`, project.id, kind, at, at);
    db.prepare("INSERT INTO blueprint_versions (id, doc_id, version, content, author_id, approved, created_at) VALUES (?, ?, 1, '# COPY', 'h', 1, ?)").run(`v-${kind}`, `copy-${kind}`, at);
  }
  const initiative = studio.createInitiative({ projectId: project.id, title: 'T', intent: 'x' });
  await studio.draftScope(initiative.id);
  assert.match(asked[0]!, /# THE memory/);
  assert.match(asked[0]!, /# THE map/);
  assert.doesNotMatch(asked[0]!, /# COPY/);
  await studio.sendMessage({ initiativeId: initiative.id, text: '@pm hi' });
  assert.match(asked[1]!, /Project Memory \(\.assembly-line\/memory\.md\)\n# THE memory/);
  assert.equal(store.listBlueprintDocs(project.id, 'memory').length, 2);
});

test('a project whose documents cannot be imported is not made', async (t) => {
  const { app, store, repo } = setup(t);
  t.after(() => mock.restoreAll());
  fs.mkdirSync(path.join(repo, '.assembly-line/spec'), { recursive: true });
  for (const name of ['A.md', 'a.md']) fs.writeFileSync(path.join(repo, '.assembly-line/spec', name), '# x\n');
  const readdir = fs.readdirSync.bind(fs) as (dir: string, opts?: object) => unknown;
  mock.method(fs, 'readdirSync', (dir: string, opts?: object) => (opts === undefined && dir.endsWith('spec') ? ['A.md', 'a.md'] : readdir(dir, opts)));
  const create = () => app.request('/api/projects', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Second', repoPath: repo }) });
  const before = store.listProjects().length;
  const refused = await create();
  assert.deepEqual([refused.status, ((await refused.json()) as { code: string }).code], [409, 'DOC_PATH_TAKEN']);
  assert.equal(store.listProjects().length, before);
  mock.restoreAll();
  for (const name of fs.readdirSync(path.join(repo, '.assembly-line/spec')).slice(1)) fs.unlinkSync(path.join(repo, '.assembly-line/spec', name));
  assert.equal((await create()).status, 201);
});
