// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/pullRequest/PullRequestDetailLayout.tsx
import { useEffect, type ReactNode } from 'react';
import { ArrowLeft, ExternalLink, FileDiff, GitMerge, Hammer, Play, ScrollText } from 'lucide-react';
import type { ContextSnapshot, InboxItem, Project, ReviewComment, Task } from '#shared';
import { api, type TaskDiff } from '../../api.ts';
import { TASK_ACTIONS, actionKey, requests, taskAction, taskLogs, useAnyRun, useRequest, useTaskAction, type TaskAction } from '../../pr/data.ts';
import { filesLabel } from '../../pr/diff.ts';
import { canRequestChanges, isWorking, primaryAction, workerOf, workingOn } from '../../pr/page.ts';
import type { TaskLog } from '../../shell/taskEvents.ts';
import { ActorLabel, familyOfProvider } from '../BrandIcons.tsx';
import { Working } from '../chat/Working.tsx';
import { Badge, Button, Tooltip, buttonClass } from '../ui/index.ts';
import { ErrorNotice, TaskStatusBadge, plural, relativeTime } from '../views/common.tsx';
import { DiffCounts } from './DiffCounts.tsx';
import { RequestChanges } from './RequestChanges.tsx';

interface PrHeaderProps {
  task: Task;
  project: Project;
  inbox: InboxItem[];
  /** This task's sessions. */
  sessions: ContextSnapshot[];
  log: TaskLog;
  diff: TaskDiff | null;
  comments: readonly ReviewComment[] | null;
  onRefresh: () => void;
  onRun: () => void;
  changesOpen: boolean;
  onChangesOpenChange: (open: boolean) => void;
  /** Opens the run log; null where there is no panel for it. */
  onOpenLog: (() => void) | null;
  /** Buttons after the actions (Details, the panel toggle). */
  tools: ReactNode;
  /** Absent: no actions, only a way to the task's own page. */
  onOpenInBuild?: () => void;
}

export function PrHeader(props: PrHeaderProps) {
  const { task, project, sessions, log, diff, onOpenLog, tools, onOpenInBuild } = props;
  const worker = workerOf(log.events, sessions[0], project.settings.roles.worker);
  const family = familyOfProvider(worker?.provider);
  const files = diff?.files.length ?? task.changedFiles.length;
  return (
    <header className="shrink-0 space-y-2 px-6 pb-3 pt-5">
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <h1 className="min-w-0 flex-1 basis-64 text-[19px] font-semibold leading-snug tracking-tight [overflow-wrap:anywhere]">
          {task.title}
          {task.prNumber !== null && <span className="ml-1.5 font-normal text-[var(--ink-3)]">#{task.prNumber}</span>}
        </h1>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onOpenInBuild ? (
            <Button size="sm" onClick={onOpenInBuild}>
              <Hammer />
              Open in Build
            </Button>
          ) : (
            <Actions {...props} />
          )}
          {task.prUrl !== null && !onOpenInBuild && (
            <Tooltip label="View on GitHub">
              <a href={task.prUrl} target="_blank" rel="noreferrer" aria-label="View on GitHub" className={buttonClass('ghost', 'icon-sm')}>
                <ExternalLink />
              </a>
            </Tooltip>
          )}
          {tools}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-3)]">
        <TaskStatusBadge status={task.status} />
        <Badge mono>{task.track}</Badge>
        {worker && (
          <>
            <span aria-hidden>·</span>
            <ActorLabel raw={family ? `agent:worker:${family}` : 'agent:worker'} roles={project.settings.roles} className="text-[var(--ink-2)]" />
            <span className="font-mono text-[11px]">{worker.model}</span>
          </>
        )}
        <span aria-hidden>·</span>
        <time dateTime={task.updatedAt} title={new Date(task.updatedAt).toLocaleString()}>
          updated {relativeTime(task.updatedAt)}
        </time>
      </div>

      {task.branch !== null && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-3)]">
          <span className="flex min-w-0 flex-1 basis-48 items-center gap-1.5 font-mono text-[11.5px]">
            <span className="shrink-0">{project.settings.defaultBranch}</span>
            <ArrowLeft aria-label="receives changes from" className="size-3.5 shrink-0 opacity-60" />
            <span className="truncate text-[var(--ink-2)]" title={task.branch}>
              {task.branch}
            </span>
          </span>
          {files > 0 && (
            <span className="flex shrink-0 items-center gap-2.5">
              <span className="inline-flex items-center gap-1.5 tabular-nums">
                <FileDiff aria-hidden className="size-3.5" />
                {diff ? filesLabel(diff) : plural(files, 'file')}
              </span>
              {diff && <DiffCounts additions={diff.totalAdditions} deletions={diff.totalDeletions} />}
            </span>
          )}
        </div>
      )}

      {isWorking(task.status) && <WorkingLine taskId={task.id} log={log} onOpenLog={onOpenLog} />}
    </header>
  );
}

