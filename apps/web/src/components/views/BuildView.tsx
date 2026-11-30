import { useCallback, useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Cpu,
  ExternalLink,
  FileDiff,
  GitBranch,
  GitMerge,
  Grid3x3,
  LayoutList,
  Play,
  Workflow,
} from 'lucide-react';
import type { Project, ReviewVerdict, Task } from '#shared';
import { api, type TaskDiff } from '../../api.ts';
import { FamilyIcon, FAMILY_LABEL } from '../BrandIcons.tsx';
import { DiffmapCanvas } from '../DiffmapView.tsx';
import { DiffCounts, FilesChanged } from '../FilesChanged.tsx';
import { PanelLayout, PanelToggle, SidePanel } from '../panel/SidePanel.tsx';
import { sessionSurface } from '../../panel/panelState.ts';
import { taskSessions } from '../../panel/registry.tsx';
import type { PanelHost } from '../../panel/types.ts';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import { Badge, Button, Dot, EmptyState, Tabs, cn, focusRing } from '../ui/index.ts';
import { ErrorNotice, Md, TaskStatusBadge, plural, useGuarded } from './common.tsx';
import { CHECK_STATE, MergeBox, taskChecks, type CheckState } from './MergeBox.tsx';

type BuildTab = 'overview' | 'diffmap' | 'files';

interface Overlap {
  file: string;
  taskTitles: string[];
}

export function BuildView({
  project,
  tasks,
  selectedId,
  panel,
  running,
  onRunTask,
  onRefresh,
  onOpenContext,
}: {
  project: Project;
  tasks: Task[];
  /** Resolved selection (see `resolveSelection`). */
  selectedId: string | null;
  /** The selected task's side panel. */
  panel: PanelHost | null;
  /** A Run request is in flight (shared with the sidebar's Run, so one task is never started twice). */
  running: boolean;
  onRunTask: (taskId: string) => void;
  onRefresh: () => void;
  /** Switches to the Context space (the task has no session to open in the panel). */
  onOpenContext: () => void;
}) {
  const [overlaps, setOverlaps] = useState<Overlap[]>([]);
  const [recommendation, setRecommendation] = useState('');
  const { busy, error, setError, run } = useGuarded();

  useEffect(() => {
    api
      .getOrchestrator(project.id)
      .then((res) => {
        setOverlaps(res.fileOverlaps);
        setRecommendation(res.recommendation);
      })
      .catch(() => {});
  }, [project.id, tasks]);

  const selectedTask = tasks.find((t) => t.id === selectedId) ?? null;
  const awaiting = tasks.filter((t) => t.status === 'pr_open').length;
  const ready = tasks.filter((t) => t.status === 'ready').length;

  /** Context: the task's one session in the panel, the launcher when it has several, else the Context space. */
  function openContext() {
    const handle = panel?.handle;
    const found = handle && selectedTask ? taskSessions(selectedTask.id, panel.data.sessions) : [];
    if (handle && found.length === 1) handle.open(sessionSurface(found[0]!.sessionId));
    else if (handle && found.length > 1) {
      handle.activate(null);
      handle.setOpen(true);
    } else onOpenContext();
  }

  function act(call: () => Promise<unknown>) {
    void run(async () => {
      await call();
      onRefresh();
    });
  }

  return (
    <PanelLayout host={selectedTask ? panel : null} panel={selectedTask && panel && <SidePanel key={panel.handle.subject.key} host={panel} project={project} onRefresh={onRefresh} />}>
      <ViewHeader
        breadcrumb={[project.name, selectedTask?.title ?? 'Build']}
        actions={
          <>
            <div className="mr-2 hidden min-w-0 items-center gap-3 text-xs text-[var(--ink-3)] md:flex" title={recommendation || undefined}>
              <span className="inline-flex items-center gap-1.5">
                <Dot color="var(--approved)" />
                {awaiting} awaiting merge
              </span>
              <span className="inline-flex items-center gap-1.5">
                <Dot color="var(--info)" />
                {ready} ready
              </span>
              <span
                className="inline-flex items-center gap-1.5"
                title={overlaps.length > 0 ? overlaps.map((o) => `${o.file}: ${o.taskTitles.join(', ')}`).join('\n') : undefined}
              >
                <Dot color={overlaps.length > 0 ? 'var(--draft)' : 'var(--ink-3)'} />
                {plural(overlaps.length, 'overlap')}
              </span>
            </div>
            <button
              type="button"
              onClick={openContext}
              className={cn(
                'inline-flex h-7 items-center gap-1.5 rounded-full border border-[var(--line-strong)] px-2.5 text-xs text-[var(--ink-2)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] [&_svg]:size-3.5',
                focusRing,
              )}
            >
              <Grid3x3 />
              Context
            </button>
            {selectedTask && panel && <PanelToggle host={panel} />}
          </>
        }
      />

      <section aria-label="Task detail" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ErrorNotice className="m-4 mb-0" message={error} onDismiss={() => setError(null)} />
        {selectedTask ? (
          <PrCanvas
            key={selectedTask.id}
            task={selectedTask}
            project={project}
            busy={busy || running}
            onMerge={() => act(() => api.mergeTask(selectedTask.id))}
            onRun={() => onRunTask(selectedTask.id)}
          />
        ) : (
          <EmptyState className="flex-1" icon={<Cpu />} title="Nothing to build yet">
            Approve an initiative in Studio or add a task in Plan.
          </EmptyState>
        )}
      </section>
    </PanelLayout>
  );
}

