import fs from 'node:fs';
import path from 'node:path';
import { assert, assertMemoryWithinCap, blueprintFile, blueprintFileOf, type BlueprintDoc, type BlueprintKind } from '#shared';
import { assertRealPathInside, assertSafeRelativeDir } from './paths.ts';

export { MAX_MEMORY_MD_BYTES } from '#shared';

interface BlueprintRoot {
  realRepo: string;
  root: string;
}

/**
 * Resolve `<repo>/<blueprintDir>` and prove it stays inside the real repo: no absolute paths, no `..`,
 * and no symlinked directory (existing or ancestor) that escapes `fs.realpathSync(repoPath)`.
 */
export function resolveBlueprintRoot(repoPath: string, blueprintDir: string): BlueprintRoot {
  assertSafeRelativeDir(blueprintDir, 'BLUEPRINT_PATH_ESCAPE', 'blueprintDir');
  const realRepo = fs.realpathSync(repoPath);
  const root = assertRealPathInside(realRepo, path.join(realRepo, blueprintDir), 'BLUEPRINT_PATH_ESCAPE');
  return { realRepo, root };
}

export function blueprintFilePath(repoPath: string, blueprintDir: string, kind: BlueprintKind, slug: string): string {
  assertSafeRelativeDir(blueprintDir, 'BLUEPRINT_PATH_ESCAPE', 'blueprintDir');
  return path.join(path.resolve(repoPath, blueprintDir), blueprintFile(kind, slug));
}

type RepoDoc = Pick<BlueprintDoc, 'kind' | 'slug' | 'title' | 'content' | 'version' | 'approvedVersion'> & Partial<Pick<BlueprintDoc, 'repoFilePath'>>;

/** A Blueprint file ready to be put in place. */
export interface StagedBlueprintFile {
  /** Relative to the repo. */
  path: string;
  /**
   * Replaces the file in one step: it has either its old or its new content, never half of one. Makes the checks of the
   * disk once more first.
   */
  put: () => void;
  discard: () => void;
}

/** The kinds kept as one file per doc, each in the directory of its name. */
const DOC_KINDS = ['spec', 'design', 'tech'] as const satisfies readonly BlueprintKind[];

/**
 * A path below the root, through no link, so that what is there by name is there in fact: two documents never share a
 * physical file. `rel` uses `/`.
 */
function pathBelow({ realRepo, root }: BlueprintRoot, rel: string): string {
  let at = root;
  for (const part of rel.split('/')) {
    at = path.join(at, part);
    const stat = fs.lstatSync(at, { throwIfNoEntry: false });
    assert(!stat?.isSymbolicLink(), 'BLUEPRINT_PATH_ESCAPE', `${path.relative(realRepo, at)} is a symbolic link. Nothing below the Blueprint directory may be one.`);
  }
  return at;
}

/** Refuses two kinds in one directory, whatever makes it so (a link is refused where a path leads through it). */
function assertOwnDirectories({ realRepo, root }: BlueprintRoot): void {
  const seen = new Map<string, string>();
  for (const dir of [root, ...DOC_KINDS.map((kind) => path.join(root, kind))]) {
    const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
    if (!stat?.isDirectory()) continue;
    const id = `${stat.dev}:${stat.ino}`;
    const shown = path.relative(realRepo, dir);
    assert(!seen.has(id), 'BLUEPRINT_PATH_ESCAPE', `${shown} and ${seen.get(id)} are the same directory. Each kind of document needs its own.`);
    seen.set(id, shown);
  }
}

/** The header this program writes; any other comment is text of the owner's. */
const OUR_HEADER_RE = /^\s*<!--\s*Assembly Line Blueprint ·[\s\S]*?-->\s*/;

function stripHeader(raw: string): string {
  return raw.replace(OUR_HEADER_RE, '').trim();
}

/** A document's text as it is compared with a file's: line endings and the space around it do not count. */
export function plainText(text: string): string {
  return text.replace(/\r\n/g, '\n').trim();
}

/** What a file below the root says, without our header; null when there is none. */
function textOf(at: BlueprintRoot, rel: string): string | null {
  const target = pathBelow(at, rel);
  const stat = fs.lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) return null;
  assert(stat.isFile(), 'BLUEPRINT_NOT_FILE', `${path.relative(at.realRepo, target)} exists and is not a regular file`);
  return stripHeader(fs.readFileSync(target, 'utf8'));
}

/** What the file of a document says now, without our header; null when there is none. */
export function readBlueprintFile(repoPath: string, blueprintDir: string, doc: Pick<BlueprintDoc, 'kind' | 'slug' | 'repoFilePath'>): string | null {
  return textOf(resolveBlueprintRoot(repoPath, blueprintDir), blueprintFileOf(doc));
}

/** `<file>.md.tmp-<pid>-<n>`; builds before the outbox wrote `<file>.md.tmp-<pid>`. */
const TEMP_FILE_RE = /\.md\.tmp-\d+(-\d+)?$/;
let staged = 0;

