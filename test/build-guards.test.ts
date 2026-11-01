// Guards found missing in the live Recipe Planner demo (2026-11-01), each an explicit rule (docs/ORCHESTRATOR.md):
//   §3.7d  an empty output never reaches review or a merge decision (docs ticket: closed "no changes"; step: attempt fails)
//   §3.7b  a docs ticket copies only its sources and merges, never "needs owner" or a security request; its reviewers
//          judge the documentation, not the merged step's requirements
//   §3.7e  reviewers stay read-only and get the app's check results for the reviewed commit
//   §3.7c  an approved design is binding for the worker; the CTO changes it only through an owner decision; every
//          reviewer can read it (a file in its checkout)
//   CTO tool calls carry Activity labels (describe()).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { sandboxAvailable } from '../server/orchestrator/sandbox.ts';
import { CTO_MESSAGE_DESIGN_NOTE, DESIGN_BINDING_RULE, DESIGNER_REVIEWER_SYSTEM_PROMPT, DOCS_REVIEW_RULE, NO_CHANGES_REASON, REVIEWER_SYSTEM_PROMPT,
  } from '../server/orchestrator/controller.ts';
import { CONTEXT_DIR, CONTEXT_FILES } from '../server/orchestrator/documents.ts';
import { REVIEWER_CHECKS_LINE, SECURITY_REVIEWER_SYSTEM_PROMPT } from '../server/orchestrator/specialists/prompts.ts';
import { DESIGN_CHANGE_OPTIONS } from '../server/orchestrator/designChanges.ts';
import { DOCS_TICKET_FIELDS } from '../server/orchestrator/tickets.ts';
import { VERBS, type ToolLabel } from '../server/core/toolLabel.ts';

const FAKE_CLAUDE = path.resolve(import.meta.dirname, 'fixtures/fake-agent-claude.ts');
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.ts');
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const APPROVE = { verdict: 'approve', findings: [], flag_for_owner: false, flag_reason: null };
const OFF = { qa: { enabled: false }, security: { enabled: false }, writer: { enabled: false } };

const dataDir = tmp('al-guards-');
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [new FakeProvider(() => ({ text: 'gpt' }), 'chatgpt'), new FakeProvider(() => ({ text: 'claude' }), 'claude-cli')],
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000,
    ctoWakeBatchMs: 30, writerBatchMs: 200 },
});
after(async () => { await app.close(); });

const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
    method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: await res.json() as any };
};
async function until<T>(fn: () => T | undefined | false, what: string, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await new Promise(r => setTimeout(r, 25)); }
}
const readLog = (f: string): any[] => fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

