import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * MIT Axiomatic Design enforcement test:
 * Verifies every package obeys the strictly lower-triangular dependency matrix in docs/ARCHITECTURE.md.
 * Any upward, circular, or sibling coupling fails CI immediately.
 */
const ALLOWED_IMPORTS: Record<string, Set<string>> = {
  'packages/shared': new Set([]),
  'packages/store': new Set(['#shared']),
  'packages/git': new Set(['#shared']),
  'packages/runtime': new Set(['#shared']),
  'packages/context': new Set(['#shared', '#store']),
  'packages/blueprint': new Set(['#shared', '#store', '#git']),
  'packages/studio': new Set(['#shared', '#store', '#git', '#runtime', '#context', '#blueprint']),
  'packages/build': new Set(['#shared', '#store', '#git', '#runtime', '#context', '#blueprint']),
  'apps/server': new Set(['#shared', '#store', '#git', '#runtime', '#context', '#blueprint', '#studio', '#build']),
  'apps/web': new Set(['#shared']),
};

function walkTs(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTs(full));
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) out.push(full);
  }
  return out;
}

/** Every module specifier a file names: static `from '…'`, side-effect `import '…'`, and dynamic `import('…')`. */
const SPECIFIER_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"\n]+)['"]/g;
const INTERNAL_IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](#[a-z]+)(?:\/[^'"]*)?['"]/g;

test('Axiomatic Design Matrix: all module imports stay strictly lower-triangular', () => {
  const violations: string[] = [];

  for (const [pkg, allowed] of Object.entries(ALLOWED_IMPORTS)) {
    const files = walkTs(path.join(ROOT, pkg));
    assert.ok(files.length > 0, `Expected TypeScript files in ${pkg}`);
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      for (const match of src.matchAll(INTERNAL_IMPORT_RE)) {
        const target = match[1]!;
        if (!allowed.has(target)) {
          violations.push(`${path.relative(ROOT, file)} imports forbidden ${target} (allowed: ${[...allowed].join(', ') || 'none'})`);
        }
      }
      // A relative import must stay inside its own package: any `../` that leaves it, however deep, is a missing #alias.
      for (const match of src.matchAll(SPECIFIER_RE)) {
        const specifier = match[1]!;
        if (!specifier.startsWith('.')) continue;
        const target = path.resolve(path.dirname(file), specifier);
        if (path.relative(path.join(ROOT, pkg), target).startsWith('..')) {
          violations.push(`${path.relative(ROOT, file)} uses a relative cross-package import "${specifier}" instead of #alias`);
        }
      }
    }
  }

  assert.deepEqual(violations, [], `Axiomatic coupling violations found:\n${violations.join('\n')}`);
});

/** Only packages/blueprint changes Blueprint content; the demo seeds an empty database before anything runs. */
const BLUEPRINT_WRITES_RE = /\bstore\.(upsertBlueprintDoc|approveBlueprintDoc|setBlueprintRepoFilePath)\(|\b(stageBlueprintFile|writeBlueprintToRepo)\b/;

test('Blueprint content has one writer', () => {
  const others = ['packages/runtime', 'packages/context', 'packages/studio', 'packages/build', 'apps/server']
    .flatMap((dir) => walkTs(path.join(ROOT, dir)))
    .filter((file) => !path.basename(file).startsWith('demo'))
    .filter((file) => BLUEPRINT_WRITES_RE.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(ROOT, file));
  assert.deepEqual(others, []);
});

/** The files a file imports by relative path, resolved (`.ts`/`.tsx`/`/index.ts`) among `known`. */
function relativeImports(file: string, known: Set<string>): string[] {
  const out: string[] = [];
  for (const match of fs.readFileSync(file, 'utf8').matchAll(SPECIFIER_RE)) {
    const specifier = match[1]!;
    if (!specifier.startsWith('.')) continue;
    const base = path.resolve(path.dirname(file), specifier);
    const target = [base, base.replace(/\.js$/, '.ts'), `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find((c) => known.has(c));
    if (target) out.push(target);
  }
  return out;
}

/** A cycle among the files of a package, as `a → b → a`; null when there is none. */
function findCycle(files: string[]): string[] | null {
  const known = new Set(files);
  const edges = new Map(files.map((f) => [f, relativeImports(f, known)]));
  const state = new Map<string, 'open' | 'done'>();
  const stack: string[] = [];
  const visit = (file: string): string[] | null => {
    if (state.get(file) === 'done') return null;
    if (state.get(file) === 'open') return [...stack.slice(stack.indexOf(file)), file];
    state.set(file, 'open');
    stack.push(file);
    for (const next of edges.get(file) ?? []) {
      const cycle = visit(next);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(file, 'done');
    return null;
  };
  for (const file of files) {
    const cycle = visit(file);
    if (cycle) return cycle;
  }
  return null;
}

/** Packages known to be cycle-free; the others still hold older cycles (some of them type-only) and are not checked yet. */
const CYCLE_FREE = ['packages/git'];

test('Cycle-free packages stay free of file-level import cycles', () => {
  const cycles = CYCLE_FREE.map((pkg) => ({ pkg, cycle: findCycle(walkTs(path.join(ROOT, pkg))) }))
    .filter((r) => r.cycle !== null)
    .map((r) => `${r.pkg}: ${r.cycle!.map((f) => path.relative(ROOT, f)).join(' → ')}`);
  assert.deepEqual(cycles, []);
});
