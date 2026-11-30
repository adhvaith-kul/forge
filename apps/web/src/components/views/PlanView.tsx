import { useState, type FormEvent } from 'react';
import { ChevronDown, ChevronRight, ListTodo, Play, Plus } from 'lucide-react';
import type { Project, Task, TaskTrack } from '#shared';
import { api } from '../../api.ts';
import { TASK_GROUPS } from '../../shell/lists.ts';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import { useTaskAction } from '../../pr/data.ts';
import { ActionError } from '../pr/ActionError.tsx';
import { Badge, Button, EmptyState, Input, Select, cn, focusRing } from '../ui/index.ts';
import { ErrorNotice, TaskStatusIcon, useGuarded } from './common.tsx';

const TRACK_OPTIONS: Array<{ value: TaskTrack; label: string; detail: string }> = [
  { value: 'quick', label: 'Quick track', detail: 'small fix' },
  { value: 'feature', label: 'Feature track', detail: 'reviewed PR' },
  { value: 'full', label: 'Full track', detail: 'spec → PRs' },
];

export function PlanView({
  project,
  tasks,
  onRunTask,
  onRefresh,
}: {
  project: Project;
  tasks: Task[];
  onRunTask: (taskId: string) => void;
  onRefresh: () => void;
}) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [track, setTrack] = useState<TaskTrack>('quick');
  const [oracle, setOracle] = useState('');
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({ Merged: true });
  const { busy, error, setError, run } = useGuarded();

  function handleAdd(e?: FormEvent) {
    e?.preventDefault();
    if (!title.trim()) return;
    void run(async () => {
      await api.createTask(project.id, { title: title.trim(), description, track, verificationOracle: oracle || undefined });
      setTitle('');
      setDescription('');
      setOracle('');
      setDetailsOpen(false);
      onRefresh();
    });
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ViewHeader
        breadcrumb={[project.name, 'Plan']}
        actions={
          <span className="text-xs text-[var(--ink-3)]">
            {tasks.length} task{tasks.length === 1 ? '' : 's'}
          </span>
        }
      />

      {/* Quick add */}
      <form onSubmit={handleAdd} className="shrink-0 border-b border-[var(--line)] bg-[var(--sidebar)] px-4 py-3">
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="New task title…"
            aria-label="Task title"
            className="min-w-[200px] flex-1 basis-0"
          />
          <div className="w-44 shrink-0">
            <Select aria-label="Track" value={track} onValueChange={setTrack} options={TRACK_OPTIONS} />
          </div>
          <Button
            variant="ghost"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((v) => !v)}
            className="text-[var(--ink-3)]"
          >
            {detailsOpen ? <ChevronDown /> : <ChevronRight />}
            Details
          </Button>
          <Button type="submit" variant="primary" disabled={busy || !title.trim()}>
            <Plus /> Add Task
          </Button>
        </div>
        {detailsOpen && (
          <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-2">
            <Input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="Short intent / context…" aria-label="Description" />
            <Input
              value={oracle}
              onChange={(e) => setOracle(e.target.value)}
              placeholder="Verification, e.g. npm test + Playwright check…"
              aria-label="Verification"
            />
          </div>
        )}
        <ErrorNotice className="mt-2" message={error} onDismiss={() => setError(null)} />
      </form>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {tasks.length === 0 ? (
          <EmptyState icon={<ListTodo />} title="No tasks yet">
            Add a Quick fix above, or approve an initiative in Studio to break it into sequenced PRs.
          </EmptyState>
        ) : (
          <div className="py-2">
            {TASK_GROUPS.map((group) => {
              const groupTasks = tasks.filter((t) => group.statuses.includes(t.status));
              if (groupTasks.length === 0) return null;
              const isCollapsed = collapsed[group.label] ?? false;
              return (
                <section key={group.label} className="mt-2">
                  <button
                    type="button"
                    onClick={() => setCollapsed((c) => ({ ...c, [group.label]: !isCollapsed }))}
                    aria-expanded={!isCollapsed}
                    className={cn(
                      'flex h-8 w-full items-center gap-1.5 px-4 text-left text-xs font-medium text-[var(--ink-2)] hover:text-[var(--ink)]',
                      focusRing,
                    )}
                  >
                    {isCollapsed ? <ChevronRight className="size-3.5 text-[var(--ink-3)]" /> : <ChevronDown className="size-3.5 text-[var(--ink-3)]" />}
                    {group.label}
                    <span className="font-mono text-[11px] text-[var(--ink-3)]">{groupTasks.length}</span>
                  </button>
                  {!isCollapsed && (
                    <ul className="border-y border-[var(--line)]">
                      {groupTasks.map((task, i) => (
                        <li
                          key={task.id}
                          className={cn(
                            'grid grid-cols-[14px_minmax(0,1fr)_auto] items-start gap-x-3 px-4 py-3 transition-colors hover:bg-[var(--surface-hover)]',
                            i > 0 && 'border-t border-[var(--line)]',
                          )}
                        >
                          <TaskStatusIcon status={task.status} className="mt-[3px]" />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13px] font-medium text-[var(--ink)]">{task.title}</span>
                              <Badge mono>{task.track}</Badge>
                            </div>
                            {task.description && <p className="mt-0.5 text-xs leading-snug text-[var(--ink-2)]">{task.description}</p>}
                            {task.verificationOracle && (
                              <p className="mt-1 truncate font-mono text-[11px] text-[var(--ink-3)]">verify · {task.verificationOracle}</p>
                            )}
                          </div>
                          {task.status === 'ready' && (
                            <>
                              <BuildButton taskId={task.id} onRun={() => onRunTask(task.id)} />
                              <ActionError subject={task.id} className="col-span-2 col-start-2 mt-2" />
                            </>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

function BuildButton({ taskId, onRun }: { taskId: string; onRun: () => void }) {
  const { pending } = useTaskAction(taskId);
  return (
    <Button size="sm" disabled={pending !== null} onClick={onRun}>
      <Play /> {pending === 'run' ? 'Starting…' : 'Build'}
    </Button>
  );
}
