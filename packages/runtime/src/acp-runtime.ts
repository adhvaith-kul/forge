import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type AgentApp,
  type ContentBlock,
  type InitializeResponse,
  type McpServer,
  type PermissionOption,
  type PromptCapabilities,
  type SessionConfigOption,
  type SessionNotification,
  type Stream,
  type SystemPrompt,
  type ToolCallUpdate,
  type ToolKind,
} from '@agentclientprotocol/sdk';
import { ATTACHMENT_LIMITS, assert, type ProviderKind } from '#shared';
import { ACP_DRIVERS, familyOfProvider, type AcpDriverSpec } from './drivers.ts';
import { attachmentNotes, attachmentUri, resourceLinkText } from './attachment-notes.ts';
import type { AgentRuntime, PermissionPolicy, RuntimeToolEvent, RuntimeTurnRequest, RuntimeTurnResult, TurnUsage } from './types.ts';

/** Hard upper bound on one ACP turn when the caller sets no `timeoutMs` (TigerStyle: nothing unbounded). */
export const ACP_DEFAULT_TURN_TIMEOUT_MS = 30 * 60_000;
const ACP_MAX_TURN_TIMEOUT_MS = 2 * 60 * 60_000;
const KILL_GRACE_MS = 2_000;
/** After SIGKILL, how long a caller waits for the child's `exit` before it stops waiting (bounded: nothing hangs forever). */
const KILL_EXIT_WAIT_MS = 3_000;
const STDERR_TAIL_CHARS = 8_000;
/** What of a failed turn's message and stderr reaches the UI (after {@link redactPromptEcho}). */
const ERROR_MESSAGE_MAX_CHARS = 600;
const ERROR_STDERR_MAX_CHARS = 600;
/** Concurrent tool calls whose names are remembered; beyond it an update is named by its own title or id. */
const MAX_RUNNING_TOOLS = 200;
/** Ended tool call ids remembered, so a repeated end of one is ignored (oldest forgotten first). */
const MAX_ENDED_TOOLS = 2_000;
/** What of a tool call's input and output reaches callbacks (scrubbed): characters in all, and per string. */
const TOOL_INPUT_MAX_CHARS = 2_000;
const TOOL_OUTPUT_MAX_CHARS = 4_000;
const TOOL_VALUE_MAX_DEPTH = 4;
const TOOL_VALUE_MAX_ENTRIES = 50;
/** A tool call that names more paths than this is treated as naming unknown paths (and is denied a write). */
const MAX_CHANGED_PATHS = 256;

function safeChildEnv(): NodeJS.ProcessEnv {
  // Scrub API keys so subscription CLIs never silently bill API credits unless explicitly desired
  const env = { ...process.env };
  for (const key of SCRUBBED_API_KEY_ENV) delete env[key];
  return env;
}

/** Provider API keys never inherited by subscription CLIs (they would silently bill API credits). */
export const SCRUBBED_API_KEY_ENV = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
] as const;

/** ACP tool kinds that cannot mutate the workspace or execute commands. Everything else is a write. */
export const READ_ONLY_TOOL_KINDS: ReadonlySet<ToolKind> = new Set<ToolKind>(['read', 'search', 'think']);

/** ACP tool kinds that change files: under `workspace_write` every path one names must stay inside the worktree. */
export const FILE_MUTATION_TOOL_KINDS: ReadonlySet<ToolKind> = new Set<ToolKind>(['edit', 'delete', 'move']);

/** The keys of a tool call's raw input that name a file it changes. */
export const RAW_INPUT_PATH_KEYS = [
  'path',
  'filePath',
  'file_path',
  'targetPath',
  'target_path',
  'oldPath',
  'old_path',
  'newPath',
  'new_path',
] as const;

/** What a permission request shows of its tool call: what it is, and where it says it acts. */
export type PermissionToolCall = Pick<ToolCallUpdate, 'kind' | 'locations' | 'content' | 'rawInput'>;

/**
 * Explicit permission rule by policy:
 *  - `workspace_write`: an `edit`, `delete` or `move` is allowed only when every path it names stays inside `cwd`
 *    ({@link workspaceWriteViolation}); anything else (execute included) as {@link choosePermissionOption}.
 *  - `read_only` (default): allow ONLY when the agent declares the tool kind as read/search/think.
 *    Any other or missing kind (edit, delete, move, execute, fetch, other, …) is rejected.
 * A rejection is the reject option if offered, else the request is cancelled (null).
 */
export function decidePermission(
  options: PermissionOption[],
  toolCall: PermissionToolCall | null | undefined,
  policy: PermissionPolicy,
  cwd: string,
): { optionId: string } | null {
  return permissionDecision(options, toolCall, policy, cwd).choice;
}

/** {@link decidePermission} with why it rejected, when it did by rule (null when it allowed). */
export function permissionDecision(
  options: PermissionOption[],
  toolCall: PermissionToolCall | null | undefined,
  policy: PermissionPolicy,
  cwd: string,
): { choice: { optionId: string } | null; deniedBecause: string | null } {
  const kind = toolCall?.kind;
  const deniedBecause =
    policy === 'workspace_write'
      ? workspaceWriteViolation(toolCall, cwd)
      : kind && READ_ONLY_TOOL_KINDS.has(kind)
        ? null
        : `the session is read-only and the call is ${kind ? `of kind "${kind}"` : 'of no declared kind'}`;
  if (deniedBecause === null) return { choice: choosePermissionOption(options), deniedBecause };
  const reject = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');
  return { choice: reject ? { optionId: reject.optionId } : null, deniedBecause };
}

/**
 * Why `workspace_write` refuses a tool call, or null when it does not. File mutations are checked: a call of kind
 * `edit`, `delete` or `move`, and a call of any kind (none, `other`, …) that carries a `diff` content block. Every path
 * the call names ({@link changedPathsOfToolCall}) must resolve, symlinks included, inside `cwd`. A call whose paths
 * cannot all be read, or that names none, is refused (fail closed). This constrains what the agent asks to do; it is no
 * sandbox (`execute` is still allowed).
 */
export function workspaceWriteViolation(toolCall: PermissionToolCall | null | undefined, cwd: string): string | null {
  if (!toolCall) return null;
  const kind = toolCall.kind;
  const mutation = (kind && FILE_MUTATION_TOOL_KINDS.has(kind)) || hasDiffContent(toolCall.content);
  if (!mutation) return null;
  const what = kind && kind !== 'other' ? kind : 'file change';
  const paths = changedPathsOfToolCall(toolCall);
  if (paths === 'unknown') return `the ${what} names a path that cannot be checked`;
  if (paths.length === 0) return `the ${what} names no path`;
  const root = cwd.trim() ? canonicalPathForContainment(path.resolve(cwd)) : undefined;
  if (root === undefined) return `the worktree "${cwd}" cannot be resolved`;
  for (const changed of paths) {
    // Joined as written: realpath (below) resolves symlinks before `..`, as the operating system will.
    const joined = path.isAbsolute(changed) ? changed : `${cwd}${cwd.endsWith(path.sep) ? '' : path.sep}${changed}`;
    const canonical = canonicalPathForContainment(joined);
    if (canonical === undefined) return `the path "${changed}" cannot be resolved`;
    if (!isWithin(canonical, root)) return `the path "${changed}" is outside the worktree`;
  }
  return null;
}