/**
 * Makes every check that can fail and writes the content next to the file, which stays as it is until `put`. A file is
 * only written over when nothing is lost by it: its text (see `plainText`) must be the new one, or one `isKnown` has.
 */
export function stageBlueprintFile(repoPath: string, blueprintDir: string, doc: RepoDoc, isKnown: (text: string) => boolean): StagedBlueprintFile {
  if (doc.kind === 'memory') assertMemoryWithinCap(doc.content);

  const at = resolveBlueprintRoot(repoPath, blueprintDir);
  const rel = blueprintFileOf({ ...doc, repoFilePath: doc.repoFilePath ?? null });
  const target = pathBelow(at, rel);
  const shown = path.relative(at.realRepo, target);
  const check = () => {
    assertOwnDirectories(at);
    const found = textOf(at, rel);
    const text = found === null ? null : plainText(found);
    assert(text === null || text === plainText(doc.content) || isKnown(text), 'BLUEPRINT_FILE_CHANGED', `${shown} was changed in the repo. Import it first.`);
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  check();
  const header = [
    '<!--',
    `  Assembly Line Blueprint · ${doc.kind} · v${doc.version}${doc.approvedVersion ? ` (approved v${doc.approvedVersion})` : ''}`,
    '  Synced automatically from Assembly Line. Human edits in git are preserved on next import.',
    '-->',
    '',
  ].join('\n');
  staged += 1;
  const temp = `${target}.tmp-${process.pid}-${staged}`;
  const discard = () => fs.rmSync(temp, { force: true });
  try {
    fs.writeFileSync(temp, `${header}${doc.content.trim()}\n`);
  } catch (err) {
    discard();
    throw err;
  }
  const put = () => {
    check();
    fs.renameSync(temp, target);
  };
  return { path: shown, put, discard };
}

/** Writes a file that nothing is lost by (see `stageBlueprintFile`). */
export function writeBlueprintToRepo(repoPath: string, blueprintDir: string, doc: RepoDoc): string {
  const file = stageBlueprintFile(repoPath, blueprintDir, doc, () => false);
  try {
    file.put();
  } catch (err) {
    file.discard();
    throw err;
  }
  return file.path;
}

/** Removes what a killed process had staged. Nothing is needed from it: the outbox has what must still be written. */
export function removeStaleBlueprintTemps(repoPath: string, blueprintDir: string): void {
  if (!fs.existsSync(repoPath)) return;
  const at = resolveBlueprintRoot(repoPath, blueprintDir);
  for (const dir of [at.root, ...DOC_KINDS.map((kind) => pathBelow(at, kind))]) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isFile() && TEMP_FILE_RE.test(entry.name)) fs.rmSync(path.join(dir, entry.name), { force: true });
    }
  }
}

export function readRepoBlueprintFiles(
  repoPath: string,
  blueprintDir = '.assembly-line',
): Array<{ kind: BlueprintKind; slug: string; title: string; content: string; repoFilePath: string }> {
  if (!fs.existsSync(repoPath)) return [];
  const at = resolveBlueprintRoot(repoPath, blueprintDir);
  const { realRepo, root } = at;
  if (!fs.existsSync(root)) return [];
  assertOwnDirectories(at);
  /** A regular file's content; null where there is none. */
  const read = (rel: string): string | null => {
    const full = pathBelow(at, rel);
    return fs.lstatSync(full, { throwIfNoEntry: false })?.isFile() ? stripHeader(fs.readFileSync(full, 'utf8')) : null;
  };
  const results: Array<{ kind: BlueprintKind; slug: string; title: string; content: string; repoFilePath: string }> = [];

  const extractTitle = (content: string, fallback: string) => {
    const m = /^#\s+(.+)$/m.exec(content);
    return m?.[1]?.trim() || fallback;
  };

  const singletons: Array<{ file: string; kind: BlueprintKind; slug: string; fallbackTitle: string }> = [
    { file: 'memory.md', kind: 'memory', slug: 'memory', fallbackTitle: 'Project Memory & Conventions' },
    { file: 'map.md', kind: 'map', slug: 'map', fallbackTitle: 'Codebase Architecture Map' },
    { file: 'decisions.md', kind: 'decisions', slug: 'decisions', fallbackTitle: 'Decision Log' },
  ];
  for (const { file, kind, slug, fallbackTitle } of singletons) {
    const content = read(file);
    if (content === null) continue;
    results.push({ kind, slug, title: extractTitle(content, fallbackTitle), content, repoFilePath: path.relative(realRepo, path.join(root, file)) });
  }

  for (const kind of DOC_KINDS) {
    const dir = pathBelow(at, kind);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.md')) continue;
      const content = read(`${kind}/${name}`);
      if (content === null) continue;
      const slug = name.replace(/\.md$/, '');
      results.push({ kind, slug, title: extractTitle(content, slug), content, repoFilePath: path.relative(realRepo, path.join(dir, name)) });
    }
  }

  return results;
}
