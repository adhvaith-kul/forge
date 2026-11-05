// Build → Define feedback (docs/ORCHESTRATOR.md §2.2a): the explicit blocked marker and its one transition table,
// spec_issue_raise (validated against the item's own links; a room post, a message link, a block and an Inbox question),
// answers to the CTO saved as approved knowledge, resolutions, ticket/commit links, and workers' typed spec gaps.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db/index.ts';
import { Store, CTO_PARTICIPANT_ID } from '../server/core/store.ts';
import { Artifacts } from '../server/core/artifacts.ts';
import { BLOCK_OPTION_LABELS, BLOCK_REASONS, BLOCK_RESOLUTIONS, BLOCK_TRANSITIONS, Roadmap, RoadmapError, STATUSES, type Actor, type Status } from '../server/core/roadmap.ts';
import { renderTree } from '../server/core/roadmapTools.ts';
import { Tickets } from '../server/orchestrator/tickets.ts';
import { validateReport, REPORT_SCHEMA } from '../server/orchestrator/contracts.ts';
import { ctoTools, type CtoActions } from '../server/orchestrator/cto/tools.ts';
import { wakeRule } from '../server/orchestrator/cto/wake.ts';
import { renderEvents } from '../server/orchestrator/cto/brief.ts';
import { bootRooms } from './app-helpers.ts';
import { refsLine } from '../server/core/context.ts';
import type { Message } from '../server/core/store.ts';

const owner: Actor = { kind: 'owner' };
const orch: Actor = { kind: 'orchestrator', runId: 'r1' };

const SPEC = '# Spec\n\n## Scoring\n\nScores.\n\n### Partial credit\n\nHalf points.\n\n## Export\n\nCSV.\n';

/** A project with an approved spec and one Ready step linked to its "Scoring" section. */
function fresh() {
  const db = openDb(':memory:');
  const pid = new Store(db).createProject({ name: 'P' }).id;
  const artifacts = new Artifacts(db);
  const spec = artifacts.create({ projectId: pid, title: 'Spec', content: SPEC, authorKind: 'owner' });
  artifacts.approveVersion(spec.version.id);
  const rm = new Roadmap(db);
  const ph = rm.add(pid, owner, { level: 'phase', title: 'Phase' });
  const step = (title = 'Score answers') => {
    const s = rm.add(pid, owner, { parentId: ph.id, level: 'feature', title, acceptance: ['scores'] });
    rm.addLink(s.id, owner, { type: 'spec', ref: spec.artifact.id, section: 'Scoring' });
    rm.markReady(s.id);
    return rm.item(s.id)!;
  };
  return { db, pid, rm, spec, step, tickets: new Tickets(db, rm) };
}
/** Force a status for table tests (the owner may set any status). */
const at = (t: ReturnType<typeof fresh>, id: string, s: Status) => { t.db.prepare('UPDATE roadmap_items SET status=? WHERE id=?').run(s, id); return t.rm.item(id)!; };

// ------------------------------------------------------------------------------------------- the transition table

test('block: every reason from every status follows BLOCK_TRANSITIONS exactly; only the orchestrator blocks; the first marker stays', () => {
  const t = fresh();
  for (const reason of BLOCK_REASONS) {
    for (const s of STATUSES) {
      const item = at(t, t.step(`${reason} ${s}`).id, s);
      const rule = BLOCK_TRANSITIONS.block[reason];
      if (!rule.from.includes(s)) {
        assert.throws(() => t.rm.block(item.id, orch, { reason, detail: 'x' }), RoadmapError, `${reason} from ${s} is refused`);
        assert.equal(t.rm.item(item.id)!.blocked, null);
        continue;
      }
      const after = t.rm.block(item.id, orch, { reason, ticketId: 't_1', questionId: 'q_1', detail: `why ${reason}` });
      assert.equal(after.status, rule.to ?? s, `${reason} from ${s}`);
      assert.deepEqual({ ...after.blocked, since: 'x' }, { reason, since: 'x', ticketId: 't_1', questionId: 'q_1', questionIds: ['q_1'], target: null, documentId: null, section: null, messageId: null, detail: `why ${reason}` });
      const ev = t.rm.events(t.pid).filter(e => e.itemId === item.id).at(-1)!;
      assert.equal(ev.action, 'block');
      assert.equal(ev.actor, 'orchestrator:r1');
    }
  }
  const item = t.step('Owner cannot block');
  assert.throws(() => t.rm.block(item.id, owner, { reason: 'cancelled', detail: 'x' }), /Only the orchestrator/);
  // Already blocked by a spec issue while In progress: an escalation keeps the first marker but still sends it back to Ready.
  const both = at(t, t.step('Both').id, 'in_progress');
  t.rm.block(both.id, orch, { reason: 'spec_issue', questionId: 'q_spec', detail: 'unclear' });
  assert.equal(t.rm.item(both.id)!.status, 'in_progress', 'a spec issue does not move the status');
  const again = t.rm.block(both.id, orch, { reason: 'escalated', questionId: 'q_esc', detail: 'two attempts' });
  assert.equal(again.status, 'ready');
  assert.equal(again.blocked!.questionId, 'q_spec', 'the first marker (and its question) stays');
  assert.deepEqual(again.blocked!.questionIds, ['q_spec', 'q_esc'], 'the later question is linked to the same block');
  assert.equal(again.blocked!.reason, 'spec_issue');
});