/** True when `content` carries a `diff` block: the call changes files, whatever kind it declares. */
function hasDiffContent(content: unknown): boolean {
  return Array.isArray(content) && content.some((value) => recordOf(value)?.type === 'diff');
}

/** Every path a file change names, each as the agent sent it, or `unknown` when any part of it cannot be read. */
export type ChangedPaths = string[] | 'unknown';

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/**
 * A path policy can resolve the way the agent will, trimmed (an agent may trim it too: ` /etc/passwd` is checked as
 * `/etc/passwd`). Blank strings, non-strings and NUL bytes name no file; backslashes on POSIX, or a relative path
 * starting with `~`, with a URL scheme or drive prefix, may mean another file to the agent than it does joined to the
 * worktree.
 */
function checkablePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const p = value.trim();
  if (p.length === 0) return undefined;
  if (path.sep === '/' && p.includes('\\')) return undefined;
  if (path.isAbsolute(p)) return p;
  if (p.startsWith('~') || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(p)) return undefined;
  return p;
}

/**
 * Which files a tool call changes: its `locations`, its `diff` content and the path keys of its raw input
 * ({@link RAW_INPUT_PATH_KEYS}). A part without a checkable path, or of a shape this client does not know, makes it all
 * `unknown`. Adapted from T3 Code's `acpChangedPathsOfToolCall` (MIT).
 */
export function changedPathsOfToolCall(toolCall: { locations?: unknown; content?: unknown; rawInput?: unknown }): ChangedPaths {
  const paths = new Set<string>();
  let complete = true;
  const requirePath = (value: unknown) => {
    const p = checkablePath(value);
    if (p === undefined) complete = false;
    else paths.add(p);
  };
  const { locations, content, rawInput } = toolCall;
  if (Array.isArray(locations)) {
    for (const location of locations) requirePath(recordOf(location)?.path);
  } else if (locations !== undefined && locations !== null) {
    complete = false;
  }
  if (Array.isArray(content)) {
    for (const value of content) {
      const entry = recordOf(value);
      if (entry?.type === 'content' || entry?.type === 'terminal') continue;
      if (entry?.type !== 'diff') {
        complete = false;
        continue;
      }
      if (entry.changes === undefined || entry.changes === null) {
        requirePath(entry.path);
        continue;
      }
      // Some agents send one diff of several changes.
      if (!Array.isArray(entry.changes)) {
        complete = false;
        continue;
      }
      if (entry.path !== undefined && entry.path !== null) requirePath(entry.path);
      for (const changeValue of entry.changes) {
        const change = recordOf(changeValue);
        switch (change?.operation) {
          case 'move':
            requirePath(change.oldPath);
            requirePath(change.path);
            break;
          case 'add':
          case 'delete':
          case 'modify':
          case 'copy': // a copy only reads its source
            requirePath(change.path);
            break;
          default:
            complete = false; // an operation this client does not know may write where its fields do not show
        }
      }
    }
  } else if (content !== undefined && content !== null) {
    complete = false;
  }
  const input = recordOf(rawInput);
  if (input !== undefined) {
    for (const key of RAW_INPUT_PATH_KEYS) {
      const value = input[key];
      if (value !== undefined && value !== null) requirePath(value);
    }
  }
  return complete && paths.size <= MAX_CHANGED_PATHS ? [...paths] : 'unknown';
}

/**
 * `p` with every symlink resolved: the real path of its longest existing ancestor, then the rest as written. Undefined
 * (fail closed) when anything but a missing entry stops it, or when an entry exists that realpath cannot resolve (a
 * dangling symlink). Adapted from T3 Code's `acpCanonicalPathForContainment` (MIT).
 */
