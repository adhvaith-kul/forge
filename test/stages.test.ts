// The assembly line's stages: URL routes (including the URLs from before the stages), the one-line stage statuses
// (fixed formats over explicit facts), the stages route, and the stage shortcut.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPath, designPath, roadmapPath, stageOfPath, workFromPath } from '../web/src/routes.ts';
import { buildStatus, defineStatus, designStatus, planStatus, type StageFacts } from '../server/http/api-stages.ts';
import { digitOf, is, type Keys } from '../web/src/shortcuts.ts';
import { boot } from './app-helpers.ts';

test('stage URLs: Define is the discussion, Design, Plan and Build have their own; old /roadmap and /work still resolve', () => {
  assert.equal(roadmapPath('p1'), '/p/p1/plan');
  assert.equal(designPath('p1'), '/p/p1/design');
  assert.equal(buildPath('p1'), '/p/p1/build/overview');
  assert.equal(buildPath('p1', 'team', 'ag_1'), '/p/p1/build/team/a/ag_1');
  assert.equal(buildPath('p1', 'tickets', 'ag_1'), '/p/p1/build/tickets', 'only Team carries an agent');
  assert.deepEqual(workFromPath('/p/p1/build/team/a/ag_1'), { projectId: 'p1', tab: 'team', nodeId: 'ag_1', legacy: false });
  assert.deepEqual(workFromPath('/p/p1/build/merges'), { projectId: 'p1', tab: 'merges', nodeId: null, legacy: false });
  assert.deepEqual(workFromPath('/p/p1/build/nonsense'), { projectId: 'p1', tab: 'overview', nodeId: null, legacy: false });
  assert.deepEqual(workFromPath('/p/p1/work'), { projectId: 'p1', tab: 'overview', nodeId: null, legacy: true });
  assert.deepEqual(workFromPath('/p/p1/work/a/ag_9'), { projectId: 'p1', tab: 'team', nodeId: 'ag_9', legacy: true });
  assert.equal(stageOfPath('/p/p1/g/g1/d/d1'), 'define');
  assert.equal(stageOfPath('/p/p1/define'), 'define');
  assert.equal(stageOfPath('/p/p1/design'), 'design');
  assert.equal(stageOfPath('/p/p1/plan'), 'plan');
  assert.equal(stageOfPath('/p/p1/roadmap'), 'plan');
  assert.equal(stageOfPath('/p/p1/build/cto'), 'build');
  assert.equal(stageOfPath('/usage'), undefined);
  assert.equal(stageOfPath('/settings/appearance'), undefined);
});

const facts = (o: Partial<StageFacts> = {}): StageFacts => ({
  discussions: { total: 0, open: 0 }, documents: [], leaves: [],
  build: { workMode: false, mergesWaiting: 0, openQuestions: 0, ticketsForOwner: 0, agentsWaiting: 0, agentsRunning: 0, ticketsOpen: 0 },
  ...o,
});

test('Define: the spec\'s approval state from explicit version numbers', () => {
  assert.deepEqual(defineStatus(facts()), { id: 'define', status: 'not started', tone: 'idle' });
  assert.equal(defineStatus(facts({ discussions: { total: 2, open: 1 } })).status, '2 discussions · no spec yet');
  assert.deepEqual(defineStatus(facts({ discussions: { total: 1, open: 1 }, documents: [{ title: 'Spec', head: 3, approved: null, updatedAt: '2026-10-30' }] })),
    { id: 'define', status: '1 discussion · spec draft v3', tone: 'attention' });
  assert.deepEqual(defineStatus(facts({ documents: [{ title: 'Spec', head: 11, approved: 11, updatedAt: '2026-10-30' }] })),
    { id: 'define', status: 'spec v11 approved', tone: 'done' });
  assert.deepEqual(defineStatus(facts({ documents: [{ title: 'Spec', head: 12, approved: 11, updatedAt: '2026-10-30' }] })),
    { id: 'define', status: 'spec v11 approved · v12 draft', tone: 'attention' });
  assert.equal(defineStatus(facts({ documents: [
    { title: 'A', head: 2, approved: 2, updatedAt: '2026-10-30' }, { title: 'B', head: 1, approved: 1, updatedAt: '2026-10-29' }] })).status, '2 specs approved');
  assert.deepEqual(designStatus(), { id: 'design', status: 'not started', tone: 'idle' });
});

