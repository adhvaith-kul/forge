// Usage gating: no new agent starts while the provider itself reports a limit reached or a warning state.
// Explicit fields only — never a projection. Conservative by design: a provider warning pauses new starts
// (a pause never counts as a failed attempt), so nothing runs into paid overage.
import type { LimitsSnapshot } from '../usage/limits.ts';

export type Harness = 'claude_code' | 'codex';
export interface GateResult { allowed: boolean; reason?: string }

/** Latest `rate_limit_event.status` seen on any Claude stream (allowed | allowed_warning | rejected). */
/** `overageInUse` is set when a stream reports extra-usage credits being drawn (the owner forbids any). */
export interface StreamLimitState { claude?: { status: string; at: string; overageInUse?: boolean } }

export function gate(harness: Harness, snapshots: { claude?: LimitsSnapshot; chatgpt?: LimitsSnapshot }, stream: StreamLimitState): GateResult {
  if (harness === 'claude_code') {
    // A /usage report fetched after the stream event is the provider's newer word and supersedes it.
    const streamEv = stream.claude && !(snapshots.claude && Date.parse(snapshots.claude.fetchedAt) > Date.parse(stream.claude.at)) ? stream.claude : undefined;
    const st = streamEv?.status;
    if (streamEv?.overageInUse) return { allowed: false, reason: 'Claude reported usage drawing on extra-usage credits.' };
    if (st === 'rejected' || st === 'allowed_warning') return { allowed: false, reason: `Claude reported rate limit status "${st}".` };
    for (const w of snapshots.claude?.windows ?? []) {
      if (w.usedPercent >= 100) return { allowed: false, reason: `Claude reports ${w.label} at ${w.usedPercent}%.` };
      if (w.severity && w.severity !== 'normal') return { allowed: false, reason: `Claude reports ${w.label} severity "${w.severity}".` };
    }
    return { allowed: true };
  }
  const s = snapshots.chatgpt;
  const extra = (s?.extra ?? {}) as { limitReached?: string | null; ordinaryUsageAllowed?: boolean | null };
  if (extra.limitReached) return { allowed: false, reason: `ChatGPT plan reports "${extra.limitReached}".` };
  if (extra.ordinaryUsageAllowed === false) return { allowed: false, reason: 'ChatGPT plan reports ordinary usage not allowed.' };
  for (const w of s?.windows ?? []) if (w.usedPercent >= 100) return { allowed: false, reason: `ChatGPT plan reports ${w.label} at ${w.usedPercent}%.` };
  return { allowed: true };
}