export function canonicalPathForContainment(p: string): string | undefined {
  // `dangling/` would make lstat follow the link (ENOENT), hiding it: trailing separators go, a root's own stays.
  const { root } = path.parse(p);
  let candidate = p;
  while (candidate.length > root.length && (candidate.endsWith('/') || candidate.endsWith(path.sep))) candidate = candidate.slice(0, -1);
  const missing: string[] = [];
  for (;;) {
    try {
      return path.resolve(realpathSync.native(candidate), ...missing);
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
    }
    try {
      lstatSync(candidate);
      return undefined; // it exists, yet does not resolve: a dangling symlink, which could be made to point anywhere
    } catch (err) {
      if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') return undefined;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return undefined;
    missing.unshift(path.basename(candidate));
    candidate = parent;
  }
}

function isWithin(p: string, root: string): boolean {
  const relative = path.relative(root, p);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/** Explicit permission rule: allow once, else allow always, else reject, else cancel. */
export function choosePermissionOption(options: PermissionOption[]): { optionId: string } | null {
  const pick =
    options.find((o) => o.kind === 'allow_once') ??
    options.find((o) => o.kind === 'allow_always') ??
    options.find((o) => o.kind === 'reject_once') ??
    options.find((o) => o.kind === 'reject_always');
  return pick ? { optionId: pick.optionId } : null;
}

/** One kill per child: later calls share it, so its timers and its answer are the first call's. */
const killing = new WeakMap<ChildProcess, Promise<boolean>>();

/**
 * SIGTERM now, SIGKILL after `graceMs` unless the child already exited. Idempotent: every call shares the first one.
 * Resolves `true` once the child is known to have exited (also at once when it never started, having no pid), and
 * `false` (bounded, logged) when it still has not `exitWaitMs` after the SIGKILL: then it may still be running, and a
 * caller must not treat what it was doing as finished.
 */
export function killChildReliably(child: ChildProcess, graceMs = KILL_GRACE_MS, exitWaitMs = KILL_EXIT_WAIT_MS): Promise<boolean> {
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  if (exited() || child.pid === undefined) return Promise.resolve(true);
  const pending = killing.get(child);
  if (pending) return pending;
  const done = new Promise<boolean>((resolve) => {
    let killTimer: NodeJS.Timeout | undefined;
    let giveUpTimer: NodeJS.Timeout | undefined;
    const finish = (gone: boolean) => {
      clearTimeout(killTimer);
      clearTimeout(giveUpTimer);
      child.off('exit', onExit);
      resolve(gone);
    };
    const onExit = () => finish(true);
    child.once('exit', onExit);
    try {
      child.kill('SIGTERM');
    } catch {
      // already gone
    }
    killTimer = setTimeout(() => {
      if (exited()) return finish(true);
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
      giveUpTimer = setTimeout(() => {
        if (exited()) return finish(true);
        console.warn(
          `[acp] agent process ${child.pid} has not exited ${graceMs + exitWaitMs}ms after SIGTERM and SIGKILL; it may still be running.`,
        );
        finish(false);
      }, exitWaitMs);
    }, graceMs);
  });
  killing.set(child, done);
  return done;
}

export interface AcpTurnOutcome {
  text: string;
  externalSessionId: string;
  toolCalls: RuntimeTurnResult['toolCalls'];
  /** The model the agent says the session ran on; null when it reported none. */
  activeModel: string | null;
  /** Why the requested model is not the one that ran (the agent refused it); absent when it is, or nothing was asked. */
  modelNote?: string;
  /** True when a resume/load of `req.externalSessionId` failed and the turn ran on a new session instead. */
  resumeFailed: boolean;
  /** What the agent reported of its usage; every field absent when it reported nothing. */
  usage: AcpReportedUsage;
}

/** Usage an agent reported during a turn. */
export interface AcpReportedUsage {
  /** The last `usage_update` of the turn: tokens in the session's context, and its window (absent when it said 0). */
  contextUsed?: number;
  contextWindow?: number;
  /** The session's cumulative cost in USD (`usage_update.cost`, when its currency is USD). */
  sessionCostUsd?: number;
  /** This turn's share of that cost: its change over the turn (all of it on a new session); absent when unknown. */
  turnCostUsd?: number;
  /** `PromptResponse.usage` (ACP unstable), when the agent sent it. */
  tokens?: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number };
}

const nonNegative = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

/** A `usage_update` as numbers this client trusts, or null when it is malformed. */
export function readUsageUpdate(update: unknown): { used: number; size: number; costUsd?: number } | null {
  const u = recordOf(update);
  const used = nonNegative(u?.used);
  const size = nonNegative(u?.size);
  if (used === undefined || size === undefined) return null;
  const cost = recordOf(u?.cost);
  const amount = nonNegative(cost?.amount);
  const usd = typeof cost?.currency === 'string' && cost.currency.trim().toUpperCase() === 'USD';
  return { used: Math.round(used), size: Math.round(size), ...(amount !== undefined && usd ? { costUsd: amount } : {}) };
}

/** `PromptResponse.usage` (ACP unstable) as token counts, or undefined when absent or malformed. */
export function readPromptUsage(usage: unknown): AcpReportedUsage['tokens'] {
  const u = recordOf(usage);
  const input = nonNegative(u?.inputTokens);
  const output = nonNegative(u?.outputTokens);
  if (input === undefined || output === undefined) return undefined;
  return {
    inputTokens: Math.round(input),
    outputTokens: Math.round(output),
    cacheReadTokens: Math.round(nonNegative(u?.cachedReadTokens) ?? 0),
    cacheWriteTokens: Math.round(nonNegative(u?.cachedWriteTokens) ?? 0),
  };
}

/** Keys a tool call's value never passes on: they change an object's prototype wherever it is copied with `=`. */
const UNSAFE_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);

/** `text` scrubbed and cut to `max` characters. */
function boundedText(text: string, max: number, systemPrompt: string | undefined): string {
  const clean = scrubAgentText(text, systemPrompt);
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

/** A tool call's value as callbacks may see it: strings scrubbed, everything bounded in depth, entries and characters. */
function boundedValue(value: unknown, budget: { left: number }, depth: number, systemPrompt: string | undefined): unknown {
  if (budget.left <= 0) return '…';
  if (typeof value === 'string') {
    const clean = scrubAgentText(value, systemPrompt);
    const out = clean.length <= budget.left ? clean : `${clean.slice(0, Math.max(0, budget.left - 1))}…`;
    budget.left -= out.length;
    return out;
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    budget.left -= 8;
    return value;
  }
  if (depth >= TOOL_VALUE_MAX_DEPTH || typeof value !== 'object') {
    budget.left -= 3; // what is cut short still costs its mark ("…")
    return '…';
  }
  budget.left -= 2; // every container costs its brackets: empty ones nested deep still use up the budget
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value.slice(0, TOOL_VALUE_MAX_ENTRIES)) {
      if (budget.left <= 0) break;
      out.push(boundedValue(item, budget, depth + 1, systemPrompt));
    }
    return out;
  }
  // `__proto__`, `constructor` and `prototype` are left out: copied with `=` they would change the prototype.
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value).slice(0, TOOL_VALUE_MAX_ENTRIES)) {
    if (budget.left <= 0) break;
    const safeKey = scrubAgentText(key, systemPrompt).slice(0, 100);
    if (UNSAFE_KEYS.has(safeKey)) continue;
    budget.left -= safeKey.length;
    out[safeKey] = boundedValue(item, budget, depth + 1, systemPrompt);
  }
  return out;
}

/** A tool call's raw input, bounded and scrubbed: an object as itself, anything else under `value`. */
export function toolInputOf(rawInput: unknown, systemPrompt?: string): Record<string, unknown> | undefined {
  if (rawInput === undefined || rawInput === null) return undefined;
  const bounded = boundedValue(rawInput, { left: TOOL_INPUT_MAX_CHARS }, 0, systemPrompt);
  return recordOf(bounded) ?? { value: bounded };
}

/**
 * What a tool call returned, as text, bounded and scrubbed: its `rawOutput`, else its content (text as itself, a diff
 * and a terminal named). Undefined when it carries neither.
 */
export function toolOutputOf(update: { rawOutput?: unknown; content?: unknown }, systemPrompt?: string): string | undefined {
  let text: string | undefined;
  if (typeof update.rawOutput === 'string') text = update.rawOutput;
  else if (update.rawOutput !== undefined && update.rawOutput !== null) {
    try {
      // Each string scrubbed before it is encoded: a prompt echo with a newline would not match once escaped.
      text = JSON.stringify(boundedValue(update.rawOutput, { left: TOOL_OUTPUT_MAX_CHARS }, 0, systemPrompt));
    } catch {
      text = undefined;
    }
  }
  if (text === undefined && Array.isArray(update.content)) {
    const parts: string[] = [];
    for (const value of update.content) {
      const entry = recordOf(value);
      const inner = recordOf(entry?.content);
      if (entry?.type === 'content' && inner?.type === 'text' && typeof inner.text === 'string') parts.push(inner.text);
      else if (entry?.type === 'diff' && typeof entry.path === 'string') parts.push(`[diff ${entry.path}]`);
      else if (entry?.type === 'terminal' && typeof entry.terminalId === 'string') parts.push(`[terminal ${entry.terminalId}]`);
    }
    if (parts.length > 0) text = parts.join('\n');
  }
  if (text === undefined) return undefined;
  return boundedText(text, TOOL_OUTPUT_MAX_CHARS, systemPrompt);
}

/** How a call still open when its turn ended is reported ({@link RuntimeToolEvent.status}). */
export type UnsettledToolStatus = 'cancelled' | 'interrupted' | 'unfinished';

