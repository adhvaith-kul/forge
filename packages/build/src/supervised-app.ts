import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { scrubbedEnv } from '#git';

const SUPERVISOR = fileURLToPath(new URL('./preview-supervisor.ts', import.meta.url));
/** How long after the grace period the supervisor may take to finish before the server kills its group. */
const LATE_MS = 3_000;
/** How long after that kill its exit may take to be seen. */
const AFTER_KILL_MS = 2_000;
/** After the supervisor has exited, how long its last reports may take to be read. */
const LAST_REPORTS_MS = 500;

/** Server → supervisor. */
export type SupervisorCommand =
  | { type: 'start'; bin: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; graceMs: number }
  | { type: 'stop' };

/** Supervisor → server. `killing`: the grace period is over, its whole group is killed right after this. */
export type SupervisorReport =
  | { type: 'started' }
  | { type: 'start_failed'; message: string }
  | { type: 'exited'; code: number | null; signal: NodeJS.Signals | null }
  | { type: 'killing' };

export interface SupervisedAppOptions {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Between SIGTERM and SIGKILL. */
  graceMs: number;
  /** A supervisor that has not said within this time whether the app runs is ended. */
  answerMs: number;
  /** The app exited (the rest of its group is being ended). */
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void;
}

/**
 * An app and everything it starts, in a process group led by a supervisor (`preview-supervisor.ts`) that ends the
 * group however this server ends. The server itself never signals a group by its id, with one exception: SIGKILL,
 * once, when the supervisor is late. The supervisor is then still an unreaped child of this process, so its id (which
 * is the group's) cannot have been given to anything else.
 */
export class SupervisedApp {
  /** Resolves when the app runs (null), or with the reason why it does not. */
  readonly started: Promise<string | null>;
  /** Resolves when the supervisor is gone: null when it ended the group, otherwise what went wrong. */
  readonly ended: Promise<string | null>;
  /** Resolves when the output was read to the end. */
  readonly drained: Promise<void>;
  /** The app's own process was started and has not exited. */
  alive = false;
  private readonly child: ChildProcess;
  private readonly opts: SupervisedAppOptions;
  private killed = false;
  private stopAsked = false;
  private lateTimer: NodeJS.Timeout | null = null;
  private answerTimer: NodeJS.Timeout | null = null;
  private setStarted!: (reason: string | null) => void;
  private setEnded!: (trouble: string | null) => void;

  constructor(opts: SupervisedAppOptions) {
    this.opts = opts;
    this.started = new Promise((resolve) => (this.setStarted = resolve));
    this.ended = new Promise((resolve) => (this.setEnded = resolve));
    // No warnings: the supervisor's stderr is the app's.
    this.child = spawn(process.execPath, ['--no-warnings', SUPERVISOR], {
      cwd: path.dirname(SUPERVISOR),
      env: scrubbedEnv({}, { allowGitCredentials: false }),
      detached: true, // leader of its own process group
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    this.drained = new Promise((resolve) => this.child.once('close', () => resolve()));
    this.child.on('message', (message) => this.onReport(message as SupervisorReport));
    this.child.on('error', (err) => {
      if (this.child.pid !== undefined) return; // e.g. a failed send; its exit is what counts
      this.answered(err.message);
      this.setEnded(null); // nothing was started
    });
    this.child.once('exit', (code, signal) => this.onSupervisorExit(code, signal));
    const { bin, args, cwd, env, graceMs } = opts;
    this.send({ type: 'start', bin, args, cwd, env, graceMs });
    this.answerTimer = setTimeout(() => {
      this.answered(`The preview's supervisor did not answer within ${opts.answerMs / 1_000} s`);
      this.stop();
    }, opts.answerMs);
  }

  /** The id of the supervisor and of the process group it leads. */
  get groupId(): number | undefined {
    return this.child.pid;
  }

  get stdout(): NodeJS.ReadableStream | null {
    return this.child.stdout;
  }

  get stderr(): NodeJS.ReadableStream | null {
    return this.child.stderr;
  }

  /** Asks the supervisor to end the group (the request is on its way when this returns) and sees to it that it does. */
  stop(): void {
    if (this.stopAsked) return;
    this.stopAsked = true;
    if (this.reaped) return;
    this.send({ type: 'stop' });
    this.lateTimer = setTimeout(() => this.killLate(), this.opts.graceMs + LATE_MS);
  }

  /** Stops reading output: something outside the group may still hold the pipes. */
  closeOutput(): void {
    this.child.stdout?.destroy();
    this.child.stderr?.destroy();
  }

  private get reaped(): boolean {
    return this.child.pid === undefined || this.child.exitCode !== null || this.child.signalCode !== null;
  }

  private send(command: SupervisorCommand): void {
    if (this.child.connected) this.child.send(command, () => {}); // a closed channel ends the group too
  }

  /** Runs from a timer, never while exits are being processed: `reaped` is up to date, and stays so during the call. */
  private killLate(): void {
    this.lateTimer = null;
    if (this.reaped) return;
    try {
      process.kill(-this.child.pid!, 'SIGKILL');
      this.killed = true;
    } catch {
      // reported below if it does not exit
    }
    this.lateTimer = setTimeout(() => this.setEnded("Some of the app's processes could not be ended"), AFTER_KILL_MS);
  }

  /** Settles `started` (once) and the time it may take. */
  private answered(reason: string | null): void {
    if (this.answerTimer !== null) clearTimeout(this.answerTimer);
    this.answerTimer = null;
    this.setStarted(reason);
  }

  private onReport(message: SupervisorReport): void {
    if (message.type === 'started') {
      this.alive = true;
      this.answered(null);
    } else if (message.type === 'start_failed') {
      this.answered(message.message);
    } else if (message.type === 'exited') {
      this.alive = false;
      this.opts.onExit(message.code, message.signal);
    } else if (message.type === 'killing') {
      this.killed = true;
    }
  }

  private onSupervisorExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.lateTimer !== null) clearTimeout(this.lateTimer);
    this.lateTimer = null;
    const settle = () => {
      clearTimeout(timer);
      this.alive = false;
      const how = signal ?? `exit code ${code}`;
      const trouble = `The preview's supervisor ended unexpectedly (${how}). The app may still be running in process group ${this.child.pid}.`;
      this.answered(trouble);
      this.setEnded(this.killed || (code === 0 && signal === null) ? null : trouble);
    };
    const timer = setTimeout(settle, LAST_REPORTS_MS);
    // Reports it sent before it exited are still read from the channel until that closes.
    if (this.child.connected) this.child.once('disconnect', settle);
    else settle();
  }
}
