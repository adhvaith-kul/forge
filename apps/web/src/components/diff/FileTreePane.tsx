// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/diffs/DiffFileTree.tsx
import { useEffect, useLayoutEffect, useMemo, useRef, type CSSProperties } from 'react';
import { FileTree, useFileTree } from '@pierre/trees/react';
import type { TaskDiffFile } from '../../api.ts';
import { treePaths } from '../../pr/fileTree.ts';
import { useColorMode } from '../useColorMode.ts';
import type { ShownFile } from './readDiff.ts';

const TREE_CSS = `
  :host {
    --trees-bg-override: transparent;
    --trees-selected-bg-override: var(--sel-bg);
    --trees-hover-bg-override: var(--surface-hover);
    --trees-border-color-override: var(--line);
    --trees-font-family-override: 'Geist Variable', sans-serif;
    --trees-font-size-override: 12px;
    --trees-focus-ring-color-override: var(--focus);
    --trees-status-added-override: var(--approved);
    --trees-status-modified-override: var(--ink-2);
    --trees-status-renamed-override: var(--merged);
    --trees-status-deleted-override: var(--danger);
  }
  button[data-type='item'], button[data-type='item']::before { border-radius: 6px; }
`;

/** What the tree marks a file with. */
const TREE_STATUS = {
  added: 'added',
  deleted: 'deleted',
  modified: 'modified',
  renamed: 'renamed',
  copied: 'added',
  type_changed: 'modified',
} as const satisfies Record<TaskDiffFile['status'], string>;

/** The changed files as a tree; picking one goes to it. */
export function FileTreePane({ files, onPick }: { files: readonly ShownFile[]; onPick: (path: string) => void }) {
  const mode = useColorMode();
  const tree = useMemo(() => treePaths(files.map((f) => f.file.path)), [files]);
  const status = useMemo(() => files.map((f) => ({ path: tree.toTree(f.file.path), status: TREE_STATUS[f.file.status] })), [files, tree]);
  const latest = useRef({ tree, onPick });
  useLayoutEffect(() => {
    latest.current = { tree, onPick };
  });
  /** A click on the selected file goes there again: the tree only reports changes. */
  const picked = useRef<string | null>(null);

  const { model } = useFileTree({
    paths: [...tree.paths],
    density: 'compact',
    flattenEmptyDirectories: true,
    initialExpansion: 'open',
    search: false,
    gitStatus: status,
    unsafeCSS: TREE_CSS,
    onSelectionChange: (paths) => {
      const last = paths.at(-1);
      picked.current = last === undefined ? null : latest.current.tree.fromTree(last);
      if (picked.current !== null) latest.current.onPick(picked.current);
    },
  });

  const shown = useRef(tree);
  useEffect(() => {
    if (shown.current !== tree) {
      shown.current = tree;
      model.resetPaths(tree.paths);
    }
    model.setGitStatus(status);
  }, [model, tree, status]);

  return (
    <nav aria-label="Changed files" className="h-full min-h-0 p-1.5">
      <FileTree
        model={model}
        className="block h-full"
        style={{ colorScheme: mode, '--trees-fg-override': 'var(--ink)', '--trees-fg-muted-override': 'var(--ink-3)' } as CSSProperties}
        onClick={(e) => {
          const row = e.nativeEvent.composedPath().find((n): n is HTMLElement => n instanceof HTMLElement && n.matches("button[data-type='item']"));
          if (row && row.getAttribute('aria-selected') === 'true' && picked.current !== null) onPick(picked.current);
        }}
      />
    </nav>
  );
}
