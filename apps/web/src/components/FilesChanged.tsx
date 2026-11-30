import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, FileDiff } from 'lucide-react';
import type { TaskDiff, TaskDiffFile } from '../api.ts';
import { FileIcon } from './BrandIcons.tsx';
import { EmptyState, cn, focusRing } from './ui/index.ts';

type DiffLine =
  | { type: 'hunk'; text: string }
  | { type: 'add' | 'del' | 'ctx'; text: string; oldNo: number | null; newNo: number | null }
  | { type: 'meta'; text: string };

const HUNK_RE = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
/** Git header lines that come before the first hunk. */
const HEADER_PREFIXES = ['diff --git', 'index ', '--- ', '+++ ', 'new file mode', 'deleted file mode', 'similarity index', 'rename from', 'rename to', 'old mode', 'new mode', 'Binary files'];

/** Parse a unified patch into display rows with old/new line numbers. */
export function parsePatch(patch: string): DiffLine[] {
  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;
  const lines = patch.split('\n');
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const hunk = HUNK_RE.exec(line);
    if (hunk) {
      oldNo = Number(hunk[1]);
      newNo = Number(hunk[2]);
      inHunk = true;
      out.push({ type: 'hunk', text: line });
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('Binary files')) out.push({ type: 'meta', text: line });
      else if (!HEADER_PREFIXES.some((p) => line.startsWith(p)) && line.trim() !== '') out.push({ type: 'meta', text: line });
      continue;
    }
    if (line.startsWith('\\')) {
      out.push({ type: 'meta', text: line });
    } else if (line.startsWith('+')) {
      out.push({ type: 'add', text: line.slice(1), oldNo: null, newNo: newNo++ });
    } else if (line.startsWith('-')) {
      out.push({ type: 'del', text: line.slice(1), oldNo: oldNo++, newNo: null });
    } else {
      out.push({ type: 'ctx', text: line.slice(1), oldNo: oldNo++, newNo: newNo++ });
    }
  }
  return out;
}

const LARGE_FILE_LINES = 500;
const FULL_SHA = /^[0-9a-f]{40}$/;

/** A full 40-char commit SHA is shown as its 7-char short form; branch names are shown as given. */
function shortRef(ref: string): string {
  return FULL_SHA.test(ref) ? ref.slice(0, 7) : ref;
}

/** GitHub-style five-block diff stat. */
export function DiffStatBar({ additions, deletions }: { additions: number; deletions: number }) {
  const total = additions + deletions;
  const green = total === 0 ? 0 : Math.round((additions / total) * 5);
  const red = total === 0 ? 0 : Math.min(5 - green, Math.round((deletions / total) * 5));
  return (
    <span aria-hidden className="inline-flex gap-px">
      {Array.from({ length: 5 }, (_, i) => (
        <span
          key={i}
          className="size-2 rounded-[2px]"
          style={{
            background: i < green ? 'var(--approved)' : i < green + red ? 'var(--danger)' : 'var(--line-strong)',
          }}
        />
      ))}
    </span>
  );
}

export function DiffCounts({ additions, deletions, className }: { additions: number; deletions: number; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 font-mono text-[12px] tabular-nums', className)}>
      <span className="text-[var(--approved)]">+{additions}</span>
      <span className="text-[var(--danger)]">−{deletions}</span>
    </span>
  );
}

export function FilesChanged({
  diff,
  loading,
  error,
  focusPath,
  onFocusHandled,
}: {
  diff: TaskDiff | null;
  loading: boolean;
  error: string | null;
  focusPath: string | null;
  onFocusHandled: () => void;
}) {
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const fileRefs = useRef(new Map<string, HTMLDivElement>());

  useEffect(() => {
    if (!diff) return;
    const next: Record<string, boolean> = {};
    for (const f of diff.files) next[f.path] = f.patch.split('\n').length > LARGE_FILE_LINES;
    setCollapsed(next);
  }, [diff]);

  useEffect(() => {
    if (!focusPath || !diff) return;
    setCollapsed((c) => ({ ...c, [focusPath]: false }));
    requestAnimationFrame(() => {
      fileRefs.current.get(focusPath)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
      onFocusHandled();
    });
  }, [focusPath, diff, onFocusHandled]);

  if (loading && !diff) {
    return <div className="px-6 py-10 text-center text-xs text-[var(--ink-3)]">Loading diff…</div>;
  }
  if (error) {
    return (
      <EmptyState icon={<FileDiff />} title="Diff unavailable">
        {error}
      </EmptyState>
    );
  }
  if (!diff || diff.files.length === 0) {
    return (
      <EmptyState icon={<FileDiff />} title="No changes">
        This branch has no file changes against its base yet.
      </EmptyState>
    );
  }

  return (
    <div className="space-y-4 px-6 py-5">
      {/* Summary list */}
      <div className="overflow-hidden rounded-lg border border-[var(--line)]">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--surface)] px-3 py-2 text-xs">
          <span className="text-[var(--ink-2)]">
            <span className="font-medium text-[var(--ink)]">{diff.files.length}</span> file{diff.files.length === 1 ? '' : 's'} changed
            <span className="ml-2 font-mono text-[11px] text-[var(--ink-3)]">
              {shortRef(diff.baseRef)}…{diff.headRef ? shortRef(diff.headRef) : 'HEAD'}
            </span>
          </span>
          <span className="flex items-center gap-2">
            <DiffCounts additions={diff.totalAdditions} deletions={diff.totalDeletions} />
            <DiffStatBar additions={diff.totalAdditions} deletions={diff.totalDeletions} />
          </span>
        </div>
        <ul className="divide-y divide-[var(--line)]">
          {diff.files.map((f) => (
            <li key={f.path}>
              <button
                type="button"
                onClick={() => {
                  setCollapsed((c) => ({ ...c, [f.path]: false }));
                  fileRefs.current.get(f.path)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
                }}
                className={cn(
                  'flex w-full items-center justify-between gap-3 px-3 py-1.5 text-left text-xs hover:bg-[var(--surface-hover)]',
                  focusRing,
                )}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <FileIcon path={f.path} />
                  <span className="truncate font-mono text-[12px] text-[var(--ink)]">{f.path}</span>
                </span>
                <DiffCounts additions={f.additions} deletions={f.deletions} className="shrink-0 text-[11px]" />
              </button>
            </li>
          ))}
        </ul>
      </div>

      {diff.files.map((f) => (
        <FileDiffBlock
          key={f.path}
          file={f}
          collapsed={collapsed[f.path] ?? false}
          onToggle={() => setCollapsed((c) => ({ ...c, [f.path]: !c[f.path] }))}
          refCallback={(el) => {
            if (el) fileRefs.current.set(f.path, el);
            else fileRefs.current.delete(f.path);
          }}
        />
      ))}
    </div>
  );
}

