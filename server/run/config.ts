// Run the product (docs/ARCHITECTURE.md §9a): the per-project run configuration, its validation and audit log, and the
// proposals agents make through propose_run_config. Nothing here guesses: the command, cwd, env, url, setup and health
// check are exactly what the owner configured, or what an agent proposed and the owner accepted.
//
// Commands are argv arrays (argv[0] the program, found on PATH unless it contains a "/", then relative to cwd). A single
// string is accepted for convenience and split by one documented rule (splitCommand): on runs of spaces and tabs, with
// no quoting, escaping, globbing or variables — a string containing any of  " ' ` $ \ | & ; < > ( ) { } * ? ! ~ # or a
// line break is refused (use the argv array form). No shell ever runs.
import { newId, nowIso, json, tx, type Db } from '../db/index.ts';

export interface RunConfig {
  /** The program and its arguments. */
  command: string[];
  /** A path inside the checkout, relative ("web", "apps/site"); null = the checkout's root. */
  cwd: string | null;
  /** Extra environment variables, exactly these (the app adds only runner.ts PASS_ENV from its own: PATH, HOME, USER, …). */
  env: Record<string, string>;
  /** The address to open once it runs, e.g. http://127.0.0.1:5173 (shown; never probed unless it is also healthUrl). */
  url: string | null;
  /** Run before start when the checkout's commit changed since setup last passed (e.g. ["npm", "ci"]); null = none. */
  setup: string[] | null;
  /** Optional explicit health check: "running" only once GET healthUrl answers 2xx within healthTimeoutSec. Loopback only. */
  healthUrl: string | null;
  healthTimeoutSec: number;
  /** The setup command is stopped (and the run fails) after this many seconds. */
  setupTimeoutSec: number;
}

export const RUN_LIMITS = {
  args: 64, arg: 1000, envKeys: 50, envValue: 4096, url: 2000, cwd: 300, reason: 1000,
  healthTimeoutSec: { min: 1, max: 600, default: 60 },
  setupTimeoutSec: { min: 1, max: 3600, default: 600 },
} as const;

export class RunConfigError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

/** Characters a command string may not contain: anything a shell would interpret. Use the argv array form instead. */
const SHELL_CHARS = /["'`$\\|&;<>(){}*?!~#\n\r]/;

/**
 * The one rule for a command given as a string: split on runs of spaces/tabs. Refused if it contains a character a shell
 * would interpret (quotes, $, globs, pipes, redirects, …), because no shell runs and nothing is interpreted.
 */
export function splitCommand(s: string, name = 'command'): string[] {
  if (SHELL_CHARS.test(s)) {
    throw new RunConfigError(`${name} as text may not contain quotes, $, \\, |, &, ;, <, >, (, ), {, }, *, ?, !, ~, # or line breaks — no shell runs. Give it as a list of arguments instead, e.g. ["npm", "run", "dev"].`);
  }
  return s.split(/[ \t]+/).filter(Boolean);
}

function argv(v: unknown, name: string): string[] {
  const list = typeof v === 'string' ? splitCommand(v, name) : v;
  if (!Array.isArray(list) || !list.length) throw new RunConfigError(`${name} must be a non-empty list of arguments (the program first), or a command string.`);
  if (list.length > RUN_LIMITS.args) throw new RunConfigError(`${name} has more than ${RUN_LIMITS.args} arguments.`);
  for (const [i, a] of list.entries()) {
    if (typeof a !== 'string') throw new RunConfigError(`${name}[${i}] must be text.`);
    if (a.length > RUN_LIMITS.arg) throw new RunConfigError(`${name}[${i}] is longer than ${RUN_LIMITS.arg} characters.`);
    if (a.includes('\0')) throw new RunConfigError(`${name}[${i}] contains a NUL character.`);
  }
  if (!list[0].trim()) throw new RunConfigError(`${name} needs a program as its first argument.`);
  return [...list];
}

const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);

