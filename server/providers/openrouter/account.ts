// OpenRouter account access: the inference API key, an optional management (provisioning) key,
// and the read-only account endpoints the app uses to stay inside the owner's limits.
//
// - GET /key      (inference key)  → the key's label, spending limit, remaining limit and usage.
// - GET /credits  (management key) → total credits purchased and used on the account.
//
// Keys live only in the SecretStore and in this process's memory. They are never logged,
// never put in error messages (see redact) and never returned to clients. The app never
// buys credits and never changes key limits: everything here is read-only on OpenRouter.
import type { SecretStore } from '../../secrets/store.ts';

export const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
export const SECRET_API_KEY = 'openrouter.api_key';
export const SECRET_MANAGEMENT_KEY = 'openrouter.management_key';
/** Where the owner manages credits and key limits. The app never does either itself. */
export const OPENROUTER_CREDITS_URL = 'https://openrouter.ai/settings/credits';
export const OPENROUTER_KEYS_URL = 'https://openrouter.ai/settings/keys';

export class OpenRouterError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  /** HTTP status OpenRouter answered with (not the status our API should use). */
  readonly upstreamStatus?: number;
  constructor(code: string, message: string, opts: { retryable?: boolean; upstreamStatus?: number } = {}) {
    super(message);
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.upstreamStatus = opts.upstreamStatus;
  }
}

/** GET /key, as OpenRouter reports it (USD amounts, exactly as returned). */
export interface KeyStatus {
  label: string | null;
  /** Spending limit set on this key; null = no key limit. */
  limit: number | null;
  /** Remaining under the key limit (for the current reset period); null = no key limit. */
  limitRemaining: number | null;
  /** 'daily' | 'weekly' | 'monthly' | null (never resets). */
  limitReset: string | null;
  usage: number | null;
  usageDaily: number | null;
  usageWeekly: number | null;
  usageMonthly: number | null;
  isFreeTier: boolean | null;
}

/** GET /credits (management key), in USD exactly as returned. */
export interface Credits {
  totalCredits: number;
  totalUsage: number;
}

export interface OpenRouterAccountOptions {
  secrets: SecretStore;
  baseUrl?: string;
  fetch?: typeof fetch;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const strOrNull = (v: unknown): string | null => (typeof v === 'string' ? v : null);

export function parseKeyStatus(json: unknown): KeyStatus {
  const d = ((json as { data?: unknown } | null)?.data ?? {}) as Record<string, unknown>;
  return {
    label: strOrNull(d.label),
    limit: num(d.limit),
    limitRemaining: num(d.limit_remaining),
    limitReset: strOrNull(d.limit_reset),
    usage: num(d.usage),
    usageDaily: num(d.usage_daily),
    usageWeekly: num(d.usage_weekly),
    usageMonthly: num(d.usage_monthly),
    isFreeTier: typeof d.is_free_tier === 'boolean' ? d.is_free_tier : null,
  };
}

/** True when OpenRouter reports the key's own spending limit as used up. */
export function keyLimitExhausted(k: KeyStatus): boolean {
  return k.limitRemaining !== null && k.limitRemaining <= 0;
}

/** Reads an OpenRouter error body ({error:{code,message,metadata}}) without throwing. */
export async function readOpenRouterError(res: Response): Promise<{ status: number; message?: string; metadata?: Record<string, unknown>; raw?: Record<string, unknown> }> {
  const text = await res.text().catch(() => '');
  const out: { status: number; message?: string; metadata?: Record<string, unknown>; raw?: Record<string, unknown> } = { status: res.status };
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    out.raw = j;
    const er = j.error;
    if (er && typeof er === 'object') {
      const e = er as Record<string, unknown>;
      if (typeof e.message === 'string') out.message = e.message;
      if (e.metadata && typeof e.metadata === 'object') out.metadata = e.metadata as Record<string, unknown>;
    } else if (typeof er === 'string') out.message = er;
    if (!out.message && typeof j.message === 'string') out.message = j.message;
  } catch {
    if (text) out.message = text.slice(0, 300);
  }
  return out;
}

export class OpenRouterAccount {
  readonly baseUrl: string;
  private readonly secrets: SecretStore;
  private readonly fetchImpl: typeof fetch;
  /** In-memory copies (undefined = not loaded yet, null = absent). */
  private apiKeyCache: string | null | undefined;
  private mgmtKeyCache: string | null | undefined;

  constructor(opts: OpenRouterAccountOptions) {
    this.secrets = opts.secrets;
    this.baseUrl = (opts.baseUrl ?? OPENROUTER_API_BASE).replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
  }

  // ---------------------------------------------------------------- keys

  /** The inference key, for the adapter's Authorization header only. */
  async apiKey(): Promise<string | undefined> {
    if (this.apiKeyCache === undefined) this.apiKeyCache = (await this.secrets.get(SECRET_API_KEY)) ?? null;
    return this.apiKeyCache ?? undefined;
  }

  private async managementKey(): Promise<string | undefined> {
    if (this.mgmtKeyCache === undefined) this.mgmtKeyCache = (await this.secrets.get(SECRET_MANAGEMENT_KEY)) ?? null;
    return this.mgmtKeyCache ?? undefined;
  }

