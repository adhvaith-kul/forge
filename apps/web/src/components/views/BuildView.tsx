import { Cpu } from 'lucide-react';
import type { InboxItem, Project, ProviderStatus, Task } from '#shared';
import { PanelLayout, PanelToggle, SidePanel } from '../panel/SidePanel.tsx';
import type { PanelHost } from '../../panel/types.ts';
import { PrPage } from '../pr/PrPage.tsx';
import { BUILD_ROLES, ProviderStatusBanner } from '../providers/ProviderStatusBanner.tsx';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import { EmptyState } from '../ui/index.ts';

/** Build: the selected task's page (the task list is in the sidebar). */
export function BuildView({
  project,
  tasks,
  inbox,
  selectedId,
  panel,
  onRunTask,
  onRefresh,
  providers,
  onOpenSettings,
}: {
  project: Project;
  tasks: Task[];
  /** Open Inbox items. */
  inbox: InboxItem[];
  /** Resolved selection (see `resolveSelection`). */
  selectedId: string | null;
  /** The selected task's side panel. */
  panel: PanelHost | null;
  onRunTask: (taskId: string) => void;
  onRefresh: () => void;
  providers: ProviderStatus[];
  onOpenSettings: () => void;
}) {
  const task = tasks.find((t) => t.id === selectedId) ?? null;
  return (
    <PanelLayout
      host={task ? panel : null}
      panel={task && panel && <SidePanel key={panel.handle.subject.key} host={panel} project={project} onRefresh={onRefresh} />}
    >
      <ViewHeader breadcrumb={[project.name, task?.title ?? 'Build']} />
      <ProviderStatusBanner project={project} providers={providers} roleIds={BUILD_ROLES} onOpenSettings={onOpenSettings} />
      <section aria-label="Task detail" className="flex min-h-0 min-w-0 flex-1 flex-col">
        {task && panel ? (
          <PrPage
            key={task.id}
            task={task}
            project={project}
            data={{ tasks, inbox, sessions: panel.data.sessions }}
            variant="page"
            panel={panel.handle}
            panelToggle={<PanelToggle host={panel} />}
            onRefresh={onRefresh}
            onRun={() => onRunTask(task.id)}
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