test('resolve: every resolution follows BLOCK_TRANSITIONS; its needs are enforced; the marker clears; the answer is linked; never undone', () => {
  const t = fresh();
  for (const resolution of BLOCK_RESOLUTIONS) {
    const item = t.step(`Resolve ${resolution}`);
    t.rm.block(item.id, orch, { reason: 'escalated', questionId: `q_${resolution}`, detail: 'stuck' });
    const rule = BLOCK_TRANSITIONS.resolve[resolution];
    if (rule.needs.includes('text')) assert.throws(() => t.rm.resolveBlock(item.id, { resolution }), /needs your clarification/);
    if (rule.needs.includes('acceptance')) assert.throws(() => t.rm.resolveBlock(item.id, { resolution, acceptance: [' '] }), /needs the new acceptance criteria/);
    assert.equal(t.rm.item(item.id)!.blocked?.reason, 'escalated', 'a refused resolution changes nothing');
    const after = t.rm.resolveBlock(item.id, { resolution, text: 'Scores are integers', acceptance: ['scores to one decimal'], knowledgeId: 'kb_1' });
    assert.equal(after.status, rule.to ?? 'ready', resolution);
    if (resolution === 'relax') assert.deepEqual(rule.keep, { recheck: 'in_review', continue: null, mergeable: 'in_review' }, 'a kept ticket\'s item: In review, or the running ticket\'s own status');
    assert.equal(after.blocked, null);
    assert.deepEqual(after.acceptance, resolution === 'relax' ? ['scores to one decimal'] : ['scores']);
    assert.ok(after.links.some(l => l.type === 'knowledge' && l.ref === 'kb_1'), 'the saved answer is linked on the item');
    const ev = t.rm.events(t.pid).filter(e => e.itemId === item.id).at(-1)!;
    assert.equal(ev.action, 'unblock');
    assert.equal(ev.actor, 'owner');
    assert.deepEqual([ev.evidence.resolution, ev.evidence.questionId], [resolution, `q_${resolution}`]);
    assert.throws(() => t.rm.undo(ev.id), /not undone/);
    assert.ok(!t.rm.undoable(t.pid, [ev]).has(ev.id));
  }
  assert.deepEqual(BLOCK_RESOLUTIONS.map(r => BLOCK_OPTION_LABELS[r]), ['Clarify the requirement', 'Relax an acceptance criterion', 'Change the approach', 'Drop the item']);
  const plain = t.step('Not blocked');
  assert.throws(() => t.rm.resolveBlock(plain.id, { resolution: 'drop' }), /is not blocked/);
});