function PrCanvas({
  task,
  project,
  busy,
  onMerge,
  onRun,
}: {
  task: Task;
  project: Project;
  busy: boolean;
  onMerge: () => void;
  onRun: () => void;
}) {
  const [tab, setTab] = useState<BuildTab>('overview');
  const [diff, setDiff] = useState<TaskDiff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [focusPath, setFocusPath] = useState<string | null>(null);
  const hasBranch = Boolean(task.branch);

  useEffect(() => {
    if (!hasBranch) {
      setDiff(null);
      setDiffError(null);
      return;
    }
    let active = true;
    setDiffLoading(true);
    setDiffError(null);
    api
      .getTaskDiff(task.id)
      .then((d) => active && setDiff(d))
      .catch((e) => active && setDiffError((e as Error).message))
      .finally(() => active && setDiffLoading(false));
    return () => {
      active = false;
    };
  }, [task.id, task.headSha, hasBranch]);

  const openFile = useCallback((path: string) => {
    setFocusPath(path);
    setTab('files');
  }, []);
  const clearFocus = useCallback(() => setFocusPath(null), []);

  const fileCount = diff?.files.length ?? task.changedFiles.length;
  const base = project.settings.defaultBranch;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {/* Flat header */}
      <header className="px-6 pt-5">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
          <div className="min-w-0 flex-1">
            <h1 className="text-[19px] font-semibold leading-snug tracking-tight">
              {task.title}
              {task.prNumber && <span className="ml-1.5 font-normal text-[var(--ink-3)]">#{task.prNumber}</span>}
            </h1>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
              <TaskStatusBadge status={task.status} />
              {task.branch && (
                <span className="inline-flex max-w-full items-center gap-1 rounded-md bg-[var(--sel-bg)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--ink-2)]">
                  <GitBranch className="size-3 shrink-0" />
                  <span className="truncate">
                    {task.branch} → {base}
                  </span>
                </span>
              )}
              {diff && <DiffCounts additions={diff.totalAdditions} deletions={diff.totalDeletions} />}
              <Badge mono>{task.track}</Badge>
              {task.prUrl && (
                <a
                  href={task.prUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={cn('inline-flex items-center gap-1 rounded text-[var(--info)] hover:underline', focusRing)}
                >
                  View on GitHub
                  <ExternalLink className="size-3" />
                </a>
              )}
            </div>
          </div>
          {task.status === 'pr_open' ? (
            <Button variant="positive" disabled={busy} onClick={onMerge}>
              <GitMerge />
              {busy ? 'Merging…' : 'Approve & Merge'}
            </Button>
          ) : task.status === 'ready' ? (
            <Button variant="primary" disabled={busy} onClick={onRun}>
              <Play />
              Run Build
            </Button>
          ) : null}
        </div>
      </header>

      <div className="sticky top-0 z-10 mt-4 flex h-10 items-stretch border-b border-[var(--line)] bg-[var(--canvas)] px-4">
        <Tabs
          aria-label="Task views"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'overview', label: 'Overview', icon: <LayoutList /> },
            { value: 'diffmap', label: 'Diffmap', icon: <Workflow /> },
            { value: 'files', label: 'Files Changed', icon: <FileDiff />, count: fileCount },
          ]}
        />
      </div>

      {tab === 'overview' && <Overview task={task} project={project} busy={busy} onMerge={onMerge} onRun={onRun} />}
      {tab === 'diffmap' && <DiffmapCanvas task={task} onOpenFile={hasBranch ? openFile : undefined} />}
      {tab === 'files' &&
        (hasBranch ? (
          <FilesChanged diff={diff} loading={diffLoading} error={diffError} focusPath={focusPath} onFocusHandled={clearFocus} />
        ) : (
          <EmptyState icon={<FileDiff />} title="No branch yet">
            Files appear here once the worker has pushed a branch for this task.
          </EmptyState>
        ))}
    </div>
  );
}