/** Tool updates as they come from `session/update`. */
type ToolUpdate = (ToolCallUpdate & { sessionUpdate: 'tool_call_update' }) | (ToolCallUpdate & { title: string; sessionUpdate: 'tool_call' });

/** What is known of a tool call as the agent sent it (unscrubbed: permission rules read it, callbacks never see it). */
type KnownToolCall = PermissionToolCall & { title?: string };

/** The fields of a tool update that say what a call is and where it acts. */
const KNOWN_FIELDS = ['kind', 'locations', 'content', 'rawInput', 'title'] as const;

/** `next` over `prior`: each field `next` gives (not undefined or null) replaces the one before. */
function mergeKnown(prior: KnownToolCall | undefined, next: Partial<Record<(typeof KNOWN_FIELDS)[number], unknown>>): KnownToolCall {
  const out: Record<string, unknown> = { ...prior };
  for (const key of KNOWN_FIELDS) {
    const value = next[key];
    if (value !== undefined && value !== null) out[key] = value;
  }
  return out as KnownToolCall;
}

/** Sets `key` in a map bounded at `max` entries: the oldest goes first. */
function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  if (map.size >= max) map.delete(map.keys().next().value as K);
  map.set(key, value);
}

/**
 * The tool calls of one ACP turn: each reported once as it starts and once as it ends, with its id, kind, input and
 * output. {@link settle} ends every call still open when the turn ends, whichever way it ends (completion, stop, error,
 * the agent exiting); after it nothing more is reported. A call that ended is never reported again, however many
 * updates the agent still sends for it.
 */
export class AcpToolCalls {
  /** Every call that ended, in order (the turn's `toolCalls`). */
  readonly calls: RuntimeTurnResult['toolCalls'] = [];
  private readonly open = new Map<string, { name: string; kind?: string; input?: Record<string, unknown>; output?: string }>();
  /** Why a call was refused permission, by id, until the call ends. */
  private readonly denied = new Map<string, string>();
  /** The ids of calls that ended (bounded): a late or repeated end of one reports nothing. */
  private readonly ended = new Set<string>();
  /** What each call said it is and where it acts, over all its updates (bounded), for its permission request. */
  private readonly known = new Map<string, KnownToolCall>();
  private settled = false;
  private readonly emit: (ev: RuntimeToolEvent) => void;
  private readonly systemPrompt: string | undefined;

  constructor(onToolEvent: RuntimeTurnRequest['onToolEvent'], systemPrompt?: string) {
    this.emit = (ev) => onToolEvent?.(ev);
    this.systemPrompt = systemPrompt;
  }

  /** True once {@link settle} ran: the turn is over (or given up on) and nothing more of it is reported. */
  get closed(): boolean {
    return this.settled;
  }

  update(update: ToolUpdate): void {
    if (this.settled) return;
    const id = update.toolCallId;
    if (this.ended.has(id)) return;
    setBounded(this.known, id, mergeKnown(this.known.get(id), update), MAX_RUNNING_TOOLS);
    let call = this.open.get(id);
    const input = update.rawInput !== undefined ? toolInputOf(update.rawInput, this.systemPrompt) : undefined;
    const output = toolOutputOf(update, this.systemPrompt);
    const kind = update.kind ?? undefined;
    const name = () => (update.title ? boundedText(update.title, TOOL_OUTPUT_MAX_CHARS, this.systemPrompt) : '') || id;
    if (call) {
      // Later updates may leave out the title, or add the input and output: the name stays, the rest is the latest.
      if (kind) call.kind = kind;
      if (input) call.input = input;
      if (output !== undefined) call.output = output;
    } else if (update.sessionUpdate === 'tool_call') {
      call = { name: name(), ...(kind ? { kind } : {}), ...(input ? { input } : {}), ...(output !== undefined ? { output } : {}) };
      if (this.open.size < MAX_RUNNING_TOOLS) this.open.set(id, call);
      this.emit({ phase: 'start', name: call.name, id, ...(call.kind ? { kind: call.kind } : {}), ...(call.input ? { input: call.input } : {}) });
    }
    // A call may also be reported already finished.
    if (update.status === 'completed' || update.status === 'failed') {
      const ended = call ?? { name: name(), ...(kind ? { kind } : {}), ...(input ? { input } : {}), ...(output !== undefined ? { output } : {}) };
      this.end(id, ended, update.status);
    }
  }

  /**
   * The call a permission request is about: what its earlier `tool_call` / `tool_call_update` said, with what the
   * request itself says over it (a request may send only some fields). Recorded as one more update of the call.
   */
  permissionView(request: ToolCallUpdate): PermissionToolCall {
    const id = request.toolCallId;
    const merged = mergeKnown(this.known.get(id), request);
    if (!this.settled && !this.ended.has(id)) setBounded(this.known, id, merged, MAX_RUNNING_TOOLS);
    const view: KnownToolCall = { ...merged };
    delete view.title;
    return view;
  }

  /** The agent asked to run a call and was refused by rule: its end says why. */
  refused(toolCallId: string, reason: string): void {
    if (this.settled || this.ended.has(toolCallId)) return;
    if (this.denied.size < MAX_RUNNING_TOOLS || this.denied.has(toolCallId)) this.denied.set(toolCallId, reason);
  }

  /** Ends every open call with `status`; reports nothing after. Idempotent. */
  settle(status: UnsettledToolStatus): void {
    if (this.settled) return;
    for (const [id, call] of [...this.open]) this.end(id, call, status);
    this.settled = true;
  }

  private end(id: string, call: { name: string; kind?: string; input?: Record<string, unknown>; output?: string }, status: string): void {
    this.open.delete(id);
    this.known.delete(id);
    if (this.ended.size >= MAX_ENDED_TOOLS) this.ended.delete(this.ended.values().next().value as string);
    this.ended.add(id);
    const refusal = this.denied.get(id);
    this.denied.delete(id);
    const output =
      refusal !== undefined
        ? boundedText(`Permission denied: ${refusal}${call.output ? `\n${call.output}` : ''}`, TOOL_OUTPUT_MAX_CHARS, this.systemPrompt)
        : call.output;
    this.emit({
      phase: 'end',
      name: call.name,
      id,
      status,
      ...(call.kind ? { kind: call.kind } : {}),
      ...(call.input ? { input: call.input } : {}),
      ...(output !== undefined ? { output, result: output } : {}),
    });
    this.calls.push({ name: call.name, args: call.input ?? {}, result: status });
  }
}

/**
 * How a session says which model it runs, read from a `session/new|resume|load` or `session/set_config_option` answer:
 *  - `config`: the `select` config option of category `'model'`, else the one with id `'model'` (ACP stable).
 *  - `legacy`: the `models` state (`currentModelId`) some agents also return (ACP unstable; set via `session/set_model`).
 * `config` wins when both are present. Null when the agent reports no model.
 */
export type SessionModelState =
  | { source: 'config'; configId: string; current: string; values: string[] }
  | { source: 'legacy'; current: string; values: string[] };

