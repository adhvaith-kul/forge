import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertRealPathInside, isWithin, scrubbedEnv } from '#git';
import { assert, InvariantError } from '#shared';
import type { RuntimeToolSpec } from '#runtime';
import { splitCommandSafe } from './verifier.ts';

/** Explicit bounds (TigerStyle): nothing a worker reads, writes or lists is unbounded. */
export const WORKSPACE_LIMITS = {
  MAX_READ_BYTES: 256 * 1024,
  MAX_WRITE_BYTES: 1024 * 1024,
  MAX_LIST_ENTRIES: 500,
  MAX_LIST_DEPTH: 6,
  /** `run_command`: wall-clock bound, and the characters of combined output given back (head and tail kept). */
  COMMAND_TIMEOUT_MS: 60_000,
  MAX_COMMAND_OUTPUT_CHARS: 12_000,
  MAX_COMMAND_BUFFER_BYTES: 8 * 1024 * 1024,
  /** After SIGTERM to a timed-out command's process group, how long before SIGKILL. */
  COMMAND_KILL_GRACE_MS: 2_000,
  /** How long after the command exits (or is killed) its output pipes may stay open before the result is given anyway. */
  COMMAND_CLOSE_WAIT_MS: 2_000,
  /** Characters of the command echoed back in `run_command`'s result. */
  MAX_ECHOED_COMMAND_CHARS: 200,
} as const;

/**
 * Explicit `run_command` rules. Executables that reach outside the worktree's purpose are refused outright; `git` may
 * only run the read-only subcommands listed (the orchestrator, not the worker, commits, merges and pushes).
 * These keep a worker from doing the obvious wrong thing; they are not a sandbox: a program it runs (`node`, `npm`)
 * can still do anything the user can, minus the credentials the scrubbed environment leaves out.
 */
export const REFUSED_COMMANDS: ReadonlySet<string> = new Set(['sudo', 'su', 'doas', 'gh', 'ssh', 'scp', 'rsync', 'curl', 'wget']);
export const GIT_READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set(['status', 'diff', 'log', 'show', 'ls-files', 'grep', 'rev-parse', 'blame']);

/** Directories a worker never reads into or writes through. */
const FORBIDDEN_SEGMENTS = new Set(['.git']);
const SKIPPED_LIST_DIRS = new Set(['.git', 'node_modules']);

function relSegments(rel: string): string[] {
  return rel.split(/[\\/]+/).filter((s) => s.length > 0 && s !== '.');
}

/**
 * Resolve a worker-supplied relative path against the jail root. Rejects absolute paths, NUL bytes,
 * `..` segments, `.git`, and anything whose real path (after following existing symlinks) leaves the
 * jail.
 */
export function resolveJailedPath(realRoot: string, rel: unknown, opts: { allowRoot?: boolean } = {}): string {
  assert(typeof rel === 'string', 'WORKSPACE_BAD_PATH', '`path` must be a string');
  assert(!rel.includes('\0'), 'WORKSPACE_BAD_PATH', 'path must not contain NUL bytes');
  assert(!path.isAbsolute(rel) && !path.win32.isAbsolute(rel), 'WORKSPACE_BAD_PATH', `path must be relative to the workspace, got "${rel}"`);
  const segments = relSegments(rel);
  assert(!segments.includes('..'), 'WORKSPACE_BAD_PATH', `path must not contain ".." segments, got "${rel}"`);
  assert(!segments.some((s) => FORBIDDEN_SEGMENTS.has(s)), 'WORKSPACE_BAD_PATH', `path must not touch .git, got "${rel}"`);
  const lexical = path.join(realRoot, ...segments);
  return assertRealPathInside(realRoot, lexical, 'WORKSPACE_PATH_ESCAPE', { allowEqual: Boolean(opts.allowRoot) });
}

/** The path a worker named, joined lexically under the root; equal to the resolved path only when no symlink is on it. */
function lexicalPath(realRoot: string, rel: string): string {
  return path.join(realRoot, ...relSegments(rel));
}

/** Every start index of `needle`, overlapping matches included ("aa" is in "aaa" twice). */
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + 1)) count++;
  return count;
}

