// Read-only access to a connected repository's checkout, for providers without native file tools.
// Every path is confined to the clone (resolve + realpath), .git is never readable, output is capped,
// and the tree/grep views read from the commit itself (git objects), not from the working tree.
import fs from 'node:fs';
import path from 'node:path';
import { git } from './git.ts';
import type { Repo } from './repos.ts';

export const REPO_OUTPUT_CAP = 12_000;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_LINE_CHARS = 400;

export class RepoAccessError extends Error {}

export const stamp = (r: Repo) => `repo ${r.name}@${(r.syncedSha ?? '').slice(0, 7)}`;

/** Validate a model-supplied relative path (no traversal, not absolute, no .git). Returns the posix relative path ('' = root). */
export function cleanRelPath(p: unknown): string {
  if (p == null || p === '') return '';
  if (typeof p !== 'string') throw new RepoAccessError('path must be a string');
  if (p.includes('\0')) throw new RepoAccessError('Invalid path');
  const s = p.trim().replace(/\\/g, '/');
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s) || s.startsWith('~')) throw new RepoAccessError('Use a path relative to the repository root (absolute paths are refused)');
  const norm = path.posix.normalize(s).replace(/\/+$/, '');
  if (norm === '.' ) return '';
  if (norm === '..' || norm.startsWith('../')) throw new RepoAccessError('Path escapes the repository (refused)');
  if (norm.split('/').some(seg => seg.toLowerCase() === '.git')) throw new RepoAccessError('The .git directory is not readable');
  return norm;
}

/** Resolve a relative path inside the clone, following symlinks only if they stay inside it. */
export function resolveInRepo(repo: Repo, p: unknown): { abs: string; rel: string } {
  const rel = cleanRelPath(p);
  const root = fs.realpathSync(repo.clonePath);
  const joined = path.resolve(root, rel);
  const lexical = path.relative(root, joined);
  if (lexical.startsWith('..') || path.isAbsolute(lexical)) throw new RepoAccessError('Path escapes the repository (refused)');
  let real: string;
  try { real = fs.realpathSync(joined); } catch { throw new RepoAccessError(`No such file or directory: ${rel || '.'}`); }
  const relReal = path.relative(root, real);
  if (relReal.startsWith('..') || path.isAbsolute(relReal)) throw new RepoAccessError('Path resolves outside the repository (symlink refused)');
  if (relReal.split(path.sep).some(seg => seg.toLowerCase() === '.git')) throw new RepoAccessError('The .git directory is not readable');
  return { abs: real, rel: relReal.split(path.sep).join('/') };
}

/** Directory listing from the synced commit's tree. */
export async function repoTree(repo: Repo, opts: { path?: unknown; depth?: unknown }): Promise<string> {
  const rel = cleanRelPath(opts.path);
  const depth = Math.max(1, Math.min(6, Number(opts.depth) || 2));
  const sha = repo.syncedSha!;
  const r = await git(['-C', repo.clonePath, 'ls-tree', '-r', '-t', '-z', '--full-tree', rel ? `${sha}:${rel}` : sha],
    { timeoutMs: 30_000, maxStdout: 32 * 1024 * 1024 });
  if (r.code !== 0) throw new RepoAccessError(`Not a directory in ${stamp(repo)}: ${rel || '.'}`);
  const entries = r.stdout.split('\0').filter(Boolean).map(line => {
    const tab = line.indexOf('\t');
    const [mode, type] = line.slice(0, tab).split(' ');
    return { mode, type, name: line.slice(tab + 1) };
  }).filter(e => e.name.split('/').length <= depth && !e.name.split('/').some(s => s.toLowerCase() === '.git'));
  const MAX = 400;
  const lines = entries.slice(0, MAX).map(e => {
    const indent = '  '.repeat(e.name.split('/').length - 1);
    const base = e.name.split('/').pop();
    const suffix = e.type === 'tree' ? '/' : e.type === 'commit' ? ' (submodule, not cloned)' : e.mode === '120000' ? ' (symlink)' : '';
    return `${indent}${base}${suffix}`;
  });
  if (entries.length > MAX) lines.push(`…${entries.length - MAX} more entries; list a subdirectory or reduce depth`);
  return `${stamp(repo)} — tree of ${rel || '/'} (depth ${depth})\n${lines.join('\n') || '(empty)'}`;
}

