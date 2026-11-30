import fs from 'node:fs';
import path from 'node:path';
import { assert } from '#shared';

/** True when `child` equals `root` or lies strictly beneath it (both must already be absolute + real). */
export function isWithin(root: string, child: string, opts: { allowEqual?: boolean } = {}): boolean {
  if (child === root) return Boolean(opts.allowEqual);
  return child.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

/**
 * Resolve `p` through every symlink that exists on disk. The longest existing ancestor is resolved
 * with `fs.realpathSync`; the not-yet-created remainder is appended verbatim (it holds no links yet).
 */
export function realpathOfPossiblyMissing(p: string): string {
  const abs = path.resolve(p);
  const missing: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = fs.realpathSync(cur);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      const parent = path.dirname(cur);
      assert(parent !== cur, 'PATH_NO_EXISTING_ANCESTOR', `No existing ancestor for ${abs}`);
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Reject a user/config-supplied relative directory that is empty, absolute, or climbs with `..`.
 * Symlink escapes are checked separately against the real filesystem.
 */
export function assertSafeRelativeDir(rel: string, code: string, label: string): void {
  assert(typeof rel === 'string' && rel.trim().length > 0, code, `${label} must be a non-empty relative path`);
  assert(!path.isAbsolute(rel) && !path.win32.isAbsolute(rel), code, `${label} must be relative, got "${rel}"`);
  assert(!rel.includes('\0'), code, `${label} must not contain NUL bytes`);
  const segments = rel.split(/[\\/]+/);
  assert(!segments.includes('..'), code, `${label} must not contain ".." segments, got "${rel}"`);
}

/**
 * Assert `target` (existing or not) resolves — after following every existing symlink — strictly
 * inside `realRoot`. Returns the real target path.
 */
export function assertRealPathInside(realRoot: string, target: string, code: string, opts: { allowEqual?: boolean } = {}): string {
  const real = realpathOfPossiblyMissing(target);
  assert(isWithin(realRoot, real, opts), code, `Path escapes ${realRoot}: ${target} → ${real}`);
  return real;
}