type SelectOption = Extract<SessionConfigOption, { type: 'select' }>;

/** The session's model selector: the `select` option of category `'model'`, else the `select` option with id `'model'`. */
export function findModelConfigOption(configOptions: readonly SessionConfigOption[] | null | undefined): SelectOption | null {
  const selects = (configOptions ?? []).filter((o): o is SelectOption => o.type === 'select');
  return selects.find((o) => o.category === 'model') ?? selects.find((o) => o.id === 'model') ?? null;
}

/** Every value a select option offers, groups flattened. */
export function selectValues(option: SelectOption): string[] {
  return option.options.flatMap((o) => ('group' in o ? o.options.map((v) => v.value) : [o.value]));
}

export function readSessionModelState(response: unknown): SessionModelState | null {
  if (!response || typeof response !== 'object') return null;
  const r = response as { configOptions?: SessionConfigOption[] | null; models?: unknown };
  const option = findModelConfigOption(r.configOptions);
  if (option) return { source: 'config', configId: option.id, current: option.currentValue, values: selectValues(option) };
  const models = r.models as { currentModelId?: unknown; availableModels?: unknown } | null | undefined;
  if (models && typeof models === 'object' && typeof models.currentModelId === 'string' && models.currentModelId) {
    const available = Array.isArray(models.availableModels) ? models.availableModels : [];
    const values = available
      .map((m) => (m && typeof m === 'object' ? (m as { modelId?: unknown }).modelId : undefined))
      .filter((v): v is string => typeof v === 'string');
    return { source: 'legacy', current: models.currentModelId, values };
  }
  return null;
}

/**
 * Text that must never reach the UI from an agent's error or stderr: the `<instructions>` block this client sends
 * (whole, or the part cut by the stderr window) and the system prompt itself, verbatim.
 */
export function redactPromptEcho(text: string, systemPrompt?: string): string {
  let out = text.replace(/<instructions>[\s\S]*?<\/instructions>/g, '[instructions redacted]');
  out = out.replace(/^[\s\S]*?<\/instructions>/, '[instructions redacted]'); // its start fell outside the window
  out = out.replace(/<instructions>[\s\S]*$/, '[instructions redacted]'); // its end fell outside the window
  // Any non-blank system prompt, however short, verbatim and trimmed (a CLI may echo either).
  for (const echo of new Set([systemPrompt ?? '', systemPrompt?.trim() ?? ''])) {
    if (echo.trim().length > 0) out = out.split(echo).join('[instructions redacted]');
  }
  return out;
}

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPES = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]|[@-Z\\-_])/g;

/** An agent's text as the UI may see it: ANSI escapes stripped, prompt echoes redacted. */
export function scrubAgentText(text: string, systemPrompt?: string): string {
  return redactPromptEcho(text.replace(ANSI_ESCAPES, ''), systemPrompt);
}

/** A failed turn as the UI sees it: the error and the end of the agent's stderr, prompt echoes redacted, both bounded. */
export function formatAcpFailure(providerId: string, err: unknown, stderrLog: string, systemPrompt?: string): string {
  const raw = err instanceof Error ? err.message : String(err);
  const clip = (t: string, max: number, from: 'start' | 'end') =>
    t.length <= max ? t : from === 'start' ? `${t.slice(0, max)}…` : `…${t.slice(-max)}`;
  const message = clip(scrubAgentText(raw, systemPrompt).trim(), ERROR_MESSAGE_MAX_CHARS, 'start');
  const stderr = clip(scrubAgentText(stderrLog, systemPrompt).trim(), ERROR_STDERR_MAX_CHARS, 'end');
  return `ACP turn failed (${providerId}): ${message}${stderr ? `\n${stderr}` : ''}`;
}

type ResumeMode = 'resume' | 'load' | 'new';

/** Explicit session-continuity rule: resume if advertised, else load if advertised, else a new session. */
export function chooseResumeMode(externalSessionId: string | undefined, init: InitializeResponse): ResumeMode {
  if (!externalSessionId) return 'new';
  const caps = init.agentCapabilities;
  if (caps?.sessionCapabilities?.resume) return 'resume';
  if (caps?.loadSession) return 'load';
  return 'new';
}

/** What a turn sends: all of `messages`, or to a resumed session (which holds the rest) what it has not seen. */
function sentMessages(req: RuntimeTurnRequest, resumed: boolean) {
  return resumed ? (req.resumeMessages ?? req.messages) : req.messages;
}

/**
 * The `systemPrompt` of `session/new|resume|load` when the agent takes one (`sessionCapabilities.systemPrompt`), in
 * `append` mode (every agent that advertises the capability takes it): the agent keeps its own instructions and adds
 * these. Null when it does not take one, or there is none to send: then the first message carries `<instructions>`.
 */
export function nativeSystemPrompt(init: InitializeResponse, systemPrompt: string | undefined): SystemPrompt | null {
  if (!init.agentCapabilities?.sessionCapabilities?.systemPrompt) return null;
  if (!systemPrompt || systemPrompt.trim().length === 0) return null;
  return { mode: 'append', content: [{ type: 'text', text: systemPrompt }] };
}

/** How a turn's prompt is built beyond the request itself. */
export interface PromptOptions {
  /** The system prompt went in `session/new|resume|load`: the first message carries no `<instructions>`. */
  nativeSystemPrompt?: boolean;
}