/** Fixed-string search over the synced commit (git grep -F, text files only), capped. */
export async function repoGrep(repo: Repo, opts: { pattern?: unknown; path?: unknown; max?: unknown; ignore_case?: unknown }): Promise<string> {
  const pattern = typeof opts.pattern === 'string' ? opts.pattern : '';
  if (!pattern.trim()) throw new RepoAccessError('pattern is required');
  if (pattern.length > 500 || pattern.includes('\n')) throw new RepoAccessError('pattern must be one line of at most 500 characters');
  const rel = cleanRelPath(opts.path);
  const max = Math.max(1, Math.min(200, Number(opts.max) || 50));
  const sha = repo.syncedSha!;
  const args = ['-C', repo.clonePath, 'grep', '-n', '-I', '-F', '-z', '--full-name', '--no-color'];
  if (opts.ignore_case === true) args.push('-i');
  args.push('-e', pattern, sha, '--');
  args.push(rel ? `:(literal)${rel}` : '.', ':(exclude,literal).git');
  const r = await git(args, { timeoutMs: 60_000, stopAfterLines: max + 1, maxStdout: 4 * 1024 * 1024 });
  if (r.code !== 0 && r.code !== 1) throw new RepoAccessError(`Search failed${r.timedOut ? ' (timed out)' : ''}`);
  const hits = r.stdout.split('\n').filter(Boolean);
  const lines: string[] = [];
  let used = 0;
  for (const h of hits.slice(0, max)) {
    // -z format: "<sha>:<path>\0<line>\0<text>"
    const [file, lineNo, ...rest] = h.split('\0');
    const text = rest.join(' ');
    const out = `${file.slice(sha.length + 1)}:${lineNo}: ${text.length > MAX_LINE_CHARS ? `${text.slice(0, MAX_LINE_CHARS)}…` : text}`;
    if (used + out.length > REPO_OUTPUT_CAP) { lines.push('…(output capped)'); break; }
    lines.push(out);
    used += out.length + 1;
  }
  const more = hits.length > max || r.truncated ? `\n[More matches exist; narrow the path or pattern, or raise max (≤200).]` : '';
  return `${stamp(repo)} — git grep -F ${JSON.stringify(pattern)}${rel ? ` in ${rel}` : ''}: ${lines.length ? `${Math.min(hits.length, max)} match(es)` : 'no matches'}\n${lines.join('\n')}${more}`;
}

/** Read a text file (line range), confined to the clone. */
export function repoRead(repo: Repo, opts: { path?: unknown; start_line?: unknown; end_line?: unknown }): string {
  if (opts.path == null || opts.path === '') throw new RepoAccessError('path is required');
  const { abs, rel } = resolveInRepo(repo, opts.path);
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new RepoAccessError(`${rel || '.'} is a directory; use repo_tree`);
  if (!st.isFile()) throw new RepoAccessError(`${rel} is not a regular file`);
  if (st.size > MAX_FILE_BYTES) throw new RepoAccessError(`${rel} is ${Math.round(st.size / 1024)} KB, too large to read; use repo_grep to find the relevant lines`);
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8192).includes(0)) throw new RepoAccessError(`${rel} looks like a binary file`);
  const all = buf.toString('utf8').split('\n');
  if (all.length && all[all.length - 1] === '') all.pop();
  const start = Math.max(1, Math.floor(Number(opts.start_line) || 1));
  if (start > Math.max(1, all.length)) throw new RepoAccessError(`${rel} has only ${all.length} lines`);
  if (!all.length) return `${stamp(repo)} — ${rel} (empty file)`;
  const end = Math.min(all.length, Math.max(start, Math.floor(Number(opts.end_line) || start + 399)), start + 999);
  const out: string[] = [];
  let used = 0, last = start - 1;
  for (let n = start; n <= end; n++) {
    let line = all[n - 1];
    if (line.length > 2000) line = `${line.slice(0, 2000)}…(line truncated)`;
    const s = `${n}\t${line}`;
    if (used + s.length > REPO_OUTPUT_CAP && out.length) break;
    out.push(s);
    used += s.length + 1;
    last = n;
  }
  const more = last < all.length ? `\n[Showing lines ${start}–${last} of ${all.length}. Continue with start_line=${last + 1}.]` : '';
  return `${stamp(repo)} — ${rel} lines ${start}–${last} of ${all.length}\n${out.join('\n')}${more}`;
}
