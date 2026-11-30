// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/diffs/AnnotatableCodeView.tsx
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type Ref } from 'react';
import type { CodeViewDiffItem, DiffLineAnnotation, SelectedLineRange } from '@pierre/diffs';
import { CodeView, type CodeViewHandle } from '@pierre/diffs/react';
import type { ReviewComment } from '#shared';
import type { TaskDiff } from '../../api.ts';
import { commentDrafts } from '../../pr/data.ts';
import { fileNote } from '../../pr/diff.ts';
import { commentLines, excerptOf, type LinePoint } from '../../pr/patch.ts';
import type { CommentDraft } from '../../shell/commentDrafts.ts';
import { openEditor } from '../pr/editorFocus.ts';
import { useKeptScroll } from '../pr/useKeptScroll.ts';
import { useColorMode } from '../useColorMode.ts';
import { draftEditorKey } from './CommentEditor.tsx';
import { DIFF_METRICS, baseDiffOptions } from './diffOptions.ts';
import { FileHeader } from './FileHeader.tsx';
import { cellBeside, cellOf, findCell, leavePlusToPointer, nextCell, pointOf, prepareCells } from './lineCells.ts';
import { LineThread } from './LineThread.tsx';
import type { ShownFile } from './readDiff.ts';

/** The comments and drafts under one line. */
interface Thread {
  readonly side: 'additions' | 'deletions';
  readonly line: number;
  readonly comments: ReviewComment[];
  readonly drafts: CommentDraft[];
}

interface ThreadRef {
  readonly key: string;
}

export type DiffFilesHandle = CodeViewHandle<ThreadRef, undefined>;

interface Selection {
  readonly id: string;
  readonly range: SelectedLineRange;
}

/** How long a line someone was sent to stays marked. */
const MARK_MS = 2_500;

/** The annotation that says why a file has no lines. */
const NOTE = 'note';

const threadKey = (side: string, line: number) => `${side}:${line}`;

function threadsOf(comments: readonly ReviewComment[], drafts: readonly CommentDraft[]): Map<string, Map<string, Thread>> {
  const files = new Map<string, Map<string, Thread>>();
  const at = (file: string, side: Thread['side'], line: number): Thread => {
    const threads = files.get(file) ?? new Map<string, Thread>();
    files.set(file, threads);
    const thread = threads.get(threadKey(side, line)) ?? { side, line, comments: [], drafts: [] };
    threads.set(threadKey(side, line), thread);
    return thread;
  };
  for (const c of comments) at(c.file, c.side, c.lineEnd).comments.push(c);
  for (const d of drafts) at(d.file, d.side, d.lineEnd).drafts.push(d);
  return files;
}

/** Numbers that only change with what they stand for. */
function useCounters() {
  return useRef({ versions: new Map<string, { of: string; n: number }>(), order: new Map<string, number>() }).current;
}

