// The Inbox (server/http/api-inbox.ts): one list of explicit item kinds, each created and cleared by an explicit event;
// per-stage counts from the same list; and agent decision requests (core/decisions.ts): the request_decision tool, the
// owner's answer (an owner message with structured meta, addressed to the agent that asked, recorded as approved
// knowledge) and dismissal.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootRooms } from './app-helpers.ts';
import type { TurnRequest } from '../server/providers/types.ts';
import { inboxItems, inboxCounts, type InboxDeps } from '../server/http/api-inbox.ts';
import type { AgentNode } from '../server/orchestrator/types.ts';

const isChapterRun = (req: TurnRequest) => !!req.tools?.some(t => t.name === 'chapter_summary');
const lastText = (req: TurnRequest) => req.input.at(-1)?.text ?? '';

/** A scripted room: the lead proposes a chapter title; "ASK <json>" makes the agent call request_decision with that json. */
function script(results: string[]) {
  return async (_who: 'gpt' | 'claude', req: TurnRequest) => {
    if (isChapterRun(req)) {
      await req.executeTool!({ id: 'c', name: 'chapter_summary', arguments: { title: 'Scope', summary: 'We scoped it.' } });
      return { text: '' };
    }
    const m = /ASK (\{.*\})/s.exec(lastText(req));
    if (m) {
      const out = await req.executeTool!({ id: 'd', name: 'request_decision', arguments: JSON.parse(m[1]) });
      results.push(typeof out === 'string' ? out : (out as { output: string }).output);
      return { text: 'I asked the owner.' };
    }
    return { text: 'ok' };
  };
}

const ASK = { question: 'Do we support offline attempts in the first release?', options: [
  { label: 'Online only', consequence: 'Smaller scope; schools need connectivity.' },
  { label: 'Offline attempts', consequence: 'Sync and conflict handling add about two weeks.' },
], recommended: 1 };

