import fs from 'node:fs';
import path from 'node:path';
import { assertRealPathInside, isWithin } from '#git';
import { assert } from '#shared';
import type { RuntimeToolSpec } from '#runtime';

/** Explicit bounds (TigerStyle): nothing a worker reads, writes or lists is unbounded. */
export const WORKSPACE_LIMITS = {
  MAX_READ_BYTES: 256 * 1024,
  MAX_WRITE_BYTES: 1024 * 1024,
  MAX_LIST_ENTRIES: 500,
  MAX_LIST_DEPTH: 6,
} as const;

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
  ];
}
