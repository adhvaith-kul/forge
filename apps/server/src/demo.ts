import fs from 'node:fs';
import type { ContextEngine } from '#context';
import { writeBlueprintToRepo } from '#git';
import type { ArchitectureDraft, BlueprintDoc, DiffmapExcerpt, Project, RailUpdateMeta, ScopeBrief, TurnReceipt } from '#shared';
import { composeSpecMarkdown, renderScopeBrief } from '#studio';
import type { Store } from '#store';
import { DEMO_REVIEW_TIMES, demoTestOutput, seedBuildHistory } from './demo-build.ts';
import { RELAY_REPO_DIRNAME, seedRelayHooks } from './demo-relay.ts';
import { seedSideChat } from './demo-side-chat.ts';
import {
  BRANCH_FILES,
  DEMO_BRANCH,
  DEMO_BRANCH_TEST_COUNT,
  DEMO_PREVIEW,
  MAIN_FILES,
  ensureDemoRepo,
  lineCount,
  lineRange,
  lineSpan,
  resolveDemoRepoPath,
  siblingRepoPath,
} from './demo-repo.ts';

const BLUEPRINT_DIR = '.assembly-line';

/** Temp roots created for in-memory demo apps; removed on dispose, or at process exit as a backstop. */
const ephemeralRoots = new Set<string>();
let exitHookInstalled = false;
function removeEphemeralRoot(root: string): void {
  fs.rmSync(root, { recursive: true, force: true });
  ephemeralRoots.delete(root);
}
function trackEphemeralRoot(root: string): void {
  ephemeralRoots.add(root);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once('exit', () => {
      for (const r of ephemeralRoots) fs.rmSync(r, { recursive: true, force: true });
    });
  }
}

export interface DemoSeed {
  repoPath: string;
  /** Removes the demo repo when it was created in a temp dir (in-memory database); otherwise a no-op. */
  dispose: () => void;
}

/**
 * Seeds two solo-founder projects for `npm run dev:demo` (zero API/subscription spend), each backed by a real local
 * git repo so Approve & Merge performs a genuine `git merge`: PulseMetrics (the full tour, listed first) and the tiny
 * RelayHooks (a blocked task and a Tier 2 session; see `demo-relay.ts`). The repos live in `<db dir>/demo-repos/`, or
 * in one `os.tmpdir()` folder for `:memory:` databases. A seeded attachment is stored in the store's attachments
 * folder, which the app owns (and removes with an in-memory database).
 */
export function seedDemoData(store: Store, context: ContextEngine, opts: { dbPath: string }): DemoSeed {
  const { repoPath, ephemeralRoot } = resolveDemoRepoPath(opts.dbPath);
  if (ephemeralRoot) trackEphemeralRoot(ephemeralRoot);
  const dispose = () => {
    if (ephemeralRoot) removeEphemeralRoot(ephemeralRoot);
  };
  try {
    const pulse = seed(store, context, repoPath);
    const relay = seedRelayHooks(store, context, siblingRepoPath(repoPath, RELAY_REPO_DIRNAME));
    // Projects are listed newest first: RelayHooks is dated a day earlier so the demo opens on PulseMetrics.
    const earlier = new Date(Date.parse(pulse.createdAt) - 86_400_000).toISOString();
    store.db.prepare('UPDATE projects SET created_at = ?, updated_at = ? WHERE id = ?').run(earlier, earlier, relay.id);
  } catch (err) {
    dispose();
    throw err;
  }
  return { repoPath, dispose };
}

