import { useContext } from 'react';
import { PrPage } from '../../components/pr/PrPage.tsx';
import { ShellChromeContext } from '../../components/shell/ViewHeader.tsx';
import type { PanelContext } from '../types.ts';

/** A task's page beside its Inbox item: no actions (they are on the item). */
export default function PrSurface({ taskId, ctx }: { taskId: string; ctx: PanelContext }) {
  const chrome = useContext(ShellChromeContext);
  const task = ctx.data.tasks.find((t) => t.id === taskId);
  if (!task) return null;
  return (
    <PrPage
      key={task.id}
      task={task}
      project={ctx.project}
      data={ctx.data}
      variant="panel"
      panel={null}
      onRefresh={ctx.onRefresh}
      onRun={() => {}}
      onOpenInBuild={() => chrome?.onOpenTask(task.id)}
    />
  );
}