/** The whole diff, virtualized, with its comments under their lines. Key it by diff. */
export function DiffFiles({
  taskId,
  active,
  diff,
  files,
  comments,
  drafts,
  commentable,
  reloading,
  style,
  wrap,
  collapsed,
  onToggle,
  mark,
  savedScroll,
  onScroll,
  viewerRef,
}: {
  taskId: string;
  /** Its tab is shown. */
  active: boolean;
  diff: TaskDiff;
  files: readonly ShownFile[];
  /** Comments on exactly this diff. */
  comments: readonly ReviewComment[];
  /** Drafts whose lines this diff has. */
  drafts: readonly CommentDraft[];
  commentable: boolean;
  reloading: boolean;
  style: 'unified' | 'split';
  wrap: boolean;
  collapsed: (path: string) => boolean;
  onToggle: (path: string) => void;
  /** A line to mark for a moment; a new object marks again. */
  mark: { file: string; point: LinePoint } | null;
  savedScroll: () => number;
  onScroll: (top: number) => void;
  viewerRef: Ref<DiffFilesHandle>;
}) {
  const mode = useColorMode();
  const [selection, setSelection] = useState<Selection | null>(null);
  /** Where the next Shift-click (or Shift+arrow) range starts. */
  const anchor = useRef<{ file: string; point: LinePoint } | null>(null);
  /** The line number that has the keyboard. The viewer replaces its rows when it redraws a file. */
  const focused = useRef<{ file: string; point: LinePoint } | null>(null);
  const counters = useCounters();
  const byPath = useMemo(() => new Map(files.map((f) => [f.file.path, f])), [files]);
  const threads = useMemo(() => threadsOf(comments, drafts), [comments, drafts]);

  const items: CodeViewDiffItem<ThreadRef>[] = files.map((shown) => {
    const id = shown.file.path;
    const note = fileNote(shown.file) !== null;
    const order = (key: string) => {
      const of = `${id}\n${key}`;
      if (!counters.order.has(of)) counters.order.set(of, counters.order.size);
      return counters.order.get(of)!;
    };
    // In the order they first appeared: the viewer tells them apart by position, and one being typed in must stay.
    const annotations: DiffLineAnnotation<ThreadRef>[] = [...(threads.get(id)?.entries() ?? [])]
      .sort(([a], [b]) => order(a) - order(b))
      .map(([key, t]) => ({ side: t.side, lineNumber: t.line, metadata: { key } }));
    // Line 0 is above a file's first line; a split view has the old side on the left.
    if (note) annotations.push({ side: 'deletions', lineNumber: 0, metadata: { key: NOTE } });
    const isCollapsed = collapsed(id);
    const of = `${isCollapsed} ${annotations.map((a) => a.metadata.key).join(' ')}`;
    const known = counters.versions.get(id);
    const version = known?.of === of ? known.n : (known?.n ?? 0) + 1;
    counters.versions.set(id, { of, n: version });
    return { id, type: 'diff', fileDiff: isCollapsed || note ? shown.folded : shown.lines, annotations, collapsed: isCollapsed, version };
  });

  /** Opens an editor under the last line of a selection (from its anchor to where it ended). */
  function begin(path: string, from: LinePoint, to: LinePoint) {
    const file = byPath.get(path);
    const { baseSha, headSha } = diff;
    const lines = file && commentable ? commentLines(path, file.patch, from, to) : null;
    const excerpt = lines && excerptOf(file!.patch, lines.side, lines.lineStart, lines.lineEnd);
    if (!lines || excerpt === null || baseSha === null || headSha === null) return;
    setSelection(null);
    // The viewer reports a dragged range once more when the pointer is up; a kept one would hold the "+" there.
    queueMicrotask(() => setSelection(null));
    anchor.current = null;
    focused.current = null;
    openEditor(draftEditorKey(commentDrafts.begin({ taskId, baseSha, headSha, ...lines, excerpt })));
  }

  const pointsOf = (range: SelectedLineRange): [LinePoint, LinePoint] => [
    { line: range.start, side: range.side ?? 'additions' },
    { line: range.end, side: range.endSide ?? range.side ?? 'additions' },
  ];

  /** A line number was clicked: it starts a range, or with Shift ends the one started before. */
  function onNumberClick(path: string, point: LinePoint, shift: boolean) {
    const from = anchor.current;
    if (shift && from?.file === path) begin(path, from.point, point);
    else anchor.current = { file: path, point };
  }

  const latest = useRef({ begin, onNumberClick });
  useLayoutEffect(() => {
    latest.current = { begin, onNumberClick };
  });

  const options = useMemo(() => {
    type Context = { item: { id: string } };
    return {
      ...baseDiffOptions(mode, style, wrap),
      itemMetrics: DIFF_METRICS,
      layout: { paddingTop: 0, paddingBottom: 0, gap: 0 },
      stickyHeaders: true,
      enableGutterUtility: commentable,
      enableLineSelection: commentable,
      // Dragged from the "+", or the "+" clicked.
      onGutterUtilityClick: commentable ? (range: SelectedLineRange, ctx: Context) => latest.current.begin(ctx.item.id, ...pointsOf(range)) : undefined,
      onLineNumberClick: commentable
        ? (line: { lineNumber: number; annotationSide?: LinePoint['side']; event: PointerEvent }, ctx: Context) =>
            latest.current.onNumberClick(ctx.item.id, { line: line.lineNumber, side: line.annotationSide ?? 'additions' }, line.event.shiftKey)
        : undefined,
      // Dragged over line numbers.
      onLineSelectionEnd: (range: SelectedLineRange | null, ctx: Context) => {
        if (range && (range.start !== range.end || (range.endSide ?? range.side) !== range.side)) latest.current.begin(ctx.item.id, ...pointsOf(range));
      },
      onPostRender: (node: HTMLElement, _instance: unknown, phase: string, ctx: Context) => {
        if (phase === 'unmount') return;
        prepareCells(node, commentable);
        const at = focused.current;
        const cell = at?.file === ctx.item.id ? findCell(node, at.point) : null;
        if (!cell) return;
        leavePlusToPointer(cell);
        if (document.activeElement === document.body) cell.focus({ preventScroll: true });
      },
    };
  }, [mode, style, wrap, commentable]);

  // The line someone was sent to is marked for a moment.
  useEffect(() => {
    if (!mark) return;
    const { line, side } = mark.point;
    const marked: Selection = { id: mark.file, range: { start: line, end: line, side, endSide: side } };
    setSelection(marked);
    const timer = setTimeout(() => setSelection((cur) => (cur === marked ? null : cur)), MARK_MS);
    return () => clearTimeout(timer);
  }, [mark]);

  const container = useRef<HTMLDivElement>(null);
  useKeptScroll(container, active, savedScroll, onScroll);

  /** The file an event in the viewer belongs to. */
  function fileOf(event: Event): string | null {
    const host = event.composedPath().find((n): n is HTMLElement => n instanceof HTMLElement && n.shadowRoot !== null);
    const path = host?.querySelector<HTMLElement>('[data-file-path]')?.dataset.filePath;
    return path ?? null;
  }

  function onKeyDown(e: KeyboardEvent) {
    const cell = commentable ? cellOf(e.nativeEvent) : null;
    const path = cell && fileOf(e.nativeEvent);
    const point = cell && pointOf(cell);
    if (!cell || !path || !point || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      begin(path, anchor.current?.file === path ? anchor.current.point : point, point);
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const next = nextCell(cell, e.key === 'ArrowDown' ? 1 : -1);
      const to = next && pointOf(next);
      if (!next || !to) return;
      e.preventDefault();
      // Shift keeps the range's start.
      moveTo(path, cell, next, to, e.shiftKey && anchor.current?.file === path ? anchor.current.point : to);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      const next = cellBeside(cell, e.key === 'ArrowLeft' ? 'deletions' : 'additions');
      const to = next && pointOf(next);
      if (!next || !to) return;
      e.preventDefault();
      moveTo(path, cell, next, to, to);
    }
  }

  function moveTo(path: string, cell: HTMLElement, next: HTMLElement, to: LinePoint, from: LinePoint) {
    cell.tabIndex = -1;
    next.tabIndex = 0;
    // Focus that moves within the viewer's shadow root is not announced outside it.
    onCellFocus(path, next, to, from);
    next.focus();
  }

  /** A line number got the keyboard: its "+" is shown, at the end of the range from `from`. */
  function onCellFocus(path: string, cell: HTMLElement, point: LinePoint, from: LinePoint) {
    anchor.current = { file: path, point: from };
    focused.current = { file: path, point };
    setSelection({ id: path, range: { start: from.line, side: from.side, end: point.line, endSide: point.side } });
    requestAnimationFrame(() => leavePlusToPointer(cell));
  }

  function onFocus(e: FocusEvent) {
    const cell = commentable ? cellOf(e.nativeEvent) : null;
    const path = cell && fileOf(e.nativeEvent);
    const point = cell && pointOf(cell);
    if (!cell?.matches(':focus-visible') || !path || !point) return;
    // Put back after a redraw: its range goes on.
    const same = focused.current?.file === path && focused.current.point.line === point.line && focused.current.point.side === point.side;
    if (!same) onCellFocus(path, cell, point, point);
  }

  function onBlur(e: FocusEvent) {
    const cell = cellOf(e.nativeEvent);
    if (!cell?.isConnected || document.activeElement === e.target) return;
    focused.current = null;
    setSelection(null);
  }

  return (
    <div className="h-full min-h-0" onKeyDown={onKeyDown} onFocus={onFocus} onBlur={onBlur}>
      <CodeView<ThreadRef>
        ref={viewerRef}
        className="h-full overflow-y-auto outline-none"
        items={items}
        options={options}
        selectedLines={selection}
        // A single line is no selection yet: its "+" follows the pointer.
        onSelectedLinesChange={(next) => setSelection(next && next.range.start !== next.range.end ? next : null)}
        containerRef={container}
        renderCustomHeader={(item) => {
          const file = byPath.get(item.id);
          return (
            file && (
              <FileHeader
                file={file.file}
                collapsed={item.collapsed === true}
                comments={comments.filter((c) => c.file === item.id).length}
                onToggle={() => onToggle(item.id)}
              />
            )
          );
        }}
        renderAnnotation={(...[annotation, , item]) => {
          if (annotation.metadata.key === NOTE) return <FileNote file={byPath.get(item.id)} />;
          const thread = threads.get(item.id)?.get(annotation.metadata.key);
          return thread && <LineThread comments={thread.comments} drafts={thread.drafts} reloading={reloading} commentable={commentable} />;
        }}
      />
    </div>
  );
}

function FileNote({ file }: { file: ShownFile | undefined }) {
  return (
    <p className="whitespace-normal px-4 py-3 text-xs text-[var(--ink-3)]" style={{ fontFamily: "'Geist Variable', sans-serif" }}>
      {file && fileNote(file.file)}
    </p>
  );
}