function seed(store: Store, context: ContextEngine, repoPath: string): Project {
  const project = store.createProject({
    name: 'PulseMetrics',
    description: 'Lightweight privacy-first product analytics for solo founders',
    repoPath,
    icon: 'activity',
    color: 'teal',
    settings: {
      blueprintDir: BLUEPRINT_DIR,
      defaultBranch: 'main',
      checkCommands: ['npm test'],
      playwrightEnabled: true,
      tigerStyleReview: true,
      autoMergePolicy: 'human_always',
      handoffThreshold: 0.65,
      preview: DEMO_PREVIEW,
      // Fast and dependency-free: proves a new task worktree can run the preview script.
      setupCommand: 'node --check scripts/serve.js',
      roles: {
        pm: { provider: 'fake', model: 'fake-studio-v2' },
        architect: { provider: 'fake', model: 'fake-studio-v2' },
        designer: { provider: 'fake', model: 'fake-studio-v2' },
        orchestrator: { provider: 'fake', model: 'fake-studio-v2' },
        worker: { provider: 'fake', model: 'fake-studio-v2' },
        reviewer: { provider: 'fake', model: 'fake-studio-v2' },
      },
    },
  });

  // Procedural Project Memory (.assembly-line/memory.md)
  const memoryDoc = store.upsertBlueprintDoc({
    projectId: project.id,
    kind: 'memory',
    slug: 'memory',
    title: 'Project Memory & Conventions',
    content: [
      '# Project Memory & Conventions',
      '',
      '- **No ORM bloat:** Use parameterized `node:sqlite` queries directly in `src/db/`.',
      '- **Zero third-party analytics or telemetry** in client bundles.',
      '- **TigerStyle bounds:** Every ingestion queue and batch query must have an explicit hard limit.',
      '- **Testing:** `npm test` runs `node --test`; every suite uses an in-memory `DatabaseSync` so tests never share files.',
      '- **No dependencies** unless a built-in Node module truly cannot do the job.',
    ].join('\n'),
    summary: 'Initial repo conventions',
    authorId: 'human:local',
    approve: true,
    repoFilePath: '.assembly-line/memory.md',
  });

  // Compiled Codebase Map (.assembly-line/map.md)
  const mapDoc = store.upsertBlueprintDoc({
    projectId: project.id,
    kind: 'map',
    slug: 'map',
    title: 'Codebase Architecture Map',
    content: [
      '# Codebase Architecture Map',
      '',
      '- `src/ingest/session-hash.js`: Turns request traits into an anonymous session bucket (no cookies, no stored IPs).',
      '- `src/db/funnel-query.js`: `events` table schema and step-by-step funnel counts over it (`node:sqlite`).',
      '- `test/`: `node:test` suites; run with `npm test`.',
    ].join('\n'),
    summary: 'Initial architecture map',
    authorId: 'system',
    approve: true,
    repoFilePath: '.assembly-line/map.md',
  });

  // Initiative 1: Framed + Deepened + Axiomatic Challenge Complete
  const initiative = store.createInitiative({
    projectId: project.id,
    title: 'Funnel Conversion Breakdown',
    intent: 'Let solo founders define 2–5 step conversion funnels (e.g. Visit → Signup → Checkout) without writing SQL or shipping cookies.',
    verificationOracle: 'Playwright E2E test posting 200 synthetic session events and verifying exact step-by-step dropoff percentages match SQLite ground truth with zero console errors.',
    hasUi: true,
  });

  store.updateInitiative(initiative.id, {
    status: 'challenged',
    deepen: {
      proInsight: 'Use deterministic session-bucket hashing (rotating daily salt) so funnels stay accurate without cookies or PII storage.',
      rawestMaterial: 'The existing `events` table, the draft `src/ingest/session-hash.js`, and synthetic session event streams.',
      methodsAndTools: ['SQLite EXPLAIN QUERY PLAN', 'Playwright E2E funnel assertion', 'Property-based dropoff invariant tests'],
      externalOracle: 'Playwright E2E test posting 200 synthetic session events and verifying exact step-by-step dropoff percentages match SQLite ground truth with zero console errors.',
      rewrittenBrief: 'Implement a stateless, cookie-free 2–5 step conversion funnel query engine over daily-salted session hashes with a clean bar-step UI and automated Playwright ground-truth verification.',
      createdAt: new Date().toISOString(),
      model: 'fake-studio-v2',
    },
    challenge: {
      challengerProvider: 'fake',
      challengerModel: 'gemini-3-pro (simulated)',
      warnings: ['Demo data: this challenge was produced by the offline simulator, not a real cross-family model.'],
      matrixType: 'lower_triangular',
      axiomaticMatrix: [
        { fr: 'FR1: Hash sessions without cookies', dp: 'DP1: Daily-salt hash helper', affects: ['FR1'] },
        { fr: 'FR2: Compute ordered step dropoff', dp: 'DP2: Funnel SQLite query module', affects: ['FR1', 'FR2'] },
        { fr: 'FR3: Render step conversion bars', dp: 'DP3: FunnelPanel React view', affects: ['FR2', 'FR3'] },
      ],
      couplingRisks: ['Keep salt rotation strictly inside DP1 so query and UI layers never compute hashes directly.'],
      hiddenAssumptions: [
        'Are steps strictly sequential (A then B) or unordered within the same session?',
        'Should funnel definitions live in SQLite or a checked-in config file?',
      ],
      simplicityCuts: [
        'Skip custom date-range comparisons in v1 — support 7d / 30d presets only.',
        'Cap funnels at 5 steps to keep a 20k-event funnel query under 250ms without materialized views.',
      ],
      verdict: 'simplify',
      summary: 'Clean lower-triangular design. Cut custom date comparisons and settle ordered vs. unordered step semantics before Build.',
      createdAt: new Date().toISOString(),
    },
  });

  store.appendStudioMessage({
    projectId: project.id,
    initiativeId: initiative.id,
    authorId: 'human:local',
    authorKind: 'human',
    authorName: 'Founder',
    text: "I want to add conversion funnels so founders can track Visit → Signup → Paid without cookies. Attached a sample of last week's events.",
    meta: { phase: 'scope' },
    attachmentIds: seedAttachment(store, 'funnel-events-sample.csv', 'text/csv', FUNNEL_EVENTS_CSV),
  });
  const chatSession = context.ensureSession({
    projectId: project.id,
    agentRole: 'studio:architect',
    scopeType: 'initiative',
    scopeId: initiative.id,
    provider: 'fake',
    model: 'gemini-3-pro (simulated)',
    tier: 'owned',
    handoffThreshold: 0.65,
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
    meta: {
      phase: 'scope',
      receipt: demoReceipt({ sessionId: chatSession.id, model: 'gemini-3-pro (simulated)', inputTokens: 3_840, outputTokens: 212, cacheReadTokens: 2_900, durationMs: 2_600 }),
    },
    text: "Before we build a funnel engine, two things I'd push on. Cross-day funnels are the trap: they need persistent user IDs, which is exactly what you want to avoid. A daily-rotating session hash stays cookie-free and keeps a 20k-event query under 250ms, so I'd make that the v1 contract and say so in the UI. And keep it to 2–5 ordered steps with 7d and 30d windows; founders have three or four key steps, and a custom SQL builder is a project of its own. If that works for you, I'll draft the Scope on that basis.",
  });

  // Living Spec + Design Mockup
  const specDoc = store.upsertBlueprintDoc({
    projectId: project.id,
    initiativeId: initiative.id,
    kind: 'spec',
    slug: 'funnel-conversion',
    title: 'Funnel Conversion Breakdown Spec',
    content: [
      '# Funnel Conversion Breakdown',
      '',
      '## Intent',
      'Give solo founders instant visibility into where visitors drop off across 2–5 key product steps—without cookies or complex query builders.',
      '',
      '## Constraints & Non-Goals',
      '- Strictly cookie-free using daily-salted session hashes.',
      '- Max 5 steps per funnel; 7d and 30d time windows only in v1.',
      '- No cohort segmentation or CSV export in v1.',
    ].join('\n'),
    summary: 'Initial funnel spec after challenge pass',
    authorId: 'agent:pm',
    approve: true,
    repoFilePath: '.assembly-line/spec/funnel-conversion.md',
  });

  const designDoc = store.upsertBlueprintDoc({
    projectId: project.id,
    initiativeId: initiative.id,
    kind: 'design',
    slug: 'funnel-ui',
    title: 'Funnel Breakdown UI Design',
    content: '# Funnel UI\nClean horizontal step bars showing absolute count, conversion %, and dropoff delta from previous step.',
    summary: 'Design spec for funnel bars',
    authorId: 'agent:designer',
    approve: true,
    repoFilePath: '.assembly-line/design/funnel-ui.md',
  });

  const techDoc = store.upsertBlueprintDoc({
    projectId: project.id,
    initiativeId: initiative.id,
    kind: 'tech',
    slug: 'funnel-architecture',
    title: 'Funnel Architecture',
    content: [
      '# Funnel Architecture',
      '',
      '## Modules (each depends only on the one before)',
      '- **DP1 `src/ingest/session-hash.js`:** HMAC-SHA256 of `siteId|ip|userAgent` keyed by `secret:utcDay`. The only module that sees raw request traits.',
      '- **DP2 `src/db/funnel-query.js`:** one indexed scan of `events (name, ts)`, then one ordered pass per session. Owns every percentage and its rounding.',
      '- **DP3 FunnelPanel:** renders DP2 rows as they are; computes nothing.',
      '',
      '## Contracts',
      '- `queryFunnel(db, steps, sinceMs)` returns `{ step, sessions, conversionPct, dropoffPct }` per step and throws `RangeError` outside 2–5 distinct steps.',
      '- Timestamps are UTC milliseconds; session hashes rotate at midnight UTC.',
      '',
      '## Budget',
      '- 20k events per window in under 250ms, without materialized views.',
    ].join('\n'),
    summary: 'Module boundaries and contracts for the funnel engine',
    authorId: 'agent:architect',
    approve: true,
    repoFilePath: '.assembly-line/tech/funnel-architecture.md',
  });

  store.saveMockup({
    projectId: project.id,
    docId: designDoc.id,
    slug: 'funnel-overview',
    title: 'Funnel Overview Screen',
    approved: true,
    summary: 'Calm neutral step conversion mockup',
    authorId: 'agent:designer',
    html: `<!doctype html><html><head><style>
      body{margin:0;padding:24px;font-family:-apple-system,system-ui,sans-serif;background:#13110F;color:#F1EFEE}
      h2{font-size:16px;font-weight:600;margin:0 0 16px}
      .card{background:#1B1918;border:1px solid #262321;border-radius:12px;padding:16px;max-width:560px}
      .row{margin-bottom:14px}.meta{display:flex;justify-content:space-between;font-size:13px;margin-bottom:6px;color:#ADABA9}
      .meta strong{color:#F1EFEE}.bar-bg{height:10px;background:#262321;border-radius:99px;overflow:hidden}
      .bar{height:100%;background:#67DA81;border-radius:99px}
    </style></head><body><div class="card"><h2>Checkout Funnel · Last 7 days</h2>
      <div class="row"><div class="meta"><strong>1. Landing Visit</strong><span>4,210 (100%)</span></div><div class="bar-bg"><div class="bar" style="width:100%"></div></div></div>
      <div class="row"><div class="meta"><strong>2. Started Signup</strong><span>1,180 (28.0%)</span></div><div class="bar-bg"><div class="bar" style="width:28%"></div></div></div>
      <div class="row"><div class="meta"><strong>3. Activated Project</strong><span>542 (12.9%)</span></div><div class="bar-bg"><div class="bar" style="width:12.9%"></div></div></div>
      <div class="row"><div class="meta"><strong>4. Paid Upgrade</strong><span>118 (2.8%)</span></div><div class="bar-bg"><div class="bar" style="width:2.8%"></div></div></div>
    </div></body></html>`,
  });

  // The real repo: drafts + synced Blueprint on main, the reviewed commit on al/funnel-query-engine.
  const repo = ensureDemoRepo(repoPath, (root) => {
    for (const doc of [memoryDoc, mapDoc, specDoc, designDoc, techDoc] satisfies BlueprintDoc[]) {
      writeBlueprintToRepo(root, BLUEPRINT_DIR, doc);
    }
  });
  const shortSha = repo.headSha.slice(0, 7);
  const changedFiles = Object.keys(BRANCH_FILES);

  // Tasks: 1 awaiting merge (real branch + Diffmap + cross-model review), 1 ready feature, 1 quick fix
  const prTask = store.createTask({
    projectId: project.id,
    initiativeId: initiative.id,
    title: 'Daily-salted cookie-free session hash & funnel query engine',
    description: 'Implement DP1 (daily rotating hash) and DP2 (strictly ordered step drop-off query) with a hard 2–5 step bound.',
    track: 'full',
    status: 'pr_open',
    acceptanceCriteria: [
      'Zero cookies or persistent PII stored; session hashes are unlinkable across UTC days',
      'Ordered 2–5 step funnel query over 20k events finishes in under 250ms',
    ],
    verificationOracle: 'npm test (node --test) passes, including the 20k-event latency assertion',
  });

  const vaultHandle = demoTestOutput(store, project.id);
  const assertLine = lineSpan('src/db/funnel-query.js', 'function assertSteps').startLine + 1;
  store.updateTask(prTask.id, {
    branch: repo.branch,
    worktreePath: repo.worktreePath,
    headSha: repo.headSha,
    baseSha: repo.baseSha,
    ciStatus: 'passed',
    changedFiles,
    verifications: [
      {
        command: 'npm test',
        kind: 'shell',
        passed: true,
        exitCode: 0,
        summary: `Passed · ${DEMO_BRANCH_TEST_COUNT}/${DEMO_BRANCH_TEST_COUNT} node:test cases green at ${shortSha}`,
        vaultHandle,
        durationMs: 180,
        ranAt: new Date().toISOString(),
      },
    ],
    diffmap: {
      summary: `Rotates session hashes daily (HMAC with a per-UTC-day salt) and replaces the unordered draft funnel with a strictly ordered, bounded 2–5 step query. Branch ${DEMO_BRANCH} @ ${shortSha}.`,
      goals: [
        'Keep hashing isolated in `session-hash.js` (DP1) so query code never touches raw IPs',
        'Enforce the hard TigerStyle bound of 2–5 distinct funnel steps before any SQL runs',
        'Count a step only when the previous step happened first (deep links are not conversions)',
      ],
      nonGoals: ['No dashboard widgets yet (next task)', 'No cross-day funnels or persistent visitor IDs'],
      mermaidDiagram:
        'flowchart LR\n  Ingest["Collector request"] --> Hash["session-hash.js (daily salt)"]\n  Hash --> Events["SQLite events table"]\n  Events --> Funnel["funnel-query.js (2-5 ordered steps)"]\n  Funnel --> Tests["funnel.test.js (6 cases)"]',
      nodes: [
        {
          id: 'session-hash',
          title: 'Daily-Salted Session Hasher (DP1)',
          kind: 'module',
          summary: 'HMAC-SHA256 of request traits keyed by `secret:utcDay`, so a visitor is stable within a day and unlinkable across days.',
          files: [
            { path: 'src/ingest/session-hash.js', ...lineSpan('src/ingest/session-hash.js', 'export function sessionHash'), reason: 'Per-day salt, weak-secret rejection, no raw IP in the output' },
          ],
          attention: {
            kind: 'product',
            note: 'Hashes change at midnight UTC, so a visitor who converts across midnight counts as two sessions. That is the privacy contract; the panel has to say so.',
          },
          excerpts: [
            excerpt('src/ingest/session-hash.js', 'new', lineSpan('src/ingest/session-hash.js', 'export function sessionHash'), 'The salt is the secret plus the UTC day; raw traits only ever enter the HMAC.'),
            excerpt('src/ingest/session-hash.js', 'old', lineSpan('src/ingest/session-hash.js', 'export function sessionHash', 'old'), 'Before: a plain SHA-256 that never rotates, so a visitor stayed linkable forever.'),
          ],
          questions: [
            'Is a 16-hex-character (64-bit) hash enough to keep collisions negligible at your daily volume?',
            'Where does the secret come from in production, and is it at least 16 characters there?',
          ],
        },
        {
          id: 'funnel-query',
          title: 'Ordered Funnel Query Engine (DP2)',
          kind: 'data',
          summary: 'One indexed scan over the window, then a single ordered pass per session computing reach, conversion and drop-off.',
          files: [
            { path: 'src/db/funnel-query.js', ...lineSpan('src/db/funnel-query.js', 'function assertSteps'), reason: 'Rejects fewer than 2, more than 5, or duplicate steps' },
            { path: 'src/db/funnel-query.js', ...lineSpan('src/db/funnel-query.js', 'export function queryFunnel'), reason: 'Strict step ordering and percentage math' },
          ],
          attention: {
            kind: 'risk',
            note: 'Steps are ordered by `ts` within a session. Two steps logged in the same millisecond have no defined order, so one may not count.',
          },
          excerpts: [
            excerpt('src/db/funnel-query.js', 'new', lineSpan('src/db/funnel-query.js', 'function assertSteps'), 'Bounds are checked before any SQL is built.'),
            excerpt('src/db/funnel-query.js', 'new', lineRange('src/db/funnel-query.js', 'for (const row of rows)', 'stepIndex.get(row.name) === next'), 'A session reaches step N only after step N-1: a deep link to a later step is not a conversion.'),
            excerpt('src/db/funnel-query.js', 'old', lineSpan('src/db/funnel-query.js', 'export function queryFunnel', 'old'), 'Before: every step counted on its own, with no bound on how many.'),
          ],
          questions: [
            'Should two steps with the same timestamp count in the order they were logged?',
            'Is this query the only place percentages are rounded, so the panel never disagrees with it?',
          ],
        },
        {
          id: 'funnel-tests',
          title: 'Ground-Truth & Latency Oracle',
          kind: 'test',
          summary: 'Covers salt rotation, bounds, the deep-link ordering edge case, an empty window, and a 20k-event latency budget.',
          files: [{ path: 'test/funnel.test.js', startLine: 1, endLine: lineCount('test/funnel.test.js'), reason: `${DEMO_BRANCH_TEST_COUNT} node:test cases; the external verification oracle` }],
          attention: {
            kind: 'tradeoff',
            note: 'The latency check is a wall-clock assertion: it guards the 250ms budget, but a slow CI machine can fail it without a regression.',
          },
          excerpts: [
            excerpt('test/funnel.test.js', 'new', lineSpan('test/funnel.test.js', "test('queryFunnel only counts steps reached in order'"), 'The deep-link case: paid before visit converts nothing.'),
            excerpt('test/funnel.test.js', 'new', lineSpan('test/funnel.test.js', "test('queryFunnel over 20k events"), 'The external oracle: 5,000 sessions, 20k events, under 250ms.'),
          ],
          questions: ['Is 250ms on a developer machine a fair stand-in for the production box?'],
        },
      ],
      generatedAt: new Date().toISOString(),
      headSha: repo.headSha,
    },
    reviews: [
      {
        id: 'rev_demo_0',
        taskId: prTask.id,
        reviewerProvider: 'codex-acp',
        reviewerModel: 'gpt-6.2-sol',
        reviewerFamily: 'openai',
        verdict: 'approve',
        intentScore: 3,
        simplicityScore: 5,
        summary: 'The ordered query is right, but the branch covers DP2 only.',
        findings: [
          {
            severity: 'warning',
            category: 'intent',
            file: 'src/ingest/session-hash.js',
            message: 'The daily rotating hash (DP1) is in the task but not in this commit.',
          },
        ],
        createdAt: DEMO_REVIEW_TIMES.run1,
      },
      {
        id: 'rev_demo_1',
        taskId: prTask.id,
        reviewerProvider: 'codex-acp',
        reviewerModel: 'gpt-6.2-sol',
        reviewerFamily: 'openai',
        verdict: 'approve',
        intentScore: 5,
        simplicityScore: 5,
        summary: 'Tightly scoped. The DP1/DP2 boundary matches the Axiomatic Design Matrix, bounds are asserted before SQL is built, and no speculative abstractions were added.',
        findings: [
          {
            severity: 'info',
            category: 'tigerstyle',
            file: 'src/db/funnel-query.js',
            line: assertLine,
            message: 'Good fail-fast assertion rejecting funnels with <2 or >5 (or duplicate) steps before building SQL.',
          },
        ],
        createdAt: DEMO_REVIEW_TIMES.run2,
      },
    ],
  });

  store.createTask({
    projectId: project.id,
    initiativeId: initiative.id,
    title: 'Render Funnel Breakdown panel in Dashboard UI',
    description: 'Implement DP3 matching the approved Funnel Overview mockup screen.',
    track: 'feature',
    status: 'ready',
    dependsOn: [prTask.id],
    acceptanceCriteria: ['Matches approved mockup states', 'Handles empty funnel gracefully'],
    verificationOracle: 'Playwright screenshot & zero console errors on /funnels',
  });

  store.createTask({
    projectId: project.id,
    title: 'Fix Safari date-picker alignment in header bar',
    description: 'Quick CSS alignment fix on narrow viewports.',
    track: 'quick',
    status: 'ready',
    acceptanceCriteria: ['Header date selector stays vertically centered at 390px and 1280px'],
  });

  // Run 1's sign-off, sent back to the worker (run 2 below is what came of it).
  const changesNote = 'Good query, but the daily-salted hash has to be part of this branch.';
  const firstSignoff = store.createInboxItem({
    projectId: project.id,
    kind: 'signoff',
    title: `Ready to merge: "Daily-salted cookie-free session hash & funnel query engine" (${DEMO_BRANCH})`,
    body: `Cross-family review (OpenAI · gpt-6.2-sol) approved (Intent 3/5 · Simplicity 5/5) commit \`${repo.firstSha.slice(0, 7)}\`.`,
    entityType: 'pr',
    entityId: prTask.id,
    options: [
      { id: 'merge', label: 'Approve & Merge into main', consequence: 'Merges the reviewed commit', recommended: true },
      { id: 'request_changes', label: 'Request changes', consequence: 'Re-runs the worker on the same branch with your note and open comments' },
    ],
    requestedBy: 'Reviewer (OpenAI · gpt-6.2-sol)',
  });
  store.resolveInboxItem(firstSignoff.id, { status: 'resolved', chosenOption: 'request_changes', note: changesNote });

  // Sacred Inbox: 1 Sign-off + 1 Decision (zero housekeeping clutter!)
  const signoff = store.createInboxItem({
    projectId: project.id,
    kind: 'signoff',
    title: `Ready to merge: "Daily-salted cookie-free session hash & funnel query engine" (${DEMO_BRANCH})`,
    body: `Cross-family review (OpenAI · gpt-6.2-sol) approved (Intent 5/5 · Simplicity 5/5). All ${DEMO_BRANCH_TEST_COUNT} \`node:test\` cases pass on the reviewed commit \`${shortSha}\`.`,
    entityType: 'pr',
    entityId: prTask.id,
    options: [
      { id: 'merge', label: 'Approve & Merge into main', consequence: `Merges reviewed commit ${shortSha} into main locally and updates .assembly-line/map.md`, recommended: true },
      { id: 'request_changes', label: 'Request changes', consequence: 'Re-runs the worker on the same branch with your note and open comments' },
    ],
    requestedBy: 'Reviewer (OpenAI · gpt-6.2-sol)',
  });
  seedBuildHistory(store, { task: prTask, repo, signoffId: signoff.id, firstSignoffId: firstSignoff.id, note: changesNote, vaultHandle });

  const orderDecision = store.createInboxItem({
    projectId: project.id,
    kind: 'decision',
    title: 'Ordered vs. unordered funnel steps?',
    body: 'Challenge pass surfaced an unstated assumption in the Funnel Spec: if a visitor hits Checkout before Signup (e.g. deep link), should that session count toward step 2?',
    entityType: 'initiative',
    entityId: initiative.id,
    options: [
      { id: 'strict_order', label: 'Strictly ordered (Step N must happen after Step N-1)', consequence: 'Accurate true funnel dropoff; slightly stricter SQL timestamp filter', recommended: true },
      { id: 'unordered', label: 'Any order within same day', consequence: 'Simpler query, but overcounts deep-linked visits as funnel conversions' },
    ],
    requestedBy: 'Architect',
  });

  seedPipeline(store, context, {
    projectId: project.id,
    initiativeId: initiative.id,
    orderDecisionId: orderDecision.id,
    specDoc,
  });

  // Seed a rich Orchestrator /context session demonstrating Vaulting, Pins, and Pruning!
  const orchSession = context.ensureSession({
    projectId: project.id,
    agentRole: 'build:orchestrator',
    scopeType: 'project',
    scopeId: project.id,
    provider: 'fake',
    model: 'claude-sonnet-5-5',
    tier: 'owned',
    handoffThreshold: 0.65,
  });

  context.recordItem({
    sessionId: orchSession.id,
    category: 'system',
    label: 'Orchestrator Policy & TigerStyle Guardrails',
    content: 'Coordinate independent tasks in parallel worktrees, serialize overlapping file changes, never silently guess on ambiguous product forks.',
    pinned: true,
  });
  context.recordItem({
    sessionId: orchSession.id,
    category: 'blueprint',
    label: 'Project Memory (.assembly-line/memory.md)',
    content: 'No ORM bloat. Zero third-party telemetry. TigerStyle hard limits on queues and queries.',
    pinned: true,
  });
  context.recordItem({
    sessionId: orchSession.id,
    category: 'blueprint',
    label: `Approved Spec: ${specDoc.title}`,
    content: specDoc.content,
  });
  context.recordItem({
    sessionId: orchSession.id,
    category: 'task',
    label: `Active task: Funnel Query Engine (${DEMO_BRANCH})`,
    content: `Branch ${DEMO_BRANCH} @ ${shortSha} · ${changedFiles.length} changed files · npm test passed · Approved by OpenAI cross-model reviewer.`,
  });

  // Superseded file read (ready to demonstrate Epoch Pruning!)
  context.recordItem({
    sessionId: orchSession.id,
    category: 'tools',
    label: 'Read src/db/funnel-query.js (main, superseded)',
    content: MAIN_FILES['src/db/funnel-query.js'] ?? '',
    filePath: 'src/db/funnel-query.js',
  });
  context.recordItem({
    sessionId: orchSession.id,
    category: 'tools',
    label: `Read src/db/funnel-query.js (${DEMO_BRANCH}, current)`,
    content: BRANCH_FILES['src/db/funnel-query.js'] ?? '',
    filePath: 'src/db/funnel-query.js',
  });

  // Large test log automatically vaulted via ContextVault!
  const vaulted = context.vault.captureIfLarge({
    projectId: project.id,
    sessionId: orchSession.id,
    sourceTool: 'verify_command',
    label: 'npm test (node --test, TAP output)',
    rawContent: demoTapLog(),
  });
  context.recordItem({
    sessionId: orchSession.id,
    category: 'tools',
    label: 'Vaulted Verification Log (npm test)',
    content: vaulted.inlineText,
    vaultHandle: vaulted.handle,
  });

  seedOtherInitiatives(store, project.id);
  seedSideChat(store, context, { projectId: project.id, initiativeId: initiative.id });

  // Local zero-telemetry observability seed
  store.recordObs({
    projectId: project.id,
    sessionId: orchSession.id,
    kind: 'turn',
    provider: 'claude-acp',
    model: 'claude-sonnet-5-5',
    inputTokens: 18_400,
    outputTokens: 3_120,
    cacheReadTokens: 14_900,
    cacheWriteTokens: 2_100,
    costUsd: 0,
    durationMs: 4_800,
    meta: { scope: 'build_worker' },
  });
  store.recordObs({
    projectId: project.id,
    sessionId: null,
    kind: 'review',
    provider: 'codex-acp',
    model: 'gpt-6.2-sol',
    inputTokens: 9_200,
    outputTokens: 1_140,
    cacheReadTokens: 6_100,
    cacheWriteTokens: 0,
    costUsd: 0,
    durationMs: 3_200,
    meta: { family: 'openai', findingsCount: 1 },
  });
  return project;
}

