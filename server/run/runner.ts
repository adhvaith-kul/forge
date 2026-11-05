// Run the product (docs/ARCHITECTURE.md §9a): the app starts, watches and stops the owner's own project — the main
// branch of its clone, or one ticket's output commit — so the owner can see it working without copying git commands.
//
// - Each target runs from its own app-owned checkout: a detached git worktree of the clone under
//   <dataDir>/run/<projectId>/<main | ticket-<id>>. Never a worker's worktree; never the clone's own working tree.
// - The configured command runs without a shell, in its own process group, with only the configured env plus a fixed
//   list of the app's variables (PATH, HOME, …) — never the app's provider tokens or API keys.
// - States are explicit:  idle → setting_up → starting → running → stopped | failed.
//     setting_up  the checkout is being prepared (moved to the commit) and, when needed, the setup command runs;
//     starting    the command was spawned; with a healthUrl, until it answers 2xx;
//     running     the process is alive (and, with a healthUrl, answered 2xx once). Nothing is probed otherwise;
//     stopped     stopped by the owner, the app's shutdown, or it exited by itself with code 0;
//     failed      setup failed, the command could not start, it exited with a non-zero code or by a signal nobody
//                 sent, the health check did not pass in time, or the app stopped while it was active.
// - Stop: SIGTERM to the process group, SIGKILL after the stop timeout. When the main process exits, anything left
//   in its group is killed too. At most one run per target per project. Every run is stopped when the app shuts down.
// - Output: every line goes to a bounded ring buffer (RING_LINES) and the run's log file; lines are streamed as
//   product_run.log events, batched.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { newId, nowIso, json, type Db } from '../db/index.ts';
import { git, gitOk } from '../repos/git.ts';
import type { EventBus } from '../core/events.ts';
import { maskEnv, type RunConfig, type RunConfigStore } from './config.ts';

export type RunState = 'idle' | 'setting_up' | 'starting' | 'running' | 'stopped' | 'failed';
export const ACTIVE_STATES: RunState[] = ['setting_up', 'starting', 'running'];
/**
 * One log line. `stream` is where it came from: the process's stdout or stderr, or the app's own line (system).
 * `failure` marks the app's own lines that report the run failing (the health check did not pass; Failed: …): the UI
 * shows only those as an error. stderr is not an error by itself (Node writes warnings there).
 */
export interface RunLogLine { seq: number; stream: 'stdout' | 'stderr' | 'system'; text: string; at: string; failure?: true }
export interface RunStatus {
  /** `main`, or `ticket:<ticketId>`. */
  target: string;
  kind: 'main' | 'ticket';
  ticketId: string | null;
  state: RunState;
  runId: string | null;
  commitSha: string | null;
  /** The configured address to open (from the run's configuration). */
  url: string | null;
  pid: number | null;
  exitCode: number | null;
  signal: string | null;
  stopRequested: boolean;
  setupRan: boolean;
  error: string | null;
  checkoutPath: string | null;
  /** Whether the target's checkout exists (its run_checkouts row): what "Remove this checkout" removes. */
  hasCheckout: boolean;
  logPath: string | null;
  startedAt: string | null;
  runningAt: string | null;
  endedAt: string | null;
}

export const RING_LINES = 5000;
const LINE_MAX = 4000;
const LOG_FILE_MAX = 20 * 1024 * 1024;
/** The only variables passed through from the app's environment; everything else (API keys, tokens, …) is dropped. */
export const PASS_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TERM'];
const SAFE_ID = /^[A-Za-z0-9_-]{1,80}$/;
const SHA = /^[0-9a-f]{7,64}$/;

export class RunError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export type Target = { kind: 'main' } | { kind: 'ticket'; ticketId: string };
export function parseTarget(v: unknown): Target {
  if (v === 'main') return { kind: 'main' };
  if (typeof v === 'string' && v.startsWith('ticket:') && SAFE_ID.test(v.slice(7))) return { kind: 'ticket', ticketId: v.slice(7) };
  throw new RunError('target must be "main" or "ticket:<ticketId>".');
}
export const targetKey = (t: Target) => (t.kind === 'main' ? 'main' : `ticket:${t.ticketId}`);
const targetDir = (t: Target) => (t.kind === 'main' ? 'main' : `ticket-${t.ticketId}`);

