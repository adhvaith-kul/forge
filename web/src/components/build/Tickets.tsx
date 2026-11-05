// Build › Tickets (the default view): every ticket on the left, grouped Needs you / Running / Queued / Done by fixed rules
// (buildModel.ts), and one ticket on the right (TicketView). With no ticket open, the right side lists what needs the owner
// in Build (the Inbox's Build items, one definition everywhere). J / K open the next / previous ticket in list order (the
// ticket header's 1 / n ↑↓ stepper, Linear's); Esc closes the ticket and shows that list again. The list column is 320px
// (--panel-w); the "Needs you" group is the list's only needs count (G15).
import { useEffect, useMemo, useRef, useState } from 'react';
import { openTicket, useStore } from '../../store.ts';
import type { AgentNode, InboxItem, Ticket } from '../../types.ts';
import { InboxList } from '../Inbox.tsx';
import { EmptyState, FileIcon, RowButton, SectionHeader, StateGlyph, cx } from '../../ui/index.ts';
import { stepKind, ticketKind, type FileIconKind } from '../../fileIcons.ts';
import { indexTree } from '../Roadmap.tsx';
import { is } from '../../shortcuts.ts';
import { hasOpenLayer } from '../../ui/overlay/layers.ts';
import { BUCKET_TITLE, STALE_AFTER_MS, isStale, ticketGroups, type TicketRow } from '../../buildModel.ts';
import { PAUSE_LABEL, PHASE_LABEL, WorkModeOff, elapsed, useNow } from './shared.tsx';
import { agentName } from '../../teamModel.ts';
import { TicketView, type TicketNav } from './TicketView.tsx';

const NO_TICKETS: Ticket[] = [];
const NO_NODES: AgentNode[] = [];
const NO_ITEMS: InboxItem[] = [];

/** "4m" / "2h" / "3d" (whole units, fixed thresholds; "now" under a minute). */
function ago(ms: number): string {
  const m = Math.max(0, Math.floor(ms / 60_000));
  if (m < 1) return 'now';
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}
/** Running time on a row: seconds under a minute, then whole minutes, then hours and minutes. */
function span(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** The ticket's place in the list's order (the shown rows, filter applied) and its neighbours; null when filtered out. */
function nav(order: string[], id: string): TicketNav | null {
  const i = order.indexOf(id);
  return i < 0 ? null : { index: i, total: order.length, prev: order[i - 1] ?? null, next: order[i + 1] ?? null };
}

export function TicketsView() {
  const tickets = useStore(s => s.work?.tickets) ?? NO_TICKETS;
  const nodes = useStore(s => s.work?.agents?.nodes) ?? NO_NODES;
  const items = useStore(s => s.inbox?.items) ?? NO_ITEMS;
  const open = useStore(s => s.workTicket);
  const workMode = useStore(s => s.work?.agents?.workMode ?? false);
  const [filter, setFilter] = useState('');
  const groups = useMemo(() => ticketGroups(tickets, nodes, items), [tickets, nodes, items]);
  // A case-insensitive substring of the title (explicit; no ranking).
  const q = filter.trim().toLowerCase();
  const shown = useMemo(() => groups.map(g => ({ ...g, rows: q ? g.rows.filter(r => r.ticket.title.toLowerCase().includes(q)) : g.rows })).filter(g => g.rows.length), [groups, q]);
  const order = useMemo(() => shown.flatMap(g => g.rows.map(r => r.ticket.id)), [shown]);
  const buildItems = items.filter(i => i.stage === 'build');
  const now = useNow(groups.some(g => g.bucket === 'running'));
  const ticket = open ? tickets.find(t => t.id === open) : undefined;
  const list = useRef<HTMLElement>(null);

  // J / K anywhere on the page except in a text field: the next / previous ticket in list order.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"], [role="listbox"]'))) return;
      if (is('view.close', e) && open && !e.defaultPrevented && !hasOpenLayer()) { e.preventDefault(); openTicket(null); return; }
      const step = is('build.next', e) ? 1 : is('build.prev', e) ? -1 : 0;
      if (!step || !order.length) return;
      e.preventDefault();
      const i = open ? order.indexOf(open) : -1;
      const to = order[Math.min(order.length - 1, Math.max(0, i < 0 ? 0 : i + step))];
      openTicket(to, { replace: true });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [order, open]);
  useEffect(() => { if (open) list.current?.querySelector(`[data-ticket="${CSS.escape(open)}"]`)?.scrollIntoView({ block: 'nearest' }); }, [open]);

  return (
    <div className="bt">
      <nav className="bt-list" aria-label="Tickets" ref={list}>
        <div className="bt-filter">
          <input className="control" type="search" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter tickets" aria-label="Filter tickets by title" />
        </div>
        <div className="bt-scroll">
          {tickets.length === 0 && (workMode
            ? <p className="hint bt-empty">No tickets yet. The CTO creates one for each <strong>Ready</strong> roadmap step.</p>
            : <WorkModeOff className="bt-empty" then="Once it is on, the CTO creates a ticket for each Ready roadmap step." />)}
          {tickets.length > 0 && shown.length === 0 && <p className="hint bt-empty">No ticket title contains “{filter.trim()}”.</p>}
          {shown.map(g => (
            <section key={g.bucket} className="bt-group" aria-label={`${BUCKET_TITLE[g.bucket]}: ${g.rows.length}`}>
              <h3 className={cx('bt-group-head', g.bucket === 'needs' && 'is-attention')}>{BUCKET_TITLE[g.bucket]}<span className="bt-group-count">{g.rows.length}</span></h3>
              <ul>{g.rows.map(r => <li key={r.ticket.id}><Row r={r} selected={open === r.ticket.id} now={now} /></li>)}</ul>
            </section>
          ))}
        </div>
      </nav>
      <section className="bt-detail" aria-label={ticket ? 'Ticket' : 'Waiting for you in Build'}>
        {ticket ? <TicketView key={ticket.id} t={ticket} nav={nav(order, ticket.id)} />
          : open ? <EmptyState icon="search" title="Ticket not found">It is not part of this project.</EmptyState>
            : (
              <div className="bt-overview">
                <SectionHeader as="h2" title="Waiting for you" count={buildItems.length || null} meta="Inbox items in Build" />
                <InboxList stage="build" emptyText="Merges to approve, the CTO's questions, agents waiting for input and escalations appear here." />
              </div>
            )}
      </section>
    </div>
  );
}