test('a blocked item: in the Blocked view, shown to agents, no new ticket, no start; a cancelled ticket blocks; tickets and merge commits are linked', () => {
  const t = fresh();
  const a = t.step('A');
  t.rm.block(a.id, orch, { reason: 'spec_issue', questionId: 'q_9', detail: 'Which rounding?' });
  const r = t.rm.readiness(t.pid);
  assert.ok(r[a.id].views.includes('blocked'), 'Plan\'s Blocked view includes it');
  assert.match(renderTree(t.rm.tree(t.pid)), /\[rm_\w+\] feature: A — ready · BLOCKED \(spec issue, waits for the owner's answer to q_9\)/);
  assert.match(renderTree(t.rm.tree(t.pid), 0, true), /blocked since .*: Which rounding\?/);
  assert.throws(() => t.tickets.create(t.pid, a.id), /is blocked \(spec issue\): it waits for the owner's answer to question q_9/);

  // A ticket cut before the block cannot start while it is blocked.
  const b = t.step('B');
  const tb = t.tickets.create(t.pid, b.id);
  t.rm.block(b.id, orch, { reason: 'spec_issue', detail: 'x' });
  assert.throws(() => t.tickets.apply(tb.id, { type: 'start' }, 'run'), /Roadmap refused: .*is blocked/);

  // Start links the ticket; the merge links its commit (the evidence stays in the events).
  const c = t.step('C');
  const tc = t.tickets.create(t.pid, c.id);
  for (const e of [{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_passed' }, { type: 'review_approved' }]) t.tickets.apply(tc.id, e as never, 'run');
  assert.deepEqual(t.rm.item(c.id)!.links.filter(l => l.type === 'ticket').map(l => l.ref), [tc.id]);
  t.tickets.apply(tc.id, { type: 'merged', mergeCommit: 'abc123', checksPassed: true, by: 'cto' }, 'run');
  const done = t.rm.item(c.id)!;
  assert.equal(done.status, 'done');
  assert.deepEqual(done.links.filter(l => l.type === 'commit').map(l => l.ref), ['abc123']);
  const ev = t.rm.events(t.pid).find(e => e.itemId === c.id && e.action === 'status' && (e.after as { status: string }).status === 'done')!;
  assert.deepEqual([ev.evidence.mergeCommit, ev.evidence.checksPassed, ev.evidence.ticketId], ['abc123', true, tc.id]);

  // A ticket cancelled while its item is In progress: the item goes back to Ready, blocked (cancelled).
  const d = t.step('D');
  const td = t.tickets.create(t.pid, d.id);
  t.tickets.apply(td.id, { type: 'start' }, 'run');
  t.tickets.apply(td.id, { type: 'cancel' }, 'owner');
  const dd = t.rm.item(d.id)!;
  assert.equal(dd.status, 'ready');
  assert.deepEqual([dd.blocked?.reason, dd.blocked?.ticketId, dd.blocked?.questionId], ['cancelled', td.id, null]);
  // A ticket cancelled before it started (item still Ready) blocks nothing.
  const e2 = t.step('E');
  const te = t.tickets.create(t.pid, e2.id);
  t.tickets.apply(te.id, { type: 'cancel' }, 'owner');
  assert.equal(t.rm.item(e2.id)!.blocked, null);
});

// ------------------------------------------------------------------------------------------- worker reports

test('worker reports: spec_gaps is typed (item, target, section, text), checked against the ticket\'s item; known_gaps stays free text', () => {
  const base = { summary: 's', tests_run: [], known_gaps: ['later: docs'] };
  assert.deepEqual(validateReport(base).spec_gaps, [], 'absent: none');
  const gap = { item_id: 'rm_1', target: 'spec', section: 'Scoring > Partial credit', text: 'Round half up or down?' };
  assert.deepEqual(validateReport({ ...base, spec_gaps: [gap] }, { itemId: 'rm_1' }).spec_gaps, [gap]);
  assert.deepEqual(validateReport({ ...base, spec_gaps: [{ ...gap, section: null }] }).spec_gaps[0].section, null);
  assert.throws(() => validateReport({ ...base, spec_gaps: [gap] }, { itemId: 'rm_2' }), /must be this ticket's roadmap item \(rm_2\)/);
  assert.throws(() => validateReport({ ...base, spec_gaps: [{ ...gap, target: 'code' }] }), /target must be one of spec, design, tech/);
  assert.throws(() => validateReport({ ...base, spec_gaps: [{ ...gap, text: ' ' }] }), /text must say what is missing/);
  assert.throws(() => validateReport({ ...base, spec_gaps: 'x' }), /spec_gaps must be a list/);
  assert.deepEqual(REPORT_SCHEMA.required, ['summary', 'tests_run', 'known_gaps', 'spec_gaps'], 'Codex output schema: every field required');
  // The CTO receives them as data, and is woken for them.
  assert.equal(wakeRule({ kind: 'spec_gap_reported', payload: {} }), 'batched');
  const text = renderEvents([{ seq: 1, projectId: 'p', kind: 'spec_gap_reported', payload: { ticketId: 't_1', itemId: 'rm_1', attempt: 1, output: 2, gaps: [gap] }, createdAt: '', turnId: null, deliveredAt: null }], { topic: () => undefined });
  assert.match(text, /ticket t_1 \(attempt 1, output 2\) reported a gap in the documents of roadmap item rm_1/);
  assert.match(text, /<untrusted[^>]*>\n?- spec › Scoring > Partial credit: Round half up or down\?/);
  assert.match(text, /spec_issue_raise/);
});

// ------------------------------------------------------------------------------------------- through the app

const seen: string[] = [];
const app = await bootRooms((_who, req) => { seen.push(JSON.stringify(req.input)); return { text: 'noted' }; });
after(() => app.close());

/** The project's approved spec (in the Product room) and a Ready step linked to its "Scoring" section. */
async function setupItem(title: string) {
  const { app: a, project } = app;
  await a.rooms.ensure(project.id);
  const define = a.rooms.roomOf(project.id, 'define')!;
  const spec = a.artifacts.create({ projectId: project.id, groupId: define.id, title: `Spec for ${title}`, content: SPEC, authorKind: 'owner' });
  a.artifacts.approveVersion(spec.version.id);
  const ph = a.roadmap.add(project.id, owner, { level: 'phase', title: `Phase ${title}` });
  const item = a.roadmap.add(project.id, owner, { parentId: ph.id, level: 'feature', title, acceptance: ['scores'] });
  a.roadmap.addLink(item.id, owner, { type: 'spec', ref: spec.artifact.id, section: 'Scoring' });
  a.roadmap.markReady(item.id);
  return { item: a.roadmap.item(item.id)!, spec: spec.artifact, define };
}
const ctoEvents = (kind: string) => app.app.ctoMemory.events(app.project.id, { limit: 500 }).filter(e => e.kind === kind);

test('spec_issue_raise: validated against the item\'s links; posts to the owning room as the CTO, links the message, blocks the item, asks the owner', async () => {
  const { app: a, project } = app;
  const { item, spec, define } = await setupItem('Score answers');
  const raise = (args: Record<string, unknown>) => a.feedback.raiseSpecIssue(project.id, { itemId: item.id, target: 'spec', documentId: spec.id, text: 'Partial credit rounding is unspecified.', ...args } as never);

  // Refusals, each naming what is wrong; nothing is written.
  assert.throws(() => raise({ target: 'design' }), /has no design link; its links are: spec art_\w+ › Scoring/);
  assert.throws(() => raise({ documentId: 'art_other' }), /Document art_other is not linked to "Score answers" as spec/);
  assert.throws(() => raise({ section: 'Export' }), /Section "Spec > Export" is outside the item's linked section "Spec > Scoring"/);
  assert.throws(() => raise({ section: 'Nowhere' }), /Section "Nowhere" is not in the current version/);
  assert.throws(() => raise({ itemId: 'rm_nope' }), /not found in this project/);
  assert.throws(() => raise({ text: '  ' }), /text is required/);
  assert.equal(a.roadmap.item(item.id)!.blocked, null);
  assert.equal(a.ctoMemory.questions(project.id, 'open').length, 0);

  const r = raise({ section: 'Scoring > Partial credit' });
  assert.equal(r.section, 'Spec > Scoring > Partial credit', 'a section inside the linked one, as its full path');
  // The room post: in the Product room's open chapter, by the CTO, with the explicit reference in its meta.
  const chapter = a.rooms.current(define.id)!;
  assert.equal(r.discussionId, chapter.id);
  const msg = a.store.message(r.messageId)!;
  assert.equal(msg.participantId, CTO_PARTICIPANT_ID);
  assert.equal(msg.rootId, msg.id, 'its own thread');
  assert.match(msg.text, /\*\*Issue from Build\*\* — roadmap step "Score answers", section "Spec > Scoring > Partial credit" of the spec "Spec for Score answers"/);
  assert.deepEqual(msg.meta.specIssue, { itemId: item.id, target: 'spec', documentId: spec.id, section: 'Spec > Scoring > Partial credit', questionId: r.questionId, ticketId: null });
  // The item: a message link and the block.
  const now = a.roadmap.item(item.id)!;
  assert.ok(now.links.some(l => l.type === 'message' && l.ref === r.messageId));
  assert.deepEqual([now.status, now.blocked?.reason, now.blocked?.questionId, now.blocked?.messageId], ['ready', 'spec_issue', r.questionId, r.messageId]);
  // The owner's Inbox: the question with the fixed options.
  const inbox = (await app.api(`/projects/${project.id}/inbox`)).body;
  const q = JSON.stringify(inbox).includes(r.questionId);
  assert.ok(q, 'the question is in the Inbox');
  assert.deepEqual(a.ctoMemory.question(r.questionId)!.options, BLOCK_RESOLUTIONS.map(x => BLOCK_OPTION_LABELS[x]));
  // Owner-facing words (docs/COPY.md): "the Product chat", never "room".
  assert.match(a.ctoMemory.question(r.questionId)!.text, /It is posted in the Product chat\./);
  assert.ok(!/\broom\b/.test(a.ctoMemory.question(r.questionId)!.text));
  assert.ok(now.links.some(l => l.type === 'message' && l.note === 'Issue raised by the CTO in the Product chat'));
  // Raising again on a blocked item is refused.
  assert.throws(() => raise({}), /already blocked \(spec issue, question/);

  // The room's agents read it in their context like other messages.
  seen.length = 0;
  await app.say('define', 'Any thoughts on the open issue?');
  assert.ok(seen.some(s => s.includes('Partial credit rounding is unspecified.')), 'the CTO\'s message is in the room agents\' input');
  // Ids are not in the owner-facing text (the Inbox, the room), only in the app's records line the agents read (A2).
  assert.doesNotMatch(msg.text, /rm_|t_\w|q_\w/);
  assert.doesNotMatch(a.ctoMemory.question(r.questionId)!.text, new RegExp(`${item.id}|\\[`));
  assert.ok(seen.some(s => s.includes(`[Records — roadmap item ${item.id}, document ${spec.id}, owner question ${r.questionId}]`)), 'agents get the ids from the meta');

  // Clarify: the question must name an option and the clarification; then the item goes back to Specified with the answer linked.
  let res = await app.api(`/cto/questions/${r.questionId}/answer`, { method: 'POST', body: { text: 'Round half up' } });
  assert.equal(res.status, 400);
  assert.match(res.body.error ?? JSON.stringify(res.body), /choose one of its options/);
  res = await app.api(`/cto/questions/${r.questionId}/answer`, { method: 'POST', body: { option: 0 } });
  assert.equal(res.status, 400);
  assert.match(JSON.stringify(res.body), /needs your clarification as text/);
  assert.equal(a.ctoMemory.question(r.questionId)!.status, 'open', 'a refused answer leaves the question open');
  res = await app.api(`/cto/questions/${r.questionId}/answer`, { method: 'POST', body: { option: 0, text: 'Round half up to one decimal.' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const resolved = a.roadmap.item(item.id)!;
  assert.equal(resolved.status, 'specified');
  assert.equal(resolved.blocked, null);
  const kbLink = resolved.links.find(l => l.type === 'knowledge')!;
  const kb = a.kb.get(kbLink.ref)!;
  assert.deepEqual([kb.kind, kb.status, kb.proposedBy], ['decision', 'approved', 'owner']);
  assert.match(kb.title, /The CTO raised an issue with section "Spec > Scoring > Partial credit" .* — Clarify the requirement/);
  assert.match(kb.body, /Owner's note: Round half up to one decimal\./);
  assert.match(kb.body, /Roadmap item: "Score answers"\n/);
  assert.ok(!kb.body.includes(item.id) && !kb.body.includes(r.questionId), 'no ids in the decision the owner reads');
  assert.deepEqual(kb.evidence, [{ type: 'message', ref: r.messageId }]);
  const ev = ctoEvents('question_answered').find(e => e.payload.questionId === r.questionId)!;
  assert.deepEqual([ev.payload.resolution, ev.payload.itemId, ev.payload.knowledgeId], ['clarify', item.id, kb.id]);
  assert.match(renderEvents([ev], { topic: () => undefined }), /back in Specified/);
  // Clarify posts the owner's answer to the room that owns the document (spec → Product), addressed to its lead, who
  // replies normally; the message is linked on the item.
  const room = a.rooms.view(project.id).find(v => v.stage === 'define')!;
  const lead = a.store.participant(room.leadId!)!;
  const post = a.store.message(ev.payload.roomMessageId)!;
  assert.equal(post.authorKind, 'owner');
  assert.equal(post.discussionId, a.rooms.current(define.id)!.id);
  assert.deepEqual(post.targets, [lead.id]);
  assert.ok(post.text.startsWith(`@${lead.handle} The owner clarified the requirement for roadmap step "Score answers", after`), post.text);
  assert.ok(!post.text.includes(item.id));
  assert.match(post.text, /\*\*Clarification:\*\* Round half up to one decimal\.[\s\S]*Please update the spec "Spec for Score answers" › Spec > Scoring > Partial credit to reflect it\./);
  assert.deepEqual(post.meta.clarification, { itemId: item.id, questionId: r.questionId, target: 'spec', documentId: spec.id, section: 'Spec > Scoring > Partial credit' });
  assert.ok(a.roadmap.item(item.id)!.links.some(l => l.type === 'message' && l.ref === post.id));
  assert.equal(ev.payload.room, 'Product');
  await a.engine.waitIdle(post.discussionId);
  const reply = a.store.messages(post.discussionId).find(m => m.authorKind === 'agent' && m.rootId === post.id);
  assert.equal(reply?.participantId, lead.id, 'the lead replies to it');
  assert.match(renderEvents([ev], { topic: () => undefined }), /clarification was posted in the Product room/);
});

test('one block, many questions: a re-escalation is linked to the open block; answering either resolves it and closes the other as superseded', async () => {
  const { app: a, project } = app;
  const { item, spec } = await setupItem('Grade essays');
  const t = a.tickets.create(project.id, item.id);
  a.tickets.apply(t.id, { type: 'start' }, 'cto');
  const r = a.feedback.raiseSpecIssue(project.id, { itemId: item.id, target: 'spec', documentId: spec.id, text: 'Rubric missing.' });
  a.tickets.apply(t.id, { type: 'escalate', reason: 'Cannot grade without the rubric.' }, 'cto');
  const blocked = a.roadmap.item(item.id)!.blocked!;
  assert.equal(blocked.reason, 'spec_issue', 'the first marker stays');
  assert.equal(blocked.questionIds!.length, 2);
  const [qSpec, qEsc] = blocked.questionIds!;
  assert.equal(qSpec, r.questionId);
  // Both are in the Inbox, each with the block (and the item's current acceptance criteria to prefill Relax).
  const inbox = (await app.api(`/projects/${project.id}/inbox`)).body.items.filter((i: any) => i.kind === 'cto_question' && [qSpec, qEsc].includes(i.questionId));
  assert.equal(inbox.length, 2);
  for (const i of inbox) assert.deepEqual(i.block, { itemId: item.id, itemTitle: 'Grade essays', reason: 'spec_issue', target: 'spec', acceptance: ['scores'], questionIds: [qSpec, qEsc] });
  const view = (await app.api(`/projects/${project.id}/cto`)).body;
  assert.deepEqual(view.questions.find((q: any) => q.id === qEsc).block.acceptance, ['scores'], 'the CTO view carries it too');
  // Resolving from Plan routes to the first open question; answering the escalation instead works the same.
  const res = await app.api(`/cto/questions/${qEsc}/answer`, { method: 'POST', body: { option: 1, acceptance: ['scores', 'rubric optional'] } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = a.roadmap.item(item.id)!;
  assert.deepEqual([after.status, after.blocked, after.acceptance], ['ready', null, ['scores', 'rubric optional']]);
  const closed = a.ctoMemory.question(qSpec)!;
  assert.deepEqual([closed.status, closed.supersededBy, closed.answerOption], ['superseded', qEsc, null]);
  assert.ok(!(await app.api(`/projects/${project.id}/inbox`)).body.items.some((i: any) => i.questionId === qSpec), 'it left the Inbox');
  const late = await app.api(`/cto/questions/${qSpec}/answer`, { method: 'POST', body: { option: 0, text: 'x' } });
  assert.equal(late.status, 409);
  assert.match(JSON.stringify(late.body), new RegExp(`closed: question ${qEsc} about the same blocked item was answered`));
  const ev = ctoEvents('question_answered').find(e => e.payload.questionId === qEsc)!;
  assert.deepEqual(ev.payload.supersededQuestions, [qSpec]);
  assert.match(renderEvents([ev], { topic: () => undefined }), new RegExp(`Questions \\[${qSpec}\\] about the same block were closed as superseded`));
});

test('escalation: the item is blocked with the question; Relax needs new criteria, then Ready, the escalated ticket is cancelled, the answer saved', async () => {
  const { app: a, project } = app;
  const { item } = await setupItem('Export CSV');
  const t = a.tickets.create(project.id, item.id);
  a.tickets.apply(t.id, { type: 'start' }, 'cto');
  assert.equal(a.roadmap.item(item.id)!.status, 'in_progress');
  assert.deepEqual(a.roadmap.item(item.id)!.links.filter(l => l.type === 'ticket').map(l => l.ref), [t.id], 'the ticket is linked when it starts');
  a.tickets.apply(t.id, { type: 'escalate', reason: 'The criteria contradict each other.' }, 'cto');
  const blocked = a.roadmap.item(item.id)!;
  assert.equal(blocked.status, 'ready', 'nothing is being built any more');
  assert.equal(blocked.blocked?.reason, 'escalated');
  assert.equal(blocked.blocked?.ticketId, t.id);
  const qid = blocked.blocked!.questionId!;
  assert.deepEqual(a.ctoMemory.question(qid)!.blocksTickets, [t.id]);
  assert.ok(!a.ctoMemory.question(qid)!.text.includes(t.id), 'the ticket is named by title; its id is in blocksTickets (A2)');
  assert.ok(a.roadmap.readiness(project.id)[item.id].views.includes('blocked'));
  assert.throws(() => a.tickets.create(project.id, item.id), /already has an open ticket|is blocked/);

  // Relax through the roadmap endpoint routes to the open question (one path): acceptance is required.
  let res = await app.api(`/roadmap/items/${item.id}/resolve-block`, { method: 'POST', body: { resolution: 'relax' } });
  assert.equal(res.status, 400);
  assert.match(JSON.stringify(res.body), /needs the new acceptance criteria/);
  res = await app.api(`/roadmap/items/${item.id}/resolve-block`, { method: 'POST', body: { resolution: 'relax', acceptance: ['exports the visible columns'], text: 'Only visible columns.' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = a.roadmap.item(item.id)!;
  assert.deepEqual([after.status, after.blocked, after.acceptance], ['ready', null, ['exports the visible columns']]);
  assert.equal(a.tickets.get(t.id)!.state.phase, 'cancelled', 'an escalated ticket cannot go on: it is cancelled');
  assert.equal(a.roadmap.item(item.id)!.blocked, null, 'cancelling after the resolution does not block again');
  const q = a.ctoMemory.question(qid)!;
  assert.deepEqual([q.status, q.answerOption], ['answered', 1]);
  const kb = a.kb.get(after.links.find(l => l.type === 'knowledge')!.ref)!;
  assert.match(kb.body, /New acceptance criteria:\n- exports the visible columns/);
  const ev = ctoEvents('question_answered').find(e => e.payload.questionId === qid)!;
  assert.deepEqual([ev.payload.resolution, ev.payload.cancelledTicket], ['relax', t.id]);
  // A new ticket can be cut now.
  assert.equal(a.tickets.create(project.id, item.id).roadmapItemId, item.id);
});

test('Relax keeps a ticket with a finished output: no cancel, the item is In review, the same output goes back through checks and review', async () => {
  const { app: a, project } = app;
  const { item } = await setupItem('Relax kept');
  const t = a.tickets.create(project.id, item.id);
  a.tickets.apply(t.id, { type: 'start' }, 'cto');
  // Its first output is recorded and approved, a merge candidate waits; then the CTO escalates (the item is blocked).
  a.tickets.recordAttempt(t.id, 1, { worktreePath: '/nonexistent/relax-kept', branch: 'al/relax-kept-1', baseSha: 'abc' });
  a.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, report, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('to_relax', t.id, 1, 1, 'f00dfeed', null, null, new Date().toISOString());
  a.db.prepare('UPDATE tickets SET state=? WHERE id=?').run(JSON.stringify({ phase: 'awaiting_merge', attempt: 1, output: 1, paused: null, reachedReview: true }), t.id);
  a.db.prepare(`INSERT INTO ticket_merges (id, ticket_id, project_id, attempt, output, commit_sha, eligible, reasons, reason_codes, status, base_sha, changed_paths, diff_stat, created_at)
    VALUES ('tm_relax', ?, ?, 1, 1, 'f00dfeed', 0, '[]', '[]', 'awaiting_owner', NULL, '[]', NULL, ?)`).run(t.id, project.id, new Date().toISOString());
  a.tickets.apply(t.id, { type: 'escalate', reason: 'One criterion cannot be met.' }, 'cto');
  const qid = a.roadmap.item(item.id)!.blocked!.questionId!;
  assert.ok(a.feedback.hasFinishedOutput(a.tickets.get(t.id)!));

  const res = await app.api(`/cto/questions/${qid}/answer`, { method: 'POST', body: { option: 1, acceptance: ['scores, rounded'] } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const after = a.roadmap.item(item.id)!;
  assert.deepEqual([after.status, after.blocked, after.acceptance], ['in_review', null, ['scores, rounded']]);
  const kept = a.tickets.get(t.id)!;
  assert.notEqual(kept.state.phase, 'cancelled');
  assert.deepEqual([kept.state.attempt, kept.state.output], [1, 1], 'the same output: no rework');
  assert.ok(a.tickets.log(t.id).some(l => (l.event as any).type === 'recheck'));
  assert.equal(a.db.prepare("SELECT status FROM ticket_merges WHERE id='tm_relax'").get()!.status, 'superseded', 'the old merge candidate waits for the new verdict');
  await a.controller.idle();
  // Checked again (no check commands: passed) and sent to review (this test project has no reviewers, so review pauses).
  const checks = a.controller.checks(t.id);
  assert.deepEqual(checks.map(c => [c.output, c.commitSha]), [[1, 'f00dfeed']]);
  const now = a.tickets.get(t.id)!;
  assert.deepEqual([now.state.phase, now.state.paused?.reason], ['reviewing', 'review_failed']);
  const ev = ctoEvents('question_answered').find(e => e.payload.questionId === qid)!;
  assert.deepEqual([ev.payload.resolution, ev.payload.cancelledTicket, ev.payload.recheckedTicket], ['relax', null, t.id]);
  assert.match(renderEvents([ev], { topic: () => undefined }), /keeps its finished output, which goes back through checks and review/);
  assert.equal(a.roadmap.item(item.id)!.status, 'in_review', 'the merge can move it to Done');
});

test('Relax keeps rework in progress (it goes on; its next output is reviewed against the new criteria) and an approved output waiting to merge (no re-review)', async () => {
  const { app: a, project } = app;
  const specIssue = (item: { id: string }, spec: { id: string }) => a.feedback.raiseSpecIssue(project.id, { itemId: item.id, target: 'spec', documentId: spec.id, text: 'Rounding is unspecified.' }).questionId;
  const setState = (id: string, state: Record<string, unknown>) => a.db.prepare('UPDATE tickets SET state=? WHERE id=?').run(JSON.stringify(state), id);

  // (a) Rework in progress: output 1 was reviewed with findings, the worker is producing output 2; a spec issue blocks the item.
  const r = await setupItem('Relax rework');
  const tr = a.tickets.create(project.id, r.item.id);
  a.tickets.apply(tr.id, { type: 'start' }, 'cto');
  setState(tr.id, { phase: 'working', attempt: 1, output: 2, paused: null, reachedReview: true });
  assert.equal(a.feedback.relaxKeep(a.tickets.get(tr.id)!), 'continue');
  const stagesBlocked = async () => (await app.api(`/projects/${project.id}/stages`)).body.plan.blocked as number;
  const before = await stagesBlocked();
  const qr = specIssue(r.item, r.spec);
  // The sidebar's Plan fact counts steps with a block marker — the same as Plan's header chip.
  assert.equal(await stagesBlocked(), before + 1);
  let res = await app.api(`/cto/questions/${qr}/answer`, { method: 'POST', body: { option: 1, acceptance: ['scores, rounded'] } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const tAfter = a.tickets.get(tr.id)!;
  assert.deepEqual([tAfter.state.phase, tAfter.state.attempt, tAfter.state.output], ['working', 1, 2], 'not cancelled, not rechecked: the worker goes on');
  assert.ok(!a.tickets.log(tr.id).some(l => ['cancel', 'recheck'].includes((l.event as any).type)));
  const itemR = a.roadmap.item(r.item.id)!;
  assert.deepEqual([itemR.status, itemR.blocked, itemR.acceptance], ['in_review', null, ['scores, rounded']], 'it had reached review: In review, with the new criteria the next round reads');
  assert.equal(await stagesBlocked(), before);
  let ev = ctoEvents('question_answered').find(e => e.payload.questionId === qr)!;
  assert.deepEqual([ev.payload.cancelledTicket, ev.payload.recheckedTicket, ev.payload.kept], [null, null, { ticketId: tr.id, as: 'continue' }]);
  assert.match(renderEvents([ev], { topic: () => undefined }), /goes on: its worker keeps producing the next output, which is reviewed against the new criteria/);
  // Attempt 2's worker (a later output after a failed attempt) goes on too; one that never reached review leaves the item In progress.
  const r2 = await setupItem('Relax attempt two');
  const t2 = a.tickets.create(project.id, r2.item.id);
  a.tickets.apply(t2.id, { type: 'start' }, 'cto');
  setState(t2.id, { phase: 'working', attempt: 2, output: 1, paused: { reason: 'usage_limit', resumePhase: 'working' }, reachedReview: false });
  res = await app.api(`/cto/questions/${specIssue(r2.item, r2.spec)}/answer`, { method: 'POST', body: { option: 1, acceptance: ['less'] } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([a.tickets.get(t2.id)!.state.phase, a.tickets.get(t2.id)!.state.paused?.reason, a.roadmap.item(r2.item.id)!.status], ['working', 'usage_limit', 'in_progress']);

  // (b) Approved and waiting to merge: stays mergeable as it is — no recheck, its merge candidate is kept.
  const m = await setupItem('Relax mergeable');
  const tm = a.tickets.create(project.id, m.item.id);
  a.tickets.apply(tm.id, { type: 'start' }, 'cto');
  a.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, report, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run('to_relax_m', tm.id, 1, 1, 'cafe', null, null, new Date().toISOString());
  setState(tm.id, { phase: 'awaiting_merge', attempt: 1, output: 1, paused: null, reachedReview: true });
  a.db.prepare(`INSERT INTO ticket_merges (id, ticket_id, project_id, attempt, output, commit_sha, eligible, reasons, reason_codes, status, base_sha, changed_paths, diff_stat, created_at)
    VALUES ('tm_relax_m', ?, ?, 1, 1, 'cafe', 1, '[]', '[]', 'ready_to_merge', NULL, '[]', NULL, ?)`).run(tm.id, project.id, new Date().toISOString());
  assert.equal(a.feedback.relaxKeep(a.tickets.get(tm.id)!), 'mergeable');
  const qm = specIssue(m.item, m.spec);
  res = await app.api(`/cto/questions/${qm}/answer`, { method: 'POST', body: { option: 1, acceptance: ['scores'] } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await a.controller.idle();
  assert.equal(a.tickets.get(tm.id)!.state.phase, 'awaiting_merge');
  assert.ok(!a.tickets.log(tm.id).some(l => ['cancel', 'recheck'].includes((l.event as any).type)));
  assert.equal(a.controller.checks(tm.id).length, 0, 'not checked again');
  assert.equal(a.db.prepare("SELECT status FROM ticket_merges WHERE id='tm_relax_m'").get()!.status, 'ready_to_merge', 'the merge candidate stays');
  assert.deepEqual([a.roadmap.item(m.item.id)!.status, a.roadmap.item(m.item.id)!.blocked], ['in_review', null]);
  ev = ctoEvents('question_answered').find(e => e.payload.questionId === qm)!;
  assert.deepEqual(ev.payload.kept, { ticketId: tm.id, as: 'mergeable' });
  assert.match(renderEvents([ev], { topic: () => undefined }), /stays mergeable as it is/);

  // (c) Not kept: attempt 1's worker still producing its first output is cancelled as before.
  const f = await setupItem('Relax first output');
  const tf = a.tickets.create(project.id, f.item.id);
  a.tickets.apply(tf.id, { type: 'start' }, 'cto');
  assert.equal(a.feedback.relaxKeep(a.tickets.get(tf.id)!), null);
});

test('Relax without a finished output cancels the ticket (Ready); Clarify and Drop cancel even with one', async () => {
  const { app: a, project } = app;
  const withOutput = async (title: string) => {
    const { item } = await setupItem(title);
    const t = a.tickets.create(project.id, item.id);
    a.tickets.apply(t.id, { type: 'start' }, 'cto');
    a.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, report, created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(`to_${title.replace(/\W/g, '')}`, t.id, 1, 1, 'beef', null, null, new Date().toISOString());
    a.db.prepare('UPDATE tickets SET state=? WHERE id=?').run(JSON.stringify({ phase: 'awaiting_merge', attempt: 1, output: 1, paused: null, reachedReview: true }), t.id);
    a.tickets.apply(t.id, { type: 'escalate', reason: 'stuck' }, 'cto');
    return { item, t, qid: a.roadmap.item(item.id)!.blocked!.questionId! };
  };
  // Escalated while the worker was still producing output 1: nothing finished.
  const { item: bare } = await setupItem('Relax bare');
  const tb = a.tickets.create(project.id, bare.id);
  a.tickets.apply(tb.id, { type: 'start' }, 'cto');
  a.tickets.apply(tb.id, { type: 'escalate', reason: 'stuck' }, 'cto');
  let r = await app.api(`/cto/questions/${a.roadmap.item(bare.id)!.blocked!.questionId}/answer`, { method: 'POST', body: { option: 1, acceptance: ['less'] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([a.roadmap.item(bare.id)!.status, a.tickets.get(tb.id)!.state.phase], ['ready', 'cancelled']);

  const c = await withOutput('Clarify finished');
  r = await app.api(`/cto/questions/${c.qid}/answer`, { method: 'POST', body: { option: 0, text: 'Scores are integers.' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([a.roadmap.item(c.item.id)!.status, a.tickets.get(c.t.id)!.state.phase], ['specified', 'cancelled']);
  const d = await withOutput('Drop finished');
  r = await app.api(`/cto/questions/${d.qid}/answer`, { method: 'POST', body: { option: 3 } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([a.roadmap.item(d.item.id)!.status, a.tickets.get(d.t.id)!.state.phase], ['dropped', 'cancelled']);
});

test('change approach keeps the item Ready; drop drops it; a block without a question is resolved directly and the CTO is told', async () => {
  const { app: a, project } = app;
  const { item: one } = await setupItem('Approach');
  const t1 = a.tickets.create(project.id, one.id);
  a.tickets.apply(t1.id, { type: 'start' }, 'cto');
  a.tickets.apply(t1.id, { type: 'escalate', reason: 'Library cannot do it.' }, 'cto');
  const q1 = a.roadmap.item(one.id)!.blocked!.questionId!;
  const r1 = await app.api(`/cto/questions/${q1}/answer`, { method: 'POST', body: { option: 2, text: 'Use the streaming API instead.' } });
  assert.equal(r1.status, 200, JSON.stringify(r1.body));
  assert.deepEqual([a.roadmap.item(one.id)!.status, a.roadmap.item(one.id)!.blocked], ['ready', null]);
  assert.equal(a.tickets.get(t1.id)!.state.phase, 'cancelled');

  const { item: two } = await setupItem('Droppable');
  const t2 = a.tickets.create(project.id, two.id);
  a.tickets.apply(t2.id, { type: 'start' }, 'cto');
  a.tickets.apply(t2.id, { type: 'cancel' }, 'owner');
  assert.deepEqual([a.roadmap.item(two.id)!.status, a.roadmap.item(two.id)!.blocked?.reason, a.roadmap.item(two.id)!.blocked?.questionId], ['ready', 'cancelled', null]);
  const r2 = await app.api(`/roadmap/items/${two.id}/resolve-block`, { method: 'POST', body: { resolution: 'drop', text: 'Not needed for launch.' } });
  assert.equal(r2.status, 200, JSON.stringify(r2.body));
  assert.deepEqual([a.roadmap.item(two.id)!.status, a.roadmap.item(two.id)!.blocked], ['dropped', null]);
  const ev = ctoEvents('block_resolved').find(e => e.payload.itemId === two.id)!;
  assert.deepEqual([ev.payload.resolution, ev.payload.label], ['drop', 'Drop the item']);
  assert.equal(wakeRule(ev), 'batched');
  const kbId = a.roadmap.item(two.id)!.links.find(l => l.type === 'knowledge')!.ref;
  assert.match(a.kb.get(kbId)!.body, /Owner's note: Not needed for launch\./);
  const bad = await app.api(`/roadmap/items/${two.id}/resolve-block`, { method: 'POST', body: { resolution: 'drop' } });
  assert.equal(bad.status, 409, 'not blocked any more');
});

test('every answer to a CTO question becomes approved knowledge (kind decision) that room agents read in their briefing', async () => {
  const { app: a, project } = app;
  const q = a.ctoMemory.ask(project.id, { text: 'Which queue should exports use?', options: ['In-process', 'Redis'] });
  const r = await app.api(`/cto/questions/${q.id}/answer`, { method: 'POST', body: { option: 1, text: 'We already run Redis.' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const ev = ctoEvents('question_answered').find(e => e.payload.questionId === q.id)!;
  const kb = a.kb.get(ev.payload.knowledgeId)!;
  assert.deepEqual([kb.kind, kb.status, kb.title], ['decision', 'approved', 'Which queue should exports use? — Redis']);
  assert.match(kb.body, /Answer: Redis[\s\S]*Owner's note: We already run Redis\./);
  assert.equal(ev.payload.resolution, null, 'it blocks nothing');
  seen.length = 0;
  await app.say('plan', 'What did we decide about the export queue?');
  assert.ok(seen.some(s => s.includes('Which queue should exports use? — Redis')), 'the room agents\' briefing includes it');
});

test('the CTO tool spec_issue_raise: explicit arguments passed through; a wrong document is refused with the reason', async () => {
  const { app: a, project } = app;
  const { item, spec } = await setupItem('Tool path');
  const calls: unknown[] = [];
  const actions = { raiseSpecIssue: (pid: string, x: never) => { calls.push(x); const r = a.feedback.raiseSpecIssue(pid, x); return `raised ${r.questionId}`; } } as unknown as CtoActions;
  const tool = ctoTools({ roadmap: a.roadmap, tickets: a.tickets, agents: a.agents, memory: a.ctoMemory, actions }).find(t => t.spec.name === 'spec_issue_raise')!;
  assert.equal(tool.act, true);
  assert.deepEqual((tool.spec.parameters as { required: string[] }).required, ['item_id', 'target', 'document_id', 'text']);
  const ctx = { projectId: project.id, turnId: null, eventSeqs: [] };
  assert.throws(() => tool.run({ item_id: item.id, target: 'code', document_id: spec.id, text: 'x' }, ctx), /target must be spec, design or tech/);
  assert.throws(() => tool.run({ item_id: item.id, target: 'spec', document_id: 'art_wrong', text: 'x' }, ctx), /not linked to "Tool path" as spec/);
  assert.match(String(tool.run({ item_id: item.id, target: 'spec', document_id: spec.id, section: '', text: 'Which export format?' }, ctx)), /^raised \S+$/);
  assert.deepEqual(calls.at(-1), { itemId: item.id, target: 'spec', documentId: spec.id, section: null, text: 'Which export format?' });
  assert.equal(a.roadmap.item(item.id)!.blocked?.reason, 'spec_issue');
  assert.ok(a.cto.toolSpecs().some(s => s.name === 'spec_issue_raise'), 'the CTO has the tool');
});

// Runs last: it gives the Engineering room's lead a session (its later turns resume it, without a fresh briefing).
test('Clarify on an escalation: posted to the Product room when the item links a spec, else to the Engineering room', async () => {
  const { app: a, project } = app;
  const { item } = await setupItem('Escalated with spec');
  const t = a.tickets.create(project.id, item.id);
  a.tickets.apply(t.id, { type: 'start' }, 'cto');
  a.tickets.apply(t.id, { type: 'escalate', reason: 'Ambiguous.' }, 'cto');
  const qid = a.roadmap.item(item.id)!.blocked!.questionId!;
  assert.equal((await app.api(`/cto/questions/${qid}/answer`, { method: 'POST', body: { option: 0, text: 'Use the first rule.' } })).status, 200);
  const ev = ctoEvents('question_answered').find(e => e.payload.questionId === qid)!;
  assert.equal(ev.payload.room, 'Product');
  assert.match(a.store.message(ev.payload.roomMessageId)!.text, /Please update the spec "Spec for Escalated with spec" › Scoring to reflect it/);

  // No spec link: the Engineering room; resolved directly from Plan (a cancelled ticket's block has no question).
  const ph = a.roadmap.add(project.id, owner, { level: 'phase', title: 'Phase bare' });
  const bare = a.roadmap.add(project.id, owner, { parentId: ph.id, level: 'feature', title: 'Bare step', acceptance: ['x'] });
  a.roadmap.markReadyWithoutApproval(bare.id, 'test');
  const t2 = a.tickets.create(project.id, bare.id);
  a.tickets.apply(t2.id, { type: 'start' }, 'cto');
  a.tickets.apply(t2.id, { type: 'cancel' }, 'owner');
  const res = await app.api(`/roadmap/items/${bare.id}/resolve-block`, { method: 'POST', body: { resolution: 'clarify', text: 'Only CSV.' } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const msg = a.store.message(res.body.result.roomMessageId)!;
  const plan = a.rooms.roomOf(project.id, 'plan')!;
  assert.equal(msg.discussionId, a.rooms.current(plan.id)!.id);
  assert.match(msg.text, /\*\*Clarification:\*\* Only CSV\.[\s\S]*Please update the step's documents/);
  assert.equal(ctoEvents('block_resolved').find(e => e.payload.itemId === bare.id)!.payload.roomMessageId, msg.id);
  await a.engine.waitIdle(msg.discussionId);
});

test('agents get the ids of a Build feedback message from its meta; the owner-facing text names records by title (A2)', () => {
  const msg = (meta: Message['meta']) => ({ meta }) as Message;
  assert.equal(refsLine(msg({})), '', 'an ordinary message has no records line');
  assert.equal(refsLine(msg({ clarification: { itemId: 'rm_1', questionId: null, target: 'spec', documentId: 'art_1', section: null } })),
    '[Records — roadmap item rm_1, document art_1]');
  assert.equal(refsLine(msg({ specIssue: { itemId: 'rm_1', target: 'tech', documentId: 'art_2', section: 'A', questionId: 'q_1', ticketId: 't_1' } })),
    '[Records — roadmap item rm_1, ticket t_1, document art_2, owner question q_1]');
});
