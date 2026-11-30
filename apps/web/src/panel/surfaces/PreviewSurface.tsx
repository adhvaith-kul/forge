import { useState } from 'react';
import { ExternalLink, Play, RotateCw, Square } from 'lucide-react';
import type { PreviewInfo } from '#shared';
import { LoadFailed } from '../../components/pr/LoadFailed.tsx';
import { Button, Dot, EmptyState, Tooltip, buttonClass } from '../../components/ui/index.ts';
import { ErrorNotice } from '../../components/views/common.tsx';
import { actionKey, previews, requests, setPreviewRunning, usePreview, useRequest } from '../../pr/data.ts';
import type { PanelContext } from '../types.ts';

const STATUS: Record<PreviewInfo['status'], { label: string; color: string }> = {
  starting: { label: 'Starting', color: 'var(--draft)' },
  running: { label: 'Running', color: 'var(--approved)' },
  stopped: { label: 'Stopped', color: 'var(--ink-3)' },
  failed: { label: 'Failed', color: 'var(--danger)' },
};

/** The project's app, run from the task's worktree. */
export default function PreviewSurface({ taskId, ctx }: { taskId: string; ctx: PanelContext }) {
  const loaded = usePreview(taskId);
  const key = actionKey('preview', taskId);
  const { pending, error } = useRequest(key);
  const [reloads, setReloads] = useState(0);
  const preview = loaded.value;
  const settings = ctx.project.settings.preview;
  const task = ctx.data.tasks.find((t) => t.id === taskId);
  const canStart = settings !== null && task?.worktreePath != null;

  if (preview === null) {
    return loaded.error === null ? (
      <p className="px-4 py-5 text-xs text-[var(--ink-3)]">Loading…</p>
    ) : (
      <LoadFailed className="m-3" message={loaded.error} onRetry={() => void previews.load(taskId)} />
    );
  }
  const status = STATUS[preview.status];
  const active = preview.status === 'starting' || preview.status === 'running';
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-10 shrink-0 items-center gap-1 border-b border-[var(--line)] px-3 text-xs">
        <span role="status" className="inline-flex shrink-0 items-center gap-1.5 text-[var(--ink-2)]">
          <Dot color={status.color} />
          {status.label}
        </span>
        {settings && (
          <span className="ml-2 min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--ink-3)]" title={preview.url ?? settings.path}>
            {settings.path}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center">
          {preview.url !== null && (
            <>
              <Tooltip label="Reload">
                <Button variant="ghost" size="icon-sm" aria-label="Reload preview" onClick={() => setReloads((n) => n + 1)}>
                  <RotateCw />
                </Button>
              </Tooltip>
              <Tooltip label="Open in browser">
                <a href={preview.url} target="_blank" rel="noreferrer" aria-label="Open in browser" className={buttonClass('ghost', 'icon-sm')}>
                  <ExternalLink />
                </a>
              </Tooltip>
            </>
          )}
          {active ? (
            <Button size="sm" className="ml-1" disabled={pending} onClick={() => void setPreviewRunning(taskId, false)}>
              <Square />
              {pending ? 'Stopping…' : 'Stop'}
            </Button>
          ) : (
            <Button size="sm" className="ml-1" disabled={pending || !canStart} onClick={() => void setPreviewRunning(taskId, true)}>
              <Play />
              {pending ? 'Starting…' : 'Start'}
            </Button>
          )}
        </span>
      </div>
      <ErrorNotice className="m-3 mb-0" message={error} onDismiss={() => requests.dismiss(key)} />
      {preview.status === 'running' && preview.url !== null ? (
        <iframe
          key={`${preview.url} ${preview.startedAt} ${reloads}`}
          title="App preview"
          src={preview.url}
          sandbox="allow-scripts allow-forms allow-same-origin allow-popups"
          referrerPolicy="no-referrer"
          className="min-h-0 w-full flex-1 border-0 bg-white"
        />
      ) : preview.status === 'stopped' ? (
        <EmptyState className="flex-1" title="The app is not running">
          {canStart ? null : settings === null ? 'Set a preview command in Settings.' : 'This task has no worktree.'}
        </EmptyState>
      ) : (
        <Output preview={preview} />
      )}
    </div>
  );
}

/** Why it failed, and what the app wrote. */
function Output({ preview }: { preview: PreviewInfo }) {
  return (
    <div data-panel-scroll className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
      {preview.error !== null && <p className="mb-2 text-xs text-[var(--danger)] [overflow-wrap:anywhere]">{preview.error}</p>}
      <pre aria-label="Output" className="whitespace-pre-wrap font-mono text-[12px] leading-[18px] text-[var(--ink-2)] [overflow-wrap:anywhere]">
        {preview.lines.join('\n')}
      </pre>
    </div>
  );
}
