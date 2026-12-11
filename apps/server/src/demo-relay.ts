import type { ContextEngine } from '#context';
import { writeBlueprintToRepo } from '#git';
import type { BlueprintDoc, Project, TaskEventInput } from '#shared';
import type { Store } from '#store';
import { minutesAgo } from './demo-build.ts';
import { ensureRepo, type RepoRecipe } from './demo-repo.ts';

/**
 * RelayHooks: a deliberately tiny second demo project, the contrast to PulseMetrics. One initiative, one task blocked
 * on a failed check (an open `blocker` in the Inbox), and a Tier 2 (`managed_cli`) worker session that has already been
 * handed off once through a Compiled Handoff Brief. Backed by its own real git repo beside the PulseMetrics one.
 */
export const RELAY_REPO_DIRNAME = 'relayhooks';
export const RELAY_BRANCH = 'al/delivery-retries';
const BLUEPRINT_DIR = '.assembly-line';

const PACKAGE_JSON = `${JSON.stringify(
  {
    name: 'relayhooks',
    version: '0.1.0',
    private: true,
    description: 'A tiny self-hosted webhook relay: verifies signatures and retries failed deliveries.',
    type: 'module',
    engines: { node: '>=22.13' },
    scripts: { test: 'node --test' },
    license: 'MIT',
  },
  null,
  2,
)}\n`;

const README = `# RelayHooks

A tiny self-hosted webhook relay. It verifies each incoming signature, then delivers the event to your app and
retries when your app is down. No dependencies; \`npm test\` runs \`node --test\`.
`;

const VERIFY_JS = `import { createHmac, timingSafeEqual } from 'node:crypto';

const TOLERANCE_MS = 5 * 60_000;

/** True when \`header\` (\`t=<unix ms>,v1=<hex>\`) signs \`body\` with \`secret\` and is at most five minutes old. */
export function verifySignature({ body, header, secret, nowMs }) {
  const parts = Object.fromEntries(String(header).split(',').map((p) => p.split('=', 2)));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || Math.abs(nowMs - t) > TOLERANCE_MS || typeof parts.v1 !== 'string') return false;
  const expected = createHmac('sha256', secret).update(\`\${t}.\${body}\`).digest();
  const given = Buffer.from(parts.v1, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
`;

const VERIFY_TEST_JS = `import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { verifySignature } from '../src/verify-signature.js';

const secret = 'whsec_test_0123456789';
const sign = (t, body) => \`t=\${t},v1=\${createHmac('sha256', secret).update(\`\${t}.\${body}\`).digest('hex')}\`;

test('accepts a fresh, correctly signed body', () => {
  assert.equal(verifySignature({ body: '{}', header: sign(1_000, '{}'), secret, nowMs: 2_000 }), true);
});

test('rejects a tampered body and a stale timestamp', () => {
  assert.equal(verifySignature({ body: '{"x":1}', header: sign(1_000, '{}'), secret, nowMs: 2_000 }), false);
  assert.equal(verifySignature({ body: '{}', header: sign(1_000, '{}'), secret, nowMs: 1_000 + 6 * 60_000 }), false);
});
`;

/** The worker's attempt: doubling from 10 minutes, as the tech plan says, which cannot also fit in 24 hours. */
const RETRY_JS = `export const MAX_RETRIES = 8;
const FIRST_DELAY_MS = 10 * 60_000;

/** Milliseconds to wait before each retry of a failed delivery: doubling from ten minutes. */
export function retrySchedule() {
  return Array.from({ length: MAX_RETRIES }, (_, i) => FIRST_DELAY_MS * 2 ** i);
}
`;

const RETRY_TEST_JS = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_RETRIES, retrySchedule } from '../src/retry.js';

const HOUR = 3_600_000;

test('retries at most 8 times, never sooner than the last gap', () => {
  const delays = retrySchedule();
  assert.equal(delays.length, MAX_RETRIES);
  assert.ok(delays.every((d, i) => i === 0 || d >= delays[i - 1]));
});

