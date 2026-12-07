import type { ModelFamily, ProviderKind, ProviderStatus, RuntimeTier } from '#shared';

export interface RuntimeToolSpec {
  name: string;
  description: string;
  /** JSON Schema object for tool parameters. */
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<string> | string;
}

export type PermissionPolicy = 'read_only' | 'workspace_write';

/**
 * What a message was sent with, given to the model. `path` is the absolute path of the stored bytes. `text` is a text
 * file or a pasted text; `file` is a PDF; `note` is what is given in place of an attachment that cannot be sent (its
 * bytes are gone, or an image is too large), as text.
 */
export type RuntimeAttachment =
  | {
      kind: 'image';
      name: string;
      mimeType: string;
      path: string;
      sizeBytes: number;
      /** The bytes as base64, read when first asked for: only a runtime that sends the image as an image asks. */
      data: () => string;
    }
  | { kind: 'text'; name: string; mimeType: string; path: string; text: string }
  | { kind: 'file'; name: string; mimeType: string; path: string; sizeBytes: number }
  | { kind: 'note'; name: string; text: string };

export interface RuntimeMessage {
  role: 'user' | 'assistant';
  content: string;
  /** Only on the message being answered; earlier ones name theirs in `content`. */
  attachments?: RuntimeAttachment[];
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** This turn's cost in USD: reported by the agent where it says (for an ACP session, the change of its cumulative cost), else 0. */
  costUsd: number;
  /** Tokens in the agent's own context after the turn, as the agent reported it (ACP `usage_update.used`). */
  contextUsed?: number;
  /** The agent's context window, as it reported it (ACP `usage_update.size`). */
  contextWindow?: number;
  /** The session's cumulative cost in USD, as the agent reported it (ACP `usage_update.cost`, USD only). */
  sessionCostUsd?: number;
  /**
   * `reported`: the agent itself reported usage for this turn (context use and window, or token counts); `estimated`:
   * nothing was reported and the token counts are this client's estimate. Absent on runtimes that always report.
   */
  usageSource?: 'reported' | 'estimated';
}

/**
 * One tool call of a turn starting or ending. `name`, `args` and `result` are what every runtime sends; the rest is
 * detail a runtime adds where it has it. Every call that starts also ends, on every way a turn can finish (completion,
 * stop, error, the agent exiting); one ended by the turn finishing carries the status that says so.
 */
export interface RuntimeToolEvent {
  phase: 'start' | 'end';
  name: string;
  args?: Record<string, unknown>;
  result?: string;
  /** The call's id, the same on its start and end. */
  id?: string;
  /** The agent's tool kind (ACP `ToolKind`: read, edit, execute, …). */
  kind?: string;
  /** What the call was given, bounded and scrubbed. */
  input?: Record<string, unknown>;
  /** End only: what the call returned, bounded and scrubbed. */
  output?: string;
  /**
   * End only: `completed` or `failed` as the agent reported it; `cancelled` when the turn was stopped; `interrupted`
   * when the turn failed or its agent exited first; `unfinished` when the turn completed without the agent ending it.
   */
  status?: string;
}

export interface RuntimeTurnRequest {
  provider: ProviderKind;
  model: string;
  systemPrompt: string;
  messages: RuntimeMessage[];
  cwd?: string;
  tools?: RuntimeToolSpec[];
  mcpServerUrl?: string;
  mcpBearerToken?: string;
  /**
   * Tier 2: further MCP servers the agent starts over stdio for this turn (ACP `McpServerStdio`), beside the
   * `assembly-line` one. Owned runtimes ignore them.
   */
  extraMcpServers?: Array<{ name: string; command: string; args: string[]; env?: Array<{ name: string; value: string }> }>;
  /**
   * What a Tier 2 agent may do in `cwd`. Defaults to `'read_only'` (safe): file mutations and command
   * execution permission requests are rejected. Only Build workers in an isolated worktree get
   * `'workspace_write'`.
   */
  permissionPolicy?: PermissionPolicy;
  /** Tier 2: resume this ACP session (when the CLI advertises resume/load) instead of starting a new one. */
  externalSessionId?: string;
  /** What a resumed session is sent instead of `messages`: everything it has not seen. Default: all of `messages`. */
  resumeMessages?: RuntimeMessage[];
  /** Hard upper bound for the whole turn. Tier 2 defaults to 30 minutes. */
  timeoutMs?: number;
  apiKeys?: Partial<Record<string, string>>;
  maxToolRounds?: number;
  signal?: AbortSignal;
  onTextDelta?: (delta: string) => void;
  /** The model's reasoning as it is written, where the runtime receives it (not every provider or model sends it). */
  onThoughtDelta?: (delta: string) => void;
  onToolEvent?: (ev: RuntimeToolEvent) => void;
}

export interface RuntimeTurnResult {
  text: string;
  provider: ProviderKind;
  /** The model that ran, as the runtime knows it (Tier 2: as the agent reports it, when it does). */
  model: string;
  /** Set when the model that ran is not the one asked for, and why (e.g. the agent refused the selection). */
  modelNote?: string;
  tier: RuntimeTier;
  family: ModelFamily;
  usage: TurnUsage;
  externalSessionId?: string;
  toolCalls: Array<{ name: string; args: Record<string, unknown>; result: string }>;
  durationMs: number;
}

export interface AgentRuntime {
  readonly id: string;
  supports(provider: ProviderKind): boolean;
  tierOf(provider: ProviderKind): RuntimeTier;
  runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult>;
}

/** How a model is given attachments, where that is known before the call: its id and whether it takes images. */
export interface ModelInput {
  modelId: string;
  images: boolean;
}

export interface RuntimeRegistry {
  detectProviders(apiKeys?: Partial<Record<string, string>>): Promise<ProviderStatus[]>;
  tierOf(provider: ProviderKind): RuntimeTier;
  familyOf(provider: ProviderKind, model?: string): ModelFamily;
  runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult>;
  /** The context window of the model a call with this provider and model uses; null where it is not known before the call. */
  contextWindowOf?(provider: ProviderKind, model: string): number | null;
  /** How that model is given attachments; null where it is not known before the call. */
  modelInputOf?(provider: ProviderKind, model: string): ModelInput | null;
}
