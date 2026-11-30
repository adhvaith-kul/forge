import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { FileDiff, MessageSquare, RotateCw } from 'lucide-react';
import type { ReviewComment, Task } from '#shared';
import type { TaskDiff } from '../../api.ts';
import { commentPlace, placeDrafts } from '../../pr/comments.ts';
import { diffs, reloadDiff, taskPages, useCommentDrafts, useFolds } from '../../pr/data.ts';
import { SPLIT_MIN_WIDTH, canComment, startsCollapsed } from '../../pr/diff.ts';
import { hasLine, parseFilePatch, type LinePoint } from '../../pr/patch.ts';
import { diffStyle, diffWrap, usePref } from '../../pr/prefs.ts';
import type { Loaded } from '../../shell/keyedLoads.ts';
import type { PrTarget, TaskPage } from '../../shell/taskPages.ts';
import { Button, EmptyState, Sheet, cn, focusRing } from '../ui/index.ts';
import { plural } from '../views/common.tsx';
import { DiffFiles, type DiffFile, type DiffFilesHandle } from './DiffFiles.tsx';
import { DiffWorkers } from './DiffWorkers.tsx';
import { FileTreePane } from './FileTreePane.tsx';
import { readPatch } from './diffOptions.ts';
import { UnplacedDrafts } from './UnplacedDrafts.tsx';

/** Names a diff by its commits; a working tree's by this reading of it. Another one starts the viewer over. */
const diffIds = new WeakMap<TaskDiff, string>();
let named = 0;
function diffId(diff: TaskDiff): string {
  if (diff.commentable) return `${diff.baseSha}..${diff.headSha}`;
  let id = diffIds.get(diff);
  if (id === undefined) {
    named += 1;
    id = `working tree ${named}`;
    diffIds.set(diff, id);
  }
  return id;
}

/** Reads every file of a diff once. */
function readDiff(diff: TaskDiff): DiffFile[] {
  const id = diffId(diff);
  return diff.files.flatMap((file) => {
    const meta = readPatch(file.path, file.patch, `${id} ${file.path}`);
    return meta ? [{ file, patch: parseFilePatch(file.patch), meta }] : [];
  });
}

const NO_COMMENTS: readonly ReviewComment[] = [];
const fileFold = (path: string) => `file:${path}`;

/** The task's diff with its file tree and line comments. Not drawn again for every event of a run. */
export default memo(CodeTab);

function CodeTab({
  task,
  pageKey,
  page,
  active,
  diff,
  comments,
  tree,
  onCloseTree,
  onWidth,
  onGoTo,
}: {
  task: Task;
  pageKey: string;
  page: TaskPage;
  active: boolean;
  diff: Loaded<TaskDiff> & { stale: boolean };
  comments: readonly ReviewComment[] | null;
  tree: 'inline' | 'sheet' | 'none';
  onCloseTree: () => void;
  onWidth: (width: number) => void;
  onGoTo: (to: PrTarget) => void;
}) {
  if (diff.value === null) {
    return diff.error === null ? (
      <p className="px-6 py-5 text-xs text-[var(--ink-3)]">Loading the diff…</p>
    ) : (
      <EmptyState icon={<FileDiff />} title="Diff unavailable" action={<Button onClick={() => void diffs.load(task.id)}>Retry</Button>}>
        {diff.error}
      </EmptyState>
    );
  }
  return (
    <DiffWorkers>
      <CodeDiff
        key={task.id}
        {...{ task, pageKey, page, active, tree, onCloseTree, onWidth, onGoTo }}
        diff={diff.value}
        loading={diff.loading}
        stale={diff.stale}
        error={diff.error}
        comments={comments ?? NO_COMMENTS}
      />
    </DiffWorkers>
  );
}

