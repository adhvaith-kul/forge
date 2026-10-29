import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, lastUserText } from './helpers.ts';
import { Artifacts, parseSections, findSection } from '../server/core/artifacts.ts';
import { Knowledge, proposalsFromSynthesis } from '../server/core/knowledge.ts';
import { buildBriefing } from '../server/core/briefing.ts';
import { buildTools, toolProvider } from '../server/core/tools.ts';
import { Engine } from '../server/core/engine.ts';
import { harvestSynthesis } from '../server/http/api-knowledge.ts';
import type { FakeProvider } from '../server/providers/fake.ts';

const SPEC = `# Assessment Engine

## Goals
Adaptive assessments.

## Data model
### Questions
Questions are mutable.

### Attempts
Attempts store answers.

## Risks
None yet.
`;

/** setup() plus documents, knowledge and the tool layer wired into a fresh engine. */
function full(mode: 'manual' | 'auto' = 'manual') {
  const t = setup({ mode });
  const artifacts = new Artifacts(t.db);
  const kb = new Knowledge(t.db);
  const tools = buildTools({ store: t.store, artifacts, kb });
  const providers = t.gptP === t.claudeP ? [t.gptP] : [t.gptP, t.claudeP];
  const engine = new Engine(t.store, t.bus, providers, {
    briefing: (pid, did) => buildBriefing(kb, artifacts, pid, { groupId: t.store.discussion(did)?.groupId }),
    tools: toolProvider(t.store, () => tools),
  });
  const say = async (text: string, discussionId = t.discussion.id) => {
    engine.postOwnerMessage({ discussionId, text });
    await engine.waitIdle(discussionId);
  };
  return { ...t, artifacts, kb, engine, say };
}

