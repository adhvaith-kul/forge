// Provider-reported plan limits, read from the owner's own CLIs. Structured data only — never parsed from display text.
//  - Claude: the `get_usage` control request to a locked-down `claude -p` stream-json process (no turn, zero tokens).
//    (Claude Code 2.1.308 stopped emitting `usage_report` from the `/usage` command, so that path is gone.)
//  - ChatGPT plan: `codex app-server` → `account/rateLimits/read` (+ `account/rateLimits/updated` notifications).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubbedEnv } from '../providers/types.ts';
import { codexEnv } from '../orchestrator/codexProfile.ts';

export interface LimitWindow {
  /** Stable key, e.g. 'session', 'weekly_all', 'weekly_scoped:Fable', 'primary', 'secondary'. */
  key: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  windowMinutes?: number | null;
  severity?: string | null;
}

export interface LimitsSnapshot {
  provider: 'claude-cli' | 'chatgpt';
  source: string;                 // where the numbers came from (shown in the UI)
  fetchedAt: string;
  plan?: string | null;
  windows: LimitWindow[];
  /** Paid overage / credits state, exactly as reported. */
  extra?: Record<string, unknown> | null;
  error?: string;
}

// ---------------------------------------------------------------------------------------------- Claude

type ClaudeRateLimits = { limits?: any[] | null; extra_usage?: Record<string, unknown> | null };

/** Plan names for Claude's explicit tier values (from Claude Code's own account record). Unknown values show no tier. */
const CLAUDE_TIERS: Record<string, string> = { default_claude_max_20x: 'Max 20x', default_claude_max_5x: 'Max 5x' };
/** Plan names for `subscription_type` as reported by `get_usage`. Unknown values are shown as reported. */
const CLAUDE_SUBSCRIPTIONS: Record<string, string> = { max: 'Max', pro: 'Pro', team: 'Team', enterprise: 'Enterprise' };

/** The plan label: the explicit tier if Claude Code recorded a known one, else the reported subscription type. */
export function claudePlanName(subscriptionType: unknown, tier: unknown): string | null {
  if (typeof tier === 'string' && CLAUDE_TIERS[tier]) return CLAUDE_TIERS[tier];
  if (typeof subscriptionType !== 'string' || !subscriptionType) return null;
  return CLAUDE_SUBSCRIPTIONS[subscriptionType] ?? subscriptionType;
}

/** Maps Claude's structured rate limits (`limits[]` + `extra_usage`) to a snapshot. Exported for tests. */
export function claudeLimitsFromRateLimits(rl: ClaudeRateLimits | null | undefined, o: { fetchedAt?: string; plan?: string | null } = {}): LimitsSnapshot {
  const fetchedAt = o.fetchedAt ?? new Date().toISOString();
  if (!rl?.limits) return { provider: 'claude-cli', source: 'Claude Code', fetchedAt, plan: o.plan ?? null, windows: [], error: 'Claude Code did not return a usage report.' };
  const windows: LimitWindow[] = rl.limits.map((l: any) => {
    const scope = l.scope?.model?.display_name ?? l.scope?.surface ?? null;
    const label = l.kind === 'session' ? 'Current session (5 hours)'
      : l.kind === 'weekly_all' ? 'This week, all models'
        : scope ? `This week, ${scope}` : String(l.kind);
    return { key: scope ? `${l.kind}:${scope}` : String(l.kind), label, usedPercent: Number(l.percent ?? 0),
      resetsAt: l.resets_at ?? null, severity: l.severity ?? null };
  });
  return { provider: 'claude-cli', source: 'Claude Code', fetchedAt, plan: o.plan ?? null, windows, extra: rl.extra_usage ?? null };
}

/** Maps a `get_usage` control response to a snapshot. Exported for tests. */
export function claudeLimitsFromUsage(res: any, o: { fetchedAt?: string; tier?: unknown } = {}): LimitsSnapshot {
  return claudeLimitsFromRateLimits(res?.rate_limits, { fetchedAt: o.fetchedAt, plan: claudePlanName(res?.subscription_type, o.tier) });
}

