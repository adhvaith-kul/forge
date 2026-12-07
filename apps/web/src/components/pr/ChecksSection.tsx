import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronRight, RefreshCw, RotateCcw } from 'lucide-react';
import { api } from '../../api.ts';
import type { ReviewVerdict, Task, VerificationResult } from '#shared';
import { CI_STATE, REVIEW_STATE, REVIEW_WORD, verificationState, type CheckState } from '../../pr/checks.ts';
import { actionKey, refreshTaskCi, requests, useFold, useLoad, useRequest, vaultKey, vaultOutput } from '../../pr/data.ts';
import { FAMILY_LABEL, FamilyIcon } from '../BrandIcons.tsx';
import { Button, cn, focusRing } from '../ui/index.ts';
import { plural } from '../views/common.tsx';
import { CHECK_STATE } from './checkIcons.tsx';
import { FindingRow } from './FindingRow.tsx';

/** The fold of one check or review, so a link to it can open it. */
export const checkFold = (id: string) => `check:${id}`;

/** One check or review; with a `body` it opens to it. */
function CheckRow({ id, pageKey, state, body, children }: { id: string; pageKey: string; state: CheckState; body: ReactNode; children: ReactNode }) {
  const [open, setOpen] = useFold(pageKey, checkFold(id), false);
  const meta = CHECK_STATE[state];
  const line = (
    <>
      <meta.Icon aria-label={meta.label} className="size-3.5 shrink-0" style={{ color: meta.color }} />
      <span className="flex min-w-0 flex-1 items-center gap-2.5">{children}</span>
    </>
  );
  const rowClass = 'flex min-h-9 w-full items-center gap-2.5 px-4 py-1.5 text-left text-xs';
  return (
    <li data-check={id} className="scroll-mt-12">
      {body === null ? (
        <div className={rowClass}>{line}</div>
      ) : (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={cn(rowClass, 'hover:bg-[var(--surface-hover)]', focusRing)}>
          {line}
          <ChevronRight aria-hidden className={cn('size-3.5 shrink-0 text-[var(--ink-3)] transition-transform duration-150', open && 'rotate-90')} />
        </button>
      )}
      {open && body !== null && <div className="border-t border-[var(--line)] bg-[var(--surface)] px-4 py-3 pl-[42px] text-xs">{body}</div>}
    </li>
  );
}

/** What a check wrote, read when it is opened. */
function CapturedOutput({ projectId, handle }: { projectId: string; handle: string }) {
  const key = vaultKey(projectId, handle);
  const output = useLoad(vaultOutput, key);
  if (output.value === null) {
    return output.error === null ? (
      <span className="text-[var(--ink-3)]">Loading output…</span>
    ) : (
      <span className="flex items-center gap-2 text-[var(--danger)]">
        {output.error}
        <Button size="sm" onClick={() => void vaultOutput.load(key)}>
          Retry
        </Button>
      </span>
    );
  }
  return <pre className="max-h-80 overflow-auto font-mono text-[11.5px] leading-[18px] text-[var(--ink-2)]">{output.value}</pre>;
}

