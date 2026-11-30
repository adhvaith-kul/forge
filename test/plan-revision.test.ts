import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import type { ArchitectureDraft, Initiative, Task } from '#shared';
import { createApp } from '../apps/server/src/app.ts';

interface Answer {
  status: number;
  code?: string;
  error?: string;
  initiative: Initiative;
  tasks: Task[];
}

/** An initiative whose Architecture is drafted, in an app with a real repo. */
async function setup(t: { after: (fn: () => void) => void }) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'al-planrev-'));
  const instance = createApp({ dbPath: ':memory:' });
  t.after(() => {
    void instance.dispose();
    fs.rmSync(repo, { recursive: true, force: true });
  });
  const { app, store, studio } = instance;
  const project = store.createProject({ name: 'P', repoPath: repo });
  const call = async (method: string, url: string, body?: unknown): Promise<Answer> => {
    const res = await app.request(url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, ...((await res.json()) as Omit<Answer, 'status'>) };
  };
  const { initiative: created } = await call('POST', `/api/projects/${project.id}/initiatives`, { title: 'Export', intent: 'Export usage.' });
  const id = created.id;
  await call('POST', `/api/initiatives/${id}/scope`);
  await call('POST', `/api/initiatives/${id}/architecture`);
  const now = () => store.getInitiative(id)!;
  return {
    store,
    studio,
    project,
    id,
    now,
    call,
    patch: (body: object) => call('PATCH', `/api/initiatives/${id}`, body),
    approve: (body: object) => call('POST', `/api/initiatives/${id}/approve`, body),
    /** Everything a refused request must leave alone. */
    snapshot: () => JSON.stringify([now(), store.listBlueprintDocs(project.id), store.listTasks(project.id), store.listInbox(project.id, true)]),
  };
}

test('every response that carries an initiative has the revision of its plan', async (t) => {
  const { call, store, project, id, now, patch, approve } = await setup(t);
  const answers: Array<[string, Answer]> = [
    ['create', await call('POST', `/api/projects/${project.id}/initiatives`, { title: 'Other', intent: 'x' })],
    ['get', await call('GET', `/api/initiatives/${id}`)],
    ['scope', await call('POST', `/api/initiatives/${id}/scope`)],
    ['architecture', await call('POST', `/api/initiatives/${id}/architecture`, { secondOpinion: true })],
    ['second opinion', await call('POST', `/api/initiatives/${id}/second-opinion`)],
    ['deepen', await call('POST', `/api/initiatives/${id}/deepen`)],
    ['challenge', await call('POST', `/api/initiatives/${id}/challenge`)],
    ['patch', await patch({ hasUi: true })],
  ];
  for (const [what, a] of answers) {
    assert.equal(typeof a.initiative.planRevision, 'string', what);
    assert.ok(a.initiative.planRevision.length >= 32, what);
  }
  const list = (await call('GET', `/api/projects/${project.id}/initiatives`)) as unknown as { initiatives: Initiative[] };
  assert.equal(list.initiatives.find((i) => i.id === id)!.planRevision, now().planRevision);
  // Each answer was the revision the plan had right then, its Living Spec included.
  for (const what of ['scope', 'architecture', 'second opinion', 'deepen'] as const) {
    const answer = await call('POST', `/api/initiatives/${id}/${what === 'second opinion' ? 'second-opinion' : what}`);
    assert.equal(answer.initiative.planRevision, now().planRevision, what);
  }
  const edited = await patch({ architectureDraft: { verification: 'npm run e2e' }, planRevision: now().planRevision });
  assert.equal(edited.initiative.planRevision, now().planRevision);
  const approved = await approve({ planRevision: now().planRevision });
  assert.equal(approved.status, 200);
  assert.equal(approved.initiative.planRevision, store.getInitiative(id)!.planRevision);
});

