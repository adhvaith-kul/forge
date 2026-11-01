// Single writer per document (docs/ARCHITECTURE.md §6.8a): only the room's lead edits its document; everyone else proposes;
// the writer (or the owner) accepts or rejects; a proposal whose section changed goes stale and is never merged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bootRooms } from './app-helpers.ts';
import type { TurnRequest } from '../server/providers/types.ts';
import { openDb } from '../server/db/index.ts';
import { Store } from '../server/core/store.ts';
import { Artifacts } from '../server/core/artifacts.ts';
import { documentWriter, notWriterMessage, roomWriter } from '../server/core/writer.ts';

const SPEC = '# Recipe Planner\n\n## Behaviour\nQuantities add up.\n\n## Units\nGrams only.\n';
type Turn = (req: TurnRequest) => Promise<string>;

/** Rooms where each fake's next turn runs the queued handler (Define: PM = gpt is the lead, TechLead = claude a member). */
async function setup() {
  const queue: Record<'gpt' | 'claude', Turn[]> = { gpt: [], claude: [] };
  const seen: Record<'gpt' | 'claude', TurnRequest[]> = { gpt: [], claude: [] };
  const errors: unknown[] = [];   // assertion failures inside a turn are rethrown by turn()
  const t = await bootRooms(async (who, req) => {
    seen[who].push(req);
    const h = queue[who].shift();
    try { return { text: h ? await h(req) : 'ok' }; } catch (e) { errors.push(e); return { text: 'failed' }; }
  });
  const call = async (req: TurnRequest, name: string, args: Record<string, unknown>) =>
    (await req.executeTool!({ id: name, name, arguments: args })).output;
  const turn = async (stage: 'define' | 'design' | 'plan', who: 'gpt' | 'claude', mention: string, h: Turn) => {
    queue[who].push(h);
    await t.say(stage, `@${mention} go`);
    assert.equal(queue[who].length, 0, `${who} did not take the turn`);
    if (errors.length) throw errors.shift();
  };
  /** The section's hash as read_document reports it. */
  const hashOf = async (req: TurnRequest, docId: string, section: string) =>
    (await call(req, 'read_document', { document_id: docId, section })).match(/hash ([0-9a-f]{12})/)![1];
  let docId = '';
  await turn('define', 'gpt', 'PM', async req => {
    docId = (await call(req, 'create_document', { title: 'Spec', markdown: SPEC })).match(/\[(art_[0-9a-z]+)\]/)![1];
    return 'Drafted.';
  });
  const lastNote = (who: 'gpt' | 'claude') => seen[who].at(-1)!.input.at(-1)!.text;
  return { ...t, call, turn, hashOf, docId, seen, lastNote };
}

