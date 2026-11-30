import { spawn } from 'node:child_process';
import { DIFF_LIMITS, InvariantError, assert, assertNonEmpty, type CommitDiff, type DiffFile, type DiffFileStatus, type DiffPair } from '#shared';
import { execBin, scrubbedEnv } from './exec.ts';
import { readDiffGitPath, readDiffPath } from './quoted-path.ts';
import { revParse } from './repo.ts';

const DIFF_TIMEOUT_MS = 120_000;
const MAX_STDERR_CHARS = 2_000;
/** What is looked at of a line before all of it has arrived; no header line is longer. */
const MAX_LINE_START = 64 * 1024;
/** The lines before a file's first hunk: at most two names in each of five lines. */
const MAX_HEADER_BYTES = 256 * 1024;

const NEWLINE = 0x0a;
const PLUS = 0x2b;
const MINUS = 0x2d;
const FILE_START = Buffer.from('diff --git ');
const HUNK_START = Buffer.from('@@ ');
const EMPTY = Buffer.alloc(0);

const startsWith = (line: Buffer, prefix: Buffer): boolean => line.length >= prefix.length && line.compare(prefix, 0, prefix.length, 0, prefix.length) === 0;

/** One `diff --git` section while it is being read. */
interface Section {
  header: Buffer[];
  headerBytes: number;
  inHunk: boolean;
  /** Null once it is larger than a patch may be. */
  kept: Buffer[] | null;
  bytes: number;
  additions: number;
  deletions: number;
}

/**
 * Reads `git diff` output of any size as it arrives, within fixed bounds: never more than one file's patch limit
 * beyond what is kept. One entry per file; a file that became another type, which git prints as a deletion and an
 * addition of the same path, is one entry as well.
 */
export class DiffReader {
  private readonly files: DiffFile[] = [];
  private truncated = false;
  private keptBytes = 0;
  private section: Section | null = null;
  /** The line that has not ended yet, up to `MAX_LINE_START`. */
  private partial: Buffer = EMPTY;
  /** The rest of a longer line is arriving. */
  private midLine = false;

  /** True when nothing more has to be read: there are more files than are listed. */
  get done(): boolean {
    return this.truncated;
  }

  push(chunk: Buffer): void {
    for (let at = 0; at < chunk.length && !this.truncated; ) {
      const newline = chunk.indexOf(NEWLINE, at);
      const end = newline < 0 ? chunk.length : newline + 1;
      this.piece(chunk.subarray(at, end), newline >= 0);
      at = end;
    }
  }

  end(): CommitDiff {
    if (!this.truncated) {
      if (this.partial.length > 0) this.line(this.partial);
      this.finishSection();
    }
    return { files: this.files, truncated: this.truncated };
  }

  private piece(bytes: Buffer, endsLine: boolean): void {
    if (this.midLine) {
      if (this.section) this.keep(this.section, bytes);
      this.midLine = !endsLine;
      return;
    }
    this.partial = this.partial.length > 0 ? Buffer.concat([this.partial, bytes]) : bytes;
    if (!endsLine && this.partial.length < MAX_LINE_START) return;
    const line = this.partial;
    this.partial = EMPTY;
    this.midLine = !endsLine;
    this.line(line);
  }

  /** Content lines start with a mark of their own, so a line that starts with `diff --git ` starts the next file. */
  private line(line: Buffer): void {
    if (startsWith(line, FILE_START)) {
      this.finishSection();
      if (this.truncated) return;
      this.section = { header: [], headerBytes: 0, inHunk: false, kept: [], bytes: 0, additions: 0, deletions: 0 };
    }
    const section = this.section;
    if (!section) return;
    if (startsWith(line, HUNK_START)) section.inHunk = true;
    else if (!section.inHunk) {
      section.headerBytes += line.length;
      assert(section.headerBytes <= MAX_HEADER_BYTES, 'GIT_DIFF_PARSE', 'The header of a file is too long');
      section.header.push(line);
    } else if (line[0] === PLUS) section.additions += 1;
    else if (line[0] === MINUS) section.deletions += 1;
    this.keep(section, line);
  }