function buildPrompt(req: RuntimeTurnRequest, resumed: boolean, opts: PromptOptions = {}): string {
  // A resumed session already holds the instructions and prior turns: it gets only what it has not seen.
  const messages = sentMessages(req, resumed);
  return [
    !resumed && !opts.nativeSystemPrompt && req.systemPrompt?.trim() ? `<instructions>\n${req.systemPrompt}\n</instructions>` : '',
    ...messages.map((m) => `[${m.role.toUpperCase()}]:\n${m.content}`),
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * A turn's `session/prompt` content: the transcript as one text block, then a block for each attachment of the messages
 * sent, in order. By what the agent said it takes (`initialize`): an image as itself, else a note that it cannot read
 * images; a text as an embedded resource, else inside `<attachment>`; a PDF always as a resource link (ACP baseline);
 * a note as text. An image's bytes are read only when it is sent as an image.
 */
export function promptBlocks(
  req: RuntimeTurnRequest,
  resumed: boolean,
  promptCapabilities: PromptCapabilities | undefined,
  opts: PromptOptions = {},
): ContentBlock[] {
  const blocks: ContentBlock[] = [{ type: 'text', text: buildPrompt(req, resumed, opts) }];
  for (const message of sentMessages(req, resumed)) {
    for (const a of message.attachments ?? []) {
      if (a.kind === 'image') {
        blocks.push(
          promptCapabilities?.image
            ? { type: 'image', data: a.data(), mimeType: a.mimeType }
            : { type: 'text', text: attachmentNotes.imageUnreadable(a.name, req.model) },
        );
      } else if (a.kind === 'text') {
        blocks.push(
          promptCapabilities?.embeddedContext
            ? { type: 'resource', resource: { uri: attachmentUri(a.path), mimeType: a.mimeType, text: a.text } }
            : { type: 'text', text: attachmentNotes.textBlock(a) },
        );
      } else if (a.kind === 'note') {
        blocks.push({ type: 'text', text: a.text });
      } else {
        blocks.push({ type: 'resource_link', uri: attachmentUri(a.path), name: a.name, mimeType: a.mimeType, size: a.sizeBytes });
      }
    }
  }
  return blocks;
}

/**
 * The input tokens a `session/prompt` is counted as: every block sent, a text by its text, an embedded resource by its
 * text, a resource link by its name and uri (~3.8 characters a token), an image as `ATTACHMENT_LIMITS.imageTokens`.
 */
export function promptTokens(blocks: readonly ContentBlock[]): number {
  let chars = 0;
  let images = 0;
  for (const block of blocks) {
    if (block.type === 'text') chars += block.text.length;
    else if (block.type === 'resource') chars += 'text' in block.resource ? block.resource.text.length : 0;
    else if (block.type === 'resource_link') chars += resourceLinkText(block).length;
    else if (block.type === 'image') images += 1;
  }
  return Math.ceil(chars / 3.8) + images * ATTACHMENT_LIMITS.imageTokens;
}

/**
 * Drive one prompt turn over an already-connected ACP transport (a child's stdio stream, or an
 * in-process `AgentApp` for tests). Streams updates through the request callbacks.
 *
 * Output rule: text, thoughts and tool calls count only while `session/prompt` runs on the active session. Anything an
 * agent sends while a session is set up (`session/load` history replay, a `session/resume` that fails partway and falls
 * back to `session/new`, model selection) is not this turn's output and is dropped. A `usage_update` sent before the
 * prompt is the session's cost so far, which this turn's cost is counted from.
 *
 * `tools` reports the turn's tool calls; a caller that may give up on the turn first (abort, timeout, exit) passes its
 * own and settles it. Every call still open when this returns or throws is settled here.
 */
export async function runAcpClientTurn(
  target: Stream | AgentApp,
  req: RuntimeTurnRequest,
  cwd: string,
  tools: AcpToolCalls = new AcpToolCalls(req.onToolEvent, req.systemPrompt),
): Promise<AcpTurnOutcome & { prompt: string; inputTokens: number }> {
  let fullText = '';
  let activeSessionId: string | null = null;
  /** `setup`: a session is being resumed, loaded or created; `ready`: it exists; `prompting`: `session/prompt` runs. */
  let phase: 'setup' | 'ready' | 'prompting' = 'setup';
  let modelState: SessionModelState | null = null;
  let selection: ModelSelection | null = null;
  /** The last `usage_update` before the prompt (the session's state so far) and during it. */
  let usageBefore: ReturnType<typeof readUsageUpdate> = null;
  let usageAfter: ReturnType<typeof readUsageUpdate> = null;

  const onUpdate = ({ sessionId, update }: SessionNotification) => {
    if (sessionId !== activeSessionId) return;
    if (update.sessionUpdate === 'config_option_update') {
      // The agent changed its options (e.g. a model fallback): report what it says now. History replayed during setup
      // is superseded by the session's own answer.
      if (phase === 'setup') return;
      const next = readSessionModelState(update);
      if (next) {
        modelState = next;
        if (selection?.outcome === 'unconfirmed') selection = { ...selection, outcome: 'confirmed' };
      }
      return;
    }
    if (update.sessionUpdate === 'usage_update') {
      const usage = readUsageUpdate(update);
      if (!usage) return;
      // `cost` is optional per update: one that leaves it out keeps the cost reported before it (in the same phase).
      const prior = phase === 'prompting' ? usageAfter : usageBefore;
      const next = usage.costUsd === undefined && prior?.costUsd !== undefined ? { ...usage, costUsd: prior.costUsd } : usage;
      if (phase === 'prompting') usageAfter = next;
      else usageBefore = next;
      return;
    }
    if (phase !== 'prompting') return; // not this turn's output (see the output rule above)
    if (tools.closed) return; // the turn was given up on (abort, timeout): nothing it still sends is reported
    if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
      fullText += update.content.text;
      req.onTextDelta?.(update.content.text);
    } else if (update.sessionUpdate === 'agent_thought_chunk' && update.content.type === 'text') {
      if (update.content.text.length > 0) req.onThoughtDelta?.(update.content.text);
    } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      tools.update(update);
    }
  };

  const policy: PermissionPolicy = req.permissionPolicy ?? 'read_only';
  const acpClient = client({ name: 'assembly-line' })
    .onRequest('session/request_permission', async (ctx) => {
      // A request may send only part of the call (no kind, no locations): what earlier updates said fills the rest.
      const toolCall = ctx.params.toolCall ? tools.permissionView(ctx.params.toolCall) : ctx.params.toolCall;
      const { choice, deniedBecause } = permissionDecision(ctx.params.options, toolCall, policy, cwd);
      if (deniedBecause && ctx.params.toolCall?.toolCallId) tools.refused(ctx.params.toolCall.toolCallId, deniedBecause);
      return choice ? { outcome: { outcome: 'selected', optionId: choice.optionId } } : { outcome: { outcome: 'cancelled' } };
    })
    .onNotification('session/update', (ctx) => onUpdate(ctx.params));

  const mcpServers: McpServer[] = [
    ...(req.mcpServerUrl
      ? [
          {
            type: 'http' as const,
            name: 'assembly-line',
            url: req.mcpServerUrl,
            headers: req.mcpBearerToken ? [{ name: 'Authorization', value: `Bearer ${req.mcpBearerToken}` }] : [],
          },
        ]
      : []),
    // ACP stdio servers carry no `type`; `env` is required.
    ...(req.extraMcpServers ?? []).map((s) => ({ name: s.name, command: s.command, args: [...s.args], env: (s.env ?? []).map((e) => ({ ...e })) })),
  ];
  const names = mcpServers.map((s) => s.name);
  assert(new Set(names).size === names.length, 'ACP_MCP_NAMES', `MCP server names must differ: ${names.join(', ')}`);

  let prompt = '';
  let inputTokens = 0;
  let resumeFailed = false;
  let resumedSession = false;
  let promptUsage: AcpReportedUsage['tokens'];
  let sessionId: string;
  try {
    sessionId = await acpClient.connectWith(target, async (agent) => {
      const init = await agent.request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
      const mode = chooseResumeMode(req.externalSessionId, init);
      // Sent the same way on every session request: a resumed session is given the value it was created with.
      const systemPrompt = nativeSystemPrompt(init, req.systemPrompt);
      const withSystemPrompt = systemPrompt ? { systemPrompt } : {};
      let id: string | null = null;
      let resumed = false;
      if (mode === 'resume' || mode === 'load') {
        activeSessionId = req.externalSessionId!;
        try {
          const res = await agent.request(mode === 'resume' ? 'session/resume' : 'session/load', {
            sessionId: activeSessionId,
            cwd,
            mcpServers,
            ...withSystemPrompt,
          });
          modelState = readSessionModelState(res);
          id = activeSessionId;
          resumed = true;
        } catch {
          // A stale, expired or foreign session id: start a new session and send it everything (instructions included).
          resumeFailed = true;
          activeSessionId = null;
          usageBefore = null;
        }
      }
      if (id === null) {
        const created = await agent.request('session/new', { cwd, mcpServers, ...withSystemPrompt });
        id = created.sessionId;
        activeSessionId = id;
        modelState = readSessionModelState(created);
      }
      resumedSession = resumed;
      phase = 'ready';
      selection = await selectModel(agent, id, req.model, req.systemPrompt, () => modelState, (next) => (modelState = next));
      const blocks = promptBlocks(req, resumed, init.agentCapabilities?.promptCapabilities, { nativeSystemPrompt: systemPrompt !== null });
      prompt = blocks[0]!.type === 'text' ? blocks[0]!.text : '';
      inputTokens = promptTokens(blocks);
      phase = 'prompting';
      const res = await agent.request('session/prompt', { sessionId: id, prompt: blocks });
      // An aborted or refused turn is a failure, never a successful (possibly partial) answer.
      assert(
        res.stopReason !== 'cancelled' && res.stopReason !== 'refusal',
        'ACP_TURN_NOT_COMPLETED',
        `Agent ended the turn with stopReason "${res.stopReason}"`,
      );
      // `usage` is ACP unstable: read only when it is there and well formed.
      promptUsage = readPromptUsage((res as { usage?: unknown }).usage);
      return id;
    });
  } catch (err) {
    tools.settle(req.signal?.aborted ? 'cancelled' : 'interrupted');
    throw err;
  }
  // The agent ended its turn: a call it never ended did not finish.
  tools.settle('unfinished');

  const finalState = modelState as SessionModelState | null;
  const finalSelection = selection as ModelSelection | null;
  // An accepted but unconfirmed selection names no model: the agent never said which one ran.
  const activeModel = finalSelection?.outcome === 'unconfirmed' ? null : (finalState?.current ?? null);
  const modelNote = describeModelOutcome(req.model, finalState, finalSelection);
  const usage = reportedUsage(usageBefore, usageAfter, resumedSession, promptUsage);
  return {
    text: fullText,
    externalSessionId: sessionId,
    toolCalls: tools.calls,
    prompt,
    inputTokens,
    activeModel,
    modelNote,
    resumeFailed,
    usage,
  };
}

