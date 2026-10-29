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
}

export function buildAgentArgs(a: AgentArgs): string[] {
  const p = PROFILE_TOOLS[a.profile];
  const allowed: string[] = [...p.allowed, ...(a.mcpTools ?? [])];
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
    '--settings', JSON.stringify({ switchModelsOnFlag: false }),
    '--system-prompt-snapshot', 'off',
    // Read-only agents are confined to their working directory, exactly like discussion repo turns.
    ...(a.profile === 'read_only' ? ['--restricted'] : []),
    '--tools', p.tools.join(','),
    '--allowedTools', allowed.join(','),
    '--disallowedTools', ALWAYS_DENIED.join(','),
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
