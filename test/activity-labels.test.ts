// Readable activity: every tool's describe() (a table-driven check of each label), storage of full arguments with
// per-field caps, labels re-described with the outcome (versions written, items created), old rows kept raw, the API shape.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boot } from './app-helpers.ts';
import { openDb } from '../server/db/index.ts';
import { buildTools, type AppTool, type ToolCtx } from '../server/core/tools.ts';
import { roadmapTools } from '../server/core/roadmapTools.ts';
import { designTools } from '../server/core/design.ts';
import { chapterSummaryTool } from '../server/core/rooms.ts';
import { Decisions, decisionTool } from '../server/core/decisions.ts';
import { skillTools } from '../server/skills/loader.ts';
import { sourceTools } from '../server/sources/tools.ts';
import { repoToolsFor } from '../server/repos/tools.ts';
import { hashText } from '../server/core/artifacts.ts';
import { ARG_FIELD_CHARS, ActivityRecorder, RESULT_CHARS, RunActivity, capArgs } from '../server/core/activity.ts';
import { VERBS, fallbackLabel, type ToolLabel, type ToolOutcome } from '../server/core/toolLabel.ts';
import { CLAUDE_BUILTIN_TOOLS, describeClaudeTool } from '../server/providers/claude-cli/builtinTools.ts';

const PAGE = (body: string) => `<!doctype html><html><head><style>body{font:16px system-ui}</style></head><body>${body}</body></html>`;
/** The parts of a label a row asserts (verb + the visible text + link kind). */
const shape = (l: ToolLabel | undefined) => l && ({ verb: l.verb, text: [l.noun, l.object, l.detail].filter(Boolean).join(' '), ...(l.note ? { note: l.note } : {}),
  ...(l.link ? { link: l.link.kind } : {}), ...(l.mono ? { mono: true } : {}) });