/**
 * What a turn reported of its usage. Context use, window and the session's cost are the last `usage_update` of the
 * turn: one sent only before it is the session as it was, not after the turn, and is not reported as such. Cost is
 * cumulative per session: the turn's share is its change over the turn, or all of it on a new session; on a resumed
 * session with no earlier report it is unknown (absent).
 */
function reportedUsage(
  before: ReturnType<typeof readUsageUpdate>,
  after: ReturnType<typeof readUsageUpdate>,
  resumed: boolean,
  tokens: AcpReportedUsage['tokens'],
): AcpReportedUsage {
  const out: AcpReportedUsage = {};
  if (after) {
    out.contextUsed = after.used;
    if (after.size > 0) out.contextWindow = after.size;
    if (after.costUsd !== undefined) out.sessionCostUsd = after.costUsd;
  }
  if (after?.costUsd !== undefined) {
    if (before?.costUsd !== undefined) out.turnCostUsd = Math.max(0, after.costUsd - before.costUsd);
    else if (!resumed) out.turnCostUsd = after.costUsd;
  }
  if (tokens) out.tokens = tokens;
  return out;
}

/** A turn's `TurnUsage`: what the agent reported, else this client's estimate (and `usageSource` says which). */
export function acpTurnUsage(reported: AcpReportedUsage, estimate: { inputTokens: number; outputTokens: number }): TurnUsage {
  const { tokens } = reported;
  const isReported = reported.contextUsed !== undefined || tokens !== undefined || reported.turnCostUsd !== undefined;
  return {
    inputTokens: tokens ? tokens.inputTokens : estimate.inputTokens,
    outputTokens: tokens ? tokens.outputTokens : estimate.outputTokens,
    cacheReadTokens: tokens?.cacheReadTokens ?? 0,
    cacheWriteTokens: tokens?.cacheWriteTokens ?? 0,
    costUsd: reported.turnCostUsd ?? 0,
    ...(reported.contextUsed !== undefined ? { contextUsed: reported.contextUsed } : {}),
    ...(reported.contextWindow !== undefined ? { contextWindow: reported.contextWindow } : {}),
    ...(reported.sessionCostUsd !== undefined ? { sessionCostUsd: reported.sessionCostUsd } : {}),
    usageSource: isReported ? 'reported' : 'estimated',
  };
}

/** The model id a driver uses to mean "whatever the agent runs by default". */
const AGENT_DEFAULT_MODEL = 'default';

type AgentConnection = Parameters<Parameters<ReturnType<typeof client>['connectWith']>[1]>[0];

/**
 * A model selection sent to the agent and how it ended:
 *  - `confirmed`: the agent reported the model option after the change (its answer, or a later `config_option_update`),
 *    or accepted `session/set_model` (whose answer carries no state by protocol).
 *  - `unconfirmed`: `session/set_config_option` succeeded but its answer left the model option out.
 *  - `refused`: the agent rejected the value; `reason` is its error, scrubbed and bounded.
 */
export type ModelSelection = { want: string; outcome: 'confirmed' | 'unconfirmed' | 'refused'; reason?: string };

/**
 * Ask the session for `requested` when it reports a model and runs another one: over `session/set_config_option`
 * (ACP stable), else `session/set_model` (the legacy `models` state). The agent validates the value; when it refuses,
 * the session keeps its model. Nothing is sent (null) when the agent reports no model, nothing was requested, or
 * `default` was asked of an agent that does not list it.
 */
async function selectModel(
  agent: AgentConnection,
  sessionId: string,
  requested: string,
  systemPrompt: string | undefined,
  read: () => SessionModelState | null,
  write: (next: SessionModelState | null) => void,
): Promise<ModelSelection | null> {
  const state = read();
  const want = requested.trim();
  if (!state || !want || state.current === want) return null;
  // `default` (e.g. OpenCode's driver default) means "the agent's own default" unless the agent lists it as a value.
  if (want === AGENT_DEFAULT_MODEL && !state.values.includes(want)) return null;
  try {
    if (state.source === 'config') {
      const res = await agent.request('session/set_config_option', { sessionId, configId: state.configId, value: want });
      // The answer lists every option as it now is; one without the model option confirms nothing.
      const reported = readSessionModelState(res);
      if (!reported) return { want, outcome: 'unconfirmed' };
      write(reported);
    } else {
      await agent.request('session/set_model', { sessionId, modelId: want });
      write({ ...state, current: want });
    }
    return { want, outcome: 'confirmed' };
  } catch (err) {
    const reason = scrubAgentText((err as Error).message ?? String(err), systemPrompt).trim().slice(0, 200);
    return { want, outcome: 'refused', reason };
  }
}

