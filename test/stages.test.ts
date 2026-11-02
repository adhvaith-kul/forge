// The assembly line's stages: URL routes (including the URLs from before the stages), the one-line stage statuses
// (fixed formats over the server's explicit counts), and the stage shortcut.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildPath, designPath, isKnownPath, projectOfPath, roadmapPath, stageOfPath, workFromPath } from '../web/src/routes.ts';
import { STATUS_MAX, buildLine, defineLine, designLine, planLine, stageLines, type StageSummary } from '../web/src/stageStatus.ts';
import { digitOf, is, type Keys } from '../web/src/shortcuts.ts';
import { boot } from './app-helpers.ts';

test('stage URLs: Define is the discussion, Design, Plan and Build have their own; old /roadmap and /work still resolve', () => {
  assert.equal(roadmapPath('p1'), '/p/p1/plan');
  assert.equal(designPath('p1'), '/p/p1/design');
  // Build: Tickets (default; one ticket at /t/<id>), Agents (one transcript at /a/<id>), CTO.
  assert.equal(buildPath('p1'), '/p/p1/build/tickets');
  assert.equal(buildPath('p1', 'tickets', 't_1'), '/p/p1/build/tickets/t/t_1');
  assert.equal(buildPath('p1', 'agents', 'ag_1'), '/p/p1/build/agents/a/ag_1');
  assert.equal(buildPath('p1', 'cto', 'ag_1'), '/p/p1/build/cto', 'the CTO view carries no id');
  const loc = (tab: string, o: { nodeId?: string; ticketId?: string; legacy?: boolean } = {}) =>
    ({ projectId: 'p1', tab, nodeId: o.nodeId ?? null, ticketId: o.ticketId ?? null, legacy: o.legacy ?? false });
  assert.deepEqual(workFromPath('/p/p1/build/tickets'), loc('tickets'));
  assert.deepEqual(workFromPath('/p/p1/build/tickets/t/t_1'), loc('tickets', { ticketId: 't_1' }));
  assert.deepEqual(workFromPath('/p/p1/build/agents/a/ag_1'), loc('agents', { nodeId: 'ag_1' }));
  assert.deepEqual(workFromPath('/p/p1/build/cto'), loc('cto'));
  // Old URLs redirect (legacy: the app replaces the URL): Overview and Merges → Tickets; Team → Agents; Team's ticket and
  // CTO panes → that ticket in Tickets / the CTO view; a missing or unknown view → Tickets.
  assert.deepEqual(workFromPath('/p/p1/build/overview'), loc('tickets', { legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/build/merges'), loc('tickets', { legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/build/team'), loc('agents', { legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/build/team/a/ag_1'), loc('agents', { nodeId: 'ag_1', legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/build/team/t/t_1'), loc('tickets', { ticketId: 't_1', legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/build/team/cto'), loc('cto', { legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/build'), loc('tickets', { legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/build/nonsense'), loc('tickets', { legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/work'), loc('tickets', { legacy: true }));
  assert.deepEqual(workFromPath('/p/p1/work/a/ag_9'), loc('agents', { nodeId: 'ag_9', legacy: true }));
  // Each redirect lands on the canonical URL.
  for (const old of ['/p/p1/build/overview', '/p/p1/build/merges', '/p/p1/build/team/t/t_1', '/p/p1/build/team/a/ag_1', '/p/p1/build/team/cto']) {
    const w = workFromPath(old)!;
    assert.equal(workFromPath(buildPath(w.projectId, w.tab, w.tab === 'agents' ? w.nodeId : w.ticketId))!.legacy, false, old);
  }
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

const brief = (l: { id: string; status: string; tone: string }) => ({ id: l.id, status: l.status, tone: l.tone });

test('known URLs are a fixed list of patterns; anything else is the not-found page (never another page quietly)', () => {
  for (const ok of ['/', '/usage', '/settings', '/settings/budgets', '/p/p1', '/p/p1/g/g1', '/p/p1/g/g1/d/d1', '/p/p1/inbox', '/p/p1/library',
    '/p/p1/library/sources', '/p/p1/define', '/p/p1/design', '/p/p1/plan', '/p/p1/roadmap', '/p/p1/build', '/p/p1/build/tickets',
    '/p/p1/build/tickets/t/t1', '/p/p1/build/agents/a/n1', '/p/p1/build/cto', '/p/p1/build/merges', '/p/p1/work', '/p/p1/work/a/n1']) assert.ok(isKnownPath(ok), ok);
  for (const bad of ['/p/p1/build/tickets/t1', '/p/p1/nope', '/p/p1/g', '/p/p1/g/g1/x', '/usage/x', '/foo', '/p', '/p/p1/build/tickets/t/t1/extra'])
    assert.equal(isKnownPath(bad), false, bad);
  assert.equal(projectOfPath('/p/p%201/anything'), 'p 1');
  assert.equal(projectOfPath('/usage'), undefined);
});

test('Define: the spec\'s approval state from the explicit document counts; an unapproved draft never shows "approved"', () => {
  assert.deepEqual(brief(defineLine(sum())), { id: 'define', status: 'not started', tone: 'idle' });
  const disc = defineLine(sum({ define: { discussions: { active: 1, ended: 1 } } }));
  assert.equal(disc.status, '2 chapters');
  assert.equal(disc.detail, '2 chapters · no spec yet');
  assert.deepEqual(brief(defineLine(sum({ define: { documents: docs(0, 0, 1) } }))), { id: 'define', status: 'spec draft', tone: 'idle' });
  assert.deepEqual(brief(defineLine(sum({ define: { documents: docs(1) } }))), { id: 'define', status: 'spec approved', tone: 'done' });
  const changed = defineLine(sum({ define: { documents: docs(1, 1) } }));
  assert.deepEqual(brief(changed), { id: 'define', status: 'spec draft', tone: 'idle' });
  assert.equal(changed.detail, '1 spec changed since approval');
  assert.equal(defineLine(sum({ define: { documents: docs(2) } })).status, '2 specs approved');
  // The bug: one approved spec and one never-approved draft read "spec approved". Any draft wins.
  assert.deepEqual(brief(defineLine(sum({ define: { documents: docs(1, 0, 1) } }))), { id: 'define', status: 'spec draft', tone: 'idle' });
  assert.equal(defineLine(sum({ define: { documents: docs(1, 1, 1) } })).status, '2 spec drafts');
});

test('Design: items with a UI waiting for design come first; then a design draft, designed items, the approved design', () => {
  assert.deepEqual(brief(designLine(sum())), { id: 'design', status: 'not started', tone: 'idle' });
  const todo = designLine(sum({ design: { needsDesign: 2, designed: 1 } }));
  assert.deepEqual(brief(todo), { id: 'design', status: '2 to design', tone: 'idle' });
  assert.equal(todo.detail, '2 roadmap items with a UI to design · 1 designed');
  assert.equal(designLine(sum({ design: { documents: docs(0, 0, 1) } })).status, 'design draft');
  assert.equal(designLine(sum({ design: { documents: docs(1, 1, 0), designed: 3 } })).status, 'design draft', 'a changed design is a draft, not designed');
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

test('Plan: steps to mark Ready come first (a neutral fact: only the Inbox\'s count is amber, G13), then blocked steps, then building', () => {
  const p = (o: Partial<StageSummary['plan']>) => planLine(sum({ plan: { byStatus: { specified: 3, ready: 1, in_progress: 1 }, ready: 1, ...o } }));
  assert.deepEqual(brief(p({ toMarkReady: 2, blocked: 1 })), { id: 'plan', status: '2 to mark Ready', tone: 'idle' });
  assert.match(p({ toMarkReady: 2, blocked: 1 }).detail, /2 to mark Ready · 1 blocked/);
  assert.deepEqual(brief(p({ blocked: 1 })), { id: 'plan', status: '1 blocked', tone: 'idle' });
  assert.deepEqual(brief(p({})), { id: 'plan', status: '1 building', tone: 'active' });
  // Anything in the Inbox for Plan still wins (the one sidebar rule).
  assert.equal(stageLines(sum({ plan: { byStatus: { specified: 1 }, toMarkReady: 1 } }), { define: 0, design: 0, plan: 2, build: 0 })[2].status, '2 to you');
});

test('Plan: the technical design comes after building — a draft (changed or never approved), then steps that still need one', () => {
  const tech = (o: Partial<StageSummary['plan']>) => planLine(sum({ plan: { byStatus: { specified: 3, ready: 1 }, ready: 1, ...o } }));
  assert.deepEqual(brief(tech({ needsTechDesign: 2 })), { id: 'plan', status: '2 need tech design', tone: 'idle' });
  assert.equal(tech({ needsTechDesign: 2 }).detail, '4 items · 1 Ready · 2 steps need a technical design');
  assert.deepEqual(brief(tech({ needsTechDesign: 2, documents: { approved: 0, changed: 0, never: 1 } })), { id: 'plan', status: 'tech design draft', tone: 'idle' });
  assert.deepEqual(brief(tech({ documents: { approved: 1, changed: 1, never: 0 } })), { id: 'plan', status: 'tech design draft', tone: 'idle' });
  assert.deepEqual(brief(tech({ needsTechDesign: 1, byStatus: { in_progress: 1 } })), { id: 'plan', status: '1 building', tone: 'active' });
});

test('Build: active agents, open tickets, on/off (what waits for the owner comes from the Inbox count)', () => {
  const b = (o: Partial<StageSummary['build']>) => buildLine(sum({ build: o }));
  assert.deepEqual(brief(b({})), { id: 'build', status: 'off', tone: 'idle' });
  assert.deepEqual(brief(b({ workMode: true, runningAgents: 2 })), { id: 'build', status: '2 agents active', tone: 'active' });
  assert.equal(b({ workMode: true, tickets: { working: 1, merged: 4 } }).status, '1 open ticket');
  assert.equal(b({ workMode: true, tickets: { merged: 2 } }).status, 'on · idle');
});

test('the one sidebar rule: a stage where anything waits for the owner shows the Inbox\'s "n to you"; the fact moves to the tooltip', () => {
  const lines = stageLines(sum({ define: { documents: docs(1) }, build: { workMode: true, runningAgents: 2 } }), { define: 0, design: 0, plan: 0, build: 3 });
  assert.deepEqual(lines.map(brief), [
    { id: 'define', status: 'spec approved', tone: 'done' },
    { id: 'design', status: 'not started', tone: 'idle' },
    { id: 'plan', status: 'no roadmap yet', tone: 'idle' },
    { id: 'build', status: '3 to you', tone: 'attention' },
  ]);
  assert.equal(lines[3].toYou, 3);
  assert.equal(lines[3].detail, '3 items in the Inbox · 2 agents active · 0 open tickets');
  assert.deepEqual(stageLines(sum()).map(l => l.tone), ['idle', 'idle', 'idle', 'idle'], 'no counts loaded: facts only, never amber');
});

test('every status is one short fact (at most STATUS_MAX characters with two-digit counts)', () => {
  const n = 99;
  const cases: StageSummary[] = [
    sum({ define: { documents: docs(n, n, n) } }), sum({ define: { documents: docs(n) } }), sum({ define: { documents: docs(0, 0, n) } }),
    sum({ define: { discussions: { active: n, ended: 0 } } }),
    sum({ design: { needsDesign: n, designed: n } }), sum({ design: { designed: n } }), sum({ design: { documents: docs(0, n) } }),
    sum({ plan: { byStatus: { in_progress: n, ready: n, done: n }, ready: n, readyWaitingOnDependencies: n } }),
    sum({ plan: { byStatus: { ready: n }, ready: n } }), sum({ plan: { byStatus: { done: n } } }), sum({ plan: { byStatus: { specified: n } } }),
    sum({ plan: { byStatus: { specified: n }, toMarkReady: n, blocked: n } }), sum({ plan: { byStatus: { specified: n }, blocked: n } }),
    sum({ plan: { byStatus: { specified: n }, needsTechDesign: n } }), sum({ plan: { byStatus: { specified: n }, documents: docs(0, n, n) } }),
    sum({ plan: { byStatus: { specified: n }, documents: docs(0, 0, n) } }),
    sum({ build: { workMode: true, runningAgents: n } }),
    sum({ build: { workMode: true, tickets: { working: n } } }),
  ];
  const counts = { define: n, design: n, plan: n, build: n };
  for (const c of cases) for (const l of [...stageLines(c), ...stageLines(c, counts)]) assert.ok(l.status.length <= STATUS_MAX, `${l.id}: "${l.status}" is ${l.status.length} characters`);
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
      assert.equal((await lines())[0].status, 'spec draft');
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