export function ChecksSection({
  task,
  pageKey,
  onOpenLine,
}: {
  task: Task;
  pageKey: string;
  /** Goes to a line in Code; null when there is no diff. */
  onOpenLine: ((file: string, line: number) => void) | null;
}) {
  if (task.verifications.length + task.reviews.length === 0 && task.prNumber === null) {
    return <p className="text-xs text-[var(--ink-3)]">They run after the worker finishes.</p>;
  }
  return (
    <ul className="divide-y divide-[var(--line)] overflow-hidden rounded-lg border border-[var(--line)]">
      {task.prNumber !== null && <CiRow task={task} prNumber={task.prNumber} />}
      {task.verifications.map((v, i) => (
        <VerificationRow key={i} id={`v${i}`} pageKey={pageKey} check={v} projectId={task.projectId} />
      ))}
      {task.reviews.map((r, i) => (
        <CheckRow
          key={r.id}
          id={r.id}
          pageKey={pageKey}
          state={REVIEW_STATE[r.verdict]}
          body={<ReviewBody review={r} onOpenLine={onOpenLine} />}
        >
          <FamilyIcon family={r.reviewerFamily} className="size-3.5" />
          <span className="shrink-0 font-medium text-[var(--ink)]">{FAMILY_LABEL[r.reviewerFamily]}</span>
          <span className="min-w-0 truncate text-[var(--ink-3)]">
            <span className="font-mono">{r.reviewerModel}</span> {REVIEW_WORD[r.verdict]} · Intent {r.intentScore}/5 · Simplicity {r.simplicityScore}/5
            {i < task.reviews.length - 1 && ' · superseded'}
          </span>
          {r.findings.length > 0 && <span className="ml-auto shrink-0 text-[var(--ink-3)]">{plural(r.findings.length, 'finding')}</span>}
        </CheckRow>
      ))}
    </ul>
  );
}

/** GitHub's checks on the PR, as last read, and a way to read them again; when they failed, their logs and a rerun. */
function CiRow({ task, prNumber }: { task: Task; prNumber: number }) {
  const key = actionKey('ci', task.id);
  const { pending, error } = useRequest(key);
  const ci = CI_STATE[task.ciStatus];
  const meta = CHECK_STATE[ci.state];
  const failed = task.ciStatus === 'failed';
  const [logsOpen, setLogsOpen] = useState(false);
  const [rerun, setRerun] = useState<{ pending: boolean; error: string | null }>({ pending: false, error: null });
  // A task page can close while a rerun is answered: what comes back then is not set on it.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    if (!failed) setLogsOpen(false);
  }, [failed]);

  const rerunFailed = async () => {
    setRerun({ pending: true, error: null });
    try {
      await api.rerunTaskCi(task.id);
      if (mounted.current) setRerun({ pending: false, error: null });
    } catch (err) {
      if (mounted.current) setRerun({ pending: false, error: (err as Error).message || 'Could not rerun CI' });
    }
  };

  return (
    <li data-check="ci">
      <div className="flex min-h-9 w-full items-center gap-2.5 px-4 py-1.5 text-xs">
        <meta.Icon aria-label={meta.label} className="size-3.5 shrink-0" style={{ color: meta.color }} />
        <span className="shrink-0 font-medium text-[var(--ink)]">GitHub CI</span>
        <span className={cn('min-w-0 truncate', ci.state === 'fail' ? 'text-[var(--danger)]' : 'text-[var(--ink-3)]')}>
          {ci.word} on PR #{prNumber}
        </span>
        {error !== null && (
          <button type="button" title="Dismiss" onClick={() => requests.dismiss(key)} className={cn('min-w-0 truncate text-[var(--danger)]', focusRing)}>
            {error}
          </button>
        )}
        {rerun.error !== null && (
          <button type="button" title="Dismiss" onClick={() => setRerun({ pending: false, error: null })} className={cn('min-w-0 truncate text-[var(--danger)]', focusRing)}>
            {rerun.error}
          </button>
        )}
        <span className="-my-1 ml-auto flex shrink-0 items-center gap-1">
          {failed && (
            <>
              <Button variant="ghost" size="sm" className="h-6" aria-expanded={logsOpen} onClick={() => setLogsOpen(!logsOpen)}>
                <ChevronRight className={cn('transition-transform duration-150', logsOpen && 'rotate-90')} />
                {logsOpen ? 'Hide failing logs' : 'View failing logs'}
              </Button>
              <Button variant="ghost" size="sm" className="h-6" disabled={rerun.pending} onClick={() => void rerunFailed()}>
                <RotateCcw className={cn(rerun.pending && 'animate-spin')} />
                {rerun.pending ? 'Rerunning…' : 'Rerun failed CI'}
              </Button>
            </>
          )}
          <Button variant="ghost" size="sm" className="h-6" disabled={pending} onClick={() => void refreshTaskCi(task.id)}>
            <RefreshCw className={cn(pending && 'animate-spin')} />
            {pending ? 'Refreshing…' : 'Refresh'}
          </Button>
        </span>
      </div>
      {failed && logsOpen && (
        <div className="border-t border-[var(--line)] bg-[var(--surface)] px-4 py-3 pl-[42px] text-xs">
          <FailingLogs taskId={task.id} headSha={task.headSha} />
        </div>
      )}
    </li>
  );
}

