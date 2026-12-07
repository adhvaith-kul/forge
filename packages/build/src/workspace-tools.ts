import fs from 'node:fs';
import path from 'node:path';
import { assertRealPathInside, execBin, isWithin } from '#git';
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

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count++;
  return count;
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
export function createWorkspaceTools(workCwd: string): RuntimeToolSpec[] {
  const root = () => fs.realpathSync(workCwd);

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
        assert(typeof args.oldText === 'string' && args.oldText.length > 0, 'WORKSPACE_BAD_EDIT', '`oldText` must be a non-empty string');
        assert(typeof args.newText === 'string', 'WORKSPACE_BAD_EDIT', '`newText` must be a string');
        const realRoot = root();
        const file = resolveJailedPath(realRoot, args.path);
        assert(file === lexicalPath(realRoot, args.path as string), 'WORKSPACE_PATH_ESCAPE', `Refusing to edit through a symlink: ${args.path}`);
        const stat = fs.lstatSync(file, { throwIfNoEntry: false });
        assert(stat, 'WORKSPACE_NOT_FOUND', `No such file: ${args.path}`);
        assert(stat.isFile(), 'WORKSPACE_NOT_FILE', `${args.path} is not a regular file`);
        assert(stat.size <= WORKSPACE_LIMITS.MAX_READ_BYTES, 'WORKSPACE_FILE_TOO_LARGE', `${args.path} is ${stat.size} bytes (max ${WORKSPACE_LIMITS.MAX_READ_BYTES})`);
        const before = fs.readFileSync(file, 'utf8');
        const count = countOccurrences(before, args.oldText);
        assert(count > 0, 'WORKSPACE_EDIT_NOT_FOUND', `oldText was not found in ${args.path}; read the file and copy the text exactly`);
        assert(count === 1, 'WORKSPACE_EDIT_AMBIGUOUS', `oldText appears ${count} times in ${args.path}; include more surrounding text so it is unique`);
        const at = before.indexOf(args.oldText);
        const after = before.slice(0, at) + args.newText + before.slice(at + args.oldText.length);
        const bytes = Buffer.byteLength(after, 'utf8');
        assert(bytes <= WORKSPACE_LIMITS.MAX_WRITE_BYTES, 'WORKSPACE_WRITE_TOO_LARGE', `result is ${bytes} bytes (max ${WORKSPACE_LIMITS.MAX_WRITE_BYTES})`);
        fs.writeFileSync(file, after, 'utf8');
        const lines = (t: string) => (t.length === 0 ? 0 : t.split('\n').length);
        return `Edited ${path.relative(realRoot, file)}: replaced ${lines(args.oldText)} line(s) with ${lines(args.newText)} line(s)`;
      },
    },
    {
      name: 'run_command',
      description:
        'Run one command in the workspace root without a shell (e.g. "npm test", "npx tsc --noEmit"): no pipes, ' +
        `redirects, $ or backslashes. ${WORKSPACE_LIMITS.COMMAND_TIMEOUT_MS / 1000}s limit; output bounded to ` +
        `${WORKSPACE_LIMITS.MAX_COMMAND_OUTPUT_CHARS} characters. No credentials; git is read-only; network tools are refused.`,
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      execute: async (args) => {
        const [bin, ...rest] = parseWorkerCommand(args.command);
        const realRoot = root();
        // No GH_TOKEN / GITHUB_TOKEN / SSH_AUTH_SOCK; CI=1 keeps test runners out of watch mode.
        const res = await execBin(bin!, rest, {
          cwd: realRoot,
          timeoutMs: WORKSPACE_LIMITS.COMMAND_TIMEOUT_MS,
          maxBuffer: WORKSPACE_LIMITS.MAX_COMMAND_BUFFER_BYTES,
          allowGitCredentials: false,
          env: { CI: '1' },
        });
        const output = `${res.stdout}${res.stderr ? `${res.stdout ? '\n' : ''}${res.stderr}` : ''}`.trim();
        const timedOut = res.code !== 0 && res.durationMs >= WORKSPACE_LIMITS.COMMAND_TIMEOUT_MS;
        const status = timedOut ? `timed out after ${WORKSPACE_LIMITS.COMMAND_TIMEOUT_MS / 1000}s` : `exit ${res.code}`;
        return `$ ${args.command}\n[${status}, ${res.durationMs}ms]\n${boundOutput(output) || '(no output)'}`;
      },
    },
  ];
}