  async hasKey(): Promise<boolean> { return (await this.apiKey()) !== undefined; }
  async hasManagementKey(): Promise<boolean> { return (await this.managementKey()) !== undefined; }

  /** Validates the key with GET /key and stores it only if OpenRouter accepts it. */
  async setKey(apiKey: string): Promise<KeyStatus> {
    const key = apiKey.trim();
    if (!key) throw new OpenRouterError('invalid_key', 'Enter an OpenRouter API key.');
    const status = await this.fetchKeyStatus(key, 'validate');
    await this.secrets.set(SECRET_API_KEY, key);
    this.apiKeyCache = key;
    return status;
  }

  async clearKey(): Promise<void> {
    await this.secrets.delete(SECRET_API_KEY);
    this.apiKeyCache = null;
  }

  /**
   * Validates a management key with GET /credits (the only call it is used for) and stores it
   * only if OpenRouter accepts it.
   */
  async setManagementKey(key: string): Promise<Credits> {
    const k = key.trim();
    if (!k) throw new OpenRouterError('invalid_key', 'Enter an OpenRouter management key.');
    const credits = await this.fetchCredits(k, 'validate');
    await this.secrets.set(SECRET_MANAGEMENT_KEY, k);
    this.mgmtKeyCache = k;
    return credits;
  }

  async clearManagementKey(): Promise<void> {
    await this.secrets.delete(SECRET_MANAGEMENT_KEY);
    this.mgmtKeyCache = null;
  }

  // ---------------------------------------------------------------- account reads

  /** GET /key with the stored inference key; null when no key is stored. */
  async keyStatus(signal?: AbortSignal): Promise<KeyStatus | null> {
    const key = await this.apiKey();
    if (!key) return null;
    return this.fetchKeyStatus(key, 'use', signal);
  }

  /** GET /credits with the stored management key; null when no management key is stored. */
  async credits(): Promise<Credits | null> {
    const key = await this.managementKey();
    if (!key) return null;
    return this.fetchCredits(key, 'use');
  }

  /** Removes any stored key (and anything shaped like an OpenRouter key) from text. */
  async redact(text: string): Promise<string> {
    return this.redactSync(text, [await this.apiKey(), await this.managementKey()]);
  }

  redactSync(text: string, extra: (string | undefined)[] = []): string {
    let out = text;
    for (const k of [this.apiKeyCache, this.mgmtKeyCache, ...extra]) {
      if (k) out = out.split(k).join('[redacted]');
    }
    return out.replace(/sk-or-[A-Za-z0-9_-]{8,}/g, '[redacted]');
  }

  // ---------------------------------------------------------------- HTTP

  private async get(path: string, key: string, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: 'GET', headers: { accept: 'application/json', authorization: `Bearer ${key}` }, signal,
      });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new OpenRouterError('network', this.redactSync(`Could not reach OpenRouter: ${(e as Error)?.message ?? String(e)}`, [key]), { retryable: true });
    }
  }

  private async fetchKeyStatus(key: string, mode: 'validate' | 'use', signal?: AbortSignal): Promise<KeyStatus> {
    const res = await this.get('/key', key, signal);
    if (!res.ok) throw await this.accountError(res, key, mode, 'API key');
    const json = await res.json().catch(() => undefined) as unknown;
    if (!json || typeof json !== 'object' || !('data' in json)) {
      throw new OpenRouterError('bad_response', 'OpenRouter GET /key returned an unexpected response.');
    }
    return parseKeyStatus(json);
  }

  private async fetchCredits(key: string, mode: 'validate' | 'use'): Promise<Credits> {
    const res = await this.get('/credits', key);
    if (!res.ok) throw await this.accountError(res, key, mode, 'management key');
    const json = await res.json().catch(() => undefined) as { data?: Record<string, unknown> } | undefined;
    const totalCredits = num(json?.data?.total_credits);
    const totalUsage = num(json?.data?.total_usage);
    if (totalCredits === null || totalUsage === null) {
      throw new OpenRouterError('bad_response', 'OpenRouter GET /credits returned an unexpected response.');
    }
    return { totalCredits, totalUsage };
  }

  private async accountError(res: Response, key: string, mode: 'validate' | 'use', what: string): Promise<OpenRouterError> {
    const info = await readOpenRouterError(res);
    const detail = info.message ? `: ${this.redactSync(info.message.slice(0, 300), [key])}` : '';
    if (res.status === 401 || res.status === 403) {
      return mode === 'validate'
        ? new OpenRouterError('invalid_key', `OpenRouter rejected this ${what} (HTTP ${res.status})${detail}. Check the key in ${OPENROUTER_KEYS_URL}.`, { upstreamStatus: res.status })
        : new OpenRouterError('auth', `OpenRouter rejected the stored ${what} (HTTP ${res.status})${detail}. Replace it in Providers.`, { upstreamStatus: res.status });
    }
    if (res.status === 429) return new OpenRouterError('rate_limited', `OpenRouter rate-limited the request${detail}`, { retryable: true, upstreamStatus: 429 });
    return new OpenRouterError(res.status >= 500 ? 'server_error' : 'provider_error', `OpenRouter error (HTTP ${res.status})${detail}`,
      { retryable: res.status >= 500, upstreamStatus: res.status });
  }
}
