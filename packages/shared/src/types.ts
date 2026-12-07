import { z } from 'zod';
import type { MergeIntent, MergeStep } from './merge.ts';
import { MessageAttachmentIdsSchema, type MessageAttachment } from './attachments.ts';
import { PreviewSettingsSchema, type PreviewInfo } from './preview.ts';
import type { SideChatMessage, SideTurn } from './sideChats.ts';
import type { TaskEvent } from './taskEvents.ts';

// ---------------------------------------------------------------------------
// Actors (collaboration-ready: never hardcoded to a single 'owner')
// ---------------------------------------------------------------------------
export const ActorSchema = z.object({
  id: z.string().min(1), // e.g. 'human:local', 'agent:pm', 'agent:architect', 'system'
  kind: z.enum(['human', 'agent', 'system']),
  name: z.string().min(1),
  role: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
});
export type Actor = z.infer<typeof ActorSchema>;

// ---------------------------------------------------------------------------
// Providers & Dual-Tier Runtime
// ---------------------------------------------------------------------------
export const RuntimeTierSchema = z.enum(['owned', 'managed_cli']);
export type RuntimeTier = z.infer<typeof RuntimeTierSchema>;

export const ProviderKindSchema = z.enum([
  'claude-acp',
  'codex-acp',
  'antigravity-acp',
  'opencode-acp',
  'pi-anthropic',
  'pi-openai',
  'pi-google',
  'pi-openrouter',
  'fake',
]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ModelFamilySchema = z.enum(['claude', 'openai', 'gemini', 'open', 'fake']);
export type ModelFamily = z.infer<typeof ModelFamilySchema>;

/**
 * Where a provider stands, in the order a user fixes it: `install` (its CLI is missing), `signIn` (installed but the
 * CLI, or the missing API key, says nobody is signed in), `attention` (installed but something else is wrong: the CLI
 * did not answer, or its ACP adapter cannot be started), `ready`.
 */
export type ProviderReadiness = 'ready' | 'install' | 'signIn' | 'attention';

/** What the vendor's own CLI (or the key store, for API providers) reports. `unknown` is never read as signed in or out. */
export type ProviderAuthStatus = 'authenticated' | 'unauthenticated' | 'unknown';

export interface ProviderStatus {
  id: ProviderKind;
  label: string;
  tier: RuntimeTier;
  family: ModelFamily;
  /** True exactly when `readiness === 'ready'`. */
  available: boolean;
  reason?: string;
  binaryPath?: string;
  defaultModel: string;
  models: string[];
  /** The vendor CLI was found (API providers: always true). */
  installed: boolean;
  /** What `<cli> --version` printed (first line), when it answered. */
  version?: string | null;
  /** Account state; `label` is what the CLI reports to show (e.g. an email or "ChatGPT"), never a credential. */
  auth?: { status: ProviderAuthStatus; label?: string | null };
  readiness: ProviderReadiness;
  setup?: ProviderSetupInfo;
}

/** What Settings can do for a provider, with the exact commands it would run. */
export interface ProviderSetupInfo {
  /** The vendor's official install command can be run from Settings (after the user confirms it). */
  canInstall: boolean;
  /** The vendor CLI's own sign-in can be driven from Settings. */
  canAuthenticate: boolean;
  /** The vendor CLI's own sign-out can be run from Settings. */
  canLogout?: boolean;
  /** The vendor's official CLI install command for this machine. */
  installCommand?: string;
  /** The pinned ACP adapter, `<package>@<version>`, when the provider runs through one. */
  adapterPackage?: string;
  /** The pinned adapter is installed under the app's tools folder. */
  adapterInstalled?: boolean;
  /** How the adapter starts now: its binary on PATH, the managed pinned install, or pinned `npx`; null: it cannot. */
  adapterSource?: 'path' | 'managed' | 'npx' | null;
  /** The command that installs the pinned adapter, when it can be installed from Settings. */
  adapterInstallCommand?: string;
}

/** One step of a sign-in flow, as the user sees it. */
export type ProviderAuthPhase = 'idle' | 'starting' | 'waiting' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';

/**
 * What the user does next in a sign-in flow: open a vendor link (and paste back the code its page shows, when
 * `acceptsCode`), enter a device code at a vendor link, or run a command in a terminal (no in-app flow).
 * Every URL here is `https:` on the vendor's own sign-in host.
 */
export type ProviderAuthInteraction =
  | { kind: 'browser'; url: string; acceptsCode: boolean; codeUrl?: string | null }
  | { kind: 'deviceCode'; url: string; userCode: string }
  | { kind: 'command'; command: string };

export interface ProviderAuthState {
  provider: ProviderKind;
  /** Names the current flow; `respond` and `cancel` must name it. Null before the first flow. */
  flowId: string | null;
  phase: ProviderAuthPhase;
  interaction: ProviderAuthInteraction | null;
  /** A short, user-facing line about the phase. Never holds a pasted code or any CLI credential. */
  message: string | null;
  updatedAt: string;
}

export type ProviderInstallTarget = 'cli' | 'adapter';
export type ProviderInstallPhase = 'idle' | 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface ProviderInstallState {
  provider: ProviderKind;
  target: ProviderInstallTarget | null;
  phase: ProviderInstallPhase;
  /** The exact command that is (or was) run. */
  command: string | null;
  message: string | null;
  /** The last lines the command printed (bounded, control sequences removed). */
  outputTail: string;
  updatedAt: string;
}

export interface AgentRoleConfig {
  role: 'pm' | 'architect' | 'designer' | 'orchestrator' | 'worker' | 'reviewer';
  label: string;
  provider: ProviderKind;
  model: string;
  family: ModelFamily;
}

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------
/** Longest worktree setup command a project can store (after trimming). */
export const SETUP_COMMAND_MAX = 500;

export const ProjectSettingsSchema = z.object({
  blueprintDir: z.string().default('.assembly-line'),
  defaultBranch: z.string().default('main'),
  checkCommands: z.array(z.string()).default([]),
  verifyUrl: z.string().optional(),
  playwrightEnabled: z.boolean().default(true),
  tigerStyleReview: z.boolean().default(true),
  autoMergePolicy: z.enum(['human_always', 'eligible_auto']).default('human_always'),
  protectedPaths: z.array(z.string()).default([
    'package.json',
    'package-lock.json',
    'migrations/**',
    '.github/**',
    '**/auth/**',
  ]),
  handoffThreshold: z.number().min(0.4).max(0.85).default(0.65),
  roles: z.record(z.string(), z.object({
    provider: ProviderKindSchema,
    model: z.string().min(1),
  })).default({}),
  /** How to run the app from a task's worktree; null = app preview is off. */
  preview: PreviewSettingsSchema.nullable().default(null),
  /**
   * Run once in each new task worktree before its worker starts (e.g. `npm ci`). Plain executable + arguments, no
   * shell; '' = none.
   */
  setupCommand: z.string().trim().max(SETUP_COMMAND_MAX).default(''),
});
export type ProjectSettings = z.infer<typeof ProjectSettingsSchema>;

export interface Project {
  id: string;
  name: string;
  description: string;
  repoPath: string;
  githubRepo: string | null;
  icon: string;
  color: string;
  settings: ProjectSettings;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Blueprint (Specs, Design Docs, Tech Architecture, Decision Log, Mockups)
// ---------------------------------------------------------------------------
export const BlueprintKindSchema = z.enum(['spec', 'design', 'tech', 'decisions', 'memory', 'map']);
export type BlueprintKind = z.infer<typeof BlueprintKindSchema>;

/** The kinds a project has one document of, named after its kind. */
export type SingleDocKind = 'memory' | 'map' | 'decisions';
export function isSingleDocKind(kind: BlueprintKind): kind is SingleDocKind {
  return kind === 'memory' || kind === 'map' || kind === 'decisions';
}

/** The file of a document made here, below the Blueprint directory. */
export function blueprintFile(kind: BlueprintKind, slug: string): string {
  return isSingleDocKind(kind) ? `${kind}.md` : `${kind}/${slug.replace(/[^a-z0-9-_]/gi, '-').toLowerCase()}.md`;
}

/** The file a document is written to, below the Blueprint directory: the one it came from or was written to, else its slug's. */
export function blueprintFileOf({ kind, slug, repoFilePath }: Pick<BlueprintDoc, 'kind' | 'slug' | 'repoFilePath'>): string {
  const [dir, name] = (repoFilePath ?? '').split(/[\\/]/).slice(-2);
  const own = !isSingleDocKind(kind) && dir === kind && name !== undefined && /.\.md$/.test(name);
  return own ? `${kind}/${name}` : blueprintFile(kind, slug);
}

/** Equal exactly when two files are the same one on a disk that ignores letter case. */
export function blueprintFileKey(file: string): string {
  return file.normalize('NFC').toLowerCase();
}

export interface BlueprintDoc {
  id: string;
  projectId: string;
  initiativeId: string | null;
  kind: BlueprintKind;
  slug: string;
  title: string;
  content: string;
  version: number;
  approvedVersion: number | null;
  repoFilePath: string | null;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BlueprintVersion {
  id: string;
  docId: string;
  version: number;
  content: string;
  summary: string;
  authorId: string;
  approved: boolean;
  createdAt: string;
}

export interface MockupScreen {
  id: string;
  projectId: string;
  docId: string;
  slug: string;
  title: string;
  html: string;
  version: number;
  approved: boolean;
  summary: string;
  authorId: string;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Studio: Initiatives, "Deeper, Not Bigger", Axiomatic Challenge Pass
// ---------------------------------------------------------------------------
export const InitiativeStatusSchema = z.enum([
  'framing',
  'challenged',
  'approved',
  'in_build',
  'shipped',
]);
export type InitiativeStatus = z.infer<typeof InitiativeStatusSchema>;

export const DeepenAnalysisSchema = z.object({
  proInsight: z.string(),
  rawestMaterial: z.string(),
  methodsAndTools: z.array(z.string()),
  externalOracle: z.string(),
  rewrittenBrief: z.string(),
  createdAt: z.string(),
  model: z.string(),
});
export type DeepenAnalysis = z.infer<typeof DeepenAnalysisSchema>;

export const AxiomaticRowSchema = z.object({
  fr: z.string(),
  dp: z.string(),
  affects: z.array(z.string()),
});

export const ChallengeReportSchema = z.object({
  challengerProvider: z.string(),
  challengerModel: z.string(),
  matrixType: z.enum(['diagonal', 'lower_triangular', 'coupled']),
  axiomaticMatrix: z.array(AxiomaticRowSchema),
  couplingRisks: z.array(z.string()),
  hiddenAssumptions: z.array(z.string()),
  simplicityCuts: z.array(z.string()),
  verdict: z.enum(['sound', 'simplify', 'rethink']),
  summary: z.string(),
  /** Explicit caveats, e.g. the challenge fell back to the lead's own model family or the simulator. */
  warnings: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type ChallengeReport = z.infer<typeof ChallengeReportSchema>;

export interface Initiative {
  id: string;
  projectId: string;
  title: string;
  intent: string;
  status: InitiativeStatus;
  phase: InitiativePhase;
  /** Gates the optional UI/UX phase. */
  hasUi: boolean;
  verificationOracle: string | null;
  scopeBrief: ScopeBrief | null;
  architectureDraft: ArchitectureDraft | null;
  /** Legacy (pre-pipeline) passes, kept readable so existing data never breaks. */
  deepen: DeepenAnalysis | null;
  challenge: ChallengeReport | null;
  /** Changes with everything an approval acts on. An approval and a plan edit name the one they were made on. */
  planRevision: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** Statuses an initiative only has once it was approved (older databases may lack the `build` phase). */
const APPROVED_STATUSES: ReadonlySet<InitiativeStatus> = new Set<InitiativeStatus>(['approved', 'in_build', 'shipped']);

export function isApproved(initiative: Pick<Initiative, 'phase' | 'status'>): boolean {
  return initiative.phase === 'build' || APPROVED_STATUSES.has(initiative.status);
}

/**
 * `StudioMessage.meta.railUpdate`: tells the chat that a structured phase call just updated the right rail
 * (Scope or Spec), so the message can show a one-click chip instead of reciting the structured fields.
 */
export const RailUpdateMetaSchema = z.object({
  tab: z.enum(['scope', 'spec']),
  label: z.string().min(1),
  detail: z.string().optional(),
});
export type RailUpdateMeta = z.infer<typeof RailUpdateMetaSchema>;

/**
 * `POST /api/initiatives/:id/messages`. Sending the same `clientId` again never stores the message twice. A message
 * has text, attachments (ids from `POST /api/attachments`), or both.
 */
export const StudioMessageInputSchema = z
  .object({
    text: z.string().trim().max(20_000),
    targets: z.array(z.enum(['pm', 'architect', 'designer'])).max(3).optional(),
    clientId: z.string().regex(/^[A-Za-z0-9-]{8,64}$/).optional(),
    attachments: MessageAttachmentIdsSchema.optional(),
  })
  .strict()
  .refine((m) => m.text !== '' || (m.attachments?.length ?? 0) > 0, { message: 'Write a message or attach something', path: ['text'] });
export type StudioMessageInput = z.infer<typeof StudioMessageInputSchema>;

/** The message is stored; `failed` says which reply could not be given. Repeating the request gives the missing ones. */
export interface StudioMessageResult {
  userMessage: StudioMessage;
  replies: StudioMessage[];
  failed: { authorId: string; error: string } | null;
}

export interface StudioMessage {
  id: string;
  projectId: string;
  initiativeId: string;
  seq: number;
  authorId: string;
  authorKind: 'human' | 'agent' | 'system';
  authorName: string;
  role: string | null;
  provider: string | null;
  model: string | null;
  text: string;
  /** What was sent with it, in order; absent when nothing was. */
  attachments?: MessageAttachment[];
  meta: Record<string, unknown>;
  createdAt: string;
}

// ---------------------------------------------------------------------------
// Plan & Build: Tasks, Diffmap Walkthroughs, Cross-Model Reviews
// ---------------------------------------------------------------------------
export const TaskTrackSchema = z.enum(['quick', 'feature', 'full']);
export type TaskTrack = z.infer<typeof TaskTrackSchema>;

export const TaskStatusSchema = z.enum([
  'backlog',
  'ready',
  'building',
  'verifying',
  'reviewing',
  'pr_open',
  'merged',
  'blocked',
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/** Where a reviewer should look hard at one stop of the walkthrough, and why. */
export const DiffmapAttentionSchema = z.object({
  kind: z.enum(['tradeoff', 'contract', 'product', 'risk', 'accessibility']),
  note: z.string(),
});
export type DiffmapAttention = z.infer<typeof DiffmapAttentionSchema>;

/** Lines `start..end` of one side of a changed file's diff (`new`: after the change, `old`: before it). */
export const DiffmapExcerptSchema = z.object({
  path: z.string(),
  side: z.enum(['new', 'old']),
  start: z.number().int().positive(),
  end: z.number().int().positive(),
  /** A model may send null for "no caption"; it is stored without one. */
  caption: z.string().nullish(),
});
export type DiffmapExcerpt = z.infer<typeof DiffmapExcerptSchema>;

/** Bounds of a stored walkthrough; what a model returns beyond them is cut by `normalizeDiffmap`. */
export const DIFFMAP_LIMITS = {
  maxNodes: 24,
  maxExcerptsPerNode: 6,
  maxExcerptLines: 40,
  maxQuestionsPerNode: 5,
  maxQuestionChars: 400,
  maxNoteChars: 800,
  maxCaptionChars: 300,
} as const;

/**
 * One stop of the reading tour. `attention`, `excerpts` and `questions` came later: a walkthrough stored without
 * them reads as having none.
 */
export const DiffmapNodeSchema = z.object({
  id: z.string(),
  title: z.string(),
  kind: z.enum(['module', 'api', 'ui', 'data', 'test', 'config']),
  summary: z.string(),
  files: z.array(z.object({
    path: z.string(),
    startLine: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    reason: z.string(),
  })),
  attention: DiffmapAttentionSchema.nullable().optional(),
  excerpts: z.array(DiffmapExcerptSchema).optional(),
  questions: z.array(z.string()).optional(),
});

export const DiffmapSchema = z.object({
  summary: z.string(),
  goals: z.array(z.string()),
  nonGoals: z.array(z.string()),
  mermaidDiagram: z.string(),
  /** In reading order: the core intent and risky or contract changes first, mechanical ones last. */
  nodes: z.array(DiffmapNodeSchema),
  generatedAt: z.string(),
  /** The commit the walkthrough was written for; it is stale once the task's head moves on. Null/absent: unknown. */
  headSha: z.string().nullable().optional(),
});
export type Diffmap = z.infer<typeof DiffmapSchema>;

export const ReviewFindingSchema = z.object({
  severity: z.enum(['info', 'warning', 'blocker']),
  category: z.enum(['intent', 'simplicity', 'tigerstyle', 'correctness', 'security', 'ux']),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  message: z.string(),
  suggestion: z.string().optional(),
});

export const ReviewVerdictSchema = z.object({
  id: z.string(),
  taskId: z.string(),
  reviewerProvider: z.string(),
  reviewerModel: z.string(),
  reviewerFamily: ModelFamilySchema,
  verdict: z.enum(['approve', 'request_changes', 'flag_human']),
  intentScore: z.number().min(1).max(5),
  simplicityScore: z.number().min(1).max(5),
  summary: z.string(),
  findings: z.array(ReviewFindingSchema),
  createdAt: z.string(),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export interface VerificationResult {
  command: string;
  kind: 'shell' | 'http' | 'playwright' | 'devtools';
  passed: boolean;
  /** True when the check could not run (e.g. tooling not installed). Never rendered as a pass. */
  skipped?: boolean;
  exitCode: number;
  summary: string;
  vaultHandle?: string;
  durationMs: number;
  ranAt: string;
}

export interface Task {
  id: string;
  projectId: string;
  initiativeId: string | null;
  title: string;
  description: string;
  track: TaskTrack;
  status: TaskStatus;
  acceptanceCriteria: string[];
  verificationOracle: string | null;
  dependsOn: string[];
  branch: string | null;
  worktreePath: string | null;
  prNumber: number | null;
  prUrl: string | null;
  ciStatus: 'none' | 'pending' | 'passed' | 'failed';
  changedFiles: string[];
  verifications: VerificationResult[];
  diffmap: Diffmap | null;
  reviews: ReviewVerdict[];
  /** Commit SHA the verification + cross-model review ran against; merges must match it exactly. */
  headSha: string | null;
  /** The commit `headSha` was measured against. The pair is what the task's diff shows and what comments belong to. */
  baseSha: string | null;
  /** A merge that was begun and whose outcome is not recorded yet; the task is busy until it is. */
  mergeIntent: MergeIntent | null;
  /** What is still to do after its merge. */
  mergeSteps: MergeStep[];
  blockedReason: string | null;
  retryCount: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Sacred Inbox: ONLY Decisions, Sign-offs, Blockers
// ---------------------------------------------------------------------------
export const InboxKindSchema = z.enum(['decision', 'signoff', 'blocker']);
export type InboxKind = z.infer<typeof InboxKindSchema>;

export const InboxOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  consequence: z.string(),
  recommended: z.boolean().optional(),
});
export type InboxOption = z.infer<typeof InboxOptionSchema>;

export const InboxPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('memory_proposal'),
    convention: z.string().min(1).max(600),
    rationale: z.string().max(1_200),
  }),
  /** A task's worktree setup command failed: the worker never ran, so the blocker is not feedback for one. */
  z.object({ type: z.literal('worktree_setup_failed') }),
]);
export type InboxPayload = z.infer<typeof InboxPayloadSchema>;

// ---------------------------------------------------------------------------
// Studio Pipeline: Scope → Architecture → UI/UX (optional) → Build
// ---------------------------------------------------------------------------
export const InitiativePhaseSchema = z.enum(['scope', 'architecture', 'design', 'build']);
export type InitiativePhase = z.infer<typeof InitiativePhaseSchema>;

/** TigerStyle bounds for every structured Studio artifact (model output and human edits alike). */
export const PIPELINE_LIMITS = {
  maxItems: 12,
  maxText: 2_000,
  maxLongText: 60_000,
  maxProposedTasks: 20,
  maxSimplicityCuts: 20,
  maxOptions: 4,
} as const;

const PText = z.string().trim().min(1).max(PIPELINE_LIMITS.maxText);
const PList = z.array(PText).max(PIPELINE_LIMITS.maxItems);
/** Stable ids for list items the user toggles or edits (cuts, tasks, questions). */
export const PipelineItemIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, 'id must be lowercase [a-z0-9_-], max 48 chars');

export const OssToolSchema = z.object({
  name: z.string().trim().min(1).max(120),
  why: PText,
});
export type OssTool = z.infer<typeof OssToolSchema>;

export const OpenQuestionSchema = z.object({
  id: PipelineItemIdSchema,
  question: PText,
  why: z.string().max(PIPELINE_LIMITS.maxText).default(''),
  /** 2–4 options make it a clickable Inbox Decision; fewer means it stays a question in the brief. */
  options: z.array(InboxOptionSchema).max(PIPELINE_LIMITS.maxOptions).default([]),
  /** Set by the server once the question is raised as an Inbox Decision. */
  decisionId: z.string().nullable().default(null),
});
export type OpenQuestion = z.infer<typeof OpenQuestionSchema>;

/** Phase 1 output: the six ideation bases, covered on every Scope draft. */
export const ScopeBriefSchema = z.object({
  summary: PText,
  directions: PList,
  flaws: PList,
  /** Empty means "none worth adding" (the key itself is always required). */
  ossTools: z.array(OssToolSchema).max(PIPELINE_LIMITS.maxItems),
  priorities: z.object({ v1: PList, defer: PList }),
  assumptions: PList,
  openQuestions: z.array(OpenQuestionSchema).max(PIPELINE_LIMITS.maxItems),
  createdAt: z.string(),
  model: z.string(),
});
export type ScopeBrief = z.infer<typeof ScopeBriefSchema>;

export const ProposedTaskSchema = z.object({
  id: PipelineItemIdSchema,
  title: z.string().trim().min(1).max(300),
  description: z.string().max(PIPELINE_LIMITS.maxText * 5),
  track: TaskTrackSchema,
  acceptanceCriteria: PList,
  verification: z.string().max(PIPELINE_LIMITS.maxText),
  enabled: z.boolean(),
  moduleTag: z.string().max(80).optional(),
  /** Ids of other proposed tasks this one builds on (lower-triangular order only). */
  dependsOn: z.array(PipelineItemIdSchema).max(PIPELINE_LIMITS.maxProposedTasks).default([]),
});
export type ProposedTask = z.infer<typeof ProposedTaskSchema>;

export const SimplicityCutSchema = z.object({
  id: PipelineItemIdSchema,
  text: PText,
  rationale: z.string().max(PIPELINE_LIMITS.maxText),
  /** true = the cut is in effect (scope removed); false = restored / not yet applied. */
  applied: z.boolean(),
  source: z.enum(['architect', 'second_opinion']),
});
export type SimplicityCut = z.infer<typeof SimplicityCutSchema>;

export const CouplingStatusSchema = z.enum(['decoupled', 'coupled']);
export type CouplingStatus = z.infer<typeof CouplingStatusSchema>;

export const SecondOpinionSchema = z.object({
  provider: z.string(),
  model: z.string(),
  family: z.string(),
  /** False when the audit ran on the lead's own family or the simulator: never a cross-family gate. */
  crossFamily: z.boolean(),
  summary: PText,
  couplingStatus: CouplingStatusSchema,
  couplingRisks: PList,
  hiddenAssumptions: PList,
  warnings: z.array(z.string()).default([]),
  createdAt: z.string(),
});
export type SecondOpinion = z.infer<typeof SecondOpinionSchema>;

/** Phase 2 output: one Architecture draft (depth, decoupling, cuts, verification, build modules). */
export const ArchitectureDraftSchema = z.object({
  specMarkdown: z.string().trim().min(1).max(PIPELINE_LIMITS.maxLongText),
  verification: z.string().trim().min(1).max(PIPELINE_LIMITS.maxText),
  couplingStatus: CouplingStatusSchema,
  couplingSummary: PText,
  proposedTasks: z.array(ProposedTaskSchema).min(1).max(PIPELINE_LIMITS.maxProposedTasks),
  simplicityCuts: z.array(SimplicityCutSchema).max(PIPELINE_LIMITS.maxSimplicityCuts),
  secondOpinion: SecondOpinionSchema.nullable().default(null),
  createdAt: z.string(),
  model: z.string(),
});
export type ArchitectureDraft = z.infer<typeof ArchitectureDraftSchema>;

/** Per-turn usage & activity receipt, stored in `StudioMessage.meta.receipt` on every agent message. */
export const TurnReceiptSchema = z.object({
  provider: z.string(),
  model: z.string(),
  tier: RuntimeTierSchema,
  sessionId: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  toolsUsed: z.array(z.string()),
  /** Calls per tool name; absent on receipts written before calls were counted. */
  toolCounts: z.record(z.string(), z.number().int().positive()).optional(),
  /** e.g. "Carried forward locked Scope Brief · dropped 4.2k discovery tokens". */
  note: z.string().optional(),
});
export type TurnReceipt = z.infer<typeof TurnReceiptSchema>;

/** One Studio model call in flight. `chat` streams its reply text; `structured` streams JSON, which is never shown. */
export interface Turn {
  turnId: string;
  initiativeId: string;
  /** The author its message will have, e.g. `agent:pm`. */
  authorId: string;
  kind: 'chat' | 'structured';
  startedAt: string;
}

/**
 * What a human may PATCH on an Initiative. `scopeBrief` / `architectureDraft` are shallow-merged over the
 * current value and the merged result is validated as a whole; server-written fields are never taken
 * from the client. `phase: 'build'` is only reachable through Approve.
 */
export const InitiativePlanPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(300),
    intent: z.string().trim().min(1).max(20_000),
    phase: InitiativePhaseSchema.exclude(['build']),
    hasUi: z.boolean(),
    verificationOracle: z.string().trim().min(1).max(PIPELINE_LIMITS.maxText).nullable(),
    scopeBrief: z.record(z.string(), z.unknown()).nullable(),
    architectureDraft: z.record(z.string(), z.unknown()).nullable(),
  })
  .partial()
  .strict();
export type InitiativePlanPatch = z.infer<typeof InitiativePlanPatchSchema>;

export const PlanRevisionSchema = z.string().min(1).max(64);

/** `PATCH /api/initiatives/:id`. `planRevision` is the plan the edit was made on; a patch that changes the plan needs it. */
export const InitiativePatchInputSchema = InitiativePlanPatchSchema.extend({ planRevision: PlanRevisionSchema.optional() });
export type InitiativePatchInput = z.infer<typeof InitiativePatchInputSchema>;

export interface InboxItem {
  id: string;
  projectId: string;
  kind: InboxKind;
  title: string;
  body: string;
  entityType: 'initiative' | 'blueprint' | 'task' | 'pr' | 'session';
  entityId: string;
  options: InboxOption[];
  /** Structured, server-written data the resolution acts on (e.g. a memory proposal's exact text). */
  payload: InboxPayload | null;
  status: 'open' | 'resolved' | 'dismissed';
  chosenOption: string | null;
  resolutionNote: string | null;
  requestedBy: string;
  resolvedBy: string | null;
  createdAt: string;
  resolvedAt: string | null;
}

// ---------------------------------------------------------------------------
// Context Engine & Visual /context Grid
// ---------------------------------------------------------------------------
export const ContextCategorySchema = z.enum([
  'system',
  'blueprint',
  'task',
  'conversation',
  'tools',
  'free',
]);
export type ContextCategory = z.infer<typeof ContextCategorySchema>;

export interface ContextItem {
  id: string;
  sessionId: string;
  category: Exclude<ContextCategory, 'free'>;
  label: string;
  preview: string;
  tokens: number;
  pinned: boolean;
  pruned: boolean;
  vaultHandle: string | null;
  filePath: string | null;
  epoch: number;
  createdAt: string;
}

export interface ContextCategoryStat {
  category: ContextCategory;
  tokens: number;
  percentage: number;
  itemCount: number;
}

export interface ContextSnapshot {
  sessionId: string;
  projectId: string;
  agentRole: string;
  provider: ProviderKind;
  model: string;
  tier: RuntimeTier;
  /** The context window: as the agent reported it when `usageSource` is `reported`, else as the runtime resolves it. */
  modelWindow: number;
  /** Tokens in the window: as the agent reported it when `usageSource` is `reported`, else the ledger's estimate. */
  usedTokens: number;
  freeTokens: number;
  /** `usedTokens / modelWindow`, bounded to 1: what the fill meter and the auto-handoff threshold read. */
  fillRatio: number;
  /**
   * `reported`: the agent itself reported its context use and window after its last turn in this epoch (ACP
   * `usage_update`); `estimated`: nothing was reported, and the figures are the ledger's estimate (~3.8 chars a token)
   * against the window the runtime resolves. Absent on snapshots from older servers (estimated).
   */
  usageSource?: 'reported' | 'estimated';
  /** The ledger's own estimate of what it recorded (the categories' sum), whichever `usageSource` is. */
  ledgerTokens?: number;
  /** When the reported figures were reported; absent when estimated. */
  reportedAt?: string;
  handoffThreshold: number;
  epoch: number;
  handoffCount: number;
  canSurgicalPrune: boolean;
  categories: ContextCategoryStat[];
  items: ContextItem[];
  updatedAt: string;
}

export interface HandoffPreview {
  sessionId: string;
  fromEpoch: number;
  toEpoch: number;
  compiledBrief: string;
  estimatedTokens: number;
  tokensSaved: number;
  pinnedItemCount: number;
  vaultHandleCount: number;
}

// ---------------------------------------------------------------------------
// Local Zero-Telemetry Observability
// ---------------------------------------------------------------------------
export interface ObsEvent {
  id: string;
  projectId: string;
  sessionId: string | null;
  kind: 'turn' | 'tool' | 'handoff' | 'prune' | 'review' | 'verify' | 'pr_merge' | 'decision';
  provider: string | null;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  durationMs: number;
  meta: Record<string, unknown>;
  createdAt: string;
}

export interface ProjectObservabilitySummary {
  totalTurns: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  cacheHitRatio: number;
  totalCostUsd: number;
  handoffCount: number;
  prunedTokensTotal: number;
  reviewCatchesByFamily: Record<string, number>;
  byProvider: Array<{
    provider: string;
    turns: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    costUsd: number;
  }>;
}

// ---------------------------------------------------------------------------
// WebSocket Live Events
// ---------------------------------------------------------------------------
export type ServerEvent =
  | { type: 'project.updated'; projectId: string }
  | { type: 'initiative.updated'; projectId: string; initiativeId: string }
  | { type: 'studio.message'; projectId: string; initiativeId: string; message: StudioMessage }
  | { type: 'studio.delta'; projectId: string; initiativeId: string; authorId: string; turnId: string; kind: Turn['kind']; delta: string }
  | { type: 'studio.turn'; projectId: string; initiativeId: string; turn: Turn; state: 'start' | 'end' }
  | { type: 'studio.tool'; projectId: string; initiativeId: string; turnId: string; phase: 'start' | 'end'; name: string }
  /** The model's reasoning in a `chat` turn, as it is written (where the provider sends it). */
  | { type: 'studio.thought'; projectId: string; initiativeId: string; turnId: string; delta: string }
  | { type: 'sidechat.updated'; projectId: string; initiativeId: string; sideChatId: string }
  | { type: 'sidechat.message'; projectId: string; initiativeId: string; sideChatId: string; message: SideChatMessage }
  | { type: 'sidechat.turn'; projectId: string; initiativeId: string; sideChatId: string; turn: SideTurn; state: 'start' | 'end' }
  | { type: 'sidechat.delta'; projectId: string; initiativeId: string; sideChatId: string; authorId: string; turnId: string; delta: string }
  | { type: 'sidechat.tool'; projectId: string; initiativeId: string; sideChatId: string; turnId: string; phase: 'start' | 'end'; name: string }
  | { type: 'sidechat.thought'; projectId: string; initiativeId: string; sideChatId: string; turnId: string; delta: string }
  | { type: 'blueprint.updated'; projectId: string; docId: string }
  | { type: 'task.updated'; projectId: string; taskId: string }
  | { type: 'inbox.updated'; projectId: string }
  | { type: 'context.updated'; projectId: string; sessionId: string; snapshot: ContextSnapshot }
  | { type: 'task.event'; projectId: string; taskId: string; event: TaskEvent }
  | { type: 'preview.updated'; projectId: string; taskId: string; preview: PreviewInfo }
  // Provider events belong to no project (`projectId: ''`, which names none): sign-in, install and status are machine-wide.
  | { type: 'provider.auth'; projectId: ''; provider: ProviderKind; state: ProviderAuthState }
  | { type: 'provider.install'; projectId: ''; provider: ProviderKind; state: ProviderInstallState }
  | { type: 'provider.updated'; projectId: ''; provider: ProviderKind };