export interface RunnerDeps {
  db: Db;
  dataDir: string;
  bus: EventBus;
  configs: RunConfigStore;
  /** The project's repository (its id and clone) and the tip of its base branch (where merges land); undefined without one. */
  base: (projectId: string) => Promise<{ repoId: string; clonePath: string; tip: string } | undefined>;
  /** A ticket's commit to run: `commit` if it is one of its outputs, else its current output (the Changes view's rule). */
  ticketCommit: (ticketId: string, commit: string | null) => { projectId: string; commitSha: string } | { error: string; status: number };
  /** SIGTERM → SIGKILL grace period (default 5 s; tests shorten it). */
  stopTimeoutMs?: number;
  /** How often the health check is tried (default 500 ms). */
  healthIntervalMs?: number;
  /** Log events are batched over this window (default 100 ms). */
  logFlushMs?: number;
  ringLines?: number;
}

type Row = Record<string, any>;
interface Ring { runId: string; lines: RunLogLine[]; nextSeq: number }
interface Active {
  key: string; projectId: string; target: Target; runId: string; config: RunConfig;
  child: ChildProcess | null; stopRequested: boolean; failure: string | null;
  done: Promise<void>; finish: () => void; killTimer: ReturnType<typeof setTimeout> | null;
  log: { fd: number | null; bytes: number }; pending: RunLogLine[]; flushTimer: ReturnType<typeof setTimeout> | null;
}

export class ProductRunner {
  private readonly d: RunnerDeps;
  private readonly active = new Map<string, Active>();
  /** Targets between "start accepted" and the run row existing (resolving the commit). */
  private readonly preparing = new Set<string>();
  private readonly rings = new Map<string, Ring>();
  private closed = false;
  private readonly ringLines: number;

  constructor(d: RunnerDeps) {
    this.d = d;
    this.ringLines = d.ringLines ?? RING_LINES;
  }

  /** At startup: a run the database still shows as active belonged to the previous app process. */
  recover() {
    const rows = this.d.db.prepare(`SELECT * FROM product_runs WHERE state IN ('setting_up','starting','running')`).all() as Row[];
    for (const r of rows) {
      this.d.db.prepare(`UPDATE product_runs SET state='failed', error=?, ended_at=? WHERE id=?`)
        .run(`The app stopped while this run was active${r.pid ? ` (process ${r.pid}); if it is still running, stop it yourself` : ''}.`, nowIso(), r.id);
    }
  }

  private key(projectId: string, t: Target) { return `${projectId}|${targetKey(t)}`; }
  private runRow(id: string): Row | undefined { return this.d.db.prepare('SELECT * FROM product_runs WHERE id=?').get(id) as Row | undefined; }
  private latestRow(projectId: string, target: string): Row | undefined {
    return this.d.db.prepare('SELECT * FROM product_runs WHERE project_id=? AND target=? ORDER BY started_at DESC, rowid DESC LIMIT 1').get(projectId, target) as Row | undefined;
  }

  private view(projectId: string, t: Target, r: Row | undefined): RunStatus {
    const target = targetKey(t);
    const a = this.active.get(this.key(projectId, t));
    const preparing = this.preparing.has(this.key(projectId, t));
    const hasCheckout = !!this.d.db.prepare('SELECT 1 FROM run_checkouts WHERE project_id=? AND target=?').get(projectId, target);
    if (!r) {
      return { target, kind: t.kind, ticketId: t.kind === 'ticket' ? t.ticketId : null, state: preparing ? 'setting_up' : 'idle', runId: null, commitSha: null,
        url: this.d.configs.get(projectId)?.url ?? null, pid: null, exitCode: null, signal: null, stopRequested: false, setupRan: false, error: null,
        checkoutPath: null, hasCheckout, logPath: null, startedAt: null, runningAt: null, endedAt: null };
    }
    const cfg = json<RunConfig | null>(r.config, null);
    return {
      target, kind: t.kind, ticketId: r.ticket_id ?? null, state: r.state, runId: r.id, commitSha: r.commit_sha, url: cfg?.url ?? null,
      pid: r.pid ?? null, exitCode: r.exit_code ?? null, signal: r.signal ?? null, stopRequested: a ? a.stopRequested : r.stop_requested === 1,
      setupRan: r.setup_ran === 1, error: r.error ?? null, checkoutPath: r.checkout_path, hasCheckout, logPath: r.log_path,
      startedAt: r.started_at, runningAt: r.running_at ?? null, endedAt: r.ended_at ?? null,
    };
  }

