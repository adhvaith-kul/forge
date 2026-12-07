import {
  ArchitectureDraftSchema,
  ChallengeReportSchema,
  CouplingStatusSchema,
  DeepenAnalysisSchema,
  InboxOptionSchema,
  InvariantError,
  OpenQuestionSchema,
  PIPELINE_LIMITS,
  ScopeBriefSchema,
  SecondOpinionSchema,
  TaskTrackSchema,
  assert,
  blueprintFile,
  isApproved,
  type ArchitectureDraft,
  type BlueprintDoc,
  type ChallengeReport,
  type DeepenAnalysis,
  type Initiative,
  type InitiativePhase,
  type InitiativePlanPatch,
  type MockupScreen,
  type Project,
  type ProposedTask,
  type ProviderKind,
  type RailUpdateMeta,
  type ScopeBrief,
  type SecondOpinion,
  type SideChat,
  type SideChatMessage,
  type SideMessageResult,
  type SideTurn,
  type SimplicityCut,
  type StudioMessage,
  type StudioMessageResult,
  type Task,
  type TaskTrack,
  type Turn,
  type TurnReceipt,
} from '#shared';
import { BlueprintWriter, type SaveBlueprintInput } from '#blueprint';
import { estimateTokens, modelContextWindow, type ContextEngine } from '#context';
import type { ModelInput, RuntimeAttachment, RuntimeRegistry, RuntimeToolSpec, RuntimeTurnRequest, RuntimeTurnResult } from '#runtime';
import type { AgentSessionRow, Store } from '#store';
import { z } from 'zod';
import {
  ARCHITECTURE_DRAFT_PROMPT,
  AXIOMATIC_CHALLENGE_PROMPT,
  DEEPEN_PROMPT,
  ROLE_PROMPTS,
  SCOPE_BRIEF_PROMPT,
  SECOND_OPINION_PROMPT,
} from './prompts.ts';
import { attachmentReference } from '#shared/attachment-text';
import { attachmentLoader, type StoredAttachment } from './attachments.ts';
import { assemblePrompt, assertQuestionFits, promptBudget, type Prompt } from './prompt-budget.ts';
import { ROLE_NAMES, agentOf, earlierQuestion, readTargets, unseenBy, type StudioRole } from './questions.ts';
import type { RoleCall } from './role-call.ts';
import { SideChats, type SideChatHooks, type SideReply } from './side-chat.ts';
import { TurnsInFlight } from './turns.ts';

/** Who answers an un-mentioned chat message in each phase. */
const PHASE_LEAD: Record<InitiativePhase, StudioRole> = {
  scope: 'pm',
  architecture: 'architect',
  design: 'designer',
  build: 'architect',
};

/** Hard caps on what one structured call may raise into the Inbox (TigerStyle: nothing unbounded). */
/** The Scope Brief always covers these six bases (directions, flaws, OSS, priorities, assumptions, open questions). */
const SCOPE_BASES_COUNT = 6;
const MAX_SCOPE_DECISIONS = 4;
const MAX_SECOND_OPINION_DECISIONS = 3;
/** Most recent chat messages a specialist sees. */
const MAX_HISTORY_MESSAGES = 16;
/** Most recent messages a resumed session, which holds the rest, is sent of what it has not seen. */
const MAX_UNSEEN_MESSAGES = 200;
/** Distinct tool names one receipt lists, and the length of a tool name sent to clients. */
const MAX_RECEIPT_TOOLS = 100;
const MAX_TOOL_NAME = 200;

function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1));
  }
  return JSON.parse(candidate);
}

