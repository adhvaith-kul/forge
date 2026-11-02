// Offline UI playground: the real server with scripted fake providers posing as ChatGPT and Claude.
// No network calls, no subscription usage. Data lives in a throwaway temp directory.
//   npm run build:web && npm run dev:fake   →  open the printed URL
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.ts';
import { FakeProvider, type FakeReply } from '../server/providers/fake.ts';
import { findSection } from '../server/core/artifacts.ts';
import type { ToolCall, TurnRequest } from '../server/providers/types.ts';
import { FakeOpenRouter, DEFAULT_KEY_DATA } from '../test/fixtures/fake-openrouter.ts';
import { OpenRouterAccount } from '../server/providers/openrouter/account.ts';
import { OpenRouterAdapter } from '../server/providers/openrouter/adapter.ts';
import { FileStore } from '../server/secrets/store.ts';
import { claudeLimitsFromEvents, codexLimitsFromResult } from '../server/usage/limits.ts';
import { Roadmap, type Actor, type Level, type Status } from '../server/core/roadmap.ts';
import { RoadmapProposals } from '../server/core/roadmapProposals.ts';
import { designerParticipant, designTools } from '../server/core/design.ts';
import { buildTools, type ToolCtx } from '../server/core/tools.ts';
import { roadmapTools } from '../server/core/roadmapTools.ts';
import { ActivityRecorder } from '../server/core/activity.ts';
import { fallbackLabel, type ToolLabel, type ToolOutcome } from '../server/core/toolLabel.ts';
import { describeClaudeTool } from '../server/providers/claude-cli/builtinTools.ts';
import { newId } from '../server/db/index.ts';
import type { RootSpec } from '../server/orchestrator/types.ts';

const dataDir = process.env.AL_DATA_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'al-dev-'));
const port = Number(process.env.AL_PORT ?? 4318);
let app: Awaited<ReturnType<typeof createApp>>;
/** The ticket controller's effect listeners, detached while seeded history is written (see seedWork, seedMerging). */
let quietTickets: typeof app.tickets.effectListeners = [];

const SPEC = `# Assessment engine — specification

## Goals
- Deliver adaptive quizzes with immediate feedback.
- Keep a complete, auditable history of every attempt.

## Data model
| Entity | Purpose |
|---|---|
| Question | Stable identity of a question |
| QuestionVersion | Immutable content of a question at a point in time |
| Attempt | A learner's answer to a specific QuestionVersion |

## Scoring
Scores are computed when an attempt is submitted and stored with the attempt.

## Open questions
- How are partially correct answers scored?
`;

const lastText = (req: TurnRequest) => req.input.at(-1)?.text ?? '';
const isWrap = (req: TurnRequest) => /wrap-up/.test(lastText(req));
const settleMode = (req: TurnRequest) => /until settled/.test(lastText(req));
/** The discussion's living document (session keys are `discussion:participant:fingerprint`). */
const discDoc = (req: TurnRequest) => app.artifacts.forDiscussion(req.sessionKey.split(':')[0]);
const wrapKnowledge = [
  { name: 'propose_knowledge', arguments: { kind: 'decision', title: 'Use immutable question versions referenced by attempts' } },
  { name: 'propose_knowledge', arguments: { kind: 'decision', title: 'Store the rubric version alongside each score' } },
  { name: 'propose_knowledge', arguments: { kind: 'question', title: 'How should partial credit work for multi-select questions?' } },
  { name: 'propose_knowledge', arguments: { kind: 'disagreement', title: 'Score at submission vs. support re-scoring when rubrics change',
    body: 'GPT prefers computing scores at submission; Claude wants re-scoring support when rubrics change.' } },
];

const SYNTH = `## Conclusions
- Questions are versioned; attempts reference an immutable \`QuestionVersion\`.
- Scores are stored with each attempt for auditability.

## Disagreements
- **GPT** prefers computing scores at submission; **Claude** wants re-scoring support when rubrics change.

## Open questions
- How should partial credit work for multi-select questions?

## Proposed decisions
- Use immutable question versions referenced by attempts.
- Store the rubric version alongside each score.

## Proposed changes to documents
- Add a "Rubric versioning" section to the assessment spec.

## Next steps
- Draft the rubric versioning section and review it next session.`;

const LONG_REPLY = `Short answer: keep attempts **append-only** and pin every score to the exact \`QuestionVersion\` and \`RubricVersion\` it used — that's what makes 12-month-old results explainable.

## What changes in the data model
1. \`Attempt\` gains \`rubric_version_id\` (non-null, FK) alongside \`question_version_id\`.
2. Deleting a question becomes a soft delete: \`deleted_at\` is set, versions stay readable.
3. Scores are written once at submission; re-scoring writes a *new* \`Score\` row with \`supersedes_id\`.

| Concern | Today | Proposed | Cost |
|---|---|---|---|
| Historical render | Breaks after edits | Exact (version pinned) | +1 FK per attempt |
| Re-scoring | Overwrites in place | New row, old kept | ~2.4 GB/yr at 1,200 req/s |
| Deletion | Cascades | Soft delete | Index on \`deleted_at\` |

\`\`\`sql
CREATE TABLE score (
  id            uuid PRIMARY KEY,
  attempt_id    uuid NOT NULL REFERENCES attempt(id),
  rubric_version_id uuid NOT NULL,
  value         numeric(5,2),          -- 0.00–100.00
  supersedes_id uuid NULL,             -- previous score, if re-scored
  created_at    timestamptz NOT NULL DEFAULT now()
);
\`\`\`

> Open question for the owner: do we need re-scoring in v1, or is "score at submit" enough until Q3?

Risks I'd watch: write amplification on \`score\` (fine below ~5k req/s), and migrations on 40M existing attempts — backfill \`rubric_version_id\` in batches of 10,000.`;

// Dev-only switches for exercising the provider banner (A4) without real providers.
let chatgptSignedOut = false;
/** A closed chapter: the lead proposes its title and summary through the typed tool (the fake's fixed proposal). */
const chapterProposal = (req: TurnRequest): FakeReply | undefined => (req.tools?.some(x => x.name === 'chapter_summary')
  ? { toolCalls: [{ name: 'chapter_summary', arguments: { title: 'Kick-off and scope',
    summary: 'We agreed what this chapter covered and what comes next. The open questions are listed in the document.' } }], text: '' }
  : undefined);
const devSwitch = (req: TurnRequest): FakeReply | undefined => {
  const chapter = chapterProposal(req);
  if (chapter) return chapter;
  const t = lastText(req);
  // Checked newest-first: a stateless participant's input also contains earlier owner messages.
  if (t.lastIndexOf('[simulate signed out]') > t.lastIndexOf('[simulate usage limit]')) {
    chatgptSignedOut = true;
    setTimeout(() => app.bus.emit({ type: 'provider.status', provider: 'chatgpt', detail: 'signed-out' }), 50);
    return { text: 'Simulated: ChatGPT now reports "not signed in".' };
  }
  // Dev-only: '[simulate long reply]' returns a long technical answer (typography review).
  if (t.lastIndexOf('[simulate long reply]') > t.lastIndexOf('<message ')) {
    return { text: LONG_REPLY, chunkDelayMs: 2 };
  }
  // Dev-only: '[simulate activity]' streams reasoning, a few tool calls (one failing) and then the reply, slowly, so the
  // live "Reasoning and activity" block and the disclosure afterwards can be watched (and stopped).
  if (t.lastIndexOf('[simulate activity]') > t.lastIndexOf('<message ')) {
    return {
      reasoning: ['The owner wants the shopping list scoped. ', 'I should check the spec and the roadmap first, ', 'then propose the smallest step.',
        '\n\nThe spec already defines Ingredient and Recipe; ', 'aggregation by name and unit is the missing piece.'],
      reasoningDelayMs: 250,
      toolCalls: [
        { name: 'list_documents', arguments: {} },
        { name: 'roadmap_read', arguments: {} },
        { name: 'read_document', arguments: { document_id: 'missing', section: 'Shopping list' } },
      ],
      text: 'Checked the spec and the roadmap: the next step is `buildShoppingList(plan)`, merging ingredients by name and unit.', chunkDelayMs: 25,
    };
  }
  // Dev-only: '[simulate roadmap]' makes the participant plan work through the roadmap tools (live roadmap updates + chip).
  if (t.lastIndexOf('[simulate roadmap]') > t.lastIndexOf('<message ')) return roadmapReply(req);
  // Dev-only: '[simulate work]' animates a worker and a reviewer on the next open ticket (Work view, live org chart).
  if (t.lastIndexOf('[simulate work]') > t.lastIndexOf('<message ')) {
    const projectId = app.store.group(app.store.discussion(req.sessionKey.split(':')[0])!.groupId)!.projectId;
    const started = animateWork(projectId);
    return { text: started ? `Simulating agent work on *${started}* — open **Work** to watch the org chart.` : 'Nothing to simulate: no open ticket.', chunkDelayMs: 10 };
  }
  if (t.includes('[simulate usage limit]') && !t.includes('[simulate signed out]')) {
    return { error: { code: 'usage_limit', message: "You've hit your ChatGPT usage limit · resets 3:45 PM. See ChatGPT Settings → Usage." } };
  }
  return undefined;
};

/** Tool calls against the seeded roadmap (ids looked up when the reply is scripted). */
function roadmapReply(req: TurnRequest): FakeReply {
  const projectId = app.store.group(app.store.discussion(req.sessionKey.split(':')[0])!.groupId)!.projectId;
  const rm = new Roadmap(app.db);
  const find = (title: string) => rm.items(projectId).find(i => i.title === title);
  const adaptive = find('Adaptive learning');
  if (!adaptive) {
    return { toolCalls: [{ name: 'roadmap_add_item', arguments: { level: 'phase', title: 'Adaptive learning', reason: 'Agreed as the next phase' } }],
      text: 'Added an **Adaptive learning** phase to the roadmap.', chunkDelayMs: 10 };
  }
  const plans = find('Study plans');
  return {
    toolCalls: [
      { name: 'roadmap_add_item', arguments: { level: 'feature', parent_id: adaptive.id, title: 'Learner profile',
        summary: 'Per-learner mastery estimates that the difficulty model and study plans read from.',
        acceptance: ['Mastery is stored per skill', 'Profiles rebuild from attempts alone'], reason: 'Both study plans and difficulty need it' } },
      { name: 'roadmap_add_item', arguments: { level: 'feature', parent_id: adaptive.id, title: 'Spaced repetition',
        summary: 'Resurface questions a learner is likely to forget.', reason: 'Raised in the review as a retention lever' } },
      ...(plans ? [{ name: 'roadmap_update_item', arguments: { item_id: plans.id,
        summary: 'Weekly plans built from the learner profile; owners can pin a target exam date.', reason: 'Depends on the new learner profile' } }] : []),
    ],
    text: 'Planned the adaptive phase on the roadmap: a **Learner profile** feature (the shared foundation), **Spaced repetition**, and a sharper summary for *Study plans*. Nothing is marked ready — that is your call.',
    chunkDelayMs: 10,
  };
}

const gpt = (req: TurnRequest, n: number): FakeReply => {
  const dev = devSwitch(req);
  if (dev) return dev;
  // Dev-only: '[simulate wrap failure]' anywhere in the discussion makes GPT's wrap-up fail (Finish error state).
  if (isWrap(req) && lastText(req).includes('[simulate wrap failure]') || isWrap(req) && req.input.some(i => i.text.includes('[simulate wrap failure]'))) {
    return { error: { code: 'usage_limit', message: "The wrap-up couldn't be written: ChatGPT usage limit reached (simulated) · resets 3:45 PM." } };
  }
  if (isWrap(req)) return { toolCalls: wrapKnowledge, text: SYNTH, chunkDelayMs: 8 };
  if (!discDoc(req)) {
    return {
      toolCalls: [{ name: 'create_document', arguments: { title: 'Assessment engine spec', markdown: SPEC } }],
      text: `Drafted the **assessment engine spec** in this discussion's document: goals, data model (versioned questions) and scoring at submission. One open question on partial credit.\n\n@Claude could you review the data model for implementation risks?`,
      chunkDelayMs: 18,
    };
  }
  const answers = [
    `Good question. Each \`QuestionVersion\` is immutable, so historical attempts always render exactly what the learner saw. Edits create a new version.${settleMode(req) ? '' : ''}`,
    `Agreed on storing the rubric version. I'd keep scoring synchronous at submission for v1 and add re-scoring as a batch job later.${settleMode(req) ? ' [settled]' : ''}`,
    `Here's the trade-off table:\n\n| Option | Pros | Cons |\n|---|---|---|\n| Score at submit | Simple, fast feedback | Re-scoring needs a job |\n| Score lazily | Always current rubric | Historical scores drift |\n\nI recommend scoring at submit.`,
  ];
  return { text: answers[n % answers.length], chunkDelayMs: 18 };
};