  /** One target's status (idle when it never ran). */
  statusOf(projectId: string, t: Target): RunStatus { return this.view(projectId, t, this.latestRow(projectId, targetKey(t))); }

  /** Main (always listed) and every ticket target that has run, newest first. */
  status(projectId: string): RunStatus[] {
    const tickets = (this.d.db.prepare(`SELECT target, MAX(started_at) AS last FROM product_runs WHERE project_id=? AND target LIKE 'ticket:%' GROUP BY target ORDER BY last DESC`)
      .all(projectId) as Row[]).map(r => parseTarget(r.target));
    return [{ kind: 'main' } as Target, ...tickets].map(t => this.statusOf(projectId, t));
  }

  private emit(projectId: string, t: Target) {
    this.d.bus.emit({ type: 'product_run.updated', projectId, target: targetKey(t), run: this.statusOf(projectId, t) });
  }

  private update(a: Active, fields: Record<string, unknown>) {
    const keys = Object.keys(fields);
    this.d.db.prepare(`UPDATE product_runs SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=?`).run(...(keys.map(k => fields[k]) as never[]), a.runId);
    this.emit(a.projectId, a.target);
  }

  // ------------------------------------------------------------------------------------------- start / stop

  /**
   * Starts a target. Checked now (refused with a status): a run configuration exists, the target is not already active,
   * the project has a repository, and the commit (main's tip, or the ticket's output) exists. The checkout, setup and
   * process start continue in the background; their progress is the run's state.
   */
  async start(projectId: string, t: Target, o: { commit?: string | null; forceSetup?: boolean } = {}): Promise<RunStatus> {
    if (this.closed) throw new RunError('The app is shutting down.', 409);
    const key = this.key(projectId, t);
    if (this.active.has(key) || this.preparing.has(key)) throw new RunError(`${t.kind === 'main' ? 'Main' : 'This ticket'} is already running here; stop or restart it.`, 409);
    const config = this.d.configs.get(projectId);
    if (!config) throw new RunError('This project has no run configuration yet. Set the command (and the address to open) first.', 409);
    if (o.commit !== undefined && o.commit !== null && (typeof o.commit !== 'string' || !SHA.test(o.commit))) throw new RunError('commit must be a commit SHA.');
    if (o.commit && t.kind === 'main') throw new RunError('Main always runs at the tip of its branch; pick a commit only for a ticket.');
    this.preparing.add(key);
    try {
      const base = await this.d.base(projectId);
      if (!base) throw new RunError('The project has no repository available to run (connect one in Build settings).', 409);
      let sha: string;
      if (t.kind === 'main') sha = base.tip;
      else {
        const c = this.d.ticketCommit(t.ticketId, o.commit ?? null);
        if ('error' in c) throw new RunError(c.error, c.status);
        if (c.projectId !== projectId) throw new RunError('Ticket not found in this project.', 404);
        sha = c.commitSha;
      }
      if (this.closed) throw new RunError('The app is shutting down.', 409);
      const runId = newId('prun_');
      const projectDir = path.join(this.d.dataDir, 'run', projectId);
      const checkoutPath = path.join(projectDir, targetDir(t));
      const logPath = path.join(projectDir, 'logs', `${targetDir(t)}-${runId}.log`);
      fs.mkdirSync(path.dirname(logPath), { recursive: true, mode: 0o700 });
      this.d.db.prepare(`INSERT INTO product_runs (id, project_id, target, ticket_id, commit_sha, checkout_path, config, state, log_path, started_at)
        VALUES (?,?,?,?,?,?,?, 'setting_up', ?, ?)`)
        .run(runId, projectId, targetKey(t), t.kind === 'ticket' ? t.ticketId : null, sha, checkoutPath, JSON.stringify(maskEnv(config)), logPath, nowIso());
      let finish!: () => void;
      const done = new Promise<void>(r => { finish = r; });
      const a: Active = { key, projectId, target: t, runId, config, child: null, stopRequested: false, failure: null, done, finish, killTimer: null,
        log: { fd: fs.openSync(logPath, 'a', 0o600), bytes: 0 }, pending: [], flushTimer: null };
      this.active.set(key, a);
      this.rings.set(key, { runId, lines: [], nextSeq: 1 });
      this.emit(projectId, t);
      void this.drive(a, base.repoId, base.clonePath, checkoutPath, sha, o.forceSetup === true).catch(e => this.end(a, 'failed', { error: (e as Error).message }));
      return this.statusOf(projectId, t);
    } finally {
      this.preparing.delete(key);
    }
  }