/** `Working 2m 10s` and what is happening right now. */
function WorkingLine({ taskId, log, onOpenLog }: { taskId: string; log: TaskLog; onOpenLog: (() => void) | null }) {
  const { since, line } = workingOn(log.events);
  // A long run began before the newest events: go back to where it did.
  const goBack = since === null && log.loaded && !log.complete && !log.loadingOlder && log.error === null;
  useEffect(() => {
    if (goBack) void taskLogs.loadOlder(taskId);
  }, [goBack, taskId]);
  return (
    <div className="flex min-h-7 items-center gap-2 text-xs text-[var(--ink-3)]">
      <Working since={since} className="shrink-0 text-[var(--info)]" />
      <span role="status" className="sr-only">
        Working
      </span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11px]">{line}</span>
      {onOpenLog && (
        <Button variant="ghost" size="sm" onClick={onOpenLog}>
          <ScrollText />
          Open run log
        </Button>
      )}
    </div>
  );
}

const PRIMARY = {
  merge: { label: 'Approve & Merge', busy: 'Merging…', Icon: GitMerge, variant: 'positive' },
  run: { label: 'Run Build', busy: 'Starting…', Icon: Play, variant: 'primary' },
  run_again: { label: 'Run Again', busy: 'Starting…', Icon: Play, variant: 'primary' },
} as const;

/** The task's one primary action, and Request Changes. */
function Actions({ task, inbox, comments, onRefresh, onRun, changesOpen, onChangesOpenChange }: PrHeaderProps) {
  const inFlight = useTaskAction(task.id);
  const anyRun = useAnyRun();
  const action = primaryAction(task.status);
  const primary = action && PRIMARY[action];
  const busy = inFlight !== null || (action !== 'merge' && anyRun);
  const doing = inFlight === (action === 'merge' ? 'merge' : 'run');

  async function merge() {
    if (await taskAction('merge', task.id, () => api.mergeTask(task.id))) onRefresh();
  }

  return (
    <>
      {canRequestChanges(task, inbox) && (
        <RequestChanges task={task} comments={comments} disabled={inFlight !== null} open={changesOpen} onOpenChange={onChangesOpenChange} onSent={onRefresh} />
      )}
      {primary && (
        <Button variant={primary.variant} disabled={busy} onClick={() => (action === 'merge' ? void merge() : onRun())}>
          <primary.Icon />
          {doing ? primary.busy : primary.label}
        </Button>
      )}
    </>
  );
}

/** Why the task's last action failed, except one that says so itself. */
export function ActionErrors({ taskId, except, className }: { taskId: string; except: TaskAction | null; className?: string }) {
  return (
    <>
      {TASK_ACTIONS.filter((a) => a !== except).map((a) => (
        <ActionError key={a} requestKey={actionKey(a, taskId)} className={className} />
      ))}
    </>
  );
}

function ActionError({ requestKey, className }: { requestKey: string; className?: string }) {
  const { error } = useRequest(requestKey);
  return <ErrorNotice className={className} message={error} onDismiss={() => requests.dismiss(requestKey)} />;
}
