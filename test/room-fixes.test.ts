// Room fixes from the second demo (docs/ARCHITECTURE.md §6.4a, §6.8, §6.8b, §7):
// - the roadmap has one writer per room (the lead); others propose a roadmap tool call that the lead or the owner decides;
// - several agents addressed by one owner message reply one after another, the lead first;
// - request_decision's same_as links a request to an open one (the owner answers once); turn notes list open requests;
// - text written between tool calls is narration (activity), the message body is the text after the last call;
// - the prompts tell writers not to put approval status into documents or knowledge.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootRooms } from './app-helpers.ts';
import { setup as engineSetup } from './helpers.ts';
import type { TurnRequest } from '../server/providers/types.ts';
import { replyOrder } from '../server/core/engine.ts';
import { ReplySegments } from '../server/core/replyText.ts';

type Turn = (req: TurnRequest) => Promise<string>;

/** Rooms where each fake's next turn runs the queued handler (Product: PM = gpt is the lead, Tech Lead = claude a member). */
async function rooms() {
  const queue: Record<'gpt' | 'claude', Turn[]> = { gpt: [], claude: [] };
  const seen: Record<'gpt' | 'claude', { req: TurnRequest; at: number }[]> = { gpt: [], claude: [] };
  const ended: Record<'gpt' | 'claude', number[]> = { gpt: [], claude: [] };
  const errors: unknown[] = [];
  const t = await bootRooms(async (who, req) => {
    seen[who].push({ req, at: Date.now() });
    const h = queue[who].shift();
    try { return { text: h ? await h(req) : 'ok' }; } catch (e) { errors.push(e); return { text: 'failed' }; } finally { ended[who].push(Date.now()); }
  });
  const call = async (req: TurnRequest, name: string, args: Record<string, unknown>) =>
    (await req.executeTool!({ id: name, name, arguments: args })).output;
  const turn = async (who: 'gpt' | 'claude', mention: string, h: Turn) => {
    queue[who].push(h);
    await t.say('define', `@${mention} go`);
    assert.equal(queue[who].length, 0, `${who} did not take the turn`);
    if (errors.length) throw errors.shift();
  };
  const note = (who: 'gpt' | 'claude') => seen[who].at(-1)!.req.input.at(-1)!.text;
  const people = async () => (await t.room('define')).participants as any[];
  return { ...t, queue, seen, ended, errors, call, turn, note, people };
}

