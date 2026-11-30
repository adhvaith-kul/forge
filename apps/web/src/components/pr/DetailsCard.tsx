// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/chat/ThreadDetailsPanel.tsx
import { useEffect, useState, type ReactNode } from 'react';
import { AppWindow, ChevronDown, ChevronRight, Code2, ExternalLink, FileDiff, Folder, GitBranch, GitCommitHorizontal, GitPullRequest, Grid3x3, PanelTop, Trash2 } from 'lucide-react';
import type { ContextSnapshot, EditorInfo, Project, ReviewVerdict, Task } from '#shared';
import { api, type TaskDiff } from '../../api.ts';
import { REVIEW_WORD } from '../../pr/checks.ts';
import { shortSha } from '../../pr/diff.ts';
import { EDITORS, actionKey, editors as editorLoads, requests, useLoaded, useRequest } from '../../pr/data.ts';
import { lastEditor, usePref } from '../../pr/prefs.ts';
import { fillColor } from '../../shell/contextFill.ts';
import { FAMILY_LABEL, FamilyIcon, PROVIDER_FAMILY, formatSessionRole } from '../BrandIcons.tsx';
import { CopyButton } from '../CopyButton.tsx';
import { Button, Menu, MenuItem, MenuPopup, MenuTrigger, Popover, PopoverPopup, PopoverTrigger, Tooltip, buttonClass, cn, focusRing } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';
import { DiffCounts } from './DiffCounts.tsx';
import { LoadFailed } from './LoadFailed.tsx';
import { MergeStepsFailed } from './MergeNotices.tsx';
import { RemoveWorktree } from './RemoveWorktree.tsx';

const rowClass = 'flex h-8 w-full min-w-0 items-center gap-2.5 rounded-md px-2 text-left text-[13px] text-[var(--ink)] [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-[var(--ink-3)]';
const rowButton = cn(rowClass, 'hover:bg-[var(--surface-hover)]', focusRing);

/** A section's rows; nothing at all when it has none. */
function Rows({ label, children }: { label: string; children: ReactNode[] }) {
  if (children.every((c) => c === null || c === false)) return null;
  return (
    <section aria-label={label} className="border-b border-[var(--line)] p-1.5 last:border-b-0">
      {children}
    </section>
  );
}

