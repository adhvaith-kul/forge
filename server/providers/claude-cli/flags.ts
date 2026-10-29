// Every flag the Claude CLI adapter passes lives here, so CLI changes are a one-file fix.

import { execFile } from 'node:child_process';
import { BILLING_ENV_VARS, scrubbedEnv, type Effort } from '../types.ts';

export const CLI_EFFORTS: Effort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

/** Built-in tools never available, even in repo mode. */
export const REPO_DISALLOWED_TOOLS = ['Agent', 'Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch'];
export const REPO_TOOLS = ['Read', 'Grep', 'Glob'];
export const MCP_SERVER_NAME = 'app';
export const mcpToolName = (name: string) => `mcp__${MCP_SERVER_NAME}__${name}`;

/**
 * Flags whose absence must stop the adapter: each one closes a billing, tool or settings leak.
 * `choices` are values that must appear in the flag's --help line.
 */
export const SECURITY_FLAGS: { flag: string; choices?: string[] }[] = [
  { flag: '--setting-sources' },
  { flag: '--strict-mcp-config' },
  { flag: '--disable-slash-commands' },
  { flag: '--permission-mode', choices: ['dontAsk'] },
  { flag: '--permission-prompts', choices: ['none'] },
  { flag: '--settings' },
  { flag: '--system-prompt-snapshot' },
  { flag: '--tools' },
  { flag: '--allowedTools' },
  { flag: '--disallowedTools' },
  { flag: '--restricted' },
  { flag: '--mcp-config' },
  { flag: '--model' },
];
export const FUNCTIONAL_FLAGS = [
  '--print', '--input-format', '--output-format', '--verbose', '--include-partial-messages',
  '--effort', '--session-id', '--resume', '--no-session-persistence',
];
/**
 * Not listed by `claude --help` in 2.1.308 but present in the binary. They are verified at spawn:
 * an "unknown option" exit is reported as `cli_unsupported` and the turn is refused.
 */
export const HIDDEN_FLAGS = ['--max-turns', '--system-prompt-file'];

export interface SpawnConfig {
  mode: 'discussion' | 'repo';
  model?: string;
  effort?: Effort;
  systemPromptFile?: string;
  maxTurns: number;
  /** New session id (`--session-id`) or one to resume (`--resume`). */
  sessionId?: string;
  resume?: boolean;
  mcpConfigFile?: string;
  /** Fully-qualified MCP tool names to allow (mcp__app__*). */
  mcpTools: string[];
  noSessionPersistence?: boolean;
}

export function buildArgs(c: SpawnConfig): string[] {
  const a = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    // Lockdown (every spawn):
    '--setting-sources', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none',
    '--settings', JSON.stringify({ switchModelsOnFlag: false }),
    '--system-prompt-snapshot', 'off',
    '--max-turns', String(c.maxTurns),
  ];
  if (c.systemPromptFile) a.push('--system-prompt-file', c.systemPromptFile);
  if (c.model) a.push('--model', c.model);
  if (c.effort) a.push('--effort', c.effort);
  if (c.mode === 'repo') {
    a.push('--restricted', '--tools', REPO_TOOLS.join(','), '--disallowedTools', REPO_DISALLOWED_TOOLS.join(','));
  } else {
    a.push('--tools', '');
  }
  const allowed = [...(c.mode === 'repo' ? REPO_TOOLS : []), ...c.mcpTools];
  if (allowed.length) a.push('--allowedTools', allowed.join(','));
  if (c.mcpConfigFile) a.push('--mcp-config', c.mcpConfigFile);
  if (c.sessionId) a.push(c.resume ? '--resume' : '--session-id', c.sessionId);
  if (c.noSessionPersistence) a.push('--no-session-persistence');
  // Never: --fallback-model, --dangerously-skip-permissions, --betas.
  return a;
}

/** Extra variables removed beyond BILLING_ENV_VARS: anything that redirects auth, endpoint or model. */
function shouldScrub(k: string): boolean {
  return k.startsWith('ANTHROPIC_') || k.startsWith('CLAUDE_CODE_USE_') || k.startsWith('AWS_BEARER_TOKEN')
    || k === 'CLAUDECODE' || k === 'CLAUDE_CODE_ENTRYPOINT' || k === 'CLAUDE_CODE_SUBAGENT_MODEL'
    || k === 'CLAUDE_CODE_SSE_PORT';
}

export const LOCKDOWN_ENV: Record<string, string> = {
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_1M_CONTEXT: '1',
  ENABLE_TOOL_SEARCH: 'false',
};

export function buildEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env = scrubbedEnv({ ...extra, ...LOCKDOWN_ENV });
  for (const k of Object.keys(env)) if (shouldScrub(k)) delete env[k];
  for (const k of BILLING_ENV_VARS) delete env[k];
  return env;
}

export interface CliCheck {
  ok: boolean;
  version?: string;
  missingSecurity: string[];
  missingFunctional: string[];
  hidden: string[];
  detail?: string;
}

export function runCli(bin: string, args: string[], env: NodeJS.ProcessEnv, timeoutMs = 15_000):
  Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(bin, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, cwd: '/' }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
        ? (err as unknown as { code: number }).code : null) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export function helpHas(help: string, flag: string): boolean {
  const esc = flag.replace(/[-]/g, '\\-');
  return new RegExp(`(^|[\\s,])${esc}(?=[\\s,=<\\[]|$)`, 'm').test(help);
}

/** Parse `--help` output; pure so it can be unit-tested. */
export function checkHelpText(help: string): Omit<CliCheck, 'version'> {
  const missingSecurity: string[] = [];
  for (const { flag, choices } of SECURITY_FLAGS) {
    if (!helpHas(help, flag)) { missingSecurity.push(flag); continue; }
    for (const c of choices ?? []) if (!help.includes(`"${c}"`)) missingSecurity.push(`${flag} ${c}`);
  }
  const missingFunctional = FUNCTIONAL_FLAGS.filter((f) => !helpHas(help, f));
  const ok = missingSecurity.length === 0 && missingFunctional.length === 0;
  return {
    ok, missingSecurity, missingFunctional, hidden: HIDDEN_FLAGS,
    detail: ok ? undefined : `claude CLI lacks required flags: ${[...missingSecurity, ...missingFunctional].join(', ')}`,
  };
}

export async function checkCli(bin: string, binArgs: string[], env: NodeJS.ProcessEnv): Promise<CliCheck> {
  const [help, ver] = await Promise.all([
    runCli(bin, [...binArgs, '--help'], env),
    runCli(bin, [...binArgs, '--version'], env),
  ]);
  if (help.code !== 0 || !help.stdout) {
    return { ok: false, missingSecurity: [], missingFunctional: [], hidden: HIDDEN_FLAGS,
      detail: `could not run "${bin} --help" (exit ${help.code})` };
  }
  return { ...checkHelpText(help.stdout), version: ver.stdout.trim().split(/\s/)[0] || undefined };
}
