import type { ProviderKind } from '#shared';
import { countLines } from '#shared/attachment-text';
import type { AgentRuntime, RuntimeAttachment, RuntimeTurnRequest, RuntimeTurnResult } from './types.ts';

export type FakeResponder = (req: RuntimeTurnRequest) => Promise<string> | string;

/** `AL_FAKE_LIVE=1` paces each turn over about 3 seconds, with tool calls, so live turns are visible in the demo. */
const LIVE_STEPS = 20;
const LIVE_STEP_MS = 110;
const LIVE_TOOL_MS = 400;
/** The calls a paced chat turn makes, when the caller offers that tool. Both only read. */
const LIVE_CALLS: Array<{ name: string; args: Record<string, unknown> }> = [
  { name: 'context_query', args: { query: 'decision' } },
  { name: 'context_query', args: { query: 'verification' } },
];

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Deterministic offline runtime for zero-cost testing and demo mode. */
export class FakeRuntime implements AgentRuntime {
  readonly id = 'fake';
  private responder?: FakeResponder;
  private readonly live: boolean;

  constructor(responder?: FakeResponder, live = process.env.AL_FAKE_LIVE === '1') {
    this.responder = responder;
    this.live = live;
  }

  supports(provider: ProviderKind): boolean {
    return provider === 'fake';
  }

  tierOf() {
    return 'owned' as const;
  }

  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const start = Date.now();
    const lastUserMessage = [...req.messages].reverse().find((m) => m.role === 'user');
    const lastUser = lastUserMessage?.content ?? '';
    const prompt = `${req.systemPrompt}\n${lastUser}`;

    let text: string;
    if (this.responder) {
      text = await this.responder(req);
    } else if (prompt.includes('SCOPE_BRIEF_SCHEMA')) {
      text = JSON.stringify(fakeScopeBrief(firstLine(lastUser)));
    } else if (prompt.includes('ARCHITECTURE_DRAFT_SCHEMA')) {
      text = JSON.stringify(fakeArchitectureDraft(firstLine(lastUser)));
    } else if (prompt.includes('SECOND_OPINION_SCHEMA')) {
      text = JSON.stringify(fakeSecondOpinion());
    } else if (prompt.includes('DEEPEN_JSON_SCHEMA')) {
      text = JSON.stringify({
        proInsight: 'Top engineers would validate the end-to-end invariant and failure recovery path first rather than adding extra abstraction layers.',
        rawestMaterial: 'The actual repository source files, SQLite schema, git diff, and failing test output rather than prose summaries.',
        methodsAndTools: ['Playwright E2E verification', 'SQLite EXPLAIN QUERY PLAN', 'strict TypeScript typecheck', 'isolated git worktree checks'],
        externalOracle: 'Automated test suite + headless Playwright flow asserting zero console/network errors and clean round-trip state persistence.',
        rewrittenBrief: `Deliver the smallest decoupled vertical slice for: "${lastUser.slice(0, 120)}". Verify against an objective test + live browser oracle.`,
      });
    } else if (prompt.includes('AXIOMATIC_CHALLENGE_SCHEMA')) {
      text = JSON.stringify({
        matrixType: 'lower_triangular',
        axiomaticMatrix: [
          { fr: 'FR1: Persist domain state safely', dp: 'DP1: Local SQLite Store', affects: ['FR1'] },
          { fr: 'FR2: Execute isolated task changes', dp: 'DP2: Git Worktree + ACP Worker', affects: ['FR1', 'FR2'] },
          { fr: 'FR3: Surface high-leverage decisions', dp: 'DP3: Sacred Inbox Router', affects: ['FR1', 'FR3'] },
        ],
        couplingRisks: ['Keep UI rendering decoupled from runtime provider internals via typed snapshots.'],
        hiddenAssumptions: [
          'Assumes local git repository already has an origin remote if PR push is enabled.',
          'Assumes check commands exit non-zero on failure.',
        ],
        simplicityCuts: [
          'Drop speculative plugin hooks until two concrete consumers require them.',
          'Start with 2-level Initiatives → Tasks rather than deep nested hierarchies.',
        ],
        verdict: 'simplify',
        summary: 'Core architecture is cleanly lower-triangular; cut speculative abstractions and lock the verification oracle before building.',
      });
    } else if (prompt.includes('DIFFMAP_JSON_SCHEMA')) {
      text = JSON.stringify(fakeDiffmap(lastUser));
    } else if (prompt.includes('REVIEW_VERDICT_SCHEMA')) {
      text = JSON.stringify({
        verdict: 'approve',
        intentScore: 5,
        simplicityScore: 5,
        summary: 'Matches user intent cleanly, stays minimal, and follows TigerStyle explicit bounds.',
        findings: [
          {
            severity: 'info',
            category: 'simplicity',
            message: 'Clean, focused diff with zero speculative abstractions.',
          },
        ],
      });
    } else {
      const attached = lastUserMessage?.attachments ?? [];
      text = attached.length > 0 ? `${describeAttachments(attached)}\n\n${fakeChatReply()}` : fakeChatReply();
    }

