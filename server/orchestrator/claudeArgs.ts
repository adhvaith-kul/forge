// Flags for orchestrator-owned Claude Code processes (CTO, workers, reviewers). Same lockdown as discussion
// runs, plus the event flags the org chart needs. Missing flags fail closed.
import { buildEnv, checkHelpText, helpHas } from '../providers/claude-cli/flags.ts';

/** Event flags the org chart depends on; without them nodes would be invisible, so spawning is refused. */
export const ORCH_REQUIRED_FLAGS = ['--include-hook-events', '--forward-subagent-text', '--name'];

/** Tools for each profile. Unlisted tools are denied by --permission-mode dontAsk. */
export const PROFILE_TOOLS = {
  /** CTO and reviewers: read the repository, nothing else. */
  read_only: { tools: ['Read', 'Grep', 'Glob'], allowed: ['Read', 'Grep', 'Glob'] },
  /** Workers: edit inside their own worktree (the process cwd) and spawn subagents. */
  worktree_write: {
    tools: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Agent', 'Bash'],
    allowed: ['Read', 'Grep', 'Glob', 'Edit(./**)', 'Write(./**)', 'Agent'],
  },
} as const;
export type ToolProfile = keyof typeof PROFILE_TOOLS;

/** Never allowed, whatever the profile or project settings say. */
export const ALWAYS_DENIED = [
  'WebFetch', 'WebSearch', 'NotebookEdit',
  'Bash(git push:*)', 'Bash(git merge:*)', 'Bash(git rebase:*)', 'Bash(git reset:*)', 'Bash(git remote:*)', 'Bash(git config:*)',
  'Bash(gh:*)', 'Bash(curl:*)', 'Bash(wget:*)', 'Bash(ssh:*)', 'Bash(scp:*)', 'Bash(sudo:*)', 'Bash(rm -rf:*)',
];

/**
 * Never writable by workers: the worktree's .git file (it points git at its metadata; the app never reads it, see
 * worktrees.ts), and the approved documents the app writes for them (.assembly-line/context, documents.ts).
 */
export const WORKER_DENIED = ['Edit(./.git)', 'Edit(./.git/**)', 'Write(./.git)', 'Write(./.git/**)',
  'Edit(./.assembly-line/context/**)', 'Write(./.assembly-line/context/**)'];

/**
 * Claude Code's own OS sandbox for a worker's Bash commands (names confirmed against Claude Code 2.1.308's settings
 * schema and its get_sandbox_dialog report). Writes: the working directory only (plus Claude's temp dirs). Network:
 * only the owner's allowed domains, deterministically (strictAllowlist). No unsandboxed escape hatch, no auto-allow
 * (only the exact check-command rules run), and Claude Code exits rather than run unsandboxed.
 */
export interface WorkerSandbox { allowedDomains: string[]; denyRead: string[]; allowRead: string[] }

export function sandboxSettings(s: WorkerSandbox) {
  return {
    enabled: true,
    failIfUnavailable: true,
    allowUnsandboxedCommands: false,
    autoAllowBashIfSandboxed: false,
    network: { allowedDomains: s.allowedDomains, strictAllowlist: true, allowLocalBinding: false, allowAllUnixSockets: false },
    filesystem: { denyRead: s.denyRead, allowRead: s.allowRead },
  };
}

/** Checks Claude Code's `get_sandbox_dialog` control response: the sandbox must be running with no unsandboxed fallback. */
export function checkSandboxReport(r: Record<string, any> | undefined): { ok: true } | { ok: false; reason: string } {
  if (!r || typeof r !== 'object') return { ok: false, reason: 'Claude Code did not report its sandbox state.' };
  if (r.supported !== true) return { ok: false, reason: `Claude Code's sandbox is not supported here${r.unsupported_reason ? ` (${r.unsupported_reason})` : ''}.` };
  if (r.enabled !== true) return { ok: false, reason: `Claude Code's sandbox is not running${r.unavailable_reason ? `: ${r.unavailable_reason}` : ''}.` };
  if (r.unsandboxed_fallback !== false) return { ok: false, reason: 'Claude Code would allow commands to run outside the sandbox.' };
  const errors = r.dependencies?.errors;
  if (Array.isArray(errors) && errors.length) return { ok: false, reason: `Claude Code's sandbox is missing dependencies: ${errors.join(', ')}.` };
  return { ok: true };
}

