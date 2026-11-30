import { spawn, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';
import { existingTaskWorktree, scrubbedEnv } from '#git';
import { InvariantError, PREVIEW_LIMITS, PREVIEW_PORT_TOKEN, assert, clipText, type PreviewInfo, type PreviewStatus } from '#shared';
import type { Store } from '#store';
import { terminateGroup, trackGroup } from './process-group.ts';
import { splitCommandSafe } from './verifier.ts';

/** Finished previews whose state and output are still shown; older ones are forgotten. */
const MAX_FINISHED = 20;
/** While starting, output is announced at most this often. */
const OUTPUT_EVENT_MS = 1_000;
const CONNECT_TIMEOUT_MS = 1_000;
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
  /** Its process group may still exist (or is about to be created). */
  alive: boolean;
  pgid: number | null;
  /** Resolves when `alive` becomes false. */
  readonly gone: Promise<void>;
  readonly markGone: () => void;
  windDown: Promise<void> | null;
  child: ChildProcess | null;
  /** Resolves when the child has exited and its output was read to the end. */
  drained: Promise<void>;
  outputTimer: NodeJS.Timeout | null;
}

export interface PreviewTimeLimits {
  readyTimeoutMs: number;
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
}

/**
 * Runs a project's app from a task's worktree: at most one per task and three in total, each in its own process
 * group, without a shell and without git credentials. A preview ends when it is stopped, when its process exits,
 * when a run or merge takes the worktree, and when the server stops; in every case the whole group is ended.
 */
export class PreviewManager {
  private readonly store: Store;
  private readonly isTaskBusy: (taskId: string) => boolean;
  private readonly onUpdated: (preview: PreviewInfo) => void;
  private readonly limits: PreviewTimeLimits;
  private readonly entries = new Map<string, Entry>();
  private disposing: Promise<void> | null = null;

  constructor(deps: PreviewManagerDeps) {
    this.store = deps.store;
    this.isTaskBusy = deps.isTaskBusy ?? (() => false);
    this.onUpdated = deps.onUpdated ?? (() => {});
    this.limits = { ...PREVIEW_LIMITS, ...deps.limits };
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
    if (entry.pgid !== null) await this.end(entry);
    else await entry.gone; // not spawned yet: `launch` sees `ending` and gives up
  }

  /** Ends the preview of a task that no longer exists and forgets it. */
  async forget(taskId: string): Promise<void> {
    const entry = this.entries.get(taskId);
    await this.stop(taskId);
    if (entry && this.entries.get(taskId) === entry) this.entries.delete(taskId);
  }

