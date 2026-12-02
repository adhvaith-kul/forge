// Gemini API account access: stores the owner's Google AI Studio / Gemini API key
// in the SecretStore and validates it against the Gemini REST API.
//
// Keys live only in the SecretStore and in this process's memory. They are never logged,
// never put in error messages (see redact), and never returned to clients.
import type { SecretStore } from '../../secrets/store.ts';

export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
export const SECRET_GEMINI_API_KEY = 'gemini.api_key';
export const GEMINI_KEYS_URL = 'https://aistudio.google.com/apikey';

export class GeminiError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly upstreamStatus?: number;
  constructor(code: string, message: string, opts: { retryable?: boolean; upstreamStatus?: number } = {}) {
    super(message);
    this.code = code;
    this.retryable = opts.retryable ?? false;
    this.upstreamStatus = opts.upstreamStatus;
  }
}

export interface GeminiAccountOptions {
  secrets: SecretStore;
  baseUrl?: string;
  fetch?: typeof fetch;
}

/** Reads a Gemini API error body ({error:{code,message,status}}) without throwing. */
export async function readGeminiError(res: Response): Promise<{ status: number; message?: string; apiStatus?: string }> {
  const text = await res.text().catch(() => '');
  const out: { status: number; message?: string; apiStatus?: string } = { status: res.status };
  try {
    const j = JSON.parse(text) as Record<string, unknown>;
    const er = j.error;
    if (er && typeof er === 'object') {
      const e = er as Record<string, unknown>;
      if (typeof e.message === 'string') out.message = e.message;
      if (typeof e.status === 'string') out.apiStatus = e.status;
    } else if (typeof er === 'string') {
      out.message = er;
    }
    if (!out.message && typeof j.message === 'string') out.message = j.message;
  } catch {
    if (text) out.message = text.slice(0, 300);
  }
  return out;
}

export class GeminiAccount {
  readonly baseUrl: string;
  private readonly secrets: SecretStore;
  private readonly fetchImpl: typeof fetch;
  /** In-memory copy (undefined = not loaded yet, null = absent). */
  private apiKeyCache: string | null | undefined;

  constructor(opts: GeminiAccountOptions) {
    this.secrets = opts.secrets;
    this.baseUrl = (opts.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** The API key, for the adapter's x-goog-api-key header only. */
  async apiKey(): Promise<string | undefined> {
    if (this.apiKeyCache === undefined) this.apiKeyCache = (await this.secrets.get(SECRET_GEMINI_API_KEY)) ?? null;
    return this.apiKeyCache ?? undefined;
  }

  async hasKey(): Promise<boolean> { return (await this.apiKey()) !== undefined; }

  /** Validates the key against GET /models, then stores it in the SecretStore. */
  async setKey(rawKey: string): Promise<{ modelCount: number }> {
    const key = rawKey.trim();
    if (!key || /\s/.test(key)) throw new GeminiError('invalid_key', 'That does not look like a Gemini API key.');
    const modelCount = await this.validateKey(key);
    await this.secrets.set(SECRET_GEMINI_API_KEY, key);
    this.apiKeyCache = key;
    return { modelCount };
  }

  async clearKey(): Promise<void> {
    await this.secrets.delete(SECRET_GEMINI_API_KEY);
    this.apiKeyCache = null;
  }

  /** Replaces any known key in `text` so it can never leak into logs or client errors. */
  redactSync(text: string, extras: (string | undefined)[] = []): string {
    let out = text;
    for (const s of [this.apiKeyCache, ...extras]) {
      if (s && s.length >= 4) out = out.split(s).join('[redacted]');
    }
    return out;
  }

  private async validateKey(key: string): Promise<number> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}/models?pageSize=50`, {
        method: 'GET',
        headers: { accept: 'application/json', 'x-goog-api-key': key },
      });
    } catch (e) {
      throw new GeminiError('network', this.redactSync(`Could not reach Gemini API: ${(e as Error)?.message ?? String(e)}`, [key]), { retryable: true });
    }
    if (!res.ok) {
      const info = await readGeminiError(res);
      const detail = info.message ? `: ${this.redactSync(info.message, [key]).slice(0, 200)}` : '';
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        throw new GeminiError('auth', `Gemini rejected that API key${detail}`, { upstreamStatus: res.status });
      }
      if (res.status === 429) {
        throw new GeminiError('rate_limited', `Gemini rate-limited the key check${detail}`, { retryable: true, upstreamStatus: res.status });
      }
      throw new GeminiError('upstream', `Gemini answered ${res.status}${detail}`, { retryable: res.status >= 500, upstreamStatus: res.status });
    }
    const json = await res.json().catch(() => undefined) as { models?: unknown } | undefined;
    return Array.isArray(json?.models) ? json.models.length : 0;
  }
}
