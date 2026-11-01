// Activity labels for Claude Code's own tools (core/toolLabel.ts): a fixed table keyed by tool name, built from each
// tool's documented input fields. Discussion runs only get Read, Grep and Glob (flags.ts REPO_TOOLS); the rest are listed
// so a label never depends on which tools a future run is allowed. Names not in the table return undefined (the engine
// then shows "Used <name>").
import type { ToolCall } from '../types.ts';
import { arg, clip, count, join, label, quoted, type ToolLabel } from '../../core/toolLabel.ts';

type In = Record<string, unknown>;
type Describe = (a: In, path: (p: unknown) => string) => ToolLabel;

/** "lines 10–49" from Read's offset/limit (offset is the first line, limit the number of lines). */
const readLines = (offset: unknown, limit: unknown) => {
  const o = Number(offset) || 0, l = Number(limit) || 0;
  return o && l ? `lines ${o}–${o + l - 1}` : o ? `from line ${o}` : l ? `lines 1–${l}` : '';
};

export const CLAUDE_BUILTIN_TOOLS: Record<string, Describe> = {
  Read: (a, path) => label('read', { object: path(a.file_path), mono: true, detail: readLines(a.offset, a.limit) }),
  Grep: (a, path) => label('search', { object: path(a.path) || 'repository', mono: !!arg(a.path), detail: join('for', quoted(a.pattern), arg(a.glob) && `in ${arg(a.glob)}`) }),
  Glob: (a, path) => label('find', { object: 'files', detail: join('matching', quoted(a.pattern), arg(a.path) && `in ${path(a.path)}`) }),
  LS: (a, path) => label('list', { noun: 'files in', object: path(a.path) || 'repository root', mono: !!arg(a.path) }),
  Edit: (a, path) => label('edit', { object: path(a.file_path), mono: true }),
  MultiEdit: (a, path) => label('edit', { object: path(a.file_path), mono: true, detail: Array.isArray(a.edits) ? `· ${count(a.edits.length, 'change')}` : '' }),
  Write: (a, path) => label('write', { object: path(a.file_path), mono: true }),
  NotebookEdit: (a, path) => label('edit', { noun: 'notebook', object: path(a.notebook_path), mono: true }),
  Bash: a => label('run', { object: clip(arg(a.command).split('\n')[0] ?? '', 100), mono: true, note: clip(arg(a.description), 120) }),
  BashOutput: a => label('read', { noun: 'output of shell', object: arg(a.bash_id), mono: true }),
  KillShell: a => label('stop', { noun: 'shell', object: arg(a.shell_id), mono: true }),
  KillBash: a => label('stop', { noun: 'shell', object: arg(a.shell_id), mono: true }),
  WebFetch: a => {
    const url = arg(a.url);
    return label('fetch', { object: clip(url, 100), mono: true, link: /^https?:\/\//.test(url) ? { kind: 'url', href: url } : undefined });
  },
  WebSearch: a => label('search', { object: 'the web', detail: join('for', quoted(a.query)) }),
  Task: a => label('delegate', { object: clip(arg(a.description)), detail: arg(a.subagent_type) && `to ${arg(a.subagent_type)}` }),
  Agent: a => label('delegate', { object: clip(arg(a.description)), detail: arg(a.subagent_type) && `to ${arg(a.subagent_type)}` }),
  TodoWrite: a => label('update', { object: 'task list', detail: Array.isArray(a.todos) ? `· ${count(a.todos.length, 'item')}` : '' }),
  Skill: a => label('load', { noun: 'skill', object: arg(a.skill) || arg(a.command), mono: true }),
  ToolSearch: a => label('search', { object: 'tools', detail: join('for', quoted(a.query)) }),
  ExitPlanMode: () => label('propose', { object: 'a plan' }),
};

/** A path argument as shown: relative to the repository checkout when it lies inside it, else as given. */
export function shownPath(p: unknown, repoDir?: string): string {
  const s = arg(p);
  if (!repoDir || !s) return s;
  const root = repoDir.endsWith('/') ? repoDir : `${repoDir}/`;
  return s === repoDir ? '.' : s.startsWith(root) ? s.slice(root.length) : s;
}

export function describeClaudeTool(call: ToolCall, ctx: { repoDir?: string }): ToolLabel | undefined {
  const d = Object.hasOwn(CLAUDE_BUILTIN_TOOLS, call.name) ? CLAUDE_BUILTIN_TOOLS[call.name] : undefined;
  if (!d) return undefined;
  const a = call.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments as In : {};
  return d(a, p => shownPath(p, ctx.repoDir));
}
