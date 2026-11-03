// Provider-neutral contract shared by every model adapter.
// Adapters must never substitute models or fall back to another billing path.
import type { ToolLabel } from '../core/toolLabel.ts';

export type ProviderId = 'chatgpt' | 'claude-cli' | 'openrouter' | 'fake';

export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelInfo {
  id: string;              // exact id sent to the provider
  displayName: string;
  /** Effort values this model accepts. `undefined` = not yet known (needs a live probe). */
  efforts?: Effort[];
  defaultEffort?: Effort;
  /** ChatGPT models: what Codex app-server `model/list` reports (Codex runs GPT reviewers/workers). null = no default reported. */
  codexDefaultEffort?: Effort | null;
  codexEfforts?: Effort[];
  /** Free-form notes, e.g. "may bill usage credits". */
  notes?: string[];
  /**
   * Whether the model takes image input, as the provider's catalog reports it (ChatGPT `input_modalities`, OpenRouter
   * `architecture.input_modalities`; Claude Code: every model). `undefined` = not reported, treated as no.
   */
  imageInput?: boolean;
}

export interface ModelCatalog {
  provider: ProviderId;
  models: ModelInfo[];
  fetchedAt: string;                // ISO time
  source: 'provider' | 'static-fallback';
}

/** A function-style tool the app exposes to the model (retrieval, proposals, ...). */
export interface ToolSpec {
  name: string;                     // snake_case, unique
  description: string;
  parameters: Record<string, unknown>; // JSON Schema (object)
}

export interface ToolCall { id: string; name: string; arguments: unknown }
/** An image handed to a model: an image source's bytes (base64) and exact MIME type. */
export interface ImageData { mime: string; base64: string }
export interface ToolResult {
  callId: string; output: string; isError?: boolean;
  /** Images returned with the text (read_source on an image), only when the adapter said it takes them (ImageSupport). */
  images?: ImageData[];
}
export type ToolExecutor = (call: ToolCall) => Promise<ToolResult>;

/** One conversational input item, already speaker-framed by the context builder. */
export interface InputItem {
  role: 'user' | 'assistant';
  text: string;
  /** Images attached to the owner's messages in this item (user items only; only for adapters that take them). */
  images?: ImageData[];
}

/** What an adapter can hand a model as images, for one model. Explicit per provider; never guessed. */
export interface ImageSupport {
  /** Images in the turn's input (the owner's attached images). */
  input: boolean;
  /** Images in a tool result (read_source on an image). */
  toolResults: boolean;
}
export const NO_IMAGES: ImageSupport = { input: false, toolResults: false };

export interface TurnRequest {
  /** Stable key of the provider session (discussion + participant). */
  sessionKey: string;
  model: string;
  effort?: Effort;
  /** Standing instructions (persona, roster, rules). */
  instructions: string;
  /**
   * Items to send this turn. Stateless providers (ChatGPT) get the full bounded context;
   * stateful ones (Claude CLI) get only the delta since their cursor.
   */
  input: InputItem[];
  tools?: ToolSpec[];
  executeTool?: ToolExecutor;
  /** Hard cap on tool-call rounds inside one turn. */
  maxToolRounds?: number;
  /** Read-only repository directory for providers with native file tools. */
  repoDir?: string;
  signal?: AbortSignal;
}

export interface UsageMeasured {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
  /** Cost in USD as reported by the provider for this turn (e.g. OpenRouter `usage.cost`). Never an estimate. */
  costUsd?: number;
}

/** Provider-reported limit info. Never an estimate. */
export interface LimitsReported {
  status?: string;                  // e.g. 'allowed' | 'allowed_warning' | 'rejected'
  windows?: { name: string; utilization?: number; resetsAt?: string }[];
  raw?: unknown;
}

export type TurnEvent =
  | { type: 'session'; providerSessionId: string; resumed: boolean }
  | { type: 'model'; reported: string }
  | { type: 'text'; delta: string }
  /** Reasoning text exactly as the provider streams it (GPT: reasoning summaries; Claude: thinking). Display only. */
  | { type: 'reasoning'; delta: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'tool_result'; result: ToolResult }
  | { type: 'notice'; level: 'info' | 'warn'; code: string; message: string }
  | { type: 'usage'; usage: UsageMeasured }
  | { type: 'limits'; limits: LimitsReported }
  | { type: 'done'; text: string }
  | { type: 'error'; code: string; message: string; retryable: boolean }
  | { type: 'cancelled'; partialText: string };

export interface ProviderStatus {
  provider: ProviderId;
  ready: boolean;
  account?: string;                 // display only, e.g. email/plan
  detail?: string;                  // why not ready
}

export interface ProviderAdapter {
  readonly id: ProviderId;
  status(): Promise<ProviderStatus>;
  listModels(opts?: { refresh?: boolean }): Promise<ModelCatalog>;
  /** Streams events. Exactly one terminal event: done | error | cancelled. */
  runTurn(req: TurnRequest): AsyncIterable<TurnEvent>;
  /**
   * The Activity label of a call to one of the provider's own tools (e.g. Claude Code's Read, Grep, Bash), from a fixed
   * table keyed by tool name; undefined for names it doesn't know. App tools describe themselves (core/tools.ts).
   */
  describeTool?(call: ToolCall, ctx: { repoDir?: string }): ToolLabel | undefined;
  /** Whether this model can be given images (in the input, in tool results). Absent = no images at all. */
  imageSupport?(model: string): Promise<ImageSupport>;
  /** Drop any native session state for this key (e.g. model change, new discussion). */
  closeSession(sessionKey: string): Promise<void>;
  shutdown(): Promise<void>;
}

export class ModelMismatchError extends Error {
  readonly requested: string;
  readonly reported: string;
  constructor(requested: string, reported: string) {
    super(`Provider reported model "${reported}" but "${requested}" was requested`);
    this.requested = requested;
    this.reported = reported;
  }
}

/** Env vars that would switch a CLI to separately billed API usage. Always scrubbed. */
export const BILLING_ENV_VARS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'OPENAI_API_KEY', 'OPENAI_BASE_URL',
  'CODEX_API_KEY', 'OPENROUTER_API_KEY',
];

export function scrubbedEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of BILLING_ENV_VARS) delete env[k];
  return { ...env, ...extra };
}