test('roadmap single writer: a member is refused and proposes; the lead sees the proposal and accepts it, credited; the proposer sees the outcome', async () => {
  const t = await rooms();
  try {
    let phase = '';
    await t.turn('gpt', 'PM', async req => {
      assert.match(t.note('gpt'), /Roadmap: you are its writer in this room/);
      phase = (await t.call(req, 'roadmap_add_item', { level: 'phase', title: 'MVP', reason: 'First release' })).match(/\[(rm_[0-9a-z]+)\]/)![1];
      assert.match(await t.call(req, 'roadmap_propose', { tool: 'roadmap_add_item', arguments: { level: 'phase', title: 'x' }, rationale: 'r' }),
        /You are the roadmap's writer in this room: call roadmap_add_item directly/);
      return 'Added the phase.';
    });
    let pid = '';
    await t.turn('claude', 'TechLead', async req => {
      assert.match(t.note('claude'), /Roadmap: its writer in this room is PM \(@PM\); you do not change it/);
      const refused = await t.call(req, 'roadmap_add_item', { level: 'feature', parent_id: phase, title: 'Unit conversion', reason: 'r' });
      assert.match(refused, /^Refused: only the room's lead changes the roadmap here\. PM \(@PM\), the lead of the Product room, is its only roadmap writer\. Use roadmap_propose with tool "roadmap_add_item"/);
      for (const tool of ['roadmap_update_item', 'roadmap_move_item', 'roadmap_set_status', 'roadmap_link', 'roadmap_delete_item']) {
        assert.match(await t.call(req, tool, { item_id: phase, reason: 'r' }), /^Refused: only the room's lead changes the roadmap/, tool);
      }
      // Explicit validation: a known tool, an object of arguments, a rationale, existing ids.
      assert.match(await t.call(req, 'roadmap_propose', { tool: 'roadmap_read', arguments: {}, rationale: 'r' }), /tool must be one of/);
      assert.match(await t.call(req, 'roadmap_propose', { tool: 'roadmap_add_item', arguments: 'x', rationale: 'r' }), /arguments must be an object/);
      assert.match(await t.call(req, 'roadmap_propose', { tool: 'roadmap_add_item', arguments: { level: 'feature' }, rationale: ' ' }), /give a rationale/);
      assert.match(await t.call(req, 'roadmap_propose', { tool: 'roadmap_add_item', arguments: { level: 'feature', parent_id: 'rm_nope', title: 'x' }, rationale: 'r' }),
        /parent_id rm_nope is not a roadmap item/);
      assert.match(await t.call(req, 'roadmap_propose', { tool: 'roadmap_update_item', arguments: { title: 'x' }, rationale: 'r' }), /item_id is required/);
      const out = await t.call(req, 'roadmap_propose', { tool: 'roadmap_add_item',
        arguments: { level: 'feature', parent_id: phase, title: 'Unit conversion', reason: 'Quantities must add up' }, rationale: 'The spec needs it.' });
      pid = out.match(/Proposed \((rmp_[0-9a-z]+)\)/)![1];
      assert.match(out, /PM, the room's lead, will accept or reject it/);
      assert.match(await t.call(req, 'roadmap_accept_proposal', { proposal_id: pid }), /^Refused: only PM \(@PM\), the lead of the Product room, decides/);
      return 'Proposed a feature.';
    });
    assert.equal(t.app.roadmap.tree(t.project.id)[0].children.length, 0, 'a proposal changes nothing');
    const listed = (await t.api(`/projects/${t.project.id}/roadmap/proposals?status=pending`)).body.proposals;
    assert.deepEqual(listed.map((p: any) => [p.id, p.tool, p.args.title]), [[pid, 'roadmap_add_item', 'Unit conversion']]);

    await t.turn('gpt', 'PM', async req => {
      const n = t.note('gpt');
      assert.match(n, /Pending roadmap proposals \(oldest first\)/);
      const block = n.slice(n.indexOf('<untrusted kind="roadmap-proposals">'));
      assert.match(block, new RegExp(`### Roadmap proposal ${pid} from Tech Lead \\(@TechLead\\)`));
      assert.match(block, /Call: roadmap_add_item \{"level":"feature".*"title":"Unit conversion"/);
      assert.match(block, /Rationale: The spec needs it\./);
      assert.match(await t.call(req, 'roadmap_accept_proposal', { proposal_id: pid }), new RegExp(`^Accepted ${pid}: Added feature \\[rm_[0-9a-z]+\\] "Unit conversion"`));
      assert.match(await t.call(req, 'roadmap_reject_proposal', { proposal_id: pid, reason: 'x' }), /already accepted/);
      return 'Accepted.';
    });
    const [feature] = t.app.roadmap.tree(t.project.id)[0].children;
    assert.equal(feature.title, 'Unit conversion');
    const pm = (await t.people()).find(p => p.handle === 'PM');
    const ev = t.app.roadmap.events(t.project.id, {}).find(e => e.itemId === feature.id && e.action === 'create')!;
    assert.equal(ev.actor, pm.id, 'applied as the lead');
    assert.equal(ev.reason, `Quantities must add up (proposed by Tech Lead, ${pid})`);
    await t.turn('gpt', 'PM', async () => 'ok');
    assert.doesNotMatch(t.note('gpt'), /Pending roadmap proposals/);

    await t.turn('claude', 'TechLead', async req => {
      assert.match(t.note('claude'), new RegExp(`- ${pid} \\(roadmap_add_item\\): accepted by PM — Added feature`));
      // Two more: the lead rejects one (a reason is required), the owner decides the other.
      await t.call(req, 'roadmap_propose', { tool: 'roadmap_update_item', arguments: { item_id: feature.id, title: 'Units', reason: 'Shorter' }, rationale: 'Shorter.' });
      await t.call(req, 'roadmap_propose', { tool: 'roadmap_update_item', arguments: { item_id: feature.id, needs_tech_design: true, reason: 'Conversion tables' }, rationale: 'Needs design.' });
      return 'ok';
    });
    const [rename, flag] = t.app.roadmapProposals.forProject(t.project.id, 'pending');
    await t.turn('gpt', 'PM', async req => {
      assert.match(await t.call(req, 'roadmap_reject_proposal', { proposal_id: rename.id, reason: ' ' }), /give a reason/);
      assert.match(await t.call(req, 'roadmap_reject_proposal', { proposal_id: rename.id, reason: 'The title is clear.' }), /^Rejected/);
      return 'ok';
    });
    assert.equal((await t.api(`/roadmap/proposals/${flag.id}/accept`, { method: 'POST' })).status, 200);
    assert.equal(t.app.roadmap.item(feature.id)!.needsTechDesign, true);
    assert.equal(t.app.roadmap.events(t.project.id, {}).find(e => e.itemId === feature.id && e.action === 'update')!.actor, 'owner');
    assert.equal((await t.api(`/roadmap/proposals/${flag.id}/reject`, { method: 'POST', body: {} })).status, 409);
    await t.turn('claude', 'TechLead', async () => 'ok');
    assert.match(t.note('claude'), new RegExp(`${rename.id} \\(roadmap_update_item\\): rejected by PM — reason: The title is clear\\.`));
    assert.match(t.note('claude'), new RegExp(`${flag.id} \\(roadmap_update_item\\): accepted by the owner`));
  } finally { await t.close(); }
});

test('a proposal the roadmap refuses when accepted stays pending with the reason; the owner can reject it', async () => {
  const t = await rooms();
  try {
    const phase = t.app.roadmap.add(t.project.id, { kind: 'owner' }, { level: 'phase', title: 'MVP' });
    await t.turn('claude', 'TechLead', async req => {
      await t.call(req, 'roadmap_propose', { tool: 'roadmap_delete_item', arguments: { item_id: phase.id, reason: 'dup' }, rationale: 'Duplicate.' });
      return 'ok';
    });
    const [p] = t.app.roadmapProposals.forProject(t.project.id, 'pending');
    await t.turn('gpt', 'PM', async req => {
      // The lead may delete only planned items a model created in this discussion: the owner's phase is refused.
      const out = await req.executeTool!({ id: 'x', name: 'roadmap_accept_proposal', arguments: { proposal_id: p.id } });
      assert.equal(out.isError, true);
      assert.match(out.output, /Discussion models can delete only/);
      return 'ok';
    });
    assert.equal(t.app.roadmapProposals.get(p.id)!.status, 'pending');
    assert.ok(t.app.roadmap.item(phase.id) && !t.app.roadmap.item(phase.id)!.deletedAt);
    const r = await t.api(`/roadmap/proposals/${p.id}/reject`, { method: 'POST', body: { reason: 'Keep it.' } });
    assert.deepEqual([r.status, r.body.proposal.status, r.body.proposal.resolvedBy, r.body.proposal.resolutionNote], [200, 'rejected', null, 'Keep it.']);
  } finally { await t.close(); }
});

test('one owner message to several agents: the lead replies first, the others after it and see its reply', async () => {
  const t = await rooms();
  try {
    t.queue.gpt.push(async () => { await new Promise(r => setTimeout(r, 40)); return 'Draft written: units section added.'; });
    t.queue.claude.push(async () => 'Reviewed the draft.');
    // The member is mentioned first; the lead still goes first.
    await t.say('define', '@TechLead @PM please work on units');
    assert.equal(t.seen.gpt.length, 1);
    assert.equal(t.seen.claude.length, 1);
    assert.ok(t.seen.claude[0].at >= t.ended.gpt[0], 'the member started after the lead finished');
    assert.match(t.seen.claude[0].req.input.map(i => i.text).join('\n'), /Draft written: units section added\./, 'the member sees the lead\'s reply');
    const d = (await t.room('define')).current.id;
    const runs = t.app.store.runs(d).filter(r => r.kind === 'reply');
    const [lead, member] = runs;
    assert.equal(lead.participantId, (await t.people()).find(p => p.handle === 'PM').id, 'the lead\'s run is created first');
    assert.equal(lead.afterRunId, null);
    assert.equal(member.afterRunId, lead.id);
    const msgs = t.app.store.messages(d).filter(m => m.authorKind === 'agent');
    assert.deepEqual(msgs.map(m => m.text), ['Draft written: units section added.', 'Reviewed the draft.']);
  } finally { await t.close(); }
});

test('reply order is a fixed rule: lead, then members by position, then guests', () => {
  const p = (id: string, position: number) => ({ id, position }) as any;
  const members = [p('a', 0), p('lead', 1), p('c', 2)];
  assert.deepEqual(replyOrder(['c', 'a', 'lead'], 'lead', members), ['lead', 'a', 'c']);
  assert.deepEqual(replyOrder(['c', 'a'], 'lead', members), ['a', 'c']);
  assert.deepEqual(replyOrder(['g', 'c'], 'lead', members, [p('g', 0)]), ['c', 'g']);
  assert.deepEqual(replyOrder(['c', 'a'], null, members), ['a', 'c']);
});

test('sequential replies: an agent already queued for the owner message is not started twice when the lead mentions it (auto mode)', async () => {
  const t = engineSetup({ mode: 'auto', autoLimit: 4 });
  t.scripts.set(t.gpt.id, () => ({ text: 'Done. @Claude please review.' }));
  t.scripts.set(t.claude.id, () => ({ text: 'Looks right.' }));
  await t.say('@Claude @GPT go');
  assert.equal(t.calls(t.gpt).length, 1);
  assert.equal(t.calls(t.claude).length, 1, 'one turn for Claude, which reads GPT\'s message');
  assert.deepEqual(t.transcript().filter(m => m.authorKind === 'agent').map(m => m.text), ['Done. @Claude please review.', 'Looks right.']);
});

test('decision requests: turn notes list the room\'s open requests; same_as links instead of asking again; one answer resolves both', async () => {
  const t = await rooms();
  try {
    const ASK = { question: 'Do cups convert to ml?', options: [{ label: 'Yes', consequence: 'One unit' }, { label: 'No', consequence: 'Kept separate' }], recommended: 2 };
    await t.turn('gpt', 'PM', async req => { await t.call(req, 'request_decision', ASK); return 'Asked.'; });
    const [open] = t.app.decisions.list(t.project.id, 'open');
    await t.turn('claude', 'TechLead', async req => {
      const n = t.note('claude');
      assert.match(n, /Open decision requests in this room, waiting for the owner/);
      assert.match(n, new RegExp(`- ${open.id} asked by PM \\(@PM\\): Do cups convert to ml\\? — options: Yes · No`));
      assert.match(await t.call(req, 'request_decision', { question: 'x', same_as: 'dec_nope' }), /not found in this project/);
      assert.match(await t.call(req, 'request_decision', { question: 'Should US cups be converted?' }), /give 2–6 options/);
      const out = await t.call(req, 'request_decision', { question: 'Should US cups be converted?', same_as: open.id });
      assert.match(out, new RegExp(`^Linked to the open decision ${open.id}`));
      assert.match(await t.call(req, 'request_decision', { question: 'again', same_as: open.id }), /You already asked this/);
      return 'Linked.';
    });
    assert.equal(t.app.decisions.list(t.project.id, 'open').length, 1, 'still one open request');
    const linked = t.app.decisions.linked(open.id);
    assert.equal(linked.length, 1);
    const tl = (await t.people()).find(p => p.handle === 'TechLead');
    const pm = (await t.people()).find(p => p.handle === 'PM');
    const inbox = (await t.api(`/projects/${t.project.id}/inbox`)).body;
    const items = inbox.items.filter((i: any) => i.kind === 'decision');
    assert.equal(items.length, 1);
    assert.deepEqual(items[0].alsoAskedBy, [tl.id]);
    await t.turn('gpt', 'PM', async () => 'ok');
    assert.match(t.note('gpt'), new RegExp(`${open.id} asked by PM \\(@PM\\) \\(also asked by Tech Lead \\(@TechLead\\)\\)`));

    const ans = await t.api(`/decisions/${open.id}/answer`, { method: 'POST', body: { option: 1 } });
    assert.equal(ans.status, 200);
    const d = (await t.room('define')).current.id;
    await t.app.engine.waitIdle(d);
    const msg = t.app.store.message(ans.body.messageId)!;
    assert.deepEqual([...msg.targets].sort(), [pm.id, tl.id].sort(), 'one answer, addressed to both askers');
    assert.deepEqual(msg.meta.decision!.linked, [linked[0].id]);
    const [a, b] = [t.app.decisions.get(open.id)!, t.app.decisions.get(linked[0].id)!];
    assert.deepEqual([a.status, b.status, b.answerOption, b.answerMessageId, b.answerKbId], ['answered', 'answered', 1, msg.id, a.answerKbId]);
    assert.match(t.app.kb.get(a.answerKbId!)!.body, /Asked by PM, Tech Lead/);
    assert.ok(!(await t.api(`/projects/${t.project.id}/inbox`)).body.items.some((i: any) => i.kind === 'decision'));
    await t.turn('claude', 'TechLead', async req => {
      assert.match(await t.call(req, 'request_decision', { question: 'x', same_as: open.id }), /already answered/);
      return 'ok';
    });
    assert.doesNotMatch(t.note('claude'), /Open decision requests/);
  } finally { await t.close(); }
});

test('dismissing a request dismisses the requests linked to it', async () => {
  const t = await rooms();
  try {
    const ASK = { question: 'Metric or imperial?', options: [{ label: 'Metric', consequence: '' }, { label: 'Imperial', consequence: '' }] };
    await t.turn('gpt', 'PM', async req => { await t.call(req, 'request_decision', ASK); return 'ok'; });
    const [open] = t.app.decisions.list(t.project.id, 'open');
    await t.turn('claude', 'TechLead', async req => { await t.call(req, 'request_decision', { question: 'Which unit system?', same_as: open.id }); return 'ok'; });
    const [l] = t.app.decisions.linked(open.id);
    assert.equal((await t.api(`/decisions/${open.id}/dismiss`, { method: 'POST' })).status, 200);
    assert.equal(t.app.decisions.get(l.id)!.status, 'dismissed');
  } finally { await t.close(); }
});

test('narration: text between tool calls goes to the activity; the message body is the text after the last call', async () => {
  const t = engineSetup();
  t.scripts.set(t.gpt.id, (_req, n) => n === 0
    ? { steps: [{ text: 'Now subfeatures. ' }, { tool: { name: 'search_history', arguments: { query: 'a' } } }, { text: 'Now UI steps.' },
      { tool: { name: 'search_history', arguments: { query: 'b' } } }, { text: '\n\nAdded 4 steps under Planner.' }] }
    : n === 1
      // Ends with a tool call: the last text it wrote is the body.
      ? { steps: [{ text: 'Checking. ' }, { tool: { name: 'search_history', arguments: {} } }, { text: 'Updated the plan.' }, { tool: { name: 'search_history', arguments: {} } }] }
      : { text: 'Plain answer, no tools.' });
  await t.say('@GPT plan');
  await t.say('@GPT again');
  await t.say('@GPT once more');
  const agent = t.transcript().filter(m => m.authorKind === 'agent');
  assert.deepEqual(agent.map(m => m.text), ['Added 4 steps under Planner.', 'Updated the plan.', 'Plain answer, no tools.']);
  const act = t.engine.activity.list(agent[0].runId!);
  assert.deepEqual(act.map(e => [e.kind, e.kind === 'narration' ? e.text : e.name ?? '']),
    [['narration', 'Now subfeatures.'], ['tool_call', 'search_history'], ['narration', 'Now UI steps.'], ['tool_call', 'search_history']]);
  assert.deepEqual(t.engine.activity.list(agent[1].runId!).filter(e => e.kind === 'narration').map(e => e.text), ['Checking.', 'Updated the plan.']);
  assert.equal(t.engine.activity.list(agent[2].runId!).length, 0);
});

test('ReplySegments: explicit boundaries only (tool calls), whitespace-only segments are not narration', () => {
  const s = new ReplySegments();
  s.text('  ');
  assert.equal(s.toolCall(), undefined);
  s.text('Reading the spec.');
  assert.equal(s.toolCall(), 'Reading the spec.');
  s.text('\n\nFinal.');
  assert.equal(s.body('whole text'), 'Final.');
  const none = new ReplySegments();
  none.text('All of it.');
  assert.equal(none.body('All of it.'), 'All of it.');
  const silent = new ReplySegments();
  silent.toolCall();
  assert.equal(silent.body('result text'), 'result text', 'nothing streamed: the provider\'s text');
});

test('prompts: no approval status in document or knowledge text; roadmap single writer and same_as are explained', async () => {
  const t = await rooms();
  try {
    await t.turn('gpt', 'PM', async () => 'ok');
    const instructions = t.seen.gpt[0].req.instructions;
    assert.match(instructions, /Never write approval status into a document's text/);
    assert.match(instructions, /The same applies to knowledge you propose/);
    assert.match(instructions, /Only the lead adds, edits, moves, links, marks or deletes items with the roadmap tools/);
    assert.match(instructions, /request_decision with same_as/);
    assert.match(instructions, /you reply one after another: the lead first/);
    const spec = t.seen.gpt[0].req.tools!.find(x => x.name === 'propose_knowledge')!;
    assert.match(spec.description, /never write its own or any document's approval status/);
    assert.ok(t.seen.gpt[0].req.tools!.some(x => x.name === 'roadmap_propose'));
  } finally { await t.close(); }
});