test('the revision is of exactly what an approval acts on', async (t) => {
  const { call, store, studio, project, id, now, patch } = await setup(t);
  let before = now().planRevision;
  const changes = async (what: string, change: () => unknown) => {
    await change();
    assert.notEqual(now().planRevision, before, what);
    before = now().planRevision;
  };
  const stays = async (what: string, change: () => unknown) => {
    await change();
    assert.equal(now().planRevision, before, what);
  };
  const doc = { projectId: project.id, initiativeId: id, kind: 'design' as const, slug: 'flows', title: 'Flows' };

  await stays('reading', () => call('GET', `/api/initiatives/${id}`));
  await stays('phase and UI', () => patch({ hasUi: true, phase: 'design' }));
  await stays('the title (its tasks and documents have theirs)', () => patch({ title: 'Renamed' }));
  await stays('a message', () => studio.sendMessage({ initiativeId: id, text: '@pm hello' }));
  await stays('another initiative’s document', () => studio.saveBlueprintDoc({ ...doc, initiativeId: null, slug: 'other', content: '# O' }));
  await changes('Verification', () => patch({ verificationOracle: 'npm run check', planRevision: before }));
  await changes('a proposed task', () =>
    patch({ architectureDraft: { proposedTasks: now().architectureDraft!.proposedTasks.map((x, i) => (i === 0 ? { ...x, enabled: !x.enabled } : x)) }, planRevision: before }),
  );
  await changes('the Scope Brief', () => patch({ scopeBrief: { summary: 'Other summary' }, planRevision: before }));
  await changes('a new document of the initiative', () => studio.saveBlueprintDoc({ ...doc, content: '# One' }));
  await changes('a new version of it', () => studio.saveBlueprintDoc({ ...doc, content: '# Two' }));
  const saved = store.getBlueprintDocBySlug(project.id, 'design', 'flows')!;
  await stays('approving that version', () => studio.approveBlueprintDoc(saved.id, saved.version));
  await changes('an agent’s write', () => studio.draftArchitecture(id));
  await changes('an agent’s Second Opinion', () => studio.runSecondOpinion(id));

  // Without a draft an approval makes one task of the title and the brief.
  const plain = studio.createInitiative({ projectId: project.id, title: 'Plain', intent: 'One thing' });
  const first = store.getInitiative(plain.id)!.planRevision;
  await call('PATCH', `/api/initiatives/${plain.id}`, { intent: 'Another thing', planRevision: first });
  assert.notEqual(store.getInitiative(plain.id)!.planRevision, first);
});

test('an approval names the plan that was reviewed; any other is refused and changes nothing', async (t) => {
  const { store, studio, project, id, now, patch, approve, snapshot } = await setup(t);
  const seen = now().planRevision;
  for (const body of [{}, { planRevision: null }, { planRevision: '' }, { planRevision: 1 }]) {
    const missing = await approve(body);
    assert.equal(missing.status, 400, JSON.stringify(body));
  }
  // Edited in another window, then a document of the plan, then by an agent.
  const steps: Array<() => unknown> = [
    () => patch({ architectureDraft: { verification: 'other' }, planRevision: now().planRevision }),
    () => studio.saveBlueprintDoc({ projectId: project.id, initiativeId: id, kind: 'design', slug: 'flows', title: 'Flows', content: '# Unseen' }),
    () => studio.runSecondOpinion(id),
  ];
  let last = seen;
  for (const step of steps) {
    await step();
    const before = snapshot();
    const refused = await approve({ planRevision: last });
    assert.deepEqual([refused.status, refused.code], [409, 'PLAN_CHANGED']);
    assert.equal(snapshot(), before);
    assert.equal(now().phase, 'architecture');
    last = now().planRevision;
  }
  const ok = await approve({ planRevision: last });
  assert.equal(ok.status, 200);
  assert.ok(ok.tasks.length > 0);
  assert.equal(now().phase, 'build');
  // The answer was lost: asking again with what was approved returns the same tasks.
  const again = await approve({ planRevision: last });
  assert.equal(again.status, 200);
  assert.deepEqual(again.tasks.map((x) => x.id).sort(), ok.tasks.map((x) => x.id).sort());
  assert.equal(store.listTasks(project.id).length, ok.tasks.length);
});