test('Plan: leaf counts by status; dropped items do not count', () => {
  assert.equal(planStatus(facts()).status, 'no roadmap yet');
  const leaves = [{ level: 'step', status: 'specified' }, { level: 'step', status: 'ready' }, { level: 'step', status: 'specified' }];
  assert.deepEqual(planStatus(facts({ leaves })), { id: 'plan', status: '3 steps · 1 Ready', tone: 'idle' });
  assert.deepEqual(planStatus(facts({ leaves: [...leaves, { level: 'feature', status: 'in_review' }, { level: 'step', status: 'dropped' }] })),
    { id: 'plan', status: '4 items · 1 Ready · 1 building', tone: 'active' });
  assert.deepEqual(planStatus(facts({ leaves: [{ level: 'step', status: 'done' }, { level: 'step', status: 'dropped' }] })),
    { id: 'plan', status: '1 step · 1 done', tone: 'done' });
});

test('Build: what waits for the owner first (fixed order), then running work, then on/off', () => {
  const b = (o: Partial<StageFacts['build']>) => buildStatus(facts({ build: { ...facts().build, ...o } }));
  assert.deepEqual(b({}), { id: 'build', status: 'off', tone: 'idle' });
  assert.deepEqual(b({ mergesWaiting: 1, openQuestions: 2, agentsRunning: 3 }), { id: 'build', status: '1 merge waiting for you', tone: 'attention' });
  assert.equal(b({ openQuestions: 2 }).status, '2 questions for you');
  assert.equal(b({ ticketsForOwner: 1 }).status, '1 ticket waiting for you');
  assert.equal(b({ agentsWaiting: 1, workMode: true }).status, '1 agent waiting for input');
  assert.deepEqual(b({ workMode: true, agentsRunning: 2 }), { id: 'build', status: '2 running', tone: 'active' });
  assert.equal(b({ workMode: true, ticketsOpen: 1 }).status, 'on · 1 open ticket');
  assert.equal(b({ workMode: true }).status, 'on · nothing running');
});

test('GET /projects/:id/stages reads the project\'s explicit records', async () => {
  const t = await boot(async (_who, req) => {
    if (req.input.at(-1)!.text.includes('write the spec')) {
      await req.executeTool!({ id: 'a', name: 'create_document', arguments: { title: 'Spec', content: '# Spec\n\n## Scope\nTiny.' } });
      return { text: 'Created the spec.' };
    }
    return { text: 'ok' };
  });
  try {
    const stages = async () => (await t.api(`/projects/${t.project.id}/stages`)).body.stages;
    const first = await stages();
    assert.deepEqual(first.map((s: any) => s.id), ['define', 'design', 'plan', 'build']);
    assert.equal(first[0].status, '1 discussion · no spec yet');
    assert.equal(first[3].status, 'off');
    await t.say('@GPT write the spec');
    const doc = (await t.api(`/projects/${t.project.id}/documents`)).body.documents[0];
    assert.equal((await stages())[0].status, `1 discussion · spec draft v${doc.headNumber}`);
    const full = (await t.api(`/documents/${doc.id}`)).body;
    await t.api(`/documents/${doc.id}/versions/${full.head.id}/approve`, { method: 'POST', body: {} });
    assert.equal((await stages())[0].status, `spec v${doc.headNumber} approved`);
    const phase = (await t.api(`/projects/${t.project.id}/roadmap/items`, { method: 'POST', body: { level: 'phase', title: 'MVP' } })).body;
    const feat = (await t.api(`/projects/${t.project.id}/roadmap/items`, { method: 'POST', body: { level: 'feature', parentId: phase.id, title: 'Recipes' } })).body;
    await t.api(`/roadmap/items/${feat.id}/status`, { method: 'POST', body: { status: 'ready' } });
    assert.equal((await stages())[2].status, '1 item · 1 Ready');
    assert.equal((await t.api('/projects/nope/stages')).status, 404);
  } finally { await t.close(); }
});

test('the stage shortcut: ⌥1–⌥4 on macOS, Alt+Shift+1–4 elsewhere; never the pane or project shortcuts', () => {
  const k = (o: Partial<Keys>): Keys => ({ key: '', code: 'Digit2', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
  assert.equal(digitOf('app.stage', k({ altKey: true }), true), 2);
  assert.equal(digitOf('app.stage', k({ altKey: true, metaKey: true }), true), null, '⌥⌘2 is the pane shortcut');
  assert.equal(digitOf('app.stage', k({ ctrlKey: true }), true), null, '⌃2 is the project shortcut');
  assert.equal(digitOf('app.stage', k({ altKey: true, code: 'Digit5' }), true), null, 'four stages');
  assert.equal(digitOf('app.stage', k({ altKey: true, shiftKey: true }), false), 2);
  assert.equal(digitOf('app.stage', k({ altKey: true }), false), null, 'Alt+2 opens the second project elsewhere');
  assert.equal(is('app.project', k({ altKey: true }), false), true);
});