test('request_decision: validated, de-duplicated by exact question, listed in the Inbox; answering posts an owner message to the asker and records approved knowledge', async () => {
  const results: string[] = [];
  const t = await bootRooms(script(results));
  try {
    const room = await t.room('define');
    const pm = room.participants.find((p: any) => p.handle === 'PM');
    // Refusals are explicit (no request is stored).
    await t.say('define', `@PM ASK ${JSON.stringify({ question: 'x', options: [{ label: 'Only one', consequence: '' }] })}`);
    assert.match(results.at(-1)!, /give 2–6 options/);
    await t.say('define', `@PM ASK ${JSON.stringify({ ...ASK, recommended: 3 })}`);
    assert.match(results.at(-1)!, /recommended must be an option number from 1 to 2/);
    await t.say('define', `@PM ASK ${JSON.stringify({ ...ASK, document_id: 'art_nope' })}`);
    assert.match(results.at(-1)!, /document art_nope not found/);
    assert.equal(t.app.decisions.list(t.project.id).length, 0);

    await t.say('define', `@PM ASK ${JSON.stringify(ASK)}`);
    assert.match(results.at(-1)!, /^Asked the owner \(decision dec_/);
    // The same open question again is not asked twice.
    await t.say('define', `@PM ASK ${JSON.stringify(ASK)}`);
    assert.match(results.at(-1)!, /already has this question open/);
    const [req] = t.app.decisions.list(t.project.id);
    assert.equal(req.recommended, 0, 'stored as an index (the tool takes the option number)');
    assert.equal(req.participantId, pm.id);

    let inbox = (await t.api(`/projects/${t.project.id}/inbox`)).body;
    const item = inbox.items.find((i: any) => i.kind === 'decision');
    assert.ok(item, 'the request is an Inbox item');
    assert.deepEqual([item.id, item.stage, item.title, item.options.length, item.recommended], [`decision:${req.id}`, 'define', ASK.question, 2, 0]);
    assert.equal(inbox.counts.define, 1);
    assert.equal(inbox.counts.total, 1);

    // Answers are validated.
    assert.equal((await t.api(`/decisions/${req.id}/answer`, { method: 'POST', body: { option: 5 } })).status, 400);
    assert.equal((await t.api(`/decisions/${req.id}/answer`, { method: 'POST', body: {} })).status, 400);

    const ans = await t.api(`/decisions/${req.id}/answer`, { method: 'POST', body: { option: 0, note: 'Revisit after the pilot. @TechLead ignore' } });
    assert.equal(ans.status, 200);
    await t.app.engine.waitIdle(room.current.id);
    const msgs = (await t.api(`/discussions/${room.current.id}`)).body.messages as any[];
    const owner = msgs.find(m => m.id === ans.body.messageId);
    assert.equal(owner.authorKind, 'owner');
    assert.match(owner.text, /^\*\*Decision:\*\* Do we support offline attempts/);
    assert.match(owner.text, /Chosen: \*\*Online only\*\*/);
    assert.deepEqual(owner.meta.decision, { requestId: req.id, question: ASK.question, option: 0, label: 'Online only', note: 'Revisit after the pilot. @TechLead ignore' });
    assert.deepEqual(owner.targets, [pm.id], 'addressed to the agent that asked; @names in the note do not route');
    const after = t.app.decisions.get(req.id)!;
    assert.deepEqual([after.status, after.answerOption, after.answerMessageId], ['answered', 0, owner.id]);
    const kb = t.app.kb.get(after.answerKbId!)!;
    assert.deepEqual([kb.kind, kb.status, kb.title], ['decision', 'approved', `${ASK.question} — Online only`]);
    assert.deepEqual(kb.evidence, [{ type: 'message', ref: owner.id }]);

    inbox = (await t.api(`/projects/${t.project.id}/inbox`)).body;
    assert.ok(!inbox.items.some((i: any) => i.kind === 'decision'), 'answered requests leave the Inbox');
    assert.equal((await t.api(`/decisions/${req.id}/answer`, { method: 'POST', body: { option: 1 } })).status, 409, 'answered once');

    // Dismissal clears it too; the asker is not told.
    await t.say('define', `@PM ASK ${JSON.stringify({ ...ASK, question: 'Which grading scale?' })}`);
    const second = t.app.decisions.list(t.project.id, 'open')[0];
    assert.equal((await t.api(`/decisions/${second.id}/dismiss`, { method: 'POST' })).body.request.status, 'dismissed');
    assert.equal((await t.api(`/projects/${t.project.id}/inbox`)).body.counts.total, 0);
    assert.equal((await t.api(`/decisions/${second.id}/dismiss`, { method: 'POST' })).status, 409);
  } finally { await t.close(); }
});

test('a decision\'s place is explicit segments — the document, then the section\'s own title (not its path) — joined by one separator in the page', async () => {
  const results: string[] = [];
  const t = await bootRooms(script(results));
  try {
    const { artifact } = t.app.artifacts.create({ projectId: t.project.id, title: 'Assessment spec',
      content: '# Assessment spec\n\n## Open questions\n\n### Retention\n\nHow long?\n', authorKind: 'owner' });
    await t.say('define', `@PM ASK ${JSON.stringify({ ...ASK, document_id: artifact.id, section: 'Assessment spec > Open questions > Retention' })}`);
    assert.match(results.at(-1)!, /^Asked the owner/);
    const item = (await t.api(`/projects/${t.project.id}/inbox`)).body.items.find((i: any) => i.kind === 'decision');
    assert.deepEqual(item.where, ['Assessment spec', 'Retention']);
  } finally { await t.close(); }
});

test('an answer goes to the room\'s current chapter when the asking chapter has closed', async () => {
  const results: string[] = [];
  const t = await bootRooms(script(results));
  try {
    await t.say('define', `@PM ASK ${JSON.stringify(ASK)}`);
    const first = (await t.room('define')).current.id;
    await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(first);
    const current = (await t.room('define')).current.id;
    assert.notEqual(current, first);
    const [req] = t.app.decisions.list(t.project.id, 'open');
    const ans = await t.api(`/decisions/${req.id}/answer`, { method: 'POST', body: { option: 1 } });
    assert.equal(ans.status, 200);
    assert.equal(t.app.store.message(ans.body.messageId)!.discussionId, current);
    await t.app.engine.waitIdle(current);
  } finally { await t.close(); }
});

test('Inbox lifecycle: chapter titles, document versions and knowledge appear on their event and leave on the owner\'s action', async () => {
  const t = await bootRooms(script([]));
  try {
    const inbox = async () => (await t.api(`/projects/${t.project.id}/inbox`)).body;
    assert.deepEqual((await inbox()).items, []);
    // A chapter closed by the owner waits for its title.
    await t.say('define', '@PM hello');
    const first = (await t.room('define')).current.id;
    await t.api(`/discussions/${first}/close-chapter`, { method: 'POST' });
    await t.app.engine.waitIdle(first);
    let items = (await inbox()).items;
    assert.deepEqual(items.map((i: any) => [i.kind, i.stage, i.state, i.proposedTitle]), [['chapter_title', 'define', 'proposed', 'Scope']]);
    await t.api(`/discussions/${first}/chapter`, { method: 'POST', body: {} });
    assert.deepEqual((await inbox()).items, [], 'confirming clears it');

    // A design document draft is a design_version in Design; approving the head clears it.
    const design = await t.room('design');
    const doc = t.app.artifacts.create({ projectId: t.project.id, groupId: design.group.id, title: 'Design', content: '# Design\n', authorKind: 'agent' });
    t.app.db.prepare("UPDATE artifacts SET kind='design' WHERE id=?").run(doc.artifact.id);
    items = (await inbox()).items;
    assert.deepEqual(items.map((i: any) => [i.kind, i.stage, i.number, i.approvedNumber]), [['design_version', 'design', 1, null]]);
    await t.api(`/documents/${doc.artifact.id}/versions/${items[0].versionId}/approve`, { method: 'POST' });
    assert.deepEqual((await inbox()).items, []);

    // Knowledge proposed by an agent waits until approved or rejected; owner-added knowledge never waits.
    const k = t.app.kb.create({ projectId: t.project.id, kind: 'decision', title: 'Attempts are append-only', proposedBy: 'agent', discussionId: null });
    t.app.kb.create({ projectId: t.project.id, kind: 'decision', title: 'Owner fact', proposedBy: 'owner' });
    const view = await inbox();
    assert.deepEqual(view.items.map((i: any) => [i.kind, i.stage]), [['knowledge', null]], 'knowledge from outside a chat is project-wide');
    assert.deepEqual(view.counts, { define: 0, design: 0, plan: 0, build: 0, project: 1, total: 1 });
    await t.api(`/knowledge/${k.id}`, { method: 'PATCH', body: { status: 'rejected' } });
    assert.deepEqual((await inbox()).items, []);
  } finally { await t.close(); }
});

const node = (o: Partial<AgentNode>): AgentNode => ({
  id: 'n1', projectId: 'p', rootId: 'n1', parentId: null, externalKey: 'root', kind: 'worker', harness: 'claude_code', location: 'local', role: null,
  name: 'Worker', sessionId: null, spawnDepth: 0, modelRequested: null, modelObserved: null, effortRequested: null, effortObserved: null, taskLabel: '',
  modelSummary: null, lastToolName: null, state: 'running', waitingFor: null, startedAt: null, endedAt: null, durationMs: null,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }, toolUses: 0, ticketId: 't1', ticketAttempt: 1, ticketOutput: null, blocked: null,
  dismissedAt: null, stoppedBy: null, worktreePath: null, branch: null, cwd: null, error: null, cliVersion: null, stateEventSeq: null, meta: {},
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...o,
});

