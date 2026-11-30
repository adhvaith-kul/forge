import { useEffect, useEffectEvent } from 'react';
import type { MergeStep, Task } from '#shared';
import { api } from '../../api.ts';
import { actionKey, requests, retryMergeStep, taskAction, useRequest, useTaskAction } from '../../pr/data.ts';
import { STEP_FAILED, mergeState } from '../../pr/page.ts';
import { Button, Notice } from '../ui/index.ts';
import { ErrorNotice } from '../views/common.tsx';

/** It is not known whether the task was merged, and a way to find out. `asksAtOnce`: also when it is opened. */
export function MergeUnknown({ task, onChecked, asksAtOnce = false, className }: { task: Task; onChecked: () => void; asksAtOnce?: boolean; className?: string }) {
  const { pending } = useTaskAction(task.id);
  const opened = useEffectEvent(() => {
    if (asksAtOnce && mergeState(task) === 'unknown') void check();
  });
  useEffect(() => opened(), [task.id]);
  if (mergeState(task) !== 'unknown') return null;

  async function check() {
    await taskAction(task.id, 'check', () => api.checkMerge(task.id));
    onChecked();
  }

  return (
    <Notice
      tone="draft"
      role="status"
      className={className}
      action={
        <Button size="sm" className="-my-1 h-6" disabled={pending !== null} onClick={() => void check()}>
          {pending === 'check' ? 'Checking…' : 'Check again'}
        </Button>
      }
    >
      It is not known whether this was merged: {task.mergeIntent!.problem}
    </Notice>
  );
}

/** What follows the merge and failed, each with a way to do it again. */
export function MergeStepsFailed({ task, className }: { task: Task; className?: string }) {
  const failed = task.mergeSteps.filter((s) => s.error !== null);
  return failed.map((step) => <StepFailed key={step.kind} taskId={task.id} step={step} className={className} />);
}

function StepFailed({ taskId, step, className }: { taskId: string; step: MergeStep; className?: string }) {
  const key = actionKey(`step ${step.kind}`, taskId);
  const { pending, error } = useRequest(key);
  return (
    <>
      <Notice
        tone="draft"
        className={className}
        action={
          <Button size="sm" className="-my-1 h-6" disabled={pending} onClick={() => void retryMergeStep(taskId, step.kind)}>
            {pending ? 'Retrying…' : 'Retry'}
          </Button>
        }
      >
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {STEP_FAILED[step.kind]}: {step.error}
        </span>
      </Notice>
      <ErrorNotice className={className} message={error} onDismiss={() => requests.dismiss(key)} />
    </>
  );
}
