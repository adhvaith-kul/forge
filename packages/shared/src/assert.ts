// TigerStyle safety primitives: explicit bounds, positive/negative-space assertions, fail-fast invariants.

export class InvariantError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`[Invariant:${code}] ${message}`);
    this.name = 'InvariantError';
    this.code = code;
  }
}

/**
 * An invariant about particular attachments a message names (`ATTACHMENT_GONE`, `ATTACHMENT_IN_USE`): `attachmentIds`
 * are the ids that caused it. An error response carries them beside `error` and `code`.
 */
export class AttachmentInvariantError extends InvariantError {
  readonly attachmentIds: string[];
  constructor(code: string, message: string, attachmentIds: readonly string[]) {
    super(code, message);
    this.name = 'AttachmentInvariantError';
    this.attachmentIds = [...attachmentIds];
  }
}

export function assert(condition: unknown, code: string, message: string): asserts condition {
  if (!condition) {
    throw new InvariantError(code, message);
  }
}

export function assertNonEmpty(value: string | null | undefined, code: string, label: string): asserts value is string {
  assert(typeof value === 'string' && value.trim().length > 0, code, `${label} must be non-empty`);
}

export function assertRange(value: number, min: number, max: number, code: string, label: string): void {
  assert(Number.isFinite(value) && value >= min && value <= max, code, `${label} (${value}) must be in [${min}, ${max}]`);
}

export function assertUnreachable(value: never, code = 'UNREACHABLE'): never {
  throw new InvariantError(code, `Unexpected value: ${String(value)}`);
}

/** Explicit upper bounds across the system (TigerStyle: nothing is unbounded). */
export const LIMITS = {
  MAX_TOOL_ROUNDS: 40,
  MAX_INLINE_TOOL_CHARS: 2_400,
  MAX_VAULT_ENTRY_BYTES: 2_000_000,
  MAX_TASK_RETRIES: 3,
  MAX_MOCKUP_BYTES: 200_000,
  MAX_MOCKUP_SCREENS: 60,
  DEFAULT_HANDOFF_RATIO: 0.65,
  DEFAULT_PRUNE_RATIO: 0.55,
  MAX_DIFFMAP_NODES: 24,
  MAX_STUDIO_AUTO_TURNS: 8,
  MAX_WS_PAYLOAD_BYTES: 1_048_576,
} as const;

/** Hard cap for procedural repo memory (.assembly-line/memory.md) to keep prefix cache compact (~4k tokens). */
export const MAX_MEMORY_MD_BYTES = 16_000;

/** Fail fast (before SQLite or git) when memory.md content would exceed {@link MAX_MEMORY_MD_BYTES}. */
export function assertMemoryWithinCap(content: string): void {
  // UTF-8 byte length (same as Buffer.byteLength(content, 'utf8'); TextEncoder keeps #shared browser-safe).
  const bytes = new TextEncoder().encode(content).byteLength;
  assert(
    bytes <= MAX_MEMORY_MD_BYTES,
    'MEMORY_CAP_EXCEEDED',
    `memory.md is ${bytes} bytes (max ${MAX_MEMORY_MD_BYTES}). Condense or retire stale conventions before saving.`,
  );
}