test('sections: headings outside code fences, nested paths, stable hashes', () => {
  const md = SPEC + '\n```\n# not a heading\n```\n';
  const secs = parseSections(md);
  assert.deepEqual(secs.map(s => s.path), ['Assessment Engine', 'Assessment Engine > Goals', 'Assessment Engine > Data model',
    'Assessment Engine > Data model > Questions', 'Assessment Engine > Data model > Attempts', 'Assessment Engine > Risks']);
  assert.match(findSection(md, 'Data model > Questions')!.text, /^### Questions\nQuestions are mutable/);
  assert.equal(findSection(md, 'questions')!.title, 'Questions', 'title-only lookup works');
});

test('a section proposal changes only that section and creates a new version', () => {
  const { artifacts, project } = full();
  const { artifact } = artifacts.create({ projectId: project.id, title: 'Spec', content: SPEC, authorKind: 'agent' });
  const sec = findSection(SPEC, 'Assessment Engine > Data model > Questions')!;
  const p = artifacts.propose({ artifactId: artifact.id, sectionPath: sec.path, baseHash: sec.hash,
    newText: '### Questions\nQuestions are immutable and versioned.\n' });
  const v2 = artifacts.accept(p.id);
  assert.equal(v2.number, 2);
  assert.equal(v2.content, SPEC.replace('Questions are mutable.', 'Questions are immutable and versioned.'));
  assert.equal(artifacts.versions(artifact.id).length, 2);
});

test('stale proposals are rejected at proposal time and at accept time', () => {
  const { artifacts, project } = full();
  const { artifact } = artifacts.create({ projectId: project.id, title: 'Spec', content: SPEC, authorKind: 'owner' });
  assert.throws(() => artifacts.propose({ artifactId: artifact.id, sectionPath: 'Risks', baseHash: 'deadbeef0000', newText: '## Risks\nx\n' }), /changed since you read it/);
  const risks = findSection(SPEC, 'Risks')!;
  const p = artifacts.propose({ artifactId: artifact.id, sectionPath: risks.path, baseHash: risks.hash, newText: '## Risks\nScale.\n' });
  artifacts.ownerEdit(artifact.id, SPEC.replace('None yet.', 'Owner edit.'));
  assert.throws(() => artifacts.accept(p.id), /changed after the proposal/);
  assert.equal(artifacts.proposal(p.id)!.status, 'stale');
});

test('owner edits based on an outdated version are refused', () => {
  const { artifacts, project } = full();
  const { artifact, version } = artifacts.create({ projectId: project.id, title: 'Spec', content: SPEC, authorKind: 'owner' });
  artifacts.ownerEdit(artifact.id, SPEC + '\nmore', { baseVersionId: version.id });
  assert.throws(() => artifacts.ownerEdit(artifact.id, SPEC + '\nother', { baseVersionId: version.id }), /changed since you started/);
});

test('models can only propose knowledge; the briefing separates approved from proposed', () => {
  const { kb, artifacts, project } = full();
  const proposed = kb.create({ projectId: project.id, kind: 'decision', title: 'Use event sourcing for attempts', proposedBy: 'a_gpt', status: 'approved' });
  assert.equal(proposed.status, 'proposed', 'a model cannot self-approve');
  kb.create({ projectId: project.id, kind: 'constraint', title: 'Must run on SQLite', proposedBy: 'owner' });
  const { artifact, version } = artifacts.create({ projectId: project.id, title: 'Assessment spec', content: SPEC, authorKind: 'agent' });
  artifacts.approveVersion(version.id);
  artifacts.ownerEdit(artifact.id, SPEC + '\n## Extra\nDraft text.\n');
  const b = buildBriefing(kb, artifacts, project.id);
  const [approvedPart, rest] = b.split('## Proposed, NOT approved');
  assert.match(approvedPart, /Must run on SQLite/);
  assert.doesNotMatch(approvedPart, /event sourcing/);
  assert.match(rest, /event sourcing/);
  assert.match(b, /approved v1; newer unapproved draft v2/);
  assert.doesNotMatch(b, /Extra/, 'outline comes from the approved version');
});

test('tools: a model proposes a document edit and a knowledge item via tool calls', async () => {
  const t = full();
  const { artifact } = t.artifacts.create({ projectId: t.project.id, title: 'Spec', content: SPEC, authorKind: 'owner' });
  const risks = findSection(SPEC, 'Risks')!;
  t.scripts.set(t.claude.id, () => ({
    toolCalls: [
      { name: 'read_document', arguments: { document_id: artifact.id, section: 'Risks' } },
      { name: 'propose_document_edit', arguments: { document_id: artifact.id, section: risks.path, base_hash: risks.hash,
        new_markdown: '## Risks\n- Versioning complexity\n', rationale: 'Add real risks' } },
      { name: 'propose_knowledge', arguments: { kind: 'question', title: 'How long do we retain attempts?' } },
    ],
    text: 'I proposed a Risks update.',
  }));
  await t.say('@Claude review the spec risks');
  const props = t.artifacts.proposals(artifact.id, 'pending');
  assert.equal(props.length, 1);
  assert.equal(props[0].participantId, t.claude.id);
  assert.equal(t.artifacts.head(artifact.id).number, 1, 'nothing applied without the owner');
  const q = t.kb.list(t.project.id).find(i => i.kind === 'question')!;
  assert.equal(q.status, 'proposed');
  const call = t.calls(t.claude)[0];
  assert.ok(call.tools?.some(x => x.name === 'search_history'));
});

test('recall: a new discussion retrieves the original reason for an old decision', async () => {
  const t = full();
  // Discussion 1: the original reasoning.
  t.scripts.set(t.claude.id, (_r, n) => ({ text: n === 0
    ? 'We should reject graph-native storage: attempts need transactional writes and our team knows SQL; Neo4j adds an ops burden.'
    : 'ok' }));
  await t.say('@Claude should we use a graph database for the knowledge graph feature?');
  const original = t.store.messages(t.discussion.id).find(m => m.text.includes('reject graph-native storage'))!;
  t.kb.create({ projectId: t.project.id, kind: 'rejected', title: 'Graph-native storage for the knowledge graph', proposedBy: 'owner',
    evidence: [{ type: 'message', ref: original.id }] });
  await t.engine.endDiscussion(t.discussion.id);

  // A week later: new discussion with fresh sessions.
  const d2 = t.store.createDiscussion({ groupId: t.group.id, topic: 'Knowledge graph v2' });
  let toolOutputs: string[] = [];
  t.scripts.set(t.gpt.id, async (req) => {
    const search = await req.executeTool!({ id: 's1', name: 'search_history', arguments: { query: 'graph storage reject' } });
    const id = search.output.match(/message (m_[0-9a-z]+)/)![1];
    const read = await req.executeTool!({ id: 's2', name: 'read_messages', arguments: { ids: [id], context: 2 } });
    toolOutputs = [search.output, read.output];
    return { text: `We rejected it because of transactional writes (see ${id}).` };
  });
  await t.say('@GPT Why did we reject graph-native storage for this feature?', d2.id);
  const req = t.calls(t.gpt).at(-1)!;
  assert.match(lastUserText(req), /\[Project briefing\][\s\S]*Rejected alternatives[\s\S]*Graph-native storage/);
  assert.ok(toolOutputs[0].includes(original.id), 'search finds the original message');
  assert.ok(toolOutputs[1].includes('Neo4j adds an ops burden'), `read_messages returns the original text: ${toolOutputs.join(' ||| ')}`);
  assert.match(toolOutputs[1], /^<untrusted kind="messages">/);
  // GPT's fresh discussion does not contain discussion 1's transcript.
  assert.doesNotMatch(lastUserText(req), /Neo4j/);
});

test('ending a discussion after Wrap Up turns the synthesis into proposals with zero model calls', async () => {
  const t = full();
  t.scripts.set(t.gpt.id, (req) => lastUserText(req).includes('wrap-up')
    ? { text: '## Conclusions\n- Questions are versioned\n## Disagreements\n- **Storage**: GPT prefers Postgres; Claude prefers SQLite\n## Open questions\n- Retention period for attempts?\n## Proposed decisions\n- **Adopt immutable question versions**: needed for history\n## Next steps\n- Draft the data model' }
    : { text: 'idea' });
  await t.say('@GPT start');
  t.engine.wrapUp(t.discussion.id);
  await t.engine.waitIdle(t.discussion.id);
  const before = (t.gptP as FakeProvider).calls.length + (t.claudeP as FakeProvider).calls.length;
  await t.engine.endDiscussion(t.discussion.id);
  const created = harvestSynthesis({ store: t.store, artifacts: t.artifacts, kb: t.kb, bus: t.bus }, t.discussion.id);
  assert.equal(harvestSynthesis({ store: t.store, artifacts: t.artifacts, kb: t.kb, bus: t.bus }, t.discussion.id), 0, 'idempotent');
  const after = (t.gptP as FakeProvider).calls.length + (t.claudeP as FakeProvider).calls.length;
  assert.equal(after, before);
  assert.equal(created, 5);
  const items = t.kb.list(t.project.id);
  assert.ok(items.every(i => i.status === 'proposed'));
  const decision = items.find(i => i.kind === 'decision')!;
  assert.equal(decision.title, 'Adopt immutable question versions');
  assert.equal(decision.evidence[0].ref, t.store.discussion(t.discussion.id)!.synthesisMessageId);
  assert.ok(items.some(i => i.kind === 'disagreement' && /Postgres/.test(i.body)));
});

test('synthesis parser handles numbered lists and multi-line bullets', () => {
  const items = proposalsFromSynthesis('## Proposed decisions\n1. Use SQLite\n   because it is local\n2. Ship weekly\n## Other\n- ignored');
  assert.deepEqual(items.map(i => [i.kind, i.title, i.body]), [['decision', 'Use SQLite', 'because it is local'], ['decision', 'Ship weekly', '']]);
});

test('synthesis parser: leading bold names are not mistaken for titles', () => {
  const items = proposalsFromSynthesis('## Disagreements\n- **GPT** prefers Postgres; **Claude** wants SQLite\n- **Storage**: still open');
  assert.deepEqual(items.map(i => i.title), ['GPT prefers Postgres; Claude wants SQLite', 'Storage']);
});
