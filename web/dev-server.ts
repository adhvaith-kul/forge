// Offline UI playground: the real server with scripted fake providers posing as ChatGPT and Claude.
// No network calls, no subscription usage. Data lives in a throwaway temp directory.
//   npm run build:web && npm run dev:fake   →  open the printed URL
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../server/app.ts';
import { FakeProvider, type FakeReply } from '../server/providers/fake.ts';
import { findSection } from '../server/core/artifacts.ts';
import type { TurnRequest } from '../server/providers/types.ts';
import { FakeOpenRouter, DEFAULT_KEY_DATA } from '../test/fixtures/fake-openrouter.ts';
import { OpenRouterAccount } from '../server/providers/openrouter/account.ts';
import { OpenRouterAdapter } from '../server/providers/openrouter/adapter.ts';
import { FileStore } from '../server/secrets/store.ts';
import { claudeLimitsFromEvents, codexLimitsFromResult } from '../server/usage/limits.ts';
import { Roadmap, type Actor, type Level, type Status } from '../server/core/roadmap.ts';

const dataDir = process.env.AL_DATA_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'al-dev-'));
const port = Number(process.env.AL_PORT ?? 4318);
let app: Awaited<ReturnType<typeof createApp>>;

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
const devSwitch = (req: TurnRequest): FakeReply | undefined => {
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
  // Dev-only: '[simulate roadmap]' makes the participant plan work through the roadmap tools (live roadmap updates + chip).
  if (t.lastIndexOf('[simulate roadmap]') > t.lastIndexOf('<message ')) return roadmapReply(req);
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

app = await createApp({
  config: { dataDir, port },
  providers: [chatgptFake, new FakeProvider(scripted(claude), 'claude-cli'), new OpenRouterAdapter({ account: orAccount, baseUrl: fakeOr.apiBase })],
  openrouter: orAccount,
});

// Dev-only plan limits (the real app reads these from Claude Code and Codex). AL_DEV_USAGE sets Claude's 5-hour percentage
// (default 41) and AL_DEV_USAGE_GPT ChatGPT's (default 12); re-sent every 30 s so "updated … ago" stays live.
const devLimits = () => {
  const now = Date.now();
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const pct = Number(process.env.AL_DEV_USAGE ?? 41);
  app.usage.accept('claude', claudeLimitsFromEvents([{ usage_report: { rate_limits: {
    limits: [
      { kind: 'session', percent: pct, resets_at: iso(2 * 3600_000 + 14 * 60_000), scope: null, severity: pct >= 95 ? 'warning' : 'normal' },
      { kind: 'weekly_all', percent: 13, resets_at: iso(2 * 86_400_000 + 5 * 3600_000), scope: null, severity: 'normal' },
      { kind: 'weekly_scoped', percent: 0, resets_at: iso(2 * 86_400_000 + 5 * 3600_000), scope: { model: { display_name: 'Fable' } }, severity: 'normal' },
    ],
    extra_usage: { is_enabled: false },
  } } }]));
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
  app.store.addParticipant({ groupId: group.id, name: 'GPT', provider: 'chatgpt', model: 'fake-large', effort: 'high', roleTitle: 'Product Manager', color: '#2F7478' });
  app.store.addParticipant({ groupId: group.id, name: 'Claude', provider: 'claude-cli', model: 'fake-large', effort: 'high', roleTitle: 'Technical Lead', color: '#A24D37' });
  const firstDisc = app.store.createDiscussion({ groupId: group.id, topic: 'Assessment engine' });
  seedUsageHistory(firstDisc.id, group.id);
  // Dev-only (AL_DEV_SEED=two): a second, separate project with its own group, document, knowledge and a turn waiting
  // for approval (so the switcher shows it as working). Exercises project isolation in screenshots.
  if (process.env.AL_DEV_SEED === 'two') {
    app.artifacts.create({ projectId: project.id, groupId: group.id, title: 'Assessment engine spec', authorKind: 'owner',
      content: '# Assessment engine\n\n## Goals\nAdaptive quizzes with immediate feedback.\n' });
    app.kb.create({ projectId: project.id, kind: 'decision', title: 'Questions are versioned', proposedBy: 'owner' });
    const billing = app.store.createProject({ name: 'Billing Platform', description: 'Usage-based billing for the API.',
      instructions: 'Invoices must be reproducible from raw usage events.' });
    const payments = app.store.createGroup({ projectId: billing.id, name: 'Payments', defaultMode: 'manual' });
    const pg = app.store.addParticipant({ groupId: payments.id, name: 'GPT', provider: 'chatgpt', model: 'fake-large', effort: 'high', roleTitle: 'Product Manager', color: '#2F7478' });
    app.store.addParticipant({ groupId: payments.id, name: 'Claude', provider: 'claude-cli', model: 'fake-large', effort: 'high', roleTitle: 'Technical Lead', color: '#A24D37' });
    const pd = app.store.createDiscussion({ groupId: payments.id, topic: 'Invoice generation' });
    app.artifacts.create({ projectId: billing.id, groupId: payments.id, discussionId: pd.id, title: 'Invoicing spec', authorKind: 'owner',
      content: '# Invoicing\n\n## Usage events\nEvents are immutable and idempotent by event id.\n' });
    app.kb.create({ projectId: billing.id, kind: 'constraint', title: 'Invoices must be reproducible', proposedBy: 'owner' });
    const { message } = app.store.appendMessage({ discussionId: pd.id, authorKind: 'owner', text: '@GPT Draft the invoice data model.', targets: [pg.id] });
    app.store.createRun({ discussionId: pd.id, participantId: pg.id, triggerMessageId: message.id, rootId: message.id, automatic: true,
      status: 'awaiting_approval', epoch: 0, provider: 'chatgpt', model: 'fake-large', effort: 'high' });
  }
  seedRoadmap(project.id, group.id, firstDisc.id);
}

console.log(`Assembly Line (fake providers) → ${app.url}\nData: ${dataDir}`);

/** Dev-only: two weeks of finished runs with token counts (and OpenRouter costs) so the usage dashboard has history. */
function seedUsageHistory(discussionId: string, groupId: string) {
  const people = app.store.participants(groupId);
  const research = app.store.createGroup({ projectId: app.store.group(groupId)!.projectId, name: 'Research', defaultMode: 'manual' });
  const orP = app.store.addParticipant({ groupId: research.id, name: 'Scout', provider: 'openrouter', model: 'openai/gpt-test', effort: 'low',
    roleTitle: 'Researcher', color: '#7D4F84' });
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
  type Node = { t: string; s?: Status; sum?: string; acc?: string[]; kids?: Node[] };
  const ids = new Map<string, string>();
  const LEVELS: Level[] = ['phase', 'feature', 'subfeature', 'step'];
  const add = (n: Node, depth: number, parentId: string | null, by: Actor) => {
    const item = rm.add(projectId, by, { level: LEVELS[depth], parentId, title: n.t, summary: n.sum, acceptance: n.acc, reason: 'Initial plan' });
    ids.set(n.t, item.id);
    for (const k of n.kids ?? []) add(k, depth + 1, item.id, by);
    if (n.s && n.s !== 'planned' && !n.kids?.length) rm.setStatus(item.id, owner, n.s, 'Seeded');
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
          { t: 'Append-only attempt log', s: 'in_progress', sum: 'Every submission is written once; corrections are new rows.',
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
