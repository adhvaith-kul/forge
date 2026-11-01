// A reply's activity: one row per tool call, read as "Edited Recipe planner design › Week → v2", with its status, its
// duration and a Details disclosure holding the raw arguments and result; the reasoning folded into one Thinking row.
// Labels are built on the server by each tool's describe() from its structured arguments (server/core/toolLabel.ts);
// nothing here interprets text. Rows recorded before labels existed show the tool name and raw arguments, as before.
// Live inside a running reply, and afterwards behind the reply's one-line summary ("Ran 2 commands, read 3 items ▸",
// activitySummary.ts) above its text.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ActivityEntry, ToolLabel, ToolLink } from '../types.ts';
import { Button, Icon, LinkButton, SectionHeader, cx } from '../ui/index.ts';
import {
  attempt, loadRunActivity, openDocVersion, openKnowledgeItem, openMessage, openMockup, openRoadmapItem, openSpecLink, openTicket, useStore,
} from '../store.ts';
import '../styles/activity.css';

const NO_ENTRIES: ActivityEntry[] = [];

/** The entries in order: tool calls as rows (each with its result), all reasoning as one Thinking row where it began. */
export function ActivityList({ entries, live }: { entries: ActivityEntry[]; live?: boolean }) {
  const results = new Map(entries.filter(e => e.kind === 'tool_result' && e.callId).map(e => [e.callId!, e]));
  const calls = new Set(entries.filter(e => e.kind === 'tool_call').map(e => e.callId));
  const reasoning = entries.filter(e => e.kind === 'reasoning' && e.text?.trim());
  // Still thinking: the newest entry of a live reply is reasoning.
  const thinking = !!live && entries.at(-1)?.kind === 'reasoning';
  return (
    <ol className="act-list" aria-live={live ? 'polite' : undefined}>
      {entries.map(e => {
        if (e.kind === 'reasoning') return e === reasoning[0] ? <ThinkingRow key={e.seq} parts={reasoning} live={thinking} /> : null;
        if (e.kind === 'tool_call') {
          const result = e.callId ? results.get(e.callId) : undefined;
          return e.label ? <ToolRow key={e.seq} call={e} result={result} live={live} /> : <RawToolRow key={e.seq} call={e} result={result} live={live} />;
        }
        // A result shows with its call; one without a matching call (not expected) is listed on its own.
        if (e.kind === 'tool_result') return calls.has(e.callId) ? null : <RawToolRow key={e.seq} result={e} />;
        // Text the reply wrote before a tool call ("Now the steps…"); the message body is what it wrote after the last call.
        if (e.kind === 'narration') return <li key={e.seq} className="act-note">{e.text}</li>;
        return <li key={e.seq} className="act-note">{e.text}</li>;
      })}
    </ol>
  );
}

/** All of the reply's reasoning, folded: the first line as a preview; open, every passage in full. */
function ThinkingRow({ parts, live }: { parts: ActivityEntry[]; live: boolean }) {
  const [open, setOpen] = useState(false);
  const latest = (live ? parts.at(-1) : parts[0])?.text?.trim() ?? '';
  const preview = (live ? latest.split('\n').filter(Boolean).at(-1) : latest.split('\n')[0]) ?? '';
  return (
    <li className={cx('act-row', 'act-thinking', open && 'is-open')}>
      <div className="act-line">
        <span className="act-mark" aria-hidden="true">{live ? <span className="spinner" /> : <Icon name="brief" size={14} />}</span>
        <Button variant="more" size="sm" className="act-thinking-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {live ? 'Thinking…' : 'Thinking'}
        </Button>
        {!open && <span className="act-preview">{preview}</span>}
        {parts.length > 1 && <span className="act-time">{parts.length} passages</span>}
      </div>
      {open && (
        <div className="act-reasoning">
          {parts.map(p => <p key={p.seq}>{p.text?.trim()}</p>)}
        </div>
      )}
    </li>
  );
}

type RowState = 'running' | 'done' | 'failed' | 'unfinished';
const stateOf = (result: ActivityEntry | undefined, live?: boolean): RowState =>
  result ? (result.ok === false ? 'failed' : 'done') : live ? 'running' : 'unfinished';