/** Older Claude Code: `usage_report.rate_limits` inside `/usage` stream-json events. Kept for fixtures. */
export function claudeLimitsFromEvents(events: unknown[], fetchedAt = new Date().toISOString()): LimitsSnapshot {
  const report = events.map(findUsageReport).find(Boolean) as { rate_limits?: ClaudeRateLimits } | undefined;
  return claudeLimitsFromRateLimits(report?.rate_limits, { fetchedAt });
}

function findUsageReport(o: unknown): unknown {
  if (!o || typeof o !== 'object') return undefined;
  if ('usage_report' in (o as Record<string, unknown>)) return (o as Record<string, unknown>).usage_report;
  for (const v of Object.values(o as Record<string, unknown>)) {
    const r = findUsageReport(v);
    if (r) return r;
  }
  return undefined;
}

/** Claude Code's recorded rate-limit tier (`oauthAccount.organizationRateLimitTier` in ~/.claude.json). Not a credential. */
export function readClaudeTier(file = path.join(os.homedir(), '.claude.json')): string | null {
  try {
    const v = (JSON.parse(fs.readFileSync(file, 'utf8')) as any)?.oauthAccount?.organizationRateLimitTier;
    return typeof v === 'string' ? v : null;
  } catch { return null; }
}

export interface ClaudeLimitsOptions { bin: string; workDir: string; timeoutMs?: number; tierFile?: string }

/**
 * Asks a locked-down, session-less Claude Code process for `get_usage` (plan limits only: skip_behaviors) and exits
 * without sending a message, so no turn runs and no tokens are used.
 */
export function readClaudeLimits(o: ClaudeLimitsOptions): Promise<LimitsSnapshot> {
  fs.mkdirSync(o.workDir, { recursive: true, mode: 0o700 });
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--setting-sources', '',
    '--strict-mcp-config', '--tools', '', '--no-session-persistence'];
  const fail = (error: string): LimitsSnapshot => ({ provider: 'claude-cli', source: 'Claude Code', fetchedAt: new Date().toISOString(), windows: [], error });
  return new Promise(resolve => {
    let done = false;
    let buf = '';
    const child = spawn(o.bin, args, { cwd: o.workDir, env: scrubbedEnv({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }) });
    const finish = (s: LimitsSnapshot) => { if (done) return; done = true; clearTimeout(timer); child.stdin.end(); child.kill(); resolve(s); };
    const timer = setTimeout(() => finish(fail('Claude Code did not answer the usage request in time.')), o.timeoutMs ?? 30_000);
    const send = (m: unknown) => { if (!child.stdin.destroyed) child.stdin.write(JSON.stringify(m) + '\n'); };
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        if (m?.type !== 'control_response') continue;
        const r = m.response ?? {};
        if (r.request_id === 'al-init') {
          if (r.subtype !== 'success') return finish(fail(`Claude Code did not start: ${String(r.error ?? 'initialize failed')}`));
          send({ type: 'control_request', request_id: 'al-usage', request: { subtype: 'get_usage', skip_behaviors: true } });
        } else if (r.request_id === 'al-usage') {
          if (r.subtype !== 'success') return finish(fail(`Claude Code did not return a usage report: ${String(r.error ?? 'request failed')}`));
          finish(claudeLimitsFromUsage(r.response, { tier: readClaudeTier(o.tierFile) }));
        }
      }
    });
    child.stdin.on('error', () => { /* the process may exit first; handled by close */ });
    child.on('close', () => finish(fail('Claude Code exited before returning a usage report.')));
    child.on('error', e => finish(fail(e.message)));
    send({ type: 'control_request', request_id: 'al-init', request: { subtype: 'initialize' } });
  });
}

// ---------------------------------------------------------------------------------------------- ChatGPT (via Codex)

