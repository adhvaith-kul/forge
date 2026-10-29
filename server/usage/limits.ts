// Provider-reported plan limits, read from the owner's own CLIs. Structured data only — never parsed from display text.
//  - Claude: `claude -p … "/usage"` emits `usage_report.rate_limits` (no model call, zero tokens).
//  - ChatGPT plan: `codex app-server` → `account/rateLimits/read` (+ `account/rateLimits/updated` notifications).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { scrubbedEnv } from '../providers/types.ts';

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

/** Extracts `usage_report.rate_limits` from Claude Code stream-json events. Exported for tests. */
export function claudeLimitsFromEvents(events: unknown[], fetchedAt = new Date().toISOString()): LimitsSnapshot {
  const report = events.map(findUsageReport).find(Boolean) as { rate_limits?: { limits?: any[]; extra_usage?: Record<string, unknown> } } | undefined;
  const rl = report?.rate_limits;
  if (!rl?.limits) return { provider: 'claude-cli', source: 'Claude Code /usage', fetchedAt, windows: [], error: 'Claude Code did not return a usage report.' };
  const windows: LimitWindow[] = rl.limits.map((l: any) => {
    const scope = l.scope?.model?.display_name ?? l.scope?.surface ?? null;
    const label = l.kind === 'session' ? 'Current session (5 hours)'
      : l.kind === 'weekly_all' ? 'This week, all models'
        : scope ? `This week, ${scope}` : String(l.kind);
    return { key: scope ? `${l.kind}:${scope}` : String(l.kind), label, usedPercent: Number(l.percent ?? 0),
      resetsAt: l.resets_at ?? null, severity: l.severity ?? null };
  });
  return { provider: 'claude-cli', source: 'Claude Code /usage', fetchedAt, windows, extra: rl.extra_usage ?? null };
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

export interface ClaudeLimitsOptions { bin: string; workDir: string; timeoutMs?: number }

/** Runs `/usage` in a locked-down, session-less Claude Code process (no tools, no MCP, no user settings). */
export function readClaudeLimits(o: ClaudeLimitsOptions): Promise<LimitsSnapshot> {
  fs.mkdirSync(o.workDir, { recursive: true, mode: 0o700 });
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--setting-sources', '', '--strict-mcp-config', '--tools', '',
    '--no-session-persistence', '/usage'];
  return new Promise(resolve => {
    const events: unknown[] = [];
    let buf = '';
    const child = spawn(o.bin, args, { cwd: o.workDir, env: scrubbedEnv({ CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }) });
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, o.timeoutMs ?? 30_000);
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try { events.push(JSON.parse(line)); } catch { /* ignore non-JSON lines */ }
      }
    });
    child.on('close', () => { clearTimeout(timer); resolve(claudeLimitsFromEvents(events)); });
    child.on('error', e => { clearTimeout(timer); resolve({ provider: 'claude-cli', source: 'Claude Code /usage', fetchedAt: new Date().toISOString(), windows: [], error: e.message }); });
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
    provider: 'chatgpt', source: 'Codex (your ChatGPT plan)', fetchedAt, plan: s.planType ?? null, windows,
    extra: { credits: s.credits ?? null, ordinaryUsageAllowed: r?.ordinaryUsageAllowed ?? null, limitReached: s.rateLimitReachedType ?? null },
  };
}

/** Keeps one `codex app-server` running to read limits and receive live updates. */
export class CodexLimits {
  private child?: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private pending = new Map<number, (v: { result?: unknown; error?: unknown }) => void>();
  private ready?: Promise<void>;
  private onUpdate: (s: LimitsSnapshot) => void;
  private readonly bin: string;
  constructor(opts: { bin?: string; onUpdate: (s: LimitsSnapshot) => void }) { this.bin = opts.bin ?? 'codex'; this.onUpdate = opts.onUpdate; }

  private start(): Promise<void> {
    if (this.ready) return this.ready;
    const child = spawn(this.bin, ['app-server'], { env: scrubbedEnv(), stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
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
    const reset = () => { this.child = undefined; this.ready = undefined; for (const r of this.pending.values()) r({ error: 'codex exited' }); this.pending.clear(); };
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
      return { provider: 'chatgpt', source: 'Codex (your ChatGPT plan)', fetchedAt: new Date().toISOString(), windows: [], error: (e as Error).message };
    }
  }

  stop() { this.child?.kill(); }
}

export const claudeUsageDir = (dataDir: string) => path.join(dataDir, 'claude-cli', 'usage-probe');