/** What the turn says about its model, when it is not simply the one asked for and confirmed by the agent. */
export function describeModelOutcome(requested: string, state: SessionModelState | null, selection: ModelSelection | null): string | undefined {
  const want = scrubAgentText(requested).trim();
  const cleanCurrent = state ? scrubAgentText(state.current).trim() : null;
  const cleanSelWant = selection ? scrubAgentText(selection.want).trim() : null;
  if (selection?.outcome === 'refused') {
    const ran = cleanCurrent ? `"${cleanCurrent}"` : 'a model the agent did not report';
    return `The agent refused model "${cleanSelWant}" (${selection.reason}); the turn ran on ${ran}.`;
  }
  if (selection?.outcome === 'unconfirmed') {
    return `The agent accepted model "${cleanSelWant}" but did not report the model it runs; it is unconfirmed.`;
  }
  if (!cleanCurrent) {
    return want && want !== AGENT_DEFAULT_MODEL
      ? `The agent did not report which model it runs; "${want}" was asked for and is unconfirmed.`
      : 'The agent did not report which model it runs.';
  }
  if (selection && cleanCurrent !== cleanSelWant) return `Asked for model "${cleanSelWant}"; the agent runs "${cleanCurrent}".`;
  return undefined;
}

/**
 * Tier 2 Runtime: Managed CLI agents via the open Agent Client Protocol (@agentclientprotocol/sdk).
 * Supports Claude Code, Codex CLI, Antigravity / Gemini CLI, and OpenCode on the user's own
 * subscriptions/accounts without maintaining per-CLI bespoke stream parsers.
 */
export class AcpRuntime implements AgentRuntime {
  readonly id = 'acp';

  /** `drivers` defaults to the real CLIs; tests pass their own (e.g. a deferred `resolveCommand`). */
  private readonly drivers: readonly AcpDriverSpec[];

  constructor(drivers: readonly AcpDriverSpec[] = ACP_DRIVERS) {
    this.drivers = drivers;
  }

  supports(provider: ProviderKind): boolean {
    return this.drivers.some((d) => d.id === provider);
  }

  tierOf() {
    return 'managed_cli' as const;
  }

  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const start = Date.now();
    const spec = this.drivers.find((d) => d.id === req.provider);
    assert(spec, 'ACP_UNSUPPORTED_PROVIDER', `AcpRuntime does not support ${req.provider}`);
    assert(!req.signal?.aborted, 'ACP_ABORTED', 'ACP turn aborted before start');

    const cmd = await spec.resolveCommand();
    // A cancel that came while the command was looked up never starts a child.
    assert(!req.signal?.aborted, 'ACP_ABORTED', 'ACP turn aborted before start');
    assert(cmd, 'ACP_BINARY_MISSING', `${spec.label} binary not found on PATH. Install it or select another provider.`);

    const timeoutMs = Math.min(req.timeoutMs ?? ACP_DEFAULT_TURN_TIMEOUT_MS, ACP_MAX_TURN_TIMEOUT_MS);
    const cwd = req.cwd || process.cwd();
    const child = spawn(cmd.bin, cmd.args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: safeChildEnv() });

    let stderrLog = '';
    child.stderr?.on('data', (chunk) => {
      stderrLog = (stderrLog + String(chunk)).slice(-STDERR_TAIL_CHARS);
    });

    // Everything that must end the turn early funnels through one rejecting promise.
    let failTurn: (err: Error) => void = () => {};
    const failure = new Promise<never>((_, reject) => {
      failTurn = reject;
    });
    failure.catch(() => {}); // never an unhandled rejection when the turn wins the race
    // Abort and timeout fail the turn now and start ending the child; `finally` waits for it to exit.
    const tools = new AcpToolCalls(req.onToolEvent, req.systemPrompt);
    // A stop ends the open calls at once (while the caller still records them), and nothing the agent sends after it,
    // nor after a timeout, is reported.
    const onAbort = () => {
      tools.settle('cancelled');
      failTurn(new Error('aborted'));
      void killChildReliably(child);
    };
    req.signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (err) => failTurn(err));
    child.once('exit', (code, sig) => failTurn(new Error(`agent process exited early (code ${code}, signal ${sig})`)));
    const timer = setTimeout(() => {
      tools.settle('interrupted');
      failTurn(new Error(`timed out after ${timeoutMs}ms`));
      void killChildReliably(child);
    }, timeoutMs);

    let outcome: (AcpTurnOutcome & { prompt: string; inputTokens: number }) | undefined;
    let failed: { err: unknown } | null = null;
    try {
      assert(child.stdin && child.stdout, 'ACP_STDIO_MISSING', 'Failed to open stdio pipes for ACP child process');
      const stream = ndJsonStream(
        Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
      );
      outcome = await Promise.race([runAcpClientTurn(stream, req, cwd, tools), failure]);
    } catch (err) {
      failed = { err };
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
    }
    // A turn given up on (abort, timeout, exit) ends its open tool calls now, before the wait for the child.
    if (failed) tools.settle(req.signal?.aborted ? 'cancelled' : 'interrupted');
    // The turn settles only once the child is gone (bounded): a caller that releases the worktree and retries never
    // overlaps a CLI that is still writing to it. One that will not go fails the turn, so nothing is built on it.
    const gone = await killChildReliably(child);
    const stillRunning = `${spec.label} (pid ${child.pid}) did not exit after SIGKILL; it may still be running in ${cwd}.`;
    if (failed) throw new Error(`${formatAcpFailure(spec.id, failed.err, stderrLog, req.systemPrompt)}${gone ? '' : `\n${stillRunning}`}`);
    assert(gone, 'ACP_AGENT_STILL_RUNNING', stillRunning);
    assert(outcome, 'ACP_NO_OUTCOME', 'ACP turn ended without an outcome');

    const usage = acpTurnUsage(outcome.usage, {
      inputTokens: Math.max(50, outcome.inputTokens),
      outputTokens: Math.max(10, Math.ceil(outcome.text.length / 3.8)),
    });

    return {
      text: outcome.text,
      provider: req.provider,
      // What the agent reported it ran; when the agent reports no model (or only escapes), never present an unconfirmed or empty id.
      model: (outcome.activeModel ? scrubAgentText(outcome.activeModel).trim() : '') || 'unconfirmed',
      ...(outcome.modelNote ? { modelNote: outcome.modelNote } : {}),
      tier: 'managed_cli',
      family: familyOfProvider(req.provider),
      usage,
      externalSessionId: outcome.externalSessionId,
      toolCalls: outcome.toolCalls,
      durationMs: Date.now() - start,
    };
  }
}
