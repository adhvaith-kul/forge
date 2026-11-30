import type { ReactNode } from 'react';
import { Cpu, GitBranch, Grid3x3, Inbox } from 'lucide-react';
import type { ContextSnapshot, Project, ProviderStatus, Task } from '#shared';
import type { LiveStatus } from '../api.ts';
import type { NavSpace } from '../workbench.ts';
import { fillColor } from './ContextGrid.tsx';
import { cn, focusRing } from './ui/index.ts';

const LIVE: Record<LiveStatus, { label: string; color: string; title: string }> = {
  live: { label: 'Live', color: 'var(--approved)', title: 'Live updates connected' },
  connecting: { label: 'Connecting', color: 'var(--draft)', title: 'Connecting to live updates…' },
  offline: { label: 'Offline', color: 'var(--danger)', title: 'Live updates disconnected; retrying' },
};

/** Percentage with one decimal under 10% (so 0.6% isn't shown as 1%), whole numbers above. */
function pct(ratio: number): string {
  const p = ratio * 100;
  return `${p < 10 ? p.toFixed(1) : p.toFixed(0)}%`;
}

/** The 24px Workbench status bar (desktop only). */
export function StatusBar({
  project,
  tasks,
  sessions,
  providers,
  inboxCount,
  live,
  onGo,
}: {
  project: Project | null;
  tasks: Task[];
  sessions: ContextSnapshot[];
  providers: ProviderStatus[];
  inboxCount: number;
  live: LiveStatus;
  onGo: (space: NavSpace) => void;
}) {
  const awaiting = tasks.filter((t) => t.status === 'pr_open').length;
  const ready = tasks.filter((t) => t.status === 'ready').length;
  const readyProviders = providers.filter((p) => p.available).length;
  const fullest = sessions.reduce<ContextSnapshot | null>((max, s) => (max === null || s.fillRatio > max.fillRatio ? s : max), null);
  const liveMeta = LIVE[live];

  return (
    <footer className="hidden h-6 shrink-0 items-center justify-between gap-4 border-t border-[var(--line)] bg-[var(--sidebar)] px-3 font-mono text-[11px] text-[var(--ink-3)] md:flex">
      <div className="flex min-w-0 items-center gap-3.5">
        {project && (
          <span className="inline-flex min-w-0 items-center gap-1.5" title={`${project.githubRepo ?? project.repoPath} · default branch`}>
            <GitBranch aria-hidden className="size-3 shrink-0" />
            <span className="truncate text-[var(--ink-2)]">{project.settings.defaultBranch}</span>
          </span>
        )}
        <span className="inline-flex shrink-0 items-center gap-1.5" title={liveMeta.title} role="status">
          <span aria-hidden className="size-1.5 rounded-full" style={{ background: liveMeta.color }} />
          {liveMeta.label}
        </span>
        {project && (
          <button
            type="button"
            onClick={() => onGo('build')}
            title="Open Build"
            className={cn(statusItem, 'hidden lg:inline-flex')}
          >
            {awaiting} awaiting merge · {ready} ready
          </button>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {project && (
          <StatusButton
            onClick={() => onGo('context')}
            title={fullest ? `Fullest active session: ${pct(fullest.fillRatio)} of its context window` : 'No active agent sessions'}
          >
            <Grid3x3 aria-hidden className="size-3" />
            Context {fullest ? <span style={{ color: fillColor(fullest) }}>{pct(fullest.fillRatio)}</span> : '—'}
          </StatusButton>
        )}
        <StatusButton onClick={() => onGo('settings')} title={`${readyProviders} of ${providers.length} agent runtimes ready`}>
          <Cpu aria-hidden className="size-3" />
          <span
            aria-hidden
            className="size-1.5 rounded-full"
            style={{ background: readyProviders > 0 ? 'var(--approved)' : 'var(--line-strong)' }}
          />
          {readyProviders} {readyProviders === 1 ? 'provider' : 'providers'}
        </StatusButton>
        {project && (
          <StatusButton onClick={() => onGo('inbox')} title="Open Inbox">
            <Inbox aria-hidden className="size-3" />
            <span className={inboxCount > 0 ? 'text-[var(--ink)]' : undefined}>{inboxCount} waiting</span>
          </StatusButton>
        )}
      </div>
    </footer>
  );
}

const statusItem = cn(
  'inline-flex h-5 shrink-0 items-center gap-1.5 rounded px-1.5 transition-colors duration-100 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
  focusRing,
);

function StatusButton({ onClick, title, children }: { onClick: () => void; title: string; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} title={title} className={statusItem}>
      {children}
    </button>
  );
}
