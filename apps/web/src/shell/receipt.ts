import { RailUpdateMetaSchema, type RailUpdateMeta, type TurnReceipt } from '#shared';

// Reading what a Studio message's `meta` carries. Pure (no React/DOM).

const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** `meta.receipt`, or null when absent or malformed. */
export function readReceipt(meta: Record<string, unknown>): TurnReceipt | null {
  const r = meta.receipt as Partial<TurnReceipt> | undefined;
  if (!r || typeof r !== 'object') return null;
  if (typeof r.model !== 'string' || typeof r.provider !== 'string' || typeof r.sessionId !== 'string') return null;
  const toolCounts = r.toolCounts && typeof r.toolCounts === 'object' ? Object.entries(r.toolCounts).filter(([, n]) => count(n) > 0) : null;
  return {
    provider: r.provider,
    model: r.model,
    tier: r.tier === 'owned' ? 'owned' : 'managed_cli',
    sessionId: r.sessionId,
    inputTokens: count(r.inputTokens),
    outputTokens: count(r.outputTokens),
    cacheReadTokens: count(r.cacheReadTokens),
    costUsd: count(r.costUsd),
    durationMs: count(r.durationMs),
    toolsUsed: Array.isArray(r.toolsUsed) ? r.toolsUsed.filter((t): t is string => typeof t === 'string') : [],
    ...(toolCounts ? { toolCounts: Object.fromEntries(toolCounts) } : {}),
    ...(typeof r.note === 'string' && r.note ? { note: r.note } : {}),
  };
}

/** One row per distinct tool; `calls` is null on receipts from before calls were counted. */
export function receiptTools(receipt: TurnReceipt): Array<{ name: string; calls: number | null }> {
  return [...new Set(receipt.toolsUsed)].map((name) => ({ name, calls: receipt.toolCounts?.[name] ?? null }));
}

/** Tokens sent, and how much of them came from the cache. */
export function receiptTokens(receipt: TurnReceipt): { totalIn: number; cachedPct: number; out: number } {
  const totalIn = receipt.inputTokens + receipt.cacheReadTokens;
  return { totalIn, cachedPct: totalIn > 0 ? Math.round((receipt.cacheReadTokens / totalIn) * 100) : 0, out: receipt.outputTokens };
}

/** `meta.railUpdate`, or null when absent or malformed (the message then renders as plain prose). */
export function readRailUpdate(meta: Record<string, unknown>): RailUpdateMeta | null {
  const parsed = RailUpdateMetaSchema.safeParse(meta.railUpdate);
  return parsed.success ? parsed.data : null;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const k = n / 1000;
  return `${k >= 100 ? Math.round(k) : k.toFixed(1).replace(/\.0$/, '')}k`;
}

export function formatCost(usd: number): string {
  return usd >= 0.01 ? `$${usd.toFixed(2)}` : `$${usd.toFixed(4)}`;
}
