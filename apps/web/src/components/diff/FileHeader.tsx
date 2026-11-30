import { ChevronRight, MessageSquare } from 'lucide-react';
import type { TaskDiffFile } from '../../api.ts';
import { pathLabel } from '../../pr/diff.ts';
import { FileIcon } from '../BrandIcons.tsx';
import { CopyButton } from '../CopyButton.tsx';
import { DiffCounts } from '../pr/DiffCounts.tsx';
import { Badge, cn, focusRing } from '../ui/index.ts';
import { plural } from '../views/common.tsx';
import { HEADER_HEIGHT } from './diffOptions.ts';

const STATUS_LABEL: Record<TaskDiffFile['status'], string | null> = {
  added: 'New',
  deleted: 'Deleted',
  modified: null,
  renamed: 'Renamed',
  copied: 'Copied',
  type_changed: 'Type changed',
};

/** One file's header in the diff. It stays in view while its file is. */
export function FileHeader({
  file,
  collapsed,
  comments,
  onToggle,
}: {
  file: TaskDiffFile;
  collapsed: boolean;
  /** Comments on the shown diff of this file. */
  comments: number;
  onToggle: () => void;
}) {
  const status = STATUS_LABEL[file.status];
  const label = pathLabel(file);
  return (
    <div
      data-file-path={file.path}
      className="flex items-center gap-2 border-y border-[var(--line)] bg-[var(--surface)] pl-2 pr-3 text-xs text-[var(--ink)]"
      style={{ height: HEADER_HEIGHT, fontFamily: "'Geist Variable', sans-serif" }}
    >
      <button
        type="button"
        aria-expanded={!collapsed}
        aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${file.path}`}
        onClick={onToggle}
        className={cn('flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]', focusRing)}
      >
        <ChevronRight aria-hidden className={cn('size-3.5 transition-transform duration-150 motion-reduce:transition-none', !collapsed && 'rotate-90')} />
      </button>
      <FileIcon path={file.path} />
      {/* Cut at its start: the new file's name is at the end. */}
      <span className="min-w-0 truncate text-left font-mono text-[12px] [direction:rtl]" title={label}>
        <bdi>{label}</bdi>
      </span>
      <CopyButton text={file.path} label={`Copy ${file.path}`} />
      {status !== null && <Badge>{status}</Badge>}
      <span className="ml-auto flex shrink-0 items-center gap-3">
        {comments > 0 && (
          <span className="inline-flex items-center gap-1 tabular-nums text-[var(--ink-2)]" title={plural(comments, 'comment')}>
            <MessageSquare aria-hidden className="size-3.5" />
            <span className="sr-only">{plural(comments, 'comment')}</span>
            <span aria-hidden>{comments}</span>
          </span>
        )}
        {file.additions + file.deletions > 0 && <DiffCounts additions={file.additions} deletions={file.deletions} className="text-[11px]" />}
      </span>
    </div>
  );
}