/** Strict UTF-8: invalid bytes are an error, never U+FFFD; a BOM is kept as text so writing back preserves it. */
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * Replace `file` with `content` through a temporary file in the same (verified) directory and an atomic rename: a
 * hard link to the file elsewhere is left as it was, and a path swapped for a symlink is replaced, never written
 * through. The file keeps its permission bits.
 */
function replaceFileAtomically(realRoot: string, file: string, content: string, mode: number): void {
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.al-edit-${randomBytes(6).toString('hex')}.tmp`);
  fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: mode & 0o777 });
  try {
    assert(isWithin(realRoot, fs.realpathSync(dir), { allowEqual: true }), 'WORKSPACE_PATH_ESCAPE', `Parent of ${file} escapes the workspace`);
    fs.renameSync(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export interface WorkerCommandResult {
  /** The exit code; null when the command was killed by a signal or never started. */
  code: number | null;
  signal: NodeJS.Signals | null;
  /** True when the wall-clock limit ended the command (its whole process group was killed). */
  timedOut: boolean;
  /** Set when the command could not be started (e.g. not on PATH). */
  spawnError?: string;
  stdout: string;
  stderr: string;
  durationMs: number;
}

/** Keeps the first and last `max / 2` characters of a stream, counting what falls between. */
class BoundedText {
  private head = '';
  private tail = '';
  private omitted = 0;
  private readonly half: number;

  constructor(max: number) {
    this.half = Math.floor(max / 2);
  }

  push(chunk: string): void {
    if (this.head.length < this.half) {
      const take = chunk.slice(0, this.half - this.head.length);
      this.head += take;
      chunk = chunk.slice(take.length);
    }
    if (!chunk) return;
    const tail = this.tail + chunk;
    if (tail.length > this.half) {
      this.omitted += tail.length - this.half;
      this.tail = tail.slice(-this.half);
    } else {
      this.tail = tail;
    }
  }

  text(): string {
    return this.omitted > 0 ? `${this.head}\n…[${this.omitted} characters omitted]…\n${this.tail}` : this.head + this.tail;
  }
}

/**
 * Run a worker's command with no shell, the git/gh credentials scrubbed (as `execBin` does), CI=1, in its own process
 * group (POSIX). On timeout the whole group gets SIGTERM, then SIGKILL after a grace period, so a background process it
 * started cannot outlive the limit; when the command ends on its own, anything it left running in its group is killed
 * too. `timedOut` says whether the limit ended it.
 */
export function runWorkerCommand(bin: string, args: string[], opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<WorkerCommandResult> {
  const start = Date.now();
  if (opts.signal?.aborted) {
    return Promise.resolve({ code: null, signal: 'SIGTERM', timedOut: false, spawnError: 'aborted', stdout: '', stderr: '', durationMs: 0 });
  }
  const posix = process.platform !== 'win32';
  return new Promise((resolve) => {
    const stdout = new BoundedText(WORKSPACE_LIMITS.MAX_COMMAND_BUFFER_BYTES);
    const stderr = new BoundedText(WORKSPACE_LIMITS.MAX_COMMAND_BUFFER_BYTES);
    let timedOut = false;
    let spawnError: string | undefined;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    const child = spawn(bin, args, {
      cwd: opts.cwd,
      env: scrubbedEnv({ CI: '1' }, { allowGitCredentials: false }),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: posix,
      windowsHide: true,
    });
    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        if (posix) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // the group is already gone
      }
    };
    const onAbort = () => {
      if (exit) return;
      spawnError ??= 'aborted';
      killGroup('SIGTERM');
      timers.push(setTimeout(() => killGroup('SIGKILL'), WORKSPACE_LIMITS.COMMAND_KILL_GRACE_MS));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const finish = () => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      for (const t of timers) clearTimeout(t);
      resolve({ code: exit?.code ?? null, signal: exit?.signal ?? null, timedOut, spawnError, stdout: stdout.text(), stderr: stderr.text(), durationMs: Date.now() - start });
    };

    child.stdout!.setEncoding('utf8').on('data', (c: string) => stdout.push(c));
    child.stderr!.setEncoding('utf8').on('data', (c: string) => stderr.push(c));
    child.once('error', (err) => {
      spawnError = err.message;
      finish();
    });
    child.once('exit', (code, signal) => {
      exit = { code, signal };
      // Nothing it started outlives it; then give the pipes a bounded moment to drain.
      killGroup('SIGKILL');
      timers.push(setTimeout(finish, WORKSPACE_LIMITS.COMMAND_CLOSE_WAIT_MS));
    });
    child.once('close', finish);
    timers.push(
      setTimeout(() => {
        if (exit) return; // it ended on its own; only its pipes are still draining
        timedOut = true;
        killGroup('SIGTERM');
        timers.push(setTimeout(() => killGroup('SIGKILL'), WORKSPACE_LIMITS.COMMAND_KILL_GRACE_MS));
      }, opts.timeoutMs),
    );
  });
}

/** Output longer than `max` keeps its head and tail (failures print at the end) with a marker between. */
export function boundOutput(text: string, max: number = WORKSPACE_LIMITS.MAX_COMMAND_OUTPUT_CHARS): string {
  if (text.length <= max) return text;
  const head = Math.floor(max / 3);
  const tail = max - head;
  return `${text.slice(0, head)}\n…[${text.length - max} characters omitted]…\n${text.slice(-tail)}`;
}

/** The argv `run_command` runs, or a thrown error naming the rule it breaks. */
export function parseWorkerCommand(command: unknown): string[] {
  assert(typeof command === 'string' && command.trim().length > 0, 'WORKSPACE_BAD_COMMAND', '`command` must be a non-empty string');
  let argv: string[];
  try {
    argv = splitCommandSafe(command);
  } catch (err) {
    throw new InvariantError('WORKSPACE_BAD_COMMAND', (err as Error).message);
  }
  const bin = path.basename(argv[0]!);
  assert(!REFUSED_COMMANDS.has(bin), 'WORKSPACE_COMMAND_REFUSED', `"${bin}" may not be run by a worker`);
  if (bin === 'git') {
    const sub = argv.slice(1).find((a) => !a.startsWith('-'));
    assert(
      sub !== undefined && GIT_READ_ONLY_SUBCOMMANDS.has(sub) && argv.slice(1).every((a) => !a.startsWith('-c') && !a.startsWith('--config-env') && !a.startsWith('--exec-path')),
      'WORKSPACE_COMMAND_REFUSED',
      `git may only run ${[...GIT_READ_ONLY_SUBCOMMANDS].join(', ')}`,
    );
  }
  return argv;
}

/**
 * Tier 1 (owned / pi-ai) Build Worker file tools, jailed strictly inside `fs.realpathSync(workCwd)`.
 * The jail root is resolved lazily so a missing workspace surfaces as a tool error, not a crash.
 */
export function createWorkspaceTools(workCwd: string, opts: { commandTimeoutMs?: number; signal?: AbortSignal } = {}): RuntimeToolSpec[] {
  const root = () => fs.realpathSync(workCwd);
  const commandTimeoutMs = opts.commandTimeoutMs ?? WORKSPACE_LIMITS.COMMAND_TIMEOUT_MS;
  const { signal } = opts;
  const assertNotAborted = () => assert(!signal?.aborted, 'WORKSPACE_ABORTED', 'Turn aborted');

  return [
    {
      name: 'list_files',
      description: `List files under a workspace directory (relative path, default "."). Bounded to ${WORKSPACE_LIMITS.MAX_LIST_ENTRIES} entries; skips .git and node_modules.`,
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
      execute: (args) => {
        const realRoot = root();
        const dir = resolveJailedPath(realRoot, typeof args.path === 'string' ? args.path : '.', { allowRoot: true });
        assert(fs.statSync(dir).isDirectory(), 'WORKSPACE_NOT_DIR', `${args.path} is not a directory`);
        const out: string[] = [];
        const walk = (abs: string, depth: number) => {
          if (out.length >= WORKSPACE_LIMITS.MAX_LIST_ENTRIES || depth > WORKSPACE_LIMITS.MAX_LIST_DEPTH) return;
          for (const entry of fs.readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (out.length >= WORKSPACE_LIMITS.MAX_LIST_ENTRIES) return;
            const full = path.join(abs, entry.name);
            const rel = path.relative(realRoot, full);
            if (entry.isDirectory()) {
              if (SKIPPED_LIST_DIRS.has(entry.name)) continue;
              out.push(`${rel}/`);
              walk(full, depth + 1);
            } else if (entry.isFile()) {
              out.push(rel);
            } else if (entry.isSymbolicLink()) {
              out.push(`${rel} (symlink)`);
            }
          }
        };
        walk(dir, 0);
        const truncated = out.length >= WORKSPACE_LIMITS.MAX_LIST_ENTRIES ? `\n…[truncated at ${WORKSPACE_LIMITS.MAX_LIST_ENTRIES} entries]` : '';
        return out.length ? `${out.join('\n')}${truncated}` : '(empty directory)';
      },
    },
    {
      name: 'read_file',
      description: `Read a UTF-8 text file from the workspace (relative path). Max ${WORKSPACE_LIMITS.MAX_READ_BYTES} bytes.`,
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      execute: (args) => {
        const realRoot = root();
        const file = resolveJailedPath(realRoot, args.path);
        assert(fs.existsSync(file), 'WORKSPACE_NOT_FOUND', `No such file: ${args.path}`);
        const stat = fs.statSync(file);
        assert(stat.isFile(), 'WORKSPACE_NOT_FILE', `${args.path} is not a regular file`);
        assert(
          stat.size <= WORKSPACE_LIMITS.MAX_READ_BYTES,
          'WORKSPACE_FILE_TOO_LARGE',
          `${args.path} is ${stat.size} bytes (max ${WORKSPACE_LIMITS.MAX_READ_BYTES}); read a smaller file`,
        );
        return fs.readFileSync(file, 'utf8');
      },
    },
    {
      name: 'write_file',
      description: `Create or overwrite a UTF-8 text file in the workspace (relative path; parent dirs are created). Max ${WORKSPACE_LIMITS.MAX_WRITE_BYTES} bytes.`,
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
      execute: (args) => {
        assertNotAborted();
        assert(typeof args.content === 'string', 'WORKSPACE_BAD_CONTENT', '`content` must be a string');
        const bytes = Buffer.byteLength(args.content, 'utf8');
        assert(bytes <= WORKSPACE_LIMITS.MAX_WRITE_BYTES, 'WORKSPACE_WRITE_TOO_LARGE', `content is ${bytes} bytes (max ${WORKSPACE_LIMITS.MAX_WRITE_BYTES})`);
        const realRoot = root();
        const file = resolveJailedPath(realRoot, args.path);
        assert(file !== realRoot, 'WORKSPACE_BAD_PATH', 'Cannot write to the workspace root');
        fs.mkdirSync(path.dirname(file), { recursive: true });
        // Re-prove after mkdir, and never write through a symlink.
        assert(isWithin(realRoot, fs.realpathSync(path.dirname(file)), { allowEqual: true }), 'WORKSPACE_PATH_ESCAPE', `Parent of ${args.path} escapes the workspace`);
        const existing = fs.lstatSync(file, { throwIfNoEntry: false });
        assert(!existing?.isSymbolicLink(), 'WORKSPACE_PATH_ESCAPE', `Refusing to write through symlink ${args.path}`);
        assert(!existing || existing.isFile(), 'WORKSPACE_NOT_FILE', `${args.path} exists and is not a regular file`);
        fs.writeFileSync(file, args.content, 'utf8');
        return `Wrote ${bytes} bytes to ${path.relative(realRoot, file)}`;
      },
    },
    {
      name: 'edit_file',
      description:
        'Replace one exact piece of text in an existing workspace file (relative path). `oldText` must appear exactly once ' +
        `(add surrounding lines to make it unique). Files up to ${WORKSPACE_LIMITS.MAX_READ_BYTES} bytes.`,
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' } },
        required: ['path', 'oldText', 'newText'],
      },
      execute: (args) => {
        assertNotAborted();
        assert(typeof args.oldText === 'string' && args.oldText.length > 0, 'WORKSPACE_BAD_EDIT', '`oldText` must be a non-empty string');
        assert(typeof args.newText === 'string', 'WORKSPACE_BAD_EDIT', '`newText` must be a string');
        const realRoot = root();
        const file = resolveJailedPath(realRoot, args.path);
        assert(file === lexicalPath(realRoot, args.path as string), 'WORKSPACE_PATH_ESCAPE', `Refusing to edit through a symlink: ${args.path}`);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        assert(stat, 'WORKSPACE_NOT_FOUND', `No such file: ${args.path}`);
        assert(stat.isFile(), 'WORKSPACE_NOT_FILE', `${args.path} is not a regular file`);
        assert(stat.size <= WORKSPACE_LIMITS.MAX_READ_BYTES, 'WORKSPACE_FILE_TOO_LARGE', `${args.path} is ${stat.size} bytes (max ${WORKSPACE_LIMITS.MAX_READ_BYTES})`);
        let before: string;
        try {
          before = STRICT_UTF8.decode(fs.readFileSync(file));
        } catch {
          throw new InvariantError('WORKSPACE_NOT_TEXT', `${args.path} is not valid UTF-8 text; edit_file only edits text files`);
        }
        const count = countOccurrences(before, args.oldText);
        assert(count > 0, 'WORKSPACE_EDIT_NOT_FOUND', `oldText was not found in ${args.path}; read the file and copy the text exactly`);
        assert(count === 1, 'WORKSPACE_EDIT_AMBIGUOUS', `oldText appears ${count} times in ${args.path}; include more surrounding text so it is unique`);
        const at = before.indexOf(args.oldText);
        const after = before.slice(0, at) + args.newText + before.slice(at + args.oldText.length);
        const bytes = Buffer.byteLength(after, 'utf8');
        assert(bytes <= WORKSPACE_LIMITS.MAX_WRITE_BYTES, 'WORKSPACE_WRITE_TOO_LARGE', `result is ${bytes} bytes (max ${WORKSPACE_LIMITS.MAX_WRITE_BYTES})`);
        // Re-prove the path is still a regular file (not swapped for a symlink) right before replacing it.
        const now = fs.lstatSync(file, { throwIfNoEntry: false });
        assert(now?.isFile(), 'WORKSPACE_PATH_ESCAPE', `${args.path} changed while it was edited`);
        replaceFileAtomically(realRoot, file, after, stat.mode);
        const lines = (t: string) => (t.length === 0 ? 0 : t.split('\n').length);
        return `Edited ${path.relative(realRoot, file)}: replaced ${lines(args.oldText)} line(s) with ${lines(args.newText)} line(s)`;
      },
    },
    {
      name: 'run_command',
      description:
        'Run one command in the workspace root without a shell (e.g. "npm test", "npx tsc --noEmit"): no pipes, ' +
        `redirects, $ or backslashes. ${commandTimeoutMs / 1000}s limit, after which the command and everything it ` +
        `started are killed; output bounded to ${WORKSPACE_LIMITS.MAX_COMMAND_OUTPUT_CHARS} characters. It runs as the ` +
        'user in the worktree with git/gh credentials removed from its environment; git is read-only and network tools ' +
        'are refused. This is not an OS sandbox: a program it runs can still read and write what the user can.',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      execute: async (args) => {
        assertNotAborted();
        const [bin, ...rest] = parseWorkerCommand(args.command);
        const realRoot = root();
        // No GH_TOKEN / GITHUB_TOKEN / SSH_AUTH_SOCK; CI=1 keeps test runners out of watch mode.
        const res = await runWorkerCommand(bin!, rest, { cwd: realRoot, timeoutMs: commandTimeoutMs, signal });
        const output = `${res.stdout}${res.stderr ? `${res.stdout ? '\n' : ''}${res.stderr}` : ''}`.trim();
        const status = res.timedOut
          ? `timed out after ${commandTimeoutMs / 1000}s; its processes were killed`
          : res.spawnError
            ? `failed to start: ${res.spawnError}`
            : res.code !== null
              ? `exit ${res.code}`
              : `killed by ${res.signal}`;
        const command = String(args.command).replace(/\s+/g, ' ');
        const max = WORKSPACE_LIMITS.MAX_ECHOED_COMMAND_CHARS;
        const echoed = command.length > max ? `${command.slice(0, max)}…` : command;
        return `$ ${echoed}\n[${status}, ${res.durationMs}ms]\n${boundOutput(output) || '(no output)'}`;
      },
    },
  ];
}