  /** Stops a target's active run (SIGTERM to its process group, SIGKILL after the timeout) and waits until it ended. */
  async stop(projectId: string, t: Target): Promise<RunStatus> {
    const a = this.active.get(this.key(projectId, t));
    if (!a) {
      if (this.preparing.has(this.key(projectId, t))) throw new RunError('This run is still starting; try again in a moment.', 409);
      return this.statusOf(projectId, t);
    }
    this.requestStop(a);
    await a.done;
    return this.statusOf(projectId, t);
  }

  /** Stop (if active), then start again: main picks up its branch's current tip. */
  async restart(projectId: string, t: Target, o: { commit?: string | null; forceSetup?: boolean } = {}): Promise<RunStatus> {
    await this.stop(projectId, t);
    return this.start(projectId, t, o);
  }

  private requestStop(a: Active) {
    if (a.stopRequested) return;
    a.stopRequested = true;
    this.d.db.prepare('UPDATE product_runs SET stop_requested=1 WHERE id=?').run(a.runId);
    this.system(a, 'Stop requested.');
    this.terminate(a);
  }

  /** SIGTERM to the child's process group now, SIGKILL after the stop timeout. */
  private terminate(a: Active) {
    const c = a.child;
    if (!c?.pid || c.exitCode !== null || c.signalCode !== null) return;
    killGroup(c.pid, 'SIGTERM');
    a.killTimer ??= setTimeout(() => {
      if (c.exitCode === null && c.signalCode === null) { this.system(a, `Still running after ${(this.d.stopTimeoutMs ?? 5000) / 1000}s: killed (SIGKILL).`); killGroup(c.pid!, 'SIGKILL'); }
    }, this.d.stopTimeoutMs ?? 5000);
  }

  /** Shutdown: no new runs; every active run is stopped and awaited. */
  async stopAll() {
    this.closed = true;
    const all = [...this.active.values()];
    for (const a of all) this.requestStop(a);
    await Promise.allSettled(all.map(a => a.done));
  }

  // ------------------------------------------------------------------------------------------- the run

