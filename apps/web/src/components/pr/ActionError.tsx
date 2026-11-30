import { taskActions, useTaskAction } from '../../pr/data.ts';
import type { TaskAction } from '../../shell/taskActions.ts';
import { ErrorNotice } from '../views/common.tsx';

/** Why the last thing asked of a task (or of an Inbox item) failed, unless something else says so. */
export function ActionError({ subject, except = null, className }: { subject: string; except?: TaskAction | null; className?: string }) {
  const { failed } = useTaskAction(subject);
  const message = failed !== null && failed.action !== except ? failed.message : null;
  return <ErrorNotice className={className} message={message} onDismiss={() => taskActions.dismiss(subject)} />;
}