    if (req.signal?.aborted) throw new Error('aborted');
    const toolCalls = this.live ? await playLive(req, text) : [];
    if (req.signal?.aborted) throw new Error('aborted');
    if (process.env.AL_DEMO === '1') {
      const note = await writeDemoWorkerNote(req, lastUser);
      if (note) toolCalls.push(note);
    }
    if (req.signal?.aborted) throw new Error('aborted');
    if (!this.live) req.onTextDelta?.(text);
    const inputTokens = Math.max(50, Math.ceil(prompt.length / 4));
    const outputTokens = Math.max(20, Math.ceil(text.length / 4));

    return {
      text,
      provider: 'fake',
      model: req.model || 'fake-studio-v2',
      tier: 'owned',
      family: 'fake',
      usage: { inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, usageSource: 'estimated' },
      toolCalls,
      durationMs: Date.now() - start,
    };
  }
}

/** Plays the turn as a live one: tool calls first, then the text in LIVE_STEPS chunks. */
async function playLive(req: RuntimeTurnRequest, text: string): Promise<RuntimeTurnResult['toolCalls']> {
  const toolCalls: RuntimeTurnResult['toolCalls'] = [];
  for (const { name, args } of LIVE_CALLS) {
    if (req.signal?.aborted) throw new Error('aborted');
    const tool = req.tools?.find((t) => t.name === name);
    if (!tool) continue;
    const detail = { id: `fake-${toolCalls.length + 1}`, input: args };
    req.onToolEvent?.({ phase: 'start', name, args, ...detail });
    await pause(LIVE_TOOL_MS);
    if (req.signal?.aborted) {
      // Every call that starts also ends, on a stop too.
      req.onToolEvent?.({ phase: 'end', name, args, ...detail, status: 'cancelled' });
      throw new Error('aborted');
    }
    const result = await executeReported(req, tool, args, { name, ...detail });
    toolCalls.push({ name, args, result });
  }
  const size = Math.ceil(text.length / LIVE_STEPS);
  for (let at = 0; at < text.length; at += size) {
    await pause(LIVE_STEP_MS);
    req.onTextDelta?.(text.slice(at, at + size));
  }
  return toolCalls;
}

/**
 * Runs a started call and reports its end however it ends: `completed`, else `cancelled` on a stop, else `failed` (the
 * error is rethrown). Every call that starts also ends.
 */
async function executeReported(
  req: RuntimeTurnRequest,
  tool: { execute: (args: Record<string, unknown>) => Promise<string> | string },
  args: Record<string, unknown>,
  detail: { name: string; id: string; kind?: string; input: Record<string, unknown> },
): Promise<string> {
  let result: string | undefined;
  try {
    result = await tool.execute(args);
    return result;
  } finally {
    if (result !== undefined) req.onToolEvent?.({ phase: 'end', args, result, ...detail, output: result, status: 'completed' });
    else req.onToolEvent?.({ phase: 'end', args, ...detail, status: req.signal?.aborted ? 'cancelled' : 'failed' });
  }
}

/** Where a demo worker writes: one note per task, so tasks built in parallel never touch the same file. */
export const DEMO_WORKER_NOTES_DIR = 'demo-worker-notes';
const DEMO_SLUG_MAX_CHARS = 60;

/** The task a Build worker brief names on its first line (`# Task: <title> (<track> track)`), or null. */
function briefTaskTitle(brief: string): string | null {
  const m = /^# Task: (.+) \([a-z]+ track\)$/m.exec(brief);
  return m ? m[1]!.trim() : null;
}

