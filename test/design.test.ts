// S3: the Design stage — design discussions (group stage + designer preset), design documents, mockups and approvals.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './app-helpers.ts';
import { FRAME_TTL_MS, MOCKUP_FRAME_CSP, MOCKUP_MAX_BYTES, MockupFrames, renderMockupPage, validateMockupHtml } from '../server/core/mockups.ts';
import { DESIGN_DISCUSSION_NOTE, DESIGNER_ROLE_PROMPT, renderDesignContext } from '../server/core/design.ts';
import { validateVerdict } from '../server/orchestrator/contracts.ts';

const PAGE = (body: string) => `<!doctype html><html><head><style>body{font:16px system-ui}</style></head><body>${body}</body></html>`;

test('group chats have an explicit stage; a design discussion gets the designer preset and copies of the chosen Define participants', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    assert.equal(t.group.stage, 'define', 'existing/new group chats are Define by default');
    await t.api(`/projects/${t.project.id}/orchestrator/settings`, { method: 'PATCH', body: { designer: { model: 'fake-large', effort: 'medium' } } });
    const pm = (await t.api(`/groups/${t.group.id}`)).body.participants.find((p: any) => p.name === 'GPT');
    const r = await t.api(`/projects/${t.project.id}/design-groups`, { method: 'POST', body: { name: 'Screens', topic: 'Week plan', includeParticipantIds: [pm.id] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.group.stage, 'design');
    assert.equal(r.body.discussions[0].topic, 'Week plan');
    const [designer, gpt] = r.body.participants;
    assert.deepEqual([designer.name, designer.handle, designer.provider, designer.model, designer.effort, designer.roleTitle],
      ['Designer', 'Designer', 'claude-cli', 'fake-large', 'medium', 'UI/UX Designer']);
    assert.equal(designer.rolePrompt, DESIGNER_ROLE_PROMPT);
    assert.match(designer.rolePrompt, /WCAG 2\.2 AA/);
    assert.equal(gpt.name, 'GPT');
    assert.notEqual(gpt.id, pm.id, 'participants are copied, not shared');
    // Only participants of this project's Define group chats can be copied.
    const bad = await t.api(`/projects/${t.project.id}/design-groups`, { method: 'POST', body: { includeParticipantIds: [designer.id] } });
    assert.equal(bad.status, 400);
    const groups = (await t.api(`/projects/${t.project.id}`)).body.groups.map((g: any) => [g.name, g.stage]).sort();
    assert.deepEqual(groups, [['Architecture', 'define'], ['Screens', 'design']]);
  } finally { await t.close(); }
});

