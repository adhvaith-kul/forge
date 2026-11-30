import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { existingTaskWorktree, scrubbedEnv } from '#git';
import { InvariantError, PREVIEW_LIMITS, PREVIEW_PORT_TOKEN, assert, clipText, type PreviewInfo, type PreviewStatus } from '#shared';
import type { Store } from '#store';
import { portOwner, type PortOwner } from './listener-owner.ts';
import { LOOPBACK_HOSTS, accepts, reserveLoopbackPort, type LoopbackHost } from './loopback-port.ts';
import { SupervisedApp } from './supervised-app.ts';
import { splitCommandSafe } from './verifier.ts';

/** Finished previews whose state and output are still shown; older ones are forgotten. */
const MAX_FINISHED = 20;
/** While starting, output is announced at most this often. */
const OUTPUT_EVENT_MS = 1_000;
/** After the group is gone, how long to wait for its last output to be read. */
const DRAIN_MS = 500;
const MAX_START_ATTEMPTS = 3;

/** Parse a project's preview command. Throws PREVIEW_COMMAND; never involves a shell. */
export function parsePreviewCommand(command: string): { bin: string; args: string[] } {
  let argv: string[];
  try {
    argv = splitCommandSafe(command, { allowPortToken: true });
  } catch (err) {
    throw new InvariantError('PREVIEW_COMMAND', (err as Error).message);
  }
  const [bin, ...args] = argv;
  assert(bin, 'PREVIEW_COMMAND', 'The preview command needs an executable');
  assert(!bin.includes(PREVIEW_PORT_TOKEN), 'PREVIEW_COMMAND', `${PREVIEW_PORT_TOKEN} can only be used inside an argument`);
  assert(!argv.some((a) => a.includes('\0')), 'PREVIEW_COMMAND', 'The preview command must not contain NUL bytes');
  return { bin, args };
}

interface Entry {
  readonly projectId: string;
  readonly taskId: string;
  readonly title: string;
  readonly path: string;
  readonly startedAt: string;
  status: PreviewStatus;
  port: number | null;
  url: string | null;
  error: string | null;
  exitCode: number | null;
  signal: string | null;
  lines: string[];
  /** A stop was asked for (or it failed): nothing may start it any more. */
  ending: boolean;
  /** Its processes may still exist (or are about to be created). */
  alive: boolean;
  app: SupervisedApp | null;
  /** Resolves when `alive` becomes false. */
  readonly gone: Promise<void>;
  readonly markGone: () => void;
  windDown: Promise<void> | null;
  outputTimer: NodeJS.Timeout | null;
  /** Runs out when it is still starting at its deadline. */
  startTimer: NodeJS.Timeout | null;
  /** What it was waiting for when last looked at. */
  notReady: string;
}

export interface PreviewTimeLimits {
  readyTimeoutMs: number;
  answerTimeoutMs: number;
  readyPollMs: number;
  killGraceMs: number;
}

export interface PreviewManagerDeps {
  store: Store;
  /** True while a build or merge owns the task's worktree; a preview cannot start then. */
  isTaskBusy?: (taskId: string) => boolean;
  onUpdated?: (preview: PreviewInfo) => void;
  /** Shorter limits for tests. */
  limits?: Partial<PreviewTimeLimits>;
  /** Injectable for tests. */
  portOwner?: (port: number, host: LoopbackHost, group: number) => Promise<PortOwner>;
}

/**
 * Runs a project's app from a task's worktree: at most one per task and three in total, each in its own process
 * group, without a shell and without git credentials. A preview ends when it is stopped, when its process exits,
 * when a run or merge takes the worktree, and when the server ends, however it ends; in every case the whole group
 * is ended (see {@link SupervisedApp}).
 */
export class PreviewManager {
  private readonly store: Store;
  private readonly isTaskBusy: (taskId: string) => boolean;
  private readonly onUpdated: (preview: PreviewInfo) => void;
  private readonly limits: PreviewTimeLimits;
  private readonly portOwner: NonNullable<PreviewManagerDeps['portOwner']>;
  private readonly entries = new Map<string, Entry>();
  private disposing: Promise<void> | null = null;