/** The note a demo worker writes for `title`: `demo-worker-notes/<slug>.md`. */
export function demoWorkerNotePath(title: string | null): string {
  const slug = (title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, DEMO_SLUG_MAX_CHARS)
    .replace(/-+$/, '');
  return `${DEMO_WORKER_NOTES_DIR}/${slug || 'task'}.md`;
}

/**
 * Demo mode (`AL_DEMO=1`) only: a turn offered `write_file` is a Build worker's, and the simulator writes a small,
 * deterministic note through it so the run has a real diff to commit, review and merge. Each further turn on the same
 * task (rework) appends one revision line, so it changes the file again. Null when the turn is not a worker's.
 */
async function writeDemoWorkerNote(req: RuntimeTurnRequest, brief: string): Promise<RuntimeTurnResult['toolCalls'][number] | null> {
  const write = req.tools?.find((t) => t.name === 'write_file');
  if (!write) return null;
  const title = briefTaskTitle(brief);
  const notePath = demoWorkerNotePath(title);
  let previous = '';
  const read = req.tools?.find((t) => t.name === 'read_file');
  if (read) {
    try {
      previous = await read.execute({ path: notePath });
    } catch {
      previous = ''; // no note yet
    }
  }
  const revision = (previous.match(/^- Revision \d+$/gm)?.length ?? 0) + 1;
  const content = previous
    ? `${previous.replace(/\n*$/, '\n')}- Revision ${revision}\n`
    : [`# ${title ?? 'Demo task'}`, '', 'Written by the offline simulator in demo mode so this run has a real change.', '', `- Revision ${revision}`, ''].join('\n');
  const args = { path: notePath, content };
  const detail = { id: 'fake-demo-note', kind: 'edit', input: { path: notePath } };
  req.onToolEvent?.({ phase: 'start', name: write.name, args, ...detail });
  const result = await executeReported(req, write, args, { name: write.name, ...detail });
  return { name: write.name, args, result };
}

/** Stops (and excerpts) a simulated walkthrough has at most: one per changed file. */
const FAKE_DIFFMAP_MAX_STOPS = 3;
const FAKE_EXCERPT_MAX_LINES = 12;

/**
 * A walkthrough of the diff the Diffmap prompt carries (its `Changed files:` line and `Diff:` section): one stop per
 * changed file, each excerpting the new lines of the file's first hunk, so a simulated build's walkthrough points at
 * lines that are really in its diff. A file whose hunk is not in the (clipped) diff gets a stop without an excerpt.
 */
