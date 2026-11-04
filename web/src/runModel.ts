// Run the product (docs/ARCHITECTURE.md §9a), the UI's pure rules: what the header shows, how a state reads, the
// configuration form's explicit fields and the log's bound. No guessing: the form has one field per configuration field,
// argv lists are edited one argument per line (a line is an argument, nothing is split or unquoted), env as NAME/value rows.
import type { ProductRunStatus, RunConfig, RunConfigInput, RunLogLine, RunState, RunTarget } from './types.ts';

/** The log keeps at most this many lines in the page (the server's ring buffer keeps 5,000; the log file has all). */
export const LOG_LINES_MAX = 2000;
/** The log follows new lines while its bottom is within this many px of the view (the owner scrolled up: it stays put). */
export const LOG_STICK_PX = 24;

export const RUN_STATE_LABEL: Record<RunState, string> = {
  idle: 'Not running', setting_up: 'Setting up', starting: 'Starting', running: 'Running', stopped: 'Stopped', failed: 'Failed',
};
/** A run in one of these states is in progress: Stop applies, Start does not. */
export const ACTIVE_STATES: RunState[] = ['setting_up', 'starting', 'running'];
export const isActive = (s: RunState | undefined) => !!s && ACTIVE_STATES.includes(s);

export const ticketTarget = (ticketId: string): RunTarget => `ticket:${ticketId}`;
export function targetLabel(t: RunTarget, ticketTitle?: (id: string) => string | undefined): string {
  if (t === 'main') return 'Main';
  const id = t.slice('ticket:'.length);
  return `Ticket · ${ticketTitle?.(id) ?? id}`;
}

/**
 * Which run the page header shows (fixed rule): Main, unless Main is not in progress and not failed while a ticket's run
 * is in progress — then that ticket's (the first in the server's order).
 */
export function headerRun(targets: ProductRunStatus[]): ProductRunStatus | null {
  const main = targets.find(t => t.target === 'main') ?? null;
  if (main && (isActive(main.state) || main.state === 'failed')) return main;
  return targets.find(t => t.kind === 'ticket' && isActive(t.state)) ?? main;
}

/** Appends streamed lines, skipping ones already held (by seq), keeping the newest LOG_LINES_MAX. */
export function appendLines(have: RunLogLine[], add: RunLogLine[], max = LOG_LINES_MAX): RunLogLine[] {
  const last = have.length ? have[have.length - 1].seq : -1;
  const fresh = add.filter(l => l.seq > last);
  if (!fresh.length) return have;
  const all = have.concat(fresh);
  return all.length > max ? all.slice(all.length - max) : all;
}

// ---------------------------------------------------------------- the configuration form

export interface EnvRow { name: string; value: string }
/** The form's fields, as typed (strings); toInput turns them into the PUT body. */
export interface RunForm {
  command: string;   // one argument per line
  cwd: string;
  env: EnvRow[];
  url: string;
  setup: string;     // one argument per line; empty = no setup
  healthUrl: string;
  healthTimeoutSec: string;
  setupTimeoutSec: string;
}

/** Defaults the server applies when a timeout is omitted (§9a). */
export const HEALTH_TIMEOUT_DEFAULT = 60;
export const SETUP_TIMEOUT_DEFAULT = 600;

const lines = (argv: string[] | null) => (argv ?? []).join('\n');
/** Each non-empty line is one argument, exactly as typed (leading/trailing spaces of a line are kept out). */
export const argvOf = (text: string) => text.split('\n').map(l => l.trim()).filter(l => l.length > 0);

export function formOf(c: RunConfig | null): RunForm {
  return {
    command: lines(c?.command ?? null), cwd: c?.cwd ?? '', env: Object.entries(c?.env ?? {}).map(([name, value]) => ({ name, value })),
    url: c?.url ?? '', setup: lines(c?.setup ?? null), healthUrl: c?.healthUrl ?? '',
    healthTimeoutSec: String(c?.healthTimeoutSec ?? HEALTH_TIMEOUT_DEFAULT), setupTimeoutSec: String(c?.setupTimeoutSec ?? SETUP_TIMEOUT_DEFAULT),
  };
}

/** What the form still lacks before it can be sent (the server validates the rest and its message is shown). */
export function formProblems(f: RunForm): Partial<Record<keyof RunForm, string>> {
  const out: Partial<Record<keyof RunForm, string>> = {};
  if (!argvOf(f.command).length) out.command = 'Enter the program to run (one argument per line).';
  const names = f.env.map(r => r.name.trim()).filter(Boolean);
  if (f.env.some(r => !r.name.trim() && r.value)) out.env = 'Every value needs a name.';
  else if (new Set(names).size !== names.length) out.env = 'Each name can appear once.';
  for (const k of ['healthTimeoutSec', 'setupTimeoutSec'] as const) {
    const n = Number(f[k]);
    if (!/^\d+$/.test(f[k].trim()) || n < 1) out[k] = 'A whole number of seconds, 1 or more.';
  }
  return out;
}

export function toInput(f: RunForm): RunConfigInput {
  const setup = argvOf(f.setup);
  return {
    command: argvOf(f.command), cwd: f.cwd.trim() || null,
    env: Object.fromEntries(f.env.filter(r => r.name.trim()).map(r => [r.name.trim(), r.value])),
    url: f.url.trim() || null, setup: setup.length ? setup : null, healthUrl: f.healthUrl.trim() || null,
    healthTimeoutSec: Number(f.healthTimeoutSec), setupTimeoutSec: Number(f.setupTimeoutSec),
  };
}

/** An argv list as one readable line: arguments with spaces are shown in quotes (display only; never parsed back). */
export const argvText = (argv: string[]) => argv.map(a => (/\s/.test(a) || a === '' ? JSON.stringify(a) : a)).join(' ');

/**
 * The setup form's live preview of what runs (read-only, A19): the command's lines joined as argvText shows them, and the
 * folder (empty = the repository root). Null while there is no program yet. Nothing is parsed: each line stays one argument.
 */
export function runsPreview(command: string, cwd: string): { command: string; folder: string | null } | null {
  const argv = argvOf(command);
  return argv.length ? { command: argvText(argv), folder: cwd.trim() || null } : null;
}
