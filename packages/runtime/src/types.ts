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
  costUsd: number;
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
  onToolEvent?: (ev: { phase: 'start' | 'end'; name: string; args?: Record<string, unknown>; result?: string }) => void;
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