  private keep(section: Section, bytes: Buffer): void {
    section.bytes += bytes.length;
    if (section.bytes > DIFF_LIMITS.maxPatchBytes) section.kept = null;
    section.kept?.push(bytes);
  }

  private finishSection(): void {
    const section = this.section;
    this.section = null;
    if (!section) return;
    const about = readHeader(Buffer.concat(section.header).toString('utf8'));
    const patch = about.binary || section.kept === null ? null : Buffer.concat(section.kept).toString('utf8');
    const previous = this.files.at(-1);
    if (previous && previous.path === about.path && previous.status === 'deleted' && about.status === 'added') {
      this.files.pop();
      this.keptBytes -= Buffer.byteLength(previous.patch);
      this.add(
        {
          path: about.path,
          oldPath: null,
          status: 'type_changed',
          additions: previous.additions + section.additions,
          deletions: previous.deletions + section.deletions,
          binary: previous.binary || about.binary,
        },
        previous.tooLarge || patch === null ? null : previous.patch + patch,
      );
      return;
    }
    if (this.files.length === DIFF_LIMITS.maxFiles) {
      this.truncated = true;
      return;
    }
    this.add({ ...about, additions: section.additions, deletions: section.deletions }, patch);
  }

  /** `patch` null: it was too large to be kept while it was read. */
  private add(file: Omit<DiffFile, 'tooLarge' | 'patch'>, patch: string | null): void {
    if (file.binary) {
      this.files.push({ ...file, tooLarge: false, patch: '' });
      return;
    }
    const bytes = patch === null ? Infinity : Buffer.byteLength(patch);
    const fits = patch !== null && bytes <= DIFF_LIMITS.maxPatchBytes && this.keptBytes + bytes <= DIFF_LIMITS.maxTotalBytes;
    if (fits) this.keptBytes += bytes;
    this.files.push({ ...file, tooLarge: !fits, patch: fits ? patch : '' });
  }
}

/** What the lines before the first hunk say about their file, by its real names. */
function readHeader(text: string): { path: string; oldPath: string | null; status: DiffFileStatus; binary: boolean } {
  const lines = text.split('\n');
  const has = (prefix: string) => lines.some((l) => l.startsWith(prefix));
  const after = (prefix: string): string | null => {
    const line = lines.find((l) => l.startsWith(prefix));
    return line === undefined ? null : readDiffPath(line.slice(prefix.length));
  };
  const named = (): string => {
    for (const [marker, side] of [['+++ ', 'b/'], ['--- ', 'a/']] as const) {
      const path = after(marker);
      if (path?.startsWith(side)) return path.slice(side.length); // else /dev/null
    }
    return after('rename to ') ?? after('copy to ') ?? readDiffGitPath(lines[0]!);
  };
  const renamedFrom = after('rename from ');
  const copiedFrom = after('copy from ');
  const status: DiffFileStatus = has('new file mode ')
    ? 'added'
    : has('deleted file mode ')
      ? 'deleted'
      : renamedFrom !== null
        ? 'renamed'
        : copiedFrom !== null
          ? 'copied'
          : 'modified';
  return { path: named(), oldPath: renamedFrom ?? copiedFrom, status, binary: has('Binary files ') || has('GIT binary patch') };
}

/** Pure form of {@link DiffReader}. */
export function parseUnifiedDiff(diff: string): CommitDiff {
  const reader = new DiffReader();
  reader.push(Buffer.from(diff, 'utf8'));
  return reader.end();
}

/** Fixed, so that a user's git settings (colours, prefixes, algorithms, external tools, …) do not change the output. */
const GIT_ARGS = [
  '--no-replace-objects',
  '-c', 'core.quotePath=false',
  '-c', 'core.attributesFile=/dev/null',
  '-c', 'core.bigFileThreshold=512m',
  '-c', 'diff.suppressBlankEmpty=false',
] as const;
const DIFF_ARGS = [
  '--patch',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--no-relative',
  '--full-index',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--unified=3',
  '--inter-hunk-context=0',
  '--diff-algorithm=myers',
  '--indent-heuristic',
  '--find-renames=50%',
  '-l1000',
  '-O/dev/null',
  '--submodule=short',
  '--ignore-submodules=none',
] as const;

