// Orchestrator O2: the CTO, with a fake Claude Code CLI that calls the app's MCP tools for real.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider } from '../server/providers/fake.ts';
import { BRIEF_SECTIONS } from '../server/orchestrator/cto/brief.ts';
import { WAKE_POLICY, wakeRule } from '../server/orchestrator/cto/wake.ts';
import { CTO_PARTICIPANT_ID } from '../server/core/store.ts';

const FAKE_CLAUDE = path.resolve(import.meta.dirname, 'fixtures/fake-cto-claude.ts');
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.ts');
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));

const dataDir = tmp('al-cto-');
const gpt = new FakeProvider(() => ({ text: 'gpt reply' }), 'chatgpt');
const app = await createApp({
  config: { dataDir, port: 0 }, token: 'tok', staticDir: dataDir,
  providers: [gpt, new FakeProvider(() => ({ text: 'claude reply' }), 'claude-cli')],
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CLAUDE], codexBin: process.execPath, codexBinArgs: [FAKE_CODEX], initTimeoutMs: 10_000, ctoWakeBatchMs: 30 },
});
after(() => app.close());

const api = async (p: string, init: { method?: string; body?: unknown } = {}) => {
  const res = await fetch(`http://127.0.0.1:${app.http.port}/api${p}`, {
    method: init.method ?? 'GET', headers: { 'x-al-token': 'tok', 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, body: await res.json() as any };
};
async function until<T>(fn: () => T | undefined | false, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
}
type Log = { argv?: string[]; turn?: number; text?: string; tool?: string; output?: string; isError?: boolean };
/** A project in Work mode with its own fake-CLI log. */
function setup(name: string) {
  const project = app.store.createProject({ name, description: `${name} charter` });
  app.store.setWorkMode(project.id, true);
  const logFile = path.join(tmp('al-cto-log-'), 'log.jsonl');
  process.env.FAKE_LOG = logFile;
  const log = (): Log[] => fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
  const turns = () => log().filter(l => l.turn !== undefined);
  const invocations = () => log().filter(l => l.argv && !l.argv.includes('--help') && !l.argv.includes('--version'));
  const tools = () => log().filter(l => l.tool);
  const idle = () => until(() => { const v = app.cto.view(project.id); return !v.session.busy && v.wakingEvents === 0 && v; }, 'the CTO to be idle');
  const say = async (text: string) => { const r = await api(`/projects/${project.id}/cto/messages`, { method: 'POST', body: { text } }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body.message; };
  return { project, log, turns, invocations, tools, idle, say };
}

test('the CTO runs read-only: no Edit/Write/Bash, only its app tools; no push or file-writing tool exists; merging only through merge_ticket', async () => {
  const t = setup('ReadOnly');
  await t.say('hello');
  await until(() => t.turns().length === 1, 'first turn');
  await t.idle();
  const [inv] = t.invocations();
  const a = inv.argv!;
  assert.equal(a[a.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.ok(a.includes('--restricted'), 'confined to its working directory like discussion repo turns');
  const allowed = a[a.indexOf('--allowedTools') + 1].split(',');
  assert.deepEqual(allowed.filter(x => !x.startsWith('mcp__app__')), ['Read', 'Grep', 'Glob']);
  for (const w of ['Edit', 'Write', 'Bash', 'NotebookEdit']) assert.ok(!allowed.some(x => x === w || x.startsWith(`${w}(`)), w);
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(a[a.indexOf('--model') + 1], 'claude-opus-5-5');
  assert.equal(a[a.indexOf('--effort') + 1], 'high');
  assert.ok(a.includes('--session-id') && !a.includes('--resume'));
  const names = app.cto.toolSpecs().map(s => s.name);
  assert.ok(!names.some(n => /push|remote|write_file|edit|bash|shell/i.test(n)), names.join(','));
  assert.deepEqual(names.filter(n => /merge/.test(n)), ['merge_ticket'], 'the one merge tool asks the app (which re-checks and never pushes)');
  assert.deepEqual(allowed.filter(x => x.startsWith('mcp__app__')).sort(), names.map(n => `mcp__app__${n}`).sort());
  // The reply is in the CTO chat; the CTO is an org-chart node of kind cto.
  const v = (await api(`/projects/${t.project.id}/cto`)).body;
  assert.deepEqual(v.messages.map((m: any) => [m.role, m.text]), [['owner', 'hello'], ['cto', 'turn 1 handled']]);
  assert.equal(app.agents.node(v.session.rootId)!.kind, 'cto');
});

test('the opening brief is rendered by code with exactly the expected sections; resumes skip it, rotation brings it back', async () => {
  const t = setup('Brief');
  app.ctoMemory.recordDecision(t.project.id, { text: 'Use SQLite', rationale: 'local-first', decidedBy: 'owner', pinned: true });
  app.ctoMemory.writeNote(t.project.id, 'conventions', 'Tests first.', 'owner');
  const brief = (await api(`/projects/${t.project.id}/cto/brief`)).body.brief as string;
  assert.deepEqual([...brief.matchAll(/^## (.+)$/gm)].map(m => m[1]), [...BRIEF_SECTIONS]);
  assert.match(brief, /Brief charter/);
  assert.match(brief, /## Reviews and merging\nReviewers \(every one must approve each output\): none selected/, 'the CTO sees the owner\'s review settings');
  assert.match(brief, /Merge policy: the owner approves every merge/);
  const st = await app.cto['execute'](t.project.id, { id: 'x', name: 'settings_get', arguments: {} });
  assert.match(st.output, /Check commands: none/);
  assert.match(brief, /\(pinned\) Use SQLite — decided by owner/);
  assert.match(brief, /### conventions\nTests first\./);
  // Steps flagged "needs technical design" are listed for the CTO until they are Ready (explicit flag, not inferred).
  const add = async (b: Record<string, unknown>) => (await api(`/projects/${t.project.id}/roadmap/items`, { method: 'POST', body: b })).body;
  const ph = await add({ level: 'phase', title: 'P' }); const f = await add({ level: 'feature', parentId: ph.id, title: 'F' });
  const sf = await add({ level: 'subfeature', parentId: f.id, title: 'S' }); const step = await add({ level: 'step', parentId: sf.id, title: 'Scoring store' });
  assert.equal((await api(`/roadmap/items/${step.id}`, { method: 'PATCH', body: { needsTechDesign: true } })).body.needsTechDesign, true);
  const brief2 = (await api(`/projects/${t.project.id}/cto/brief`)).body.brief as string;
  assert.match(brief2, new RegExp(`Waiting for an approved technical design[^\\n]*\\n- Scoring store \\[${step.id}\\]`));
  assert.match(brief2, /Scoring store[^\n]*needs technical design/, 'the roadmap section marks it too');

  await t.say('first');
  await until(() => t.turns().length === 1, 'turn 1'); await t.idle();
  await t.say('second');
  await until(() => t.turns().length === 2, 'turn 2'); await t.idle();
  const [t1, t2] = t.turns();
  assert.deepEqual([...t1.text!.matchAll(/^## (.+)$/gm)].map(m => m[1]), [...BRIEF_SECTIONS], 'fresh session opens with the brief');
  assert.ok(!t2.text!.includes('## Project charter'), 'a resumed turn gets only its events');
  assert.equal(t.invocations().length, 1, 'same process');

  // The process goes away (e.g. an app restart): the next wake resumes the same session without a brief.
  const sessionId = app.cto.view(t.project.id).session.sessionId;
  await app.supervisor.stop(app.cto.view(t.project.id).session.rootId!);
  await until(() => !app.cto.view(t.project.id).session.running, 'process gone');
  await t.say('third');
  await until(() => t.turns().length === 3, 'turn 3'); await t.idle();
  const inv2 = t.invocations()[1].argv!;
  assert.equal(inv2[inv2.indexOf('--resume') + 1], sessionId);
  assert.ok(!t.turns()[2].text!.includes('## Project charter'));

  // Owner reset: fresh session, new id, brief again.
  await api(`/projects/${t.project.id}/cto/reset`, { method: 'POST', body: {} });
  await t.say('fourth');
  await until(() => t.turns().length === 4, 'turn 4'); await t.idle();
  const inv3 = t.invocations()[2].argv!;
  assert.ok(inv3.includes('--session-id') && inv3[inv3.indexOf('--session-id') + 1] !== sessionId);
  assert.match(t.turns()[3].text!, /^# Opening brief: Brief/);
  assert.equal(app.cto.view(t.project.id).session.generation, 2);

  // Owner compaction limit: reaching it rotates at the end of the turn.
  await api(`/projects/${t.project.id}/cto/settings`, { method: 'PATCH', body: { maxCompactions: 1 } });
  await t.say('COMPACT');
  await until(() => t.turns().length === 5, 'turn 5'); await t.idle();
  await until(() => !app.cto.view(t.project.id).session.running, 'rotated process stopped');
  await t.say('sixth');
  await until(() => t.turns().length === 6, 'turn 6'); await t.idle();
  assert.match(t.turns()[5].text!, /^# Opening brief/);
  assert.equal(app.cto.view(t.project.id).session.generation, 3);
});

test('events are combined: a burst makes one turn, and events arriving mid-turn are delivered together exactly once', async () => {
  const t = setup('Burst');
  // A burst before anything runs: one turn.
  app.cto.postOwnerMessage(t.project.id, 'a1');
  app.cto.postOwnerMessage(t.project.id, 'a2');
  app.cto.postOwnerMessage(t.project.id, 'a3');
  await until(() => t.turns().length === 1, 'turn 1'); await t.idle();
  assert.equal(t.turns().length, 1);
  assert.match(t.turns()[0].text!, /# 3 events since your last turn[\s\S]*a1[\s\S]*a2[\s\S]*a3/);

  // Mid-turn: the CTO is busy for a while; three more events wait and arrive in one turn.
  await t.say('SLEEP 400');
  await until(() => t.turns().length === 2, 'busy turn started');
  await t.say('b1'); await t.say('b2'); await t.say('b3');
  await until(() => t.turns().length === 3, 'combined turn'); await t.idle();
  await new Promise(r => setTimeout(r, 100));
  assert.equal(t.turns().length, 3, 'exactly one more turn');
  assert.match(t.turns()[2].text!, /# 3 events[\s\S]*b1[\s\S]*b2[\s\S]*b3/);
  const evs = (await api(`/projects/${t.project.id}/cto/events`)).body.events;
  assert.equal(evs.length, 7);
  assert.ok(evs.every((e: any) => e.turnId), 'every event delivered');
  assert.equal(new Set(evs.slice(4).map((e: any) => e.turnId)).size, 1, 'b1–b3 in one turn');
});

test('questions round-trip through the Needs you inbox and wake the CTO with the answer', async () => {
  const t = setup('Questions');
  await t.say('CALL question_ask {"text":"Postgres or SQLite?","options":["Postgres","SQLite"]}');
  await until(() => t.tools().length === 1, 'tool call'); await t.idle();
  assert.equal(t.tools()[0].isError, false, t.tools()[0].output!);
  const inbox = (await api(`/projects/${t.project.id}/review`)).body;
  assert.equal(inbox.questions.length, 1);
  assert.equal(inbox.count, 1);
  const q = inbox.questions[0];
  assert.deepEqual(q.options, ['Postgres', 'SQLite']);
  assert.equal((await api(`/cto/questions/${q.id}/answer`, { method: 'POST', body: { option: 5 } })).status, 400);
  const ans = await api(`/cto/questions/${q.id}/answer`, { method: 'POST', body: { option: 1, text: 'keep it local' } });
  assert.equal(ans.body.question.status, 'answered');
  await until(() => t.turns().length === 2, 'woken by the answer'); await t.idle();
  assert.match(t.turns()[1].text!, /Owner answered your question \[q_[0-9a-z]+\] "Postgres or SQLite\?": option 2 "SQLite" — keep it local/);
  assert.equal((await api(`/projects/${t.project.id}/review`)).body.questions.length, 0);
  assert.equal((await api(`/cto/questions/${q.id}/answer`, { method: 'POST', body: { option: 0 } })).status, 409);
});

test('memory tools: decisions (owner decisions protected), notes capped and audited, status posts tied to their events', async () => {
  const t = setup('Memory');
  const owner = (await api(`/projects/${t.project.id}/cto/decisions`, { method: 'POST', body: { text: 'No ORMs', rationale: 'simplicity' } })).body;
  const long = 'x'.repeat(2001);
  await t.say([
    'CALL decision_record {"text":"Use node:sqlite","rationale":"built in"}',
    `CALL decision_record {"text":"Use an ORM","rationale":"speed","supersedes":"${owner.id}"}`,
    'CALL notes_write {"key":"risks","body":"Usage limits."}',
    `CALL notes_write {"key":"big","body":"${long}"}`,
    'CALL status_post {"text":"Planning the first tickets."}',
  ].join('\n'));
  await until(() => t.tools().length === 5, 'tool calls'); await t.idle();
  const [d1, d2, n1, n2, sp] = t.tools();
  assert.equal(d1.isError, false);
  assert.match(d2.output!, /cannot supersede a decision the owner made/); assert.equal(d2.isError, true);
  assert.equal(n1.isError, false);
  assert.match(n2.output!, /limited to 2000 characters/);
  assert.equal(sp.isError, false);
  const v = (await api(`/projects/${t.project.id}/cto`)).body;
  assert.deepEqual(v.decisions.map((d: any) => [d.text, d.decidedBy]), [['No ORMs', 'owner'], ['Use node:sqlite', 'cto']]);
  const ev = (await api(`/projects/${t.project.id}/cto/events`)).body.events;
  assert.deepEqual(v.statusPosts[0].eventSeqs, ev.map((e: any) => e.seq));
  assert.equal(v.statusPosts[0].turnId, ev[0].turnId);
  // Owner edits a note: audited alongside the CTO's write.
  await api(`/projects/${t.project.id}/cto/notes/risks`, { method: 'PUT', body: { body: 'Usage limits; flaky CI.' } });
  const log = (await api(`/projects/${t.project.id}/cto/notes/log`)).body.log;
  assert.deepEqual(log.map((l: any) => [l.actor, l.before, l.after]), [['cto', null, 'Usage limits.'], ['owner', 'Usage limits.', 'Usage limits; flaky CI.']]);
});

test('@CTO in a discussion: explicit mention with Work mode on, answered in the thread with discussion_reply', async () => {
  const t = setup('Mentions');
  app.store.setWorkMode(t.project.id, false);
  const g = app.store.createGroup({ projectId: t.project.id, name: 'Team' });
  app.store.addParticipant({ groupId: g.id, name: 'GPT', handle: 'GPT', provider: 'chatgpt', model: 'gpt-5' });
  const d = app.store.createDiscussion({ groupId: g.id, topic: 'Storage' });
  const post = (text: string) => api(`/discussions/${d.id}/messages`, { method: 'POST', body: { text } });
  const off = await post('@CTO is the importer built?');
  assert.equal(off.status, 409);
  assert.match(off.body.error, /Work mode/);
  app.store.setWorkMode(t.project.id, true);

  const gptCalls = gpt.calls.length;
  const asked = await post('@CTO is the importer built?');
  assert.equal(asked.status, 200);
  const msg = asked.body.message;
  assert.deepEqual(msg.targets, []);
  assert.equal(msg.meta.askedCto, true);
  await until(() => t.turns().length === 1, 'CTO woken'); await t.idle();
  assert.equal(gpt.calls.length, gptCalls, 'nobody else was addressed');
  assert.match(t.turns()[0].text!, new RegExp(`asked you in the discussion "Storage" \\(message ${msg.id}\\)`));

  await t.say(`CALL discussion_reply {"message_id":"${msg.id}","text":"Not yet; ticket t_1 is in review."}\nCALL discussion_reply {"message_id":"${msg.id}","text":"again"}`);
  await until(() => t.tools().length === 2, 'replies'); await t.idle();
  assert.equal(t.tools()[0].isError, false, t.tools()[0].output!);
  assert.match(t.tools()[1].output!, /already answered/);
  const msgs = (await api(`/discussions/${d.id}`)).body.messages;
  const reply = msgs.find((m: any) => m.participantId === CTO_PARTICIPANT_ID);
  assert.equal(reply.replyToId, msg.id);
  assert.equal(reply.authorKind, 'agent');
  assert.equal(reply.meta.cto, true);

  // Leading-mention rule: "@GPT … @CTO" goes to GPT only; the CTO is not woken.
  const before = t.turns().length;
  const toGpt = await post('@GPT ask @CTO later');
  assert.equal(toGpt.body.message.targets.length, 1);
  await app.engine.waitIdle(d.id);
  await new Promise(r => setTimeout(r, 150));
  assert.equal(t.turns().length, before);
});

test('worker_spawn: a worktree and worker per attempt, typed refusals, and the worker\'s finished turn reaches the CTO (with the next wake)', async (ctx) => {
  const t = setup('Workers');
  // Even if an assertion fails, stop this test's agents (and anything the procedure would start next) so nothing
  // writes into the next test's log.
  ctx.after(async () => { app.store.setWorkMode(t.project.id, false); await app.supervisor.stopAll(); await app.controller.idle(); await app.supervisor.stopAll(); });
  // A small project repository, connected as a local clone and selected for the CTO.
  const src = tmp('al-cto-src-');
  const g = (...a: string[]) => execFileSync('git', a, { cwd: src, stdio: 'pipe' });
  g('init', '-q', '-b', 'main'); g('config', 'user.email', 't@t'); g('config', 'user.name', 't');
  fs.writeFileSync(path.join(src, 'README.md'), 'hi\n'); g('add', '.'); g('commit', '-qm', 'init');

  // No repository yet.
  const rm = app.roadmap;
  const phase = rm.add(t.project.id, { kind: 'owner' }, { level: 'phase', title: 'Importer' });
  const feat = rm.add(t.project.id, { kind: 'owner' }, { parentId: phase.id, level: 'feature', title: 'CSV import', acceptance: ['Imports a CSV'] });
  rm.markReadyWithoutApproval(feat.id, 'test setup: no spec document');
  await t.say(`CALL ticket_create {"item_id":"${feat.id}","instructions":"Keep it small."}`);
  await until(() => t.tools().length === 1, 'ticket'); await t.idle();
  const ticket = app.tickets.list(t.project.id)[0];
  assert.equal(ticket.instructions, 'Keep it small.');
  await t.say(`CALL worker_spawn {"ticket_id":"${ticket.id}","harness":"claude_code","model":"claude-sonnet-5-5","instructions":"Build it"}`);
  await until(() => t.tools().length === 2, 'refusal'); await t.idle();
  assert.match(t.tools()[1].output!, /^refused: no_repository/);

  const { repo, done } = app.repos.connect(t.project.id, { localPath: src });
  await done;
  assert.equal((await api(`/projects/${t.project.id}/cto/settings`, { method: 'PATCH', body: { repoId: repo.id } })).status, 200);
  // O3: a worker starts only when the project has reviewers (a different model from the worker's).
  assert.equal((await api(`/projects/${t.project.id}/orchestrator/settings`, { method: 'PATCH', body: { reviewers: [{ kind: 'claude', model: 'claude-opus-5-5' }], specialists: { qa: { enabled: false }, security: { enabled: false } } } })).status, 200);
  // (The worker's message carries a WRITE line, so its output changes a file: an empty output is never reviewed.)
  await t.say(`CALL worker_spawn {"ticket_id":"${ticket.id}","harness":"claude_code","model":"claude-sonnet-5-5","effort":"medium","instructions":"Build it\\nWRITE app.txt v1","max_turns":5}`);
  await until(() => t.tools().length === 3, 'spawn'); await t.idle();
  assert.match(t.tools()[2].output!, /^Started worker ag_[0-9a-z]+ \(attempt 1\) on branch al\/t_[0-9a-z]+-1/, t.tools()[2].output!);
  const tk = app.tickets.get(ticket.id)!;
  // The fake worker's turn can end immediately, so the ticket may already have moved on to its first review.
  assert.ok(['working', 'reviewing'].includes(tk.state.phase), tk.state.phase);
  const att = app.tickets.attempts(ticket.id)[0];
  const worker = app.agents.node(att.workerNodeId!)!;
  assert.equal(worker.kind, 'worker'); assert.equal(worker.branch, att.branch); assert.equal(worker.cwd, att.worktreePath);
  assert.ok(['in_progress', 'in_review'].includes(rm.item(feat.id)!.status), rm.item(feat.id)!.status);
  const winv = t.invocations().find(i => i.argv!.includes('Worker ' + ticket.id + '-1'))!;
  assert.equal(winv.argv![winv.argv!.indexOf('--max-turns') + 1], '5');
  assert.ok(winv.argv![winv.argv!.indexOf('--allowedTools') + 1].includes('Edit(./**)'));
  assert.equal(fs.realpathSync(String((winv as any).cwd)), fs.realpathSync(att.worktreePath!));

  // The worker's turn ends → the CTO is woken with worker_finished (once).
  await until(() => t.turns().some(x => /finished its turn/.test(x.text ?? '')), 'worker_finished wake'); await t.idle();
  const wake = t.turns().filter(x => /finished its turn/.test(x.text ?? ''));
  assert.equal(wake.length, 1);
  assert.match(wake[0].text!, new RegExp(`"Worker ${ticket.id}-1" \\[${worker.id}\\] on ticket ${ticket.id} finished its turn`));

  // The app commits the worker's output right after its turn (the CTO may be woken first).
  await until(() => app.controller.outputs(ticket.id).length === 1, 'output 1 committed');
  // A second spawn while the attempt is running is refused; extra reviews run on any model, the author's own included.
  await t.say([
    `CALL worker_spawn {"ticket_id":"${ticket.id}","harness":"claude_code","instructions":"again"}`,
    `CALL review_request {"ticket_id":"${ticket.id}","harness":"claude_code","model":"claude-sonnet-5-5"}`,
    `CALL review_request {"ticket_id":"${ticket.id}","harness":"codex","model":"gpt-5"}`,
    `CALL git_branch_status {"branch":"${att.branch}"}`,
  ].join('\n'));
  await until(() => t.tools().length === 7, 'tools'); await t.idle();
  const [, , , locked, same, other, branch] = t.tools();
  assert.match(locked.output!, /^refused: ticket_locked/);
  assert.match(same.output!, /^Review requested \[rr_/, 'a reviewer on the author\'s own model is allowed (the owner decides)');
  assert.match(other.output!, /^Review requested \[rr_/);
  assert.match(branch.output!, /1 commits ahead and 0 behind/, 'the app committed the worker\'s first output');
  // Let the procedure's own review (and the extra one) settle so nothing writes into the next test's log.
  await until(() => app.controller.reviews(ticket.id).length >= 2 && app.controller.reviews(ticket.id).every(r => r.status !== 'running'), 'reviews settled');
  await app.controller.idle(); await t.idle();
  // Work mode off: act tools refuse; read tools still answer.
  assert.equal((await app.cto['execute'](t.project.id, { id: 'x', name: 'tickets_list', arguments: {} })).isError, undefined);
  app.store.setWorkMode(t.project.id, false);
  assert.equal((await app.cto['execute'](t.project.id, { id: 'x', name: 'status_post', arguments: { text: 'x' } })).isError, true);
  await app.supervisor.stopAll();
});

test('a crash mid-turn is reported, not re-delivered; the next message resumes the session', async () => {
  const t = setup('Crash');
  await t.say('CRASH');
  await until(() => app.cto.view(t.project.id).messages.some((m: any) => m.role === 'app'), 'crash reported'); await t.idle();
  const v = app.cto.view(t.project.id);
  assert.match(v.messages.at(-1)!.text, /process ended during a turn/);
  assert.equal(v.turns.at(-1)!.status, 'failed');
  await t.say('after');
  await until(() => t.turns().length === 2, 'resumed'); await t.idle();
  assert.equal(t.turns()[1].text!.includes('CRASH'), false, 'the crashed turn\'s event is not re-delivered');
  assert.ok(t.invocations()[1].argv!.includes('--resume'));
});

test('owner chat needs Work mode; settings validate', async () => {
  const p = app.store.createProject({ name: 'Off' });
  assert.equal((await api(`/projects/${p.id}/cto/messages`, { method: 'POST', body: { text: 'hi' } })).status, 409);
  assert.equal((await api(`/projects/${p.id}/cto/settings`, { method: 'PATCH', body: { model: 'claude-fable-5-1' } })).status, 400);
  assert.equal((await api(`/projects/${p.id}/cto/settings`, { method: 'PATCH', body: { effort: 'ultra' } })).status, 400);
  assert.deepEqual((await api(`/projects/${p.id}/cto/settings`, { method: 'PATCH', body: { model: 'claude-sonnet-5-5', effort: 'medium' } })).body,
    { model: 'claude-sonnet-5-5', effort: 'medium', maxCompactions: null, repoId: null });
});

// ------------------------------------------------------------------------------------------- wake policy (§3.4)

test('wake policy: every event kind is classified explicitly; merge readiness wakes only when the CTO may merge', () => {
  assert.deepEqual(Object.keys(WAKE_POLICY).sort(), ['attempt_failed', 'block_resolved', 'ci_completed', 'conflict_rework', 'conflict_rework_limit', 'discussion_mention',
    'merge_readiness', 'merge_refused', 'merge_rejected', 'merge_reverted', 'merged', 'owner_message', 'qa_failed', 'qa_ready', 'qa_tests_protected', 'question_answered',
    'review_failed', 'review_verdict', 'schedule', 'spec_gap_reported', 'ticket_escalated', 'ticket_paused', 'worker_failed', 'worker_finished', 'worker_waiting', 'writer_done']);
  // §3.7f: a finished turn the procedure does not handle (explicit field) wakes the CTO; a conflict rework is handled by
  // the procedure, but running out of free conflict reworks needs the CTO.
  assert.equal(wakeRule({ kind: 'worker_finished', payload: { procedureHandles: true } }), 'queued');
  assert.equal(wakeRule({ kind: 'worker_finished', payload: { procedureHandles: false } }), 'batched');
  assert.equal(wakeRule({ kind: 'conflict_rework', payload: {} }), 'queued');
  assert.equal(wakeRule({ kind: 'conflict_rework_limit', payload: {} }), 'batched');
  // S4: QA results need the CTO (start the worker, or retry/skip); the rest is information the procedure handles.
  assert.equal(wakeRule({ kind: 'qa_ready', payload: {} }), 'batched');
  assert.equal(wakeRule({ kind: 'qa_failed', payload: {} }), 'batched');
  assert.equal(wakeRule({ kind: 'qa_tests_protected', payload: {} }), 'queued');
  assert.equal(wakeRule({ kind: 'writer_done', payload: {} }), 'queued');
  assert.equal(wakeRule({ kind: 'owner_message', payload: {} }), 'immediate');
  assert.equal(wakeRule({ kind: 'worker_finished', payload: {} }), 'queued');
  assert.equal(wakeRule({ kind: 'ci_completed', payload: {} }), 'queued');
  assert.equal(wakeRule({ kind: 'merge_readiness', payload: { eligible: true } }), 'batched');
  assert.equal(wakeRule({ kind: 'merge_readiness', payload: { eligible: false } }), 'queued');
});

test('information never starts a turn; the next decision event delivers it, in order, in the same turn', async () => {
  const t = setup('WakeInfo');
  app.cto.notify(t.project.id, 'worker_finished', { nodeId: 'ag_x', kind: 'worker', name: 'Worker', ticketId: 't_1', state: 'idle' }, 'info:1');
  app.cto.notify(t.project.id, 'ci_completed', { ticketId: 't_1', attempt: 1, output: 1, commitSha: 'abc123', status: 'passed' }, 'info:2');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(t.turns().length, 0, 'no turn for information alone');
  assert.equal(app.cto.view(t.project.id).pendingEvents, 2, 'queued for the next wake');
  assert.equal(app.cto.view(t.project.id).wakingEvents, 0, 'nothing that would start a turn');
  app.cto.notify(t.project.id, 'ticket_paused', { ticketId: 't_1', reason: 'owner_stopped', detail: 'stopped' }, 'decide:1');
  await until(() => t.turns().length === 1, 'one turn');
  await t.idle();
  const text = t.turns()[0].text!;
  assert.ok(text.indexOf('Checks on ticket t_1') >= 0 && text.indexOf('Ticket t_1 is paused') > text.indexOf('Checks on ticket t_1'), 'delivered together, in order');
  assert.equal(t.turns().length, 1);
});

test('a burst of decision events inside the batching window becomes one turn; the owner\'s message starts at once with everything queued', async () => {
  const t = setup('WakeBurst');
  for (let i = 1; i <= 4; i++) app.cto.notify(t.project.id, 'ticket_paused', { ticketId: `t_${i}`, reason: 'usage_limit', detail: `limit ${i}` }, `burst:${i}`);
  await until(() => t.turns().length === 1, 'one turn');
  await t.idle();
  assert.equal(t.turns().length, 1, 'four events within the window → one turn');
  assert.equal((t.turns()[0].text!.match(/is paused/g) ?? []).length, 4);

  app.cto.notify(t.project.id, 'worker_finished', { nodeId: 'ag_y', kind: 'worker', name: 'Worker', ticketId: 't_9', state: 'idle' }, 'burst:info');
  await t.say('status?');
  await until(() => t.turns().length === 2, 'owner turn');
  await t.idle();
  assert.match(t.turns()[1].text!, /status\?/);
  assert.match(t.turns()[1].text!, /t_9/, 'queued information goes with the owner\'s message');
});