type LogsState =
  | { status: 'loading' }
  | { status: 'error'; error: string }
  | { status: 'loaded'; logs: string; runIds: string[]; checkNames: string[] };

/** The last lines of the failed jobs of the PR's failing GitHub Actions checks, read when opened. */
/** The failing CI logs; read again when the PR's head changes (a reworked commit failing CI while this is open). */
function FailingLogs({ taskId, headSha }: { taskId: string; headSha: string | null }) {
  const [state, setState] = useState<LogsState>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setState({ status: 'loading' });
    api.getTaskCiLogs(taskId).then(
      (res) => current && setState({ status: 'loaded', logs: res.logs, runIds: res.runIds, checkNames: res.checkNames }),
      (err: unknown) => current && setState({ status: 'error', error: (err as Error).message || 'Could not read the CI logs' }),
    );
    return () => {
      current = false;
    };
  }, [taskId, headSha, attempt]);

  if (state.status === 'loading') return <span className="text-[var(--ink-3)]">Loading failing logs…</span>;
  if (state.status === 'error') {
    return (
      <span className="flex items-center gap-2 text-[var(--danger)]">
        {state.error}
        <Button size="sm" onClick={() => setAttempt(attempt + 1)}>
          Retry
        </Button>
      </span>
    );
  }
  if (state.runIds.length === 0) {
    return (
      <span className="text-[var(--ink-3)]">
        {state.checkNames.length === 0
          ? 'No check is failing on GitHub now.'
          : `${state.checkNames.join(', ')} ${state.checkNames.length === 1 ? 'is' : 'are'} not GitHub Actions, so GitHub has no logs for ${state.checkNames.length === 1 ? 'it' : 'them'}.`}
      </span>
    );
  }
  return (
    <div className="space-y-2">
      <p className="text-[var(--ink-3)]">
        Failing: {state.checkNames.join(', ')} · {plural(state.runIds.length, 'run')}
      </p>
      <pre className="max-h-80 overflow-auto font-mono text-[11.5px] leading-[18px] whitespace-pre text-[var(--ink-2)]">{state.logs}</pre>
    </div>
  );
}

function VerificationRow({ id, pageKey, check: v, projectId }: { id: string; pageKey: string; check: VerificationResult; projectId: string }) {
  const state = verificationState(v);
  return (
    <CheckRow id={id} pageKey={pageKey} state={state} body={v.vaultHandle ? <CapturedOutput projectId={projectId} handle={v.vaultHandle} /> : null}>
      <code className="shrink-0 font-mono text-[12px] text-[var(--ink)]">{v.command}</code>
      <span className={cn('min-w-0 truncate', state === 'fail' ? 'text-[var(--danger)]' : 'text-[var(--ink-3)]')} title={v.summary}>
        {v.summary}
      </span>
      {!v.skipped && <span className="ml-auto shrink-0 font-mono text-[11px] text-[var(--ink-3)]">{v.durationMs}ms</span>}
    </CheckRow>
  );
}

function ReviewBody({ review, onOpenLine }: { review: ReviewVerdict; onOpenLine: ((file: string, line: number) => void) | null }) {
  return (
    <div className="space-y-2">
      <p className="leading-relaxed text-[var(--ink-2)]">{review.summary}</p>
      {review.findings.length > 0 && (
        <ul className="space-y-1.5">
          {review.findings.map((f, i) => (
            <FindingRow key={i} finding={f} onOpenLine={onOpenLine} />
          ))}
        </ul>
      )}
    </div>
  );
}