/** Maps a Codex `account/rateLimits/read` result (or an updated notification's params) to a snapshot. Exported for tests. */
export function codexLimitsFromResult(r: any, fetchedAt = new Date().toISOString()): LimitsSnapshot {
  const s = r?.rateLimits ?? r ?? {};
  const toIso = (sec: unknown) => (typeof sec === 'number' ? new Date(sec * 1000).toISOString() : null);
  const win = (key: 'primary' | 'secondary', w: any): LimitWindow | null => w ? {
    key, usedPercent: Number(w.usedPercent ?? 0), resetsAt: toIso(w.resetsAt), windowMinutes: w.windowDurationMins ?? null,
    label: w.windowDurationMins === 300 ? 'Current 5 hours' : w.windowDurationMins === 10080 ? 'This week'
      : w.windowDurationMins ? `${w.windowDurationMins}-minute window` : key === 'primary' ? 'Primary window' : 'Secondary window',
  } : null;
  const windows = [win('primary', s.primary), win('secondary', s.secondary)].filter((w): w is LimitWindow => !!w);
  return {
    provider: 'chatgpt', source: 'Codex for agents (your ChatGPT plan)', fetchedAt, plan: s.planType ?? null, windows,
    extra: { credits: s.credits ?? null, ordinaryUsageAllowed: r?.ordinaryUsageAllowed ?? null, limitReached: s.rateLimitReachedType ?? null },
  };
}

/** Keeps one `codex app-server` running to read limits and receive live updates, on the app's own Codex profile (codexProfile.ts). */
export class CodexLimits {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, (v: { result?: unknown; error?: unknown }) => void>();
  private ready?: Promise<void>;
  private onUpdate: (s: LimitsSnapshot) => void;
  private readonly bin: string;
  private readonly home: string;
  /** `home`: the app's CODEX_HOME; the owner's ~/.codex is never used. */
  constructor(opts: { bin: string; home: string; onUpdate: (s: LimitsSnapshot) => void }) { this.bin = opts.bin; this.home = opts.home; this.onUpdate = opts.onUpdate; }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const child = spawn(this.bin, ['app-server'], { env: codexEnv(this.home), stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    this.child = child;
    let buf = '';
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m: any; try { m = JSON.parse(line); } catch { continue; }
        if (m.id != null && this.pending.has(m.id)) { this.pending.get(m.id)!(m); this.pending.delete(m.id); }
        else if (m.method === 'account/rateLimits/updated') this.onUpdate(codexLimitsFromResult(m.params));
      }
    });
    const reset = () => { if (this.child !== child) return; this.child = undefined; this.ready = undefined; for (const r of this.pending.values()) r({ error: 'codex exited' }); this.pending.clear(); };
    child.on('close', reset);
    child.on('error', reset);
    this.ready = this.request('initialize', { clientInfo: { name: 'assembly-line', version: '0.1.0' } }).then(() => {
      this.child?.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    });
    return this.ready;
  }

  private request(method: string, params: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`codex ${method} timed out`)); }, 20_000);
      this.pending.set(id, m => { clearTimeout(t); if (m.error) reject(new Error(typeof m.error === 'string' ? m.error : JSON.stringify(m.error))); else resolve(m.result); });
      this.child!.stdin.write(JSON.stringify({ id, method, params }) + '\n');
    });
  }

  async read(): Promise<LimitsSnapshot> {
    try {
      await this.start();
      return codexLimitsFromResult(await this.request('account/rateLimits/read', null));
    } catch (e) {
      return { provider: 'chatgpt', source: 'Codex for agents (your ChatGPT plan)', fetchedAt: new Date().toISOString(), windows: [], error: (e as Error).message };
    }
  }

  /** Codex `model/list`: the models this account can use, with each one's reported default and supported efforts (no turn). */
  async models(): Promise<unknown> {
    await this.start();
    return this.request('model/list', {});
  }

  /** Stops the process now; the next read starts a fresh one (e.g. after the profile signed in or out). */
  stop() {
    const c = this.child;
    this.child = undefined; this.ready = undefined;
    for (const r of this.pending.values()) r({ error: 'codex stopped' });
    this.pending.clear();
    c?.kill();
  }
}

export const claudeUsageDir = (dataDir: string) => path.join(dataDir, 'claude-cli', 'usage-probe');