function CodeDiff({
  task,
  pageKey,
  page,
  active,
  diff,
  loading,
  stale,
  error,
  comments,
  tree,
  onCloseTree,
  onWidth,
  onGoTo,
}: {
  task: Task;
  pageKey: string;
  page: TaskPage;
  active: boolean;
  diff: TaskDiff;
  loading: boolean;
  stale: boolean;
  error: string | null;
  comments: readonly ReviewComment[];
  tree: 'inline' | 'sheet' | 'none';
  onCloseTree: () => void;
  onWidth: (width: number) => void;
  onGoTo: (to: PrTarget) => void;
}) {
  const style = usePref(diffStyle);
  const wrap = usePref(diffWrap) === 'on';
  const drafts = useCommentDrafts(task.id);
  const files = useMemo(() => readDiff(diff), [diff]);
  const byPath = useMemo(() => new Map(files.map((f) => [f.file.path, f])), [files]);
  const patches = useMemo(() => new Map(files.map((f) => [f.file.path, f.patch])), [files]);
  const { placed, unplaced } = useMemo(() => placeDrafts(drafts, patches), [drafts, patches]);
  const current = useMemo(() => comments.filter((c) => commentPlace(c, diff) === 'current'), [comments, diff]);
  const outdated = comments.length - current.length;
  /** Nothing typed into these, and their lines are gone. */
  const lost = unplaced.filter((d) => d.saving || d.body.trim() !== '');

  const folds = useFolds(pageKey);
  const [mark, setMark] = useState<{ file: string; point: LinePoint } | null>(null);
  const [missing, setMissing] = useState<string | null>(null);
  const viewer = useRef<DiffFilesHandle>(null);
  const collapsed = (path: string) => {
    const file = byPath.get(path);
    if (file === undefined || file.patch.hunks.length === 0) return true;
    const open = folds.get(fileFold(path));
    return open === undefined ? startsCollapsed(file.file) : !open;
  };

  const frameRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    const measure = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth); // a hidden tab has none
    };
    measure();
    const sizes = new ResizeObserver(measure);
    sizes.observe(el);
    return () => sizes.disconnect();
  }, []);
  useEffect(() => {
    if (width !== null) onWidth(width);
  }, [width, onWidth]);

  function showFile(path: string, line: LinePoint | null) {
    taskPages.setFold(pageKey, fileFold(path), true);
    const patch = patches.get(path);
    const known = line !== null && patch !== undefined && hasLine(patch, line.side, line.line);
    // The file is expanded first; the viewer then knows where its lines are.
    requestAnimationFrame(() => {
      if (known) viewer.current?.scrollTo({ type: 'line', id: path, lineNumber: line.line, side: line.side, align: 'center', behavior: 'instant' });
      else viewer.current?.scrollTo({ type: 'item', id: path, align: 'start', behavior: 'instant' });
    });
    setMark(known ? { file: path, point: line } : null);
  }

  const target = page.target;
  useEffect(() => {
    if (!active || !target || target.to.tab !== 'code') return;
    const { file, line, side } = target.to;
    if (patches.has(file)) {
      setMissing(null);
      showFile(file, line === null ? null : { line, side });
    } else setMissing(file);
    taskPages.arrived(pageKey, target);
  }, [active, target]); // eslint-disable-line react-hooks/exhaustive-deps

  const treePane = (
    <FileTreePane
      files={files}
      onPick={(path) => {
        setMissing(null);
        showFile(path, null);
        if (tree === 'sheet') onCloseTree();
      }}
    />
  );

  return (
    <div className="flex h-full min-h-0">
      {tree === 'inline' && files.length > 0 && <div className="w-60 shrink-0 border-r border-[var(--line)]">{treePane}</div>}
      <Sheet open={tree === 'sheet' && active} onOpenChange={(open) => !open && onCloseTree()} side="left" label="Changed files" className="max-w-72">
        {treePane}
      </Sheet>
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {(stale || error !== null) && (
          <Bar
            action={
              <Button size="sm" disabled={loading} onClick={() => void reloadDiff(task.id)}>
                <RotateCw />
                Reload
              </Button>
            }
          >
            {error !== null ? `Couldn’t load the diff: ${error}` : 'This diff changed since you opened it'}
          </Bar>
        )}
        {missing !== null && (
          <Bar action={<Button variant="ghost" size="sm" onClick={() => setMissing(null)}>Dismiss</Button>}>
            <span className="font-mono">{missing}</span> is not changed in this branch
          </Bar>
        )}
        {outdated > 0 && (
          <button
            type="button"
            onClick={() => onGoTo({ tab: 'summary', section: 'comments' })}
            className={cn('flex h-9 shrink-0 items-center gap-2 border-b border-[var(--line)] px-4 text-left text-xs text-[var(--ink-2)] hover:bg-[var(--surface-hover)]', focusRing)}
          >
            <MessageSquare aria-hidden className="size-3.5 text-[var(--ink-3)]" />
            {plural(outdated, 'outdated comment')}
          </button>
        )}
        {lost.length > 0 && <UnplacedDrafts taskId={task.id} drafts={lost} />}
        <div ref={frameRef} className="min-h-0 flex-1">
          {files.length === 0 ? (
            <EmptyState icon={<FileDiff />} title="No changes">
              This branch has no file changes against its base yet.
            </EmptyState>
          ) : (
            width !== null && (
              <DiffFiles
                key={diffId(diff)}
                taskId={task.id}
                active={active}
                diff={diff}
                files={files}
                comments={current}
                drafts={placed}
                commentable={canComment(task, diff)}
                reloading={loading}
                style={style === 'split' && width >= SPLIT_MIN_WIDTH ? 'split' : 'unified'}
                wrap={wrap}
                collapsed={collapsed}
                onToggle={(path) => taskPages.setFold(pageKey, fileFold(path), collapsed(path))}
                mark={mark}
                // On its way to a line: that is where it goes.
                savedScroll={() => (target?.to.tab === 'code' ? 0 : taskPages.scrollOf(pageKey, 'code'))}
                onScroll={(top) => taskPages.keepScroll(pageKey, 'code', top)}
                viewerRef={viewer}
              />
            )
          )}
        </div>
      </div>
    </div>
  );
}

function Bar({ action, children }: { action: ReactNode; children: ReactNode }) {
  return (
    <div role="status" className="flex min-h-9 shrink-0 items-center gap-3 border-b border-[var(--line)] bg-[var(--draft-bg)] px-4 py-1 text-xs text-[var(--draft)]">
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{children}</span>
      {action}
    </div>
  );
}