/** A walkthrough excerpt: lines `span` of one side of `path` in the branch's diff. */
function excerpt(path: string, side: DiffmapExcerpt['side'], span: { startLine: number; endLine: number }, caption: string): DiffmapExcerpt {
  return { path, side, start: span.startLine, end: span.endLine, caption };
}

/** The founder's sample export, attached to their first Funnel message. */
const FUNNEL_EVENTS_CSV = [
  'session,name,ts',
  '3f9a1c0d2b7e4a51,visit,1763971200000',
  '3f9a1c0d2b7e4a51,signup,1763971262000',
  '3f9a1c0d2b7e4a51,paid,1763971590000',
  '8b02e6f4c19d7a33,visit,1763974800000',
  '8b02e6f4c19d7a33,signup,1763974871000',
  'c7d415e0a8f23b96,visit,1763978400000',
  'e1a96b3d50c47f08,paid,1763982000000',
  'e1a96b3d50c47f08,visit,1763982013000',
  '',
].join('\n');

/**
 * Stores `text` as an uploaded file and returns its id for a message to claim, or nothing when this store cannot
 * write attachments (no folder, or another server holds it): the message is then seeded without it.
 */
function seedAttachment(store: Store, name: string, mimeType: string, text: string): string[] {
  const { attachments } = store;
  if (attachments.dir === undefined || attachments.folder !== 'owned' || attachments.busy) return [];
  return [attachments.create({ kind: 'file', name, mimeType, bytes: new TextEncoder().encode(text) }).id];
}