/**
 * A ticket's file icon: a docs ticket is a docs ticket; a step ticket takes its roadmap step's kind (UI, technical design,
 * task — looked up by the ticket's roadmapItemId), or the plain ticket icon while the roadmap is not loaded.
 */
function useTicketKind(t: Ticket): FileIconKind {
  const tree = useStore(s => s.roadmap?.tree);
  const index = useMemo(() => indexTree(tree ?? []), [tree]);
  if (t.kind === 'docs') return ticketKind('docs');
  const node = index.get(t.roadmapItemId)?.node;
  return node ? stepKind(node) : ticketKind(t.kind);
}

/**
 * One ticket: state glyph, title; below, its Needs you status (else the active agent), its output and one time — the
 * last event's (amber when stale); how long the agent has run is in that time's tooltip.
 */
function Row({ r, selected, now }: { r: TicketRow; selected: boolean; now: number }) {
  const t = r.ticket;
  const kind = useTicketKind(t);
  const age = r.agent ? elapsed(r.agent, now) : null;
  const sinceLast = now - Date.parse(r.last);
  const stale = isStale(r.bucket, r.last, now);
  const glyph = r.bucket === 'done' ? (t.state.phase === 'cancelled' ? 'stopped' : 'done') : r.bucket === 'needs' ? 'attention' : r.bucket === 'running' ? 'running' : 'idle';
  // A Needs you row's status (amber, beside the row's amber dot) takes the first place on the second line: it says what
  // the ticket waits for, as its status (Linear's), instead of a word beside the title.
  const second = r.bucket === 'done'
    ? [t.state.phase === 'merged' ? 'merged' : 'cancelled', sinceLast < 60_000 ? 'just now' : `${ago(sinceLast)} ago`]
    : [r.word ? <strong className="bt-status">{r.word}</strong> : r.agent ? agentName(r.agent) : t.state.paused ? PAUSE_LABEL[t.state.paused.reason] : PHASE_LABEL[t.state.phase],
      t.state.output > 0 ? `output ${t.state.output}/3` : null];
  const eventTip = (stale ? `No recorded event for ${Math.round(STALE_AFTER_MS / 60_000)} minutes or more` : 'Time since the last recorded event on this ticket or its agents')
    + (r.agent && age !== null ? ` · ${agentName(r.agent)} has run for ${span(age)}` : '');
  return (
    <RowButton className={cx('bt-row', r.bucket === 'done' && 'is-muted')} data-ticket={t.id} current={selected} onClick={() => openTicket(t.id)}>
      <StateGlyph state={glyph} />
      <span className="bt-row-main">
        <span className="bt-row-line">
          <FileIcon kind={kind} />
          <span className="bt-title">{t.title}</span>
        </span>
        <span className="bt-row-meta">
          {second.filter(Boolean).map((s, i) => <span key={i}>{s}</span>)}
          {r.bucket !== 'done' && (
            <span className={cx(stale && 'is-stale')} data-tip={eventTip}>
              {sinceLast < 60_000 ? 'event now' : `event ${ago(sinceLast)} ago`}
            </span>
          )}
        </span>
      </span>
    </RowButton>
  );
}
