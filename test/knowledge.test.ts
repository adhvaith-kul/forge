import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, lastUserText } from './helpers.ts';
import { Artifacts, parseSections, findSection } from '../server/core/artifacts.ts';
import { Knowledge } from '../server/core/knowledge.ts';
import { buildBriefing } from '../server/core/briefing.ts';
import { buildTools, toolProvider } from '../server/core/tools.ts';
import { Engine } from '../server/core/engine.ts';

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

test('tools: a model edits the document directly and proposes a knowledge item', async () => {
  const t = full();
  t.store.updateGroup(t.group.id, { synthesizerId: t.claude.id });   // Claude leads, so it is the document's writer
  const { artifact } = t.artifacts.create({ projectId: t.project.id, discussionId: t.discussion.id, title: 'Spec', content: SPEC, authorKind: 'owner' });
  const risks = findSection(SPEC, 'Risks')!;
  t.scripts.set(t.claude.id, () => ({
    toolCalls: [
      { name: 'read_document', arguments: { document_id: artifact.id, section: 'Risks' } },
      { name: 'edit_document', arguments: { document_id: artifact.id, section: risks.path, base_hash: risks.hash,
        new_markdown: '## Risks\n- Versioning complexity\n', summary: 'Added real risks' } },
      { name: 'edit_document', arguments: { document_id: artifact.id, section: risks.path, base_hash: risks.hash,
        new_markdown: '## Risks\n- stale write\n', summary: 'stale' } },
      { name: 'propose_knowledge', arguments: { kind: 'question', title: 'How long do we retain attempts?' } },
    ],
    text: 'Updated the Risks section.',
  }));
  await t.say('@Claude review the spec risks');
  const head = t.artifacts.head(artifact.id);
  assert.equal(head.number, 2, 'applied directly as a new draft version; the stale second edit was refused');
  assert.match(head.content, /Versioning complexity/);
  assert.equal(head.status, 'draft');
  assert.equal(head.note, 'Added real risks');
  assert.equal(head.runId, t.store.runs(t.discussion.id)[0].id);
  assert.equal(t.artifacts.proposals(artifact.id).length, 0);
  const q = t.kb.list(t.project.id).find(i => i.kind === 'question')!;
  assert.equal(q.status, 'proposed');
  const call = t.calls(t.claude)[0];
  assert.ok(call.tools?.some(x => x.name === 'edit_document'));
  assert.ok(!call.tools?.some(x => x.name === 'propose_document_edit'));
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