const claude = (req: TurnRequest, n: number): FakeReply => {
  const chapter = chapterProposal(req);
  if (chapter) return chapter;
  if (isWrap(req)) return { toolCalls: wrapKnowledge, text: SYNTH.replace('GPT** prefers', 'GPT** still prefers'), chunkDelayMs: 8 };
  const doc = discDoc(req);
  // Dev-only: '[simulate revision]' rewrites the document with one removal, one addition and one change (D4 demo).
  if (doc && lastText(req).includes('[simulate revision]')) {
    const head = app.artifacts.head(doc.id);
    const whole = findSection(head.content, '')!;
    const next = head.content
      .replace(/## Goals\n[\s\S]*?\n\n(?=## Data model)/, '')
      .replace('## Scoring\n', '## Rubric versioning\nEach rubric edit creates a new `RubricVersion`; every score references the version it was computed with.\n\n## Scoring\n')
      .replace(/(## Scoring\n)[^\n]*\n/, '$1Scores are computed at submission and stored with the attempt **and the rubric version**; a batch job can re-score later.\n');
    return {
      toolCalls: [{ name: 'edit_document', arguments: { document_id: doc.id, section: '', base_hash: whole.hash, new_markdown: next,
        summary: 'Moved goals to the PRD, added rubric versioning, tightened scoring.' } }],
      text: 'Revised the spec: goals moved to the PRD, a new *Rubric versioning* section, and scoring now records the rubric version.',
      chunkDelayMs: 10,
    };
  }
  if (doc && n === 0) {
    const head = app.artifacts.head(doc.id);
    const sec = findSection(head.content, 'Scoring');
    return {
      toolCalls: [
        ...(sec ? [{ name: 'edit_document', arguments: {
          document_id: doc.id, section: sec.path, base_hash: sec.hash,
          new_markdown: '## Scoring\nScores are computed when an attempt is submitted and stored with the attempt, **together with the rubric version used**.\nA batch job can re-score attempts when a rubric changes; original scores are kept.\n',
          summary: 'Scoring now records the rubric version so historical scores can be explained or re-computed.',
        } }] : []),
        { name: 'propose_knowledge', arguments: { kind: 'decision', title: 'Attempts reference immutable question versions',
          body: 'Editing a question creates a new version; attempts keep pointing at the version the learner saw.' } },
      ],
      text: `The versioning approach is sound. Two implementation risks:\n\n1. **Rubric drift** — scores stored without the rubric version can't be explained later. I updated the *Scoring* section to store it.\n2. **Hot rows** — a single \`Question\` row updated on every edit will contend under load; keep versions append-only.\n\n> Note: this is a review, not an approval.\n\n@GPT how will versioned questions interact with historical assessment attempts when a question is deleted?`,
      chunkDelayMs: 18,
    };
  }
  const replies = [
    `That works if deletion is a soft delete. I'd also index \`attempt(question_version_id)\`.${settleMode(req) ? ' [settled]' : ''}`,
    `@GPT one more: do we need re-scoring in v1, or can it wait?`,
    `No further objections from me.${settleMode(req) ? ' [settled]' : ''}`,
  ];
  return { text: replies[(n - 1 + replies.length) % replies.length], chunkDelayMs: 18 };
};

const counters = new Map<string, number>();
const scripted = (fn: (req: TurnRequest, n: number) => FakeReply) => (req: TurnRequest) => {
  const pid = req.sessionKey.split(':')[1];
  const n = counters.get(pid) ?? 0;
  counters.set(pid, n + 1);
  return fn(req, n);
};

const chatgptFake = new FakeProvider(scripted(gpt), 'chatgpt');
const fakeStatus = chatgptFake.status.bind(chatgptFake);
chatgptFake.status = async () => chatgptSignedOut
  ? { provider: 'chatgpt', ready: false, detail: 'Not signed in with ChatGPT (simulated)' }
  : fakeStatus();
// Dev-only OpenRouter: the test suite's local fake (no network). AL_DEV_OPENROUTER = none | key | credits (default credits).
// Valid keys to type into Providers: 'sk-or-v1-dev' (API key) and 'sk-or-v1-dev-mgmt' (management key); anything else is rejected.
const fakeOr = await new FakeOpenRouter().start();
fakeOr.keys.set('sk-or-v1-dev', { ...DEFAULT_KEY_DATA, label: 'Assembly Line dev' });
fakeOr.managementKeys.add('sk-or-v1-dev-mgmt');
const orAccount = new OpenRouterAccount({ secrets: new FileStore(dataDir), baseUrl: fakeOr.apiBase });
const orMode = process.env.AL_DEV_OPENROUTER ?? 'credits';
if (orMode !== 'none' && !(await orAccount.hasKey())) await orAccount.setKey('sk-or-v1-dev');
if (orMode === 'credits') await orAccount.setManagementKey('sk-or-v1-dev-mgmt').catch(() => {});

// The CTO runs on a scripted fake Claude Code CLI (web/dev-cto-claude.ts): real app tools over the local MCP endpoint, no model.
const FAKE_CTO = path.resolve(import.meta.dirname, 'dev-cto-claude.ts');
app = await createApp({
  config: { dataDir, port },
  providers: [chatgptFake, new FakeProvider(scripted(claude), 'claude-cli'), new OpenRouterAdapter({ account: orAccount, baseUrl: fakeOr.apiBase })],
  openrouter: orAccount,
  orchestrator: { claudeBin: process.execPath, claudeBinArgs: [FAKE_CTO], codexBin: process.execPath, codexBinArgs: [FAKE_CTO], ctoWakeBatchMs: 2000 },
});
// '[simulate work]' in the CTO chat also animates the next open ticket.
const handledCto = new Set<string>();
app.bus.subscribe(({ event }) => {
  if (event.type !== 'cto.updated' || !event.projectId) return;
  for (const m of app.ctoMemory.messages(event.projectId)) {
    if (m.role !== 'owner' || handledCto.has(m.id) || !m.text.includes('[simulate work]')) continue;
    handledCto.add(m.id);
    setTimeout(() => animateWork(event.projectId!), 2500);
  }
});

// Dev-only plan limits (the real app reads these from Claude Code and Codex). AL_DEV_USAGE sets Claude's 5-hour percentage
// (default 41) and AL_DEV_USAGE_GPT ChatGPT's (default 12); re-sent every 30 s so "updated … ago" stays live.
const devLimits = () => {
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const pct = Number(process.env.AL_DEV_USAGE ?? 41);
  app.usage.accept('claude', { ...claudeLimitsFromEvents([{ usage_report: { rate_limits: {
    limits: [
      { kind: 'session', percent: pct, resets_at: iso(2 * 3600_000 + 14 * 60_000), scope: null, severity: pct >= 95 ? 'warning' : 'normal' },
      { kind: 'weekly_all', percent: 13, resets_at: iso(2 * 86_400_000 + 5 * 3600_000), scope: null, severity: 'normal' },
      { kind: 'weekly_scoped', percent: 0, resets_at: iso(2 * 86_400_000 + 5 * 3600_000), scope: { model: { display_name: 'Fable' } }, severity: 'normal' },
    ],
    extra_usage: { is_enabled: false },
  } } }]), plan: 'Max 20x' }); // the display name the server derives from Claude Code's explicit tier field
  const g = Number(process.env.AL_DEV_USAGE_GPT ?? 12);
  app.usage.accept('chatgpt', codexLimitsFromResult({ rateLimits: { planType: 'plus',
    primary: { usedPercent: g, windowDurationMins: 300, resetsAt: Math.floor((now + 3 * 3600_000) / 1000) },
    secondary: { usedPercent: 3, windowDurationMins: 10080, resetsAt: Math.floor((now + 6 * 86_400_000) / 1000) },
    credits: { hasCredits: false, unlimited: false, balance: null } }, ordinaryUsageAllowed: true }));
};
devLimits();
setInterval(devLimits, 30_000).unref();
void app.usage.refresh('openrouter');

if (!app.store.projects().length) {
  const project = app.store.createProject({ name: 'Learning Platform', description: 'An adaptive learning product for professional certification.' });
  const group = app.store.createGroup({ projectId: project.id, name: 'Architecture', defaultMode: 'manual' });
  // This group chat becomes the Product room (explicit; the others of its stage are archived by Rooms.ensure).
  app.store.markRoom(group.id);
  app.store.addParticipant({ groupId: group.id, name: 'GPT', provider: 'chatgpt', model: 'fake-large', effort: 'high', roleTitle: 'Product Manager', icon: 'pm', color: '#2F7478' });
  app.store.addParticipant({ groupId: group.id, name: 'Claude', provider: 'claude-cli', model: 'fake-large', effort: 'high', roleTitle: 'Technical Lead', icon: 'tech-lead', color: '#A24D37' });
  const firstDisc = app.store.createDiscussion({ groupId: group.id, topic: 'Assessment engine' });
  seedUsageHistory(firstDisc.id, group.id);
  seedWorkUsageHistory(project.id, 1);
  // Dev-only (AL_DEV_SEED=two): a second, separate project with its own group, document, knowledge and a turn waiting
  // for approval (so the switcher shows it as working). Exercises project isolation in screenshots.
  if (process.env.AL_DEV_SEED === 'two') {
    app.artifacts.create({ projectId: project.id, groupId: group.id, title: 'Assessment engine spec', authorKind: 'owner',
      content: '# Assessment engine\n\n## Goals\nAdaptive quizzes with immediate feedback.\n' });
    app.kb.create({ projectId: project.id, kind: 'decision', title: 'Questions are versioned', proposedBy: 'owner' });
    const billing = app.store.createProject({ name: 'Billing Platform', description: 'Usage-based billing for the API.',
      instructions: 'Invoices must be reproducible from raw usage events.' });
    const payments = app.store.createGroup({ projectId: billing.id, name: 'Payments', defaultMode: 'manual' });
    const pg = app.store.addParticipant({ groupId: payments.id, name: 'GPT', provider: 'chatgpt', model: 'fake-large', effort: 'high', roleTitle: 'Product Manager', icon: 'pm', color: '#2F7478' });
    app.store.addParticipant({ groupId: payments.id, name: 'Claude', provider: 'claude-cli', model: 'fake-large', effort: 'high', roleTitle: 'Technical Lead', icon: 'tech-lead', color: '#A24D37' });
    const pd = app.store.createDiscussion({ groupId: payments.id, topic: 'Invoice generation' });
    app.artifacts.create({ projectId: billing.id, groupId: payments.id, discussionId: pd.id, title: 'Invoicing spec', authorKind: 'owner',
      content: '# Invoicing\n\n## Usage events\nEvents are immutable and idempotent by event id.\n' });
    app.kb.create({ projectId: billing.id, kind: 'constraint', title: 'Invoices must be reproducible', proposedBy: 'owner' });
    const { message } = app.store.appendMessage({ discussionId: pd.id, authorKind: 'owner', text: '@GPT Draft the invoice data model.', targets: [pg.id] });
    app.store.createRun({ discussionId: pd.id, participantId: pg.id, triggerMessageId: message.id, rootId: message.id, automatic: true,
      status: 'awaiting_approval', epoch: 0, provider: 'chatgpt', model: 'fake-large', effort: 'high' });
    seedBillingRuns(pd.id, payments.id);
    seedWorkUsageHistory(billing.id, 0.45);
  }
  seedRoadmap(project.id, group.id, firstDisc.id);
  await seedMerging(project.id);
  seedDesign(project.id, group.id);
  // Dev-only (AL_DEV_SEED_CHARTS=1): small projects whose Team chart has exactly one and two ticket columns (plus a done
  // ticket for the Active/All toggle), for the chart geometry checks in .tmp/ux-measure.ts.
  if (process.env.AL_DEV_SEED_CHARTS === '1') { seedChartProject('Chart · one ticket', 1, 0); seedChartProject('Chart · two tickets', 2, 1); }
  // Dev-only (AL_DEV_SEED_THREAD=1): a filled thread in the first discussion (prose, a long reply, a merged document range,
  // a retried failure), for the message-anatomy screenshots in .tmp/ux-measure.ts.
  if (process.env.AL_DEV_SEED_THREAD === '1') seedThread(project.id, group.id, firstDisc.id);
  // The rooms (Product from "Architecture", Design from "Screens", Engineering new), each with several past chapters.
  await app.rooms.ensure(project.id);
  seedChapters(project.id);
  seedDecisions(project.id);
  seedPlan(project.id);
}
// Every project has its rooms (the server also does this at startup, before this seed ran).
for (const p of app.store.projects()) await app.rooms.ensure(p.id);

/**
 * Dev-only: open decision requests (core/decisions.ts) for the Inbox — two from the PM in the Product room (one tied to a
 * spec section, with a recommendation) and one from the Designer — as the request_decision tool would store them.
 */
function seedDecisions(projectId: string) {
  const rooms = app.rooms.view(projectId);
  const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
  const add = (stage: 'define' | 'design', handle: string, minutesAgo: number, d: { question: string; options: { label: string; consequence: string }[]; recommended: number | null; section?: string }) => {
    const room = rooms.find(r => r.stage === stage);
    const who = room?.participants.find(p => p.handle === handle) ?? room?.participants[0];
    if (!room || !who) return;
    const doc = d.section ? app.artifacts.forDiscussion(room.current.id) ?? app.artifacts.list(projectId).find(a => a.groupId === room.group.id) : undefined;
    const req = app.decisions.create({ projectId, groupId: room.group.id, discussionId: room.current.id, participantId: who.id, runId: null,
      question: d.question, options: d.options, recommended: d.recommended, documentId: doc?.id ?? null, section: doc ? d.section! : null });
    app.db.prepare('UPDATE decision_requests SET created_at=? WHERE id=?').run(at(minutesAgo), req.id);
  };
  add('define', 'PM', 95, { question: 'Do learners see the correct answer immediately after a wrong attempt?', recommended: 1, section: 'Scoring', options: [
    { label: 'Immediately', consequence: 'Faster feedback; learners may guess their way through practice sets.' },
    { label: 'After the set', consequence: 'Keeps practice honest; needs a review screen at the end of each set.' },
    { label: 'Teacher decides per set', consequence: 'Most flexible; adds a setting to every assignment.' },
  ] });
  add('define', 'PM', 40, { question: 'Is partial credit in scope for the first release?', recommended: null, options: [
    { label: 'Out of scope', consequence: 'Scores stay all-or-nothing; simpler rubric versions.' },
    { label: 'Multi-select only', consequence: 'Partial credit for multi-select questions; about three extra days.' },
  ] });
  add('design', 'Designer', 12, { question: 'Which layout should the week planner use on phones?', recommended: 0, options: [
    { label: 'One day at a time', consequence: 'Large tap targets; swiping between days.' },
    { label: 'Compact week list', consequence: 'Whole week visible; smaller rows.' },
  ] });
}

/**
 * Dev-only: past chapters in each room (docs/ARCHITECTURE.md §6.7), oldest first, a few days apart — closed ones with a
 * confirmed title and summary, and in the Design room one closed chapter waiting for the owner to confirm the designer's
 * proposal (the amber bar above the composer). Chapters are discussions; their dates are set explicitly.
 */
/**
 * Dev-only: Plan's states for the playground — the Engineering room's technical design (approved v1), and Scoring's steps
 * in each view: one to mark Ready that has a UI (Mark Ready records Designed then Ready), one to mark Ready that waits on a
 * dependency, one blocked on links (a design and a technical design), next to the seeded Ready step that waits on an
 * unfinished dependency.
 */
function seedPlan(projectId: string) {
  const rm = new Roadmap(app.db);
  const eng = app.store.groups(projectId).find(g => g.stage === 'plan');
  if (!eng) return;
  const tl = app.store.participants(eng.id).find(p => /tech/i.test(p.roleTitle ?? '')) ?? app.store.participants(eng.id)[0];
  const chapter = app.store.discussions(eng.id).find(d => d.status !== 'ended') ?? app.store.discussions(eng.id)[0];
  const byTl: Actor = tl && chapter ? { kind: 'model', participantId: tl.id, discussionId: chapter.id, runId: 'seed-plan' } : { kind: 'owner' };
  const { artifact: tech, version } = app.artifacts.create({ projectId, groupId: eng.id, discussionId: chapter?.id ?? null, kind: 'tech', authorKind: 'agent',
    participantId: tl?.id ?? null, title: 'Assessment engine — technical design', content: techDesign() });
  app.artifacts.approveVersion(version.id);
  const spec = app.artifacts.list(projectId).find(a => a.title === 'Assessment engine spec')!;
  const design = app.artifacts.list(projectId).find(a => a.kind === 'design');
  const leaf = (title: string) => rm.tree(projectId).flatMap(function all(n): ReturnType<Roadmap['tree']> { return [n, ...n.children.flatMap(all)]; }).find(n => n.title === title);
  const score = leaf('Score at submission');
  const partial = leaf('Partial credit for multi-select');
  const rescore = leaf('Re-score job when a rubric changes');
  if (!score || !partial || !rescore) return;
  // Score at submission: has a UI, specified, its design approved → Mark Ready (Designed, then Ready).
  if (design) rm.addLink(score.id, byTl, { type: 'design', ref: design.id, section: 'Results' }, 'The results screen shows the stored score');
  // Re-score job: no UI, needs the technical design (linked, approved) → Mark Ready; it waits on Score at submission.
  rm.update(rescore.id, byTl, { hasUi: false, needsTechDesign: true, acceptance: ['Original score rows are never changed', 'A re-score writes new rows with the new rubric version'],
    dependsOn: [score.id] }, 'Batch job, no screens; storage is in the technical design');
  rm.addLink(rescore.id, byTl, { type: 'spec', ref: spec.id, section: 'Scoring' }, 'Spec section agreed');
  rm.addLink(rescore.id, byTl, { type: 'tech', ref: tech.id, section: 'Re-scoring' }, 'Covered in the technical design');
  // Partial credit: specified with a UI and a technical design still to link → Blocked.
  rm.update(partial.id, byTl, { needsTechDesign: true, acceptance: ['Each option scores its share of the question'], dependsOn: [score.id] }, 'Needs the score storage first');
  rm.addLink(partial.id, byTl, { type: 'spec', ref: spec.id, section: 'Scoring' }, 'Spec section agreed');
  rm.setStatus(partial.id, byTl, 'specified', 'Acceptance criteria and spec section are in place');
  // Blocked steps (docs/ORCHESTRATOR.md §2.2a): a spec issue the CTO raised on a step in Build (an Inbox question resolves
  // it), and a step whose ticket was cancelled (no question: the owner resolves it in Plan's details).
  const log = leaf('Append-only attempt log');
  if (log) {
    try {
      app.feedback.raiseSpecIssue(projectId, { itemId: log.id, target: 'spec', documentId: spec.id, section: 'Data model',
        text: 'The spec says corrections are new rows, but the admin fix-up script edits scores in place. Should fix-ups append a correction row instead?' });
    } catch (e) { console.warn('[seed] spec issue:', (e as Error).message); }
  }
  const sso = leaf('SSO for teams');
  if (sso) rm.block(sso.id, { kind: 'orchestrator', runId: 'seed-plan' }, { reason: 'cancelled', detail: 'The ticket was cancelled while its output was in review.' });
  // Roadmap proposals (docs/ARCHITECTURE.md §6.8b): the PM is not the Engineering room's lead, so it proposes; Plan lists
  // them under "Proposed changes".
  const pm = app.store.participants(eng.id).find(p => p.id !== tl?.id);
  const scoring = rm.tree(projectId).flatMap(function all(n): ReturnType<Roadmap['tree']> { return [n, ...n.children.flatMap(all)]; }).find(n => n.title === 'Scoring');
  if (pm && chapter && scoring) {
    const proposals = new RoadmapProposals(app.db);
    proposals.create({ projectId, groupId: eng.id, discussionId: chapter.id, participantId: pm.id, runId: null, tool: 'roadmap_add_item',
      args: { level: 'step', parent_id: scoring.id, title: 'Show the score breakdown per question', reason: 'Requested in the spec review' },
      rationale: 'Learners asked to see which questions cost them points; the spec lists it under Results.' });
    proposals.create({ projectId, groupId: eng.id, discussionId: chapter.id, participantId: pm.id, runId: null, tool: 'roadmap_move_item',
      args: { item_id: rescore.id, after_id: 'start', reason: 'Re-scoring unblocks the rubric editor' },
      rationale: 'The rubric editor ships next sprint and depends on re-scoring.' });
  }
}

function techDesign() { return `# Assessment engine — technical design

## Storage
Attempts and scores are append-only tables. A score row carries \`rubric_version_id\`; corrections are new rows.

## Scoring at submission
The submit handler scores synchronously inside the attempt's transaction (p95 under 300 ms at 50 questions).

## Re-scoring
A batch job reads attempts scored with an older rubric version and writes new score rows in batches of 10,000.
`; }

function seedChapters(projectId: string) {
  type Line = [who: 'owner' | 0 | 1, text: string];
  type Seed = { title: string; summary: string; daysAgo: number; lines: Line[]; decisions?: string[]; proposed?: boolean };
  const seeds: Record<'define' | 'design' | 'plan', Seed[]> = {
    define: [
      { title: 'Who the product is for', daysAgo: 9, decisions: ['Target certification candidates, not schools'],
        summary: 'We settled on certification candidates as the first users and left schools for later. Success is a pass rate above the national average after six weeks.',
        lines: [['owner', '@GPT who exactly is this for?'], [0, 'Certification candidates studying alone, mostly on a phone in short sessions.'], [1, 'That rules out heavy authoring tools for now.']] },
      { title: 'Scope of the first release', daysAgo: 6, decisions: ['Practice sessions before mock exams', 'No offline mode in v1'],
        summary: 'The first release has practice sessions with immediate feedback and a results screen. Mock exams and offline mode wait for v2.',
        lines: [['owner', '@all what is the smallest useful first release?'], [0, 'Practice sessions with feedback, nothing else.'], [1, 'Agreed; offline sync doubles the work.']] },
      { title: 'Scoring and partial credit', daysAgo: 3, decisions: ['No partial credit'],
        summary: 'Questions are scored right or wrong; partial credit is out because the exam itself has none. Scores are stored per attempt with the rubric version.',
        lines: [['owner', '@TechLead can we support partial credit later?'], [1, 'Yes, if every score records its rubric version.'], [0, 'The real exam has no partial credit, so we leave it out.']] },
    ],
    design: [
      { title: 'Practice flow', daysAgo: 5, summary: 'Three screens: the question list, a question, and the results. Every control is keyboard-reachable.',
        lines: [['owner', '@Designer start from the approved spec.'], [0, 'Drafted the three screens with mockups.']] },
      { title: 'Results screen', daysAgo: 2, summary: 'Results show the score and the wrong answers with the correct one. The PM asked for a retry button.',
        lines: [['owner', '@Designer should results show the correct answers?'], [0, 'Yes, for wrong items only.'], [1, 'And a "Practice again" button.']] },
      { title: 'Progress indicator', daysAgo: 1, proposed: true, summary: 'A progress bar on the question screen, announced to screen readers as "Question n of m".',
        lines: [['owner', '@Designer people lose track of where they are.'], [0, 'Added a progress bar with an accessible label.']] },
    ],
    plan: [
      { title: 'Attempt storage', daysAgo: 4, decisions: ['Attempts are an append-only log'],
        summary: 'Attempts are stored as an append-only event log; scores are a projection that can be replayed after a rubric change.',
        lines: [['owner', '@TechLead how do we store attempts?'], [0, 'An append-only log; scores are derived.'], [1, 'Fine by product, as long as results stay instant.']] },
      { title: 'Breaking down practice sessions', daysAgo: 2, summary: 'Practice sessions split into five steps: the session API, the question list, the question screen, scoring and results.',
        lines: [['owner', '@TechLead break practice sessions into steps.'], [0, 'Five steps, each one change with tests.']] },
    ],
  };
  for (const room of app.rooms.view(projectId)) {
    const people = room.participants;
    for (const s of seeds[room.stage]) {
      const at = (h: number) => new Date(Date.now() - s.daysAgo * 86_400_000 + h * 3600_000).toISOString();
      const d = app.store.createDiscussion({ groupId: room.group.id, topic: '', untitled: true });
      for (const [i, [who, text]] of s.lines.entries()) {
        const m = who === 'owner'
          ? app.store.appendMessage({ discussionId: d.id, authorKind: 'owner', text, targets: [people[0].id] }).message
          : app.store.appendMessage({ discussionId: d.id, authorKind: 'agent', participantId: people[who].id, text }).message;
        app.db.prepare('UPDATE messages SET created_at=? WHERE id=?').run(at(i * 0.1), m.id);
      }
      for (const title of s.decisions ?? []) {
        const k = app.kb.create({ projectId, kind: 'decision', title, proposedBy: people[0].id, discussionId: d.id });
        app.kb.setStatus(k.id, 'approved');
      }
      app.db.prepare('UPDATE discussions SET created_at=? WHERE id=?').run(at(0), d.id);
      if (s.proposed) {
        app.store.updateDiscussion(d.id, { chapterState: 'proposed', closedAt: at(1), proposedTitle: s.title, proposedSummary: s.summary });
      } else {
        app.store.updateDiscussion(d.id, { status: 'ended', endedAt: at(1), chapterState: 'closed', closedAt: at(1), topic: s.title, chapterSummary: s.summary });
      }
    }
  }
}

/** Dev-only: a thread that shows every part of a message (docs/DESIGN.md → Message anatomy). */
function seedThread(projectId: string, groupId: string, discussionId: string) {
  const [gpt, claude] = app.store.participants(groupId);
  const say = (m: Parameters<typeof app.store.appendMessage>[0]) => app.store.appendMessage(m).message;
  const ask = say({ discussionId, authorKind: 'owner', targets: [gpt.id, claude.id],
    text: '@GPT @Claude How should we store attempts so that re-scoring after a rubric change is cheap and auditable?' });
  const thread = { replyToId: ask.id, causeId: ask.id, rootId: ask.id };
  say({ discussionId, authorKind: 'agent', participantId: gpt.id, ...thread, meta: { modelReported: 'fake-large', effort: 'high' },
    text: 'Treat every attempt as an **append-only event**. Scores are a projection, never the source of truth.\n\n' +
      '## What this buys us\n\n- Re-scoring is a replay: run the new rubric over the stored answers.\n- Audits read the log; nothing is overwritten.\n' +
      '- Learners see which rubric version scored them.\n\nThe open question is retention: do we keep raw answers forever, or for the certification window only? ' +
      'I would ask legal before we commit to `forever`.' });
  const failed = say({ discussionId, authorKind: 'agent', participantId: claude.id, ...thread, status: 'failed', text: '',
    meta: { error: { code: 'timeout', message: 'The reply took too long.' } } });
  const spec = app.artifacts.create({ projectId, groupId, discussionId, title: 'Attempt log spec', authorKind: 'agent', participantId: claude.id,
    content: '# Attempt log\n\n## Events\nAttemptStarted, AnswerSubmitted, AttemptScored.\n' });
  const v2 = app.artifacts.ownerEdit(spec.artifact.id, '# Attempt log\n\n## Events\nAttemptStarted, AnswerSubmitted, AttemptScored, AttemptRescored.\n');
  const lines = Array.from({ length: 14 }, (_, i) => `${i + 1}. Step ${i + 1} of the replay: read the next event, apply the rubric version it names, write the projection row.`);
  const reply = say({ discussionId, authorKind: 'agent', participantId: claude.id, ...thread, meta: { modelReported: 'fake-large', effort: 'high',
    documentEdits: [
      { artifactId: spec.artifact.id, title: 'Attempt log spec', versionId: spec.version.id, number: spec.version.number, created: true },
      { artifactId: spec.artifact.id, title: 'Attempt log spec', versionId: v2.id, number: v2.number, created: false }],
    roadmapChanges: { count: 2, summary: 'Added 2 steps under Assessment engine' } },
    text: 'Agreed with GPT on the log. I wrote **Attempt log spec** with the event list and added the re-score event.\n\n' +
      '```ts\ntype AttemptEvent =\n  | { kind: "started"; attemptId: string; rubric: number }\n  | { kind: "scored"; attemptId: string; score: number };\n```\n\n' +
      'The replay, step by step:\n\n' + lines.join('\n') + '\n\nRetention is a product call; I have no preference beyond keeping the rubric version with every score.' });
  app.store.patchMessageMeta(failed.id, { supersededBy: 'run:fixture', retriedAs: reply.id });
  seedSpecEdits(projectId, discussionId, gpt.id, claude.id, ask.id);
}

/**
 * Dev-only (with the thread): the room's spec gets section edits after its approved v1 — PM edits Scoring and Open
 * questions (v2, v3), Tech Lead the Data model (v4) — each recorded with its section, and the replies that made them carry
 * document chips with those sections (as the server's annotate writes them). Exercises Define's approval bar, outline
 * marks and chip scrolling.
 */
function seedSpecEdits(projectId: string, discussionId: string, pmId: string, tlId: string, askId: string) {
  const spec = app.artifacts.list(projectId).find(a => a.title === 'Assessment engine spec');
  if (!spec) return;
  const edit = (pid: string, path: string, fn: (s: string) => string, summary: string) => {
    const sec = findSection(app.artifacts.head(spec.id).content, path)!;
    return app.artifacts.agentEdit({ artifactId: spec.id, sectionPath: sec.path, baseHash: sec.hash, newText: fn(sec.text), participantId: pid, runId: null, summary });
  };
  const chip = (v: ReturnType<typeof edit>) => ({ artifactId: spec.id, title: spec.title, versionId: v.id, number: v.number, created: false,
    sections: app.artifacts.sectionsOf(v).filter(c => c.change !== 'removed').map(c => c.path) });
  const top = 'Assessment engine — specification > ';
  const v2 = edit(pmId, `${top}Scoring`, s => `${s.trimEnd()}\n\nMulti-select questions give **partial credit**: one point per correct option, minus one per wrong option, never below zero.\n\n`,
    'Partial credit for multi-select');
  const v3 = edit(pmId, `${top}Open questions`, () => '## Open questions\n- How long do we keep raw answers: the certification window, or forever?\n- Do learners see the rubric version that scored them?\n',
    'Retention and rubric visibility');
  app.store.appendMessage({ discussionId, authorKind: 'agent', participantId: pmId, replyToId: askId, causeId: askId, rootId: askId,
    meta: { modelReported: 'fake-large', effort: 'high', documentEdits: [chip(v2), chip(v3)] },
    text: 'I updated the spec: **Scoring** now defines partial credit for multi-select questions, and **Open questions** lists retention and rubric visibility.' });
  const v4 = edit(tlId, `${top}Data model`, s => s.replace('| Attempt | A learner\'s answer to a specific QuestionVersion |',
    '| Attempt | A learner\'s answer to a specific QuestionVersion |\n| Rubric | Versioned scoring rules; every score names the rubric version |'), 'Rubric entity');
  app.store.appendMessage({ discussionId, authorKind: 'agent', participantId: tlId, replyToId: askId, causeId: askId, rootId: askId,
    meta: { modelReported: 'fake-large', effort: 'high', documentEdits: [chip(v4)] },
    text: 'Added **Rubric** to the data model so re-scoring can name the rubric version it used.' });
}

/** Dev-only: a project with `open` open tickets and `done` cancelled ones (no agents), for the chart checks. */
function seedChartProject(name: string, open: number, done: number) {
  const p = app.store.createProject({ name, description: 'Chart geometry fixture.' });
  const g = app.store.createGroup({ projectId: p.id, name: 'Product', defaultMode: 'manual' });
  app.store.addParticipant({ groupId: g.id, name: 'GPT', provider: 'chatgpt', model: 'fake-large', effort: 'high', roleTitle: 'Product Manager', icon: 'pm', color: '#2F7478' });
  app.store.createDiscussion({ groupId: g.id, topic: 'Scope' });
  app.orchSettings.update(p.id, { specialists: { qa: { enabled: false } } }, { openrouterReady: false });
  const rm = new Roadmap(app.db);
  const owner: Actor = { kind: 'owner' };
  const phase = rm.add(p.id, owner, { level: 'phase', title: 'MVP', reason: 'fixture' });
  const feature = rm.add(p.id, owner, { level: 'feature', parentId: phase.id, title: 'Core', reason: 'fixture' });
  const sub = rm.add(p.id, owner, { level: 'subfeature', parentId: feature.id, title: 'Functions', reason: 'fixture' });
  for (let i = 0; i < open + done; i++) {
    const step = rm.add(p.id, owner, { level: 'step', parentId: sub.id, title: `Implement step ${i + 1} + tests`, acceptance: ['Tests pass'], reason: 'fixture' });
    rm.markReadyWithoutApproval(step.id, 'Chart fixture');
    const t = app.tickets.create(p.id, step.id);
    if (i >= open) app.tickets.apply(t.id, { type: 'cancel' } as never, 'seed');
  }
}

/**
 * Dev-only: the Design stage — a design discussion with the designer (and the PM copied in), its design document, three
 * clickable mockups (approved v1, then a newer week plan so "changed since approved" shows), and UI items on the roadmap.
 */
function seedDesign(projectId: string, defineGroupId: string) {
  const g = app.store.createGroup({ projectId, name: 'Screens', stage: 'design', defaultMode: 'manual' });
  const designer = app.store.addParticipant({ groupId: g.id, ...designerParticipant('fake-large', 'high') });
  const pm = app.store.participants(defineGroupId)[0];
  app.store.addParticipant({ groupId: g.id, name: pm.name, provider: pm.provider, model: pm.model, effort: pm.effort, roleTitle: pm.roleTitle, icon: pm.icon, color: pm.color });
  const d = app.store.createDiscussion({ groupId: g.id, topic: 'Practice session screens' });
  const { message } = app.store.appendMessage({ discussionId: d.id, authorKind: 'owner', targets: [designer.id],
    text: '@Designer design the practice flow from the approved spec: the question list, a question, and the results.' });
  // The designer's reply has a finished run: the document and screens below carry its id, and its Activity is seeded.
  const run = app.store.createRun({ discussionId: d.id, participantId: designer.id, triggerMessageId: message.id, rootId: message.id, automatic: false,
    epoch: 0, provider: 'claude-cli', model: 'fake-large', effort: 'high', status: 'done' });
  const { message: reply } = app.store.appendMessage({ discussionId: d.id, authorKind: 'agent', participantId: designer.id, replyToId: message.id, causeId: message.id, rootId: message.id,
    runId: run.id, text: 'Drafted **Practice session design** v1 with three screens you can click through: *Question list* → *Question* → *Results*. Every control is keyboard-reachable with a visible focus ring; contrast is 4.5:1 or better. Open question: should results show the correct answer for wrong items, or only the score? (Spec §Scoring is silent.)' });
  const { artifact } = app.artifacts.create({ projectId, groupId: g.id, discussionId: d.id, kind: 'design', title: 'Practice session design', authorKind: 'agent',
    participantId: designer.id, runId: run.id, content: designDoc() });
  const page = (title: string, body: string) => `<!doctype html><html lang="en"><head><title>${title}</title><style>
  *{box-sizing:border-box} body{margin:0;font:16px/1.5 system-ui,sans-serif;color:#1b1f24;background:#f6f7f9}
  header{background:#22324a;color:#fff;padding:14px 20px;font-weight:600} main{padding:20px;max-width:720px;margin:0 auto}
  .card{background:#fff;border:1px solid #d5d9e0;border-radius:8px;padding:16px;margin:0 0 12px}
  .btn{display:inline-block;background:#2457c5;color:#fff;border:0;border-radius:6px;padding:10px 16px;font:inherit;cursor:pointer;min-height:44px}
  .btn.secondary{background:#fff;color:#2457c5;border:1px solid #2457c5} .btn:focus-visible{outline:3px solid #f2a900;outline-offset:2px}
  ul{list-style:none;padding:0;margin:0} li{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:12px 0;border-bottom:1px solid #e6e9ee}
  .muted{color:#5b6573} .ok{color:#1d7a3a;font-weight:600} .bad{color:#b3261e;font-weight:600}
  label{display:flex;gap:10px;align-items:center;padding:10px;border:1px solid #d5d9e0;border-radius:6px;margin:0 0 8px;background:#fff}
</style></head><body><header>${title}</header><main>${body}</main></body></html>`;
  const by = { authorKind: 'agent' as const, participantId: designer.id, runId: run.id };
  app.mockups.create({ documentId: artifact.id, screen: 'question-list', title: 'Question list', ...by, html: page('Practice · Data modelling',
    `<p class="muted">12 questions · about 15 minutes</p><div class="card"><ul>
     <li><span>1. Normal forms</span><button class="btn secondary" data-screen="question">Start</button></li>
     <li><span>2. Keys and indexes</span><span class="muted">Not started</span></li><li><span>3. Versioning</span><span class="muted">Not started</span></li></ul></div>
     <button class="btn" data-screen="question">Start practice</button>`) });
  app.mockups.create({ documentId: artifact.id, screen: 'question', title: 'Question', ...by, html: page('Question 1 of 12',
    `<div class="card"><p><strong>Which normal form removes transitive dependencies?</strong></p><fieldset style="border:0;padding:0">
     <legend class="muted">Choose one</legend><label><input type="radio" name="a"> First normal form</label><label><input type="radio" name="a"> Second normal form</label>
     <label><input type="radio" name="a" checked> Third normal form</label></fieldset></div>
     <button class="btn secondary" data-screen="question-list">Back to the list</button> <button class="btn" data-screen="results">Submit answer</button>`) });
  app.mockups.create({ documentId: artifact.id, screen: 'results', title: 'Results', ...by, html: page('Results',
    `<div class="card"><p class="ok">10 of 12 correct</p><p class="muted">Scored with rubric v3 at submission.</p></div>
     <div class="card"><ul><li><span>4. Composite keys</span><span class="bad">Incorrect</span></li><li><span>9. Soft deletes</span><span class="bad">Incorrect</span></li></ul></div>
     <button class="btn" data-screen="question-list">Practice again</button>`) });
  const leaf = new Roadmap(app.db).tree(projectId).flatMap(function all(n): ReturnType<Roadmap['tree']> { return [n, ...n.children.flatMap(all)]; })
    .find(n => !n.children.length && n.status !== 'done' && n.status !== 'dropped');
  seedDesignActivity({ projectId, groupId: g.id, discussionId: d.id, designerId: designer.id, runId: run.id, documentId: artifact.id, replyAt: reply.createdAt,
    itemId: leaf?.id, page });
  app.mockups.create({ documentId: artifact.id, screen: 'settings', title: 'Practice settings', ...by, html: page('Practice settings',
    `<div class="card"><label><input type="checkbox" checked> Show the correct answer after each question</label>
     <label><input type="checkbox"> Time limit per question</label></div><button class="btn" data-screen="question-list">Save</button>`) });
  // The owner approved the design with its mockups; the designer then refined the question screen (changed since approved).
  app.artifacts.approveVersion(app.artifacts.head(artifact.id).id);
  app.mockups.update({ documentId: artifact.id, screen: 'question', summary: 'Larger answer targets and a progress bar', authorKind: 'agent', participantId: designer.id, html: page('Question 1 of 12',
    `<div role="progressbar" aria-valuenow="1" aria-valuemin="0" aria-valuemax="12" style="height:6px;background:#e6e9ee;border-radius:3px;margin:0 0 16px"><div style="width:8%;height:6px;background:#2457c5;border-radius:3px"></div></div>
     <div class="card"><p><strong>Which normal form removes transitive dependencies?</strong></p><fieldset style="border:0;padding:0">
     <legend class="muted">Choose one</legend><label><input type="radio" name="a"> First normal form</label><label><input type="radio" name="a"> Second normal form</label>
     <label><input type="radio" name="a" checked> Third normal form</label></fieldset></div>
     <button class="btn secondary" data-screen="question-list">Back to the list</button> <button class="btn" data-screen="results">Submit answer</button>`) });
  // UI items on the roadmap: leaves still planned/specified get "has a UI" (they now pass through Design).
  const rm = new Roadmap(app.db);
  const owner: Actor = { kind: 'owner' };
  const leaves: { id: string; status: string }[] = [];
  const walk = (ns: ReturnType<Roadmap['tree']>) => { for (const n of ns) { if (!n.children.length) leaves.push(n); walk(n.children); } };
  walk(rm.tree(projectId));
  for (const l of leaves.filter(x => x.status === 'specified' || x.status === 'planned').slice(0, 3)) rm.update(l.id, owner, { hasUi: true }, 'Has screens');
  // The Design stage's review state: a screen refined twice since approval, one never approved, the owner's draft notes,
  // and a specified UI step linked to this design (the Approve design… sheet offers to mark it Designed).
  for (const [n, summary] of [[2, 'Group the options under "During practice"'], [3, 'Time limit picker with presets']] as const) {
    app.mockups.update({ documentId: artifact.id, screen: 'settings', summary, authorKind: 'agent', participantId: designer.id, html: page('Practice settings',
      `<div class="card"><h2 style="font-size:16px;margin:0 0 8px">During practice</h2><label><input type="checkbox" checked> Show the correct answer after each question</label>
       <label><input type="checkbox"${n === 3 ? ' checked' : ''}> Time limit per question</label>${n === 3 ? '<p class="muted">Presets: 30 s · 60 s · 90 s</p>' : ''}</div>
       <button class="btn" data-screen="question-list">Save</button> <button class="btn secondary" data-screen="question-list">Cancel</button>`) });
  }
  app.mockups.create({ documentId: artifact.id, screen: 'review-answers', title: 'Review answers', ...by, summary: 'Walk through the wrong answers after Results', html: page('Review answers',
    `<div class="card"><p class="muted">Question 4 of 12 · Incorrect</p><p><strong>Which key uniquely identifies a row across versions?</strong></p>
     <p class="bad">Your answer: Surrogate key</p><p class="ok">Correct: Composite key (id, version)</p></div>
     <button class="btn secondary" data-screen="results">Back to results</button> <button class="btn">Next wrong answer</button>`) });
  app.mockupNotes.add({ documentId: artifact.id, screen: 'question', version: 2, device: 'mobile', text: 'The progress bar is hard to see at 6 px; make it 8 px and label it "1 of 12".' });
  app.mockupNotes.add({ documentId: artifact.id, screen: 'results', version: 1, device: 'desktop', text: 'On desktop, put the score and the wrong answers side by side.' });
  const ui = new Roadmap(app.db).items(projectId).filter(i => i.hasUi && i.status === 'specified');
  for (const i of ui.slice(0, 2)) rm.addLink(i.id, owner, { type: 'design', ref: artifact.id }, 'Covered by the practice screens');
}

/**
 * Dev-only: the Activity of the designer's seeded reply, recorded through the real recorder with the real tools'
 * describe() (and Claude Code's built-in table), so the panel shows exactly what a live run would store: reasoning,
 * Claude's own Read/Grep, document and mockup tools with their outcome links, a roadmap link, and one failed call.
 * The tools' side effects that the labels point at (the edit's v2, the link) are made here with the run's id.
 */
function seedDesignActivity(o: { projectId: string; groupId: string; discussionId: string; designerId: string; runId: string; documentId: string;
  replyAt: string; itemId?: string; page: (title: string, body: string) => string }) {
  const ctx: ToolCtx = { projectId: o.projectId, groupId: o.groupId, discussionId: o.discussionId, participantId: o.designerId, runId: o.runId, runKind: 'reply' };
  const rm = new Roadmap(app.db);
  const tools = new Map([...buildTools({ store: app.store, artifacts: app.artifacts, kb: app.kb }), ...roadmapTools({ roadmap: rm, artifacts: app.artifacts, kb: app.kb, store: app.store }),
    ...designTools({ store: app.store, artifacts: app.artifacts, mockups: app.mockups })].map(t => [t.spec.name, t]));
  const repoDir = '/Users/owner/code/learning-platform';
  const describe = (call: ToolCall, outcome?: ToolOutcome): ToolLabel =>
    tools.get(call.name)?.describe(call.arguments as Record<string, unknown>, ctx, outcome) ?? describeClaudeTool(call, { repoDir }) ?? fallbackLabel(call.name);
  const rec = new ActivityRecorder({ store: app.engine.activity, runId: o.runId, emit: () => {}, describe });
  const spec = app.artifacts.list(o.projectId).find(a => a.kind === 'spec');
  let n = 0;
  const call = (name: string, args: Record<string, unknown>, output: string, isError = false) => {
    const id = `seed_${++n}`;
    rec.toolCall({ id, name, arguments: args });
    rec.toolResult({ callId: id, output, isError });
  };
  rec.reasoning('The owner wants the practice flow: list → question → results. I should start from the approved spec, not the draft, and check what the current web app already has for questions so the screens match the components we have.\n\nThe spec\'s Scoring section is silent on showing correct answers; I\'ll ask rather than guess.');
  if (spec) call('read_document', { document_id: spec.id, which: 'approved' }, `"${spec.title}" [${spec.id}] v2 (approved, current)\n…`);
  call('Grep', { pattern: 'QuestionCard', path: `${repoDir}/web/src` }, 'web/src/practice/QuestionCard.tsx:12: export function QuestionCard');
  call('Read', { file_path: `${repoDir}/web/src/practice/QuestionCard.tsx`, offset: 1, limit: 80 }, '1\timport { useState } from \'react\';\n…');
  call('create_document', { title: 'Practice session design', kind: 'design', markdown: designDoc() }, `Created design document [${o.documentId}] "Practice session design" v1 (draft).`);
  for (const [screen, title] of [['question-list', 'Question list'], ['question', 'Question'], ['results', 'Results']]) {
    call('mockup_create', { screen, title, html: o.page(title, '<div class="card">…</div>'.repeat(40)) }, `Created screen "${screen}" v1 on "Practice session design".`);
  }
  call('mockup_create', { screen: 'Review Answers', title: 'Review answers', html: o.page('Review', '') }, 'screen must be a slug: lowercase letters, digits and dashes.', true);
  rec.reasoning('Three screens exist now. The design document\'s Screens table should name the spec section each screen serves, so reviewers can trace them.');
  const head = app.artifacts.head(o.documentId);
  const sec = findSection(head.content, 'Screens');
  if (sec) {
    const v = app.artifacts.agentEdit({ artifactId: o.documentId, sectionPath: sec.path, baseHash: sec.hash, participantId: o.designerId, runId: o.runId,
      summary: 'Each screen names the spec section it serves', newText: `${sec.text.trimEnd()}\n\nEvery screen links back to the spec section it serves.\n` });
    call('edit_document', { document_id: o.documentId, section: sec.path, base_hash: sec.hash, new_markdown: sec.text, summary: 'Each screen names the spec section it serves' },
      `Saved "Practice session design" as draft v${v.number}. In the chat, summarise what changed; do not paste the document.`);
  }
  if (o.itemId) {
    const args = { item_id: o.itemId, type: 'design', ref: o.documentId, section: 'Screens', reason: 'The practice screens cover this step' };
    try { rm.addLink(o.itemId, { kind: 'model', participantId: o.designerId, discussionId: o.discussionId, runId: o.runId }, { type: 'design', ref: o.documentId, section: 'Screens' }, args.reason); } catch { /* seed only */ }
    call('roadmap_link', args, `Linked design to [${o.itemId}].`);
  }
  rec.close();
  // Spread the entries over the 40 seconds before the reply, so rows show realistic durations.
  const end = Date.parse(o.replyAt);
  const rows = app.engine.activity.list(o.runId);
  const offsets = [0, 4.2, 6.1, 6.4, 7.9, 8.2, 9.1, 9.3, 15.8, 16.1, 21.4, 21.9, 27.0, 27.3, 28.1, 28.4, 30.2, 30.6, 31.0, 34.8, 35.3, 37.9, 38.4];
  rows.forEach((r, i) => app.db.prepare('UPDATE run_activity SET created_at=? WHERE run_id=? AND seq=?')
    .run(new Date(end - 40_000 + (offsets[i] ?? 39) * 1000).toISOString(), o.runId, r.seq));
}

/** Dev-only seed text (a function so the top-level seeding above can use it). */
function designDoc() {
  return `# Practice session design

## Flows
1. **Start practice:** Question list → *Start practice* → Question 1.
2. **Answer:** choose an option → *Submit answer* → next question; after the last one → Results.
3. **Leave and resume:** *Back to the list* keeps answers; the list shows progress per question.

## Screens
| Screen | Purpose | Spec |
|---|---|---|
| Question list | Choose where to start; see progress | §Goals |
| Question | Answer one question | §Data model › Questions |
| Results | Score and the items to revisit | §Scoring |

## Components and states
- **Answer option:** default, hover, focus (3px ring), selected, disabled (after submit).
- **Primary button:** default, hover, focus, disabled, loading ("Submitting…").
- **Empty state:** "No questions in this set yet."

## Accessibility
- WCAG 2.2 AA: text contrast ≥ 4.5:1, focus visible on every control, options are a radio group with a legend.
- Targets are at least 44px high; the whole label is clickable.

## Responsive
- Mobile 390px: one column, sticky submit bar. Tablet 834px and desktop 1280px: centred 720px column.
`;
}

console.log(`Assembly Line (fake providers) → ${app.url}\nData: ${dataDir}`);

/** Dev-only: two weeks of finished runs with token counts (and OpenRouter costs) so the usage dashboard has history. */
function seedUsageHistory(discussionId: string, groupId: string) {
  const people = app.store.participants(groupId);
  const research = app.store.createGroup({ projectId: app.store.group(groupId)!.projectId, name: 'Research', defaultMode: 'manual' });
  const orP = app.store.addParticipant({ groupId: research.id, name: 'Scout', provider: 'openrouter', model: 'openai/gpt-test', effort: 'low',
    roleTitle: 'Researcher', icon: 'researcher', color: '#7D4F84' });
  const orD = app.store.createDiscussion({ groupId: research.id, topic: 'Market scan' });
  const plan: [string, string, string, string, number, number, number | null][] = [];
  for (let day = 13; day >= 0; day--) {
    const k = (day * 7919) % 11;   // deterministic variation
    plan.push([discussionId, people[1].id, 'claude-cli', 'claude-opus-5-5', 30_000 + k * 9_000, 2_500 + k * 400, null]);
    if (day % 2 === 0) plan.push([discussionId, people[0].id, 'chatgpt', 'gpt-6.1-sol', 12_000 + k * 3_000, 1_800 + k * 250, null]);
    if (day % 3 === 0) plan.push([orD.id, orP.id, 'openrouter', 'openai/gpt-test', 4_000 + k * 700, 600 + k * 90, 0.0125 + k * 0.0031]);
    for (const [d, pid, provider, model, input, output, cost] of plan.splice(0)) {
      const run = app.store.createRun({ discussionId: d, participantId: pid, triggerMessageId: 'seed', rootId: 'seed', automatic: day % 4 === 0,
        epoch: 0, provider: provider as never, model, effort: provider === 'openrouter' ? 'low' : 'high', status: 'done' });
      app.store.updateRun(run.id, { modelReported: model, endedAt: new Date().toISOString(),
        usage: { inputTokens: input, outputTokens: output, cachedInputTokens: Math.round(input * 0.6), ...(cost != null ? { costUsd: cost } : {}) } });
      const at = new Date(Date.now() - day * 86_400_000 - (k + 1) * 600_000).toISOString();
      app.db.prepare('UPDATE runs SET created_at=?, ended_at=? WHERE id=?').run(at, at, run.id);
    }
  }
}
/** Dev-only: discussion runs in the second project (AL_DEV_SEED=two), so per-project shares have two sides. */
function seedBillingRuns(discussionId: string, groupId: string) {
  const people = app.store.participants(groupId);
  for (let day = 12; day >= 0; day -= 2) {
    const k = (day * 4271) % 7;
    for (const [pid, provider, model, input, output, reasoning] of [
      [people[1].id, 'claude-cli', 'claude-opus-5-5', 18_000 + k * 5_000, 1_900 + k * 300, null],
      [people[0].id, 'chatgpt', 'gpt-6.1-sol', 9_000 + k * 2_000, 1_400 + k * 200, 300 + k * 60],
    ] as const) {
      const run = app.store.createRun({ discussionId, participantId: pid, triggerMessageId: 'seed', rootId: 'seed', automatic: false,
        epoch: 0, provider: provider as never, model, effort: 'high', status: 'done' });
      app.store.updateRun(run.id, { modelReported: model, endedAt: new Date().toISOString(),
        usage: { inputTokens: input, outputTokens: output, cachedInputTokens: Math.round(input * 0.5), ...(reasoning != null ? { reasoningTokens: reasoning } : {}) } });
      const at = new Date(Date.now() - day * 86_400_000 - (k + 2) * 900_000).toISOString();
      app.db.prepare('UPDATE runs SET created_at=?, ended_at=? WHERE id=?').run(at, at, run.id);
    }
  }
}

/**
 * Dev-only: two weeks of Work usage rows (CTO, Claude workers incl. a helper model that reports no cached input, Codex
 * reviewers with reasoning counts, OpenRouter reviews with cost), written directly with the shapes WorkUsage records.
 */
function seedWorkUsageHistory(projectId: string, scale: number) {
  const ins = app.db.prepare(`INSERT INTO work_usage (project_id, root_id, provider, model, role, input, cached, output, reasoning, cost_usd, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  const s = (n: number) => Math.round(n * scale);
  for (let day = 13; day >= 0; day--) {
    const k = (day * 6151) % 9;
    const at = (h: number) => new Date(Date.now() - day * 86_400_000 - h * 3_600_000).toISOString();
    ins.run(projectId, 'seed', 'claude-cli', 'claude-opus-5-5', 'cto', s(60_000 + k * 8_000), s(48_000 + k * 6_000), s(3_000 + k * 300), null, null, at(1));
    if (day % 2 === 0) {
      ins.run(projectId, 'seed', 'claude-cli', 'claude-sonnet-5-5', 'worker', s(240_000 + k * 30_000), s(200_000 + k * 25_000), s(14_000 + k * 1_500), null, null, at(2));
      ins.run(projectId, 'seed', 'claude-cli', 'claude-haiku-5-5', 'worker', s(9_000 + k * 800), null, s(600 + k * 50), null, null, at(2));
      ins.run(projectId, 'seed', 'chatgpt', 'gpt-6.1-sol', 'reviewer', s(70_000 + k * 9_000), s(20_000 + k * 2_000), s(4_000 + k * 400), s(1_500 + k * 120), null, at(3));
    }
    if (day % 4 === 1) ins.run(projectId, null, 'openrouter', 'openai/gpt-test', 'reviewer', s(30_000 + k * 3_000), null, s(1_800 + k * 150), null, 0.04 * scale + k * 0.004, at(4));
  }
}

/** Dev-only: give a seeded step what the Ready gate needs (acceptance criteria and a link to the approved spec). */
function prepareSeeded(rm: Roadmap, itemId: string, specId: string) {
  const i = rm.item(itemId)!;
  if (!i.acceptance.length) rm.update(itemId, { kind: 'owner' }, { acceptance: ['Works as described in the spec'] }, 'Seeded');
  if (!i.links.some(l => l.type === 'spec')) rm.addLink(itemId, { kind: 'owner' }, { type: 'spec', ref: specId, version: 1 }, 'Seeded');
}

/**
 * Dev-only: a realistic roadmap for the first project — a finished phase, one in progress and one not started, with
 * acceptance criteria, a spec link and a dependency. Everything up to the first model edits is marked seen; the last few
 * changes by GPT and Claude stay unseen so "Changes since you last looked" has content.
 */
function seedRoadmap(projectId: string, groupId: string, discussionId: string) {
  const rm = new Roadmap(app.db);
  const [gptP, claudeP] = app.store.participants(groupId);
  const owner: Actor = { kind: 'owner' };
  const model = (p: { id: string }): Actor => ({ kind: 'model', participantId: p.id, discussionId, runId: 'seed' });
  const spec = app.artifacts.list(projectId).find(a => a.title === 'Assessment engine spec')
    ?? app.artifacts.create({ projectId, groupId, discussionId: null, title: 'Assessment engine spec', authorKind: 'owner', content: SPEC }).artifact;
  // The spec is approved, so seeded steps can pass the Ready gate (docs/ORCHESTRATOR.md §2.6).
  if (!app.artifacts.get(spec.id)!.approvedVersionId) app.artifacts.approveVersion(app.artifacts.head(spec.id).id);
  type Node = { t: string; s?: Status; sum?: string; acc?: string[]; kids?: Node[] };
  const ids = new Map<string, string>();
  const LEVELS: Level[] = ['phase', 'feature', 'subfeature', 'step'];
  const add = (n: Node, depth: number, parentId: string | null, by: Actor) => {
    const item = rm.add(projectId, by, { level: LEVELS[depth], parentId, title: n.t, summary: n.sum, acceptance: n.acc, reason: 'Initial plan' });
    ids.set(n.t, item.id);
    for (const k of n.kids ?? []) add(k, depth + 1, item.id, by);
    if (n.s && n.s !== 'planned' && !n.kids?.length) {
      if (n.s !== 'dropped') prepareSeeded(rm, item.id, spec.id);
      rm.setStatus(item.id, owner, n.s, 'Seeded');
    }
  };
  const plan: Node[] = [
    { t: 'Foundations', kids: [
      { t: 'Question bank', kids: [
        { t: 'Versioning', kids: [{ t: 'Immutable question versions', s: 'done' }, { t: 'Soft delete for questions', s: 'done' }] },
        { t: 'Authoring', kids: [{ t: 'Markdown editor with preview', s: 'done' }, { t: 'Bulk import from CSV', s: 'dropped' }] },
      ] },
      { t: 'Accounts', kids: [{ t: 'Sign-in', kids: [{ t: 'Email magic links', s: 'done' }, { t: 'SSO for teams', s: 'in_review' }] }] },
    ] },
    { t: 'Assessment engine', kids: [
      { t: 'Attempts', kids: [
        { t: 'Recording', kids: [
          { t: 'Append-only attempt log', s: 'ready', sum: 'Every submission is written once; corrections are new rows.',
            acc: ['No UPDATE or DELETE on attempt rows', 'Each attempt references a QuestionVersion'] },
          { t: 'Pin rubric version on each score', s: 'ready', acc: ['Score rows carry rubric_version_id'] },
        ] },
        { t: 'Scoring', kids: [
          { t: 'Score at submission', sum: 'Compute and store the score synchronously when an attempt is submitted.',
            acc: ['Score stored with the attempt', 'p95 submit latency under 300 ms'] },
          { t: 'Partial credit for multi-select' },
        ] },
      ] },
      { t: 'Feedback', kids: [{ t: 'Explanations', kids: [{ t: 'Show worked solution after submit' }] }] },
    ] },
    { t: 'Adaptive learning', kids: [
      { t: 'Difficulty model', kids: [{ t: 'Calibration', kids: [{ t: 'Item response model v1' }] }] },
      { t: 'Study plans' },
    ] },
  ];
  for (const n of plan) add(n, 0, null, n.t === 'Adaptive learning' ? model(gptP) : owner);
  const id = (t: string) => ids.get(t)!;
  rm.update(id('Pin rubric version on each score'), owner, { dependsOn: [id('Append-only attempt log')] });
  rm.addLink(id('Append-only attempt log'), owner, { type: 'spec', ref: spec.id, section: 'Data model', version: 1 });
  seedWork(projectId, rm, id);
  rm.markSeen(projectId, rm.lastSeq(projectId));
  // Unseen: what the participants did in the last discussion.
  rm.addLink(id('Score at submission'), model(gptP), { type: 'spec', ref: spec.id, section: 'Scoring', version: 1 }, 'Spec section agreed');
  rm.setStatus(id('Score at submission'), model(gptP), 'specified', 'Acceptance criteria and spec section are in place');
  rm.update(id('Partial credit for multi-select'), model(claudeP), { summary: 'Open question: proportional credit or all-or-nothing per option.' },
    'Captured the open question from the review');
  rm.add(projectId, model(claudeP), { level: 'step', parentId: id('Scoring'), title: 'Re-score job when a rubric changes',
    summary: 'Batch job that writes new score rows; originals are kept.', reason: 'Needed so rubric edits stay explainable' });
}

const stop = async () => { await app.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

// ------------------------------------------------------------------ Work: tickets, an org chart and the CTO's memory (dev only)

function minutes(n: number) { return n * 60_000; }
type Ev = { type: 'al' | 'codex' | 'claude'; subtype?: string; payload: Record<string, unknown> };
/**
 * Records one root agent's events through the real reducer, then spreads their timestamps over `spanMin` minutes ending
 * `endMinAgo` minutes ago and rebuilds the nodes, so ages and durations look like a real run.
 */
function seedAgent(spec: Omit<RootSpec, 'id' | 'cwd'> & { cwd?: string }, events: Ev[], spanMin: number, endMinAgo = 0): string {
  const id = newId('ag_');
  app.agents.begin({ ...spec, id, cwd: spec.cwd ?? spec.worktreePath ?? path.join(dataDir, 'orchestrator', 'cto', spec.projectId, 'workspace') });
  for (const e of events) {
    if (e.type === 'claude') app.agents.ingestClaude(id, spec.projectId, e.payload);
    else app.agents.ingest(id, spec.projectId, e.type, e.subtype ?? null, e.payload);
  }
  const rows = app.db.prepare('SELECT seq FROM agent_events WHERE root_id=? ORDER BY seq').all(id) as { seq: number }[];
  const end = Date.now() - minutes(endMinAgo);
  rows.forEach((r, i) => {
    const at = new Date(end - minutes(spanMin) + (rows.length > 1 ? (minutes(spanMin) * i) / (rows.length - 1) : 0)).toISOString();
    app.db.prepare('UPDATE agent_events SET received_at=? WHERE seq=?').run(at, r.seq);
  });
  app.agents.rebuild(id);
  app.db.prepare('UPDATE agent_nodes SET created_at=started_at WHERE root_id=?').run(id);
  // Work usage rows were recorded live from these events; give them the events' (backdated) times.
  app.db.prepare('UPDATE work_usage SET created_at = (SELECT received_at FROM agent_events e WHERE e.seq = work_usage.event_seq) WHERE root_id = ?').run(id);
  return id;
}
function cl(payload: Record<string, unknown>): Ev { return { type: 'claude', payload }; }
function sysEv(subtype: string, o: Record<string, unknown> = {}): Ev { return cl({ type: 'system', subtype, session_id: 's', ...o }); }
function say(text: string, model: string, tool?: { name: string; input: Record<string, unknown> }, extra: Record<string, unknown> = {}): Ev {
  return cl({ type: 'assistant', parent_tool_use_id: null, ...extra, message: { model, content: [...(text ? [{ type: 'text', text }] : []), ...(tool ? [{ type: 'tool_use', id: newId('tu_'), ...tool }] : [])] } });
}
function toolResult(content: string, isError = false): Ev { return cl({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content, is_error: isError }] } }); }
function result(text: string, input: number, output: number, cacheRead: number, isError = false): Ev {
  return cl({ type: 'result', subtype: isError ? 'error_during_execution' : 'success', is_error: isError, num_turns: 12, result: text,
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: Math.round(input / 8) } });
}
function cxEv(subtype: string, payload: Record<string, unknown>): Ev { return { type: 'codex', subtype, payload }; }
function alEv(subtype: string, payload: Record<string, unknown> = {}): Ev { return { type: 'al', subtype, payload }; }
/** A recorded review (the procedure's own record), so reviewer nodes carry their verdict in the org chart. */
function seedReview(ticketId: string, nodeId: string, reviewer: 'gpt' | 'claude', model: string, output: number, status: 'approved' | 'changes', findings: string[], role: string | null = null) {
  const verdict = { verdict: status === 'approved' ? 'approve' : 'request_changes', flag_for_owner: false,
    findings: findings.map(f => ({ file: f.split(' ')[0], severity: 'major', summary: f })) };
  const at = new Date().toISOString();
  app.db.prepare(`INSERT INTO ticket_reviews (id, ticket_id, attempt, output, commit_sha, round, reviewer, model, node_id, status, verdict, created_at, ended_at, role)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(newId('rv_'), ticketId, 1, output, 'seed', 'seed', reviewer, model, nodeId, status, JSON.stringify(verdict), at, at, role);
}

function reviewerEvents(thread: string, verdict: string, tokens: number): Ev[] {
  return [
    cxEv('thread/started', { thread: { id: thread, model: 'gpt-6.1-sol', reasoningEffort: 'high', cliVersion: '0.80.0' } }),
    cxEv('turn/started', { threadId: thread }),
    cxEv('item/started', { threadId: thread, item: { type: 'commandExecution', command: 'git diff --stat main...HEAD' } }),
    cxEv('item/completed', { threadId: thread, item: { type: 'commandExecution', command: 'git diff --stat main...HEAD', exitCode: 0 } }),
    cxEv('item/started', { threadId: thread, item: { type: 'commandExecution', command: 'npm test -- attempts' } }),
    cxEv('item/completed', { threadId: thread, item: { type: 'commandExecution', command: 'npm test -- attempts', exitCode: 0 } }),
    cxEv('item/completed', { threadId: thread, item: { type: 'agentMessage', text: verdict } }),
    cxEv('thread/tokenUsage/updated', { threadId: thread, tokenUsage: { total: { inputTokens: Math.round(tokens * 0.8), outputTokens: Math.round(tokens * 0.05), cachedInputTokens: Math.round(tokens * 0.15), totalTokens: tokens } } }),
    cxEv('turn/completed', { threadId: thread, turn: { status: 'completed' } }),
  ];
}

/** Four tickets in different phases, the agents that worked on them, and the CTO's memory. Work mode is on for this project. */
function seedWork(projectId: string, rm: Roadmap, id: (t: string) => string) {
  // Seeded history must not drive the live procedure (checks, reviewers); seedMerging restores the controller afterwards.
  quietTickets = app.tickets.effectListeners.splice(0);
  // The seeded tickets have no repository: the live QA hook (which runs before a worker starts) is off for this seed;
  // the QA lane is seeded explicitly below.
  app.orchSettings.update(projectId, { specialists: { qa: { enabled: false } } }, { openrouterReady: false });
  const owner: Actor = { kind: 'owner' };
  const t = app.tickets;
  const wt = (ticket: string, n: number) => ({ worktreePath: path.join(dataDir, 'worktrees', `${ticket}-${n}`), branch: `al/${ticket}-${n}` });
  const spec = app.artifacts.list(projectId).find(a => a.title === 'Assessment engine spec')!;
  for (const item of ['Show worked solution after submit', 'Item response model v1']) {
    prepareSeeded(rm, id(item), spec.id);
    rm.setStatus(id(item), owner, 'ready', 'Ready for the CTO');
  }

  // CTO: two earlier processes (each exits when idle long enough or on restart).
  for (const [ago, text] of [[190, 'Cut tickets for the four Ready steps and started workers on three of them.'], [35, 'Sent output 1 of *Append-only attempt log* back with the reviewer\'s findings.']] as const) {
    seedAgent({ projectId, kind: 'cto', harness: 'claude_code', name: 'CTO', role: 'cto', modelRequested: 'claude-opus-5-5', effortRequested: 'high', taskLabel: 'CTO' }, [
      sysEv('init', { model: 'claude-opus-5-5', claude_code_version: '2.1.400' }),
      say('Reading the roadmap and open tickets.', 'claude-opus-5-5', { name: 'mcp__app__roadmap_get', input: {} }),
      toolResult('- [rm_…] phase: Assessment engine — in progress · 0/6 done …'),
      say(text, 'claude-opus-5-5', { name: 'mcp__app__status_post', input: { text } }),
      result(text, 38_000, 2_900, 112_000),
      alEv('exit', { code: 0, signal: null }),
    ], 6, ago);
  }

  // A — Append-only attempt log: output 1 needed changes; the worker is on output 2.
  const a = t.create(projectId, id('Append-only attempt log'));
  t.setInstructions(a.id, '1. Route every write to `attempt` through `AttemptRepository.append`.\n2. Remove UPDATE/DELETE paths (submit handler, import job, admin fix-up script).\n3. Add a migration test that asserts no UPDATE privilege on `attempt`.');
  for (const e of [{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_passed' },
    { type: 'review_changes', findings: ['scripts/fix-attempt.ts still updates attempt rows in place', 'No test covers the import job'] }] as const) t.apply(a.id, e as never, 'seed');
  const aw = wt(a.id, 1);
  const a1 = seedAgent({ projectId, kind: 'worker', harness: 'claude_code', name: 'Worker', role: 'worker', modelRequested: 'claude-sonnet-5-5', effortRequested: 'medium',
    taskLabel: 'Append-only attempt log', ticketId: a.id, ticketAttempt: 1, ...aw }, [
    sysEv('init', { model: 'claude-sonnet-5-5', claude_code_version: '2.1.400' }),
    sysEv('session_state_changed', { state: 'running' }),
    say('Reading the attempt write paths first.', 'claude-sonnet-5-5', { name: 'Grep', input: { pattern: 'INSERT INTO attempt|UPDATE attempt' } }),
    toolResult('server/attempts/store.ts:41: INSERT INTO attempt …\nscripts/fix-attempt.ts:12: UPDATE attempt SET score …'),
    sysEv('task_started', { task_id: 'explore-1', tool_use_id: 'tu_explore_1', subagent_type: 'Explore', description: 'Find every write to the attempt table', task_type: 'local_agent', model: 'claude-haiku-5-5' }),
    cl({ type: 'assistant', agent_id: 'explore-1', parent_tool_use_id: 'tu_explore_1', message: { model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'g1', name: 'Grep', input: { pattern: 'attempt' } }] } }),
    sysEv('task_progress', { task_id: 'explore-1', usage: { total_tokens: 18_400, tool_uses: 6, duration_ms: 41_000 }, last_tool_name: 'Grep' }),
    sysEv('task_notification', { task_id: 'explore-1', status: 'completed', summary: 'Three writers: the submit handler, the CSV import job and the admin fix-up script.', usage: { total_tokens: 21_650, tool_uses: 7, duration_ms: 52_000 } }),
    say('Three writers. Routing all of them through an append-only repository.', 'claude-sonnet-5-5', { name: 'Edit', input: { file_path: 'server/attempts/repository.ts' } }),
    result('Output 1: AttemptRepository.append replaces direct writes in the submit handler and import job. Tests: attempts.test.ts (12 passing).', 41_000, 6_200, 120_000),
    sysEv('session_state_changed', { state: 'running' }),
    say('Addressing the review: the admin fix-up script still updated rows in place.', 'claude-sonnet-5-5', { name: 'Edit', input: { file_path: 'scripts/fix-attempt.ts' } }),
    sysEv('task_started', { task_id: 'tests-2', tool_use_id: 'tu_tests_2', subagent_type: 'general-purpose', description: 'Write a test for the import job using the repository', task_type: 'local_agent', model: 'claude-sonnet-5-5' }),
    sysEv('task_progress', { task_id: 'tests-2', usage: { total_tokens: 9_100, tool_uses: 3 }, last_tool_name: 'Write' }),
  ], 26, 0);
  t.recordAttempt(a.id, 1, { workerNodeId: a1, ...aw, baseSha: '3f9c2e1' });
  const ra1 = seedAgent({ projectId, kind: 'reviewer', harness: 'codex', name: 'Reviewer', role: 'reviewer', modelRequested: 'gpt-6.1-sol', effortRequested: 'high',
    taskLabel: 'Review output 1 · Append-only attempt log', ticketId: a.id, ticketAttempt: 1, ticketOutput: 1, sessionId: 'thr_review_a1', ...aw }, [
    ...reviewerEvents('thr_review_a1', '**Requires changes.**\n- `scripts/fix-attempt.ts` still runs `UPDATE attempt` — route it through the repository.\n- The CSV import job has no test.', 84_200),
    alEv('exit', { code: 0, signal: null }),
  ], 4, 12);
  seedReview(a.id, ra1, 'gpt', 'gpt-6.1-sol', 1, 'changes', ['scripts/fix-attempt.ts still updates attempt rows in place', 'No test covers the import job']);

  // B — Pin rubric version on each score: Ready, but no ticket — it depends on *Append-only attempt log*, which is not
  // Done yet (tickets honour dependencies; Plan shows it as Ready and blocked).

  // C — Show worked solution after submit: approved, waiting to merge.
  const c = t.create(projectId, id('Show worked solution after submit'));
  t.setInstructions(c.id, 'Render the stored worked solution under the result screen once an attempt is submitted. No solution before submission.');
  for (const e of [{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_passed' }, { type: 'review_approved' }] as const) t.apply(c.id, e as never, 'seed');
  const cw = wt(c.id, 1);
  const c1 = seedAgent({ projectId, kind: 'worker', harness: 'claude_code', name: 'Worker', role: 'worker', modelRequested: 'claude-sonnet-5-5', effortRequested: 'medium',
    taskLabel: 'Show worked solution after submit', ticketId: c.id, ticketAttempt: 1, ...cw }, [
    sysEv('init', { model: 'claude-sonnet-5-5', claude_code_version: '2.1.400' }),
    say('Adding the solution panel to the result screen.', 'claude-sonnet-5-5', { name: 'Edit', input: { file_path: 'web/src/result/Solution.tsx' } }),
    say('', 'claude-sonnet-5-5', { name: 'Bash', input: { command: 'npm test -- result' } }),
    toolResult('✓ result.test.ts (9 tests)'),
    result('Output 1: worked solution shown after submission only; 9 tests passing.', 22_000, 3_100, 64_000),
    // The app closes an idle worker after its turn: shown as Done, not Stopped.
    alEv('stop_requested', { by: 'app' }),
    alEv('exit', { code: 0, signal: null }),
  ], 18, 70);
  t.recordAttempt(c.id, 1, { workerNodeId: c1, ...cw, baseSha: '3f9c2e1' });
  const rc1 = seedAgent({ projectId, kind: 'reviewer', harness: 'codex', name: 'Reviewer', role: 'reviewer', modelRequested: 'gpt-6.1-sol', effortRequested: 'high',
    taskLabel: 'Review output 1 · Show worked solution after submit', ticketId: c.id, ticketAttempt: 1, ticketOutput: 1, sessionId: 'thr_review_c1', ...cw }, [
    ...reviewerEvents('thr_review_c1', '**Approve.** Solution is gated on submission; tests cover both states.', 51_800),
    // The app closes a reviewer after its turn: Done (stoppedBy 'app' + a completed Codex turn), not Stopped.
    alEv('stop_requested', { by: 'app' }), alEv('exit', { code: 0, signal: null }),
  ], 5, 52);
  seedReview(c.id, rc1, 'gpt', 'gpt-6.1-sol', 1, 'approved', []);
  // The designer reviews UI tickets by rule (S3): an explicit role on the reviewer.
  const dc1 = seedAgent({ projectId, kind: 'reviewer', harness: 'claude_code', name: 'Reviewer', role: 'designer', modelRequested: 'claude-opus-5-5', effortRequested: 'high',
    taskLabel: 'Design review of output 1 · Show worked solution after submit', ticketId: c.id, ticketAttempt: 1, ticketOutput: 1, ...cw }, [
    sysEv('init', { model: 'claude-opus-5-5', claude_code_version: '2.1.400' }),
    say('Checking the result screen against the approved mockup.', 'claude-opus-5-5', { name: 'Read', input: { file_path: 'web/src/result/Solution.tsx' } }),
    result('Matches the approved result mockup; focus order and contrast hold.', 18_000, 1_400, 52_000),
    alEv('stop_requested', { by: 'app' }),
    alEv('exit', { code: 0, signal: null }),
  ], 4, 50);
  seedReview(c.id, dc1, 'claude', 'claude-opus-5-5', 1, 'approved', [], 'designer');

  // Specialists on C (chart v2 lanes): QA wrote failing tests first (red check ✓, 3/3 criteria); GPT reviewers are closed
  // by the app after their turn (stoppedBy 'app' → Done).
  const qc = seedAgent({ projectId, kind: 'worker', harness: 'claude_code', name: 'QA', role: 'qa', modelRequested: 'claude-sonnet-5-5', effortRequested: 'medium',
    taskLabel: 'QA · Show worked solution after submit', ticketId: c.id, ticketAttempt: 1, ...cw }, [
    sysEv('init', { model: 'claude-sonnet-5-5', claude_code_version: '2.1.400' }),
    say('Writing acceptance tests from the criteria first.', 'claude-sonnet-5-5', { name: 'Write', input: { file_path: 'test/result.test.ts' } }),
    result('3 tests, one per criterion; all fail on the base as required.', 9_000, 1_100, 21_000),
    alEv('stop_requested', { by: 'app' }), alEv('exit', { code: 0, signal: null }),
  ], 6, 95);
  app.db.prepare('INSERT INTO qa_runs (id, ticket_id, project_id, status, node_id, test_files, report, created_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?)').run(
    newId('qa_'), c.id, projectId, 'red', qc, JSON.stringify(['test/result.test.ts']),
    JSON.stringify({ tests: [{ file: 'test/result.test.ts', name: 'shows the solution after submit', criterion: 1 }, { file: 'test/result.test.ts', name: 'hides it before submit', criterion: 2 }],
      criteriaCovered: [1, 2], notCovered: [], alreadySatisfied: [] }), new Date(Date.now() - minutes(95)).toISOString(), new Date(Date.now() - minutes(89)).toISOString());
  // A security reviewer by rule (S4) on A's output 1: a high finding flags it for the owner.
  const sa1 = seedAgent({ projectId, kind: 'reviewer', harness: 'codex', name: 'Reviewer', role: 'security', modelRequested: 'gpt-6.1-sol', effortRequested: 'high',
    taskLabel: 'Security review of output 1 · Append-only attempt log', ticketId: a.id, ticketAttempt: 1, ticketOutput: 1, sessionId: 'thr_sec_a1', ...aw }, [
    ...reviewerEvents('thr_sec_a1', '{"verdict":"request_changes"}', 22_000), alEv('stop_requested', { by: 'app' }), alEv('exit', { code: 0, signal: null }),
  ], 3, 11);
  app.db.prepare(`INSERT INTO ticket_reviews (id, ticket_id, attempt, output, commit_sha, round, reviewer, model, node_id, status, verdict, created_at, ended_at, role)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(newId('rv_'), a.id, 1, 1, 'seed', 'seed', 'gpt', 'gpt-6.1-sol', sa1, 'changes',
    JSON.stringify({ verdict: 'request_changes', flag_for_owner: true, flag_reason: 'High: the fix-up script runs with the admin DB role',
      findings: [{ file: 'scripts/fix-attempt.ts', line: 12, severity: 'high', category: 'auth', summary: 'Runs UPDATE with the admin role; use the app role' }] }),
    new Date().toISOString(), new Date().toISOString(), 'security');

  // D — Item response model v1: attempt 1 failed; attempt 2 waits for the owner's library choice.
  const d = t.create(projectId, id('Item response model v1'));
  t.setInstructions(d.id, 'Fit a 2-parameter IRT model nightly from attempts; expose `difficulty(question_version_id)`.');
  for (const e of [{ type: 'start' }, { type: 'worker_failed', reason: 'Tests failed three times: calibration diverges on sparse items' }, { type: 'cto_revised' }] as const) t.apply(d.id, e as never, 'seed');
  const d1w = wt(d.id, 1);
  const d1 = seedAgent({ projectId, kind: 'worker', harness: 'claude_code', name: 'Worker', role: 'worker', modelRequested: 'claude-sonnet-5-5', effortRequested: 'high',
    taskLabel: 'Item response model v1', ticketId: d.id, ticketAttempt: 1, ...d1w }, [
    sysEv('init', { model: 'claude-sonnet-5-5', claude_code_version: '2.1.400' }),
    say('Implementing a 2PL fit with gradient descent.', 'claude-sonnet-5-5', { name: 'Write', input: { file_path: 'server/irt/fit.ts' } }),
    say('', 'claude-sonnet-5-5', { name: 'Bash', input: { command: 'npm test -- irt' } }),
    toolResult('✗ irt.test.ts › calibration converges on sparse items (NaN after 40 iterations)', true),
    result('Tests failed three times: calibration diverges on sparse items.', 64_000, 9_800, 150_000, true),
    alEv('exit', { code: 1, signal: null, stderrTail: 'Error: 3 tests failed in irt.test.ts' }),
  ], 40, 95);
  t.recordAttempt(d.id, 1, { workerNodeId: d1, ...d1w, baseSha: '3f9c2e1' });
  const d2w = wt(d.id, 2);
  const d2 = seedAgent({ projectId, kind: 'worker', harness: 'claude_code', name: 'Worker', role: 'worker', modelRequested: 'claude-opus-5-5', effortRequested: 'high',
    taskLabel: 'Item response model v1 (attempt 2)', ticketId: d.id, ticketAttempt: 2, ...d2w }, [
    sysEv('init', { model: 'claude-opus-5-5', claude_code_version: '2.1.400' }),
    sysEv('session_state_changed', { state: 'running' }),
    say('A maintained library would avoid the divergence. Checking which dependency is allowed before adding one.', 'claude-opus-5-5', { name: 'Read', input: { file_path: 'package.json' } }),
    sysEv('session_state_changed', { state: 'requires_action', reason: 'Which IRT library may I add: irt-js (MIT) or a hand-rolled 2PL model?' }),
  ], 9, 3);
  t.recordAttempt(d.id, 2, { workerNodeId: d2, ...d2w, baseSha: '7a1d004' });

  // E — Attempt export: merged (the Done section; folded by default).
  const exportStep = rm.add(projectId, owner, { level: 'step', parentId: id('Recording'), title: 'Attempt export for analytics',
    acceptance: ['Exports every attempt as CSV'], reason: 'Seeded for the org chart' });
  prepareSeeded(rm, exportStep.id, spec.id);
  rm.markReadyWithoutApproval(exportStep.id, 'Seeded for the org chart');
  const e = t.create(projectId, exportStep.id);
  for (const ev of [{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_passed' }, { type: 'review_approved' },
    { type: 'merged', mergeCommit: 'a1b2c3d4e5f6', checksPassed: true, by: 'owner' }] as const) t.apply(e.id, ev as never, 'seed');
  const ew = wt(e.id, 1);
  const e1 = seedAgent({ projectId, kind: 'worker', harness: 'claude_code', name: 'Worker', role: 'worker', modelRequested: 'claude-sonnet-5-5', effortRequested: 'low',
    taskLabel: 'Attempt export for analytics', ticketId: e.id, ticketAttempt: 1, ...ew }, [
    sysEv('init', { model: 'claude-sonnet-5-5', claude_code_version: '2.1.400' }),
    say('Adding the CSV export.', 'claude-sonnet-5-5', { name: 'Edit', input: { file_path: 'server/attempts/export.ts' } }),
    result('Output 1: attempts export as CSV.', 12_000, 1_700, 38_000),
    alEv('stop_requested', { by: 'app' }), alEv('exit', { code: 0, signal: null }),
  ], 9, 300);
  t.recordAttempt(e.id, 1, { workerNodeId: e1, ...ew, baseSha: '1c0ffee' });
  const re1 = seedAgent({ projectId, kind: 'reviewer', harness: 'codex', name: 'Reviewer', role: 'reviewer', modelRequested: 'gpt-6.1-sol', effortRequested: 'high',
    taskLabel: 'Review output 1 · Attempt export for analytics', ticketId: e.id, ticketAttempt: 1, ticketOutput: 1, sessionId: 'thr_review_e1', ...ew }, [
    ...reviewerEvents('thr_review_e1', '**Approve.**', 30_000), alEv('exit', { code: 0, signal: null }),
  ], 3, 290);
  seedReview(e.id, re1, 'gpt', 'gpt-6.1-sol', 1, 'approved', []);

  // A docs ticket from the technical writer (S4) after E merged: the Writer lane.
  const docs = t.createDocs(projectId, [{ ticketId: e.id, mergeCommit: 'a1b2c3d4e5f6' }], 'Docs: attempt export');
  t.apply(docs.id, { type: 'start' } as never, 'seed');
  const dw = wt(docs.id, 1);
  const w1 = seedAgent({ projectId, kind: 'worker', harness: 'claude_code', name: 'Writer', role: 'writer', modelRequested: 'claude-sonnet-5-5', effortRequested: 'low',
    taskLabel: 'Docs: attempt export', ticketId: docs.id, ticketAttempt: 1, ...dw }, [
    sysEv('init', { model: 'claude-sonnet-5-5', claude_code_version: '2.1.400' }),
    sysEv('session_state_changed', { state: 'running' }),
    say('Documenting the CSV export in docs/analytics.md, citing a1b2c3d.', 'claude-sonnet-5-5', { name: 'Edit', input: { file_path: 'docs/analytics.md' } }),
  ], 2, 0);
  t.recordAttempt(docs.id, 1, { workerNodeId: w1, ...dw, baseSha: 'a1b2c3d' });

  // The CTO's memory.
  const m = app.ctoMemory;
  m.patchState(projectId, { sessionId: 'dev-cto-session', generation: 2, compactions: 1 });
  m.addMessage(projectId, 'app', 'Started a fresh CTO session (#2) with a new brief.');
  m.addMessage(projectId, 'owner', 'What is the plan for the assessment engine this week?');
  m.addMessage(projectId, 'cto', 'Attempts first: the append-only log is the foundation for scoring and re-scoring. I cut four tickets from the Ready steps; three have workers. *Pin rubric version* waits for the attempt log because both change the score writer.');
  m.post(projectId, 'Cut 4 tickets from Ready roadmap items. Started workers on *Append-only attempt log*, *Show worked solution after submit* and *Item response model v1*.', null, []);
  m.post(projectId, 'Attempt 1 of *Item response model v1* failed: calibration diverges on sparse items. Attempt 2 runs on Opus at high effort and should use a maintained library; asked you which one is allowed.', null, []);
  m.post(projectId, 'Reviewer (GPT) requested changes on output 1 of *Append-only attempt log*: the admin fix-up script still updates rows. Sent the findings back to the worker.', null, []);
  // Spread the seeded chat over the afternoon so it reads in order (they were all written in the same millisecond).
  const order: [string, number][] = [['Started a fresh CTO session', 200], ['What is the plan', 185], ['Attempts first', 184], ['Cut 4 tickets', 180],
    ['Attempt 1 of', 92], ['Reviewer (GPT) requested', 34]];
  for (const [prefix, ago] of order) {
    const at = new Date(Date.now() - minutes(ago)).toISOString();
    app.db.prepare("UPDATE cto_messages SET created_at=? WHERE project_id=? AND text LIKE ?").run(at, projectId, `${prefix}%`);
    app.db.prepare("UPDATE cto_status_posts SET created_at=? WHERE project_id=? AND text LIKE ?").run(at, projectId, `${prefix}%`);
  }
  m.recordDecision(projectId, { text: 'Attempts are append-only; corrections are new rows.', rationale: 'Historical results must stay explainable for 12 months.', decidedBy: 'owner', pinned: true });
  m.recordDecision(projectId, { text: 'Claude workers are reviewed by GPT through Codex.', rationale: 'A different model reviews every change (owner policy).', decidedBy: 'cto' });
  const first = m.recordDecision(projectId, { text: 'Run the rubric backfill in one transaction.', rationale: 'Simplest to reason about.', decidedBy: 'cto' });
  m.recordDecision(projectId, { text: 'Backfill rubric_version_id in batches of 10,000.', rationale: 'One transaction over 40M attempts would lock the table for minutes.', decidedBy: 'cto', supersedes: first.id });
  m.writeNote(projectId, 'conventions', '- Tests live next to the code (`*.test.ts`).\n- Migrations are forward-only; every one has a test.\n- Workers commit with the ticket id in the subject.', 'cto');
  m.writeNote(projectId, 'risks', 'Score writer is touched by two tickets (attempt log, rubric pin) — keep them sequential.', 'cto');
  m.ask(projectId, { text: '*Item response model v1* needs an IRT implementation. Which may the worker use?', options: ['irt-js (MIT, 40 kB)', 'Hand-roll a 2PL model (no dependency)', 'Pause this ticket until the assessment engine ships'], blocksTickets: [d.id] });
  // The seeded agents queued wake-ups for the CTO; they are part of the seeded history, not news.
  app.db.prepare("UPDATE cto_events SET delivered_at=?, turn_id='seed' WHERE project_id=? AND delivered_at IS NULL").run(new Date().toISOString(), projectId);
  app.store.setWorkMode(projectId, true);
}

/** Dev-only: a worker and then a GPT reviewer on the next open ticket, one event every ~0.8 s. Returns the ticket title. */
function animateWork(projectId: string): string | undefined {
  const t = app.tickets.list(projectId).find(x => x.state.phase === 'open');
  if (!t) return undefined;
  const w = { worktreePath: path.join(dataDir, 'worktrees', `${t.id}-1`), branch: `al/${t.id}-1` };
  quietApply(t.id, { type: 'start' });
  const worker = newId('ag_');
  app.agents.begin({ id: worker, projectId, kind: 'worker', harness: 'claude_code', name: 'Worker', role: 'worker', modelRequested: 'claude-sonnet-5-5',
    effortRequested: 'medium', taskLabel: t.title, ticketId: t.id, cwd: w.worktreePath, ...w });
  app.tickets.recordAttempt(t.id, 1, { workerNodeId: worker, ...w, baseSha: '9e0b7c2' });
  const reviewer = newId('ag_');
  const steps: (() => void)[] = [
    () => app.agents.ingestClaude(worker, projectId, { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5', claude_code_version: '2.1.400' }),
    () => app.agents.ingestClaude(worker, projectId, { type: 'system', subtype: 'session_state_changed', state: 'running' }),
    () => app.agents.ingestClaude(worker, projectId, { type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Reading the score writer.' }, { type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: 'server/scoring/write.ts' } }] } }),
    () => app.agents.ingestClaude(worker, projectId, { type: 'system', subtype: 'task_started', task_id: 'mig', tool_use_id: 'tu_mig', subagent_type: 'general-purpose', description: 'Draft the migration and its test', task_type: 'local_agent', model: 'claude-haiku-5-5' }),
    () => app.agents.ingestClaude(worker, projectId, { type: 'system', subtype: 'task_progress', task_id: 'mig', usage: { total_tokens: 6_400, tool_uses: 2 }, last_tool_name: 'Write' }),
    () => app.agents.ingestClaude(worker, projectId, { type: 'system', subtype: 'task_progress', task_id: 'mig', usage: { total_tokens: 14_900, tool_uses: 5 }, last_tool_name: 'Bash' }),
    () => app.agents.ingestClaude(worker, projectId, { type: 'system', subtype: 'task_notification', task_id: 'mig', status: 'completed', summary: 'Migration 0042 adds rubric_version_id with a batched backfill; test passes.', usage: { total_tokens: 17_200, tool_uses: 6, duration_ms: 4_000 } }),
    () => app.agents.ingestClaude(worker, projectId, { type: 'assistant', parent_tool_use_id: null, message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: 'e1', name: 'Edit', input: { file_path: 'server/scoring/write.ts' } }] } }),
    () => app.agents.ingestClaude(worker, projectId, { type: 'result', subtype: 'success', is_error: false, num_turns: 9, result: 'Output 1: scores carry rubric_version_id; migration 0042 with batched backfill; 14 tests passing.',
      usage: { input_tokens: 28_000, output_tokens: 4_100, cache_read_input_tokens: 70_000, cache_creation_input_tokens: 3_000 } }),
    () => { quietApply(t.id, { type: 'output_ready' }); quietApply(t.id, { type: 'checks_passed' }); },
    () => app.agents.begin({ id: reviewer, projectId, kind: 'reviewer', harness: 'codex', name: 'Reviewer', role: 'reviewer', modelRequested: 'gpt-6.1-sol',
      effortRequested: 'high', taskLabel: `Review output 1 · ${t.title}`, ticketId: t.id, sessionId: `thr_${reviewer}`, cwd: w.worktreePath, ...w }),
    ...reviewerEvents(`thr_${reviewer}`, '**Approve.** Backfill is batched and the writer always sets the rubric version.', 47_300)
      .map(e => () => { app.agents.ingest(reviewer, projectId, 'codex', e.subtype!, e.payload); }),
    () => {
      app.agents.ingest(reviewer, projectId, 'al', 'exit', { code: 0, signal: null });
      quietApply(t.id, { type: 'review_approved' });
      // A real output in the dev repository, so the merge card has commits, files and a real merge behind it.
      void seedOutput(projectId, t.id, { 'migrations/0042_rubric_version.sql': 'ALTER TABLE score ADD COLUMN rubric_version_id TEXT NOT NULL DEFAULT \'\';\n',
        'server/scoring/write.ts': 'export const write = () => {};\n' }, [{ reviewer: 'gpt', model: 'gpt-6.1-sol' }, { reviewer: 'claude', model: 'claude-opus-5-5' }])
        .then(() => app.controller['mergeReadiness'](t.id)).catch(e => console.error('simulate work:', (e as Error).message));
    },
    () => app.agents.ingest(worker, projectId, 'al', 'exit', { code: 0, signal: null }),
  ];
  steps.forEach((fn, i) => setTimeout(() => { try { fn(); } catch (e) { console.error('simulate work:', (e as Error).message); } }, 800 * (i + 1)));
  return t.title;
}

// ------------------------------------------------------------------ merging (dev only; docs/ORCHESTRATOR.md §8 O4)


/**
 * A real output for an attempt: a worktree from the project's base branch in the app's clone, the files committed by
 * the app, and the recorded check and reviews (as the procedure would have written them).
 */
async function seedOutput(projectId: string, ticketId: string, files: Record<string, string>, reviews: { reviewer: 'gpt' | 'claude'; model: string; findings?: unknown[]; flag?: string }[]) {
  const base = (await app.controller.base(projectId))!;
  const wt = await app.worktrees.create({ repoPath: base.clonePath, projectId, ticketId, attempt: 1, baseRef: base.tip });
  for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(wt.path, f)), { recursive: true }); fs.writeFileSync(path.join(wt.path, f), c); }
  const sha = await app.worktrees.commitOutput({ path: wt.path, gitDir: wt.gitDir! }, `Assembly Line: ticket ${ticketId}, attempt 1, output 1`);
  app.tickets.recordAttempt(ticketId, 1, { worktreePath: wt.path, branch: wt.branch, baseSha: wt.baseSha, gitDir: wt.gitDir, harness: 'claude_code', model: 'claude-sonnet-5-5', effort: 'medium' });
  const now = new Date().toISOString();
  app.db.prepare('INSERT INTO ticket_outputs (id, ticket_id, attempt, output, commit_sha, worker_node_id, report, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .run(newId('to_'), ticketId, 1, 1, sha, null, null, now);
  app.db.prepare('INSERT INTO ticket_checks (id, ticket_id, attempt, output, commit_sha, status, results, created_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .run(newId('tc_'), ticketId, 1, 1, sha, 'passed', JSON.stringify([{ command: 'npm test', exitCode: 0, timedOut: false, tail: '✓ 214 tests passed (12.4s)' }]), now, now);
  const round = newId('rd_');
  for (const r of reviews) {
    const verdict = { verdict: 'approve', findings: r.findings ?? [], flag_for_owner: !!r.flag, flag_reason: r.flag ?? null };
    app.db.prepare('INSERT INTO ticket_reviews (id, ticket_id, attempt, output, commit_sha, round, reviewer, model, effort, status, verdict, created_at, ended_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(newId('rv_'), ticketId, 1, 1, sha, round, r.reviewer, r.model, 'high', 'approved', JSON.stringify(verdict), now, now);
  }
  return sha;
}

/** The dev repository's result screen before and after "Show worked solution after submit" (a real modified file in Changes). */
// (Functions, not consts: seeding runs at startup, before module-level consts further down are initialised.)
function resultTsx(withSolution: boolean) {
  return [
    `import { Score } from './Score';`, ...(withSolution ? [`import { Solution } from './Solution';`] : []), '',
    'export function Result({ attempt }: { attempt: Attempt }) {', '  return (', '    <section className="result">',
    '      <Score value={attempt.score} />', '      <p>{attempt.feedback}</p>',
    ...(withSolution ? ['      {attempt.submitted && <Solution text={attempt.question.solution} />}'] : []),
    '    </section>', '  );', '}', '',
  ].join('\n');
}

/** A dev repository connected to the project; one change merged by the CTO; one that waits for the owner (protected path). */
async function seedMerging(projectId: string) {
  const gitIn = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
  app.store.setWorkMode(projectId, false);
  try {
    const src = fs.mkdtempSync(path.join(os.tmpdir(), 'al-dev-repo-')); // the app refuses repositories inside its data directory
    fs.mkdirSync(path.join(src, 'web/src/result'), { recursive: true });
    fs.writeFileSync(path.join(src, 'README.md'), '# Learning Platform\n');
    fs.writeFileSync(path.join(src, 'web/src/result/Result.tsx'), resultTsx(false));
    gitIn(src, 'init', '-q', '-b', 'main'); gitIn(src, 'config', 'user.email', 'dev@local'); gitIn(src, 'config', 'user.name', 'Dev');
    gitIn(src, 'add', '.'); gitIn(src, 'commit', '-qm', 'Initial commit');
    const { repo, done } = app.repos.connect(projectId, { localPath: src, name: 'learning-platform' });
    await done;
    await app.cto.updateSettings(projectId, { repoId: repo.id });
    app.orchSettings.update(projectId, {
      reviewers: [{ kind: 'gpt', model: 'gpt-6.1-sol', effort: 'high' }, { kind: 'claude', model: 'claude-opus-5-5', effort: 'high' }],
      mergePolicy: 'cto_merges_eligible', checkCommands: ['npm test'],
      // The seeded tickets jump straight to later phases, so QA (which runs before a worker starts) is off for this seed.
      specialists: { qa: { enabled: false } },
    }, { openrouterReady: false });

    const rm = app.roadmap;
    const owner: Actor = { kind: 'owner' };
    const c = app.tickets.list(projectId).find(x => x.title === 'Show worked solution after submit')!;
    const sibling = rm.item(c.roadmapItemId)!;
    // C — approved, but it touches a migration: waits for the owner. Its attempt starts before E merges, so main moves
    // ahead of C's base afterwards: Build › Changes (three-dot against the merge base) must not show E's file as deleted.
    await seedOutput(projectId, c.id, {
      'web/src/result/Result.tsx': resultTsx(true),
      'web/src/result/Solution.tsx': 'import { Markdown } from \'../ui/Markdown\';\n\nexport function Solution({ text }: { text: string }) {\n  return <Markdown text={text} />;\n}\n',
      'web/src/result/result.test.ts': 'test("solution only after submit", () => {});\n',
      'migrations/0041_solution_visible.sql': 'ALTER TABLE attempt ADD COLUMN solution_shown_at TEXT;\n',
    }, [
      { reviewer: 'gpt', model: 'gpt-6.1-sol', findings: [
        { file: 'web/src/result/Solution.tsx', line: 1, severity: 'minor', summary: 'Lazy-load the solution markdown; it is only needed after submit.' },
        { file: 'web/src/result/Result.tsx', line: 9, severity: 'major', summary: 'The solution renders before the attempt is stored; gate it on the saved attempt, not on the click.' },
      ] },
      { reviewer: 'claude', model: 'claude-opus-5-5' },
    ]);

    // E — merged by the CTO (eligible: every reviewer approved, checks passed, no protected path).
    const item = rm.add(projectId, owner, { parentId: sibling.parentId, level: sibling.level, title: 'Explain wrong answers', acceptance: ['Each wrong option shows why it is wrong'] });
    prepareSeeded(rm, item.id, app.artifacts.list(projectId).find(a => a.title === 'Assessment engine spec')!.id);
    rm.setStatus(item.id, owner, 'ready', 'Ready for the CTO');
    const e = app.tickets.create(projectId, item.id);
    for (const ev of [{ type: 'start' }, { type: 'output_ready' }, { type: 'checks_passed' }, { type: 'review_approved' }] as const) app.tickets.apply(e.id, ev as never, 'seed');
    await seedOutput(projectId, e.id, { 'web/src/result/Explanation.tsx': 'export function Explanation() { return null; }\n' },
      [{ reviewer: 'gpt', model: 'gpt-6.1-sol' }, { reviewer: 'claude', model: 'claude-opus-5-5' }]);
    await app.controller['mergeReadiness'](e.id);
    const merged = await app.merger.ctoMerge(projectId, e.id);
    if (!merged.ok) console.error('seed merge:', merged);
    await app.controller['mergeReadiness'](c.id);
  } finally {
    app.tickets.effectListeners.push(...quietTickets);
    // What the seed told the CTO is part of the seeded history, not news.
    app.db.prepare("UPDATE cto_events SET delivered_at=?, turn_id='seed' WHERE project_id=? AND delivered_at IS NULL").run(new Date().toISOString(), projectId);
    app.store.setWorkMode(projectId, true);
  }
}

/** Applies seeded/simulated ticket events without the live procedure (no checks or reviewers start). */
function quietApply(ticketId: string, ev: Parameters<typeof app.tickets.apply>[1]) {
  const saved = app.tickets.effectListeners.splice(0);
  try { app.tickets.apply(ticketId, ev, 'sim'); } finally { app.tickets.effectListeners.push(...saved); }
}