function streamDiff(args: readonly string[], cwd: string, what: string, env: Record<string, string> = {}): Promise<CommitDiff> {
  return new Promise((resolve, reject) => {
    const reader = new DiffReader();
    const child = spawn('git', [...args], { cwd, env: scrubbedEnv({ ...env, GIT_ATTR_NOSYSTEM: '1' }), shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    let failure: Error | null = null;
    const fail = (reason: string) => {
      failure ??= new InvariantError('GIT_DIFF_FAILED', `Cannot read the diff ${what}: ${reason}`);
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => fail(`it takes longer than ${DIFF_TIMEOUT_MS / 1_000} s`), DIFF_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure || reader.done) return;
      try {
        reader.push(chunk);
      } catch (err) {
        failure = err as Error;
      }
      if (failure || reader.done) child.kill('SIGKILL');
    });
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(0, MAX_STDERR_CHARS);
    });
    child.once('error', (err) => {
      if (child.pid !== undefined) return;
      clearTimeout(timer);
      reject(new InvariantError('GIT_DIFF_FAILED', `Cannot read the diff ${what}: ${err.message}`));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (failure === null && !reader.done && code !== 0) fail(stderr.trim() || `git ended with ${signal ?? code}`);
      if (failure !== null) return reject(failure);
      try {
        resolve(reader.end());
      } catch (err) {
        reject(err as Error);
      }
    });
  });
}

/** With an index, git reads a file it thinks is unchanged from the working tree instead of from the commit. */
const NO_INDEX = { GIT_INDEX_FILE: '/nonexistent/assembly-line-no-index' };

let attrSource: Promise<boolean> | null = null;
/** git 2.41 and newer read attributes from a commit instead of the working tree. */
function supportsAttrSource(): Promise<boolean> {
  attrSource ??= execBin('git', ['--attr-source=HEAD', 'version']).then((res) => res.code === 0);
  return attrSource;
}

/** The diff of exactly the commit pair `baseSha..headSha`. Never the working tree, and no merge base is looked up. */
export async function renderCommitDiff(repoPath: string, pair: DiffPair): Promise<CommitDiff> {
  const { baseSha, headSha } = pair;
  const what = `${baseSha.slice(0, 7)}..${headSha.slice(0, 7)}`;
  const found = await Promise.all([revParse(repoPath, baseSha), revParse(repoPath, headSha)]);
  assert(found[0] === baseSha && found[1] === headSha, 'COMMITS_MISSING', `The commits ${what} are no longer in ${repoPath}`);
  const attributes = (await supportsAttrSource()) ? [`--attr-source=${headSha}`] : [];
  return streamDiff([...GIT_ARGS, ...attributes, 'diff-tree', '-r', ...DIFF_ARGS, baseSha, headSha, '--'], repoPath, what, NO_INDEX);
}

/**
 * The diff of `headRef` against `baseBranch` as they are now (three-dot: changes on head since the merge base).
 * Falls back to the working tree's uncommitted changes when the committed range is empty. For display only.
 */
export async function readBranchDiff(repoPath: string, baseBranch: string, headRef: string): Promise<CommitDiff> {
  assertNonEmpty(baseBranch, 'GIT_DIFF_REF', 'baseBranch is required');
  assertNonEmpty(headRef, 'GIT_DIFF_REF', 'headRef is required');
  assert(!baseBranch.startsWith('-') && !headRef.startsWith('-'), 'GIT_DIFF_REF', 'Refs may not start with "-"');
  const none: CommitDiff = { files: [], truncated: false };
  const read = (range: string) => streamDiff([...GIT_ARGS, 'diff', ...DIFF_ARGS, range, '--'], repoPath, range).catch(() => none);
  const committed = await read(`${baseBranch}...${headRef}`);
  return committed.files.length > 0 ? committed : read('HEAD');
}
