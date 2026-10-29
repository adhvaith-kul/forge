// Minimal, explicit glob matching for protected paths. Paths are repo-relative with '/' separators.
// Rules (documented, no guessing):
//   *   any run of characters except '/'
//   ?   one character except '/'
//   **  any run of characters including '/' ('**/' may also match nothing, so '**/x' matches 'x')
//   a pattern ending in '/' matches everything under that directory ('infra/' = 'infra/**')
//   a pattern without any '/' matches the file or directory name at any depth ('*.lock' = '**/*.lock')

export function globToRegExp(pattern: string): RegExp {
  let p = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!p) throw new Error('empty pattern');
  if (p.endsWith('/')) p += '**';
  const anyDepth = !p.includes('/');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*') {
      if (p[i + 1] === '*') {
        if (p[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // A bare name also matches everything inside a directory of that name (e.g. 'migrations').
  return new RegExp(anyDepth ? `^(?:.*/)?${re}(?:/.*)?$` : `^${re}(?:/.*)?$`);
}

const compiled = new Map<string, RegExp>();
const cachedRegExp = (p: string) => { let r = compiled.get(p); if (!r) { r = globToRegExp(p); if (compiled.size < 1000) compiled.set(p, r); } return r; };

export function matchesAny(path: string, patterns: string[]): string | undefined {
  const norm = path.replace(/\\/g, '/').replace(/^\.\//, '');
  return patterns.find(p => cachedRegExp(p).test(norm));
}