/** The task's workspace, branch and agents, from the header's Details button. */
export function DetailsCard({
  task,
  project,
  sessions,
  diff,
  onOpenApp,
  onOpenCode,
  onOpenSession,
  onOpenReview,
}: {
  task: Task;
  project: Project;
  /** This task's sessions. */
  sessions: ContextSnapshot[];
  diff: TaskDiff | null;
  onOpenApp: () => void;
  onOpenCode: () => void;
  onOpenSession: (sessionId: string) => void;
  onOpenReview: (reviewId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [removing, setRemoving] = useState(false);
  const keptWorktree = task.status === 'merged' && task.worktreePath !== null;
  /** Goes somewhere else: the card closes. */
  const leave = (go: () => void) => () => {
    setOpen(false);
    go();
  };
  const hasRows =
    task.mergeSteps.length > 0 || task.worktreePath !== null || task.branch !== null || task.prNumber !== null || task.headSha !== null || sessions.length + task.reviews.length > 0;
  if (!hasRows) {
    return (
      <Tooltip label="Details start with the task’s first run">
        <Button variant="ghost" size="icon-sm" aria-label="Details" aria-disabled="true" className="cursor-default opacity-45">
          <PanelTop />
        </Button>
      </Tooltip>
    );
  }
  return (
    <>
      <Popover open={open} onOpenChange={setOpen}>
        <Tooltip label="Details">
          <PopoverTrigger
            aria-label="Details"
            render={
              <Button variant="ghost" size="icon-sm">
                <PanelTop />
              </Button>
            }
          />
        </Tooltip>
        <PopoverPopup align="end" className="w-[320px] !p-0">
          <Rows label="Workspace">
            {[
              task.worktreePath !== null && <OpenInEditor key="editor" taskId={task.id} />,
              task.worktreePath !== null && <PathRow key="path" path={task.worktreePath} />,
              task.worktreePath !== null &&
                (project.settings.preview ? (
                  <button key="app" type="button" className={rowButton} onClick={leave(onOpenApp)}>
                    <AppWindow aria-hidden />
                    <span className="flex-1">Run app</span>
                    <ChevronRight aria-hidden />
                  </button>
                ) : (
                  <Tooltip key="app" label="Set a preview command in Settings">
                    <div tabIndex={0} aria-disabled="true" className={cn(rowClass, 'cursor-default opacity-45', focusRing)}>
                      <AppWindow aria-hidden />
                      <span className="flex-1">Run app</span>
                    </div>
                  </Tooltip>
                )),
              keptWorktree && (
                <button key="remove" type="button" className={cn(rowButton, '!text-[var(--danger)] [&>svg]:!text-[var(--danger)]')} onClick={leave(() => setRemoving(true))}>
                  <Trash2 aria-hidden />
                  <span className="flex-1">Remove worktree</span>
                </button>
              ),
            ]}
          </Rows>
          <Rows label="After the merge">{[task.mergeSteps.some((s) => s.error !== null) && <MergeStepsFailed key="steps" task={task} className="m-1" />]}</Rows>
          <Rows label="Branch">
            {[
              task.branch !== null && (
                <div key="branch" className={cn(rowClass, 'pr-0.5')}>
                  <GitBranch aria-hidden />
                  <span className="min-w-0 flex-1 truncate font-mono text-[12px]" title={`${task.branch} → ${project.settings.defaultBranch}`}>
                    {task.branch} → {project.settings.defaultBranch}
                  </span>
                  <CopyButton text={task.branch} label="Copy branch" />
                </div>
              ),
              task.prNumber !== null && <PrRow key="pr" task={task} number={task.prNumber} />,
              diff !== null && diff.files.length > 0 && (
                <button key="changes" type="button" className={rowButton} onClick={leave(onOpenCode)}>
                  <FileDiff aria-hidden />
                  <span className="flex-1">Changes</span>
                  <DiffCounts additions={diff.totalAdditions} deletions={diff.totalDeletions} />
                </button>
              ),
              task.headSha !== null && (
                <div key="commit" className={cn(rowClass, 'pr-0.5')}>
                  <GitCommitHorizontal aria-hidden />
                  <span className="flex-1">Commit</span>
                  <span className="font-mono text-[12px] text-[var(--ink-2)]">{shortSha(task.headSha)}</span>
                  <CopyButton text={task.headSha} label="Copy commit" />
                </div>
              ),
            ]}
          </Rows>
          <Rows label="Agents">
            {[
              ...sessions.map((s) => <SessionRow key={s.sessionId} session={s} onOpen={leave(() => onOpenSession(s.sessionId))} />),
              ...task.reviews.map((r) => <ReviewRow key={r.id} review={r} onOpen={leave(() => onOpenReview(r.id))} />),
            ]}
          </Rows>
        </PopoverPopup>
      </Popover>
      {removing && <RemoveWorktree taskId={task.id} onClose={() => setRemoving(false)} />}
    </>
  );
}

/** `Open in <last used editor>`, with the others in its chevron menu. */
function OpenInEditor({ taskId }: { taskId: string }) {
  const { value: list, error: loadError } = useLoaded(editorLoads, EDITORS);
  const last = usePref(lastEditor);
  const key = actionKey('editor', taskId);
  const { pending, error } = useRequest(key);
  useEffect(() => void editorLoads.load(EDITORS), []);

  const current = list?.find((e) => e.id === last) ?? list?.[0] ?? null;
  if (current === null) {
    return loadError === null ? null : <LoadFailed className="m-1" message={loadError} onRetry={() => void editorLoads.load(EDITORS)} />;
  }

  function open(editor: EditorInfo) {
    lastEditor.set(editor.id);
    void requests.run(key, () => api.openInEditor(taskId, editor.id));
  }

  return (
    <>
      <div className="flex items-center">
        <button type="button" disabled={pending} onClick={() => open(current)} className={cn(rowButton, 'flex-1 disabled:opacity-45')}>
          <Code2 aria-hidden />
          <span className="truncate">Open in {current.label}</span>
        </button>
        {list!.length > 1 && (
          <Menu>
            <MenuTrigger aria-label="Choose editor" render={<button type="button" className={buttonClass('ghost', 'icon-sm')}><ChevronDown /></button>} />
            <MenuPopup align="end">
              {list!.map((e) => (
                <MenuItem key={e.id} label={e.label} checked={e.id === current.id} onClick={() => open(e)} />
              ))}
            </MenuPopup>
          </Menu>
        )}
      </div>
      <ErrorNotice className="m-1" message={error} onDismiss={() => requests.dismiss(key)} />
    </>
  );
}

/** The path keeps its end: what tells one worktree from another. */
function PathRow({ path }: { path: string }) {
  return (
    <div className={cn(rowClass, 'pr-0.5')}>
      <Folder aria-hidden />
      <span className="min-w-0 flex-1 truncate text-left font-mono text-[12px] text-[var(--ink-2)] [direction:rtl]" title={path}>
        <bdi>{path}</bdi>
      </span>
      <CopyButton text={path} label="Copy worktree path" />
    </div>
  );
}

function PrRow({ task, number }: { task: Task; number: number }) {
  const body = (
    <>
      <GitPullRequest aria-hidden />
      <span className="flex-1">
        #{number} <span className="text-[var(--ink-3)]">{task.status === 'merged' ? 'Merged' : 'Open'}</span>
      </span>
    </>
  );
  if (task.prUrl === null) return <div className={rowClass}>{body}</div>;
  return (
    <a href={task.prUrl} target="_blank" rel="noreferrer" className={rowButton}>
      {body}
      <ExternalLink aria-hidden />
    </a>
  );
}

function SessionRow({ session: s, onOpen }: { session: ContextSnapshot; onOpen: () => void }) {
  return (
    <button type="button" className={rowButton} onClick={onOpen}>
      <Grid3x3 aria-hidden />
      <span className="shrink-0">{formatSessionRole(s.agentRole).label}</span>
      <span className="flex min-w-0 flex-1 items-center gap-1.5 font-mono text-[11px] text-[var(--ink-3)]">
        <FamilyIcon family={PROVIDER_FAMILY[s.provider]} className="size-3.5" />
        <span className="truncate">{s.model}</span>
      </span>
      <span className="shrink-0 font-mono text-[11px] tabular-nums" style={{ color: fillColor(s) }}>
        {Math.round(s.fillRatio * 100)}%
      </span>
    </button>
  );
}

function ReviewRow({ review: r, onOpen }: { review: ReviewVerdict; onOpen: () => void }) {
  return (
    <button type="button" className={rowButton} onClick={onOpen}>
      <FamilyIcon family={r.reviewerFamily} className="size-4" />
      <span className="shrink-0">{FAMILY_LABEL[r.reviewerFamily]}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--ink-3)]">{r.reviewerModel}</span>
      <span className="shrink-0 text-[11px] text-[var(--ink-2)]">{REVIEW_WORD[r.verdict]}</span>
    </button>
  );
}