/** One initiative in each of the Studio list's other states: Planning, In Build and Done. */
function seedOtherInitiatives(store: Store, projectId: string): void {
  const add = (title: string, intent: string) => {
    const ini = store.createInitiative({ projectId, title, intent });
    store.appendStudioMessage({
      projectId,
      initiativeId: ini.id,
      authorId: 'human:local',
      authorKind: 'human',
      authorName: 'Founder',
      text: intent,
      meta: { phase: 'scope' },
    });
    return ini.id;
  };

  const collector = add('Cookie-free Event Collector', 'Collect page views and custom events without cookies, and keep them in one SQLite table.');
  store.createTask({
    projectId,
    initiativeId: collector,
    title: 'Events table and collector endpoint',
    track: 'feature',
    status: 'merged',
    acceptanceCriteria: ['Stores an event in one insert', 'Sets no cookie'],
  });
  store.updateInitiative(collector, { phase: 'build', status: 'shipped' });

  const limits = add('API Rate Limits', 'Stop one noisy site from slowing ingestion for everyone else.');
  store.createTask({
    projectId,
    initiativeId: limits,
    title: 'Per-site token bucket on the collector',
    track: 'feature',
    status: 'backlog',
    acceptanceCriteria: ['Rejects over-limit requests with 429 and Retry-After'],
  });
  store.updateInitiative(limits, { phase: 'build', status: 'approved' });

  add('Weekly Email Digest', 'Send founders one email a week with the numbers that changed, so they do not have to open the dashboard.');
}

