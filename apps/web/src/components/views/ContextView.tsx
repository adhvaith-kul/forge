import { useState } from 'react';
import { Grid3x3 } from 'lucide-react';
import type { ContextSnapshot, Project, Task } from '#shared';
import { FamilyIcon, PROVIDER_FAMILY, formatSessionRole } from '../BrandIcons.tsx';
import { ContextGrid, fillColor, fmtTokens } from '../ContextGrid.tsx';
import { BackButton, Breadcrumb, EmptyState, cn, focusRing } from '../ui/index.ts';
import { RailLabel, useNarrowDetail, useReveal, type Reveal } from './common.tsx';

function sessionTitle(s: ContextSnapshot, tasks: Task[]): { label: string; sub: string } {
  const f = formatSessionRole(s.agentRole);
  const task = f.taskId ? tasks.find((t) => t.id === f.taskId) : undefined;
  return {
    label: task ? `${f.label} · ${task.title}` : f.label,
    sub: f.scope ?? s.agentRole,
  };
}

/** Top-level /context space: every active session on the left, its live context window on the right. */
export function ContextView({
  project,
  sessions,
  tasks,
  onRefresh,
  listOpen = true,
  reveal,
}: {
  project: Project;
  sessions: ContextSnapshot[];
  tasks: Task[];
  onRefresh: () => void;
  /** Whether the sessions rail shows beside the context window at `lg`+ (⌘B). */
  listOpen?: boolean;
  /** Session to select (Command Palette). */
  reveal?: Reveal | null;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const narrow = useNarrowDetail(listOpen);
  useReveal(reveal, (id) => {
    setSelectedId(id);
    narrow.open();
  });
  const selected = sessions.find((s) => s.sessionId === selectedId) ?? sessions[0] ?? null;

  if (sessions.length === 0) {
    return (
      <div className="flex h-full flex-col">
        <div className="flex h-11 shrink-0 items-center border-b border-[var(--line)] px-4 text-[13px]">
          <Breadcrumb items={[project.name, 'Context']} />
        </div>
        <EmptyState className="flex-1" icon={<Grid3x3 />} title="No active sessions">
          Agent sessions appear here once Studio or Build starts one. Each shows its live context window.
        </EmptyState>
      </div>
    );
  }

  return (
    <div
      className={cn(
        'flex h-full min-h-0 flex-col lg:grid',
        listOpen ? 'lg:grid-cols-[240px_minmax(0,1fr)]' : 'lg:grid-cols-[minmax(0,1fr)]',
      )}
    >
      <aside
        aria-label="Sessions"
        className={cn('min-h-0 flex-1 flex-col border-[var(--line)] bg-[var(--sidebar)] lg:border-r', narrow.masterClass)}
      >
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--line)] px-4">
          <span className="text-[13px] font-medium">Sessions</span>
          <span className="font-mono text-[11px] text-[var(--ink-3)]">{sessions.length}</span>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          <RailLabel>Active</RailLabel>
          {sessions.map((s) => {
            const active = selected?.sessionId === s.sessionId;
            const t = sessionTitle(s, tasks);
            const pct = s.fillRatio * 100;
            return (
              <button
                key={s.sessionId}
                type="button"
                aria-current={active ? 'true' : undefined}
                onClick={() => {
                  setSelectedId(s.sessionId);
                  narrow.open();
                }}
                className={cn(
                  'w-full rounded-md px-2.5 py-2.5 text-left text-xs transition-colors duration-100',
                  focusRing,
                  active ? 'bg-[var(--sel-bg)]' : 'hover:bg-[var(--surface-hover)]',
                )}
              >
                <div className="flex items-center gap-2">
                  <FamilyIcon family={PROVIDER_FAMILY[s.provider]} className="size-3.5" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--ink)]">{t.label}</span>
                  <span
                    className={cn(
                      'shrink-0 rounded px-1 font-mono text-[10px] leading-4',
                      s.tier === 'owned' ? 'bg-[var(--cyan-bg)] text-[var(--cyan)]' : 'bg-[var(--sel-bg)] text-[var(--ink-3)]',
                    )}
                    title={s.tier === 'owned' ? 'API · Full Control' : 'CLI · Handoff Control'}
                  >
                    {s.tier === 'owned' ? 'API' : 'CLI'}
                  </span>
                </div>
                <div className="mt-2 flex items-center gap-2 pl-[22px]">
                  <div className="h-1 flex-1 overflow-hidden rounded-full bg-[var(--sel-bg)]">
                    <div className="h-full rounded-full" style={{ width: `${Math.min(100, pct)}%`, background: fillColor(s) }} />
                  </div>
                  <span className="w-9 shrink-0 text-right font-mono text-[10.5px] tabular-nums text-[var(--ink-3)]">{pct.toFixed(0)}%</span>
                </div>
                <div className="mt-1 flex justify-between pl-[22px] font-mono text-[10.5px] text-[var(--ink-3)]">
                  <span className="truncate">{t.sub}</span>
                  <span className="shrink-0">{fmtTokens(s.usedTokens)}</span>
                </div>
              </button>
            );
          })}
        </div>
      </aside>

      <section aria-label="Context window" className={cn('min-h-0 min-w-0 flex-1 flex-col', narrow.detailClass)}>
        {selected && (
          <ContextGrid
            key={selected.sessionId}
            snapshot={selected}
            onChange={() => onRefresh()}
            header={
              <>
                <BackButton onClick={narrow.back} label="Sessions" />
                <Breadcrumb items={[project.name, 'Context', sessionTitle(selected, tasks).label]} />
              </>
            }
          />
        )}
      </section>
    </div>
  );
}