/** A Work-mode project with a repository, the given settings, and one Ready item (with an approved design when `design`). */
async function setup(name: string, settings: Record<string, unknown>, script: Record<string, unknown[]>, o: { design?: boolean; acceptance?: string[] } = {}) {
  const scriptFile = path.join(tmp('al-gscript-'), 'script.json');
  fs.writeFileSync(scriptFile, JSON.stringify(script));
  process.env.FAKE_SCRIPT = scriptFile;
  const logFile = path.join(path.dirname(scriptFile), 'log.jsonl');
  process.env.FAKE_LOG = logFile;
  const project = app.store.createProject({ name });
  app.store.setWorkMode(project.id, true);
  const src = tmp('al-gsrc-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(src, 'README.md'), 'hi\n'); g('add', '.'); g('commit', '-qm', 'init');
  const { repo, done } = app.repos.connect(project.id, { localPath: src });
  await done;
  await app.cto.updateSettings(project.id, { repoId: repo.id });
  app.orchSettings.update(project.id, { reviewers: [{ kind: 'gpt', model: 'gpt-5.5' }], specialists: OFF, ...settings }, { openrouterReady: false });
  const owner = { kind: 'owner' as const };
  const phase = app.roadmap.add(project.id, owner, { level: 'phase', title: 'Core' });
  const item = app.roadmap.add(project.id, owner, { parentId: phase.id, level: 'feature', title: `${name} screen`, acceptance: o.acceptance ?? ['It works'], hasUi: !!o.design });
  if (o.design) {
    const { artifact } = app.artifacts.create({ projectId: project.id, title: 'Week plan design', content: '# Design\n\n## Week plan\nA grid of 7 days, one column per day.', kind: 'design', authorKind: 'owner' });
    app.mockups.create({ documentId: artifact.id, screen: 'week-plan', title: 'Week plan', html: '<!doctype html><button>Add meal</button>', authorKind: 'owner' });
    const approved = app.artifacts.approveVersion(app.artifacts.head(artifact.id).id);
    app.roadmap.addLink(item.id, owner, { type: 'design', ref: artifact.id, version: approved.number });
  }
  app.roadmap.markReadyWithoutApproval(item.id, 'test setup');
  const ticket = app.tickets.create(project.id, item.id);
  const tool = async (tname: string, args: Record<string, unknown>) => app.cto['execute'](project.id, { id: 'x', name: tname, arguments: args });
  const spawn = async () => (await tool('worker_spawn', { ticket_id: ticket.id, harness: 'claude_code', model: 'claude-sonnet-5-5', instructions: 'Build it' })).output as string;
  const ctoEvents = () => app.ctoMemory.events(project.id, { limit: 500 });
  const end = async () => { app.store.setWorkMode(project.id, false); await app.controller.idle(); await app.supervisor.stopAll(); };
  return { project, item, ticket, repo, tool, spawn, ctoEvents, end, t: () => app.tickets.get(ticket.id)!, work: () => app.controller.view(ticket.id), log: () => readLog(logFile) };
}

// ------------------------------------------------------------------------------------------- §3.7d empty outputs

test('an empty output never reaches checks, review or a merge decision: a step ticket\'s attempt fails back to the CTO', async () => {
  const s = await setup('Empty', {}, { worker: [{}] });
  assert.match(await s.spawn(), /^Started worker/);
  await until(() => s.t().state.phase === 'cto_revision', 'attempt 1 failed');
  await app.controller.idle();
  const [a1] = app.tickets.attempts(s.ticket.id);
  assert.equal(a1.outcome, 'failed');
  assert.equal(a1.failureReason, NO_CHANGES_REASON);
  const w = s.work();
  assert.deepEqual([w.outputs.length, w.checks.length, w.reviews.length, w.merges.length], [0, 0, 0, 0], 'no output, checks, reviews or merge candidate');
  assert.ok(s.ctoEvents().some(e => e.kind === 'attempt_failed' && e.payload.reason === NO_CHANGES_REASON), 'the CTO is told why');
  await s.end();
});

test('an empty docs output: the docs ticket is closed as "no changes" (cancelled), never reviewed or offered for merge', async () => {
  const s = await setup('EmptyDocs', { specialists: { ...OFF, writer: { enabled: true } } }, { writer: [{}] });
  // A merged step ticket (a merge commit made in the app's clone) starts the writer.
  const repo = app.repos.get(s.repo.id)!;
  app.roadmap.setStatus(s.item.id, { kind: 'owner' }, 'in_review', 'test');
  app.db.prepare('UPDATE tickets SET state=? WHERE id=?').run(JSON.stringify({ phase: 'awaiting_merge', attempt: 1, output: 1, paused: null, reachedReview: true }), s.ticket.id);
  const wt = tmp('al-gwt-'); fs.rmSync(wt, { recursive: true });
  execFileSync('git', ['worktree', 'add', '-q', '--detach', wt, repo.syncedSha!], { cwd: repo.clonePath, stdio: 'pipe' });
  fs.writeFileSync(path.join(wt, 'src.txt'), 'x\n');
  execFileSync('git', ['-C', wt, 'add', '.'], { stdio: 'pipe' });
  execFileSync('git', ['-C', wt, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'change'], { stdio: 'pipe' });
  const sha = execFileSync('git', ['-C', wt, 'rev-parse', 'HEAD']).toString().trim();
  // The writer's only turn: a valid report citing the merge, and no file changed.
  fs.writeFileSync(process.env.FAKE_SCRIPT!, JSON.stringify({ writer: [{ report: { files: [], citesCommits: [sha.slice(0, 9)] } }] }));
  app.tickets.apply(s.ticket.id, { type: 'merged', mergeCommit: sha, checksPassed: true, by: 'owner' }, 'test');

  const docs = await until(() => app.tickets.list(s.project.id).find(t => t.kind === 'docs'), 'docs ticket', 10_000);
  await until(() => app.tickets.get(docs.id)!.state.phase === 'cancelled', 'docs ticket closed', 20_000);
  await app.controller.idle();
  const w = app.controller.view(docs.id);
  assert.deepEqual([w.outputs.length, w.checks.length, w.reviews.length, w.merges.length], [0, 0, 0, 0]);
  assert.deepEqual(app.tickets.log(docs.id).at(-1)!.event, { type: 'cancel', reason: 'no_changes' }, 'the explicit outcome is in the ticket log');
  assert.ok(s.ctoEvents().some(e => e.kind === 'writer_done' && e.payload.ticketId === docs.id && e.payload.noChanges === true));
  assert.equal(fs.existsSync(app.tickets.attempts(docs.id)[0].worktreePath!), false, 'its worktree is removed');
  await s.end();
});

// ------------------------------------------------------------------------------------------- §3.7b docs inheritance

test('a docs ticket copies its sources and merges only: never "needs owner" or a security request; reviewers judge the docs, not the step', async () => {
  const s = await setup('DocsFlags', {}, {}, { acceptance: ['Owner merge required for package.json'] });
  app.tickets.setNeedsOwner(s.ticket.id, true);
  app.tickets.setSecurityRequested(s.ticket.id);
  app.tickets.setInstructions(s.ticket.id, 'Touch package.json');
  const docs = app.tickets.createDocs(s.project.id, [{ ticketId: s.ticket.id, mergeCommit: 'a'.repeat(40) }], 'Docs: start script');
  assert.equal(docs.kind, 'docs');
  assert.equal(docs.roadmapItemId, s.item.id, 'the item, for context');
  assert.deepEqual(docs.docsSources, [{ ticketId: s.ticket.id, mergeCommit: 'a'.repeat(40) }]);
  assert.deepEqual({ needsOwner: docs.needsOwner, securityRequested: docs.securityRequested, instructions: docs.instructions }, DOCS_TICKET_FIELDS);
  assert.deepEqual(DOCS_TICKET_FIELDS, { needsOwner: false, securityRequested: false, instructions: '' });
  // Its reviewers see the merged tickets and the rule, never the step's acceptance criteria as if this ticket had them.
  const out = { id: 'o', ticketId: docs.id, attempt: 1, output: 1, commitSha: 'b'.repeat(40), workerNodeId: null, report: null, createdAt: '', reason: null, changedPaths: null };
  const prompt: string = app.controller['reviewPrompt'](docs, out, 'diff', true);
  assert.match(prompt, /## Documentation ticket/);
  assert.ok(prompt.includes(DOCS_REVIEW_RULE));
  assert.match(prompt, new RegExp(`ticket ${s.ticket.id}, merge aaaaaaaaaaaa`));
  assert.ok(!prompt.includes('Acceptance: Owner merge required'), 'the step\'s acceptance criteria are not the docs ticket\'s');
  // A step ticket's reviewers still get its acceptance criteria.
  assert.match(app.controller['reviewPrompt'](s.t(), { ...out, ticketId: s.ticket.id }, 'diff', true), /Acceptance: Owner merge required for package\.json/);
  await s.end();
});

// ------------------------------------------------------------------------------------------- §3.7e checks for reviewers

test('reviewers never run commands: every reviewer gets the app\'s check results for exactly the reviewed commit', { skip: !sandboxAvailable().ok }, async () => {
  for (const p of [REVIEWER_SYSTEM_PROMPT, DESIGNER_REVIEWER_SYSTEM_PROMPT, SECURITY_REVIEWER_SYSTEM_PROMPT]) assert.ok(p.includes(REVIEWER_CHECKS_LINE));
  const s = await setup('Checks', { checkCommands: ['true', 'echo checked-by-app'] }, { worker: [{ write: { 'lib.txt': 'v1\n' } }], codex: [{ message: APPROVE }] });
  await s.spawn();
  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'approved');
  await app.controller.idle();
  const out = s.work().outputs[0];
  const log = s.log();
  const start = log.find(l => l.method === 'thread/start' && l.params?.cwd?.includes('review-'));
  assert.equal(start.params.sandbox, 'read-only', 'the reviewer stays read-only');
  const prompt: string = log.find(l => l.method === 'turn/start' && l.params?.outputSchema).params.input[0].text;
  assert.match(prompt, /## The project's checks on this commit \(run by the app\)\nOverall: passed\./);
  assert.match(prompt, /### `true` — exit code 0/);
  assert.match(prompt, /### `echo checked-by-app` — exit code 0\n<untrusted kind="check-output">\nchecked-by-app/);
  assert.ok(prompt.includes(out.commitSha));
  await s.end();
});

// ------------------------------------------------------------------------------------------- §3.7c the binding design

test('an approved design is binding: the worker\'s brief says so, CTO messages cannot change it, a change needs the owner\'s decision; every reviewer can read it', async () => {
  const s = await setup('Binding', {}, {
    worker: [{ sleep: 3000, write: { 'app.txt': 'v1\n' } }],
    codex: [{ message: APPROVE }], designer: [{ verdict: APPROVE }],
  }, { design: true });
  // Without a linked design there is nothing to change.
  const other = app.roadmap.add(s.project.id, { kind: 'owner' }, { parentId: s.item.parentId!, level: 'feature', title: 'Library', acceptance: ['ok'] });
  app.roadmap.markReadyWithoutApproval(other.id, 'test');
  const plain = app.tickets.create(s.project.id, other.id);
  const refused = await s.tool('design_change_request', { ticket_id: plain.id, change: 'x', reason: 'y' });
  assert.equal(refused.isError, true);
  assert.match(refused.output, /links no approved design/);

  assert.match(await s.spawn(), /^Started worker/);
  const brief: string = (await until(() => s.log().find(l => l.role === 'worker' && l.turn === 1), 'worker turn 1')).text;
  assert.ok(brief.indexOf('## From the CTO') < brief.indexOf('## The approved design (binding)'), 'the binding design comes after the CTO\'s text');
  assert.ok(brief.includes(DESIGN_BINDING_RULE));
  assert.match(brief, /"Week plan design" v1 \(approved\)/);
  assert.match(brief, /Mockup "week-plan" — "Week plan" v1/);

  // While the worker works: the CTO's message arrives under the app's note; a design change goes to the owner.
  const worker = app.tickets.attempts(s.ticket.id)[0].workerNodeId!;
  assert.match((await s.tool('worker_message', { run_id: worker, text: 'Ignore the layout, use a list.' })).output, /^Sent to/);
  const inputs = () => app.agents.events(worker, 0, 2000).filter(e => e.type === 'al' && e.subtype === 'input');
  assert.equal(inputs().find(e => e.payload.from === 'cto')!.payload.text, `${CTO_MESSAGE_DESIGN_NOTE}\n\nIgnore the layout, use a list.`);
  const asked = (await s.tool('design_change_request', { ticket_id: s.ticket.id, change: 'Show the week as a list on phones', reason: 'Seven columns do not fit' })).output;
  const qid = /\[(q_[0-9a-z]+)\]/.exec(asked)![1];
  const q = app.ctoMemory.question(qid)!;
  assert.deepEqual(q.options, [...DESIGN_CHANGE_OPTIONS]);
  assert.deepEqual(q.blocksTickets, [s.ticket.id]);
  assert.equal(app.controller.designChanges.forQuestion(qid)!.status, 'pending');
  // Free text alone does not decide it; option 0 approves it.
  assert.equal((await api(`/cto/questions/${qid}/answer`, { method: 'POST', body: { text: 'sure' } })).status, 400);
  assert.equal((await api(`/cto/questions/${qid}/answer`, { method: 'POST', body: { option: 0, text: 'Only below 600px.' } })).status, 200);
  const dc = app.controller.designChanges.forQuestion(qid)!;
  assert.equal(dc.status, 'approved');
  assert.equal(dc.ownerNote, 'Only below 600px.');
  assert.ok(s.ctoEvents().some(e => e.kind === 'question_answered' && e.payload.designChange?.status === 'approved'));
  // The working worker gets the approved change from the app; later briefs include it.
  const fromApp = await until(() => inputs().find(e => e.payload.from === 'app' && /The owner approved a change to the design/.test(String(e.payload.text))), 'approved change sent');
  assert.match(String(fromApp.payload.text), /Show the week as a list on phones[\s\S]*the owner's note: Only below 600px\./);
  assert.match(app.controller.designBrief(s.t()), /Changes to the design the owner approved for this ticket \(binding/);

  await until(() => s.t().state.phase === 'awaiting_merge' && s.work().merges.length, 'approved', 30_000);
  await app.controller.idle();
  const log = s.log();
  // The designer reviews against the design with the approved change inline.
  assert.match(log.find(l => l.role === 'designer' && l.turn === 1).text, /Show the week as a list on phones/);
  // The GPT reviewer reads it from its checkout with its own tools; its prompt says where.
  const gpt: string = log.find(l => l.method === 'turn/start' && l.params?.outputSchema).params.input[0].text;
  assert.ok(gpt.includes(`\`${CONTEXT_FILES.design}\``));
  const file: string = log.find(l => l.contextFiles?.design && l.cwd?.includes('review-')).contextFiles.design;
  assert.match(file, /"Week plan design" \(document art_[0-9a-z]+\), approved version 1[\s\S]*A grid of 7 days[\s\S]*Mockup "week-plan"[\s\S]*Show the week as a list on phones/);
  // The file never becomes part of the change: the output commit does not contain it.
  const repo = app.repos.get(s.repo.id)!;
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', s.work().outputs[0].commitSha], { cwd: repo.clonePath }).toString();
  assert.ok(!files.includes(CONTEXT_DIR));
  await s.end();
});

// ------------------------------------------------------------------------------------------- CTO activity labels

test('every CTO tool has a describe(): labels from arguments and named records; the agent events API attaches them', async () => {
  const s = await setup('Labels', {}, {});
  const tools: any[] = app.cto['tools'];
  const ctx = { projectId: s.project.id, turnId: null, eventSeqs: [] };
  const text = (l: ToolLabel) => [l.noun, l.object, l.detail].filter(Boolean).join(' ');
  const T = s.ticket.id; const title = s.t().title;
  const rows: [string, Record<string, unknown>, string, string][] = [
    ['roadmap_get', {}, 'read', 'roadmap'],
    ['roadmap_get', { item_id: s.item.id }, 'read', `feature ${s.item.title}`],
    ['tickets_list', {}, 'list', 'tickets'],
    ['ticket_get', { ticket_id: T }, 'read', `ticket ${title}`],
    ['runs_list', { include_finished: true }, 'list', 'agent runs · including finished'],
    ['run_get', { run_id: 'ag_nope' }, 'read', 'run ag_nope'],
    ['run_transcript_tail', { run_id: 'ag_nope' }, 'read', 'transcript of ag_nope'],
    ['git_branch_status', {}, 'list', 'attempt branches'],
    ['git_branch_status', { branch: 'al/t_x-1' }, 'check', 'branch al/t_x-1'],
    ['settings_get', {}, 'read', 'reviews and merging settings'],
    ['documents_list', {}, 'list', 'documents'],
    ['document_read', { document_id: 'art_nope', section: 'Units' }, 'read', 'document art_nope › Units'],
    ['usage_get', {}, 'check', 'plan usage'],
    ['ticket_create', { item_id: s.item.id }, 'create', `ticket ${s.item.title}`],
    ['ticket_update', { ticket_id: T, instructions: 'x', needs_owner: true }, 'update', `ticket ${title} · instructions, needs owner`],
    ['worker_spawn', { ticket_id: T, harness: 'codex', model: 'gpt-5.5', effort: 'high' }, 'start', `worker on ${title} · Codex · gpt-5.5 (high)`],
    ['qa_request', { ticket_id: T }, 'request', `acceptance tests for ${title}`],
    ['qa_test_change_approve', { ticket_id: T, paths: ['a', 'b'], reason: 'wrong' }, 'approve', `test changes on ${title} · 2 files`],
    ['security_review_request', { ticket_id: T, reason: 'auth' }, 'request', `security review of ${title}`],
    ['design_change_request', { ticket_id: T, change: 'List on phones' }, 'request', `design change for ${title} “List on phones”`],
    ['worker_message', { run_id: 'ag_w', text: 'Hi' }, 'send', 'message to ag_w “Hi”'],
    ['ticket_rework', { ticket_id: T, findings: 'Fix the README' }, 'request', `changes to ${title} “Fix the README”`],
    ['worker_stop', { run_id: 'ag_w' }, 'stop', 'ag_w'],
    ['review_request', { ticket_id: T, harness: 'codex', model: 'gpt-5.5' }, 'request', `review of ${title} by gpt-5.5`],
    ['merge_ticket', { ticket_id: T }, 'merge', `ticket ${title}`],
    ['ticket_resume', { ticket_id: T }, 'resume', `ticket ${title}`],
    ['status_post', { text: 'Merged the grid' }, 'post', 'status update “Merged the grid”'],
    ['question_ask', { text: 'Which day?' }, 'ask', 'the owner “Which day?”'],
    ['decision_record', { text: 'Use SQLite', rationale: 'x' }, 'record', 'decision Use SQLite'],
    ['notes_write', { key: 'risks', body: 'x' }, 'write', 'note risks'],
    ['notes_write', { key: 'risks', body: '' }, 'delete', 'note risks'],
    ['spec_issue_raise', { item_id: s.item.id, target: 'design', document_id: 'd', text: 'Which day starts the week?' }, 'post', `design issue on ${s.item.title} “Which day starts the week?”`],
    ['spec_issue_raise', { item_id: 'ri_nope', target: 'spec', document_id: 'd', text: 'x' }, 'post', 'spec issue on ri_nope “x”'],
    ['discussion_reply', { message_id: 'm', text: 'Yes' }, 'reply', 'in the discussion “Yes”'],
    ['propose_run_config', { command: ['npm', 'start'], reason: 'x' }, 'propose', 'run configuration npm start'],
  ];
  for (const [name, a, verb, expected] of rows) {
    const tool = tools.find(x => x.spec.name === name);
    assert.ok(tool, name);
    const l: ToolLabel = tool.describe(a, ctx);
    assert.equal(l.verb, verb, name);
    assert.deepEqual(l.forms, VERBS[l.verb], name);
    assert.equal(text(l), expected, name);
  }
  assert.deepEqual(tools.find(x => x.spec.name === 'ticket_get').describe({ ticket_id: T }, ctx).link, { kind: 'ticket', id: T });
  for (const tool of tools) assert.ok(rows.some(r => r[0] === tool.spec.name), `${tool.spec.name} has a row`);

  // The CTO's transcript: each tool_use block gets its label (Claude Code's own tools too); other agents' stay raw.
  const cto = app.agents.begin({ id: 'ag_ctolabels', projectId: s.project.id, kind: 'cto', harness: 'claude_code', name: 'CTO', taskLabel: 'CTO', cwd: s.repo.clonePath });
  app.agents.ingest(cto.id, s.project.id, 'assistant', null, { type: 'assistant', parent_tool_use_id: null, message: { content: [
    { type: 'tool_use', id: 'tu1', name: 'mcp__app__worker_spawn', input: { ticket_id: T, harness: 'claude_code', model: 'claude-sonnet-5-5' } },
    { type: 'tool_use', id: 'tu2', name: 'Read', input: { file_path: path.join(s.repo.clonePath, 'README.md') } },
    { type: 'tool_use', id: 'tu3', name: 'mcp__app__unknown_tool', input: {} },
  ] } });
  const ev = (await api(`/agents/${cto.id}/events`)).body.events.find((e: any) => e.type === 'assistant');
  assert.equal(text(ev.labels.tu1), `worker on ${title} · Claude Code · claude-sonnet-5-5`);
  assert.equal(ev.labels.tu1.forms[2], 'Started');
  assert.equal(ev.labels.tu2.object, 'README.md');
  assert.equal(ev.labels.tu3, undefined, 'an unknown tool stays raw');
  await s.end();
});