function asRecord(value: unknown): Record<string, unknown> {
  assert(typeof value === 'object' && value !== null && !Array.isArray(value), 'MODEL_OUTPUT_INVALID', 'Model output must be a JSON object');
  return value as Record<string, unknown>;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Lowercase kebab id; falls back to `${prefix}-${n}` when nothing usable remains. Deduped within `taken`. */
function normalizeId(raw: unknown, prefix: string, index: number, taken: Set<string>): string {
  const base =
    String(typeof raw === 'string' ? raw : '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '')
      .slice(0, 40) || `${prefix}-${index + 1}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'initiative'
  );
}

function bullets(items: readonly string[]): string {
  return items.map((i) => `- ${i}`).join('\n');
}

/** How many messages the newest `max` leave out. */
function beyond(messages: readonly unknown[], max: number): number {
  return Math.max(0, messages.length - max);
}

function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * The conversational reply a structured phase call returns in `chatReply`. It is what the Studio chat shows;
 * the structured fields fill the right rail. Empty, missing, or non-string falls back to the call's own summary.
 */
function chatReplyOf(raw: Record<string, unknown>, fallback: string): string {
  const reply = typeof raw.chatReply === 'string' ? raw.chatReply.trim() : '';
  return (reply || fallback).slice(0, PIPELINE_LIMITS.maxLongText);
}

/** Builds the per-turn usage & activity receipt stored on every agent StudioMessage. */
export function buildTurnReceipt(result: RuntimeTurnResult, sessionId: string, note?: string): TurnReceipt {
  const counts = new Map<string, number>();
  for (const { name } of result.toolCalls) {
    if (counts.has(name) || counts.size < MAX_RECEIPT_TOOLS) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const combinedNote = [note, result.modelNote].filter((s): s is string => Boolean(s && s.trim())).join(' · ');
  return {
    provider: result.provider,
    model: result.model,
    tier: result.tier,
    sessionId,
    inputTokens: Math.max(0, Math.round(result.usage.inputTokens)),
    outputTokens: Math.max(0, Math.round(result.usage.outputTokens)),
    cacheReadTokens: Math.max(0, Math.round(result.usage.cacheReadTokens)),
    costUsd: Math.max(0, result.usage.costUsd),
    durationMs: Math.max(0, Math.round(result.durationMs)),
    toolsUsed: [...counts.keys()],
    toolCounts: Object.fromEntries(counts),
    ...(combinedNote ? { note: combinedNote } : {}),
  };
}

/** Markdown rendering of a Scope Brief, carried forward as context to later phases (the chat shows `chatReply`, not this). */
export function renderScopeBrief(brief: ScopeBrief): string {
  const sections: string[] = [`### Scope\n${brief.summary}`];
  if (brief.directions.length) sections.push(`**Directions**\n${bullets(brief.directions)}`);
  if (brief.flaws.length) sections.push(`**Flaws & blind spots**\n${bullets(brief.flaws)}`);
  sections.push(
    `**Open-source check**\n${brief.ossTools.length ? bullets(brief.ossTools.map((t) => `${t.name}: ${t.why}`)) : '- None worth adding.'}`,
  );
  sections.push(`**v1**\n${bullets(brief.priorities.v1)}`);
  if (brief.priorities.defer.length) sections.push(`**Deferred**\n${bullets(brief.priorities.defer)}`);
  if (brief.assumptions.length) sections.push(`**Assumptions**\n${bullets(brief.assumptions)}`);
  if (brief.openQuestions.length) {
    sections.push(
      `**Open questions**\n${bullets(brief.openQuestions.map((q) => `${q.question}${q.decisionId ? ' (Decision in Inbox)' : ''}`))}`,
    );
  }
  return sections.join('\n\n');
}

/**
 * The locked spec written to `.assembly-line/`: the architect's markdown plus the user's current
 * Verification, enabled build modules, and simplicity-cut toggles. Deterministic in the draft.
 */
export function composeSpecMarkdown(draft: ArchitectureDraft): string {
  const parts = [draft.specMarkdown.trim(), `## Verification\n${draft.verification}`];
  const enabled = draft.proposedTasks.filter((t) => t.enabled);
  if (enabled.length) {
    parts.push(
      `## Build Modules\n${bullets(enabled.map((t) => `${t.moduleTag ? `[${t.moduleTag}] ` : ''}${t.title}${t.verification ? ` (verify: ${t.verification})` : ''}`))}`,
    );
  }
  const applied = draft.simplicityCuts.filter((c) => c.applied);
  if (applied.length) parts.push(`## Simplicity Cuts (out of scope)\n${bullets(applied.map((c) => (c.rationale ? `${c.text} (${c.rationale})` : c.text)))}`);
  // An architect cut the user restored is back in scope; an un-applied Second Opinion cut is only a suggestion.
  const restored = draft.simplicityCuts.filter((c) => !c.applied && c.source === 'architect');
  if (restored.length) parts.push(`## Restored (back in scope)\n${bullets(restored.map((c) => c.text))}`);
  return parts.join('\n\n');
}

/** Proposed tasks must have unique ids and depend only on EARLIER tasks (lower-triangular build order). */
export function assertProposedTaskOrder(tasks: readonly ProposedTask[]): void {
  const seen = new Set<string>();
  for (const t of tasks) {
    assert(!seen.has(t.id), 'ARCH_TASK_DUPLICATE', `Duplicate proposed task id "${t.id}"`);
    for (const dep of t.dependsOn) {
      assert(seen.has(dep), 'ARCH_TASK_ORDER', `Task "${t.id}" depends on "${dep}", which is not an earlier task`);
    }
    seen.add(t.id);
  }
}

function assertUniqueCutIds(cuts: readonly SimplicityCut[]): void {
  const ids = new Set(cuts.map((c) => c.id));
  assert(ids.size === cuts.length, 'ARCH_CUT_DUPLICATE', 'Simplicity cut ids must be unique');
}

const SecondOpinionOutputSchema = z.object({
  summary: z.string().trim().min(1).max(PIPELINE_LIMITS.maxText),
  couplingStatus: CouplingStatusSchema,
  couplingRisks: z.array(z.string()).max(PIPELINE_LIMITS.maxItems).default([]),
  hiddenAssumptions: z.array(z.string()).max(PIPELINE_LIMITS.maxItems).default([]),
  simplicityCuts: z
    .array(z.object({ id: z.unknown().optional(), text: z.string().trim().min(1), rationale: z.string().default('') }))
    .max(PIPELINE_LIMITS.maxItems)
    .default([]),
  decisions: z
    .array(
      z.object({
        id: z.unknown().optional(),
        question: z.string().trim().min(1).max(PIPELINE_LIMITS.maxText),
        options: z.array(InboxOptionSchema).max(PIPELINE_LIMITS.maxOptions).default([]),
      }),
    )
    .max(PIPELINE_LIMITS.maxItems)
    .default([]),
});

/** A task an approval is told to create, instead of the draft's. */
export interface ApprovedTaskInput {
  title: string;
  description?: string;
  track?: TaskTrack;
  acceptanceCriteria?: string[];
}

export interface StudioHooks extends SideChatHooks {
  /** Text of a `chat` turn as it is written; structured turns stream JSON and never call this. */
  onDelta?: (projectId: string, turn: Turn, delta: string) => void;
  onTurn?: (projectId: string, turn: Turn, state: 'start' | 'end') => void;
  onTool?: (projectId: string, turn: Turn, phase: 'start' | 'end', name: string) => void;
  /** The model's reasoning in a `chat` turn, as it is written (where its provider sends it). */
  onThought?: (projectId: string, turn: Turn, delta: string) => void;
  /** The same for a side chat's turn. */
  onSideThought?: (projectId: string, turn: SideTurn, delta: string) => void;
  onMessage?: (projectId: string, initiativeId: string, msg: StudioMessage) => void;
  onInitiativeUpdated?: (projectId: string, initiativeId: string) => void;
  onBlueprintUpdated?: (projectId: string, docId: string) => void;
  onInboxUpdated?: (projectId: string) => void;
  onContextUpdated?: (projectId: string, sessionId: string) => void;
}

/** Per-turn MCP endpoint for Tier 2 Studio agents (structurally the server's factory; studio never imports it). */
export type StudioMcpSessionFactory = (req: {
  projectId: string;
  actor: string;
  /** Whose session it is: an initiative's, or a side chat's. */
  initiativeId?: string;
  sideChatId?: string;
  /** The tools it is offered; all of them when absent. */
  tools?: readonly string[];
}) => {
  url: string;
  token: string;
  close: () => void;
};

/** Which agent session a role's calls belong to. */
interface SessionScope {
  agentRole: string;
  scopeType: 'initiative' | 'side_chat';
  scopeId: string;
}

const threadSession = (initiativeId: string, role: StudioRole): SessionScope => ({ agentRole: `studio:${role}`, scopeType: 'initiative', scopeId: initiativeId });
const sideSession = (sideChatId: string, role: StudioRole): SessionScope => ({ agentRole: `side:${role}`, scopeType: 'side_chat', scopeId: sideChatId });

export class StudioService {
  private readonly store: Store;
  private readonly runtime: RuntimeRegistry;
  private readonly context: ContextEngine;
  private readonly blueprint: BlueprintWriter;
  private readonly hooks: StudioHooks;
  private readonly getApiKeys: () => Partial<Record<string, string>>;
  private readonly createMcpSession?: StudioMcpSessionFactory;
  /** Initiatives whose plan a model call is writing; until it answers nothing else may change or approve that plan. */
  private readonly planWriters = new Set<string>();
  /** Human messages whose replies are on their way. */
  private readonly answering = new Set<string>();
  private readonly turns: TurnsInFlight<Turn>;
  private readonly sideChats: SideChats;
  /** What can stop the model calls in flight, by thread: an initiative's, or a side chat's. */
  private readonly initiativeAborts = new Map<string, Set<AbortController>>();
  private readonly sideChatAborts = new Map<string, Set<AbortController>>();
  /** The signal of each turn at work, by turn id: the one its model call is given. */
  private readonly turnSignals = new Map<string, AbortSignal>();

  constructor(deps: {
    store: Store;
    runtime: RuntimeRegistry;
    context: ContextEngine;
    /** The server's one Blueprint writer; by default this service has its own. */
    blueprint?: BlueprintWriter;
    hooks?: StudioHooks;
    getApiKeys?: () => Partial<Record<string, string>>;
    /** Provided by the server so Tier 2 ACP Studio agents get the Assembly Line MCP tools. */
    createMcpSession?: StudioMcpSessionFactory;
  }) {
    this.store = deps.store;
    this.runtime = deps.runtime;
    this.context = deps.context;
    this.hooks = deps.hooks ?? {};
    this.blueprint = deps.blueprint ?? new BlueprintWriter({ store: deps.store, onUpdated: deps.hooks?.onBlueprintUpdated });
    this.getApiKeys = deps.getApiKeys ?? (() => ({}));
    this.createMcpSession = deps.createMcpSession;
    this.turns = new TurnsInFlight((projectId, turn, state) => this.hooks.onTurn?.(projectId, turn, state));
    this.sideChats = new SideChats({
      store: this.store,
      hooks: this.hooks,
      answer: (initiative, chat, question, turn, call) => {
        const stop = new AbortController();
        return this.stoppable(this.sideChatAborts, chat.id, stop, () =>
          this.signalled(turn, stop, () => this.answerSideChat(initiative, chat, question, turn, call)),
        );
      },
      prepare: (initiative, chat, role, text, attachments) => {
        const load = attachmentLoader(this.store);
        return this.prepareTurn(initiative, role, sideSession(chat.id, role), text, attachments.map(load));
      },
    });
  }

  /** The project's turns in flight (not its side chats': see `listSideTurns`). */
  listTurns(projectId: string): Turn[] {
    return this.turns.list(projectId);
  }

  listSideTurns(projectId: string): SideTurn[] {
    return this.sideChats.listTurns(projectId);
  }

  /** Whether an agent is answering, drafting or writing a plan in the project, in its threads or its side chats. */
  hasActiveWork(projectId: string): boolean {
    return (
      this.turns.list(projectId).length > 0 ||
      this.sideChats.listTurns(projectId).length > 0 ||
      this.store.listInitiatives(projectId).some((i) => this.planWriters.has(i.id))
    );
  }

  /** A new side chat; without a role, the lead of the initiative's phase answers until the first question says otherwise. */
  createSideChat(initiativeId: string, role?: StudioRole): SideChat {
    const initiative = this.store.getInitiative(initiativeId);
    assert(initiative, 'INITIATIVE_NOT_FOUND', `Initiative ${initiativeId} not found`);
    return this.sideChats.create(initiative, role ?? PHASE_LEAD[initiative.phase]);
  }

  renameSideChat(sideChatId: string, title: string): SideChat {
    return this.sideChats.rename(sideChatId, title);
  }

  deleteSideChat(sideChatId: string): void {
    this.sideChats.delete(sideChatId);
  }

  sendSideMessage(input: { sideChatId: string; text: string; role?: StudioRole; clientId?: string; attachments?: string[] }): Promise<SideMessageResult> {
    return this.sideChats.send(input);
  }

  /** Runs one model call for an initiative as a turn (see `TurnsInFlight.run`). */
  private inTurn<T>(initiative: Initiative, authorId: string, kind: Turn['kind'], run: (turn: Turn) => Promise<T>): Promise<T> {
    const stop = new AbortController();
    return this.stoppable(this.initiativeAborts, initiative.id, stop, () =>
      this.turns.run(initiative.projectId, initiative.id, { initiativeId: initiative.id, authorId, kind }, (turn) => this.signalled(turn, stop, run)),
    );
  }

  /** Lets `stop` end the model calls of `work` until it is over. */
  private async stoppable<T>(aborts: Map<string, Set<AbortController>>, threadId: string, stop: AbortController, work: () => Promise<T>): Promise<T> {
    const stops = aborts.get(threadId) ?? new Set<AbortController>();
    stops.add(stop);
    aborts.set(threadId, stops);
    try {
      return await work();
    } finally {
      stops.delete(stop);
      if (stops.size === 0 && aborts.get(threadId) === stops) aborts.delete(threadId);
    }
  }

  /** Runs a turn's work with `stop` as the signal of its model calls. */
  private async signalled<T>(turn: Turn, stop: AbortController, work: (turn: Turn) => Promise<T>): Promise<T> {
    this.turnSignals.set(turn.turnId, stop.signal);
    try {
      return await work(turn);
    } finally {
      this.turnSignals.delete(turn.turnId);
    }
  }

  private stopAll(aborts: Map<string, Set<AbortController>>, threadId: string): { cancelled: boolean } {
    const running = [...(aborts.get(threadId) ?? [])].filter((stop) => !stop.signal.aborted);
    for (const stop of running) stop.abort();
    return { cancelled: running.length > 0 };
  }

  /**
   * Stops what the initiative's agents are answering or drafting: nothing of a stopped call is stored, and the turn
   * ends as any failed one. `cancelled` is false when nothing was running.
   */
  cancelInitiativeTurn(initiativeId: string): { cancelled: boolean } {
    return this.stopAll(this.initiativeAborts, initiativeId);
  }

  /** Stops what the side chat's role is answering (see `cancelInitiativeTurn`). */
  cancelSideChatTurn(sideChatId: string): { cancelled: boolean } {
    return this.stopAll(this.sideChatAborts, sideChatId);
  }

  /**
   * One model call of a turn. Stopped, the turn fails with `TURN_CANCELLED` whatever the runtime made of it: a text
   * it had written so far is never kept.
   */
  private async callModel(turn: Turn, request: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const signal = this.turnSignals.get(turn.turnId);
    const cancelled = () => new InvariantError('TURN_CANCELLED', 'Stopped before the reply was finished');
    if (signal?.aborted) throw cancelled();
    let result: RuntimeTurnResult;
    // A stopped call may still stream for a moment: nothing it says after the stop is passed on.
    const { onTextDelta, onThoughtDelta, onToolEvent } = request;
    const guarded: RuntimeTurnRequest = {
      ...request,
      signal,
      onTextDelta: onTextDelta && ((delta) => void (signal?.aborted || onTextDelta(delta))),
      onThoughtDelta: onThoughtDelta && ((delta) => void (signal?.aborted || onThoughtDelta(delta))),
      // A stop still ends the calls it cut short (the runtime settles them as `cancelled`), so none is left running.
      onToolEvent:
        onToolEvent && ((ev) => void ((signal?.aborted && !(ev.phase === 'end' && ev.status === 'cancelled')) || onToolEvent(ev))),
    };
    try {
      result = await this.runtime.runTurn(guarded);
    } catch (err) {
      throw signal?.aborted ? cancelled() : err;
    }
    if (signal?.aborted) throw cancelled();
    return result;
  }

  /** Reports a turn's tool calls by name. */
  private toolEvents(projectId: string, turn: Turn): RuntimeTurnRequest['onToolEvent'] {
    return (ev) => this.hooks.onTool?.(projectId, turn, ev.phase, ev.name.slice(0, MAX_TOOL_NAME));
  }

  private resolveRole(
    projectId: string,
    role: 'pm' | 'architect' | 'designer',
  ): { provider: ProviderKind; model: string } {
    const project = this.store.getProject(projectId);
    const configured = project?.settings.roles?.[role];
    if (configured) return configured;
    return { provider: 'fake', model: 'fake-studio-v2' };
  }

  private pickCrossFamilyChallenger(
    projectId: string,
    leadProvider: ProviderKind,
    leadModel?: string,
  ): { provider: ProviderKind; model: string } {
    const leadFamily = this.runtime.familyOf(leadProvider, leadModel);
    const project = this.store.getProject(projectId);
    const roles = project?.settings.roles ?? {};
    for (const key of ['architect', 'reviewer', 'pm', 'designer']) {
      const cfg = roles[key];
      if (cfg && this.runtime.familyOf(cfg.provider, cfg.model) !== leadFamily) {
        return cfg;
      }
    }
    return this.resolveRole(projectId, 'architect');
  }

  createInitiative(input: { projectId: string; title: string; intent: string; hasUi?: boolean; createdBy?: string }): Initiative {
    const initiative = this.store.createInitiative(input);
    this.store.appendStudioMessage({
      projectId: input.projectId,
      initiativeId: initiative.id,
      authorId: input.createdBy ?? 'human:local',
      authorKind: 'human',
      authorName: 'Founder',
      text: input.intent,
      meta: { phase: initiative.phase },
    });
    this.hooks.onInitiativeUpdated?.(input.projectId, initiative.id);
    return initiative;
  }

  /**
   * Posts a message to an initiative and runs the specialists it is for. Sent again with the same `clientId` it is
   * the same message, for the same recipients: only the replies it does not have yet are asked for.
   */
  async sendMessage(input: {
    initiativeId: string;
    text: string;
    targets?: StudioRole[];
    /** Identifies the message across retries. */
    clientId?: string;
    /** Uploads sent with it, in order (`POST /api/attachments`). */
    attachments?: string[];
    authorId?: string;
    authorName?: string;
  }): Promise<StudioMessageResult> {
    const initiative = this.store.getInitiative(input.initiativeId);
    assert(initiative, 'INITIATIVE_NOT_FOUND', `Initiative ${input.initiativeId} not found`);
    const project = this.store.getProject(initiative.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${initiative.projectId} not found`);

    // Pasted texts are not read here; a message that is sent back is, with its own.
    const thread = this.store.listStudioMessages(initiative.id, { pastedText: false });
    const listed = earlierQuestion(thread, input);
    const earlier = listed && this.store.attachments.fill([listed])[0]!;
    // Explicit targets, else @mentions, else the current phase's lead.
    const targets = readTargets(earlier) ?? [...new Set(input.targets?.length ? input.targets : this.parseMentions(input.text, PHASE_LEAD[initiative.phase]))];
    assert(!earlier || !this.answering.has(earlier.id), 'MESSAGE_IN_PROGRESS', 'This message is being answered');
    const answered = new Map(earlier ? thread.filter((m) => m.meta.replyTo === earlier.id).map((m) => [m.authorId, m]) : []);
    const taken = new Set(targets.map(agentOf).filter((authorId) => !answered.has(authorId)));
    // Uploads a new message takes must be there and free; a refusal below leaves them so, to be sent again.
    const attached: readonly StoredAttachment[] = earlier ? (earlier.attachments ?? []) : this.store.attachments.assertClaimable(input.attachments ?? []);
    const load = attachmentLoader(this.store);
    const given = attached.map(load);
    // Taken before any session is changed or the message checked: a request refused as busy has changed nothing. No
    // await between the checks above and this: two requests cannot both pass them.
    this.turns.take(project.id, initiative.id, taken);
    const replies: StudioMessage[] = [];
    let userMessage = earlier;
    // One stop for the whole message: it ends the reply at work and the ones still to come.
    const stop = new AbortController();
    const stops = this.initiativeAborts.get(initiative.id) ?? new Set<AbortController>();
    stops.add(stop);
    this.initiativeAborts.set(initiative.id, stops);
    try {
      // Each recipient's model, as checked here, is the one its reply uses.
      const calls = new Map<StudioRole, RoleCall>();
      for (const role of targets) {
        if (taken.has(agentOf(role))) calls.set(role, this.prepareTurn(initiative, role, threadSession(initiative.id, role), input.text.trim(), given));
      }
      userMessage ??= this.storeHumanMessage(initiative, input, targets);
      const question = userMessage;
      this.answering.add(question.id);
      for (const role of targets) {
        const authorId = agentOf(role);
        const reply = answered.get(authorId);
        if (reply) {
          replies.push(reply);
          continue;
        }
        try {
          assert(!stop.signal.aborted, 'TURN_CANCELLED', 'Stopped before the reply was started');
          const start = { initiativeId: initiative.id, authorId, kind: 'chat' as const };
          const call = calls.get(role)!;
          replies.push(
            await this.turns.answer(initiative.id, start, (turn) =>
              this.signalled(turn, stop, () => this.runSpecialistTurn(project.id, initiative, role, turn, question, call)),
            ),
          );
        } catch (err) {
          return { userMessage: question, replies, failed: { authorId, error: err instanceof Error ? err.message : String(err) } };
        }
        // Answered: free for other calls while the next recipient works.
        taken.delete(authorId);
        this.turns.release(initiative.id, [authorId]);
      }
      return { userMessage: question, replies, failed: null };
    } finally {
      stops.delete(stop);
      if (stops.size === 0 && this.initiativeAborts.get(initiative.id) === stops) this.initiativeAborts.delete(initiative.id);
      if (userMessage) this.answering.delete(userMessage.id);
      this.turns.release(initiative.id, taken);
    }
  }

  private storeHumanMessage(
    initiative: Initiative,
    input: { text: string; clientId?: string; attachments?: string[]; authorId?: string; authorName?: string },
    targets: StudioRole[],
  ): StudioMessage {
    const message = this.store.appendStudioMessage({
      projectId: initiative.projectId,
      initiativeId: initiative.id,
      authorId: input.authorId ?? 'human:local',
      authorKind: 'human',
      authorName: input.authorName ?? 'Founder',
      text: input.text.trim(),
      meta: { phase: initiative.phase, targets, ...(input.clientId === undefined ? {} : { clientId: input.clientId }) },
      attachmentIds: input.attachments ?? [],
    });
    this.hooks.onMessage?.(initiative.projectId, initiative.id, message);
    return message;
  }

  private parseMentions(text: string, fallback: StudioRole): StudioRole[] {
    const found: StudioRole[] = [];
    if (/@all\b/i.test(text)) return ['pm', 'architect', 'designer'];
    if (/@pm\b/i.test(text)) found.push('pm');
    if (/@(architect|arch|tl)\b/i.test(text)) found.push('architect');
    if (/@(designer|design)\b/i.test(text)) found.push('designer');
    return found.length > 0 ? found : [fallback];
  }

  /** A role's instructions for an initiative: its prompt, the plan, the Blueprint, and what its session carried over. */
  private roleSystemPrompt(initiative: Initiative, role: StudioRole, carriedOver: string): { systemPrompt: string; memoryDoc: BlueprintDoc | undefined } {
    const { projectId } = initiative;
    // The initiative's own docs are being co-authored here (drafts visible); every other doc is
    // read from its APPROVED snapshot only.
    const ownDocs = this.store.listBlueprintDocs(projectId).filter((d) => d.initiativeId === initiative.id && d.kind !== 'memory');
    const approvedDocs = this.store.listApprovedBlueprintDocs(projectId);
    const memoryDoc = approvedDocs.find((d) => d.kind === 'memory' && d.slug === 'memory');
    const ownIds = new Set(ownDocs.map((d) => d.id));
    const visibleDocs = [...ownDocs, ...approvedDocs.filter((d) => d.kind !== 'memory' && !ownIds.has(d.id))];

    const systemPrompt = [
      ROLE_PROMPTS[role],
      `## Initiative: ${initiative.title} (phase: ${initiative.phase})\nIntent: ${initiative.intent}`,
      initiative.scopeBrief
        ? `## ${initiative.phase === 'scope' ? 'Current' : 'Locked'} Scope Brief\n${renderScopeBrief(initiative.scopeBrief)}`
        : '',
      initiative.verificationOracle ? `## Verification\n${initiative.verificationOracle}` : '',
      memoryDoc?.content ? `## Project Memory (.assembly-line/memory.md)\n${memoryDoc.content}` : '',
      visibleDocs.length
        ? `## Blueprint Documents\n${visibleDocs.map((d) => `### [${d.kind}] ${d.title} (v${d.version}${ownIds.has(d.id) ? ', this initiative' : ', approved'})\n${d.content.slice(0, 2000)}`).join('\n\n')}`
        : '',
      carriedOver ? `## Carried-Over Working Context\n${carriedOver}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');
    return { systemPrompt, memoryDoc };
  }

  /** What a session brings into its next prompt besides the conversation (which comes from the thread). */
  private carriedOver(sessionId: string): string {
    return this.context.buildEpochContext(sessionId, { excludeCategories: ['system', 'conversation'] }).text;
  }

  /** The context window of the model a call uses: as the runtime resolves it, else guessed from the model's name. */
  private windowOf(provider: ProviderKind, model: string): number {
    return this.runtime.contextWindowOf?.(provider, model) ?? modelContextWindow(model);
  }

  /** How the model a call uses takes attachments, where that is known before the call. */
  private modelInputOf(provider: ProviderKind, model: string): ModelInput | null {
    return this.runtime.modelInputOf?.(provider, model) ?? null;
  }

  /** The model a role's call uses now, with its window and how it takes attachments. */
  private roleCall(projectId: string, role: StudioRole): RoleCall {
    const { provider, model } = this.resolveRole(projectId, role);
    return { provider, model, window: this.windowOf(provider, model), modelInput: this.modelInputOf(provider, model) };
  }

  /** A role's session as a call with this model uses it (made if there is none), with its model and window up to date. */
  private ensureRoleSession(project: Project, scope: SessionScope, call: RoleCall): AgentSessionRow {
    return this.context.ensureSession({
      projectId: project.id,
      ...scope,
      provider: call.provider,
      model: call.model,
      tier: this.runtime.tierOf(call.provider),
      handoffThreshold: project.settings.handoffThreshold,
      modelWindow: call.window,
    });
  }

  /**
   * Gets a role's session ready for the call that will answer a message, and refuses a message that call could not
   * hold. Run before the message is stored and its uploads claimed. A session that is due for handoff rotation is
   * rotated now, as the call would do first (`runRoleTurn` does not rotate again); a role without a session yet gets
   * none here. The check is against the prompt of a fresh session, with what the session carried over: that prompt is
   * the larger one, and a resumed CLI session can fall back to a fresh one. The caller has taken the role's author
   * first. Returns the model the role was checked against, which its call then uses (`runRoleTurn`).
   */
  private prepareTurn(initiative: Initiative, role: StudioRole, scope: SessionScope, text: string, attachments: readonly RuntimeAttachment[]): RoleCall {
    const project = this.store.getProject(initiative.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${initiative.projectId} not found`);
    const call = this.roleCall(project.id, role);
    const found = this.store.findSession(project.id, scope.scopeType, scope.scopeId, scope.agentRole);
    let carriedOver = '';
    if (found) {
      const session = this.ensureRoleSession(project, scope, call);
      if (this.context.shouldAutoRotate(session.id)) {
        this.context.rotateHandoff(session.id);
        this.hooks.onContextUpdated?.(project.id, session.id);
      }
      carriedOver = this.carriedOver(session.id);
    }
    const { systemPrompt } = this.roleSystemPrompt(initiative, role, carriedOver);
    assertQuestionFits(text, promptBudget(call.window, systemPrompt), attachments, call.modelInput);
    return call;
  }

  /**
   * One conversational call of a role: its prompt over the initiative and the Blueprint, with its own session,
   * context accounting and observability. The messages and what it may do are the caller's. The caller has run
   * `prepareTurn` for this role and message first (which rotates a session that is due), so nothing is rotated here,
   * and the call uses the model `prepareTurn` checked the message against (`call`), whatever the settings say now.
   */
  private async runRoleTurn(input: {
    project: Project;
    initiative: Initiative;
    role: StudioRole;
    /** The turn the call belongs to: what stops it. */
    turn: Turn;
    session: SessionScope;
    /** The model, as `prepareTurn` resolved it. */
    call: RoleCall;
    prompt: Prompt;
    /** Continues the CLI's own session (Tier 2) with what that session has not seen; absent = always a new one. */
    resumePrompt?: (sessionId: string) => Prompt;
    /** Besides `context_query`. */
    moreTools?: RuntimeToolSpec[];
    /** Opened for Tier 2 only, closed after the call. */
    openMcp?: () => ReturnType<StudioMcpSessionFactory> | undefined;
    onTextDelta: (delta: string) => void;
    onThoughtDelta?: (delta: string) => void;
    onToolEvent: RuntimeTurnRequest['onToolEvent'];
    obsMeta: Record<string, unknown>;
  }): Promise<{ result: RuntimeTurnResult; sessionId: string }> {
    const { project, initiative, role } = input;
    const projectId = project.id;
    const { call } = input;
    const { provider, model } = call;
    const tier = this.runtime.tierOf(provider);
    // Rotated, when it was due, by `prepareTurn` ("Compile, Don't Compact").
    const session = this.ensureRoleSession(project, input.session, call);
    // Tier 2: resume the CLI's own session if we have one (cleared by every handoff rotation).
    const resumeExternal = input.resumePrompt && tier === 'managed_cli' && session.externalSessionId ? session.externalSessionId : undefined;
    // Always assemble carried-over working context into systemPrompt: ACP skips systemPrompt when session/resume succeeds,
    // and uses it when falling back to session/new (e.g. if the CLI rejected a stale externalSessionId).
    const { systemPrompt, memoryDoc } = this.roleSystemPrompt(initiative, role, this.carriedOver(session.id));
    const budget = promptBudget(call.window, systemPrompt);
    const { modelInput } = call;
    // Each attachment of the question is read at most once, for the fresh and the resumed prompt alike.
    const load = attachmentLoader(this.store);

    const contextQuery: RuntimeToolSpec = {
      name: 'context_query',
      description: 'Query vaulted outputs or search stored context without bloating the window.',
      parameters: {
        type: 'object',
        properties: {
          handle: { type: 'string' },
          query: { type: 'string' },
          startLine: { type: 'number' },
          endLine: { type: 'number' },
        },
      },
      execute: (args) =>
        this.context.vault.query(
          projectId,
          {
            handle: typeof args.handle === 'string' ? args.handle : undefined,
            query: typeof args.query === 'string' ? args.query : undefined,
            startLine: typeof args.startLine === 'number' ? args.startLine : undefined,
            endLine: typeof args.endLine === 'number' ? args.endLine : undefined,
          },
          input.session.scopeType === 'side_chat' ? input.session.scopeId : null,
        ),
    };

    const mcp = tier === 'managed_cli' ? input.openMcp?.() : undefined;
    let result: RuntimeTurnResult;
    try {
      result = await this.callModel(input.turn, {
        provider,
        model,
        systemPrompt,
        messages: assemblePrompt(input.prompt, budget, load, modelInput),
        cwd: project.repoPath,
        // Studio specialists discuss; they never mutate the founder's checkout.
        permissionPolicy: 'read_only',
        externalSessionId: resumeExternal,
        resumeMessages: resumeExternal && input.resumePrompt ? assemblePrompt(input.resumePrompt(session.id), budget, load, modelInput) : undefined,
        mcpServerUrl: mcp?.url,
        mcpBearerToken: mcp?.token,
        apiKeys: this.getApiKeys(),
        tools: [contextQuery, ...(input.moreTools ?? [])],
        onTextDelta: input.onTextDelta,
        onThoughtDelta: input.onThoughtDelta,
        onToolEvent: input.onToolEvent,
      });
    } catch (err) {
      // An interrupted CLI session is never resumed: the retry starts a fresh one from the compiled brief.
      if (this.turnSignals.get(input.turn.turnId)?.aborted && this.store.getSession(session.id)?.externalSessionId) {
        this.store.updateSession(session.id, { externalSessionId: null });
      }
      throw err;
    } finally {
      mcp?.close();
    }
    if (input.resumePrompt && result.externalSessionId) {
      this.store.updateSession(session.id, { externalSessionId: result.externalSessionId });
    }

    // Record exact context accounting for the /context visual grid
    const existingItems = this.store.listContextItems(session.id, session.epoch);
    if (existingItems.length === 0) {
      this.context.recordItem({
        sessionId: session.id,
        category: 'system',
        label: `Role Prompt (${role.toUpperCase()})`,
        content: ROLE_PROMPTS[role],
        pinned: true,
      });
      if (memoryDoc?.content) {
        this.context.recordItem({
          sessionId: session.id,
          category: 'blueprint',
          label: 'Project Memory (.assembly-line/memory.md)',
          content: memoryDoc.content,
          pinned: true,
        });
      }
    }
    this.context.recordItem({
      sessionId: session.id,
      category: 'conversation',
      label: `${role.toUpperCase()} reply`,
      content: result.text,
    });
    // Recorded before the context is announced: the call's reported usage is part of what the snapshot shows.
    this.recordCall(projectId, session.id, 'turn', result, input.obsMeta);
    this.hooks.onContextUpdated?.(projectId, session.id);
    return { result, sessionId: session.id };
  }

  private async runSpecialistTurn(
    projectId: string,
    initiative: Initiative,
    role: StudioRole,
    turn: Turn,
    question: StudioMessage,
    call: RoleCall,
  ): Promise<StudioMessage> {
    const project = this.store.getProject(projectId)!;
    const { authorId } = turn;
    const thread = this.store.listStudioMessages(initiative.id, { pastedText: false });
    const carried = this.carryForward(initiative, thread);
    const { result, sessionId } = await this.runRoleTurn({
      project,
      initiative,
      role,
      turn,
      session: threadSession(initiative.id, role),
      call,
      prompt: { threads: [carried.messages.slice(-MAX_HISTORY_MESSAGES)], question, omitted: beyond(carried.messages, MAX_HISTORY_MESSAGES) },
      resumePrompt: (sessionId) => {
        const unseen = unseenBy(sessionId, authorId, thread);
        return { threads: [unseen.slice(-MAX_UNSEEN_MESSAGES)], question, omitted: beyond(unseen, MAX_UNSEEN_MESSAGES) };
      },
      openMcp: () => this.createMcpSession?.({ projectId, initiativeId: initiative.id, actor: authorId }),
      moreTools: [
        {
          name: 'request_decision',
          description: 'Surface a genuine product/architecture fork to the Sacred Inbox instead of guessing silently.',
          parameters: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              body: { type: 'string' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    id: { type: 'string' },
                    label: { type: 'string' },
                    consequence: { type: 'string' },
                    recommended: { type: 'boolean' },
                  },
                  required: ['id', 'label', 'consequence'],
                },
              },
            },
            required: ['title', 'body', 'options'],
          },
          execute: (args) => {
            const options = InboxOptionSchema.array().max(6).safeParse(args.options ?? []);
            assert(options.success, 'DECISION_BAD_OPTIONS', 'options must be [{ id, label, consequence, recommended? }] (max 6)');
            const item = this.store.createInboxItem({
              projectId,
              kind: 'decision',
              title: String(args.title ?? 'Decision needed').slice(0, 200),
              body: String(args.body ?? '').slice(0, 8_000),
              entityType: 'initiative',
              entityId: initiative.id,
              options: options.data,
              requestedBy: authorId,
            });
            this.hooks.onInboxUpdated?.(projectId);
            return `Created Inbox decision ${item.id}: ${item.title}`;
          },
        },
      ],
      onTextDelta: (delta) => this.hooks.onDelta?.(projectId, turn, delta),
      onThoughtDelta: (delta) => this.hooks.onThought?.(projectId, turn, delta),
      onToolEvent: this.toolEvents(projectId, turn),
      obsMeta: { scope: 'studio', role, initiativeId: initiative.id },
    });

    const msg = this.store.appendStudioMessage({
      projectId,
      initiativeId: initiative.id,
      authorId,
      authorKind: 'agent',
      authorName: ROLE_NAMES[role],
      role,
      provider: result.provider,
      model: result.model,
      text: result.text,
      meta: {
        phase: initiative.phase,
        turnId: turn.turnId,
        replyTo: question.id,
        /** The thread as far as this call was given it. */
        seenSeq: thread.at(-1)?.seq ?? 0,
        sessionId,
        usage: result.usage,
        receipt: buildTurnReceipt(result, sessionId, carried.note),
      },
    });
    this.hooks.onMessage?.(projectId, initiative.id, msg);
    return msg;
  }

  /**
   * A side chat's reply: the role over the main thread as it is now, then the side chat, the question last. Every call
   * is given all of that afresh (no resumed CLI session, which would miss what the main thread said since), and it can
   * only look things up: what the project's sessions and this side chat's own ones captured.
   */
  private async answerSideChat(initiative: Initiative, chat: SideChat, question: SideChatMessage, turn: SideTurn, call: RoleCall): Promise<SideReply> {
    const { role } = chat;
    const project = this.store.getProject(chat.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${chat.projectId} not found`);
    const carried = this.carryForward(initiative, this.store.listStudioMessages(initiative.id, { pastedText: false }));
    const { result, sessionId } = await this.runRoleTurn({
      project,
      initiative,
      role,
      turn,
      session: sideSession(chat.id, role),
      call,
      prompt: {
        threads: [carried.messages.slice(-MAX_HISTORY_MESSAGES), this.store.sideChats.messages(chat.id, { pastedText: false })],
        question,
        omitted: beyond(carried.messages, MAX_HISTORY_MESSAGES),
      },
      openMcp: () => this.createMcpSession?.({ projectId: project.id, sideChatId: chat.id, actor: agentOf(role), tools: ['context_query'] }),
      onTextDelta: (delta) => this.hooks.onSideDelta?.(project.id, turn, delta),
      onThoughtDelta: (delta) => this.hooks.onSideThought?.(project.id, turn, delta),
      onToolEvent: (ev) => this.hooks.onSideTool?.(project.id, turn, ev.phase, ev.name.slice(0, MAX_TOOL_NAME)),
      obsMeta: { scope: 'side_chat', role, initiativeId: initiative.id, sideChatId: chat.id },
    });
    return {
      authorName: ROLE_NAMES[role],
      provider: result.provider,
      model: result.model,
      text: result.text,
      meta: { sessionId, usage: result.usage, receipt: buildTurnReceipt(result, sessionId, carried.note) },
    };
  }

  // -------------------------------------------------------------------------
  // Pipeline: Scope → Architecture (+ optional Second Opinion) → UI/UX → Build
  // -------------------------------------------------------------------------

  /**
   * Phase context slimming. In Scope the whole transcript is live. Once a Scope Brief exists and the
   * initiative has moved on, the brief replaces discovery: only this phase's messages are carried.
   */
  private carryForward(
    initiative: Initiative,
    history: StudioMessage[],
  ): { messages: StudioMessage[]; note?: string } {
    if (initiative.phase === 'scope' || !initiative.scopeBrief) return { messages: history };
    const kept = history.filter((m) => m.meta.phase === initiative.phase);
    const dropped = history.length - kept.length;
    if (dropped === 0) return { messages: kept };
    const droppedTokens = history
      .filter((m) => m.meta.phase !== initiative.phase)
      .reduce((sum, m) => sum + estimateTokens(m.text), 0);
    return {
      messages: kept,
      note: `Carried forward locked Scope Brief · dropped ${dropped} earlier messages (~${formatTokens(droppedTokens)} tokens)`,
    };
  }

  /** Messages from the Scope phase (or with no phase: pre-pipeline data), i.e. the discovery transcript. */
  private discoveryMessages(initiativeId: string): StudioMessage[] {
    return this.store
      .listStudioMessages(initiativeId, { pastedText: false })
      .filter((m) => m.meta.phase === undefined || m.meta.phase === 'scope');
  }

  /**
   * One structured, fresh-context call (no resumed CLI session, no tools). Its cost is recorded at once, whatever
   * becomes of the answer; nothing of the answer is stored yet: `account` records its /context accounting, in the
   * unit that applies it.
   */
  private async runStructuredTurn(input: {
    project: Project;
    initiative: Initiative;
    agentRole: string;
    turn: Turn;
    provider: ProviderKind;
    model: string;
    systemPrompt: string;
    userContent: string;
    inputLabel: string;
    obsKind: 'turn' | 'review';
    obsMeta: Record<string, unknown>;
  }): Promise<{ result: RuntimeTurnResult; sessionId: string; account: () => void }> {
    const { project, initiative } = input;
    const tier = this.runtime.tierOf(input.provider);
    let session = this.context.ensureSession({
      projectId: project.id,
      agentRole: input.agentRole,
      scopeType: 'initiative',
      scopeId: initiative.id,
      provider: input.provider,
      model: input.model,
      tier,
      handoffThreshold: project.settings.handoffThreshold,
      modelWindow: this.windowOf(input.provider, input.model),
    });
    if (this.context.shouldAutoRotate(session.id)) {
      this.context.rotateHandoff(session.id);
      session = this.store.getSession(session.id)!;
    }

    const result = await this.callModel(input.turn, {
      provider: input.provider,
      model: input.model,
      systemPrompt: input.systemPrompt,
      messages: [{ role: 'user', content: input.userContent }],
      cwd: project.repoPath,
      permissionPolicy: 'read_only',
      apiKeys: this.getApiKeys(),
      onToolEvent: this.toolEvents(project.id, input.turn),
    });
    this.recordCall(project.id, session.id, input.obsKind, result, { scope: 'studio', initiativeId: initiative.id, ...input.obsMeta });

    const account = () => {
      if (this.store.listContextItems(session.id, session.epoch).length === 0) {
        this.context.recordItem({ sessionId: session.id, category: 'system', label: 'Phase prompt', content: input.systemPrompt, pinned: true });
      }
      this.context.recordItem({ sessionId: session.id, category: 'blueprint', label: input.inputLabel, content: input.userContent });
      this.context.recordItem({ sessionId: session.id, category: 'conversation', label: `${input.agentRole} output`, content: result.text });
      this.blueprint.afterCommit(() => this.hooks.onContextUpdated?.(project.id, session.id));
    };
    return { result, sessionId: session.id, account };
  }

  private recordCall(projectId: string, sessionId: string | null, kind: 'turn' | 'review', result: RuntimeTurnResult, meta: Record<string, unknown>): void {
    this.store.recordObs({
      projectId,
      sessionId,
      kind,
      provider: result.provider,
      model: result.model,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      cacheReadTokens: result.usage.cacheReadTokens,
      cacheWriteTokens: result.usage.cacheWriteTokens,
      costUsd: result.usage.costUsd,
      durationMs: result.durationMs,
      meta: {
        ...meta,
        ...(result.usage.usageSource ? { usageSource: result.usage.usageSource } : {}),
        ...(result.usage.contextUsed !== undefined ? { contextUsed: result.usage.contextUsed } : {}),
        ...(result.usage.contextWindow !== undefined ? { contextWindow: result.usage.contextWindow } : {}),
      },
    });
    // The agent's own figures for the session's context, when it reported them, drive its fill meter and handoff.
    if (sessionId !== null) this.context.recordReportedUsage(sessionId, result.usage);
  }

  /**
   * Applies a model's answer: everything it writes in one unit, so a failure leaves nothing of it. Returns the
   * initiative as it is then.
   */
  private applyAnswer<T extends object>(initiative: Initiative, apply: () => T): T & { initiative: Initiative } {
    return this.blueprint.unit(() => {
      const applied = apply();
      this.blueprint.afterCommit(() => this.hooks.onInitiativeUpdated?.(initiative.projectId, initiative.id));
      return { ...applied, initiative: this.store.getInitiative(initiative.id)! };
    });
  }

  /** A call's reply in the chat. */
  private appendReply(initiative: Initiative, reply: Omit<Parameters<Store['appendStudioMessage']>[0], 'projectId' | 'initiativeId' | 'authorKind'>): StudioMessage {
    const message = this.store.appendStudioMessage({ ...reply, projectId: initiative.projectId, initiativeId: initiative.id, authorKind: 'agent' });
    this.blueprint.afterCommit(() => this.hooks.onMessage?.(initiative.projectId, initiative.id, message));
    return message;
  }

  private requireOpenInitiative(initiativeId: string): { initiative: Initiative; project: Project } {
    const initiative = this.store.getInitiative(initiativeId);
    assert(initiative, 'INITIATIVE_NOT_FOUND', `Initiative ${initiativeId} not found`);
    const project = this.store.getProject(initiative.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${initiative.projectId} not found`);
    assert(!isApproved(initiative), 'INITIATIVE_LOCKED', 'Initiative is approved and in Build; its plan is locked');
    return { initiative, project };
  }

  private assertPlanFree(initiativeId: string): void {
    assert(!this.planWriters.has(initiativeId), 'PLAN_BUSY', 'An agent is writing this plan; wait for it to finish');
  }

  /**
   * One model call at a time writes a plan, from reading it to applying the answer. Edits, approval and other
   * calls are refused meanwhile, so a late answer can never undo an approval or overwrite an edit.
   */
  private async writingPlan<T>(initiativeId: string, call: (open: { initiative: Initiative; project: Project }) => Promise<T>): Promise<T> {
    this.assertPlanFree(initiativeId);
    const open = this.requireOpenInitiative(initiativeId);
    this.planWriters.add(initiativeId);
    try {
      return await call(open);
    } finally {
      this.planWriters.delete(initiativeId);
    }
  }

  /** An initiative's spec doc is part of its plan: while a model call writes the plan, only that call writes the doc. */
  private assertSpecFree(doc: { kind: BlueprintDoc['kind']; initiativeId?: string | null }): void {
    if (doc.kind === 'spec' && doc.initiativeId) this.assertPlanFree(doc.initiativeId);
  }

  /** Approved memory + codebase map: the raw project ground truth every structured phase starts from. */
  private projectGroundTruth(projectId: string): string {
    return this.store
      .listApprovedBlueprintDocs(projectId)
      .filter((d) => (d.kind === 'memory' || d.kind === 'map') && d.slug === d.kind)
      .map((d) => `## ${d.title} (.assembly-line/${d.kind}.md)\n${d.content.slice(0, 4_000)}`)
      .join('\n\n');
  }

  private raiseDecision(input: {
    projectId: string;
    initiativeId: string;
    title: string;
    body: string;
    options: Array<z.infer<typeof InboxOptionSchema>>;
    requestedBy: string;
  }): string {
    const item = this.store.createInboxItem({
      projectId: input.projectId,
      kind: 'decision',
      title: input.title.slice(0, 200),
      body: input.body.slice(0, 8_000),
      entityType: 'initiative',
      entityId: input.initiativeId,
      options: input.options,
      requestedBy: input.requestedBy,
    });
    return item.id;
  }

  /** Announces that the running unit raised or dismissed decisions. */
  private inboxChanged(projectId: string): void {
    this.blueprint.afterCommit(() => this.hooks.onInboxUpdated?.(projectId));
  }

  /** Dismisses still-open Inbox decisions this initiative raised earlier (superseded by a redraft); how many there were. */
  private dismissSuperseded(decisionIds: ReadonlyArray<string | null>): number {
    const open = decisionIds.filter((id): id is string => id !== null && this.store.getInboxItem(id)?.status === 'open');
    for (const id of open) this.store.resolveInboxItem(id, { status: 'dismissed', note: 'Superseded by a newer draft', resolvedBy: 'system' });
    return open.length;
  }

  /** Phase 1: one call producing a Scope Brief that covers all six ideation bases. */
  async draftScope(initiativeId: string): Promise<{ initiative: Initiative; brief: ScopeBrief; message: StudioMessage }> {
    return this.writingPlan(initiativeId, ({ initiative, project }) =>
      this.inTurn(initiative, 'agent:pm', 'structured', (turn) => this.runScopeTurn(initiative, project, turn)),
    );
  }

  private async runScopeTurn(
    initiative: Initiative,
    project: Project,
    turn: Turn,
  ): Promise<{ initiative: Initiative; brief: ScopeBrief; message: StudioMessage }> {
    const { provider, model } = this.resolveRole(project.id, 'pm');

    const transcript = this.discoveryMessages(initiative.id)
      .slice(-MAX_HISTORY_MESSAGES)
      .map((m) => [`[${m.authorName}]: ${m.text}`, ...(m.attachments ?? []).map(attachmentReference)].join('\n'))
      .join('\n\n');
    const userContent = [
      `# Initiative: ${initiative.title}`,
      `Intent: ${initiative.intent}`,
      initiative.verificationOracle ? `Verification so far: ${initiative.verificationOracle}` : '',
      initiative.scopeBrief ? `## Previous Scope Brief (refine it)\n${renderScopeBrief(initiative.scopeBrief)}` : '',
      transcript ? `## Discovery transcript\n${transcript}` : '',
      this.projectGroundTruth(project.id),
    ]
      .filter(Boolean)
      .join('\n\n');

    const { result, sessionId, account } = await this.runStructuredTurn({
      project,
      initiative,
      agentRole: 'studio:scope',
      turn,
      provider,
      model,
      systemPrompt: SCOPE_BRIEF_PROMPT,
      userContent,
      inputLabel: 'Scope input: intent + discovery',
      obsKind: 'turn',
      obsMeta: { phase: 'scope', call: 'draft_scope' },
    });

    const raw = asRecord(extractJsonObject(result.text));
    const questionIds = new Set<string>();
    const parsed = ScopeBriefSchema.parse({
      ...raw,
      openQuestions: asArray(raw.openQuestions).map((q, i) => {
        const rec = asRecord(q);
        return OpenQuestionSchema.parse({ ...rec, id: normalizeId(rec.id, 'q', i, questionIds), decisionId: null });
      }),
      createdAt: new Date().toISOString(),
      model: result.model,
    });

    return this.applyAnswer(initiative, () => {
      account();
      // Questions that are real choices become clickable Inbox decisions (bounded); a redraft supersedes old ones.
      const dismissed = this.dismissSuperseded(initiative.scopeBrief?.openQuestions.map((q) => q.decisionId) ?? []);
      let raised = 0;
      const brief: ScopeBrief = {
        ...parsed,
        openQuestions: parsed.openQuestions.map((q) => {
          if (q.options.length < 2 || raised >= MAX_SCOPE_DECISIONS) return q;
          raised++;
          const decisionId = this.raiseDecision({
            projectId: project.id,
            initiativeId: initiative.id,
            title: q.question,
            body: q.why || `Raised by the Scope Brief for "${initiative.title}".`,
            options: q.options,
            requestedBy: 'agent:pm',
          });
          return { ...q, decisionId };
        }),
      };
      if (raised + dismissed > 0) this.inboxChanged(project.id);

      this.store.updateInitiative(initiative.id, { scopeBrief: brief, phase: 'scope' });
      const railUpdate: RailUpdateMeta = {
        tab: 'scope',
        label: 'Updated Scope',
        detail: [`${SCOPE_BASES_COUNT} bases checked`, raised > 0 ? plural(raised, 'decision') : ''].filter(Boolean).join(' · '),
      };
      const message = this.appendReply(initiative, {
        authorId: 'agent:pm',
        authorName: 'Product Lead',
        role: 'scope',
        provider: result.provider,
        model: result.model,
        text: chatReplyOf(raw, brief.summary),
        meta: { phase: 'scope', turnId: turn.turnId, scopeBrief: brief, railUpdate, receipt: buildTurnReceipt(result, sessionId) },
      });
      return { brief, message };
    });
  }

  /**
   * Phase 2: one call drafting the Architecture (depth, decoupling, applied simplicity cuts,
   * Verification, proposed build tasks) from the locked Scope Brief only. With `secondOpinion: true`,
   * exactly one more call runs a cross-family audit. Never any other hidden call.
   */
  async draftArchitecture(
    initiativeId: string,
    opts: { secondOpinion?: boolean } = {},
  ): Promise<{ initiative: Initiative; draft: ArchitectureDraft; messages: StudioMessage[]; secondOpinion: SecondOpinion | null }> {
    return this.writingPlan(initiativeId, async ({ initiative, project }) => {
      const drafted = await this.inTurn(initiative, 'agent:architect', 'structured', (turn) => this.runArchitectureTurn(initiative, project, turn));
      if (opts.secondOpinion !== true) return { ...drafted, messages: [drafted.message], secondOpinion: null };
      const second = await this.secondOpinionNow(drafted.initiative, project);
      return {
        initiative: second.initiative,
        draft: second.initiative.architectureDraft!,
        messages: [drafted.message, second.message],
        secondOpinion: second.secondOpinion,
      };
    });
  }

  private async runArchitectureTurn(
    initiative: Initiative,
    project: Project,
    turn: Turn,
  ): Promise<{ initiative: Initiative; draft: ArchitectureDraft; message: StudioMessage }> {
    const { provider, model } = this.resolveRole(project.id, 'architect');

    // Slim carry-forward: the brief replaces the discovery transcript.
    const discovery = this.discoveryMessages(initiative.id);
    const droppedTokens = discovery.reduce((sum, m) => sum + estimateTokens(m.text), 0);
    const briefText = initiative.scopeBrief ? renderScopeBrief(initiative.scopeBrief) : '';
    const decided = (initiative.scopeBrief?.openQuestions ?? []).flatMap((q) => {
      const item = q.decisionId ? this.store.getInboxItem(q.decisionId) : undefined;
      const choice = item?.chosenOption ? q.options.find((o) => o.id === item.chosenOption) : undefined;
      return choice ? [`- ${q.question} → ${choice.label}`] : [];
    });
    const previous = initiative.architectureDraft;
    const keepFromPrevious = previous
      ? [
          ...previous.simplicityCuts.filter((c) => !c.applied && c.source === 'architect').map((c) => `- Keep in scope (user restored): ${c.text}`),
          ...previous.proposedTasks.filter((t) => !t.enabled).map((t) => `- Drop (user disabled): ${t.title}`),
        ]
      : [];
    const userContent = [
      `# Initiative: ${initiative.title}`,
      `Intent: ${initiative.intent}`,
      briefText
        ? `## Locked Scope Brief\n${briefText}`
        : initiative.deepen
          ? `## Brief\n${initiative.deepen.rewrittenBrief}`
          : '',
      decided.length ? `## Decided\n${decided.join('\n')}` : '',
      initiative.verificationOracle ? `## Verification so far\n${initiative.verificationOracle}` : '',
      keepFromPrevious.length ? `## User edits to honor from the previous draft\n${keepFromPrevious.join('\n')}` : '',
      `UI in scope: ${initiative.hasUi ? 'yes' : 'no'}`,
      this.projectGroundTruth(project.id),
    ]
      .filter(Boolean)
      .join('\n\n');
    const note = initiative.scopeBrief
      ? `Carried forward locked Scope Brief (~${formatTokens(estimateTokens(briefText))} tokens) · dropped ${discovery.length} discovery messages (~${formatTokens(droppedTokens)} tokens)`
      : `No Scope Brief · carried title + intent only · dropped ${discovery.length} discovery messages (~${formatTokens(droppedTokens)} tokens)`;

    const { result, sessionId, account } = await this.runStructuredTurn({
      project,
      initiative,
      agentRole: 'studio:architecture',
      turn,
      provider,
      model,
      systemPrompt: ARCHITECTURE_DRAFT_PROMPT,
      userContent,
      inputLabel: initiative.scopeBrief ? 'Carried forward: locked Scope Brief' : 'Carried forward: intent',
      obsKind: 'turn',
      obsMeta: { phase: 'architecture', call: 'draft_architecture' },
    });

    const raw = asRecord(extractJsonObject(result.text));
    const taskIds = new Set<string>();
    const rawTasks = asArray(raw.proposedTasks).map((t) => asRecord(t));
    // Map the model's ids to normalized ids first so dependsOn can be rewritten consistently.
    const idMap = new Map<string, string>();
    const normalizedTaskIds = rawTasks.map((t, i) => {
      const id = normalizeId(t.id, 't', i, taskIds);
      if (typeof t.id === 'string') idMap.set(t.id, id);
      return id;
    });
    const cutIds = new Set<string>();
    const draft = ArchitectureDraftSchema.parse({
      ...raw,
      proposedTasks: rawTasks.map((t, i) => ({
        ...t,
        id: normalizedTaskIds[i],
        track: TaskTrackSchema.safeParse(t.track).success ? t.track : 'feature',
        verification: typeof t.verification === 'string' ? t.verification : '',
        dependsOn: asArray(t.dependsOn).map((d) => idMap.get(String(d)) ?? String(d)),
        enabled: true,
      })),
      simplicityCuts: asArray(raw.simplicityCuts).map((c, i) => {
        const rec = asRecord(c);
        return { ...rec, id: normalizeId(rec.id, 'cut', i, cutIds), rationale: typeof rec.rationale === 'string' ? rec.rationale : '', applied: true, source: 'architect' };
      }),
      secondOpinion: null,
      createdAt: new Date().toISOString(),
      model: result.model,
    });
    assertProposedTaskOrder(draft.proposedTasks);

    return this.applyAnswer(initiative, () => {
      account();
      // A redraft supersedes the previous Second Opinion and its decisions.
      if (previous?.secondOpinion && this.dismissSuperseded(this.secondOpinionDecisionIds(initiative.id)) > 0) this.inboxChanged(project.id);

      const updated = this.store.updateInitiative(initiative.id, {
        architectureDraft: draft,
        verificationOracle: draft.verification,
        phase: 'architecture',
      })!;
      this.syncLivingSpec(project, updated, draft);

      const railUpdate: RailUpdateMeta = {
        tab: 'spec',
        label: 'Drafted Architecture',
        detail: [
          plural(draft.proposedTasks.length, 'task'),
          `${plural(draft.simplicityCuts.length, 'cut')} applied`,
          draft.couplingStatus === 'decoupled' ? 'Decoupled' : 'Coupled',
        ].join(' · '),
      };
      const message = this.appendReply(initiative, {
        authorId: 'agent:architect',
        authorName: 'Architect',
        role: 'architecture',
        provider: result.provider,
        model: result.model,
        text: chatReplyOf(raw, draft.couplingSummary),
        meta: { phase: 'architecture', turnId: turn.turnId, architectureDraft: draft, railUpdate, receipt: buildTurnReceipt(result, sessionId, note) },
      });
      return { draft, message };
    });
  }

  private secondOpinionDecisionIds(initiativeId: string): string[] {
    return this.store
      .listStudioMessages(initiativeId)
      .filter((m) => m.role === 'second_opinion')
      .flatMap((m) => (Array.isArray(m.meta.decisionIds) ? (m.meta.decisionIds as unknown[]).filter((d): d is string => typeof d === 'string') : []));
  }

  /**
   * One cross-family adversarial audit of the current Architecture draft. Appends new coupling risks,
   * hidden assumptions, and simplicity cuts (`applied: false`, one click to Apply), and raises Inbox
   * decisions for real forks and for coupling.
   */
  async runSecondOpinion(initiativeId: string): Promise<{ initiative: Initiative; secondOpinion: SecondOpinion; message: StudioMessage }> {
    return this.writingPlan(initiativeId, ({ initiative, project }) => this.secondOpinionNow(initiative, project));
  }

  private async secondOpinionNow(
    initiative: Initiative,
    project: Project,
  ): Promise<{ initiative: Initiative; secondOpinion: SecondOpinion; message: StudioMessage }> {
    const draft = initiative.architectureDraft;
    assert(draft, 'NO_ARCHITECTURE_DRAFT', 'Draft the Architecture before asking for a Second Opinion');
    return this.inTurn(initiative, 'agent:second_opinion', 'structured', (turn) => this.runSecondOpinionTurn(initiative, project, draft, turn));
  }

  private async runSecondOpinionTurn(
    initiative: Initiative,
    project: Project,
    draft: ArchitectureDraft,
    turn: Turn,
  ): Promise<{ initiative: Initiative; secondOpinion: SecondOpinion; message: StudioMessage }> {
    const lead = this.resolveRole(project.id, 'architect');
    const auditor = this.pickCrossFamilyChallenger(project.id, lead.provider, lead.model);

    const userContent = [
      `# Initiative: ${initiative.title}`,
      initiative.scopeBrief ? `## Scope summary\n${initiative.scopeBrief.summary}` : `Intent: ${initiative.intent}`,
      `## Architecture draft (${draft.couplingStatus}: ${draft.couplingSummary})\n${composeSpecMarkdown(draft)}`,
      `## Proposed Tasks\n${draft.proposedTasks.map((t) => `- ${t.id}: ${t.title}${t.dependsOn.length ? ` (after ${t.dependsOn.join(', ')})` : ''}${t.enabled ? '' : ' [disabled]'}`).join('\n')}`,
      draft.simplicityCuts.length ? `## Cuts already listed\n${bullets(draft.simplicityCuts.map((c) => c.text))}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const { result, sessionId, account } = await this.runStructuredTurn({
      project,
      initiative,
      agentRole: 'studio:second-opinion',
      turn,
      provider: auditor.provider,
      model: auditor.model,
      systemPrompt: SECOND_OPINION_PROMPT,
      userContent,
      inputLabel: 'Architecture draft under audit',
      obsKind: 'review',
      obsMeta: { phase: 'architecture', call: 'second_opinion' },
    });

    // Never let a same-family or simulated audit pass itself off as cross-family.
    const leadFamily = this.runtime.familyOf(lead.provider, lead.model);
    const crossFamily = result.family !== leadFamily && result.family !== 'fake';
    const warnings = crossFamily
      ? []
      : [
          result.family === 'fake'
            ? 'Ran on the offline simulator, not a real model: NOT a cross-family check.'
            : `Ran on the Architect's own model family (${result.family}): NOT a cross-family check. Assign a role from another family.`,
        ];
    const rawOpinion = asRecord(extractJsonObject(result.text));
    const out = SecondOpinionOutputSchema.parse(rawOpinion);
    const secondOpinion = SecondOpinionSchema.parse({
      provider: result.provider,
      model: result.model,
      family: result.family,
      crossFamily,
      summary: out.summary,
      couplingStatus: out.couplingStatus,
      couplingRisks: out.couplingRisks,
      hiddenAssumptions: out.hiddenAssumptions,
      warnings,
      createdAt: new Date().toISOString(),
    });

    // Re-running replaces earlier un-applied Second Opinion cuts; anything the user applied stays.
    const keptCuts = draft.simplicityCuts.filter((c) => c.source === 'architect' || c.applied);
    const taken = new Set(keptCuts.map((c) => c.id));
    const known = new Set(keptCuts.map((c) => c.text.trim().toLowerCase()));
    const newCuts: SimplicityCut[] = out.simplicityCuts
      .filter((c) => !known.has(c.text.trim().toLowerCase()))
      .map((c, i) => ({ id: normalizeId(c.id, 'so-cut', i, taken), text: c.text, rationale: c.rationale, applied: false, source: 'second_opinion' }));
    const nextDraft = ArchitectureDraftSchema.parse({ ...draft, simplicityCuts: [...keptCuts, ...newCuts], secondOpinion });

    return this.applyAnswer(initiative, () => {
      account();
      const dismissed = this.dismissSuperseded(this.secondOpinionDecisionIds(initiative.id));
      const decisionIds: string[] = [];
      if (secondOpinion.couplingStatus === 'coupled') {
        decisionIds.push(
          this.raiseDecision({
            projectId: project.id,
            initiativeId: initiative.id,
            title: `Second Opinion: coupling in "${initiative.title}"`,
            body: `${secondOpinion.summary}\n\nCoupling risks:\n${bullets(secondOpinion.couplingRisks)}`,
            options: [
              { id: 'redraft', label: 'Redraft the Architecture to decouple', consequence: 'One more Architecture call before Build', recommended: true },
              { id: 'proceed', label: 'Accept the coupling and proceed', consequence: 'Recorded as an explicit exception' },
            ],
            requestedBy: 'agent:second_opinion',
          }),
        );
      }
      for (const d of out.decisions) {
        if (d.options.length < 2 || decisionIds.length >= MAX_SECOND_OPINION_DECISIONS) continue;
        decisionIds.push(
          this.raiseDecision({
            projectId: project.id,
            initiativeId: initiative.id,
            title: d.question,
            body: `Raised by the Second Opinion on "${initiative.title}".`,
            options: d.options,
            requestedBy: 'agent:second_opinion',
          }),
        );
      }
      if (decisionIds.length + dismissed > 0) this.inboxChanged(project.id);

      this.store.updateInitiative(initiative.id, {
        architectureDraft: nextDraft,
        ...(initiative.status === 'framing' ? { status: 'challenged' as const } : {}),
      });
      const railUpdate: RailUpdateMeta = {
        tab: 'spec',
        label: 'Second Opinion',
        detail: [
          plural(secondOpinion.couplingRisks.length, 'risk'),
          `${plural(newCuts.length, 'suggested cut')}`,
          decisionIds.length ? plural(decisionIds.length, 'decision') : '',
        ]
          .filter(Boolean)
          .join(' · '),
      };
      const message = this.appendReply(initiative, {
        authorId: 'agent:second_opinion',
        authorName: 'Second Opinion',
        role: 'second_opinion',
        provider: result.provider,
        model: result.model,
        // The audit's honesty warnings (same-family / simulated) stay visible in chat; everything else is in the rail.
        text: [chatReplyOf(rawOpinion, secondOpinion.summary), ...warnings.map((w) => `> ${w}`)].join('\n\n'),
        meta: {
          phase: initiative.phase,
          turnId: turn.turnId,
          secondOpinion,
          decisionIds,
          railUpdate,
          receipt: buildTurnReceipt(result, sessionId, `Audited the Architecture draft only (~${formatTokens(estimateTokens(userContent))} tokens)`),
        },
      });
      return { secondOpinion, message };
    });
  }

  /**
   * Direct human edits to the plan: phase, UI flag, Verification, Scope Brief, Architecture draft
   * (edit tasks, toggle `enabled`, Apply/Restore cuts). Brief/draft patches are shallow-merged and the
   * merged result validated whole; server-written fields (timestamps, model, Second Opinion,
   * decision links) are never taken from the client. `revision` is the plan the edit was made on: what changes the
   * plan is refused with another one, or without one. A title that is not part of the plan is free.
   */
  updateInitiativePlan(initiativeId: string, patch: InitiativePlanPatch, revision?: string): Initiative {
    return this.blueprint.unit(() => {
      const before = this.store.getInitiative(initiativeId);
      assert(before, 'INITIATIVE_NOT_FOUND', `Initiative ${initiativeId} not found`);
      const assertOpen = () => {
        assert(!isApproved(before), 'INITIATIVE_LOCKED', 'Initiative is approved and in Build; only its title can change');
        this.assertPlanFree(initiativeId);
      };
      // Everything but the title is an edit of the plan; the title is one where the plan has it.
      if (Object.keys(patch).some((key) => key !== 'title')) {
        assertOpen();
        if (revision !== undefined) this.assertPlanSeen(before, revision);
      }
      this.applyPlanPatch(before, patch);
      const after = this.store.getInitiative(initiativeId)!;
      if (after.planRevision !== before.planRevision) {
        assertOpen();
        assert(revision !== undefined, 'PLAN_REVISION_REQUIRED', 'A plan edit names the plan revision it was made on');
        this.assertPlanSeen(before, revision);
      }
      return after;
    });
  }

  private assertPlanSeen(initiative: Initiative, revision: string): void {
    assert(initiative.planRevision === revision, 'PLAN_CHANGED', 'This plan changed since it was loaded');
  }

  private applyPlanPatch(initiative: Initiative, patch: InitiativePlanPatch): void {
    const project = this.store.getProject(initiative.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${initiative.projectId} not found`);

    const hasUi = patch.hasUi ?? initiative.hasUi;
    const phase = patch.phase ?? initiative.phase;
    assert(phase !== 'design' || hasUi, 'PHASE_DESIGN_REQUIRES_UI', 'The UI/UX phase is only available when the initiative has UI');

    let scopeBrief: ScopeBrief | null | undefined;
    if (patch.scopeBrief === null) scopeBrief = null;
    else if (patch.scopeBrief !== undefined) {
      assert(initiative.scopeBrief, 'NO_SCOPE_BRIEF', 'Draft the Scope Brief before editing it');
      const priorDecision = new Map(initiative.scopeBrief.openQuestions.map((q) => [q.id, q.decisionId]));
      const merged = ScopeBriefSchema.parse({ ...initiative.scopeBrief, ...patch.scopeBrief, createdAt: initiative.scopeBrief.createdAt, model: initiative.scopeBrief.model });
      scopeBrief = { ...merged, openQuestions: merged.openQuestions.map((q) => ({ ...q, decisionId: priorDecision.get(q.id) ?? null })) };
    }

    let draft: ArchitectureDraft | null | undefined;
    if (patch.architectureDraft === null) draft = null;
    else if (patch.architectureDraft !== undefined) {
      const current = initiative.architectureDraft;
      assert(current, 'NO_ARCHITECTURE_DRAFT', 'Draft the Architecture before editing it');
      draft = ArchitectureDraftSchema.parse({
        ...current,
        ...patch.architectureDraft,
        secondOpinion: current.secondOpinion,
        createdAt: current.createdAt,
        model: current.model,
      });
      assertProposedTaskOrder(draft.proposedTasks);
      assertUniqueCutIds(draft.simplicityCuts);
    }

    // Verification has one value: the draft's field and the initiative's oracle stay in sync.
    let verificationOracle = patch.verificationOracle;
    if (draft && draft.verification !== initiative.architectureDraft?.verification) {
      assert(
        verificationOracle === undefined || verificationOracle === draft.verification,
        'VERIFICATION_CONFLICT',
        'verificationOracle and architectureDraft.verification disagree',
      );
      verificationOracle = draft.verification;
    } else if (verificationOracle === null) {
      assert(
        (draft === undefined ? initiative.architectureDraft : draft) === null,
        'VERIFICATION_REQUIRED',
        'An Architecture draft always has a Verification; edit it instead of clearing it',
      );
    } else if (typeof verificationOracle === 'string') {
      const base = draft ?? initiative.architectureDraft;
      if (base) draft = ArchitectureDraftSchema.parse({ ...base, verification: verificationOracle });
    }

    const updated = this.store.updateInitiative(initiative.id, {
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.intent !== undefined ? { intent: patch.intent } : {}),
      ...(patch.phase !== undefined ? { phase: patch.phase } : {}),
      ...(patch.hasUi !== undefined ? { hasUi: patch.hasUi } : {}),
      ...(verificationOracle !== undefined ? { verificationOracle } : {}),
      ...(scopeBrief !== undefined ? { scopeBrief } : {}),
      ...(draft !== undefined ? { architectureDraft: draft } : {}),
    })!;
    if (draft) this.syncLivingSpec(project, updated, draft);
    this.blueprint.afterCommit(() => this.hooks.onInitiativeUpdated?.(project.id, initiative.id));
  }

  /** The initiative's own spec doc, or the slug a new one gets (never colliding with another initiative's). */
  private specDocTarget(projectId: string, initiative: Initiative): { slug: string; existing: BlueprintDoc | undefined } {
    const existing = this.store.listBlueprintDocs(projectId, 'spec').find((d) => d.initiativeId === initiative.id);
    if (existing) return { slug: existing.slug, existing };
    const base = slugify(initiative.title);
    const clash = this.store.getBlueprintDocBySlug(projectId, 'spec', base) ?? this.store.getBlueprintDocByFile(projectId, blueprintFile('spec', base));
    return { slug: clash ? `${base}-${initiative.id.replace(/^ini_/, '').slice(0, 6)}` : base, existing: undefined };
  }

  /** Keeps the living spec doc equal to the composed draft (a new version only when the text changes). */
  private syncLivingSpec(project: Project, initiative: Initiative, draft: ArchitectureDraft): BlueprintDoc {
    const content = composeSpecMarkdown(draft);
    const { slug, existing } = this.specDocTarget(project.id, initiative);
    if (existing && existing.content === content) return existing;
    // Not `saveBlueprintDoc`: whoever writes the plan (and holds its lock) writes the spec with it.
    return this.blueprint.save({
      projectId: project.id,
      initiativeId: initiative.id,
      kind: 'spec',
      slug,
      title: existing?.title ?? `${initiative.title} Spec`,
      content,
      summary: 'Architecture draft',
      authorId: 'agent:architect',
    });
  }

  /** Run Felix Rieseberg's 4-step "Deeper, Not Bigger" framing pass + Verification Oracle extraction. */
  async runDeepenPass(initiativeId: string): Promise<{ initiative: Initiative; analysis: DeepenAnalysis }> {
    return this.writingPlan(initiativeId, ({ initiative, project }) =>
      this.inTurn(initiative, 'agent:pm', 'structured', (turn) => this.runDeepenTurn(initiative, project, turn)),
    );
  }

  private async runDeepenTurn(initiative: Initiative, project: Project, turn: Turn): Promise<{ initiative: Initiative; analysis: DeepenAnalysis }> {
    const { provider, model } = this.resolveRole(project.id, 'pm');

    const { result, sessionId, account } = await this.runStructuredTurn({
      project,
      initiative,
      agentRole: 'studio:deepen',
      turn,
      provider,
      model,
      systemPrompt: DEEPEN_PROMPT,
      userContent: `Initiative: ${initiative.title}\nCurrent Intent:\n${initiative.intent}`,
      inputLabel: 'Deepen input: intent',
      obsKind: 'turn',
      obsMeta: { call: 'deepen' },
    });

    const parsed = DeepenAnalysisSchema.parse({
      ...(extractJsonObject(result.text) as Record<string, unknown>),
      createdAt: new Date().toISOString(),
      model: result.model,
    });

    return this.applyAnswer(initiative, () => {
      account();
      this.store.updateInitiative(initiative.id, { deepen: parsed, verificationOracle: parsed.externalOracle });
      this.appendReply(initiative, {
        authorId: 'agent:pm',
        authorName: 'Deepen Pass',
        role: 'deepen',
        provider: result.provider,
        model: result.model,
        text: [
          `### Deeper, Not Bigger`,
          `- **What a top practitioner adds:** ${parsed.proInsight}`,
          `- **Raw material:** ${parsed.rawestMaterial}`,
          `- **Methods & tools:** ${parsed.methodsAndTools.join(', ')}`,
          `- **Verification:** ${parsed.externalOracle}`,
          '',
          `**Sharpened Brief:** ${parsed.rewrittenBrief}`,
        ].join('\n'),
        meta: { phase: initiative.phase, turnId: turn.turnId, deepen: parsed, receipt: buildTurnReceipt(result, sessionId) },
      });
      return { analysis: parsed };
    });
  }

  /** Run Cross-Family MIT Axiomatic Design Matrix + Simplicity Challenge Pass. */
  async runChallengePass(initiativeId: string): Promise<{ initiative: Initiative; report: ChallengeReport }> {
    return this.writingPlan(initiativeId, ({ initiative, project }) =>
      this.inTurn(initiative, 'agent:architect', 'structured', (turn) => this.runChallengeTurn(initiative, project, turn)),
    );
  }

  private async runChallengeTurn(initiative: Initiative, project: Project, turn: Turn): Promise<{ initiative: Initiative; report: ChallengeReport }> {
    const lead = this.resolveRole(project.id, 'pm');
    const challenger = this.pickCrossFamilyChallenger(project.id, lead.provider, lead.model);

    const docs = this.store.listBlueprintDocs(project.id).filter((d) => d.initiativeId === initiative.id);
    const contextText = [
      `Initiative: ${initiative.title}`,
      `Intent: ${initiative.intent}`,
      initiative.deepen ? `Sharpened Brief: ${initiative.deepen.rewrittenBrief}\nOracle: ${initiative.deepen.externalOracle}` : '',
      ...docs.map((d) => `## Blueprint (${d.kind}): ${d.title}\n${d.content}`),
    ]
      .filter(Boolean)
      .join('\n\n');

    const result = await this.callModel(turn, {
      provider: challenger.provider,
      model: challenger.model,
      systemPrompt: AXIOMATIC_CHALLENGE_PROMPT,
      messages: [{ role: 'user', content: contextText }],
      cwd: project.repoPath,
      permissionPolicy: 'read_only',
      apiKeys: this.getApiKeys(),
      onToolEvent: this.toolEvents(project.id, turn),
    });

    // Never let a same-family or simulated challenge pass itself off as a cross-family gate.
    const leadFamily = this.runtime.familyOf(lead.provider, lead.model);
    const crossFamily = result.family !== leadFamily && result.family !== 'fake';
    const warnings = crossFamily
      ? []
      : [
          result.family === 'fake'
            ? 'This challenge ran on the offline simulator, not a real model: it is NOT a cross-family gate.'
            : `Challenger fell back to the lead's own model family (${result.family}): this is NOT a cross-family gate. Configure a role from a different family.`,
        ];
    const obsMeta = { kind: 'axiomatic_challenge', family: result.family, crossFamily };
    let report: ChallengeReport;
    try {
      const raw = extractJsonObject(result.text) as Record<string, unknown>;
      report = ChallengeReportSchema.parse({
        ...raw,
        warnings: [...warnings, ...(Array.isArray(raw.warnings) ? raw.warnings.filter((w): w is string => typeof w === 'string') : [])],
        challengerProvider: result.provider,
        challengerModel: result.model,
        createdAt: new Date().toISOString(),
      });
    } catch (err) {
      this.recordCall(project.id, null, 'review', result, obsMeta); // it cost something all the same
      throw err;
    }
    this.recordCall(project.id, null, 'review', result, {
      ...obsMeta,
      matrixType: report.matrixType,
      findingsCount: report.couplingRisks.length + report.hiddenAssumptions.length + report.simplicityCuts.length,
    });

    return this.applyAnswer(initiative, () => {
      this.store.updateInitiative(initiative.id, { status: 'challenged', challenge: report });

      // Surface serious coupling or assumptions straight to the Sacred Inbox
      if (report.matrixType === 'coupled' || report.verdict === 'rethink') {
        this.store.createInboxItem({
          projectId: project.id,
          kind: 'decision',
          title: `Architecture Challenge: "${initiative.title}" (${report.matrixType})`,
          body: `${report.summary}\n\nCoupling risks:\n${report.couplingRisks.map((c) => `- ${c}`).join('\n')}`,
          entityType: 'initiative',
          entityId: initiative.id,
          options: [
            { id: 'simplify', label: 'Apply recommended simplicity cuts', consequence: 'Revises spec to remove coupled modules before Build', recommended: true },
            { id: 'proceed', label: 'Accept tradeoff & proceed anyway', consequence: 'Records explicit exception in Decision Log' },
          ],
          requestedBy: 'agent:architect',
        });
        this.inboxChanged(project.id);
      }
      return { report };
    });
  }

  /**
   * Phase 4: approve the plan. With an Architecture draft, ONLY its enabled proposed tasks become Ready
   * Build tasks (dependencies mapped, disabled ones dropped), the composed spec is locked and synced to
   * `.assembly-line/`, and the Verification is linked to every task. Explicit `tasksInput` still wins.
   *
   * `revision` is the plan that was reviewed; any other is refused. One initiative gets one task set: approving
   * again (a retry, a second tab) returns the initiative's tasks and creates none. The whole transition is one unit
   * of work, so a failed approval leaves nothing behind, in SQLite or in the repo.
   */
  approveInitiative(initiativeId: string, revision: string, tasksInput?: ApprovedTaskInput[]): { initiative: Initiative; tasks: Task[] } {
    return this.blueprint.unit(() => {
      const tasks = this.approveInitiativeOnce(initiativeId, revision, tasksInput);
      return { initiative: this.store.getInitiative(initiativeId)!, tasks };
    });
  }

  private approveInitiativeOnce(initiativeId: string, revision: string, tasksInput?: ApprovedTaskInput[]): Task[] {
    const initiative = this.store.getInitiative(initiativeId);
    assert(initiative, 'INITIATIVE_NOT_FOUND', `Initiative ${initiativeId} not found`);
    const project = this.store.getProject(initiative.projectId)!;
    if (isApproved(initiative)) {
      assert(!tasksInput?.length, 'INITIATIVE_LOCKED', 'Initiative is already approved; add tasks in Plan instead');
      return this.store.listTasks(project.id).filter((t) => t.initiativeId === initiative.id);
    }
    this.assertPlanFree(initiativeId);
    this.assertPlanSeen(initiative, revision);
    const draft = initiative.architectureDraft;
    const useDraft = !tasksInput?.length && draft !== null;
    const enabled = useDraft ? draft.proposedTasks.filter((t) => t.enabled) : [];
    assert(!useDraft || enabled.length > 0, 'NO_ENABLED_TASKS', 'Enable at least one proposed task before approving');

    // Lock the composed spec (current Verification, enabled modules, cut toggles) before syncing docs.
    if (useDraft) this.syncLivingSpec(project, initiative, draft);
    this.store.updateInitiative(initiative.id, {
      status: 'approved',
      phase: 'build',
      ...(useDraft ? { verificationOracle: draft.verification } : {}),
    });
    for (const doc of this.store.listInitiativeDocs(initiative)) this.blueprint.approve(doc.id);

    if (useDraft) {
      const created = new Map<string, Task>();
      for (const t of enabled) {
        created.set(
          t.id,
          this.store.createTask({
            projectId: project.id,
            initiativeId: initiative.id,
            title: t.title,
            description: t.description,
            track: t.track,
            status: 'ready',
            acceptanceCriteria: t.acceptanceCriteria,
            verificationOracle: t.verification || draft.verification,
            dependsOn: t.dependsOn.flatMap((dep) => (created.has(dep) ? [created.get(dep)!.id] : [])),
          }),
        );
      }
      this.blueprint.afterCommit(() => this.hooks.onInitiativeUpdated?.(project.id, initiative.id));
      return [...created.values()];
    }

    const planned: ApprovedTaskInput[] = tasksInput?.length
      ? tasksInput
      : [
          {
            title: initiative.title,
            description: initiative.scopeBrief?.summary || initiative.deepen?.rewrittenBrief || initiative.intent,
            track: 'full',
            acceptanceCriteria: [
              'Matches approved Blueprint intent with zero unrequested scope',
              initiative.verificationOracle || 'All project checks and tests pass',
            ],
          },
        ];

    const createdTasks = planned.map((t) =>
      this.store.createTask({
        projectId: project.id,
        initiativeId: initiative.id,
        title: t.title,
        description: t.description ?? '',
        track: t.track ?? 'feature',
        status: 'ready',
        acceptanceCriteria: t.acceptanceCriteria ?? [],
        verificationOracle: initiative.verificationOracle,
      }),
    );

    this.blueprint.afterCommit(() => this.hooks.onInitiativeUpdated?.(project.id, initiative.id));
    return createdTasks;
  }

  saveBlueprintDoc(input: SaveBlueprintInput): BlueprintDoc {
    const existing = this.store.getBlueprintDocBySlug(input.projectId, input.kind, input.slug);
    this.assertSpecFree(existing ?? input);
    return this.blueprint.save(input);
  }

  /** Approves `version` when given (the version the approver saw), otherwise the current head. */
  approveBlueprintDoc(docId: string, version?: number): BlueprintDoc {
    const doc = this.store.getBlueprintDoc(docId);
    if (doc) this.assertSpecFree(doc);
    return this.blueprint.approve(docId, version);
  }

  saveMockup(input: {
    projectId: string;
    docId: string;
    slug: string;
    title: string;
    html: string;
    summary?: string;
    authorId?: string;
    approved?: boolean;
  }): MockupScreen {
    const screen = this.store.saveMockup({ ...input, authorId: input.authorId ?? 'human:local' });
    this.hooks.onBlueprintUpdated?.(input.projectId, input.docId);
    return screen;
  }

  importRepoBlueprints(projectId: string): BlueprintDoc[] {
    return this.blueprint.importRepo(projectId, (doc) => this.assertSpecFree(doc));
  }

  writeBlueprintFiles(projectId: string): void {
    this.blueprint.writeFiles(projectId);
  }
}