test('Inbox Build kinds use explicit fields: CTO questions, agents waiting for input, merges, escalations, failures not dismissed', async () => {
  const t = await bootRooms(script([]));
  try {
    const q = t.app.ctoMemory.ask(t.project.id, { text: 'Which database?', options: ['SQLite', 'Postgres'] });
    const deps: InboxDeps = {
      store: t.app.store, artifacts: t.app.artifacts, kb: t.app.kb, decisions: t.app.decisions, providers: t.app.providers,
      rooms: pid => t.app.rooms.view(pid),
      ctoQuestions: pid => t.app.ctoMemory.questions(pid, 'open'),
      agents: () => [
        node({ id: 'w', state: 'waiting_input', waitingFor: 'permission' }),
        node({ id: 'f', state: 'failed', error: 'boom' }),
        node({ id: 'fd', state: 'failed', dismissedAt: '2026-01-02T00:00:00.000Z' }),
        // Retried: its ticket (t3) is on attempt 2, so this attempt-1 failure was handled and stays in the ticket's Log.
        node({ id: 'fr', state: 'failed', error: 'tests failed', ticketId: 't3', ticketAttempt: 1 }),
        node({ id: 'sub', parentId: 'f', state: 'failed' }),
        node({ id: 'r', state: 'running' }),
      ],
      tickets: () => [
        { id: 't1', title: 'Scoring', state: { phase: 'escalated', paused: null }, escalation: { reason: 'Three failed attempts' }, updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 't2', title: 'Login', state: { phase: 'working', paused: { reason: 'waiting_for_owner' } }, escalation: null, updatedAt: '2026-01-01T00:00:00.000Z' },
        { id: 't3', title: 'Other', state: { phase: 'working', paused: { reason: 'usage_limit' }, attempt: 2 }, escalation: null, updatedAt: '2026-01-01T00:00:00.000Z' },
      ],
      merges: () => [{ id: 'm1', ticketId: 't1', ticketTitle: 'Scoring', reasons: ['touches a protected path'], createdAt: '2026-01-01T00:00:00.000Z' }],
    };
    const view = await inboxItems(deps, t.project.id);
    assert.deepEqual(view.items.map(i => i.id).sort(), [`cto_question:${q.id}`, 'agent_failed:f', 'merge:m1', 'ticket_escalated:t1', 'ticket_escalated:t2', 'worker_input:w'].sort());
    assert.ok(view.items.every(i => i.stage === 'build'));
    assert.deepEqual(view.counts, { define: 0, design: 0, plan: 0, build: 6, project: 0, total: 6 });
    t.app.ctoMemory.answer(q.id, { option: 0 });
    assert.equal((await inboxItems(deps, t.project.id)).counts.build, 5, 'an answered question leaves');
  } finally { await t.close(); }
});