test('a reply\'s tool calls are stored with their label, full arguments (each string field capped) and an outcome label', async () => {
  let step = '';
  let docId = '';
  const t = await boot((_who, req) => {
    if (step === 'draft') return { reasoning: ['Starting with the week grid.'], toolCalls: [
      { name: 'create_document', arguments: { title: 'Recipe planner design', markdown: '# Design\n\n## Week\nA grid of seven days.' } },
      { name: 'mockup_create', arguments: { screen: 'week', title: 'Week planner', html: PAGE('x'.repeat(3000)) } },
    ], text: 'Drafted.' };
    if (step === 'revise') {
      const head = t.app.artifacts.head(docId);
      return { toolCalls: [
        { name: 'edit_document', arguments: { document_id: docId, section: '', base_hash: hashText(head.content), new_markdown: '# Design\n\n## Week\nSeven columns.', summary: 'Columns, not rows' } },
        { name: 'mockup_update', arguments: { screen: 'week', html: PAGE('<p>v2</p>'), summary: 'Bigger cells' } },
        { name: 'roadmap_add_item', arguments: { level: 'phase', title: 'MVP', reason: 'First release' } },
        { name: 'no_such_tool', arguments: { x: 1 } },
      ], text: 'Revised.' };
    }
    void req;
    return { text: 'ok' };
  });
  try {
    await t.api(`/projects/${t.project.id}/orchestrator/settings`, { method: 'PATCH', body: { designer: { model: 'fake-large', effort: null } } });
    const g = (await t.api(`/projects/${t.project.id}/design-groups`, { method: 'POST', body: {} })).body;
    const d = g.discussions[0].id;
    step = 'draft';
    await t.say('@Designer draft it', d);
    docId = t.app.artifacts.forDiscussion(d)!.id;
    let reply = (await t.api(`/discussions/${d}`)).body.messages.find((m: any) => m.authorKind === 'agent');
    let act = (await t.api(`/runs/${reply.runId}/activity`)).body.entries;
    assert.deepEqual(act.map((e: any) => e.kind), ['reasoning', 'tool_call', 'tool_result', 'tool_call', 'tool_result']);
    // The call is labelled when it starts; the result re-describes it with what the run recorded (version, link).
    assert.deepEqual(shape(act[1].label), { verb: 'create', text: 'design Recipe planner design' });
    assert.deepEqual(act[1].label.forms, ['Create', 'Creating', 'Created']);
    assert.deepEqual(shape(act[2].label), { verb: 'create', text: 'design Recipe planner design v1', link: 'document' });
    assert.equal(act[2].label.link.documentId, docId);
    assert.deepEqual(shape(act[4].label), { verb: 'create', text: 'screen Week planner v1', link: 'mockup' });
    assert.deepEqual(act[4].label.link, { kind: 'mockup', documentId: docId, screen: 'week', version: 1 });
    // Full arguments, not a capped JSON string: short fields whole, the long html cut at its stated cap with its length.
    assert.equal(act[3].args, undefined, 'no legacy string on new rows');
    assert.equal(act[3].input.screen, 'week');
    assert.equal(act[3].input.html.length, ARG_FIELD_CHARS);
    assert.deepEqual(act[3].cut, { html: PAGE('x'.repeat(3000)).length });
    assert.ok(act[1].createdAt && act[2].createdAt, 'times give the duration');

    step = 'revise';
    await t.say('@Designer revise it', d);
    reply = (await t.api(`/discussions/${d}`)).body.messages.filter((m: any) => m.authorKind === 'agent').at(-1);
    act = (await t.api(`/runs/${reply.runId}/activity`)).body.entries;
    const results = act.filter((e: any) => e.kind === 'tool_result');
    assert.deepEqual(results.map((e: any) => shape(e.label)), [
      { verb: 'edit', text: 'Recipe planner design › whole document → v2', note: 'Columns, not rows', link: 'document' },
      { verb: 'update', text: 'screen Week planner → v2', note: 'Bigger cells', link: 'mockup' },
      { verb: 'add', text: 'phase MVP', link: 'roadmap' },
      { verb: 'use', text: 'no_such_tool', mono: true },
    ]);
    const v2 = t.app.artifacts.head(docId);
    assert.equal(results[0].label.link.versionId, v2.id);
    assert.equal(results[2].label.link.itemId, t.app.roadmap.tree(t.project.id)[0].id);
    assert.equal(results[3].ok, false);
  } finally { await t.close(); }
});

