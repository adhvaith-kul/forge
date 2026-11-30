import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubbedEnv } from '#git';
import { assert, type MergeRunner } from '#shared';

const RUNNER = fileURLToPath(new URL('./merge-runner.ts', import.meta.url));
const PS_TIMEOUT_MS = 5_000;
const PS_MAX_OUTPUT = 8 * 1024 * 1024;
/** How long after the grace period the runner may take to finish before the server kills its group. */
const LATE_MS = 3_000;
/** After the runner has exited, how long its last report may take to be read. */
const LAST_REPORT_MS = 500;

export interface MergeCommand {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/** Run when the command failed and `check` then prints `equals`. */
export interface MergeCleanup {
  check: MergeCommand;
  equals: string;
  command: MergeCommand;
}

/** Server → runner. */
export type RunnerCommand = { type: 'go'; command: MergeCommand; cleanup: MergeCleanup | null } | { type: 'end'; graceMs: number };

/** Runner → server: the command, and everything it started, is over. `ended`: because it was told to end it. */
export type RunnerReport = { type: 'done'; code: number | null; stdout: string; stderr: string; ended: boolean };

export interface MergeRunResult {
  /** The command's exit code; null when it did not exit by itself, or that was not told. */
  code: number | null;
  /** What it said, or what became of it. */
  said: string;
}

interface Running {
  pid: number;
  group: number;
  zombie: boolean;
  /** As `ps` tells it, in UTC. */
  start: string;
}

/** Every process there is; null when that cannot be told. */
function processes(ps: string): Promise<Running[] | null> {
  return new Promise((resolve) => {
    const env = { PATH: process.env.PATH, TZ: 'UTC', LC_ALL: 'C' };
    execFile(ps, ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat=', '-o', 'lstart='], { timeout: PS_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: PS_MAX_OUTPUT, env }, (err, stdout) => {
      if (err) return resolve(null);
      const all: Running[] = [];
      for (const line of stdout.split('\n')) {
        if (line.trim() === '') continue;
        const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*\S)\s*$/.exec(line);
        if (!match) return resolve(null);
        all.push({ pid: Number(match[1]), group: Number(match[2]), zombie: match[3]!.startsWith('Z'), start: match[4]! });
      }
      resolve(all.length > 0 ? all : null);
    });
  });
}

/** When a process started, told so that no other one has the same. Linux's `ps` rounds it differently from time to time. */
function startOf(process_: Running): string | null {
  if (process.platform !== 'linux') return process_.start;
  try {
    const stat = fs.readFileSync(`/proc/${process_.pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return ticks === undefined ? null : `${boot} ${ticks}`;
  } catch {
    return null;
  }
}

/**
 * Whether a runner, or anything in the process group it leads, is alive. A group outlives its leader, and its id is
 * given to no new process before it is empty: a process that has the runner's id but started at another time means
 * that all of the group is gone.
 */
export async function runnerState(runner: MergeRunner, ps = 'ps'): Promise<'alive' | 'ended' | 'unknown'> {
  const all = await processes(ps);
  if (all === null) return 'unknown';
  const leader = all.find((p) => p.pid === runner.pid && !p.zombie);
  if (leader) {
    const start = startOf(leader);
    return start === null ? 'unknown' : start === runner.startedAt ? 'alive' : 'ended';
  }
  return all.some((p) => p.group === runner.pid && !p.zombie) ? 'alive' : 'ended';
}

/**
 * A process of its own for one command that can merge (`merge-runner.ts`): what is told to go goes on when this server
 * ends, and can be recognized afterwards. Only a runner that was started by this server is ever signalled, as long as
 * it is its unreaped child: its id (which is the group's) can have been given to nothing else.
 */
export class MergeProcess {
  private readonly child: ChildProcess;
  readonly identity: MergeRunner;

  private constructor(child: ChildProcess, identity: MergeRunner) {
    this.child = child;
    this.identity = identity;
  }

  /** Starts the runner. It does nothing until {@link run}. */
  static async start(): Promise<MergeProcess> {
    const child = spawn(process.execPath, ['--no-warnings', RUNNER], {
      cwd: path.dirname(RUNNER),
      env: scrubbedEnv({}, { allowGitCredentials: false }),
      detached: true, // leader of its own process group
      shell: false,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.on('error', () => {}); // without an id it never ran; a failed send shows as its exit
    const { pid } = child;
    assert(pid !== undefined, 'MERGE_RUNNER_FAILED', 'The process to merge in could not be started; nothing was merged');
    const self = (await processes('ps'))?.find((p) => p.pid === pid && p.group === pid);
    const startedAt = self ? startOf(self) : null;
    if (startedAt === null) child.disconnect();
    assert(startedAt !== null, 'MERGE_RUNNER_FAILED', 'The process to merge in could not be identified; nothing was merged');
    return new MergeProcess(child, { pid, startedAt });
  }

  /** It is not needed: it ends without having started anything. */
  async cancel(): Promise<void> {
    if (this.reaped) return;
    const exited = new Promise((resolve) => this.child.once('exit', resolve));
    if (this.child.connected) this.child.disconnect();
    await exited;
  }

  private get reaped(): boolean {
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  /** Tells it to go. Resolves when the runner is gone; past `timeoutMs` the command and everything it started is ended. */
  run(command: MergeCommand, cleanup: MergeCleanup | null, { timeoutMs, graceMs }: { timeoutMs: number; graceMs: number }): Promise<MergeRunResult> {
    const { child } = this;
    return new Promise((resolve) => {
      let done: RunnerReport | null = null;
      let late: NodeJS.Timeout | null = null;
      child.on('message', (message) => {
        done = message as RunnerReport;
      });
      const tell = (message: RunnerCommand) => {
        if (child.connected) child.send(message, () => {});
      };
      const timeout = setTimeout(() => {
        tell({ type: 'end', graceMs });
        late = setTimeout(() => {
          if (this.reaped) return;
          try {
            process.kill(-child.pid!, 'SIGKILL');
          } catch {
            // gone meanwhile
          }
        }, graceMs + LATE_MS);
      }, timeoutMs);
      const exited = (code: number | null, signal: NodeJS.Signals | null) => {
        clearTimeout(timeout);
        if (late !== null) clearTimeout(late);
        const settle = () => {
          clearTimeout(timer);
          if (done === null) return resolve({ code: null, said: `The merge process ended unexpectedly (${signal ?? `exit code ${code}`})` });
          const said = done.stderr.trim() || done.stdout.trim();
          if (done.ended) return resolve({ code: null, said: `It was ended before it finished${said ? `: ${said}` : ''}` });
          resolve({ code: done.code, said });
        };
        const timer = setTimeout(settle, LAST_REPORT_MS);
        // A report it sent before it exited is still read from the channel until that closes.
        if (child.connected) child.once('disconnect', settle);
        else settle();
      };
      if (this.reaped) return exited(child.exitCode, child.signalCode);
      child.once('exit', exited);
      tell({ type: 'go', command, cleanup });
    });
  }
}