function Overview({
  task,
  project,
  busy,
  onMerge,
  onRun,
}: {
  task: Task;
  project: Project;
  busy: boolean;
  onMerge: () => void;
  onRun: () => void;
}) {
  const summary = task.diffmap?.summary ?? task.description;
  const checks = taskChecks(task);
  return (
    <div className="mx-auto w-full max-w-[920px] space-y-7 px-6 py-6">
      {summary && <Md className="text-[14px] text-[var(--ink-2)]">{summary}</Md>}

      {task.blockedReason && (
        <div className="rounded-lg bg-[var(--danger-bg)] px-3.5 py-2.5 text-xs leading-snug text-[var(--danger)]">{task.blockedReason}</div>
      )}

      <ChecksBox task={task} />

      {task.diffmap && (task.diffmap.goals.length > 0 || task.diffmap.nonGoals.length > 0) ? (
        <div className="grid grid-cols-1 gap-x-8 gap-y-5 border-t border-[var(--line)] pt-5 md:grid-cols-2">
          <BulletList title="Goals" items={task.diffmap.goals} dot="var(--approved)" />
          <BulletList title="Non-goals" items={task.diffmap.nonGoals} dot="var(--ink-3)" muted />
        </div>
      ) : (
        task.acceptanceCriteria.length > 0 && (
          <div className="border-t border-[var(--line)] pt-5">
            <BulletList title="Acceptance criteria" items={task.acceptanceCriteria} dot="var(--info)" />
          </div>
        )
      )}

      {task.verificationOracle && (
        <div className="border-t border-[var(--line)] pt-5">
          <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">Verification</div>
          <p className="mt-1.5 font-mono text-xs leading-relaxed text-[var(--ink-2)]">{task.verificationOracle}</p>
        </div>
      )}

      {task.status === 'pr_open' && (
        <MergeBox
          checks={checks}
          showChecks={false}
          branch={task.branch}
          baseBranch={project.settings.defaultBranch}
          actions={
            <Button variant="positive" disabled={busy} onClick={onMerge}>
              <GitMerge />
              {busy ? 'Merging…' : 'Approve & Merge'}
            </Button>
          }
        />
      )}
      {task.status === 'ready' && (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--line)] px-4 py-3">
          <span className="text-xs text-[var(--ink-2)]">Ready to build in an isolated worktree.</span>
          <Button variant="primary" size="sm" disabled={busy} onClick={onRun}>
            <Play />
            Run Build
          </Button>
        </div>
      )}
    </div>
  );
}

function BulletList({ title, items, dot, muted }: { title: string; items: string[]; dot: string; muted?: boolean }) {
  return (
    <div>
      <div className="text-[11px] font-semibold uppercase tracking-[0.06em] text-[var(--ink-3)]">{title}</div>
      <ul className="mt-2 space-y-1.5">
        {items.map((g, i) => (
          <li key={i} className={cn('flex gap-2 text-[13px] leading-snug', muted ? 'text-[var(--ink-3)]' : 'text-[var(--ink-2)]')}>
            <span aria-hidden className="mt-[7px] size-1.5 shrink-0 rounded-full" style={{ background: dot }} />
            <Md className="min-w-0">{g}</Md>
          </li>
        ))}
      </ul>
    </div>
  );
}

const REVIEW_STATE: Record<ReviewVerdict['verdict'], CheckState> = {
  approve: 'pass',
  request_changes: 'fail',
  flag_human: 'pending',
};