function fakeDiffmap(brief: string): Record<string, unknown> {
  const listed = /^Changed files: (.*)$/m.exec(brief)?.[1] ?? '(none)';
  const paths = listed === '(none)' ? [] : listed.split(', ').filter((p) => p !== '').slice(0, FAKE_DIFFMAP_MAX_STOPS);
  const diff = brief.slice(brief.indexOf('Diff:\n') + 1);
  const nodes = paths.map((path, i) => {
    const span = firstHunkSpan(diff, path);
    return {
      id: `change-${i + 1}`,
      title: path,
      kind: 'module',
      summary: `What the simulated worker changed in \`${path}\`.`,
      files: [{ path, ...(span ? { startLine: span.start, endLine: span.end } : {}), reason: 'Changed by this run' }],
      attention: i === 0 ? { kind: 'tradeoff', note: 'Written by the offline simulator, not a model: check that it is what the task asked for.' } : null,
      excerpts: span ? [{ path, side: 'new', start: span.start, end: span.end, caption: 'The first lines this run changed.' }] : [],
      questions: i === 0 ? ['Does this change meet every acceptance criterion of the task?'] : [],
    };
  });
  const label = (path: string) => path.replace(/"/g, "'");
  return {
    summary: paths.length > 0 ? `Simulated run: changed ${listed}.` : 'Simulated run: no files changed.',
    goals: ['Deliver the requested behavior with minimal surface area'],
    nonGoals: ['No unrelated refactors or premature abstractions'],
    mermaidDiagram: ['flowchart LR', '  Task["Task brief"]', ...paths.map((p, i) => `  Task --> F${i + 1}["${label(p)}"]`)].join('\n'),
    nodes,
  };
}

/** New-side lines of the first hunk of `path` in a unified diff (at most FAKE_EXCERPT_MAX_LINES), or null. */
function firstHunkSpan(diff: string, path: string): { start: number; end: number } | null {
  const section = diff.split(/^diff --git /m).find((s) => (s.split('\n')[0] ?? '').endsWith(` b/${path}`));
  const hunk = section ? /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/m.exec(section) : null;
  if (!hunk) return null;
  const start = Number(hunk[1]);
  const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
  if (start < 1 || count < 1) return null;
  return { start, end: start + Math.min(count, FAKE_EXCERPT_MAX_LINES) - 1 };
}

function firstLine(text: string): string {
  return (text.split('\n')[0] ?? '').replace(/^#\s*Initiative:\s*/, '').slice(0, 90);
}

/** Realistic Scope Brief covering all six ideation bases (SCOPE_BRIEF_SCHEMA). */
function fakeScopeBrief(title: string): Record<string, unknown> {
  return {
    chatReply: `The weakest part of "${title || 'this idea'}" is that it names a screen but not the decision that screen supports, so I'd fix the success measure before anything else. Build the smallest slice a user can verify in one session, behind a single default with hard input bounds, and push configuration, export and sharing out of v1. The full brief is in the Scope tab. Two calls are yours: should invalid input fail loudly or get skipped, and which number tells you v1 worked?`,
    summary: `Ship the smallest end-to-end slice of "${title}" that a user can verify in one session, with explicit bounds and no new dependencies.`,
    directions: [
      'Build the core flow first, behind a single sensible default instead of configuration knobs.',
      'Higher leverage: expose the result as a reusable data module so later views reuse it instead of re-querying.',
    ],
    flaws: [
      'The request names a UI but not the user decision it supports; without that, success is unmeasurable.',
      'Unbounded inputs (list sizes, time ranges) would make worst-case latency unknowable.',
    ],
    ossTools: [{ name: 'node:test', why: 'Built-in runner covers the verification needs without a new dependency.' }],
    priorities: {
      v1: ['Core data path with hard input bounds', 'One view showing the result', 'Automated verification check'],
      defer: ['Custom configuration', 'Export and sharing'],
    },
    assumptions: [
      'Single-user, local data; no multi-tenant isolation in v1.',
      'Existing check commands exit non-zero on failure.',
    ],
    openQuestions: [
      {
        id: 'q-failure-mode',
        question: 'On invalid input, should the operation fail loudly or skip the bad record?',
        why: 'Changes the error contract and the verification check.',
        options: [
          { id: 'fail', label: 'Fail fast with a clear error', consequence: 'Simpler invariants; caller must fix input', recommended: true },
          { id: 'skip', label: 'Skip and report skipped count', consequence: 'More forgiving; adds a reporting path' },
        ],
      },
      { id: 'q-success-metric', question: 'Which number tells you v1 worked?', why: 'Defines the Verification.', options: [] },
    ],
  };
}

/** Realistic single-pass Architecture draft (ARCHITECTURE_DRAFT_SCHEMA). */
function fakeArchitectureDraft(title: string): Record<string, unknown> {
  return {
    chatReply: `The shape holds up${title ? ` for "${title}"` : ''}: guard and bound the inputs, compute the result, then render it, with nothing pointing back up the chain, so each piece can be built and checked on its own. I cut configuration and export from v1 because nobody has asked for either yet. The spec and the three build tasks are in the Spec tab. The one thing I'd look at before approving is the verification check: is a passing bound-violation test and empty-input test the proof you would accept?`,
    specMarkdown: [
      `# ${title || 'Initiative'}`,
      '',
      '## Intent',
      'Deliver the v1 slice from the locked Scope Brief with bounded inputs and an objective check.',
      '',
      '## FR → DP',
      '| FR | DP |',
      '| --- | --- |',
      '| FR1: Validate and bound inputs | DP1: input guard module |',
      '| FR2: Compute the result | DP2: core query module (depends on DP1) |',
      '| FR3: Present the result | DP3: view (depends on DP2) |',
      '',
      '## Edge cases & bounds',
      '- Empty input returns an empty result, not an error.',
      '- Inputs above the hard cap are rejected before any work starts.',
    ].join('\n'),
    verification: 'npm test passes, including a bound-violation test and an empty-input test.',
    couplingStatus: 'decoupled',
    couplingSummary: 'Lower-triangular: DP1 → DP2 → DP3, no back-edges.',
    proposedTasks: [
      {
        id: 't-input-guard',
        title: 'Input guard with hard bounds',
        description: 'DP1: validate and bound all inputs; fail fast with typed errors.',
        track: 'quick',
        acceptanceCriteria: ['Rejects inputs above the cap', 'Accepts empty input'],
        verification: 'Unit tests for each bound',
        moduleTag: 'DP1',
        dependsOn: [],
      },
      {
        id: 't-core',
        title: 'Core computation module',
        description: 'DP2: compute the result over validated input.',
        track: 'feature',
        acceptanceCriteria: ['Matches ground truth on fixtures'],
        verification: 'Fixture-based ground-truth test',
        moduleTag: 'DP2',
        dependsOn: ['t-input-guard'],
      },
      {
        id: 't-view',
        title: 'Result view',
        description: 'DP3: render the result with empty, loading, and error states.',
        track: 'feature',
        acceptanceCriteria: ['Shows empty and error states'],
        verification: 'Browser check with zero console errors',
        moduleTag: 'DP3',
        dependsOn: ['t-core'],
      },
    ],
    simplicityCuts: [
      { id: 'cut-config', text: 'No user configuration in v1; one default.', rationale: 'No user has asked for a second setting yet.' },
      { id: 'cut-export', text: 'No export.', rationale: 'Deferred in the Scope Brief.' },
    ],
  };
}

/** Realistic cross-family audit (SECOND_OPINION_SCHEMA). */
function fakeSecondOpinion(): Record<string, unknown> {
  return {
    chatReply: `This holds up as decoupled. My one real push is that the draft silently assumes inputs arrive sorted by time; if they don't, the results are wrong and nothing errors. I'd also swap the loading skeleton for a plain loading line, since queries finish well under a second. The risk and the suggested cut are in the Spec tab. Your call is where sorting lives: I'd sort in the input guard, which costs a little time and spares every caller a contract.`,
    summary: 'Decoupled as drafted. One silent assumption about input ordering and one further cut.',
    couplingStatus: 'decoupled',
    couplingRisks: ['If the view formats numbers itself, DP3 duplicates DP2 rules; keep formatting in DP2.'],
    hiddenAssumptions: ['Assumes inputs arrive already sorted by time.'],
    simplicityCuts: [{ id: 'cut-loading-skeleton', text: 'Use a plain loading line instead of a skeleton.', rationale: 'Queries finish well under a second.' }],
    decisions: [
      {
        id: 'd-sort',
        question: 'Sort inputs in DP1, or require sorted input?',
        options: [
          { id: 'sort', label: 'Sort in DP1', consequence: 'O(n log n) cost, no caller contract', recommended: true },
          { id: 'require', label: 'Require sorted input', consequence: 'Faster; callers must guarantee order' },
        ],
      },
    ],
  };
}

/** What a chat reply says it was given: "I can see 2 attachments: diagram.png (image), notes.md (text, 12 lines)." */
export function describeAttachments(attachments: readonly RuntimeAttachment[]): string {
  const label = (a: RuntimeAttachment) => {
    if (a.kind === 'image') return 'image';
    if (a.kind === 'file') return 'PDF';
    if (a.kind === 'note') return 'not given';
    const lines = countLines(a.text);
    return `text, ${lines} ${lines === 1 ? 'line' : 'lines'}`;
  };
  const n = attachments.length;
  return `I can see ${n} ${n === 1 ? 'attachment' : 'attachments'}: ${attachments.map((a) => `${a.name} (${label(a)})`).join(', ')}.`;
}

/** Deterministic, concise colleague-style reply for an ordinary Studio chat turn. */
function fakeChatReply(): string {
  return [
    "Before we build anything, I'd question whether it needs configuration at all. One sensible default is easier to verify and easy to change once someone actually asks for a second setting.",
    '',
    "The bigger fork is failure: should a failure block and notify your Inbox right away, or retry once in a clean worktree first? Whichever you choose, I'd prove it with an automated test plus a live check, not by eyeballing.",
    '',
    'Settle those two and draft the Scope to lock v1.',
  ].join('\n');
}