test('gives up within 24 hours of the first failure', () => {
  const total = retrySchedule().reduce((a, b) => a + b, 0);
  assert.ok(total <= 24 * HOUR, \`retry window is \${(total / HOUR).toFixed(1)} h\`);
});
`;

/** What `npm test` printed on the branch: 4 cases, 1 failing. */
const FAILED_TEST_OUTPUT = [
  '> relayhooks@0.1.0 test',
  '> node --test',
  '',
  '✔ retries at most 8 times, never sooner than the last gap (0.6ms)',
  '✖ gives up within 24 hours of the first failure (0.9ms)',
  "  AssertionError [ERR_ASSERTION]: retry window is 42.5 h",
  '✔ accepts a fresh, correctly signed body (1.1ms)',
  '✔ rejects a tampered body and a stale timestamp (0.4ms)',
  'ℹ tests 4',
  'ℹ pass 3',
  'ℹ fail 1',
  'ℹ duration_ms 140',
].join('\n');

const RECIPE: RepoRecipe = {
  dirname: RELAY_REPO_DIRNAME,
  founder: { name: 'RelayHooks Founder', email: 'founder@relayhooks.example' },
  mainFiles: {
    'package.json': PACKAGE_JSON,
    'README.md': README,
    '.gitignore': 'node_modules/\n',
    'src/verify-signature.js': VERIFY_JS,
    'test/verify-signature.test.js': VERIFY_TEST_JS,
  },
  mainMessage: 'RelayHooks: signature verification, Assembly Line Blueprint',
  branch: RELAY_BRANCH,
  commits: [
    {
      files: { 'src/retry.js': RETRY_JS, 'test/retry.test.js': RETRY_TEST_JS },
      message: 'Retry schedule for failed deliveries\n\n- retry: up to 8 retries, doubling from 10 minutes',
      date: '2026-11-19T16:10:00Z',
    },
  ],
  requiredOnMain: ['.assembly-line/memory.md', '.assembly-line/tech/delivery-retries.md'],
};

/** Seeds RelayHooks into `repoPath` (a sibling of the PulseMetrics repo). */
export function seedRelayHooks(store: Store, context: ContextEngine, repoPath: string): Project {
  const project = store.createProject({
    name: 'RelayHooks',
    description: 'Tiny self-hosted webhook relay with signature checks and bounded retries',
    repoPath,
    icon: 'webhook',
    color: 'amber',
    settings: {
      blueprintDir: BLUEPRINT_DIR,
      defaultBranch: 'main',
      checkCommands: ['npm test'],
      autoMergePolicy: 'human_always',
      handoffThreshold: 0.65,
      roles: Object.fromEntries(
        ['pm', 'architect', 'designer', 'orchestrator', 'worker', 'reviewer'].map((role) => [role, { provider: 'fake', model: 'fake-studio-v2' }]),
      ),
    },
  });

  const memoryDoc = store.upsertBlueprintDoc({
    projectId: project.id,
    kind: 'memory',
    slug: 'memory',
    title: 'Project Memory & Conventions',
    content: [
      '# Project Memory & Conventions',
      '',
      '- **Verify first:** no handler sees a body whose signature has not passed `verifySignature`.',
      '- **Constant-time compares only** (`timingSafeEqual`) for signatures and secrets.',
      '- **Every retry loop has a hard bound**, in attempts and in time.',
      '- **No dependencies;** `npm test` runs `node --test`.',
    ].join('\n'),
    summary: 'Initial repo conventions',
    authorId: 'human:local',
    approve: true,
    repoFilePath: '.assembly-line/memory.md',
  });

  const initiative = store.createInitiative({
    projectId: project.id,
    title: 'Retry Failed Deliveries',
    intent: 'When my app is deploying, webhooks bounce and are lost. Retry them, but give up within a day so nothing piles up.',
    verificationOracle: '`npm test` asserts the retry schedule: at most 8 retries, all within 24 hours of the first failure.',
  });

  const techDoc = store.upsertBlueprintDoc({
    projectId: project.id,
    initiativeId: initiative.id,
    kind: 'tech',
    slug: 'delivery-retries',
    title: 'Delivery Retries',
    content: [
      '# Delivery Retries',
      '',
      '## Contract',
      '- A delivery fails on a network error, a 10 s timeout or any 5xx; a 4xx is final and never retried.',
      '- Up to 8 retries, doubling from 10 minutes.',
      '- Given up within 24 hours of the first failure, then listed under Failed with its last response.',
      '',
      '## Modules',
      '- `src/retry.js`: the schedule only (pure, no clock, no network).',
      '- `src/deliver.js` (next): one attempt, its outcome recorded in SQLite.',
    ].join('\n'),
    summary: 'Retry contract and module split',
    authorId: 'agent:architect',
    approve: true,
    repoFilePath: '.assembly-line/tech/delivery-retries.md',
  });

  const repo = ensureRepo(repoPath, RECIPE, (root) => {
    for (const doc of [memoryDoc, techDoc] satisfies BlueprintDoc[]) writeBlueprintToRepo(root, BLUEPRINT_DIR, doc);
  });
  const headSha = repo.shas[0]!;

  store.appendStudioMessage({
    projectId: project.id,
    initiativeId: initiative.id,
    authorId: 'human:local',
    authorKind: 'human',
    authorName: 'Founder',
    text: initiative.intent,
    meta: { phase: 'scope' },
  });
  store.appendStudioMessage({
    projectId: project.id,
    initiativeId: initiative.id,
    authorId: 'agent:architect',
    authorKind: 'agent',
    authorName: 'Architect',
    role: 'architect',
    provider: 'fake',
    model: 'gemini-3-pro (simulated)',
    text: "Retry on network errors, timeouts and 5xx only: a 4xx means your app rejected the event, and sending it again won't change that. The tech plan has the contract: up to 8 retries, doubling from 10 minutes, given up within 24 hours. The schedule stays a pure function in `src/retry.js`, so it can be tested without a clock or a network.",
    meta: { phase: 'architecture' },
  });
  store.appendStudioMessage({
    projectId: project.id,
    initiativeId: initiative.id,
    authorId: 'human:local',
    authorKind: 'human',
    authorName: 'Founder',
    text: 'Sounds right. Ship it.',
    meta: { phase: 'build' },
  });
  store.updateInitiative(initiative.id, { phase: 'build', status: 'approved' });

  const testLog = store.putVaultEntry({
    projectId: project.id,
    sourceTool: 'shell',
    label: 'npm test',
    summary: 'npm test: 3 passed, 1 failed (retry window 42.5 h)',
    rawContent: FAILED_TEST_OUTPUT,
  }).handle;
  const failedSummary = 'Failed (exit 1): ✖ gives up within 24 hours of the first failure: retry window is 42.5 h';

  const task = store.createTask({
    projectId: project.id,
    initiativeId: initiative.id,
    title: 'Exponential retry schedule for failed deliveries',
    description: 'Implement `retrySchedule()` in `src/retry.js` per the Delivery Retries tech plan.',
    track: 'feature',
    status: 'blocked',
    acceptanceCriteria: ['At most 8 retries', 'Every retry within 24 hours of the first failure', 'No gap shorter than the one before'],
    verificationOracle: 'npm test (node --test)',
  });
  store.updateTask(task.id, {
    branch: RELAY_BRANCH,
    headSha,
    baseSha: repo.baseSha,
    changedFiles: ['src/retry.js', 'test/retry.test.js'],
    retryCount: 1,
    blockedReason: 'Verification failed (npm test)',
    verifications: [
      { command: 'npm test', kind: 'shell', passed: false, exitCode: 1, summary: failedSummary, vaultHandle: testLog, durationMs: 140, ranAt: minutesAgo(52) },
    ],
  });

  const blocker = store.createInboxItem({
    projectId: project.id,
    kind: 'blocker',
    title: `Verification failed on "${task.title}"`,
    body: `- \`npm test\`: ${failedSummary}`,
    entityType: 'task',
    entityId: task.id,
    options: [
      { id: 'retry', label: 'Retry build with this feedback', consequence: 'Re-runs the worker on the same branch with what went wrong', recommended: true },
      { id: 'inspect', label: 'Pause and inspect manually', consequence: 'Keeps the worktree intact for local debugging' },
    ],
    requestedBy: 'system',
  });

  // The run that stopped: the worker saw the contradiction in the plan but had no say over it.
  const worker = { provider: 'codex-acp', model: 'gpt-6.2-sol (simulated)' } as const;
  const at = (ago: number, event: TaskEventInput) => store.taskEvents.append(task.id, 1, event, minutesAgo(ago));
  at(58, { kind: 'run_started', text: `Run 1 started (${worker.provider} · ${worker.model})`, data: { reason: 'run', inboxId: null, ...worker } });
  at(57, {
    kind: 'agent_text',
    text: 'Eight retries doubling from 10 minutes span 42.5 h, but the plan also asks for every retry within 24 h. I kept the plan’s schedule and let the test show the conflict.',
    data: {},
  });
  at(53, { kind: 'commit', text: `Commit ${headSha.slice(0, 7)} · 2 file(s)`, data: { sha: headSha, committed: true, files: 2 } });
  at(52, {
    kind: 'verification',
    level: 'error',
    text: `npm test: ${failedSummary}`,
    data: { command: 'npm test', checkKind: 'shell', passed: false, skipped: false, exitCode: 1, vaultHandle: testLog, durationMs: 140 },
  });
  at(52, { kind: 'failed', level: 'error', text: 'Verification failed (npm test)', data: { phase: 'verification' } });
  at(52, { kind: 'signoff', level: 'warn', text: blocker.title, data: { inboxId: blocker.id, itemKind: 'blocker' } });

  seedTier2Session(store, context, { projectId: project.id, taskId: task.id, techDoc, testLog, worker });

  store.recordObs({
    projectId: project.id,
    sessionId: null,
    kind: 'turn',
    provider: 'antigravity-acp',
    model: 'gemini-3-pro',
    inputTokens: 3_260,
    outputTokens: 410,
    cacheReadTokens: 1_900,
    cacheWriteTokens: 0,
    costUsd: 0,
    durationMs: 5_200,
    meta: { scope: 'studio_architect' },
  });
  return project;
}

/**
 * The blocked task's worker session as a Tier 2 (`managed_cli`) CLI agent: the CLI owns its window, so nothing in it
 * can be pinned out or pruned; the only lever is a fresh session from a Compiled Handoff Brief, which this one has had.
 */
function seedTier2Session(
  store: Store,
  context: ContextEngine,
  ids: { projectId: string; taskId: string; techDoc: BlueprintDoc; testLog: string; worker: { provider: 'codex-acp'; model: string } },
): void {
  const session = context.ensureSession({
    projectId: ids.projectId,
    agentRole: `worker:${ids.taskId}`,
    scopeType: 'task',
    scopeId: ids.taskId,
    provider: ids.worker.provider,
    model: ids.worker.model,
    tier: 'managed_cli',
    handoffThreshold: 0.65,
  });
  context.recordItem({
    sessionId: session.id,
    category: 'system',
    label: 'Worker policy',
    content: 'Work only inside the task worktree. Never weaken a test to make it pass; stop and say what conflicts instead.',
    pinned: true,
  });
  context.recordItem({ sessionId: session.id, category: 'blueprint', label: `Approved tech plan: ${ids.techDoc.title}`, content: ids.techDoc.content, pinned: true });
  context.recordItem({ sessionId: session.id, category: 'task', label: 'Task brief', content: 'Implement `retrySchedule()` in `src/retry.js` per the Delivery Retries tech plan.' });
  context.recordItem({ sessionId: session.id, category: 'tools', label: 'Wrote src/retry.js', content: RETRY_JS, filePath: 'src/retry.js' });
  context.recordItem({ sessionId: session.id, category: 'tools', label: 'Wrote test/retry.test.js', content: RETRY_TEST_JS, filePath: 'test/retry.test.js' });
  context.recordItem({
    sessionId: session.id,
    category: 'tools',
    label: 'npm test (failed, vaulted)',
    content: 'npm test: 3 passed, 1 failed. retry window is 42.5 h (budget 24 h).',
    vaultHandle: ids.testLog,
  });
  // "Compile, Don't Compact": the next epoch starts from a brief compiled from SQLite, not a summary of the chat.
  context.rotateHandoff(session.id);

  store.recordObs({
    projectId: ids.projectId,
    sessionId: session.id,
    kind: 'turn',
    provider: ids.worker.provider,
    model: 'gpt-6.2-sol',
    inputTokens: 11_800,
    outputTokens: 1_460,
    cacheReadTokens: 8_300,
    cacheWriteTokens: 0,
    costUsd: 0,
    durationMs: 6_900,
    meta: { scope: 'build_worker' },
  });
}