test('in a design discussion: the design note is in the standing instructions, the living document defaults to kind design, mockups version and snapshot on approval', async () => {
  let step = '';
  const t = await boot(async (_who, req) => {
    const call = (name: string, args: Record<string, unknown>) => req.executeTool!({ id: name, name, arguments: args }).then(r => r.output);
    if (step === 'design') {
      assert.ok(req.instructions!.includes(DESIGN_DISCUSSION_NOTE), 'design discussions get the design note');
      const out: string[] = [];
      out.push(await call('mockup_create', { screen: 'week-plan', title: 'Week plan', html: PAGE('<a data-screen="shopping-list">List</a>') }));
      out.push(await call('create_document', { title: 'Recipe Planner design', markdown: '# Design\n\n## Screens\n- Week plan' }));
      out.push(await call('mockup_create', { screen: 'week-plan', title: 'Week plan', html: PAGE('<a data-screen="shopping-list">List</a>') }));
      out.push(await call('mockup_create', { screen: 'shopping-list', title: 'Shopping list', html: PAGE('<ul><li>Flour</li></ul>') }));
      out.push(await call('mockup_create', { screen: 'week-plan', title: 'Again', html: PAGE('x') }));
      out.push(await call('mockup_create', { screen: 'Bad Slug', title: 'x', html: PAGE('x') }));
      out.push(await call('mockup_create', { screen: 'remote', title: 'x', html: PAGE('<img src="https://example.com/a.png">') }));
      out.push(await call('mockup_create', { screen: 'big', title: 'x', html: PAGE('x'.repeat(MOCKUP_MAX_BYTES)) }));
      out.push(await call('mockup_list', {}));
      return { text: out.join('\n---\n') };
    }
    if (step === 'update') {
      return { text: await call('mockup_update', { screen: 'week-plan', html: PAGE('<a data-screen="shopping-list">Shopping list →</a>'), summary: 'Clearer link' }) };
    }
    if (step === 'define') {
      assert.ok(!req.instructions!.includes(DESIGN_DISCUSSION_NOTE), 'Define discussions do not get it');
      return { text: await call('mockup_list', {}) };
    }
    return { text: 'ok' };
  });
  try {
    await t.api(`/projects/${t.project.id}/orchestrator/settings`, { method: 'PATCH', body: { designer: { model: 'fake-large', effort: null } } });
    const g = (await t.api(`/projects/${t.project.id}/design-groups`, { method: 'POST', body: {} })).body;
    const d = g.discussions[0].id;
    step = 'design';
    await t.say('@Designer draft the screens', d);
    const reply = (await t.api(`/discussions/${d}`)).body.messages.find((m: any) => m.authorKind === 'agent').text as string;
    const parts = reply.split('\n---\n');
    assert.match(parts[0], /no design document yet/);
    assert.match(parts[1], /Created design document/, 'create_document defaults to kind design in a design discussion');
    assert.match(parts[2], /Created screen "week-plan" v1/);
    assert.match(parts[3], /Created screen "shopping-list" v1/);
    assert.match(parts[4], /already exists\. Use mockup_update/);
    assert.match(parts[5], /screen must be a slug/);
    assert.match(parts[6], /references something outside itself/);
    assert.match(parts[7], /a mockup may be at most/);
    assert.match(parts[8], /week-plan: "Week plan" v1 \(never approved\)/);

    const doc = (await t.api(`/projects/${t.project.id}/documents`)).body.documents.find((x: any) => x.discussionId === d);
    assert.equal(doc.kind, 'design');
    // The reply carries chips for the mockup versions its run wrote (the Mockups tab opens them), and the discussion's
    // document says it is a design document (the pane's Mockups tab uses it).
    const dv = (await t.api(`/discussions/${d}`)).body;
    const designReply = dv.messages.find((m: any) => m.authorKind === 'agent');
    assert.deepEqual(designReply.meta.mockupEdits.map((x: any) => [x.screen, x.version, x.created, x.documentId === doc.id]),
      [['week-plan', 1, true, true], ['shopping-list', 1, true, true]]);
    assert.equal(dv.document.kind, 'design');
    let mk = (await t.api(`/documents/${doc.id}/mockups`)).body;
    assert.deepEqual(mk.screens.map((s: any) => [s.screen, s.version, s.changedSinceApproved]), [['week-plan', 1, true], ['shopping-list', 1, true]]);
    assert.equal(mk.approved, null);

    // Approval binds the mockup versions current at that moment.
    const head = (await t.api(`/documents/${doc.id}`)).body.head;
    assert.equal((await t.api(`/documents/${doc.id}/versions/${head.id}/approve`, { method: 'POST', body: {} })).status, 200);
    mk = (await t.api(`/documents/${doc.id}/mockups`)).body;
    assert.deepEqual(mk.approved.mockups.map((m: any) => [m.screen, m.version]), [['week-plan', 1], ['shopping-list', 1]]);
    assert.ok(mk.screens.every((s: any) => s.changedSinceApproved === false));

    step = 'update';
    await t.say('@Designer make the link clearer', d);
    mk = (await t.api(`/documents/${doc.id}/mockups`)).body;
    const upd = (await t.api(`/discussions/${d}`)).body.messages.filter((m: any) => m.authorKind === 'agent').at(-1);
    assert.deepEqual(upd.meta.mockupEdits.map((x: any) => [x.screen, x.version, x.created]), [['week-plan', 2, false]]);
    const wp = mk.screens.find((s: any) => s.screen === 'week-plan');
    assert.deepEqual([wp.version, wp.approvedVersion, wp.changedSinceApproved, wp.versions], [2, 1, true, [2, 1]]);
    assert.match((await t.api(`/documents/${doc.id}/mockups/week-plan/1`)).body.html, />List</, 'older versions stay readable');
    const coverage = (await t.api(`/documents/${doc.id}/versions/${head.id}/mockups`)).body;
    assert.deepEqual(coverage.mockups.map((m: any) => [m.screen, m.version]), [['week-plan', 1], ['shopping-list', 1]], 'the approval still covers v1');

    // Mockups belong to design discussions only.
    step = 'define';
    await t.say('@GPT list mockups');
    const def = (await t.api(`/discussions/${t.discussion.id}`)).body.messages.filter((m: any) => m.authorKind === 'agent').at(-1).text;
    assert.match(def, /belong to design discussions/);

    // The design context a designer reviews against: the linked approved version and the mockups bound to it.
    const ctx = renderDesignContext({ links: [{ type: 'design', ref: doc.id, version: head.number }] }, { artifacts: t.app.artifacts, mockups: t.app.mockups });
    assert.match(ctx, /Recipe Planner design" v1 \(approved\)/);
    assert.match(ctx, /Mockup "week-plan" — "Week plan" v1/);
    assert.doesNotMatch(ctx, /Shopping list →/, 'the unapproved v2 is not what the review compares against');
    assert.match(renderDesignContext({ links: [] }, { artifacts: t.app.artifacts, mockups: t.app.mockups }), /no design link/);
  } finally { await t.close(); }
});

test('mockup HTML: self-contained only (data: URLs allowed), size-capped', () => {
  assert.doesNotThrow(() => validateMockupHtml(PAGE('<img src="data:image/png;base64,AAAA"><div style="background:url(data:image/svg+xml;utf8,x)"></div><a href="#" data-screen="a">a</a>')));
  for (const bad of ['<script src="https://x.test/a.js"></script>', '<link href="//cdn.test/a.css" rel="stylesheet">', '<style>@import "x.css";</style>',
    '<div style="background:url(https://x.test/a.png)"></div>', '<a href="javascript:alert(1)">x</a>', '<form action="http://x.test">']) {
    assert.throws(() => validateMockupHtml(PAGE(bad)), /outside itself/, bad);
  }
  assert.throws(() => validateMockupHtml(''), /non-empty/);
  assert.throws(() => validateMockupHtml('x'.repeat(MOCKUP_MAX_BYTES + 1)), /at most/);
});

test('the designer\'s verdict contract: every finding names a design area; other reviewers cannot send one', () => {
  const f = { file: 'src/App.tsx', line: 3, severity: 'major', summary: 'Focus ring missing on the add button', area: 'accessibility' };
  const v = validateVerdict({ verdict: 'request_changes', findings: [f], flag_for_owner: false, flag_reason: null }, { designAreas: true });
  assert.equal(v.findings[0].area, 'accessibility');
  assert.throws(() => validateVerdict({ verdict: 'request_changes', findings: [{ ...f, area: 'vibes' }], flag_for_owner: false }, { designAreas: true }), /area must be one of/);
  assert.throws(() => validateVerdict({ verdict: 'request_changes', findings: [f], flag_for_owner: false }), /unknown field "area"/);
});

test('the preview page: served on a short-lived link with its own sandboxing policy (never the app\'s), the navigation script first', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    const { artifact } = t.app.artifacts.create({ projectId: t.project.id, title: 'D', content: '# D', kind: 'design', authorKind: 'owner' });
    const m = t.app.mockups.create({ documentId: artifact.id, screen: 'home', title: 'Home', html: PAGE('<a data-screen="home">Home</a>'), authorKind: 'owner' });
    const link = (await t.api(`/mockups/${m.id}/frame`, { method: 'POST', body: {} })).body.url as string;
    assert.match(link, /^\/mockup-frame\/[A-Za-z0-9_-]{32}$/);
    const res = await fetch(`http://127.0.0.1:${t.app.http.port}${link}`);
    assert.equal(res.status, 200);
    const csp = res.headers.get('content-security-policy')!;
    assert.equal(csp, MOCKUP_FRAME_CSP);
    for (const d of ["default-src 'none'", 'sandbox allow-scripts', "frame-ancestors 'self'", "form-action 'none'", 'img-src data:']) assert.ok(csp.includes(d), d);
    assert.doesNotMatch(csp, /https?:|\*|allow-same-origin/);
    const body = await res.text();
    assert.ok(body.indexOf('al-mockup-navigate') < body.indexOf('<style>'), 'the navigation script comes before anything the page declares');
    assert.equal((await fetch(`http://127.0.0.1:${t.app.http.port}/mockup-frame/not-a-ticket`)).status, 404);
    // Issuing a link needs the app token like any API call.
    assert.equal((await fetch(`http://127.0.0.1:${t.app.http.port}/api/mockups/${m.id}/frame`, { method: 'POST' })).status, 401);
    // Links expire.
    const frames = new MockupFrames(t.app.mockups);
    const tk = frames.issue(m.id, 1_000);
    assert.ok(frames.page(tk, 1_000 + FRAME_TTL_MS - 1));
    assert.equal(frames.page(tk, 1_000 + FRAME_TTL_MS + 1), undefined);
  } finally { await t.close(); }
});

test('renderMockupPage puts the navigation script first in <head>, whatever shape the page has', () => {
  assert.match(renderMockupPage('<!doctype html><html><head><title>x</title></head><body>hi</body></html>'), /<head><meta charset="utf-8"><script>[^]*<\/script><title>x/);
  assert.match(renderMockupPage('<html lang="en"><body>hi</body></html>'), /^<html lang="en"><head><meta charset="utf-8"><script>/);
  assert.match(renderMockupPage('<p>hi</p>'), /^<!doctype html><html><head><meta charset="utf-8"><script>[^]*<body><p>hi<\/p><\/body><\/html>$/);
});