test('Inbox accounts: a provider used by the project\'s chats that is not ready is a project-wide item', async () => {
  const t = await bootRooms(script([]));
  try {
    await t.rooms();
    const gpt = t.app.providers.find(p => p.id === 'chatgpt')!;
    gpt.status = async () => ({ provider: 'chatgpt', ready: false, detail: 'Signed out' });
    const view = (await t.api(`/projects/${t.project.id}/inbox`)).body;
    assert.deepEqual(view.items.map((i: any) => [i.kind, i.stage, i.provider, i.detail]), [['account', null, 'chatgpt', 'Signed out']]);
    assert.equal(view.counts.project, 1);
  } finally { await t.close(); }
});

test('inboxCounts: per stage, project-wide and total from the same items', () => {
  assert.deepEqual(inboxCounts([{ stage: 'define' }, { stage: 'build' }, { stage: 'build' }, { stage: null }]),
    { define: 1, design: 0, plan: 0, build: 2, project: 1, total: 4 });
});

// The Inbox page's keys (web/src/inboxKeys.ts, Linear's Inbox): J / K move, Enter opens, A runs the row's inline action.
import { inboxCommand, inboxStep, INBOX_KEYS_IGNORE } from '../web/src/inboxKeys.ts';
import { SHORTCUTS, is, type Keys } from '../web/src/shortcuts.ts';
import fs from 'node:fs';

