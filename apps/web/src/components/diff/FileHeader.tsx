import { ChevronRight, MessageSquare } from 'lucide-react';
import type { TaskDiffFile } from '../../api.ts';
import { fileChange, isBinary, renamedFrom, type ParsedPatch } from '../../pr/patch.ts';
import { FileIcon } from '../BrandIcons.tsx';
import { CopyButton } from '../CopyButton.tsx';
import { DiffCounts } from '../pr/DiffCounts.tsx';
import { Badge, cn, focusRing } from '../ui/index.ts';
import { plural } from '../views/common.tsx';
import { HEADER_HEIGHT } from './diffOptions.ts';

const CHANGE_LABEL = { added: 'New', deleted: 'Deleted', renamed: 'Renamed', modified: null } as const;

/** One file's header in the diff. It stays in view while its file is. */
export function FileHeader({
  file,
  patch,
  collapsed,
  comments,
  onToggle,
}: {
  file: TaskDiffFile;
  patch: ParsedPatch;
  collapsed: boolean;
  /** Comments on the shown diff of this file. */
  comments: number;
  onToggle: () => void;
}) {
  const change = CHANGE_LABEL[fileChange(patch)];
  const from = renamedFrom(patch);
  return (
    <div
      data-file-path={file.path}
      className="flex items-center gap-2 border-y border-[var(--line)] bg-[var(--surface)] pl-2 pr-3 text-xs text-[var(--ink)]"
      style={{ height: HEADER_HEIGHT, fontFamily: "'Geist Variable', sans-serif" }}
    >
      {patch.hunks.length > 0 ? (
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${file.path}`}
          onClick={onToggle}
          className={cn('flex size-6 shrink-0 items-center justify-center rounded-md text-[var(--ink-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]', focusRing)}
        >
          <ChevronRight aria-hidden className={cn('size-3.5 transition-transform duration-150 motion-reduce:transition-none', !collapsed && 'rotate-90')} />
        </button>
      ) : (
        <span className="size-6 shrink-0" />
      )}
      <FileIcon path={file.path} />
      <span className="min-w-0 truncate text-left font-mono text-[12px] [direction:rtl]" title={from === null ? file.path : `${from} → ${file.path}`}>
        <bdi>{file.path}</bdi>
      </span>
      <CopyButton text={file.path} label={`Copy ${file.path}`} />
      {change !== null && <Badge>{change}</Badge>}
      {isBinary(patch) && <Badge>Binary</Badge>}
      <span className="ml-auto flex shrink-0 items-center gap-3">
        {comments > 0 && (
          <span className="inline-flex items-center gap-1 tabular-nums text-[var(--ink-2)]" title={plural(comments, 'comment')}>
            <MessageSquare aria-hidden className="size-3.5" />
            <span className="sr-only">{plural(comments, 'comment')}</span>
            <span aria-hidden>{comments}</span>
          </span>
        )}
        <DiffCounts additions={file.additions} deletions={file.deletions} className="text-[11px]" />
      </span>
    </div>
  );
}