  /** Ends every preview; none can start afterwards. SIGTERM is sent before this returns. */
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
      pgid: null,
      gone,
      markGone,
      windDown: null,
      child: null,
      drained: Promise.resolve(),
      outputTimer: null,
    };
    this.entries.delete(taskId); // re-inserted last, so the map stays in start order
    this.entries.set(taskId, entry);
    const finished = [...this.entries.values()].filter((e) => !e.alive);
    for (const old of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED))) this.entries.delete(old.taskId);
    this.changed(entry);
    return entry;
  }

  private async launch(entry: Entry): Promise<void> {
    let child: ChildProcess;
    let port: number;
    try {
      port = await freeLoopbackPort();
      if (entry.ending) return this.settle(entry, 'stopped');
      // Read and proved again: the wait above gave everything a chance to change.
      const task = this.store.getTask(entry.taskId);
      const project = this.store.getProject(entry.projectId);
      const settings = project?.settings.preview;
      assert(task && project && settings, 'PREVIEW_NOT_CONFIGURED', 'The preview settings or the task are gone');
      const cwd = existingTaskWorktree(project.repoPath, task.worktreePath);
      assert(cwd, 'WORKTREE_MISSING', 'The worktree is gone');
      const { bin, args } = parsePreviewCommand(settings.command);
      child = spawn(
        bin,
        args.map((a) => a.replaceAll(PREVIEW_PORT_TOKEN, String(port))),
        {
          cwd,
          env: scrubbedEnv({ PORT: String(port) }, { allowGitCredentials: false }),
          detached: true, // own process group, so everything it starts can be ended with it
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
    } catch (err) {
      this.fail(entry, (err as Error).message);
      return this.settle(entry, 'failed');
    }
    entry.port = port;
    if (child.pid === undefined) {
      const reason = await new Promise<string>((resolve) => child.once('error', (err) => resolve(err.message)));
      this.fail(entry, `Could not start: ${reason}`);
      return this.settle(entry, 'failed');
    }
    entry.pgid = child.pid;
    entry.child = child;
    entry.drained = new Promise((resolve) => child.once('close', () => resolve()));
    trackGroup(child.pid);
    child.on('error', () => {}); // e.g. a failed kill; the exit below is what counts
    this.capture(entry, child.stdout);
    this.capture(entry, child.stderr);
    child.once('exit', (code, signal) => {
      if (!entry.ending) {
        entry.exitCode = code;
        entry.signal = signal;
        this.fail(entry, signal ? `The app was ended by ${signal}` : `The app exited with code ${code}`);
      }
      // Whatever the app left running in its group ends with it.
      void this.end(entry);
    });
    if (entry.ending) void this.end(entry);
    else void this.waitUntilReady(entry, port);
  }

  private async waitUntilReady(entry: Entry, port: number): Promise<void> {
    const deadline = Date.now() + this.limits.readyTimeoutMs;
    while (!entry.ending) {
      const host = await acceptingHost(port);
      if (entry.ending) return;
      if (host) {
        entry.status = 'running';
        entry.url = `http://${host}:${port}${entry.path}`;
        this.changed(entry);
        return;
      }
      if (Date.now() >= deadline) {
        this.fail(entry, `Nothing accepted connections on port ${port} within ${Math.round(this.limits.readyTimeoutMs / 1_000)} s`);
        await this.end(entry);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, this.limits.readyPollMs));
    }
  }

  private fail(entry: Entry, error: string): void {
    entry.ending = true;
    entry.status = 'failed';
    entry.url = null;
    entry.error = clipText(error, PREVIEW_LIMITS.maxLineChars);
    this.changed(entry);
  }

  /** Ends the process group (once), then records the final state. */
  private end(entry: Entry): Promise<void> {
    entry.ending = true;
    entry.windDown ??= (async () => {
      const gone = entry.pgid === null || (await terminateGroup(entry.pgid, this.limits.killGraceMs));
      await Promise.race([entry.drained, new Promise((resolve) => setTimeout(resolve, DRAIN_MS))]);
      entry.child?.stdout?.destroy();
      entry.child?.stderr?.destroy();
      if (!gone) this.fail(entry, 'Some of the app\'s processes could not be ended');
      this.settle(entry, entry.status === 'failed' ? 'failed' : 'stopped');
    })();
    return entry.windDown;
  }

  private settle(entry: Entry, status: 'stopped' | 'failed'): void {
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
    const push = (raw: string) => {
      entry.lines.push(clipText(stripVTControlCharacters(raw), PREVIEW_LIMITS.maxLineChars));
      if (entry.lines.length > PREVIEW_LIMITS.maxLines) entry.lines.splice(0, entry.lines.length - PREVIEW_LIMITS.maxLines);
    };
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

/** A free loopback port, chosen by the OS. */
function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr !== null && typeof addr === 'object' ? addr.port : 0;
      server.close(() => (port > 0 ? resolve(port) : reject(new Error('No free port'))));
    });
  });
}

function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.on('error', () => done(false));
  });
}

/** The loopback address (as written in a URL) that accepts connections on `port`, if any. */
async function acceptingHost(port: number): Promise<string | null> {
  if (await accepts('127.0.0.1', port)) return '127.0.0.1';
  if (await accepts('::1', port)) return '[::1]';
  return null;
}