  constructor(deps: PreviewManagerDeps) {
    this.store = deps.store;
    this.isTaskBusy = deps.isTaskBusy ?? (() => false);
    this.onUpdated = deps.onUpdated ?? (() => {});
    this.limits = { ...PREVIEW_LIMITS, ...deps.limits };
    this.portOwner = deps.portOwner ?? portOwner;
  }

  get(projectId: string, taskId: string): PreviewInfo {
    const entry = this.entries.get(taskId);
    if (entry) return this.info(entry);
    return { projectId, taskId, status: 'stopped', url: null, port: null, startedAt: null, error: null, exitCode: null, signal: null, lines: [] };
  }

  /** Previews whose processes have not all ended yet. */
  get activeCount(): number {
    return [...this.entries.values()].filter((e) => e.alive).length;
  }

  /**
   * Starts the task's preview; one that is already starting or running is returned as it is. All checks and the
   * registration happen in one synchronous step, so a limit cannot be passed by two starts at once and whatever
   * ends previews (a run, a merge, dispose) always sees this one.
   */
  async start(taskId: string): Promise<PreviewInfo> {
    for (let attempt = 0; attempt < MAX_START_ATTEMPTS; attempt++) {
      const current = this.entries.get(taskId);
      if (current?.alive && !current.ending) return this.info(current);
      if (current?.alive) {
        await current.gone; // the previous one is still ending; bounded by the kill grace
        continue;
      }
      const entry = this.register(taskId);
      await this.launch(entry);
      return this.info(entry);
    }
    throw new InvariantError('PREVIEW_STOPPING', 'The previous preview is still stopping. Try again.');
  }

  /** Ends the task's preview and resolves when its process group is gone. Nothing to stop is fine. */
  async stop(taskId: string): Promise<void> {
    const entry = this.entries.get(taskId);
    if (!entry?.alive) return;
    entry.ending = true;
    if (entry.app !== null) await this.end(entry);
    else await entry.gone; // not spawned yet: `launch` sees `ending` and gives up
  }

  /** Ends the preview of a task that no longer exists and forgets it. */
  async forget(taskId: string): Promise<void> {
    const entry = this.entries.get(taskId);
    await this.stop(taskId);
    if (entry && this.entries.get(taskId) === entry) this.entries.delete(taskId);
  }

  /** Ends every preview; none can start afterwards. All are asked to end before this returns. */
  dispose(): Promise<void> {
    this.disposing ??= Promise.all([...this.entries.keys()].map((id) => this.stop(id))).then(() => undefined);
    return this.disposing;
  }

  private register(taskId: string): Entry {
    assert(this.disposing === null, 'PREVIEW_UNAVAILABLE', 'The server is stopping');
    const task = this.store.getTask(taskId);
    assert(task, 'TASK_NOT_FOUND', `Task ${taskId} not found`);
    const project = this.store.getProject(task.projectId);
    assert(project, 'PROJECT_NOT_FOUND', `Project ${task.projectId} not found`);
    const settings = project.settings.preview;
    assert(settings, 'PREVIEW_NOT_CONFIGURED', 'Set a preview command in Settings');
    parsePreviewCommand(settings.command);
    assert(!this.isTaskBusy(taskId), 'PREVIEW_TASK_BUSY', `"${task.title}" is building or merging; start its preview when that ends`);
    assert(existingTaskWorktree(project.repoPath, task.worktreePath), 'WORKTREE_MISSING', `"${task.title}" has no worktree on disk`);
    const active = [...this.entries.values()].filter((e) => e.alive);
    assert(
      active.length < PREVIEW_LIMITS.maxRunning,
      'PREVIEW_LIMIT',
      `${PREVIEW_LIMITS.maxRunning} previews are already running (${active.map((e) => `"${e.title}"`).join(', ')}). Stop one first.`,
    );
    let markGone!: () => void;
    const gone = new Promise<void>((resolve) => (markGone = resolve));
    const entry: Entry = {
      projectId: project.id,
      taskId,
      title: task.title,
      path: settings.path,
      startedAt: new Date().toISOString(),
      status: 'starting',
      port: null,
      url: null,
      error: null,
      exitCode: null,
      signal: null,
      lines: [],
      ending: false,
      alive: true,
      app: null,
      gone,
      markGone,
      windDown: null,
      outputTimer: null,
      startTimer: null,
      notReady: 'The preview did not start',
    };
    this.entries.delete(taskId); // re-inserted last, so the map stays in start order
    this.entries.set(taskId, entry);
    const finished = [...this.entries.values()].filter((e) => !e.alive);
    for (const old of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) this.entries.delete(old.taskId);
    this.changed(entry);
    return entry;
  }

