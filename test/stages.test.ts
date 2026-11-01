// The assembly line's stages: URL routes (including the URLs from before the stages), the one-line stage statuses
// (fixed formats over the server's explicit counts), and the stage shortcut.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPath, designPath, roadmapPath, stageOfPath, workFromPath } from '../web/src/routes.ts';
import { STATUS_MAX, buildLine, defineLine, designLine, planLine, stageLines, type StageSummary } from '../web/src/stageStatus.ts';
import { digitOf, is, type Keys } from '../web/src/shortcuts.ts';
import { boot } from './app-helpers.ts';

test('stage URLs: Define is the discussion, Design, Plan and Build have their own; old /roadmap and /work still resolve', () => {
  assert.equal(roadmapPath('p1'), '/p/p1/plan');
  assert.equal(designPath('p1'), '/p/p1/design');
  assert.equal(buildPath('p1'), '/p/p1/build/overview');
  assert.equal(buildPath('p1', 'team', 'ag_1'), '/p/p1/build/team/a/ag_1');
  assert.equal(buildPath('p1', 'tickets', 'ag_1'), '/p/p1/build/tickets', 'only Team carries an agent');
  assert.deepEqual(workFromPath('/p/p1/build/team/a/ag_1'), { projectId: 'p1', tab: 'team', nodeId: 'ag_1', legacy: false });
  // Team's side pane: a ticket (/t/<id>) and the CTO (/cto), with the selection keys ticket:<id> and cto.
  assert.equal(buildPath('p1', 'team', 'ticket:t_1'), '/p/p1/build/team/t/t_1');
  assert.equal(buildPath('p1', 'team', 'cto'), '/p/p1/build/team/cto');
  assert.deepEqual(workFromPath('/p/p1/build/team/t/t_1'), { projectId: 'p1', tab: 'team', nodeId: 'ticket:t_1', legacy: false });
  assert.deepEqual(workFromPath('/p/p1/build/team/cto'), { projectId: 'p1', tab: 'team', nodeId: 'cto', legacy: false });
  assert.deepEqual(workFromPath('/p/p1/build/cto'), { projectId: 'p1', tab: 'cto', nodeId: null, legacy: false }, 'the CTO tab is not the Team pane');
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

const sum = (o: { define?: Partial<StageSummary['define']>; design?: Partial<StageSummary['design']>; plan?: Partial<StageSummary['plan']>; build?: Partial<StageSummary['build']> } = {}): StageSummary => ({
  define: { documents: { approved: 0, changed: 0, never: 0 }, discussions: { active: 0, ended: 0 }, items: 0, ...o.define },
  design: { needsDesign: 0, designed: 0, documents: { approved: 0, changed: 0, never: 0 }, ...o.design },
  plan: { byStatus: {}, ready: 0, readyWaitingOnDependencies: 0, needsTechDesign: 0, documents: { approved: 0, changed: 0, never: 0 }, ...o.plan },
  build: { tickets: {}, mergesAwaitingOwner: 0, runningAgents: 0, workMode: false, ...o.build },
});
const docs = (approved = 0, changed = 0, never = 0) => ({ approved, changed, never });

const brief = (l: { id: string; status: string; tone: string; planFilter?: string }) => ({ id: l.id, status: l.status, tone: l.tone, ...(l.planFilter ? { planFilter: l.planFilter } : {}) });

test('Define: the spec\'s approval state from the explicit document counts', () => {
  assert.deepEqual(brief(defineLine(sum())), { id: 'define', status: 'not started', tone: 'idle' });
  const disc = defineLine(sum({ define: { discussions: { active: 1, ended: 1 } } }));
  assert.equal(disc.status, '2 chapters');
  assert.equal(disc.detail, '2 chapters · no spec yet');
  assert.deepEqual(brief(defineLine(sum({ define: { documents: docs(0, 0, 1) } }))), { id: 'define', status: 'spec not approved', tone: 'attention' });
  assert.deepEqual(brief(defineLine(sum({ define: { documents: docs(1) } }))), { id: 'define', status: 'spec approved', tone: 'done' });
  const changed = defineLine(sum({ define: { documents: docs(1, 1) } }));
  assert.deepEqual(brief(changed), { id: 'define', status: '1 spec changed', tone: 'changed' });
  assert.equal(changed.detail, '1 spec changed since approval');
  assert.equal(defineLine(sum({ define: { documents: docs(2) } })).status, '2 specs approved');
});

test('Design: items with a UI waiting for design come first; then design documents and designed items', () => {
  assert.deepEqual(brief(designLine(sum())), { id: 'design', status: 'not started', tone: 'idle' });
  const todo = designLine(sum({ design: { needsDesign: 2, designed: 1 } }));
  assert.deepEqual(brief(todo), { id: 'design', status: '2 items to design', tone: 'attention', planFilter: 'design' }, 'it links to Plan filtered to Design');
  assert.equal(todo.detail, '2 items to design · 1 designed');
  assert.equal(designLine(sum({ design: { documents: docs(0, 0, 1) } })).status, 'design not approved');
  assert.deepEqual(brief(designLine(sum({ design: { designed: 3 } }))), { id: 'design', status: '3 items designed', tone: 'done' });
});

test('Plan: one fact by priority (building → Ready → all done → items); every count in the detail; dropped items do not count', () => {
  assert.equal(planLine(sum()).status, 'no roadmap yet');
  const ready = planLine(sum({ plan: { byStatus: { specified: 2, ready: 1, dropped: 4 }, ready: 1 } }));
  assert.deepEqual(brief(ready), { id: 'plan', status: '1 Ready', tone: 'idle' });
  assert.equal(ready.detail, '3 items · 1 Ready');
  const building = planLine(sum({ plan: { byStatus: { ready: 2, in_review: 1 }, ready: 2, readyWaitingOnDependencies: 1 } }));
  assert.deepEqual(brief(building), { id: 'plan', status: '1 building', tone: 'active' });
  assert.equal(building.detail, '3 items · 2 Ready (1 waiting on dependencies) · 1 building');
  assert.deepEqual(brief(planLine(sum({ plan: { byStatus: { done: 1, dropped: 1 } } }))), { id: 'plan', status: 'done', tone: 'done' });
  assert.equal(planLine(sum({ plan: { byStatus: { done: 4 } } })).status, 'all 4 done');
  assert.equal(planLine(sum({ plan: { byStatus: { specified: 5, done: 1 } } })).status, '6 items');
});

test('Plan: the technical design comes after building — changed (cyan), waiting for approval (amber), steps that still need one', () => {
  const tech = (o: Partial<StageSummary['plan']>) => planLine(sum({ plan: { byStatus: { specified: 3, ready: 1 }, ready: 1, ...o } }));
  assert.deepEqual(brief(tech({ needsTechDesign: 2 })), { id: 'plan', status: '2 need tech design', tone: 'idle' });
  assert.equal(tech({ needsTechDesign: 2 }).detail, '4 items · 1 Ready · 2 steps need a technical design');
  assert.deepEqual(brief(tech({ needsTechDesign: 2, documents: { approved: 0, changed: 0, never: 1 } })), { id: 'plan', status: 'tech doc unapproved', tone: 'attention' });
  assert.deepEqual(brief(tech({ documents: { approved: 1, changed: 1, never: 0 } })), { id: 'plan', status: 'tech design changed', tone: 'changed' });
  assert.deepEqual(brief(tech({ needsTechDesign: 1, byStatus: { in_progress: 1 } })), { id: 'plan', status: '1 building', tone: 'active' });
});

test('Build: what waits for the owner first (fixed order), then active agents, then on/off', () => {
  const b = (o: Partial<StageSummary['build']>) => buildLine(sum({ build: o }));
  assert.deepEqual(brief(b({})), { id: 'build', status: 'off', tone: 'idle' });
  assert.deepEqual(brief(b({ mergesAwaitingOwner: 1, tickets: { escalated: 1 }, runningAgents: 3, workMode: true })), { id: 'build', status: '1 merge to approve', tone: 'attention' });
  assert.equal(b({ tickets: { escalated: 2 } }).status, '2 escalated');
  assert.equal(b({ tickets: { escalated: 2 } }).detail, '2 tickets escalated to you');
  assert.deepEqual(brief(b({ workMode: true, runningAgents: 2 })), { id: 'build', status: '2 agents active', tone: 'active' });
  assert.equal(b({ workMode: true, tickets: { working: 1, merged: 4 } }).status, '1 open ticket');
  assert.equal(b({ workMode: true, tickets: { merged: 2 } }).status, 'on · idle');
});

test('every status is one short fact (at most STATUS_MAX characters with two-digit counts)', () => {
  const n = 99;
  const cases: StageSummary[] = [
    sum({ define: { documents: docs(n, n, n) } }), sum({ define: { documents: docs(n) } }), sum({ define: { documents: docs(0, 0, n) } }),
    sum({ define: { discussions: { active: n, ended: 0 } } }),
    sum({ design: { needsDesign: n, designed: n } }), sum({ design: { designed: n } }), sum({ design: { documents: docs(0, n) } }),
    sum({ plan: { byStatus: { in_progress: n, ready: n, done: n }, ready: n, readyWaitingOnDependencies: n } }),
    sum({ plan: { byStatus: { ready: n }, ready: n } }), sum({ plan: { byStatus: { done: n } } }), sum({ plan: { byStatus: { specified: n } } }),
    sum({ plan: { byStatus: { specified: n }, needsTechDesign: n } }), sum({ plan: { byStatus: { specified: n }, documents: docs(0, n, n) } }),
    sum({ plan: { byStatus: { specified: n }, documents: docs(0, 0, n) } }),
    sum({ build: { mergesAwaitingOwner: n } }), sum({ build: { tickets: { escalated: n } } }), sum({ build: { workMode: true, runningAgents: n } }),
    sum({ build: { workMode: true, tickets: { working: n } } }),
  ];
  for (const c of cases) for (const l of stageLines(c)) assert.ok(l.status.length <= STATUS_MAX, `${l.id}: "${l.status}" is ${l.status.length} characters`);
});

test('the lines read the real GET /projects/:id/stages counts', async () => {
  const t = await boot(async (_who, req) => {
    if (req.input.at(-1)!.text.includes('write the spec')) {
      await req.executeTool!({ id: 'a', name: 'create_document', arguments: { title: 'Spec', content: '# Spec\n\n## Scope\nTiny.' } });
      return { text: 'Created the spec.' };
    }
    return { text: 'ok' };
  });
  try {
    const lines = async () => stageLines((await t.api(`/projects/${t.project.id}/stages`)).body);
    const first = await lines();
    assert.deepEqual(first.map(s => s.id), ['define', 'design', 'plan', 'build']);
    assert.equal(first[0].status, 'not started', 'an empty chapter does not count');
    assert.equal(first[3].status, 'off');
    await t.say('@Claude hello');
    assert.equal((await lines())[0].status, '1 chapter');
    assert.equal((await lines())[0].detail, '1 chapter · no spec yet');
    await t.say('@GPT write the spec');
    const doc = (await t.api(`/projects/${t.project.id}/documents`)).body.documents[0];
    if (doc.kind === 'spec') {
      assert.equal((await lines())[0].status, 'spec not approved');
      const full = (await t.api(`/documents/${doc.id}`)).body;
      await t.api(`/documents/${doc.id}/versions/${full.head.id}/approve`, { method: 'POST', body: {} });
      assert.equal((await lines())[0].status, 'spec approved');
    }
    await t.api(`/projects/${t.project.id}/roadmap/items`, { method: 'POST', body: { level: 'phase', title: 'MVP' } });
    assert.equal((await lines())[2].status, '1 item');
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