  private async drive(a: Active, repoId: string, clonePath: string, dir: string, sha: string, forceSetup: boolean) {
    const cfg = a.config;
    this.system(a, `Preparing ${a.target.kind === 'main' ? 'main' : `ticket ${a.target.ticketId}`} at ${sha.slice(0, 12)} in ${dir}`);
    const co = await this.checkout(a.projectId, targetKey(a.target), repoId, clonePath, dir, sha);
    if (a.stopRequested) return this.end(a, 'stopped', {});
    const cwd = resolveCwd(dir, cfg.cwd);
    if ('error' in cwd) return this.end(a, 'failed', { error: cwd.error });
    const env = runEnv(cfg.env);

    const setupKey = createHash('sha256').update(JSON.stringify({ setup: cfg.setup, cwd: cfg.cwd, env: cfg.env })).digest('hex');
    if (cfg.setup && (forceSetup || co.setupSha !== sha || co.setupKey !== setupKey)) {
      this.system(a, `Setup (${forceSetup ? 'asked for' : co.setupSha ? 'the commit or setup changed' : 'first run in this checkout'}): ${cfg.setup.join(' ')}`);
      this.d.db.prepare('UPDATE product_runs SET setup_ran=1 WHERE id=?').run(a.runId);
      const r = await this.phase(a, cfg.setup, cwd.path, env, cfg.setupTimeoutSec * 1000);
      if (a.stopRequested) return this.end(a, 'stopped', { exit_code: r.code, signal: r.signal });
      if (r.error) return this.end(a, 'failed', { error: `Setup could not start: ${r.error}` });
      if (r.timedOut) return this.end(a, 'failed', { exit_code: r.code, signal: r.signal, error: `Setup did not finish within ${cfg.setupTimeoutSec}s.` });
      if (r.code !== 0) return this.end(a, 'failed', { exit_code: r.code, signal: r.signal, error: `Setup exited with ${r.signal ? `signal ${r.signal}` : `code ${r.code}`}.` });
      this.d.db.prepare('UPDATE run_checkouts SET setup_sha=?, setup_key=?, updated_at=? WHERE project_id=? AND target=?').run(sha, setupKey, nowIso(), a.projectId, targetKey(a.target));
      this.system(a, 'Setup finished.');
    } else if (cfg.setup) this.system(a, 'Setup skipped: it already passed on this commit with this setup.');
    if (a.stopRequested) return this.end(a, 'stopped', {});

    this.update(a, { state: 'starting' });
    this.system(a, `$ ${cfg.command.join(' ')}${cfg.cwd ? `   (in ${cfg.cwd})` : ''}`);
    let healthy: Promise<void> | null = null;
    const r = await this.phase(a, cfg.command, cwd.path, env, null, pid => {
      this.update(a, { pid, ...(cfg.healthUrl ? {} : { state: 'running', running_at: nowIso() }) });
      if (cfg.healthUrl) healthy = this.health(a, cfg.healthUrl, cfg.healthTimeoutSec * 1000);
    });
    await healthy;
    if (r.error) return this.end(a, 'failed', { error: `Could not start ${JSON.stringify(cfg.command[0])}: ${r.error}` });
    const exit = { exit_code: r.code, signal: r.signal };
    if (a.failure) return this.end(a, 'failed', { ...exit, error: a.failure });
    if (a.stopRequested) return this.end(a, 'stopped', exit);
    if (r.code === 0) return this.end(a, 'stopped', { ...exit, error: 'The process exited by itself (code 0).' });
    return this.end(a, 'failed', { ...exit, error: `The process exited with ${r.signal ? `signal ${r.signal}` : `code ${r.code}`}.` });
  }