function demoReceipt(input: Partial<TurnReceipt> & { sessionId: string; model: string }): TurnReceipt {
  return {
    provider: 'fake',
    tier: 'owned',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    costUsd: 0,
    durationMs: 0,
    toolsUsed: [],
    ...input,
  };
}

/**
 * The Funnel initiative's pipeline state: a Scope Brief (six bases), a decoupled Architecture draft
 * (toggleable cuts, editable Verification, proposed tasks), a Second Opinion, and receipted messages
 * backed by real /context sessions. All model output is simulated and labelled as such.
 */
function seedPipeline(
  store: Store,
  context: ContextEngine,
  ids: { projectId: string; initiativeId: string; orderDecisionId: string; specDoc: BlueprintDoc },
): void {
  const now = new Date().toISOString();
  const brief: ScopeBrief = {
    summary:
      'Cookie-free, strictly ordered 2–5 step funnels over daily-salted session hashes, answering one question: where do visitors drop off this week?',
    directions: [
      'Build on the existing `events` table and `session-hash.js`; no new storage.',
      'Higher leverage: return per-step drop-off as data (not just a chart) so alerts and the weekly digest can reuse it.',
      'Consider a "biggest drop" callout instead of making founders scan every bar.',
    ],
    flaws: [
      'Daily salt rotation means a visitor who signs up after midnight UTC breaks the funnel; say so in the UI instead of hiding it.',
      'Deep links (Checkout before Signup) silently inflate conversion unless step order is enforced.',
      'A free-form funnel builder is over-engineering for founders with 3–4 key steps.',
    ],
    ossTools: [
      { name: 'node:sqlite', why: 'Already in use; one indexed scan covers the query without an ORM.' },
      { name: 'Playwright', why: 'Already the project browser check; asserts the panel against SQLite ground truth.' },
    ],
    priorities: {
      v1: ['2–5 ordered steps', '7d / 30d windows', 'Step bars with conversion % and drop-off', 'Empty-state handling'],
      defer: ['Custom date ranges', 'Cohort segmentation', 'CSV export', 'Cross-day funnels'],
    },
    assumptions: [
      'Funnels are defined per project and stored in SQLite, not a config file.',
      'Event volume stays under ~50k per window per project in v1.',
      'Founders accept same-UTC-day sessions as the unit of a funnel.',
    ],
    openQuestions: [
      {
        id: 'q-step-order',
        question: 'Ordered vs. unordered funnel steps?',
        why: 'Decides whether deep-linked visits count as conversions, and the SQL shape.',
        options: [
          { id: 'strict_order', label: 'Strictly ordered (Step N must happen after Step N-1)', consequence: 'Accurate true funnel dropoff; slightly stricter SQL timestamp filter', recommended: true },
          { id: 'unordered', label: 'Any order within same day', consequence: 'Simpler query, but overcounts deep-linked visits as funnel conversions' },
        ],
        decisionId: ids.orderDecisionId,
      },
      { id: 'q-success', question: 'What drop-off change would make a founder act this week?', why: 'Sets the threshold for a future "biggest drop" callout.', options: [], decisionId: null },
    ],
    createdAt: now,
    model: 'claude-sonnet-5-5 (simulated)',
  };

  const verification =
    'Playwright E2E posts 200 synthetic session events and asserts every step count and drop-off % equals the SQLite ground truth, with zero console errors; `npm test` covers bounds and the 20k-event < 250ms budget.';
  const draft: ArchitectureDraft = {
    specMarkdown: [
      ids.specDoc.content.trim(),
      '',
      '## FR → DP (lower-triangular)',
      '| FR | DP | Depends on |',
      '| --- | --- | --- |',
      '| FR1: Identify a session without cookies | DP1: `session-hash.js` (HMAC, per-UTC-day salt) | none |',
      '| FR2: Count ordered step reach | DP2: `funnel-query.js` (one indexed scan, 2–5 steps) | DP1 |',
      '| FR3: Show where visitors drop | DP3: FunnelPanel view | DP2 |',
      '',
      '## Edge cases & bounds',
      '- Fewer than 2, more than 5, or duplicate steps: rejected before SQL is built.',
      '- Step N counted only if it happened after step N-1 in the same session (deep links are not conversions).',
      '- Empty window: every step reports 0 and the panel shows the empty state, not 0% bars.',
      '- Weak or missing hash secret: ingestion refuses to start.',
    ].join('\n'),
    verification,
    couplingStatus: 'decoupled',
    couplingSummary: 'DP1 → DP2 → DP3 with no back-edges; salt rotation stays inside DP1.',
    proposedTasks: [
      {
        id: 't-funnel-engine',
        title: 'Daily-salted cookie-free session hash & funnel query engine',
        description: 'DP1 + DP2: daily rotating hash and strictly ordered 2–5 step drop-off query.',
        track: 'full',
        acceptanceCriteria: ['Session hashes are unlinkable across UTC days', 'Ordered 2–5 step query over 20k events in < 250ms'],
        verification: 'npm test (node --test), including the 20k-event latency assertion',
        enabled: true,
        moduleTag: 'DP1+DP2',
        dependsOn: [],
      },
      {
        id: 't-funnel-panel',
        title: 'Render Funnel Breakdown panel in Dashboard UI',
        description: 'DP3: step bars matching the approved Funnel Overview mockup.',
        track: 'feature',
        acceptanceCriteria: ['Matches approved mockup states', 'Handles empty funnel gracefully'],
        verification: 'Playwright screenshot & zero console errors on /funnels',
        enabled: true,
        moduleTag: 'DP3',
        dependsOn: ['t-funnel-engine'],
      },
      {
        id: 't-biggest-drop',
        title: '"Biggest drop" callout above the bars',
        description: 'Highlights the single step with the largest drop-off.',
        track: 'quick',
        acceptanceCriteria: ['Names the step with the largest absolute drop-off'],
        verification: 'Unit test over fixture funnels',
        enabled: false,
        moduleTag: 'DP3',
        dependsOn: ['t-funnel-panel'],
      },
    ],
    simplicityCuts: [
      { id: 'cut-date-ranges', text: 'Only 7d / 30d presets; no custom date ranges.', rationale: 'Keeps the query on one index range and the UI to one control.', applied: true, source: 'architect' },
      { id: 'cut-max-steps', text: 'Hard cap of 5 steps.', rationale: 'Keeps a 20k-event query under 250ms without materialized views.', applied: true, source: 'architect' },
      { id: 'cut-funnel-builder', text: 'No drag-and-drop funnel builder; steps are picked from existing event names.', rationale: 'Founders have 3–4 key steps.', applied: true, source: 'architect' },
      { id: 'so-cut-saved-funnels', text: 'Ship one funnel per project before supporting a saved list.', rationale: 'No evidence anyone needs a second funnel yet.', applied: false, source: 'second_opinion' },
    ],
    secondOpinion: {
      provider: 'fake',
      model: 'gpt-6.2-sol (simulated)',
      family: 'fake',
      crossFamily: false,
      summary: 'Decoupled as drafted. The UTC-midnight break is a real product gap; state it in the UI. One further cut: a single funnel per project.',
      couplingStatus: 'decoupled',
      couplingRisks: ['If the panel recomputes percentages itself, DP3 duplicates DP2 rounding rules; keep all math in DP2.'],
      hiddenAssumptions: ['Assumes event timestamps are UTC; local-time timestamps would misorder steps near midnight.'],
      warnings: ['Demo data: produced by the offline simulator, not a real cross-family model.'],
      createdAt: now,
    },
    createdAt: now,
    model: 'claude-opus-5-5 (simulated)',
  };

  store.updateInitiative(ids.initiativeId, { phase: 'architecture', hasUi: true, scopeBrief: brief, architectureDraft: draft, verificationOracle: verification });

  // The living spec draft (v2, unapproved) is the composed Architecture; the approved v1 stays in git.
  store.upsertBlueprintDoc({
    projectId: ids.projectId,
    initiativeId: ids.initiativeId,
    kind: 'spec',
    slug: ids.specDoc.slug,
    title: ids.specDoc.title,
    content: composeSpecMarkdown(draft),
    summary: 'Architecture draft',
    authorId: 'agent:architect',
  });

  // Real /context sessions behind each receipt.
  const session = (agentRole: string, model: string, input: string, output: string) => {
    const s = context.ensureSession({ projectId: ids.projectId, agentRole, scopeType: 'initiative', scopeId: ids.initiativeId, provider: 'fake', model, tier: 'owned', handoffThreshold: 0.65 });
    context.recordItem({ sessionId: s.id, category: 'blueprint', label: 'Phase input', content: input });
    context.recordItem({ sessionId: s.id, category: 'conversation', label: `${agentRole} output`, content: output });
    return s.id;
  };
  const briefText = renderScopeBrief(brief);
  const specText = composeSpecMarkdown(draft);
  const scopeSession = session('studio:scope', brief.model, 'Intent + discovery transcript', briefText);
  const archSession = session('studio:architecture', draft.model, briefText, specText);
  const soSession = session('studio:second-opinion', draft.secondOpinion!.model, specText, draft.secondOpinion!.summary);

  const post = (input: { authorId: string; authorName: string; role: string; model: string; phase: string; text: string; meta: Record<string, unknown> }) =>
    store.appendStudioMessage({
      projectId: ids.projectId,
      initiativeId: ids.initiativeId,
      authorId: input.authorId,
      authorKind: 'agent',
      authorName: input.authorName,
      role: input.role,
      provider: 'fake',
      model: input.model,
      text: input.text,
      meta: { phase: input.phase, ...input.meta },
    });

  post({
    authorId: 'agent:pm',
    authorName: 'Product Lead',
    role: 'scope',
    model: brief.model,
    phase: 'scope',
    text: "The real product here isn't the chart, it's answering \"where do my visitors drop off this week?\", so I've scoped v1 to cookie-free, strictly ordered 2–5 step funnels over 7d and 30d windows, and nothing more. Two flaws worth knowing: a visitor who signs up after midnight UTC falls out of the funnel because the salt rotates, so we should say that in the UI instead of hiding it; and without enforced step order, deep links straight to Checkout quietly inflate conversion. That second one needs your call, so it's waiting in your Inbox with a recommendation to enforce order. I'd also like to know what drop-off change would make you act this week.",
    meta: {
      railUpdate: { tab: 'scope', label: 'Updated Scope', detail: '6 bases checked · 1 decision' } satisfies RailUpdateMeta,
      scopeBrief: brief,
      receipt: demoReceipt({ sessionId: scopeSession, model: brief.model, inputTokens: 4_120, outputTokens: 690, cacheReadTokens: 3_050, durationMs: 6_400 }),
    },
  });
  post({
    authorId: 'agent:architect',
    authorName: 'Architect',
    role: 'architecture',
    model: draft.model,
    phase: 'architecture',
    text: "The design holds together as three layers that only depend downward: the session hash, the ordered funnel query, then the panel. Salt rotation stays inside the hash module so nothing else ever touches a hash. I applied three cuts (7d and 30d presets only, a hard five-step cap, and picking steps from existing event names instead of building a funnel builder), which is what keeps a 20k-event query under 250ms without materialized views. The \"biggest drop\" callout is drafted but switched off; turn it on if you want it in v1. Before you approve, make sure the Playwright-against-SQLite check is a proof you'd actually trust.",
    meta: {
      railUpdate: { tab: 'spec', label: 'Drafted Architecture', detail: '3 tasks · 3 cuts applied · Decoupled' } satisfies RailUpdateMeta,
      architectureDraft: draft,
      receipt: demoReceipt({
        sessionId: archSession,
        model: draft.model,
        inputTokens: 2_310,
        outputTokens: 1_480,
        cacheReadTokens: 1_200,
        durationMs: 14_200,
        toolsUsed: ['read_file', 'grep'],
        toolCounts: { read_file: 6, grep: 3 },
        note: 'Carried forward locked Scope Brief (~0.6k tokens) · dropped 2 discovery messages (~4.2k tokens)',
      }),
    },
  });
  post({
    authorId: 'agent:second_opinion',
    authorName: 'Second Opinion',
    role: 'second_opinion',
    model: draft.secondOpinion!.model,
    phase: 'architecture',
    text: [
      "I agree it's decoupled, with one real gap and one extra cut. The draft assumes event timestamps are UTC; local-time stamps would misorder steps near midnight, so ingest should reject or normalize them. Keep all the percentage math in the query module too, or the panel quietly duplicates its rounding rules. I'd also ship one funnel per project, since nobody has shown a need for a saved list yet. That cut is suggested, not applied, so it's yours to apply or skip.",
      ...draft.secondOpinion!.warnings.map((w) => `> ${w}`),
    ].join('\n\n'),
    meta: {
      railUpdate: { tab: 'spec', label: 'Second Opinion', detail: '1 risk · 1 suggested cut' } satisfies RailUpdateMeta,
      secondOpinion: draft.secondOpinion,
      decisionIds: [],
      receipt: demoReceipt({
        sessionId: soSession,
        model: draft.secondOpinion!.model,
        inputTokens: 1_960,
        outputTokens: 410,
        durationMs: 5_100,
        note: 'Audited the Architecture draft only (~1.9k tokens)',
      }),
    },
  });
}

/**
 * A TAP log shaped like `node --test` output for the branch suite, long enough to be vaulted.
 * Test names are read from the real test file so the log matches the repo.
 */
function demoTapLog(): string {
  const names = [...(BRANCH_FILES['test/funnel.test.js'] ?? '').matchAll(/^test\('([^']+)'/gm)].map((m) => m[1] ?? '');
  const lines = ['TAP version 13'];
  names.forEach((name, i) => {
    lines.push(`# Subtest: ${name}`, `ok ${i + 1} - ${name}`, '  ---', `  duration_ms: ${(4 + i * 3.7).toFixed(3)}`, "  type: 'test'", '  ...');
  });
  lines.push(`1..${names.length}`, `# tests ${names.length}`, '# suites 0', `# pass ${names.length}`, '# fail 0', '# cancelled 0', '# skipped 0', '# todo 0');
  // Repeat the per-test detail so the raw log is large enough for ContextVault to hold it out of the window.
  const detail = names.flatMap((name, i) => Array.from({ length: 12 }, (_, k) => `# ${name} › assertion ${k + 1} passed (case ${i + 1})`));
  return [...lines, ...detail].join('\n');
}