/** The status mark at the start of a row. */
function Mark({ state }: { state: RowState }) {
  return (
    <span className={cx('act-mark', `is-${state}`)}>
      {state === 'running' ? <span className="spinner" aria-hidden="true" />
        : state === 'done' ? <Icon name="check" size={14} />
          : state === 'failed' ? <Icon name="close" size={14} />
            : <Icon name="minus" size={14} />}
      <span className="sr-only">{STATE_WORD[state]}</span>
    </span>
  );
}
const STATE_WORD: Record<RowState, string> = { running: 'Running:', done: 'Done:', failed: 'Failed:', unfinished: 'No result:' };

/** One tool call: verb + object (+ link) from its label, status, duration, and its raw data behind Details. */
function ToolRow({ call, result, live }: { call: ActivityEntry; result?: ActivityEntry; live?: boolean }) {
  const [open, setOpen] = useState(false);
  const state = stateOf(result, live);
  // The result's label carries the outcome (the version written, the item created); the call's is the fallback.
  const l: ToolLabel = result?.label ?? call.label!;
  const verb = state === 'running' ? l.forms[1] : state === 'done' ? l.forms[2] : l.forms[0];
  const time = duration(call.createdAt, result?.createdAt);
  return (
    <li className={cx('act-row', `is-${state}`, open && 'is-open')}>
      <div className="act-line">
        <Mark state={state} />
        <span className="act-text">
          <span className="act-verb">{verb}</span>
          {l.noun && <span className="act-noun">{l.noun}</span>}
          {l.object && <ObjectName label={l} />}
          {l.detail && <span className="act-detail">{l.detail}</span>}
          {l.note && <span className="act-summary" data-tip={l.note}>— {l.note}</span>}
        </span>
        {state === 'failed' && <span className="act-failed">Failed</span>}
        {state === 'unfinished' && <span className="act-time" data-tip="The reply ended before this call returned">No result</span>}
        {time && <span className="act-time" data-tip="Time until the result came back">{time}</span>}
        <Button variant="more" size="sm" className="act-details-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}
          aria-label={`Details: ${verb} ${l.object ?? ''}`.trim()}>Details</Button>
      </div>
      {open && <Details call={call} result={result} />}
    </li>
  );
}

/** The label's object: a link when it names an app target (or a web address), else plain text. */
function ObjectName({ label: l }: { label: ToolLabel }) {
  const cls = cx('act-object', l.mono && 'is-mono');
  const link = l.link;
  if (!link) return <span className={cls}>{l.object}</span>;
  if (link.kind === 'url') {
    return <a className={cx(cls, 'is-link')} href={link.href} target="_blank" rel="noreferrer noopener" data-tip={link.href}>{l.object}</a>;
  }
  return (
    <LinkButton look="block" className={cx(cls, 'is-link')} data-tip={LINK_TIP[link.kind]} onClick={() => openLink(link)}>{l.object}</LinkButton>
  );
}
const LINK_TIP: Record<ToolLink['kind'], string> = {
  document: 'Open this document', mockup: 'Open this screen in Design', roadmap: 'Open this item on the roadmap', knowledge: 'Open in Knowledge',
  message: 'Go to this message', ticket: 'Open this ticket', url: 'Open in the browser',
};
/** Each link kind opens its target through the store action the rest of the app uses for it. */
function openLink(link: ToolLink) {
  switch (link.kind) {
    case 'document': return void (link.versionId ? openDocVersion(link.documentId, link.versionId) : openSpecLink(link.documentId, link.section));
    case 'mockup': return openMockup(link.documentId, link.screen, link.version);
    case 'roadmap': return openRoadmapItem(link.itemId);
    case 'knowledge': return openKnowledgeItem(link.id);
    case 'message': return void attempt(() => openMessage(link.id));
    case 'ticket': return openTicket(link.id);
    case 'url': return;
  }
}

/** A row recorded before labels (or a result without its call): the tool name and its raw arguments, as stored. */
function RawToolRow({ call, result, live }: { call?: ActivityEntry; result?: ActivityEntry; live?: boolean }) {
  const [open, setOpen] = useState(false);
  const state = stateOf(result, live);
  return (
    <li className={cx('act-row', 'is-raw', `is-${state}`, open && 'is-open')}>
      <div className="act-line">
        <Mark state={state} />
        <span className="act-text">
          <span className="act-object is-mono">{call?.name ?? 'Tool result'}</span>
          {call?.args && call.args !== '{}' && <span className="act-raw-args">{call.args}</span>}
        </span>
        {state === 'failed' && <span className="act-failed">Failed</span>}
        {(call?.args || result?.text) && (
          <Button variant="more" size="sm" className="act-details-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>Details</Button>
        )}
      </div>
      {open && <Details call={call} result={result} />}
    </li>
  );
}