  /** The explicit health check: GET healthUrl until it answers 2xx (redirects are not followed), within the timeout. */
  private async health(a: Active, url: string, timeoutMs: number) {
    const end = Date.now() + timeoutMs;
    const alive = () => a.child && a.child.exitCode === null && a.child.signalCode === null;
    while (alive() && !a.stopRequested) {
      try {
        const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(Math.min(2000, Math.max(100, end - Date.now()))) });
        await res.body?.cancel().catch(() => {});
        if (res.status >= 200 && res.status < 300) {
          if (alive() && !a.stopRequested) { this.system(a, `Health check passed: ${url} answered ${res.status}.`); this.update(a, { state: 'running', running_at: nowIso() }); }
          return;
        }
      } catch { /* not answering yet */ }
      if (Date.now() >= end) {
        a.failure = `The health check did not pass: ${url} did not answer 2xx within ${Math.round(timeoutMs / 1000)}s.`;
        this.system(a, a.failure, true);
        this.terminate(a);
        return;
      }
      await new Promise(r => setTimeout(r, this.d.healthIntervalMs ?? 500));
    }
  }

  /** Runs one command (setup or the product) in its own process group; resolves when its main process has exited. */
  private phase(a: Active, argv: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number | null, onSpawn?: (pid: number) => void)
    : Promise<{ code: number | null; signal: string | null; error?: string; timedOut?: boolean }> {
    return new Promise(resolve => {
      let child: ChildProcess;
      try {
        child = spawn(argv[0], argv.slice(1), { cwd, env, detached: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (e) { resolve({ code: null, signal: null, error: (e as Error).message }); return; }
      a.child = child;
      let timedOut = false;
      const timer = timeoutMs ? setTimeout(() => { timedOut = true; this.terminate(a); }, timeoutMs) : null;
      const out = this.lineSplitter(a, 'stdout'), err = this.lineSplitter(a, 'stderr');
      child.stdout!.setEncoding('utf8'); child.stderr!.setEncoding('utf8');
      child.stdout!.on('data', out.push); child.stderr!.on('data', err.push);
      let settled = false;
      const settle = (v: { code: number | null; signal: string | null; error?: string }) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (a.killTimer) { clearTimeout(a.killTimer); a.killTimer = null; }
        out.flush(); err.flush();
        a.child = null;
        resolve({ ...v, timedOut });
      };
      child.once('spawn', () => { if (child.pid && onSpawn) onSpawn(child.pid); });
      child.once('error', e => { if (child.pid === undefined) settle({ code: null, signal: null, error: e.message }); });
      child.once('exit', (code, signal) => {
        // Anything the main process left in its group (e.g. a dev server's child) goes with it.
        if (child.pid) killGroup(child.pid, 'SIGKILL');
        // Let the pipes drain briefly (they close once nothing in the group holds them).
        const t = setTimeout(() => settle({ code, signal }), 1000);
        child.once('close', () => { clearTimeout(t); settle({ code, signal }); });
      });
      // Stop requested before the child existed: stop it right away.
      if (a.stopRequested) this.terminate(a);
    });
  }

  private end(a: Active, state: 'stopped' | 'failed', fields: Record<string, unknown>) {
    if (this.active.get(a.key) !== a) return;
    const exit = fields.exit_code !== undefined || fields.signal !== undefined
      ? ` (${fields.signal ? `signal ${String(fields.signal)}` : `exit code ${String(fields.exit_code)}`})` : '';
    this.system(a, `${state === 'stopped' ? 'Stopped' : 'Failed'}${exit}${fields.error ? `: ${String(fields.error)}` : '.'}`, state === 'failed');
    this.flush(a);
    if (a.log.fd !== null) { try { fs.closeSync(a.log.fd); } catch { /* already closed */ } a.log.fd = null; }
    this.active.delete(a.key);
    this.update(a, { state, ended_at: nowIso(), ...fields });
    a.finish();
  }

  // ------------------------------------------------------------------------------------------- checkouts

  /**
   * The target's own checkout at `sha`: created as a detached worktree of the clone the first time; afterwards moved to
   * `sha` with `checkout --force --detach` and `clean -fd` (untracked files removed; ignored ones such as installed
   * dependencies are kept). Git runs with the metadata dir recorded at creation, passed explicitly. A checkout made from
   * another repository than the project's current one (`repo_id` differs; NULL = made before it was recorded) is removed
   * and made again from the current clone, so its setup runs again.
   */
  private async checkout(projectId: string, target: string, repoId: string, clonePath: string, dir: string, sha: string): Promise<{ setupSha: string | null; setupKey: string | null }> {
    let row = this.d.db.prepare('SELECT * FROM run_checkouts WHERE project_id=? AND target=?').get(projectId, target) as Row | undefined;
    if (row && row.repo_id !== repoId) {
      await this.discard(row);
      row = undefined;
    }
    if (row && (!fs.existsSync(dir) || !fs.existsSync(row.git_dir))) {
      this.d.db.prepare('DELETE FROM run_checkouts WHERE project_id=? AND target=?').run(projectId, target);
      row = undefined;
    }
    if (!row) {
      if (fs.existsSync(dir)) {
        await git(['worktree', 'remove', '--force', '--', dir], { cwd: clonePath, timeoutMs: 120_000 });
        fs.rmSync(dir, { recursive: true, force: true });
      }
      await git(['worktree', 'prune'], { cwd: clonePath });
      fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
      await gitOk(['worktree', 'add', '--detach', '--', dir, sha], { cwd: clonePath, timeoutMs: 300_000 });
      const gitDir = (await gitOk(['rev-parse', '--absolute-git-dir'], { cwd: dir })).trim();
      this.d.db.prepare('INSERT INTO run_checkouts (project_id, target, path, git_dir, commit_sha, repo_id, updated_at) VALUES (?,?,?,?,?,?,?)').run(projectId, target, dir, gitDir, sha, repoId, nowIso());
      return { setupSha: null, setupKey: null };
    }
    const g = (args: string[]) => gitOk([`--git-dir=${row!.git_dir}`, `--work-tree=${dir}`, ...args], { cwd: dir, timeoutMs: 300_000 });
    await g(['checkout', '--force', '--detach', sha]);
    await g(['clean', '-fd']);
    this.d.db.prepare('UPDATE run_checkouts SET commit_sha=?, updated_at=? WHERE project_id=? AND target=?').run(sha, nowIso(), projectId, target);
    return { setupSha: row.setup_sha ?? null, setupKey: row.setup_key ?? null };
  }

  /**
   * Removes a checkout through the repository it was made from (the common git dir of its recorded metadata dir, which
   * may be another repository than the project's current one), deletes its folder (only under the app's run folder) and
   * its row.
   */
  private async discard(row: Row) {
    const common = fs.existsSync(row.git_dir)
      ? (await git([`--git-dir=${row.git_dir}`, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: this.d.dataDir })).stdout.trim()
      : '';
    if (common) await git([`--git-dir=${common}`, 'worktree', 'remove', '--force', '--', row.path], { cwd: this.d.dataDir, timeoutMs: 120_000 });
    const root = path.join(this.d.dataDir, 'run') + path.sep;
    if (path.resolve(row.path).startsWith(root)) fs.rmSync(row.path, { recursive: true, force: true });
    if (common) await git([`--git-dir=${common}`, 'worktree', 'prune'], { cwd: this.d.dataDir });
    this.d.db.prepare('DELETE FROM run_checkouts WHERE project_id=? AND target=?').run(row.project_id, row.target);
  }

  /**
   * Removes a target's checkout (not while it runs): the owner's recovery, and a ticket's checkout is no longer needed
   * once it is merged or dropped. The next start makes it again (and runs setup).
   */
  async removeCheckout(projectId: string, t: Target) {
    const key = this.key(projectId, t);
    if (this.active.has(key) || this.preparing.has(key)) throw new RunError('Stop the run before removing its checkout.', 409);
    const row = this.d.db.prepare('SELECT * FROM run_checkouts WHERE project_id=? AND target=?').get(projectId, targetKey(t)) as Row | undefined;
    if (!row) return false;
    await this.discard(row);
    this.emit(projectId, t);
    return true;
  }

  // ------------------------------------------------------------------------------------------- output

  private lineSplitter(a: Active, stream: 'stdout' | 'stderr') {
    let buf = '';
    return {
      push: (chunk: string) => {
        buf += chunk;
        let i: number;
        while ((i = buf.indexOf('\n')) >= 0) { this.line(a, stream, buf.slice(0, i).replace(/\r$/, '')); buf = buf.slice(i + 1); }
        while (buf.length > LINE_MAX) { this.line(a, stream, buf.slice(0, LINE_MAX) + ' […line continues]'); buf = buf.slice(LINE_MAX); }
      },
      flush: () => { if (buf) { this.line(a, stream, buf); buf = ''; } },
    };
  }

  private system(a: Active, text: string, failure = false) { this.line(a, 'system', text, failure); }

  private line(a: Active, stream: RunLogLine['stream'], text: string, failure = false) {
    const ring = this.rings.get(a.key);
    if (!ring || ring.runId !== a.runId) return;
    const l: RunLogLine = { seq: ring.nextSeq++, stream, text: text.length > LINE_MAX ? `${text.slice(0, LINE_MAX)} […cut]` : text, at: nowIso(), ...(failure ? { failure: true as const } : {}) };
    ring.lines.push(l);
    if (ring.lines.length > this.ringLines) ring.lines.splice(0, ring.lines.length - this.ringLines);
    if (a.log.fd !== null) {
      const s = `${l.at} ${failure ? 'system-failure' : stream} ${l.text}\n`;
      try {
        if (a.log.bytes + s.length <= LOG_FILE_MAX) { fs.writeSync(a.log.fd, s); a.log.bytes += s.length; }
        else if (a.log.bytes < LOG_FILE_MAX + 1) { fs.writeSync(a.log.fd, `${l.at} system [log file limit of ${LOG_FILE_MAX / 1024 / 1024} MB reached; later lines are only streamed]\n`); a.log.bytes = LOG_FILE_MAX + 1; }
      } catch { /* the log file is best effort; the ring buffer still has the line */ }
    }
    a.pending.push(l);
    a.flushTimer ??= setTimeout(() => this.flush(a), this.d.logFlushMs ?? 100);
  }

  private flush(a: Active) {
    if (a.flushTimer) { clearTimeout(a.flushTimer); a.flushTimer = null; }
    while (a.pending.length) {
      const lines = a.pending.splice(0, 500);
      this.d.bus.emit({ type: 'product_run.log', projectId: a.projectId, target: targetKey(a.target), runId: a.runId, lines });
    }
  }

  /**
   * The latest run's output lines with seq > `after` (at most `limit`, the newest). From memory while the app runs it;
   * after an app restart, from the tail of its log file (seq then counts within that tail).
   */
  logs(projectId: string, t: Target, o: { after?: number; limit?: number } = {}): { runId: string | null; lines: RunLogLine[]; firstSeq: number | null; source: 'memory' | 'file' | 'none' } {
    const limit = Math.min(Math.max(o.limit ?? 1000, 1), this.ringLines);
    const after = o.after ?? 0;
    const ring = this.rings.get(this.key(projectId, t));
    const row = this.latestRow(projectId, targetKey(t));
    if (ring && (!row || row.id === ring.runId)) {
      const lines = ring.lines.filter(l => l.seq > after).slice(-limit);
      return { runId: ring.runId, lines, firstSeq: ring.lines[0]?.seq ?? null, source: 'memory' };
    }
    if (!row) return { runId: null, lines: [], firstSeq: null, source: 'none' };
    const lines = readTail(row.log_path, 1024 * 1024).slice(-this.ringLines).map((s, i) => parseLogLine(s, i + 1));
    return { runId: row.id, lines: lines.filter(l => l.seq > after).slice(-limit), firstSeq: lines[0]?.seq ?? null, source: 'file' };
  }

  /** Whether any run is active (tests, shutdown checks). */
  activeCount() { return this.active.size; }
}

/** The run's environment: the fixed pass-through list from the app's own environment, then the configured variables. */
export function runEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASS_ENV) if (process.env[k] != null) env[k] = process.env[k];
  return { ...env, ...extra };
}