test('a plan edit names the plan it was made on; the returned revision is the next base', async (t) => {
  const { now, patch, snapshot } = await setup(t);
  const tasks = () => now().architectureDraft!.proposedTasks;
  const toggled = (n: number): Partial<ArchitectureDraft> => ({ proposedTasks: tasks().map((x, i) => (i === n ? { ...x, enabled: !x.enabled } : x)) });
  const seen = now().planRevision;

  const missing = await patch({ architectureDraft: toggled(0) });
  assert.deepEqual([missing.status, missing.code], [400, 'PLAN_REVISION_REQUIRED']);

  const mine = { architectureDraft: toggled(0), planRevision: seen };
  const theirs = { architectureDraft: toggled(1), planRevision: seen };
  const first = await patch(mine);
  assert.equal(first.status, 200);
  const before = snapshot();
  const refused = await patch(theirs);
  assert.deepEqual([refused.status, refused.code], [409, 'PLAN_CHANGED']);
  for (const stale of [{ verificationOracle: 'x' }, { scopeBrief: { summary: 'x' } }, { scopeBrief: null }, { architectureDraft: null }]) {
    assert.equal((await patch({ ...stale, planRevision: seen })).code, 'PLAN_CHANGED', JSON.stringify(stale));
  }
  assert.equal(snapshot(), before, 'a refused edit changes nothing');

  // Nor is anything else that names it, even where it would change nothing of the plan (any more): what comes back is
  // the base of the next edit, and nobody saw it.
  for (const stale of [mine, { phase: 'scope', planRevision: seen }, { hasUi: true, planRevision: seen }]) {
    assert.deepEqual([(await patch(stale)).status, now().phase, now().hasUi], [409, 'architecture', false], JSON.stringify(stale).slice(0, 40));
  }
  assert.equal(snapshot(), before);

  const second = await patch({ verificationOracle: 'npm run two', planRevision: first.initiative.planRevision });
  assert.equal(second.status, 200);
  const third = await patch({ verificationOracle: 'npm run three', planRevision: second.initiative.planRevision });
  assert.equal(third.status, 200);
  assert.equal(now().architectureDraft!.verification, 'npm run three');

  // What is not part of the plan needs none.
  assert.equal((await patch({ phase: 'scope' })).status, 200);
  assert.equal((await patch({ phase: 'architecture' })).status, 200);
  assert.equal((await patch({ title: 'Renamed' })).status, 200);
});

test('an initiative’s updatedAt orders its plans: every change of it or of its documents is later than the one before', async (t) => {
  const { store, studio, project, id, now } = await setup(t);
  t.after(() => mock.timers.reset());
  // Even when the clock stands still.
  mock.timers.enable({ apis: ['Date'], now: Date.parse(now().updatedAt) });
  const doc = { projectId: project.id, initiativeId: id, kind: 'design' as const, slug: 'flows', title: 'Flows' };
  let last = now().updatedAt;
  const steps: Array<[string, () => unknown]> = [
    ['an edit', () => studio.updateInitiativePlan(id, { verificationOracle: 'a' }, now().planRevision)],
    ['a phase', () => studio.updateInitiativePlan(id, { hasUi: true })],
    ['a document', () => studio.saveBlueprintDoc({ ...doc, content: '# 1' })],
    ['its next version', () => studio.saveBlueprintDoc({ ...doc, content: '# 2' })],
    ['the approval', () => studio.approveInitiative(id, now().planRevision)],
  ];
  for (const [what, step] of steps) {
    step();
    assert.ok(now().updatedAt > last, what);
    last = now().updatedAt;
  }
  studio.saveBlueprintDoc({ ...doc, initiativeId: null, slug: 'other', content: '# O' });
  assert.equal(now().updatedAt, last);
  assert.equal(store.listInitiatives(project.id)[0]!.updatedAt, last);
});