const REVIEW_WORD: Record<ReviewVerdict['verdict'], string> = {
  approve: 'approved',
  request_changes: 'requested changes',
  flag_human: 'flagged for you',
};

/** GitHub-style checks & reviews box: one compact line per check, reviews expand to show findings. */
function ChecksBox({ task }: { task: Task }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const total = task.verifications.length + task.reviews.length;
  if (total === 0) {
    return (
      <div className="rounded-lg border border-dashed border-[var(--line-strong)] px-4 py-3 text-xs text-[var(--ink-3)]">
        No checks or reviews yet. They run after the worker finishes.
      </div>
    );
  }
  const passed =
    task.verifications.filter((v) => v.passed && !v.skipped).length + task.reviews.filter((r) => r.verdict === 'approve').length;

  return (
    <div className="overflow-hidden rounded-lg border border-[var(--line)]">
      <div className="flex items-center justify-between border-b border-[var(--line)] bg-[var(--surface)] px-4 py-2 text-xs">
        <span className="font-medium text-[var(--ink)]">Checks & reviews</span>
        <span className="text-[var(--ink-3)]">
          {passed} of {total} passing
        </span>
      </div>
      <ul className="divide-y divide-[var(--line)]">
        {task.verifications.map((v, i) => {
          const state: CheckState = v.skipped ? 'skip' : v.passed ? 'pass' : 'fail';
          const meta = CHECK_STATE[state];
          return (
            <li key={`v${i}`} className="flex items-center gap-2.5 px-4 py-2 text-xs" title={v.summary}>
              <meta.Icon aria-label={meta.label} className="size-3.5 shrink-0" style={{ color: meta.color }} />
              <code className="shrink-0 font-mono text-[12px] text-[var(--ink)]">{v.command}</code>
              <span className="shrink-0 text-[var(--ink-3)]">
                · {meta.label}
                {!v.skipped && ` (${v.durationMs}ms)`}
              </span>
              {state === 'fail' && <span className="min-w-0 truncate text-[var(--danger)]">{v.summary}</span>}
            </li>
          );
        })}
        {task.reviews.map((r) => {
          const meta = CHECK_STATE[REVIEW_STATE[r.verdict]];
          const expanded = open[r.id] ?? false;
          const expandable = r.findings.length > 0 || r.summary.length > 0;
          return (
            <li key={r.id} className="text-xs">
              <button
                type="button"
                disabled={!expandable}
                onClick={() => setOpen((o) => ({ ...o, [r.id]: !expanded }))}
                aria-expanded={expandable ? expanded : undefined}
                className={cn('flex w-full items-center gap-2.5 px-4 py-2 text-left hover:bg-[var(--surface-hover)] disabled:hover:bg-transparent', focusRing)}
              >
                <meta.Icon aria-label={meta.label} className="size-3.5 shrink-0" style={{ color: meta.color }} />
                <FamilyIcon family={r.reviewerFamily} className="size-3.5" />
                <span className="shrink-0 font-medium text-[var(--ink)]">{FAMILY_LABEL[r.reviewerFamily]}</span>
                <span className="min-w-0 truncate text-[var(--ink-3)]">
                  · <span className="font-mono">{r.reviewerModel}</span> {REVIEW_WORD[r.verdict]} · Intent {r.intentScore}/5 · Simplicity{' '}
                  {r.simplicityScore}/5
                </span>
                {expandable && (
                  <span className="ml-auto flex shrink-0 items-center gap-1 text-[var(--ink-3)]">
                    {r.findings.length > 0 && <span>{plural(r.findings.length, 'finding')}</span>}
                    {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                  </span>
                )}
              </button>
              {expanded && (
                <div className="space-y-2 border-t border-[var(--line)] bg-[var(--surface)] px-4 py-3 pl-[46px]">
                  <p className="leading-relaxed text-[var(--ink-2)]">{r.summary}</p>
                  {r.findings.map((f, idx) => (
                    <div key={idx} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-snug">
                      <Badge tone={f.severity === 'blocker' ? 'danger' : f.severity === 'warning' ? 'draft' : 'neutral'} mono>
                        {f.category}
                      </Badge>
                      <span className="text-[var(--ink)]">{f.message}</span>
                      {f.file && (
                        <span className="font-mono text-[11px] text-[var(--ink-3)]">
                          {f.file}
                          {f.line ? `:${f.line}` : ''}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
