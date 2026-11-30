// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/diffs/diffFileTree.logic.ts

/** Every directory of `paths`, with a trailing "/". */
export function directoriesOf(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    const segments = path.split('/');
    for (let i = 1; i < segments.length; i++) out.add(`${segments.slice(0, i).join('/')}/`);
  }
  return [...out];
}

interface TreePaths {
  /** The paths as the tree knows them, in the diff's order. */
  readonly paths: readonly string[];
  toTree: (path: string) => string;
  fromTree: (treePath: string) => string | null;
}

/**
 * The tree cannot hold a file and a directory of the same path (a file replaced by a directory is a diff like that).
 * Only such a file gets an invisible suffix in the tree; everywhere else paths stay as they are.
 */
export function treePaths(paths: readonly string[]): TreePaths {
  const directories = new Set(directoriesOf(paths));
  const taken = new Set(paths);
  const toTree = new Map<string, string>();
  for (const path of paths) {
    let treePath = path;
    if (directories.has(`${path}/`)) {
      do treePath += '​';
      while (taken.has(treePath));
    }
    taken.add(treePath);
    toTree.set(path, treePath);
  }
  const fromTree = new Map([...toTree].map(([path, treePath]) => [treePath, path]));
  return {
    paths: [...toTree.values()],
    toTree: (path) => toTree.get(path) ?? path,
    fromTree: (treePath) => fromTree.get(treePath) ?? null,
  };
}