  private async launch(entry: Entry): Promise<void> {
    let app: SupervisedApp;
    let port: number;
    try {
      port = await reserveLoopbackPort({ isUsed: (p) => [...this.entries.values()].some((e) => e.alive && e.port === p) });
      if (entry.ending) return this.settle(entry, 'stopped');
      entry.port = port;
      // Read and proved again: the wait above gave everything a chance to change.
      const task = this.store.getTask(entry.taskId);
      const project = this.store.getProject(entry.projectId);
      const settings = project?.settings.preview;
      assert(task && project && settings, 'PREVIEW_NOT_CONFIGURED', 'The preview settings or the task are gone');
      const cwd = existingTaskWorktree(project.repoPath, task.worktreePath);
      assert(cwd, 'WORKTREE_MISSING', 'The worktree is gone');
      const { bin, args } = parsePreviewCommand(settings.command);
      // One deadline for everything from here until the app itself answers.
      entry.startTimer = setTimeout(() => this.startupLate(entry), this.limits.readyTimeoutMs);
      app = new SupervisedApp({
        bin,
        args: args.map((a) => a.replaceAll(PREVIEW_PORT_TOKEN, String(port))),
        cwd,
        env: scrubbedEnv({ PORT: String(port) }, { allowGitCredentials: false }),
        graceMs: this.limits.killGraceMs,
        answerMs: this.limits.answerTimeoutMs,
        onExit: (code, signal) => {
          if (!entry.ending) {
            entry.exitCode = code;
            entry.signal = signal;
            this.fail(entry, signal ? `The app was ended by ${signal}` : `The app exited with code ${code}`);
          }
          void this.end(entry);
        },
      });
    } catch (err) {
      this.fail(entry, (err as Error).message);
      return this.settle(entry, 'failed');
    }
    entry.app = app;
    this.capture(entry, app.stdout);
    this.capture(entry, app.stderr);
    void app.ended.then(() => this.end(entry)); // also when its supervisor is gone without being asked
    const failure = await app.started;
    if (entry.ending) return void this.end(entry);
    if (failure !== null) {
      this.fail(entry, `Could not start: ${failure}`);
      return this.end(entry);
    }
    void this.waitUntilReady(entry, app, port).catch((err: Error) => {
      if (!entry.ending) this.fail(entry, err.message);
      void this.end(entry);
    });
  }

  private startupLate(entry: Entry): void {
    if (entry.ending || entry.status !== 'starting') return;
    this.fail(entry, `${entry.notReady} within ${Math.round(this.limits.readyTimeoutMs / 1_000)} s`);
    void this.end(entry);
  }

  /** Running means: the app itself (a process of its group) answers on the port. Ends when that is so, or at the deadline. */
  private async waitUntilReady(entry: Entry, app: SupervisedApp, port: number): Promise<void> {
    const nobody = `Nothing accepted connections on port ${port}`;
    entry.notReady = nobody;
    while (!entry.ending) {
      let notReady = nobody;
      for (const host of LOOPBACK_HOSTS) {
        if (!(await accepts(host, port))) continue;
        const owner = await this.portOwner(port, host, app.groupId!);
        if (entry.ending) return;
        if (owner === 'other') notReady = `Another program answers on port ${port}; the app itself did not listen there`;
        else if (owner === 'unknown') notReady = `Could not find out who answers on port ${port}`;
        else if (app.alive) {
          if (owner === 'unavailable') this.line(entry, `Could not check that the app itself answers on port ${port}: neither lsof nor /proc is available.`);
          return this.running(entry, host === '::1' ? '[::1]' : host);
        }
      }
      entry.notReady = notReady;
      await new Promise((resolve) => setTimeout(resolve, this.limits.readyPollMs));
    }
  }