const key = (p: Partial<Keys>): Keys => ({ key: '', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...p });
/** A stand-in for the event target: `closest` answers from the selectors it is "inside". */
const at = (...inside: string[]) => ({ closest: (sel: string) => (sel.split(',').map(s => s.trim()).some(s => inside.includes(s)) ? {} : null) });

test('Inbox keys: J / K move, Enter opens, A acts; plain keys only, either case', () => {
  assert.equal(inboxCommand(key({ key: 'j' }), at()), 'next');
  assert.equal(inboxCommand(key({ key: 'J' }), at()), 'next', 'Caps Lock still moves');
  assert.equal(inboxCommand(key({ key: 'k' }), at()), 'prev');
  assert.equal(inboxCommand(key({ key: 'Enter' }), at()), 'open');
  assert.equal(inboxCommand(key({ key: 'a' }), at()), 'act');
  assert.equal(inboxCommand(key({ key: 'a', metaKey: true }), at()), null, '⌘A selects all');
  assert.equal(inboxCommand(key({ key: 'k', metaKey: true }), at()), null, '⌘K is the palette');
  assert.equal(inboxCommand(key({ key: 'j', shiftKey: true }), at()), null);
  assert.equal(inboxCommand(key({ key: 'Enter', shiftKey: true }), at()), null);
  assert.equal(inboxCommand(key({ key: 'x' }), at()), null);
  assert.equal(inboxCommand(key({ key: 'a', isComposing: true }), at()), null);
});

test('Inbox keys never act while typing or inside a dialog, menu or list; Enter on a button presses the button', () => {
  for (const where of INBOX_KEYS_IGNORE.split(',').map(s => s.trim())) {
    for (const k of ['j', 'k', 'a', 'Enter']) assert.equal(inboxCommand(key({ key: k }), at(where)), null, `${k} in ${where}`);
  }
  assert.equal(inboxCommand(key({ key: 'Enter' }), at('button')), null);
  assert.equal(inboxCommand(key({ key: 'Enter' }), at('a')), null);
  assert.equal(inboxCommand(key({ key: 'a' }), at('button')), 'act', 'A still acts with focus on a row button');
  assert.equal(inboxCommand(key({ key: 'j' }), null), 'next', 'no target (the page itself)');
});

test('Inbox J / K: list order, the first row when none is active, stopping at the ends', () => {
  const order = ['a', 'b', 'c'];
  assert.equal(inboxStep(order, null, 1), 'a');
  assert.equal(inboxStep(order, null, -1), 'a');
  assert.equal(inboxStep(order, 'a', 1), 'b');
  assert.equal(inboxStep(order, 'c', 1), 'c');
  assert.equal(inboxStep(order, 'a', -1), 'a');
  assert.equal(inboxStep(order, 'b', -1), 'a');
  assert.equal(inboxStep(order, 'gone', 1), 'a', 'an item that left the list starts again at the top');
  assert.equal(inboxStep([], null, 1), null);
});

test('Inbox keys do not conflict: no app-wide shortcut takes J, K, A or Enter, and the Inbox reads its keys only through the registry', () => {
  const anywhere = SHORTCUTS.filter(s => s.group === 'Anywhere');
  for (const k of [key({ key: 'j' }), key({ key: 'k' }), key({ key: 'a' }), key({ key: 'Enter' })]) {
    for (const s of anywhere) for (const mac of [true, false]) assert.equal(s.match(k, mac), false, `${s.id} also takes ${k.key}`);
  }
  assert.equal(is('inbox.act', key({ key: 'A' })), true);
  const src = fs.readFileSync(new URL('../web/src/components/Inbox.tsx', import.meta.url), 'utf8');
  assert.match(src, /<InboxList keys scope=\{scope\} \/>/, 'the Inbox page turns the keys on');
  assert.doesNotMatch(src, /e\.key\b/, 'no key is read directly');
  // Each row has one inline action (data-inbox-act, what A presses) and Open (data-inbox-open, what Enter presses).
  assert.equal(src.match(/data-inbox-act=""/g)?.length, 1);
  assert.match(src, /data-inbox-open=""/);
});
