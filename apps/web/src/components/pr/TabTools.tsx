import { ArrowDownNarrowWide, ArrowUpNarrowWide, Columns2, ListTree, Rows2, WrapText } from 'lucide-react';
import type { Task } from '#shared';
import { checksStatus } from '../../pr/checks.ts';
import { diffStyle, diffWrap, timelineOrder, usePref } from '../../pr/prefs.ts';
import { SPLIT_MIN_WIDTH } from '../../pr/diff.ts';
import { Button, Tooltip, cn } from '../ui/index.ts';
import { plural } from '../views/common.tsx';
import { CHECK_STATE } from './checkIcons.tsx';

// What each tab offers at the right of the tab bar.

export function ChecksStatus({ task }: { task: Task }) {
  const status = checksStatus(task);
  if (!status) return <span>No checks yet</span>;
  const meta = CHECK_STATE[status.state];
  return (
    <span className="inline-flex items-center gap-1.5 text-[var(--ink-2)]">
      <meta.Icon aria-hidden className="size-3.5 shrink-0" style={{ color: meta.color }} />
      {status.label}
    </span>
  );
}

export function TimelineOrderToggle() {
  const newest = usePref(timelineOrder) === 'newest';
  return (
    <Button variant="ghost" size="sm" onClick={() => timelineOrder.set(newest ? 'oldest' : 'newest')}>
      {newest ? <ArrowDownNarrowWide /> : <ArrowUpNarrowWide />}
      {newest ? 'Newest first' : 'Oldest first'}
    </Button>
  );
}

/** `width` is the diff's; null until it is on screen. `tree` is absent where the diff has no files. */
export function CodeTools({ files, width, treeOpen, onToggleTree }: { files: number | null; width: number | null; treeOpen: boolean; onToggleTree: () => void }) {
  const style = usePref(diffStyle);
  const wrap = usePref(diffWrap) === 'on';
  const tooNarrow = width !== null && width < SPLIT_MIN_WIDTH;
  const split = style === 'split' && !tooNarrow;
  return (
    <>
      {files !== null && <span className="mr-1 whitespace-nowrap">{plural(files, 'file')}</span>}
      <Tooltip label={treeOpen ? 'Hide files' : 'Show files'}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={treeOpen ? 'Hide files' : 'Show files'}
          aria-pressed={treeOpen}
          className={cn(treeOpen && 'bg-[var(--sel-bg)] text-[var(--ink)]')}
          onClick={onToggleTree}
        >
          <ListTree />
        </Button>
      </Tooltip>
      <Tooltip label={tooNarrow ? `Split needs ${SPLIT_MIN_WIDTH}px` : split ? 'Unified view' : 'Split view'}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Split view"
          aria-pressed={split}
          aria-disabled={tooNarrow || undefined}
          className={cn(split && 'bg-[var(--sel-bg)] text-[var(--ink)]', tooNarrow && 'cursor-default opacity-45')}
          onClick={() => !tooNarrow && diffStyle.set(split ? 'unified' : 'split')}
        >
          {split ? <Rows2 /> : <Columns2 />}
        </Button>
      </Tooltip>
      <Tooltip label={wrap ? 'Don’t wrap lines' : 'Wrap lines'}>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Wrap lines"
          aria-pressed={wrap}
          className={cn(wrap && 'bg-[var(--sel-bg)] text-[var(--ink)]')}
          onClick={() => diffWrap.set(wrap ? 'off' : 'on')}
        >
          <WrapText />
        </Button>
      </Tooltip>
    </>
  );
}