test('every app tool has a describe(); the table of labels (call and outcome) for each one', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    const { store, artifacts, kb, roadmap, mockups, sources } = t.app;
    await t.api(`/projects/${t.project.id}/orchestrator/settings`, { method: 'PATCH', body: { designer: { model: 'fake-large', effort: null } } });
    const g = (await t.api(`/projects/${t.project.id}/design-groups`, { method: 'POST', body: {} })).body;
    const d = g.discussions[0].id;
    await t.say('hello', d);
    const msg = store.messages(d)[0];
    const designer = g.participants.find((p: any) => p.name === 'Designer');
    // A real run to record outcomes against.
    await t.say('@Designer hi', d);
    const run = store.messages(d).find(m => m.authorKind === 'agent')!.runId!;
    const ctx: ToolCtx = { projectId: t.project.id, groupId: g.group.id, discussionId: d, participantId: designer.id, runId: run, runKind: 'reply' };
    const repo = { name: 'app', githubRepo: 'acme/app' };
    const tools: AppTool[] = [
      ...buildTools({ store, artifacts, kb }),
      ...roadmapTools({ roadmap, artifacts, kb, store, proposals: t.app.roadmapProposals }), ...designTools({ store, artifacts, mockups }), chapterSummaryTool(store),
      decisionTool({ store, artifacts, decisions: (t.app as any).decisions as Decisions, changed: () => {} }),
      ...skillTools(() => []), ...sourceTools(sources),
      ...repoToolsFor({ repos: { forDiscussion: () => repo } as any, gh: { available: () => true } as any }, { provider: 'chatgpt' }, d),
    ];
    const byName = new Map(tools.map(x => [x.spec.name, x]));
    const run_ = (name: string, a: Record<string, unknown>) => byName.get(name)!.run(a, ctx);

    // Objects the arguments name.
    await run_('create_document', { title: 'Recipe planner design', markdown: '# Design\n\n## Week\nGrid.' });
    const doc = artifacts.forDiscussion(d)!;
    await run_('mockup_create', { screen: 'week', title: 'Week planner', html: PAGE('w') });
    const phase = roadmap.add(t.project.id, { kind: 'owner' }, { level: 'phase', title: 'MVP' });
    const feature = roadmap.add(t.project.id, { kind: 'owner' }, { level: 'feature', parentId: phase.id, title: 'Planner grid' });
    const k = kb.create({ projectId: t.project.id, kind: 'decision', title: 'No partial credit', proposedBy: 'owner' });
    // Proposals from a non-writer member: one the owner accepts (→ v2), one left pending.
    const critic = store.addParticipant({ groupId: g.group.id, name: 'Critic', provider: 'fake', model: 'm' });
    const base = hashText(artifacts.head(doc.id).content);
    const accepted = artifacts.propose({ artifactId: doc.id, sectionPath: '', baseHash: base, newText: '# Design\n\n## Week\nRows.', rationale: 'r', participantId: critic.id });
    const pending = artifacts.propose({ artifactId: doc.id, sectionPath: '', baseHash: base, newText: '# Design\n\n## Week\nCols.', rationale: 'r', participantId: critic.id });
    artifacts.accept(accepted.id);
    // Roadmap proposals from the same non-writer: one decided, one pending.
    const rmAccepted = t.app.roadmapProposals.create({ projectId: t.project.id, groupId: g.group.id, discussionId: d, participantId: critic.id, runId: null,
      tool: 'roadmap_update_item', args: { item_id: feature.id, title: 'Planner grid', reason: 'r' }, rationale: 'r' });
    const rmPending = t.app.roadmapProposals.create({ projectId: t.project.id, groupId: g.group.id, discussionId: d, participantId: critic.id, runId: null,
      tool: 'roadmap_link', args: { item_id: feature.id, type: 'knowledge', ref: k.id, reason: 'r' }, rationale: 'r' });

    type Row = [name: string, args: Record<string, unknown>, outcome: ToolOutcome | undefined, expected: ReturnType<typeof shape>];
    const rows: Row[] = [
      ['search_history', { query: 'rubric' }, undefined, { verb: 'search', text: 'past discussions for “rubric”' }],
      ['read_messages', { ids: [msg.id] }, undefined, { verb: 'read', text: '1 message', link: 'message' }],
      ['read_messages', { ids: ['a', 'b'], context: 2 }, undefined, { verb: 'read', text: '2 messages with 2 around each' }],
      ['list_knowledge', { kind: 'decision', query: 'credit' }, undefined, { verb: 'list', text: 'knowledge · decision · “credit”' }],
      ['read_knowledge', { id: k.id }, undefined, { verb: 'read', text: 'decision No partial credit', link: 'knowledge' }],
      ['read_knowledge', { id: 'kb_missing' }, undefined, { verb: 'read', text: 'knowledge item kb_missing', mono: true }],
      ['list_documents', {}, undefined, { verb: 'list', text: 'documents' }],
      ['read_document', { document_id: doc.id, section: 'Week' }, undefined, { verb: 'read', text: 'Recipe planner design › Week', link: 'document' }],
      ['read_document', { document_id: doc.id, which: 'approved' }, undefined, { verb: 'read', text: 'Recipe planner design (approved version)', link: 'document' }],
      ['edit_document', { document_id: doc.id, section: 'Week', summary: 'Seven columns' }, undefined,
        { verb: 'edit', text: 'Recipe planner design › Week', note: 'Seven columns', link: 'document' }],
      ['edit_document', { document_id: doc.id, section: 'Week' }, { ok: true }, { verb: 'edit', text: 'Recipe planner design › Week → v1', link: 'document' }],
      ['create_document', { title: 'Spec', kind: 'spec' }, undefined, { verb: 'create', text: 'spec Spec' }],
      ['create_document', { title: 'Recipe planner design' }, { ok: true }, { verb: 'create', text: 'design Recipe planner design v1', link: 'document' }],
      ['propose_knowledge', { kind: 'decision', title: 'Weeks start on Monday' }, undefined, { verb: 'propose', text: 'decision Weeks start on Monday' }],
      ['propose_edit', { document_id: doc.id, section: 'Week', rationale: 'Rows read better' }, undefined,
        { verb: 'propose', text: 'edit to Recipe planner design › Week', note: 'Rows read better', link: 'document' }],
      ['propose_edit', { document_id: 'art_missing' }, undefined, { verb: 'propose', text: 'edit to document art_missing', mono: true }],
      ['accept_proposal', { proposal_id: accepted.id }, { ok: true },
        { verb: 'accept', text: 'proposal from Critic for Recipe planner design › whole document → v2', link: 'document' }],
      ['accept_proposal', { proposal_id: 'prop_missing' }, undefined, { verb: 'accept', text: 'proposal prop_missing', mono: true }],
      ['reject_proposal', { proposal_id: pending.id, reason: 'Columns stay' }, undefined,
        { verb: 'reject', text: 'proposal from Critic for Recipe planner design › whole document', note: 'Columns stay', link: 'document' }],
      ['roadmap_read', {}, undefined, { verb: 'read', text: 'roadmap' }],
      ['roadmap_read', { item_id: feature.id }, undefined, { verb: 'read', text: 'feature Planner grid', link: 'roadmap' }],
      ['roadmap_add_item', { level: 'subfeature', parent_id: feature.id, title: 'Drag a recipe' }, undefined,
        { verb: 'add', text: 'subfeature Drag a recipe under Planner grid' }],
      ['roadmap_update_item', { item_id: feature.id, title: 'Grid', acceptance: ['x'] }, undefined,
        { verb: 'update', text: 'feature Planner grid · title, acceptance criteria', link: 'roadmap' }],
      ['roadmap_move_item', { item_id: feature.id, after_id: 'start' }, undefined, { verb: 'move', text: 'feature Planner grid to the top', link: 'roadmap' }],
      ['roadmap_set_status', { item_id: feature.id, status: 'specified' }, undefined, { verb: 'mark', text: 'feature Planner grid specified', link: 'roadmap' }],
      ['roadmap_link', { item_id: feature.id, type: 'design', ref: doc.id, section: 'Week' }, undefined,
        { verb: 'link', text: 'feature Planner grid to design Recipe planner design › Week', link: 'roadmap' }],
      ['roadmap_link', { item_id: feature.id, type: 'knowledge', ref: k.id }, undefined,
        { verb: 'link', text: 'feature Planner grid to knowledge “No partial credit”', link: 'roadmap' }],
      ['roadmap_delete_item', { item_id: feature.id }, undefined, { verb: 'delete', text: 'feature Planner grid' }],
      ['roadmap_delete_item', { item_id: 'rm_missing' }, undefined, { verb: 'delete', text: 'roadmap item rm_missing', mono: true }],
      ['roadmap_propose', { tool: 'roadmap_update_item', arguments: { item_id: feature.id, depends_on: [phase.id] }, rationale: 'Grid needs the MVP shell' }, undefined,
        { verb: 'propose', text: 'roadmap change: update feature Planner grid · dependencies', note: 'Grid needs the MVP shell', link: 'roadmap' }],
      ['roadmap_propose', { tool: 'roadmap_add_item', arguments: { level: 'step', parent_id: feature.id, title: 'Render cells' }, rationale: 'r' }, undefined,
        { verb: 'propose', text: 'roadmap change: add step Render cells under Planner grid', note: 'r' }],
      ['roadmap_accept_proposal', { proposal_id: rmAccepted.id }, { ok: true },
        { verb: 'accept', text: 'roadmap proposal from Critic: update feature Planner grid · title', link: 'roadmap' }],
      ['roadmap_accept_proposal', { proposal_id: 'rmp_missing' }, undefined, { verb: 'accept', text: 'roadmap proposal rmp_missing', mono: true }],
      ['roadmap_reject_proposal', { proposal_id: rmPending.id, reason: 'Not now' }, undefined,
        { verb: 'reject', text: 'roadmap proposal from Critic: link feature Planner grid to knowledge “No partial credit”', note: 'Not now', link: 'roadmap' }],
      ['mockup_list', {}, undefined, { verb: 'list', text: 'mockup screens' }],
      ['mockup_read', { screen: 'week' }, undefined, { verb: 'read', text: 'screen Week planner v1', link: 'mockup' }],
      ['mockup_read', { screen: 'nope' }, undefined, { verb: 'read', text: 'screen nope', mono: true }],
      ['mockup_create', { screen: 'list', title: 'Shopping list' }, undefined, { verb: 'create', text: 'screen Shopping list' }],
      ['mockup_create', { screen: 'week', title: 'Week planner' }, { ok: true }, { verb: 'create', text: 'screen Week planner v1', link: 'mockup' }],
      ['mockup_update', { screen: 'week', summary: 'Bigger cells' }, undefined, { verb: 'update', text: 'screen Week planner', note: 'Bigger cells' }],
      ['chapter_summary', { title: 'Week grid', summary: '…' }, undefined, { verb: 'propose', text: 'chapter title and summary “Week grid”' }],
      ['request_decision', { question: 'Which day starts the week?', options: [{ label: 'Monday' }, { label: 'Sunday' }] }, undefined,
        { verb: 'request', text: 'decision Which day starts the week? · 2 options' }],
      ['request_decision', { question: 'Monday or Sunday?', same_as: 'dec_missing' }, undefined,
        { verb: 'request', text: 'decision Monday or Sunday? · same as dec_missing' }],
      ['activate_skill', { name: 'review' }, undefined, { verb: 'load', text: 'skill review', mono: true }],
      ['read_skill_resource', { name: 'review', path: 'checklist.md' }, undefined, { verb: 'read', text: 'checklist.md from skill review', mono: true }],
      ['list_sources', {}, undefined, { verb: 'list', text: 'sources' }],
      ['search_sources', { query: 'IRT' }, undefined, { verb: 'search', text: 'sources for “IRT”' }],
      ['read_source', { source_id: 'src_x', locator: 'p. 12' }, undefined, { verb: 'read', text: 'source src_x › p. 12', mono: true }],
      ['repo_tree', {}, undefined, { verb: 'list', text: 'files in repository root' }],
      ['repo_grep', { pattern: 'useStore', path: 'web/src' }, undefined, { verb: 'search', text: 'web/src for “useStore”', mono: true }],
      ['repo_read', { path: 'web/src/store.ts', start_line: 10, end_line: 40 }, undefined, { verb: 'read', text: 'web/src/store.ts lines 10–40', mono: true }],
      ['gh_list_issues', {}, undefined, { verb: 'list', text: 'GitHub issues · open' }],
      ['gh_list_prs', { state: 'closed' }, undefined, { verb: 'list', text: 'GitHub pull requests · closed' }],
      ['gh_get_issue', { number: 41 }, undefined, { verb: 'read', text: 'issue #41', link: 'url', mono: true }],
    ];
    for (const [name, a, outcome, expected] of rows) {
      const tool = byName.get(name);
      assert.ok(tool, `${name} is a tool`);
      const l = tool.describe(a, ctx, outcome);
      assert.deepEqual(shape(l), expected, name);
      assert.deepEqual(l.forms, VERBS[l.verb], `${name}: forms come from the verb table`);
    }
    assert.deepEqual(byName.get('gh_get_issue')!.describe({ number: 41 }, ctx).link, { kind: 'url', href: 'https://github.com/acme/app/issues/41' });
    // Every tool the app offers has at least one row above (a new tool without one fails here).
    const covered = new Set(rows.map(r => r[0]));
    assert.deepEqual(tools.map(x => x.spec.name).filter(n => !covered.has(n)), []);
  } finally { await t.close(); }
});

