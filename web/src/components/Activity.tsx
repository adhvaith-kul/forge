// A reply's activity: reasoning text and tool calls/results exactly as the provider streamed them (never summarized or
// interpreted here). Live inside a running reply (with Stop), and afterwards behind a "Reasoning and activity (n)"
// disclosure on the message. Data: server/core/activity.ts.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ActivityEntry } from '../types.ts';
import { Button, SectionHeader, Status } from '../ui/index.ts';
import { api } from '../api.ts';
import { attempt, loadRunActivity, useStore } from '../store.ts';

const NO_ENTRIES: ActivityEntry[] = [];

/** The entries, in order; a tool call shows its result (✓/✗) when it arrives, with the result text on request. */
export function ActivityList({ entries, live }: { entries: ActivityEntry[]; live?: boolean }) {
  const results = new Map(entries.filter(e => e.kind === 'tool_result' && e.callId).map(e => [e.callId!, e]));
  const calls = new Set(entries.filter(e => e.kind === 'tool_call').map(e => e.callId));
  return (
    <ol className="act-list" aria-live={live ? 'polite' : undefined}>
      {entries.map(e => {
        if (e.kind === 'reasoning') return <li key={e.seq} className="act-reasoning">{e.text}</li>;
        if (e.kind === 'tool_call') return <ToolLine key={e.seq} call={e} result={e.callId ? results.get(e.callId) : undefined} live={live} />;
        // A result shows with its call; one without a matching call (not expected) is listed on its own.
        if (e.kind === 'tool_result') return calls.has(e.callId) ? null : <ToolLine key={e.seq} result={e} />;
        return <li key={e.seq} className="act-note">{e.text}</li>;
      })}
    </ol>
  );
}

function ToolLine({ call, result, live }: { call?: ActivityEntry; result?: ActivityEntry; live?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="act-tool">
      <div className="act-tool-line">
        <span className="act-tool-mark" aria-hidden="true">▸</span>
        <span className="act-tool-name">{call?.name ?? 'tool result'}</span>
        {call?.args && call.args !== '{}' && <span className="act-tool-args" data-tip={call.args}>{call.args}</span>}
        {result
          ? <Status kind={result.ok === false ? 'error' : 'approved'}>{result.ok === false ? '✗ error' : '✓'}</Status>
          : live && <Status kind="progress">running</Status>}
        {result?.text && <Button variant="more" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>Result</Button>}
      </div>
      {open && result?.text && <pre className="act-result">{result.text}</pre>}
    </li>
  );
}

/** Inside a running reply: the activity as it streams, with Stop in the header. Keeps the newest line in view. */
export function LiveActivity({ runId, onStop }: { runId: string; onStop: () => void }) {
  const entries = useStore(s => s.activity[runId] ?? NO_ENTRIES);
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => { if (pinned.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [entries]);
  if (!entries.length) return null;
  const n = entries.filter(e => e.kind !== 'truncated').length;
  return (
    <section className="act act-live" aria-label="Reasoning and activity">
      <SectionHeader as="h4" title="Reasoning and activity" count={n}
        actions={<Button variant="danger" size="sm" onClick={onStop}>Stop</Button>} />
      <div className="act-scroll" ref={box}
        onScroll={e => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
        <ActivityList entries={entries} live />
      </div>
    </section>
  );
}

/** On a finished reply: collapsed by default; the stored activity loads when opened. */
export function ActivityDisclosure({ runId, count }: { runId: string; count: number }) {
  const [open, setOpen] = useState(false);
  const entries = useStore(s => s.activity[runId]);
  useEffect(() => { if (open && !entries) void attempt(() => loadRunActivity(runId)); }, [open, entries, runId]);
  return (
    <section className="act" aria-label="Reasoning and activity">
      <Button variant="more" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>Reasoning and activity ({count})</Button>
      {open && (entries
        ? <div className="act-scroll"><ActivityList entries={entries} /></div>
        : <p className="hint">Loading…</p>)}
    </section>
  );
}

/** Stop the running reply (the same action as the message's Stop icon). */
export const stopRun = (runId: string) => () => void attempt(() => api.stopRun(runId));
