import { memo, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { ArrowDown } from 'lucide-react';
import { useStickyFollow } from '@namay-foundry/chat';
import { CopyButton } from '../../components/CopyButton.tsx';
import { LoadFailed } from '../../components/pr/LoadFailed.tsx';
import { Button, Tooltip, cn } from '../../components/ui/index.ts';
import { plural } from '../../components/views/common.tsx';
import { taskLogs, useTaskLog } from '../../pr/data.ts';
import { logAsText, logRows, logTime, runLabel, type LogRow } from '../../pr/runLog.ts';
import { FOLLOW_PX } from '../../shell/follow.ts';

const LEVEL = { info: 'text-[var(--ink-2)]', warn: 'text-[var(--draft)]', error: 'text-[var(--danger)]' } as const;
/** Older events are asked for before the top is reached. */
const OLDER_PX = 200;

/** Everything a task's runs did, as it happens. */
export default function LogSurface({ taskId }: { taskId: string }) {
  const log = useTaskLog(taskId);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rows = useMemo(() => logRows(log.events), [log.events]);
  const { isFollowing: following, jumpToBottom: scrollToBottom } = useStickyFollow(scrollRef, [rows], { resetKey: taskId, threshold: FOLLOW_PX });
  const first = log.events[0]?.seq ?? 0;
  /** Where the oldest row was, so rows added above it do not move what is being read. */
  const kept = useRef<{ first: number; height: number } | null>(null);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const before = kept.current;
    if (before && before.first > first && !following) el.scrollTop += el.scrollHeight - before.height;
    kept.current = { first, height: el.scrollHeight };
  });

  function loadOlder() {
    if (!log.complete && log.error === null) void taskLogs.loadOlder(taskId);
  }

  // A page that does not fill the view has nothing to scroll: the one before it is needed too.
  useEffect(() => {
    const el = scrollRef.current;
    if (el && log.loaded && !log.loadingOlder && el.scrollHeight <= el.clientHeight) loadOlder();
  });

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--line)] pl-4 pr-2 text-xs text-[var(--ink-3)]">
        <span className="flex-1 tabular-nums">
          {plural(log.events.length, 'event')}
          {!log.complete && log.loaded && ' loaded'}
        </span>
        <CopyButton text={logAsText(log.events)} label="Copy the run log" />
      </div>
      {log.error !== null && <LoadFailed className="m-3 mb-0" message={log.error} onRetry={() => void taskLogs.retry(taskId)} />}
      <div
        ref={scrollRef}
        data-panel-scroll="end"
        role="log"
        aria-label="Run log"
        tabIndex={0}
        onScroll={(e) => {
          if (e.currentTarget.scrollTop < OLDER_PX) loadOlder();
        }}
        className="min-h-0 flex-1 overflow-y-auto px-4 py-3 font-mono text-[12px] leading-[18px] outline-none [overflow-anchor:none]"
      >
        <div>
          {log.loadingOlder && <p className="pb-2 text-[var(--ink-3)]">Loading older events…</p>}
          {rows.map((row) =>
            row.type === 'run' ? <RunRow key={row.key} run={row.run} /> : <EventRow key={row.key} at={row.at} level={row.level} kind={row.kind} text={row.text} />,
          )}
          {log.loaded && rows.length === 0 && <p className="text-[var(--ink-3)]">Nothing was recorded.</p>}
        </div>
      </div>
      {!following && rows.length > 0 && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <Tooltip label="Scroll to bottom" side="top">
            <Button size="icon" aria-label="Scroll to bottom" className="pointer-events-auto rounded-full shadow-[var(--shadow-pop)]" onClick={scrollToBottom}>
              <ArrowDown />
            </Button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}

const RunRow = memo(function RunRow({ run }: { run: number }) {
  return (
    <div className="flex items-center gap-2 pb-1 pt-3 text-[11px] text-[var(--ink-3)] first:pt-0">
      <span>{runLabel(run)}</span>
      <span aria-hidden className="h-px flex-1 bg-[var(--line)]" />
    </div>
  );
});

// A log can be thousands of rows long, and grows one row at a time.
const EventRow = memo(function EventRow({ at, level, kind, text }: Pick<Extract<LogRow, { type: 'event' }>, 'at' | 'level' | 'kind' | 'text'>) {
  return (
    <div className="grid grid-cols-[64px_minmax(0,1fr)] gap-x-2">
      <time dateTime={at} title={new Date(at).toLocaleString()} className="tabular-nums text-[var(--ink-3)]">
        {logTime(at)}
      </time>
      <span className={cn('whitespace-pre-wrap [overflow-wrap:anywhere]', kind === 'tool' && level === 'info' ? 'text-[var(--ink-3)]' : LEVEL[level])}>{text}</span>
    </div>
  );
});