test('Claude Code\'s own tools: a fixed table; paths shown relative to the checkout; unknown names are left to the fallback', () => {
  const repoDir = '/data/repos/app';
  const rows: [string, Record<string, unknown>, ReturnType<typeof shape>][] = [
    ['Read', { file_path: '/data/repos/app/web/src/store.ts', offset: 10, limit: 40 }, { verb: 'read', text: 'web/src/store.ts lines 10–49', mono: true }],
    ['Read', { file_path: '/etc/hosts' }, { verb: 'read', text: '/etc/hosts', mono: true }],
    ['Grep', { pattern: 'openMockup', path: '/data/repos/app/web' }, { verb: 'search', text: 'web for “openMockup”', mono: true }],
    ['Grep', { pattern: 'TODO', glob: '*.ts' }, { verb: 'search', text: 'repository for “TODO” in *.ts' }],
    ['Glob', { pattern: '**/*.css' }, { verb: 'find', text: 'files matching “**/*.css”' }],
    ['LS', { path: repoDir }, { verb: 'list', text: 'files in .', mono: true }],
    ['Edit', { file_path: '/data/repos/app/a.ts' }, { verb: 'edit', text: 'a.ts', mono: true }],
    ['MultiEdit', { file_path: '/data/repos/app/a.ts', edits: [{}, {}] }, { verb: 'edit', text: 'a.ts · 2 changes', mono: true }],
    ['Write', { file_path: '/data/repos/app/b.ts' }, { verb: 'write', text: 'b.ts', mono: true }],
    ['NotebookEdit', { notebook_path: '/data/repos/app/n.ipynb' }, { verb: 'edit', text: 'notebook n.ipynb', mono: true }],
    ['Bash', { command: 'npm test\nmore', description: 'Run the tests' }, { verb: 'run', text: 'npm test', note: 'Run the tests', mono: true }],
    ['BashOutput', { bash_id: 'b1' }, { verb: 'read', text: 'output of shell b1', mono: true }],
    ['KillShell', { shell_id: 'b1' }, { verb: 'stop', text: 'shell b1', mono: true }],
    ['KillBash', { shell_id: 'b1' }, { verb: 'stop', text: 'shell b1', mono: true }],
    ['WebFetch', { url: 'https://example.com/a' }, { verb: 'fetch', text: 'https://example.com/a', link: 'url', mono: true }],
    ['WebSearch', { query: 'IRT models' }, { verb: 'search', text: 'the web for “IRT models”' }],
    ['Task', { description: 'Survey the store', subagent_type: 'Explore' }, { verb: 'delegate', text: 'Survey the store to Explore' }],
    ['Agent', { description: 'Survey the store' }, { verb: 'delegate', text: 'Survey the store' }],
    ['TodoWrite', { todos: [{}, {}, {}] }, { verb: 'update', text: 'task list · 3 items' }],
    ['Skill', { skill: 'pdf' }, { verb: 'load', text: 'skill pdf', mono: true }],
    ['ToolSearch', { query: 'slack' }, { verb: 'search', text: 'tools for “slack”' }],
    ['ExitPlanMode', {}, { verb: 'propose', text: 'a plan' }],
  ];
  for (const [name, a, expected] of rows) assert.deepEqual(shape(describeClaudeTool({ id: 'x', name, arguments: a }, { repoDir })), expected, name);
  assert.deepEqual(Object.keys(CLAUDE_BUILTIN_TOOLS).filter(n => !rows.some(r => r[0] === n)), [], 'every table entry has a row');
  assert.equal(describeClaudeTool({ id: 'x', name: 'Unknown', arguments: {} }, {}), undefined);
  assert.equal(describeClaudeTool({ id: 'x', name: 'toString', arguments: {} }, {}), undefined, 'own keys only');
  assert.deepEqual(shape(fallbackLabel('Unknown')), { verb: 'use', text: 'Unknown', mono: true });
});