const ROW_BG: Record<DiffLine['type'], string> = {
  add: 'bg-[var(--diff-add-bg)]',
  del: 'bg-[var(--diff-del-bg)]',
  hunk: 'bg-[var(--diff-hunk-bg)]',
  ctx: '',
  meta: '',
};

const GUTTER_BG: Record<DiffLine['type'], string> = {
  add: 'bg-[var(--diff-add-gutter)]',
  del: 'bg-[var(--diff-del-gutter)]',
  hunk: 'bg-[var(--diff-hunk-bg)]',
  ctx: '',
  meta: '',
};

function FileDiffBlock({
  file,
  collapsed,
  onToggle,
  refCallback,
}: {
  file: TaskDiffFile;
  collapsed: boolean;
  onToggle: () => void;
  refCallback: (el: HTMLDivElement | null) => void;
}) {
  const rows = collapsed ? [] : parsePatch(file.patch);
  return (
    <div ref={refCallback} className="scroll-mt-4 overflow-clip rounded-lg border border-[var(--line)]">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={!collapsed}
        className={cn(
          'sticky top-0 z-[1] flex w-full items-center justify-between gap-3 border-b border-[var(--line)] bg-[var(--surface)] px-3 py-2 text-left',
          collapsed && 'border-b-0',
          focusRing,
        )}
      >
        <span className="flex min-w-0 items-center gap-2">
          {collapsed ? (
            <ChevronRight className="size-3.5 shrink-0 text-[var(--ink-3)]" />
          ) : (
            <ChevronDown className="size-3.5 shrink-0 text-[var(--ink-3)]" />
          )}
          <FileIcon path={file.path} />
          <span className="truncate font-mono text-[12px] font-medium text-[var(--ink)]">{file.path}</span>
        </span>
        <span className="flex shrink-0 items-center gap-2">
          <DiffCounts additions={file.additions} deletions={file.deletions} className="text-[11px]" />
          <DiffStatBar additions={file.additions} deletions={file.deletions} />
        </span>
      </button>
      {!collapsed && (
        <div className="overflow-x-auto bg-[var(--canvas)]">
          <table className="w-full border-collapse font-mono text-[12px] leading-[20px]">
            <tbody>
              {rows.map((row, i) => {
                if (row.type === 'hunk' || row.type === 'meta') {
                  return (
                    <tr key={i} className={ROW_BG[row.type]}>
                      <td colSpan={3} className="whitespace-pre px-3 py-0.5 text-[var(--ink-3)]">
                        {row.text}
                      </td>
                    </tr>
                  );
                }
                const sign = row.type === 'add' ? '+' : row.type === 'del' ? '-' : ' ';
                return (
                  <tr key={i} className={ROW_BG[row.type]}>
                    <td className={cn('w-[1%] select-none whitespace-nowrap px-2 text-right text-[var(--ink-3)] opacity-80', GUTTER_BG[row.type])}>
                      {row.oldNo ?? ''}
                    </td>
                    <td className={cn('w-[1%] select-none whitespace-nowrap px-2 text-right text-[var(--ink-3)] opacity-80', GUTTER_BG[row.type])}>
                      {row.newNo ?? ''}
                    </td>
                    <td className="whitespace-pre pr-4 text-[var(--ink)]">
                      <span
                        aria-hidden
                        className={cn(
                          'inline-block w-5 select-none text-center',
                          row.type === 'add' ? 'text-[var(--approved)]' : row.type === 'del' ? 'text-[var(--danger)]' : 'text-transparent',
                        )}
                      >
                        {sign}
                      </span>
                      {row.text}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
