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

const INTERNAL_IMPORT_RE = /(?:from|import)\s+['"](#[a-z]+)(?:\/[^'"]*)?['"]/g;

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
      // Also disallow relative cross-package escapes (../../packages/...)
      if (/from\s+['"]\.\.\/\.\.\/(packages|apps)\//.test(src)) {
        violations.push(`${path.relative(ROOT, file)} uses a relative cross-package import instead of #alias`);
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