function url(v: unknown, name: string, loopbackOnly: boolean): string | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v !== 'string' || v.length > RUN_LIMITS.url) throw new RunConfigError(`${name} must be an http(s) address of at most ${RUN_LIMITS.url} characters.`);
  let u: URL;
  try { u = new URL(v); } catch { throw new RunConfigError(`${name} is not a valid address: "${v}".`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new RunConfigError(`${name} must start with http:// or https://.`);
  if (u.username || u.password) throw new RunConfigError(`${name} may not contain a user name or password.`);
  if (loopbackOnly && !LOOPBACK.has(u.hostname)) throw new RunConfigError(`${name} must be on this machine (127.0.0.1, localhost or [::1]).`);
  return v;
}

function seconds(v: unknown, name: string, l: { min: number; max: number; default: number }): number {
  if (v === undefined || v === null) return l.default;
  if (!Number.isInteger(v) || (v as number) < l.min || (v as number) > l.max) throw new RunConfigError(`${name} must be a whole number of seconds from ${l.min} to ${l.max}.`);
  return v as number;
}

/** A relative path inside the checkout: no absolute paths, no "..", no empty segments' tricks. */
export function cwdProblem(p: string): string | null {
  if (p.length > RUN_LIMITS.cwd) return `is longer than ${RUN_LIMITS.cwd} characters`;
  if (p.startsWith('/') || p.startsWith('~')) return 'must be relative to the repository (e.g. "web")';
  if (p.includes('\0') || p.includes('\\')) return 'contains a character that is not allowed';
  if (p.split('/').some(s => s === '..')) return 'may not contain ".."';
  return null;
}

/** Validates a whole configuration (the API's PUT body or an agent's proposal). Unknown fields are refused. */
export function parseRunConfig(v: unknown): RunConfig {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new RunConfigError('The run configuration must be an object.');
  const o = v as Record<string, unknown>;
  const known = ['command', 'cwd', 'env', 'url', 'setup', 'healthUrl', 'healthTimeoutSec', 'setupTimeoutSec'];
  for (const k of Object.keys(o)) if (!known.includes(k)) throw new RunConfigError(`Unknown run setting "${k}".`);
  if (o.command === undefined) throw new RunConfigError('command is required (the program and its arguments).');
  const command = argv(o.command, 'command');
  let cwd: string | null = null;
  if (o.cwd !== undefined && o.cwd !== null && o.cwd !== '' && o.cwd !== '.') {
    if (typeof o.cwd !== 'string') throw new RunConfigError('cwd must be a path relative to the repository, or null.');
    const c = o.cwd.trim().replace(/^\.\//, '').replace(/\/+$/, '');
    const why = cwdProblem(c);
    if (why) throw new RunConfigError(`cwd ${why}.`);
    cwd = c || null;
  }
  const env: Record<string, string> = {};
  if (o.env !== undefined && o.env !== null) {
    if (typeof o.env !== 'object' || Array.isArray(o.env)) throw new RunConfigError('env must be an object of NAME: "value" pairs.');
    const entries = Object.entries(o.env as Record<string, unknown>);
    if (entries.length > RUN_LIMITS.envKeys) throw new RunConfigError(`env has more than ${RUN_LIMITS.envKeys} variables.`);
    for (const [k, val] of entries) {
      if (!ENV_KEY.test(k)) throw new RunConfigError(`env name "${k}" is not valid (letters, digits and _; not starting with a digit).`);
      if (typeof val !== 'string') throw new RunConfigError(`env ${k} must be text.`);
      if (val.length > RUN_LIMITS.envValue || val.includes('\0')) throw new RunConfigError(`env ${k} is too long or contains a NUL character.`);
      env[k] = val;
    }
  }
  const setup = o.setup === undefined || o.setup === null || o.setup === '' || (Array.isArray(o.setup) && !o.setup.length) ? null : argv(o.setup, 'setup');
  return {
    command, cwd, env,
    url: url(o.url, 'url', false),
    setup,
    healthUrl: url(o.healthUrl, 'healthUrl', true),
    healthTimeoutSec: seconds(o.healthTimeoutSec, 'healthTimeoutSec', RUN_LIMITS.healthTimeoutSec),
    setupTimeoutSec: seconds(o.setupTimeoutSec, 'setupTimeoutSec', RUN_LIMITS.setupTimeoutSec),
  };
}

/** The configuration as it is logged and recorded with each run: env values are replaced by "•••" (names kept). */
export function maskEnv(c: RunConfig): RunConfig {
  return { ...c, env: Object.fromEntries(Object.keys(c.env).map(k => [k, '•••'])) };
}

/** One line per setting, for the owner's decision and the agents' tool results. Env values are shown (they were proposed in the open). */
export function describeRunConfig(c: RunConfig): string {
  const q = (a: string[]) => a.map(x => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(x) ? x : JSON.stringify(x))).join(' ');
  return [
    `Command: ${q(c.command)}`,
    `In: ${c.cwd ?? '(repository root)'}`,
    c.setup ? `Setup when the commit changed: ${q(c.setup)}` : 'Setup: none',
    Object.keys(c.env).length ? `Environment: ${Object.entries(c.env).map(([k, v]) => `${k}=${v}`).join(', ')}` : 'Environment: nothing extra',
    `Open: ${c.url ?? '(no address)'}`,
    c.healthUrl ? `Health check: ${c.healthUrl} answers 2xx within ${c.healthTimeoutSec}s` : 'Health check: none (running = the process is alive)',
  ].join('\n');
}

export type ProposalStatus = 'open' | 'accepted' | 'rejected';
export interface RunConfigProposal {
  id: string; projectId: string; config: RunConfig; reason: string; proposedBy: 'cto' | 'agent'; participantId: string | null;
  decisionId: string | null; questionId: string | null; status: ProposalStatus; error: string | null; createdAt: string; decidedAt: string | null;
}
export interface RunConfigLogEntry { seq: number; before: RunConfig | null; after: RunConfig | null; source: 'owner' | 'proposal'; proposalId: string | null; at: string }

type Row = Record<string, any>;
const mapProposal = (r: Row): RunConfigProposal => ({
  id: r.id, projectId: r.project_id, config: json<RunConfig>(r.config, null as never), reason: r.reason, proposedBy: r.proposed_by,
  participantId: r.participant_id ?? null, decisionId: r.decision_id ?? null, questionId: r.question_id ?? null, status: r.status,
  error: r.error ?? null, createdAt: r.created_at, decidedAt: r.decided_at ?? null,
});

export class RunConfigStore {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  get(projectId: string): RunConfig | null {
    const r = this.db.prepare('SELECT config FROM run_configs WHERE project_id=?').get(projectId) as { config: string } | undefined;
    return r ? json<RunConfig>(r.config, null as never) : null;
  }

  /** Validates and stores a whole configuration (null clears it), logging before/after with env values masked. */
  set(projectId: string, input: unknown, source: { kind: 'owner' } | { kind: 'proposal'; proposalId: string }): RunConfig | null {
    const next = input === null ? null : parseRunConfig(input);
    return tx(this.db, () => {
      const before = this.get(projectId);
      const now = nowIso();
      if (next) {
        this.db.prepare('INSERT INTO run_configs (project_id, config, updated_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET config=excluded.config, updated_at=excluded.updated_at')
          .run(projectId, JSON.stringify(next), now);
      } else this.db.prepare('DELETE FROM run_configs WHERE project_id=?').run(projectId);
      this.db.prepare('INSERT INTO run_config_log (project_id, before, after, source, proposal_id, at) VALUES (?,?,?,?,?,?)')
        .run(projectId, before ? JSON.stringify(maskEnv(before)) : null, next ? JSON.stringify(maskEnv(next)) : null, source.kind,
          source.kind === 'proposal' ? source.proposalId : null, now);
      return next;
    });
  }

  log(projectId: string): RunConfigLogEntry[] {
    return (this.db.prepare('SELECT * FROM run_config_log WHERE project_id=? ORDER BY seq').all(projectId) as Row[])
      .map(r => ({ seq: r.seq, before: r.before ? json(r.before, null) : null, after: r.after ? json(r.after, null) : null, source: r.source, proposalId: r.proposal_id ?? null, at: r.at }));
  }

  // ------------------------------------------------------------------------------------------- proposals

  proposal(id: string): RunConfigProposal | undefined {
    const r = this.db.prepare('SELECT * FROM run_config_proposals WHERE id=?').get(id) as Row | undefined;
    return r ? mapProposal(r) : undefined;
  }
  proposals(projectId: string, status?: ProposalStatus): RunConfigProposal[] {
    return (this.db.prepare(`SELECT * FROM run_config_proposals WHERE project_id=? ${status ? 'AND status=?' : ''} ORDER BY created_at, rowid`)
      .all(...(status ? [projectId, status] : [projectId])) as Row[]).map(mapProposal);
  }
  byDecision(decisionId: string): RunConfigProposal | undefined {
    const r = this.db.prepare('SELECT * FROM run_config_proposals WHERE decision_id=?').get(decisionId) as Row | undefined;
    return r ? mapProposal(r) : undefined;
  }
  byQuestion(questionId: string): RunConfigProposal | undefined {
    const r = this.db.prepare('SELECT * FROM run_config_proposals WHERE question_id=?').get(questionId) as Row | undefined;
    return r ? mapProposal(r) : undefined;
  }

  createProposal(p: { projectId: string; config: RunConfig; reason: string; proposedBy: 'cto' | 'agent'; participantId: string | null }): RunConfigProposal {
    const id = newId('rcp_');
    this.db.prepare(`INSERT INTO run_config_proposals (id, project_id, config, reason, proposed_by, participant_id, status, created_at) VALUES (?,?,?,?,?,?, 'open', ?)`)
      .run(id, p.projectId, JSON.stringify(p.config), p.reason, p.proposedBy, p.participantId, nowIso());
    return this.proposal(id)!;
  }
  link(id: string, l: { decisionId?: string; questionId?: string }) {
    this.db.prepare('UPDATE run_config_proposals SET decision_id=COALESCE(?, decision_id), question_id=COALESCE(?, question_id) WHERE id=?')
      .run(l.decisionId ?? null, l.questionId ?? null, id);
  }
  /** Drops a proposal whose owner decision could not be created (nothing references it). */
  discard(id: string) { this.db.prepare(`DELETE FROM run_config_proposals WHERE id=? AND status='open'`).run(id); }

  /**
   * The owner's decision on a proposal. Accepting applies its configuration (validated again) as the project's run
   * configuration, logged with source "proposal". A proposal is decided once.
   */
  decide(id: string, accept: boolean): RunConfigProposal {
    return tx(this.db, () => {
      const p = this.proposal(id);
      if (!p) throw new RunConfigError('Run configuration proposal not found.', 404);
      if (p.status !== 'open') throw new RunConfigError(`This proposal is already ${p.status}.`, 409);
      let error: string | null = null;
      if (accept) {
        try { this.set(p.projectId, p.config, { kind: 'proposal', proposalId: p.id }); } catch (e) { error = (e as Error).message; }
      }
      this.db.prepare('UPDATE run_config_proposals SET status=?, error=?, decided_at=? WHERE id=?').run(accept && !error ? 'accepted' : 'rejected', error, nowIso(), id);
      return this.proposal(id)!;
    });
  }
}