test('a non-writer cannot edit or create the document; it proposes, and the writer accepts with credit', async () => {
  const t = await setup();
  try {
    let pid = '';
    await t.turn('define', 'claude', 'TechLead', async req => {
      const h = await t.hashOf(req, t.docId, 'Behaviour');
      const refused = await t.call(req, 'edit_document', { document_id: t.docId, section: 'Behaviour', base_hash: h,
        new_markdown: '## Behaviour\nConvert units first.\n', summary: 'x' });
      assert.match(refused, /^Refused: only the writer may edit "Spec"\. PM \(@PM\), the lead of the Product room, is the only writer/);
      assert.match(refused, /Use propose_edit/);
      const created = await t.call(req, 'create_document', { title: 'Other', markdown: '# x' });
      assert.match(created, /already has its document/);
      assert.match(await t.call(req, 'propose_edit', { document_id: t.docId, section: 'Behaviour', base_hash: h,
        new_markdown: '## Behaviour\nConvert units first.\n', rationale: '' }), /give a rationale/);
      const out = await t.call(req, 'propose_edit', { document_id: t.docId, section: 'Behaviour', base_hash: h,
        new_markdown: '## Behaviour\nConvert units first.\n', rationale: 'Mixed units must not be summed.' });
      pid = out.match(/Proposal (prop_[0-9a-z]+)/)![1];
      assert.match(out, /unchanged until PM \(@PM\), the document's writer, or the owner accepts it/);
      // Only the writer decides.
      assert.match(await t.call(req, 'accept_proposal', { proposal_id: pid }), /^Refused: only the writer may accept proposals on "Spec"/);
      return 'Proposed.';
    });
    const doc = (await t.api(`/documents/${t.docId}`)).body;
    assert.equal(doc.head.number, 1, 'a proposal changes nothing');
    assert.equal(doc.proposals[0].status, 'pending');

    // The writer sees the pending proposal in its turn note, framed as untrusted data, and accepts it.
    await t.turn('define', 'gpt', 'PM', async req => {
      const note = req.input.at(-1)!.text;
      assert.match(note, /You are its writer/);
      assert.match(note, /Pending proposals for "Spec"/);
      const block = note.slice(note.indexOf('<untrusted kind="proposals">'), note.indexOf('</untrusted>'));
      assert.match(block, new RegExp(`### Proposal ${pid} from Tech Lead \\(@TechLead\\)`));
      assert.match(block, /Section: "Recipe Planner > Behaviour" \(base hash [0-9a-f]{12}, still current\)/);
      assert.match(block, /Rationale: Mixed units must not be summed\./);
      assert.match(block, /Convert units first\./);
      assert.match(await t.call(req, 'accept_proposal', { proposal_id: pid }), /Accepted proposal .* from Tech Lead: "Spec" is now draft v2/);
      return 'Accepted.';
    });
    const after = (await t.api(`/documents/${t.docId}`)).body;
    const pm = (await t.room('define')).participants.find((p: any) => p.handle === 'PM');
    assert.equal(after.head.number, 2);
    assert.match(after.head.content, /Convert units first\./);
    assert.equal(after.head.authorKind, 'agent');
    assert.equal(after.head.participantId, pm.id, 'attributed to the writer');
    assert.match(after.head.note, /^Accepted proposal from Tech Lead for "Recipe Planner > Behaviour": Mixed units/);
    assert.deepEqual([after.proposals[0].status, after.proposals[0].resolvedBy], ['accepted', pm.id]);
    const msgs = (await t.api(`/discussions/${(await t.room('define')).current.id}`)).body.messages;
    assert.deepEqual(msgs.filter((m: any) => m.authorKind === 'agent').at(-1).meta.documentEdits.map((e: any) => e.number), [2]);

    // The proposer reads the outcome in its next turn note.
    await t.turn('define', 'claude', 'TechLead', async () => 'ok');
    assert.match(t.lastNote('claude'), new RegExp(`${pid} on "Spec", section "Recipe Planner > Behaviour": accepted by PM as v2`));
    assert.match(t.lastNote('claude'), /Its writer is PM \(@PM\); you do not edit it/);
  } finally { await t.close(); }
});

test('the writer rejects with a reason the proposer sees; a reason is required', async () => {
  const t = await setup();
  try {
    let pid = '';
    await t.turn('define', 'claude', 'TechLead', async req => {
      const h = await t.hashOf(req, t.docId, 'Units');
      pid = (await t.call(req, 'propose_edit', { document_id: t.docId, section: 'Units', base_hash: h,
        new_markdown: '## Units\nAny unit.\n', rationale: 'Flexibility.' })).match(/Proposal (prop_[0-9a-z]+)/)![1];
      return 'Proposed.';
    });
    await t.turn('define', 'gpt', 'PM', async req => {
      assert.match(await t.call(req, 'reject_proposal', { proposal_id: pid, reason: ' ' }), /give a reason/);
      assert.match(await t.call(req, 'reject_proposal', { proposal_id: pid, reason: 'Grams only for the MVP.' }), /Rejected proposal/);
      assert.match(await t.call(req, 'accept_proposal', { proposal_id: pid }), /already rejected/);
      return 'Rejected.';
    });
    const doc = (await t.api(`/documents/${t.docId}`)).body;
    assert.equal(doc.head.number, 1);
    assert.deepEqual([doc.proposals[0].status, doc.proposals[0].resolutionNote], ['rejected', 'Grams only for the MVP.']);
    await t.turn('define', 'claude', 'TechLead', async () => 'ok');
    assert.match(t.lastNote('claude'), /section "Recipe Planner > Units": rejected by PM — reason: Grams only for the MVP\./);
    await t.turn('define', 'gpt', 'PM', async () => 'ok');
    assert.doesNotMatch(t.lastNote('gpt'), /Pending proposals/);
  } finally { await t.close(); }
});

test('accepting after the section changed marks the proposal stale and merges nothing', async () => {
  const t = await setup();
  try {
    let pid = '';
    await t.turn('define', 'claude', 'TechLead', async req => {
      const h = await t.hashOf(req, t.docId, 'Behaviour');
      pid = (await t.call(req, 'propose_edit', { document_id: t.docId, section: 'Behaviour', base_hash: h,
        new_markdown: '## Behaviour\nTL version.\n', rationale: 'Units.' })).match(/Proposal (prop_[0-9a-z]+)/)![1];
      return 'Proposed.';
    });
    await t.turn('define', 'gpt', 'PM', async req => {
      const h = await t.hashOf(req, t.docId, 'Behaviour');
      await t.call(req, 'edit_document', { document_id: t.docId, section: 'Behaviour', base_hash: h,
        new_markdown: '## Behaviour\nPM version.\n', summary: 'Units rule' });
      const out = await t.call(req, 'accept_proposal', { proposal_id: pid });
      assert.match(out, new RegExp(`Proposal ${pid} is stale: section "Recipe Planner > Behaviour" changed since Tech Lead read it`));
      assert.match(out, /Nothing was merged/);
      return 'Done.';
    });
    const doc = (await t.api(`/documents/${t.docId}`)).body;
    assert.equal(doc.head.number, 2);
    assert.match(doc.head.content, /PM version\./);
    assert.doesNotMatch(doc.head.content, /TL version/);
    assert.equal(doc.proposals[0].status, 'stale');
    await t.turn('define', 'claude', 'TechLead', async () => 'ok');
    assert.match(t.lastNote('claude'), /stale: the section changed before it was accepted/);
  } finally { await t.close(); }
});

test('the writer\'s turn note flags a pending proposal whose section already changed', async () => {
  const t = await setup();
  try {
    await t.turn('define', 'claude', 'TechLead', async req => {
      const h = await t.hashOf(req, t.docId, 'Units');
      await t.call(req, 'propose_edit', { document_id: t.docId, section: 'Units', base_hash: h, new_markdown: '## Units\nKg.\n', rationale: 'r' });
      return 'ok';
    });
    // The owner edits the section in the meantime.
    const head = (await t.api(`/documents/${t.docId}`)).body.head;
    await t.api(`/documents/${t.docId}/edit`, { method: 'POST', body: { content: head.content.replace('Grams only.', 'Grams.'), baseVersionId: head.id } });
    await t.turn('define', 'gpt', 'PM', async () => 'ok');
    assert.match(t.lastNote('gpt'), /the section changed since, so accepting it will mark it stale/);
  } finally { await t.close(); }
});

test('agents of other rooms are not writers', async () => {
  const t = await setup();
  try {
    // The Design room's lead (Designer, claude) may not edit the Product room's spec.
    await t.turn('design', 'claude', 'Designer', async req => {
      const h = await t.hashOf(req, t.docId, 'Units');
      const out = await t.call(req, 'edit_document', { document_id: t.docId, section: 'Units', base_hash: h, new_markdown: '## Units\nx\n', summary: 'x' });
      assert.match(out, /only the writer may edit "Spec"\. PM \(@PM\), the lead of the Product room/);
      return 'ok';
    });
    assert.equal((await t.api(`/documents/${t.docId}`)).body.head.number, 1);
  } finally { await t.close(); }
});

test('the owner accepts and rejects proposals through the API; a stale accept is refused', async () => {
  const t = await setup();
  try {
    const ids: string[] = [];
    await t.turn('define', 'claude', 'TechLead', async req => {
      for (const [section, text] of [['Units', '## Units\nKg.\n'], ['Behaviour', '## Behaviour\nA.\n'], ['Behaviour', '## Behaviour\nB.\n']]) {
        const h = await t.hashOf(req, t.docId, section);
        ids.push((await t.call(req, 'propose_edit', { document_id: t.docId, section, base_hash: h, new_markdown: text, rationale: 'why' }))
          .match(/Proposal (prop_[0-9a-z]+)/)![1]);
      }
      return 'ok';
    });
    const rej = await t.api(`/proposals/${ids[0]}/reject`, { method: 'POST', body: { reason: 'Not now.' } });
    assert.equal(rej.status, 200);
    assert.deepEqual([rej.body.status, rej.body.resolvedBy, rej.body.resolutionNote], ['rejected', null, 'Not now.']);
    const acc = await t.api(`/proposals/${ids[1]}/accept`, { method: 'POST', body: {} });
    assert.equal(acc.status, 200);
    assert.equal(acc.body.authorKind, 'owner');
    assert.match(acc.body.note, /^Accepted proposal from Tech Lead for "Recipe Planner > Behaviour"/);
    // The third proposal was based on the Behaviour section the second one just replaced.
    const stale = await t.api(`/proposals/${ids[2]}/accept`, { method: 'POST', body: {} });
    assert.equal(stale.status, 409);
    const doc = (await t.api(`/documents/${t.docId}`)).body;
    assert.equal(doc.head.number, 2);
    assert.equal(doc.proposals.find((p: any) => p.id === ids[2]).status, 'stale');
    await t.turn('define', 'claude', 'TechLead', async () => 'ok');
    assert.match(t.lastNote('claude'), /rejected by the owner — reason: Not now\./);
    assert.match(t.lastNote('claude'), /accepted by the owner as v2/);
  } finally { await t.close(); }
});

test('the writer cannot propose to its own document; instructions and tools state the rule', async () => {
  const t = await setup();
  try {
    await t.turn('define', 'gpt', 'PM', async req => {
      const h = await t.hashOf(req, t.docId, 'Units');
      assert.match(await t.call(req, 'propose_edit', { document_id: t.docId, section: 'Units', base_hash: h, new_markdown: '## Units\nx\n', rationale: 'r' }),
        /You are the writer of "Spec": use edit_document/);
      assert.match(req.instructions, /Each document has exactly one writer: the room's lead/);
      for (const name of ['propose_edit', 'accept_proposal', 'reject_proposal']) assert.ok(req.tools?.some(x => x.name === name), name);
      assert.match(req.tools!.find(x => x.name === 'edit_document')!.description, /^Writer only/);
      return 'ok';
    });
  } finally { await t.close(); }
});

test('a group without a lead (or whose lead is not an active member) has no writer: edits are refused with the reason', () => {
  const store = new Store(openDb(':memory:'));
  const artifacts = new Artifacts(store.db);
  const project = store.createProject({ name: 'P' });
  const empty = store.createGroup({ projectId: project.id, name: 'Empty' });
  assert.equal(roomWriter(store, empty.id).writer, null);
  assert.match(notWriterMessage(roomWriter(store, empty.id), 'edit "Spec"'), /^Refused: The Empty room has no lead, so its document has no writer.*Use propose_edit instead; the owner decides\.$/);
  const g = store.createGroup({ projectId: project.id, name: 'Product' });
  const first = store.addParticipant({ groupId: g.id, name: 'PM', provider: 'fake', model: 'm' });
  store.addParticipant({ groupId: g.id, name: 'TL', provider: 'fake', model: 'm' });
  assert.equal(roomWriter(store, g.id).writer?.id, first.id, 'the first participant added becomes the lead');
  const outsider = store.addParticipant({ groupId: empty.id, name: 'X', provider: 'fake', model: 'm' });
  store.updateGroup(g.id, { synthesizerId: outsider.id });
  assert.equal(roomWriter(store, g.id).writer, null, 'a lead from another group is not a writer');
  const { artifact } = artifacts.create({ projectId: project.id, title: 'Loose', content: '# x\n', authorKind: 'owner' });
  assert.match((documentWriter(store, artifact) as { reason: string }).reason, /belongs to no room/);
});
