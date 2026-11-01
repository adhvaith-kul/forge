// Usage gating: no new agent starts while the provider itself reports a limit reached or a warning state.
// Explicit fields only — never a projection. Conservative by design: a provider warning pauses new starts
// (a pause never counts as a failed attempt), so nothing runs into paid overage.
import type { LimitsSnapshot } from '../usage/limits.ts';

export type Harness = 'claude_code' | 'codex';
/**
 * Why starts are blocked, from the provider's explicit fields: limit reached, a warning state, paid extra usage in use, or
 * a reported window at or above the owner's stop-at percentage (usage/budgets.ts, below 100).
 */
export type GateCode = 'rate_limited' | 'usage_warning' | 'extra_usage' | 'plan_threshold';
export interface GateResult { allowed: boolean; reason?: string; code?: GateCode }

/** Latest `rate_limit_event.status` seen on any Claude stream (allowed | allowed_warning | rejected). */
/** `overageInUse` is set when a stream reports extra-usage credits being drawn (the owner forbids any). */
export interface StreamLimitState { claude?: { status: string; at: string; overageInUse?: boolean } }

/**
 * `stopAtPercent`: the owner's threshold (1–100, default 100): a reported window at or above it blocks starts. 100 keeps
 * the provider's own "full" as the only percentage rule. The reported percentage is compared as reported, never projected.
 * `warnings` (default true): whether the provider's early warnings (Claude's `allowed_warning` status, a window severity
 * other than normal) block. Discussion replies pass false: they stop only at a hard limit (a window at 100%, Claude
 * `rejected`, ChatGPT `limitReached` / ordinary usage not allowed), extra-usage credits in use, or the stop-at percentage.
 */
export function gate(harness: Harness, snapshots: { claude?: LimitsSnapshot; chatgpt?: LimitsSnapshot }, stream: StreamLimitState, o: { stopAtPercent?: number; warnings?: boolean } = {}): GateResult {
  const stopAt = o.stopAtPercent ?? 100;
  const warnings = o.warnings ?? true;
  const atThreshold = (who: string, label: string, used: number): GateResult | undefined => {
    if (used >= 100) return { allowed: false, code: 'rate_limited', reason: `${who} reports ${label} at ${used}%.` };
    if (used >= stopAt) return { allowed: false, code: 'plan_threshold', reason: `${who} reports ${label} at ${used}%; your stop-at percentage is ${stopAt}%.` };
    return undefined;
  };
  if (harness === 'claude_code') {
    // A /usage report fetched after the stream event is the provider's newer word and supersedes it.
    const streamEv = stream.claude && !(snapshots.claude && Date.parse(snapshots.claude.fetchedAt) > Date.parse(stream.claude.at)) ? stream.claude : undefined;
    const st = streamEv?.status;
    if (streamEv?.overageInUse) return { allowed: false, code: 'extra_usage', reason: 'Claude reported usage drawing on extra-usage credits.' };
    if (st === 'rejected' || (warnings && st === 'allowed_warning')) return { allowed: false, code: st === 'rejected' ? 'rate_limited' : 'usage_warning', reason: `Claude reported rate limit status "${st}".` };
    for (const w of snapshots.claude?.windows ?? []) {
      const hit = atThreshold('Claude', w.label, w.usedPercent);
      if (hit) return hit;
      if (warnings && w.severity && w.severity !== 'normal') return { allowed: false, code: 'usage_warning', reason: `Claude reports ${w.label} severity "${w.severity}".` };
    }
    return { allowed: true };
  }
  const s = snapshots.chatgpt;
  const extra = (s?.extra ?? {}) as { limitReached?: string | null; ordinaryUsageAllowed?: boolean | null };
  if (extra.limitReached) return { allowed: false, code: 'rate_limited', reason: `ChatGPT plan reports "${extra.limitReached}".` };
  if (extra.ordinaryUsageAllowed === false) return { allowed: false, code: 'rate_limited', reason: 'ChatGPT plan reports ordinary usage not allowed.' };
  for (const w of s?.windows ?? []) { const hit = atThreshold('ChatGPT plan', w.label, w.usedPercent); if (hit) return hit; }
  return { allowed: true };
}
