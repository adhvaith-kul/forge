import { processFile, type FileDiffMetadata } from '@pierre/diffs';
import type { TaskDiff, TaskDiffFile } from '../../api.ts';
import { fileNote } from '../../pr/diff.ts';
import { parseFilePatch, type ParsedPatch } from '../../pr/patch.ts';

/** One file of the shown diff. Its patch is read when its lines are first needed: a diff can be many megabytes. */
export interface ShownFile {
  readonly file: TaskDiffFile;
  readonly patch: ParsedPatch;
  /** The file as the viewer reads it. */
  readonly lines: FileDiffMetadata;
  /** The same without any lines, for while they are folded away or there are none. */
  readonly folded: FileDiffMetadata;
}

const TYPE: Record<TaskDiffFile['status'], FileDiffMetadata['type']> = {
  added: 'new',
  deleted: 'deleted',
  modified: 'change',
  renamed: 'rename-changed',
  copied: 'rename-changed',
  type_changed: 'change',
};

function noLines(path: string, cacheKey: string): FileDiffMetadata {
  return {
    name: path,
    type: 'change',
    hunks: [],
    splitLineCount: 0,
    unifiedLineCount: 0,
    isPartial: true,
    deletionLines: [],
    additionLines: [],
    deletionCharacterCount: 0,
    additionCharacterCount: 0,
    cacheKey,
  };
}

/**
 * A patch as the viewer reads it: the patch's own lines, in its own order. What the file is called and what happened
 * to it is the server's reading; the patch may spell a path quoted, and a changed file type is two changes in it.
 */
export function readPatch(file: Pick<TaskDiffFile, 'path' | 'status'>, patch: string, cacheKey: string): FileDiffMetadata {
  const read = processFile(patch, { isGitDiff: true, disableLineMatching: true, cacheKey });
  if (!read) return noLines(file.path, cacheKey);
  read.name = file.path;
  read.type = TYPE[file.status];
  return read;
}

function shownFile(file: TaskDiffFile, cacheKey: string): ShownFile {
  let patch: ParsedPatch | null = null;
  let lines: FileDiffMetadata | null = null;
  const folded = noLines(file.path, `${cacheKey} folded`);
  return {
    file,
    folded,
    get patch() {
      return (patch ??= parseFilePatch(file.patch));
    },
    get lines() {
      return (lines ??= fileNote(file) === null ? readPatch(file, file.patch, cacheKey) : folded);
    },
  };
}

/** Names a diff by its commits; a working tree's by this reading of it. Another one starts the viewer over. */
const ids = new WeakMap<TaskDiff, string>();
let named = 0;
export function diffId(diff: TaskDiff): string {
  if (diff.commentable) return `${diff.baseSha}..${diff.headSha}`;
  let id = ids.get(diff);
  if (id === undefined) {
    named += 1;
    id = `working tree ${named}`;
    ids.set(diff, id);
  }
  return id;
}

export function readDiff(diff: TaskDiff): ShownFile[] {
  const id = diffId(diff);
  return diff.files.map((file) => shownFile(file, `${id} ${file.path}`));
}