/** The raw data of a call: each argument (cut fields say so, with their full length) and the result text. */
function Details({ call, result }: { call?: ActivityEntry; result?: ActivityEntry }) {
  const input = call?.input;
  const fields = input && typeof input === 'object' && !Array.isArray(input) ? Object.entries(input as Record<string, unknown>) : undefined;
  return (
    <div className="act-details">
      {call?.name && <p className="act-details-tool">Tool <code>{call.name}</code></p>}
      {fields ? (
        fields.length ? (
          <dl className="act-kv">
            {fields.map(([k, v]) => (
              <div key={k} className="act-kv-row">
                <dt>{k}</dt>
                <dd><pre>{typeof v === 'string' ? v : JSON.stringify(v, null, 2)}</pre>{cutNote(call?.cut, k, v)}</dd>
              </div>
            ))}
          </dl>
        ) : <p className="act-details-empty">No arguments.</p>
      ) : input !== undefined ? <pre className="act-pre">{typeof input === 'string' ? input : JSON.stringify(input, null, 2)}</pre>
        : call?.args ? <pre className="act-pre">{call.args}{call.args.length >= 500 ? '…' : ''}</pre> : null}
      {result?.text !== undefined && (
        <>
          <p className="act-details-head">{result.ok === false ? 'Error' : 'Result'}</p>
          <pre className={cx('act-pre', result.ok === false && 'is-error')}>{result.text || '(empty)'}</pre>
          {result.textLength && <p className="act-cut">Showing the first {result.text.length.toLocaleString()} of {result.textLength.toLocaleString()} characters.</p>}
        </>
      )}
    </div>
  );
}

/** For an argument the server cut (cut = field path → full length; -1 = nested too deeply): what is shown of it. */
function cutNote(cut: Record<string, number> | undefined, key: string, value: unknown) {
  if (!cut) return null;
  const mine = Object.entries(cut).filter(([p]) => p === key || p.startsWith(`${key}.`));
  if (!mine.length) return null;
  return (
    <p className="act-cut">
      {mine.map(([p, n]) => n < 0 ? `${p}: nested too deeply to store`
        : p === key && typeof value === 'string' ? `Showing the first ${value.length.toLocaleString()} of ${n.toLocaleString()} characters.`
          : `${p}: cut, ${n.toLocaleString()} characters in full`).join(' · ')}
    </p>
  );
}

/** "0.4 s", "12 s", "1 min 05 s" between two stored times; nothing when either is missing or under 0.1 s. */
export function duration(from?: string, to?: string): string {
  if (!from || !to) return '';
  const ms = Date.parse(to) - Date.parse(from);
  if (!Number.isFinite(ms) || ms < 100) return '';
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, '0')} s`;
}

/** Inside a running reply: the activity as it streams. Keeps the newest row in view. Stop is on the reply's row. */
export function LiveActivity({ runId }: { runId: string }) {
  const entries = useStore(s => s.activity[runId] ?? NO_ENTRIES);
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => { if (pinned.current && box.current) box.current.scrollTop = box.current.scrollHeight; }, [entries]);
  if (!entries.length) return null;
  const steps = entries.filter(e => e.kind === 'tool_call').length;
  return (
    <section className="act act-live" aria-label="Activity: reasoning and tool calls">
      <SectionHeader as="h4" title="Activity" count={steps || null} />
      <div className="act-scroll" ref={box}
        onScroll={e => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24; }}>
        <ActivityList entries={entries} live />
      </div>
    </section>
  );
}

/** On a finished reply, under its summary line when that is open: the stored activity (loaded once). */
export function ActivityPanel({ runId }: { runId: string }) {
  const entries = useStore(s => s.activity[runId]);
  useEffect(() => { if (!entries) void attempt(() => loadRunActivity(runId)); }, [entries, runId]);
  return (
    <section className="act" aria-label="Activity: reasoning and tool calls">
      {entries ? <div className="act-scroll"><ActivityList entries={entries} /></div> : <p className="hint">Loading…</p>}
    </section>
  );
}