  private running(entry: Entry, host: string): void {
    if (entry.startTimer !== null) clearTimeout(entry.startTimer);
    entry.status = 'running';
    entry.url = `http://${host}:${entry.port}${entry.path}`;
    this.changed(entry);
  }

  private fail(entry: Entry, error: string): void {
    entry.ending = true;
    entry.status = 'failed';
    entry.url = null;
    entry.error = clipText(error, PREVIEW_LIMITS.maxLineChars);
    this.changed(entry);
  }

  /** Ends the app and everything it started (once), then records the final state. */
  private end(entry: Entry): Promise<void> {
    entry.ending = true;
    entry.windDown ??= (async () => {
      if (entry.app) {
        entry.app.stop();
        const trouble = await entry.app.ended;
        await Promise.race([entry.app.drained, new Promise((resolve) => setTimeout(resolve, DRAIN_MS))]);
        entry.app.closeOutput();
        if (trouble !== null) this.fail(entry, trouble);
      }
      this.settle(entry, entry.status === 'failed' ? 'failed' : 'stopped');
    })();
    return entry.windDown;
  }

  private settle(entry: Entry, status: 'stopped' | 'failed'): void {
    if (entry.startTimer !== null) clearTimeout(entry.startTimer);
    entry.ending = true;
    entry.alive = false;
    entry.status = status;
    entry.url = null;
    if (status === 'stopped') entry.port = null;
    entry.markGone();
    this.changed(entry);
  }

  private capture(entry: Entry, stream: NodeJS.ReadableStream | null): void {
    if (!stream) return;
    const decoder = new StringDecoder('utf8');
    let partial = '';
    const push = (raw: string) => this.line(entry, stripVTControlCharacters(raw));
    stream.on('data', (chunk: Buffer) => {
      const parts = (partial + decoder.write(chunk)).split(/\r\n|\n/);
      partial = parts.pop() ?? '';
      // Only the newest lines can be kept, and a line without an end is cut where it reaches the limit.
      for (const line of parts.slice(-PREVIEW_LIMITS.maxLines)) push(line);
      if (partial.length > PREVIEW_LIMITS.maxLineChars) {
        push(partial);
        partial = '';
      }
      this.outputChanged(entry);
    });
    stream.on('end', () => {
      if (partial) push(partial);
      partial = '';
    });
    stream.on('error', () => {});
  }

  private line(entry: Entry, text: string): void {
    entry.lines.push(clipText(text, PREVIEW_LIMITS.maxLineChars));
    if (entry.lines.length > PREVIEW_LIMITS.maxLines) entry.lines.splice(0, entry.lines.length - PREVIEW_LIMITS.maxLines);
  }

  /** Output is only followed live while the app is starting. */
  private outputChanged(entry: Entry): void {
    if (entry.status !== 'starting' || entry.outputTimer !== null) return;
    entry.outputTimer = setTimeout(() => {
      entry.outputTimer = null;
      if (entry.status === 'starting') this.changed(entry);
    }, OUTPUT_EVENT_MS);
    entry.outputTimer.unref();
  }

  private changed(entry: Entry): void {
    if (this.entries.get(entry.taskId) !== entry) return;
    try {
      this.onUpdated(this.info(entry));
    } catch {
      // A listener's failure must not decide whether a process is ended.
    }
  }

  private info(e: Entry): PreviewInfo {
    return {
      projectId: e.projectId,
      taskId: e.taskId,
      status: e.status,
      url: e.url,
      port: e.port,
      startedAt: e.startedAt,
      error: e.error,
      exitCode: e.exitCode,
      signal: e.signal,
      lines: [...e.lines],
    };
  }
}