test('arguments are capped per string field (with the full length recorded); results at RESULT_CHARS with their length', () => {
  const cut: Record<string, number> = {};
  const out = capArgs({ title: 'Week', html: 'h'.repeat(ARG_FIELD_CHARS + 5), acceptance: ['ok', 'a'.repeat(ARG_FIELD_CHARS + 1)], n: 3, on: true }, cut) as any;
  assert.deepEqual(cut, { html: ARG_FIELD_CHARS + 5, 'acceptance.1': ARG_FIELD_CHARS + 1 });
  assert.equal(out.title, 'Week');
  assert.equal(out.html.length, ARG_FIELD_CHARS);
  assert.deepEqual([out.acceptance[0], out.acceptance[1].length, out.n, out.on], ['ok', ARG_FIELD_CHARS, 3, true]);

  const db = openDb(':memory:');
  db.exec('PRAGMA foreign_keys = OFF');
  const store = new RunActivity(db);
  const rec = new ActivityRecorder({ store, runId: 'r1', emit: () => {}, describe: (c, o) => ({ ...fallbackLabel(c.name), detail: o ? (o.ok ? 'ok' : 'failed') : 'running' }) });
  rec.toolCall({ id: 'c1', name: 'thing', arguments: '{"a":"b"}' });
  rec.toolResult({ callId: 'c1', output: 'r'.repeat(RESULT_CHARS + 10) });
  rec.toolCall({ id: 'c2', name: 'bad', arguments: 'not json' });
  rec.toolResult({ callId: 'c2', output: 'nope', isError: true });
  rec.toolResult({ callId: 'c9', output: 'orphan' });
  const [call, result, call2, result2, orphan] = store.list('r1');
  assert.deepEqual(call.input, { a: 'b' }, 'JSON-string arguments are stored as an object');
  assert.equal(call.label!.detail, 'running');
  assert.equal(result.text!.length, RESULT_CHARS);
  assert.equal(result.textLength, RESULT_CHARS + 10);
  assert.equal(result.label!.detail, 'ok');
  assert.equal(call2.input, 'not json', 'unparsable arguments are kept as text');
  assert.equal(result2.label!.detail, 'failed');
  assert.equal(orphan.label, undefined, 'a result without its call has no label');
});

test('rows recorded before labels keep their raw arguments string (the client shows them as before)', async () => {
  const t = await boot(() => ({ text: 'ok' }));
  try {
    await t.say('@GPT hi');
    const reply = (await t.api(`/discussions/${t.discussion.id}`)).body.messages.find((m: any) => m.authorKind === 'agent');
    t.app.engine.activity.insert(reply.runId, 1, 'tool_call', { callId: 'old', name: 'mockup_create', args: '{"screen":"week","title":"Week planner","html":"<!doctype' });
    t.app.engine.activity.insert(reply.runId, 2, 'tool_result', { callId: 'old', ok: true, text: 'Created screen "week" v1' });
    const act = (await t.api(`/runs/${reply.runId}/activity`)).body.entries;
    assert.deepEqual(act.map((e: any) => [e.kind, e.name ?? null, e.args ?? null, e.label ?? null, e.input ?? null]), [
      ['tool_call', 'mockup_create', '{"screen":"week","title":"Week planner","html":"<!doctype', null, null],
      ['tool_result', null, null, null, null],
    ]);
  } finally { await t.close(); }
});