export interface AgentArgs {
  sessionId: string;
  name: string;
  model?: string;
  effort?: string;
  profile: ToolProfile;
  /** Exact Bash permission rules for workers, e.g. ['Bash(npm test:*)'] from the project's check command. Nothing else runs. */
  bashAllow?: string[];
  systemPromptFile?: string;
  mcpConfigFile?: string;
  mcpTools?: string[];
  resume?: boolean;
  /** --max-turns for workers (§3.6). */
  maxTurns?: number;
  /** Required for the worktree_write profile: the OS sandbox for its Bash commands. */
  sandbox?: WorkerSandbox;
  /**
   * worktree_write only: the paths Edit/Write may touch, as project globs (glob.ts rules), instead of the whole working
   * directory. The QA engineer gets the test paths, the technical writer the docs paths. Unlisted paths are denied.
   */
  writeScope?: string[];
}

/** Claude Code permission rules (gitignore-style, relative to the working directory) for a write scope given as project globs. */
export function writeRules(globs: string[]): string[] {
  const out: string[] = [];
  for (const g0 of globs) {
    let g = g0.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!g || g.includes('(') || g.includes(')') || g.includes(',')) continue;
    if (g.endsWith('/')) g += '**';
    // A bare name matches at any depth (glob.ts), e.g. 'README.md' or '*.md'.
    const rel = g.includes('/') ? `./${g}` : `./**/${g}`;
    out.push(`Edit(${rel})`, `Write(${rel})`);
  }
  return out;
}

export function buildAgentArgs(a: AgentArgs): string[] {
  const p = PROFILE_TOOLS[a.profile];
  if (a.profile === 'worktree_write' && !a.sandbox) throw new Error('Workers run only with the OS sandbox.');
  const settings: Record<string, unknown> = { switchModelsOnFlag: false };
  if (a.profile === 'worktree_write') settings.sandbox = sandboxSettings(a.sandbox!);
  const base: string[] = a.profile === 'worktree_write' && a.writeScope
    ? [...p.allowed.filter(r => r !== 'Edit(./**)' && r !== 'Write(./**)'), ...writeRules(a.writeScope)]
    : [...p.allowed];
  const allowed: string[] = [...base, ...(a.mcpTools ?? [])];
  if (a.profile === 'worktree_write') for (const r of a.bashAllow ?? []) if (/^Bash\([^()]+\)$/.test(r)) allowed.push(r);
  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-hook-events',
    '--forward-subagent-text',
    // Lockdown (identical to discussion runs):
    '--setting-sources', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--settings', JSON.stringify(settings),
    '--system-prompt-snapshot', 'off',
    // Every agent's file tools are confined to its working directory, exactly like discussion repo turns.
    '--restricted',
    '--tools', p.tools.join(','),
    '--allowedTools', allowed.join(','),
    '--disallowedTools', [...ALWAYS_DENIED, ...(a.profile === 'worktree_write' ? WORKER_DENIED : [])].join(','),
    '--name', a.name,
    a.resume ? '--resume' : '--session-id', a.sessionId,
  ];
  if (a.model) args.push('--model', a.model);
  if (a.effort) args.push('--effort', a.effort);
  if (a.systemPromptFile) args.push('--system-prompt-file', a.systemPromptFile);
  if (a.mcpConfigFile) args.push('--mcp-config', a.mcpConfigFile);
  if (a.maxTurns !== undefined && Number.isInteger(a.maxTurns) && a.maxTurns > 0) args.push('--max-turns', String(a.maxTurns));
  // Never: --fallback-model, --dangerously-skip-permissions, --betas, --cloud.
  return args;
}

export function agentEnv(): NodeJS.ProcessEnv {
  return buildEnv({ CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' });
}

/** Pure check of `claude --help` for every security, functional and orchestrator flag. */
export function checkAgentHelp(help: string): { ok: boolean; missing: string[] } {
  const base = checkHelpText(help);
  const missing = [...base.missingSecurity, ...base.missingFunctional, ...ORCH_REQUIRED_FLAGS.filter(f => !helpHas(help, f))];
  return { ok: missing.length === 0, missing };
}
