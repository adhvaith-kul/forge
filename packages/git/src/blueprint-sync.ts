import fs from 'node:fs';
import path from 'node:path';
import { assert, assertMemoryWithinCap, type BlueprintDoc, type BlueprintKind } from '#shared';
import { assertRealPathInside, assertSafeRelativeDir, isWithin } from './paths.ts';

export { MAX_MEMORY_MD_BYTES } from '#shared';

/**
 * Resolve `<repo>/<blueprintDir>` and prove it stays inside the real repo: no absolute paths, no `..`,
 * and no symlinked directory (existing or ancestor) that escapes `fs.realpathSync(repoPath)`.
 */
export function resolveBlueprintRoot(repoPath: string, blueprintDir: string): { realRepo: string; root: string } {
  assertSafeRelativeDir(blueprintDir, 'BLUEPRINT_PATH_ESCAPE', 'blueprintDir');
  const realRepo = fs.realpathSync(repoPath);
  const root = assertRealPathInside(realRepo, path.join(realRepo, blueprintDir), 'BLUEPRINT_PATH_ESCAPE');
  return { realRepo, root };
}

export function blueprintFilePath(repoPath: string, blueprintDir: string, kind: BlueprintKind, slug: string): string {
  assertSafeRelativeDir(blueprintDir, 'BLUEPRINT_PATH_ESCAPE', 'blueprintDir');
  const safeSlug = slug.replace(/[^a-z0-9-_]/gi, '-').toLowerCase();
  const root = path.resolve(repoPath, blueprintDir);
  if (kind === 'memory') return path.join(root, 'memory.md');
  if (kind === 'map') return path.join(root, 'map.md');
  if (kind === 'decisions') return path.join(root, 'decisions.md');
  return path.join(root, kind, `${safeSlug}.md`);
}

type RepoDoc = Pick<BlueprintDoc, 'kind' | 'slug' | 'title' | 'content' | 'version' | 'approvedVersion'>;

/** A Blueprint file as written, and how to put back exactly what was there before. */
export interface BlueprintFileWrite {
  /** Relative to the repo. */
  path: string;
  undo: () => void;
}

/** Replaces a file in one step: a failed write never leaves half of it behind. */
function replaceFile(target: string, content: string | Buffer): void {
  const tmp = `${target}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, target);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

export function writeBlueprintFile(repoPath: string, blueprintDir: string, doc: RepoDoc): BlueprintFileWrite {
  if (doc.kind === 'memory') assertMemoryWithinCap(doc.content);

  const { realRepo, root } = resolveBlueprintRoot(repoPath, blueprintDir);
  const target = assertRealPathInside(root, blueprintFilePath(realRepo, blueprintDir, doc.kind, doc.slug), 'BLUEPRINT_PATH_ESCAPE');

  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Re-prove after mkdir (closes a swap-in-a-symlink race on the parent) and refuse to write through a link.
  assertRealPathInside(root, path.dirname(target), 'BLUEPRINT_PATH_ESCAPE', { allowEqual: true });
  const existing = fs.lstatSync(target, { throwIfNoEntry: false });
  assert(!existing?.isSymbolicLink(), 'BLUEPRINT_PATH_ESCAPE', `Refusing to write through symlink ${target}`);
  assert(!existing || existing.isFile(), 'BLUEPRINT_NOT_FILE', `${path.relative(realRepo, target)} exists and is not a regular file`);
  const before = existing ? fs.readFileSync(target) : null;
  const header = [
    '<!--',
    `  Assembly Line Blueprint · ${doc.kind} · v${doc.version}${doc.approvedVersion ? ` (approved v${doc.approvedVersion})` : ''}`,
    '  Synced automatically from Assembly Line. Human edits in git are preserved on next import.',
    '-->',
    '',
  ].join('\n');
  replaceFile(target, `${header}${doc.content.trim()}\n`);
  return {
    path: path.relative(realRepo, target),
    undo: () => {
      if (before === null) fs.rmSync(target, { force: true });
      else replaceFile(target, before);
    },
  };
}

export function writeBlueprintToRepo(repoPath: string, blueprintDir: string, doc: RepoDoc): string {
  return writeBlueprintFile(repoPath, blueprintDir, doc).path;
}

export function readRepoBlueprintFiles(
  repoPath: string,
  blueprintDir = '.assembly-line',
): Array<{ kind: BlueprintKind; slug: string; title: string; content: string; repoFilePath: string }> {
  if (!fs.existsSync(repoPath)) return [];
  const { realRepo, root } = resolveBlueprintRoot(repoPath, blueprintDir);
  if (!fs.existsSync(root)) return [];
  /** Only regular files whose real path stays inside the Blueprint root are ever read. */
  const readableInside = (full: string): boolean => {
    if (!fs.existsSync(full)) return false;
    const real = fs.realpathSync(full);
    assert(isWithin(root, real), 'BLUEPRINT_PATH_ESCAPE', `Blueprint file escapes ${root}: ${full} → ${real}`);
    return fs.statSync(real).isFile();
  };
  const results: Array<{ kind: BlueprintKind; slug: string; title: string; content: string; repoFilePath: string }> = [];

  const stripHeader = (raw: string) => raw.replace(/^<!--[\s\S]*?-->\s*/m, '').trim();
  const extractTitle = (content: string, fallback: string) => {
    const m = /^#\s+(.+)$/m.exec(content);
    return m?.[1]?.trim() || fallback;
  };

  const singletons: Array<{ file: string; kind: BlueprintKind; slug: string; fallbackTitle: string }> = [
    { file: 'memory.md', kind: 'memory', slug: 'memory', fallbackTitle: 'Project Memory & Conventions' },
    { file: 'map.md', kind: 'map', slug: 'map', fallbackTitle: 'Codebase Architecture Map' },
    { file: 'decisions.md', kind: 'decisions', slug: 'decisions', fallbackTitle: 'Decision Log' },
  ];
  for (const s of singletons) {
    const full = path.join(root, s.file);
    if (readableInside(full)) {
      const content = stripHeader(fs.readFileSync(full, 'utf8'));
      results.push({
        kind: s.kind,
        slug: s.slug,
        title: extractTitle(content, s.fallbackTitle),
        content,
        repoFilePath: path.relative(realRepo, full),
      });
    }
  }

  const dirs: Array<{ dir: string; kind: BlueprintKind }> = [
    { dir: 'spec', kind: 'spec' },
    { dir: 'design', kind: 'design' },
    { dir: 'tech', kind: 'tech' },
  ];
  for (const d of dirs) {
    const fullDir = path.join(root, d.dir);
    if (!fs.existsSync(fullDir)) continue;
    assertRealPathInside(root, fullDir, 'BLUEPRINT_PATH_ESCAPE');
    for (const name of fs.readdirSync(fullDir)) {
      if (!name.endsWith('.md')) continue;
      const full = path.join(fullDir, name);
      if (!readableInside(full)) continue;
      const slug = name.replace(/\.md$/, '');
      const content = stripHeader(fs.readFileSync(full, 'utf8'));
      results.push({
        kind: d.kind,
        slug,
        title: extractTitle(content, slug),
        content,
        repoFilePath: path.relative(realRepo, full),
      });
    }
  }

  return results;
}
