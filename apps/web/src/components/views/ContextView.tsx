import { Grid3x3 } from 'lucide-react';
import type { ContextSnapshot, Project, Task } from '#shared';
import { formatSessionRole } from '../BrandIcons.tsx';
import { ContextGrid } from '../ContextGrid.tsx';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import { EmptyState } from '../ui/index.ts';

export function sessionTitle(s: ContextSnapshot, tasks: Task[]): { label: string; sub: string } {
  const f = formatSessionRole(s.agentRole);
  const task = f.taskId ? tasks.find((t) => t.id === f.taskId) : undefined;
  return {
    label: task ? `${f.label} · ${task.title}` : f.label,
    sub: f.scope ?? s.agentRole,
  };
}

/** Top-level Context space: the selected session's live context window (sessions are listed in the sidebar). */
export function ContextView({
  project,
  sessions,
  selectedId,
  onRefresh,
}: {
  project: Project;
  sessions: ContextSnapshot[];
  /** Resolved selection (see `resolveSelection`). */
  selectedId: string | null;
  onRefresh: () => void;
}) {
  const selected = sessions.find((s) => s.sessionId === selectedId) ?? null;

  if (!selected) {
    return (
      <div className="flex h-full flex-col">
        <ViewHeader breadcrumb={[project.name, 'Context']} />
        <EmptyState className="flex-1" icon={<Grid3x3 />} title="No active sessions">
          Agent sessions appear here once Studio or Build starts one. Each shows its live context window.
        </EmptyState>
      </div>
    );
  }

  return (
    <ContextGrid
      key={selected.sessionId}
      snapshot={selected}
      onChange={() => onRefresh()}
      renderHeader={(actions) => <ViewHeader breadcrumb={[project.name, 'Context']} actions={actions} />}
    />
  );
}