/** cwd inside the checkout, following symlinks: it must exist, be a directory and stay inside the checkout. */
function resolveCwd(dir: string, cwd: string | null): { path: string } | { error: string } {
  const root = fs.realpathSync(dir);
  if (!cwd) return { path: root };
  let p: string;
  try { p = fs.realpathSync(path.join(root, cwd)); } catch { return { error: `The working folder "${cwd}" does not exist in this commit.` }; }
  if (p !== root && !p.startsWith(root + path.sep)) return { error: `The working folder "${cwd}" leads outside the checkout.` };
  if (!fs.statSync(p).isDirectory()) return { error: `"${cwd}" is not a folder.` };
  return { path: p };
}

function killGroup(pid: number, sig: NodeJS.Signals) {
  try { process.kill(-pid, sig); } catch { /* the group is gone */ }
}

function readTail(file: string, bytes: number): string[] {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, bytes);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      if (size > len) lines.shift();
      return lines.filter(Boolean);
    } finally { fs.closeSync(fd); }
  } catch { return []; }
}

function parseLogLine(s: string, seq: number): RunLogLine {
  // The log file's stream token: stdout, stderr, system, or system-failure (an app line reporting the failure).
  const m = /^(\S+) (stdout|stderr|system|system-failure) (.*)$/.exec(s);
  if (!m) return { seq, at: '', stream: 'system', text: s };
  return m[2] === 'system-failure' ? { seq, at: m[1], stream: 'system', text: m[3], failure: true } : { seq, at: m[1], stream: m[2] as RunLogLine['stream'], text: m[3] };
}
