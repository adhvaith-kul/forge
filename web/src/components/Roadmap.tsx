// Project roadmap (docs/ORCHESTRATOR.md §2): shared pieces of the roadmap UI — fixed status words and glyphs, change
// wording, the change list with Undo, link rows and the edit/add forms. Plan (components/Plan.tsx) is the editor; the
// LEGACY side pane's Roadmap tab (Design room) lists only that discussion's changes and items.
import type React from 'react';
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.ts';
import {
  actorName, attempt, clearRoadmapFocus, loadRoadmap, openKnowledgeItem, openMessage, openRoadmapItem, openSpecLink, openStage, openTicket,
  toast, useStore,
} from '../store.ts';
import type { RoadmapEvent, RoadmapItem, RoadmapLevel, RoadmapLink, RoadmapNode, RoadmapStage, RoadmapStatus } from '../types.ts';
import { timeLabel } from '../lib.ts';
import { Button, EmptyState, RowButton, SectionHeader, LinkButton, ParticipantName, cx } from '../ui/index.ts';

// ------------------------------------------------------------------ fixed mappings

export const STATUS_LABEL: Record<RoadmapStatus, string> = {
  planned: 'Planned', specified: 'Specified', designed: 'Designed', ready: 'Ready', in_progress: 'In progress', in_review: 'In review', done: 'Done',
  dropped: 'Dropped',
};
/** The product stage of an item (server stageOf, a fixed table of status + hasUi). */
export const STAGE_LABEL: Record<RoadmapStage, string> = { define: 'Define', design: 'Design', plan: 'Plan', build: 'Build', done: 'Done', dropped: 'Dropped' };
/** Statuses before Ready: the forward moves out of these are gated (approvals). */
export const PRE_READY: RoadmapStatus[] = ['planned', 'specified', 'designed'];
export const LEVEL_LABEL: Record<RoadmapLevel, string> = { phase: 'Phase', feature: 'Feature', subfeature: 'Subfeature', step: 'Step' };
/** The level a new child gets (the server enforces exactly one level down). */
export const CHILD_LEVEL: Record<RoadmapLevel, RoadmapLevel | null> = { phase: 'feature', feature: 'subfeature', subfeature: 'step', step: null };

/**
 * Status → glyph (fixed mapping, also shown in the legend):
 *   phases       ● done · ◐ in progress or in review · ○ not started (planned, specified, designed, ready) · ✗ dropped
 *   other items  ✓ done (title struck through) · ◐ in progress or in review · ○ not started · ✗ dropped (struck through, muted)
 */
export function glyph(level: RoadmapLevel, s: RoadmapStatus): string {
  if (s === 'done') return level === 'phase' ? '●' : '✓';
  if (s === 'dropped') return '✗';
  if (s === 'in_progress' || s === 'in_review') return '◐';
  return '○';
}

// ------------------------------------------------------------------ tree helpers

export interface Place { node: RoadmapNode; parent: RoadmapNode | null; siblings: RoadmapNode[]; depth: number; phaseIndex: number }
export function indexTree(tree: RoadmapNode[]): Map<string, Place> {
  const map = new Map<string, Place>();
  const walk = (nodes: RoadmapNode[], parent: RoadmapNode | null, depth: number, phaseIndex: number) => {
    nodes.forEach((n, i) => {
      const pi = depth === 0 ? i : phaseIndex;
      map.set(n.id, { node: n, parent, siblings: nodes, depth, phaseIndex: pi });
      walk(n.children, n, depth + 1, pi);
    });
  };
  walk(tree, null, 0, 0);
  return map;
}
export function ancestors(id: string, index: Map<string, Place>): string[] {
  const out: string[] = [];
  let p = index.get(id)?.parent ?? null;
  while (p) { out.push(p.id); p = index.get(p.id)?.parent ?? null; }
  return out;
}

// ------------------------------------------------------------------ event wording

const quote = (t?: string) => `“${t ?? 'item'}”`;
export function describe(e: RoadmapEvent, titleOf: (id: string | null | undefined) => string | undefined): string {
  const a = e.after, b = e.before;
  const item = a ?? b;
  const title = quote(item?.title);
  const level = item ? LEVEL_LABEL[item.level].toLowerCase() : 'item';
  switch (e.action) {
    case 'create': return `added ${level} ${title}`;
    case 'update': {
      if (a && b && a.title !== b.title) return `renamed ${quote(b.title)} to ${quote(a.title)}`;
      const parts: string[] = [];
      if (a && b && a.summary !== b.summary) parts.push('summary');
      if (a && b && JSON.stringify(a.acceptance) !== JSON.stringify(b.acceptance)) parts.push('acceptance criteria');
      if (a && b && JSON.stringify(a.dependsOn) !== JSON.stringify(b.dependsOn)) parts.push('dependencies');
      if (a && b && a.hasUi !== b.hasUi) return `marked ${title} as ${a.hasUi ? 'having' : 'not having'} a UI`;
      if (a && b && a.needsTechDesign !== b.needsTechDesign) return `marked ${title} as ${a.needsTechDesign ? 'needing' : 'not needing'} a technical design`;
      return parts.length ? `edited the ${parts.join(' and ')} of ${title}` : `edited ${title}`;
    }
    case 'move':
      if (a && b && a.parentId !== b.parentId) return `moved ${title} under ${quote(titleOf(a.parentId) ?? 'another item')}`;
      return `reordered ${title}`;
    case 'status':
      return `marked ${title} ${STATUS_LABEL[a?.status ?? 'planned']}${b ? ` (was ${STATUS_LABEL[b.status]})` : ''}`;
    case 'link': {
      const added = (a?.links ?? []).find(l => !(b?.links ?? []).some(x => JSON.stringify(x) === JSON.stringify(l)));
      const what = !added ? 'evidence' : added.type === 'spec' ? 'a spec section' : added.type === 'design' ? 'a design' : added.type === 'tech' ? 'a technical design' : added.type === 'knowledge' ? 'a knowledge item'
        : added.type === 'message' ? 'a message' : `a ${added.type}`;
      return `linked ${what} to ${title}`;
    }
    case 'delete': return `removed ${level} ${title}`;
    case 'restore': return `restored ${title}`;
    case 'undo': return `undid a change to ${title}`;
    case 'ready_override': return `marked ${title} Ready without approval`;
  }
  return `${e.action} ${title}`;
}

// ------------------------------------------------------------------ entry points

/**
 * The side pane's Roadmap tab, narrowed to the open discussion: the roadmap changes its replies made (each with Undo;
 * a message's roadmap chip highlights that reply's) and the items created in it. The whole roadmap is edited in Plan.
 */
export function RoadmapTab() {
  const pid = useStore(s => s.activeProjectId);
  const did = useStore(s => s.selectedDiscussionId);
  const data = useStore(s => s.roadmap);
  const people = useStore(s => s.people);
  const focus = useStore(s => s.roadmapFocus);
  const [events, setEvents] = useState<RoadmapEvent[] | null>(null);
  const lastSeq = data?.lastSeq;
  useEffect(() => { if (!data) void loadRoadmap().catch(() => {}); }, [data]);
  useEffect(() => {
    if (!pid || !did) return;
    let live = true;
    void attempt(async () => { const r = await api.roadmapEventsForDiscussion(pid, did); if (live) setEvents(r.events); });
    return () => { live = false; };
  }, [pid, did, lastSeq]);
  const index = useMemo(() => indexTree(data?.tree ?? []), [data]);
  const titleOf = (id: string | null | undefined) => (id ? index.get(id)?.node.title : undefined);
  const items = useMemo(() => [...index.values()].map(p => p.node).filter(n => n.createdInDiscussion === did), [index, did]);
  if (!data || !events) return <div className="docs-body rm-pane"><EmptyState>Loading the roadmap…</EmptyState></div>;
  const focusIds = new Set(focus ? events.filter(e => e.runId === focus.runId).map(e => e.id) : []);
  return (
    <div className="docs-body rm-pane">
      {focus && (
        <div className="rm-focus" role="status">
          <span>Highlighting {focus.count} change{focus.count === 1 ? '' : 's'} from one reply</span>
          <span className="spacer" />
          <Button size="sm" onClick={clearRoadmapFocus}>Clear</Button>
        </div>
      )}
      {events.length > 0
        ? <EventList title="Changed in this chapter" count={events.length} events={events} people={people} titleOf={titleOf} index={index}
            onReveal={id => openRoadmapItem(id)} limit={8} highlight={focusIds} />
        : <EmptyState icon="branch" inline title="No roadmap changes in this chapter">Changes the agents make to the roadmap here appear in this list, each with Undo.</EmptyState>}
      {items.length > 0 && (
        <section className="rm-changes" aria-label="Items from this chapter">
          <SectionHeader title="Items from this chapter" count={items.length} />
          <ul className="rm-items">
            {items.map(n => (
              <li key={n.id}>
                <RowButton className="rm-item-row" onClick={() => openRoadmapItem(n.id)} data-tip={`${LEVEL_LABEL[n.level]} · ${STATUS_LABEL[n.effectiveStatus]} · open in Plan`}>
                  <span className="rm-ol-glyph" aria-hidden="true">{glyph(n.level, n.effectiveStatus)}</span>
                  <span className="rm-item-title">{n.title}</span>
                  <span className="rm-item-status">{STATUS_LABEL[n.effectiveStatus]}</span>
                </RowButton>
              </li>
            ))}
          </ul>
        </section>
      )}
      <div className="rm-add-row"><LinkButton size="sm" onClick={() => openStage('plan')}>Open the whole roadmap in Plan</LinkButton></div>
    </div>
  );
}

// ------------------------------------------------------------------ change lists

export function EventList({ title, count, events, people, titleOf, index, onReveal, limit, action, highlight }: {
  title: string; count?: number; events: RoadmapEvent[]; people: Record<string, { name: string; color: string }>;
  titleOf: (id: string | null | undefined) => string | undefined; index: Map<string, Place>; onReveal: (id: string) => void;
  limit?: number; action?: React.ReactNode; highlight?: ReadonlySet<string>;
}) {
  const [all, setAll] = useState(false);
  const newest = [...events].reverse();
  const shown = limit && !all ? newest.slice(0, limit) : newest;
  return (
    <section className="rm-changes" aria-label={title}>
      <SectionHeader title={title} count={count} actions={action} />
      <ul>
        {shown.map(e => <EventRow key={e.id} e={e} people={people} titleOf={titleOf} exists={index.has(e.itemId)} onReveal={onReveal} highlighted={highlight?.has(e.id)} />)}
      </ul>
      {limit && newest.length > limit && (
        <Button variant="more" size="sm" aria-expanded={all} onClick={() => setAll(v => !v)}>
          {all ? 'Show fewer' : `Show all ${newest.length}`}</Button>
      )}
    </section>
  );
}

export function EventRow({ e, people, titleOf, exists, onReveal, highlighted }: {
  e: RoadmapEvent; people: Record<string, { name: string; color: string }>; titleOf: (id: string | null | undefined) => string | undefined;
  exists: boolean; onReveal?: (id: string) => void; highlighted?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const tickets = useStore(s => s.roadmap?.tickets);
  const build = e.actor.startsWith('orchestrator:');
  const who = build ? 'Build' : actorName(e.actor, people);
  const color = people[e.actor]?.color;
  // Build's moves record their ticket explicitly (evidence.ticketId); the stored reason names it by id, so it is not shown.
  const ticketId = typeof e.evidence?.ticketId === 'string' ? e.evidence.ticketId : null;
  const ticket = ticketId ? Object.values(tickets ?? {}).find(t => t.id === ticketId) : undefined;
  const undo = async () => {
    setBusy(true);
    // The server refuses with a plain reason (e.g. the item changed afterwards); attempt() shows it as is.
    const ok = await attempt(() => api.undoRoadmapEvent(e.id));
    setBusy(false);
    if (ok) { toast('Undone', 'info'); void loadRoadmap().catch(() => {}); }
  };
  return (
    <li className={cx('rm-event', e.undoneBy && 'is-undone', highlighted && 'is-focus')}>
      <span className="rm-event-text">
        <ParticipantName color={color}>{who}</ParticipantName>{' '}
        {exists && onReveal
          ? <LinkButton wrap look="title" className="rm-event-what" onClick={() => onReveal(e.itemId)}>{describe(e, titleOf)}</LinkButton>
          : <span className="rm-event-what">{describe(e, titleOf)}</span>}
        {e.undoneBy && <span className="hint"> · undone</span>}
        {build && ticketId && <span className="hint"> · ticket {ticket
          ? <LinkButton onClick={() => openTicket(ticket.id)}>{ticket.title}</LinkButton> : 'in Build'}</span>}
        {!build && e.reason && e.action !== 'undo' && e.action !== 'restore' && <span className="rm-reason"> — {e.reason}</span>}
      </span>
      <span className="rm-event-side">
        <span className="rm-time" data-tip={new Date(e.at).toLocaleString()}>{timeLabel(e.at)}</span>
        {/* Undo only where the server accepts it now (Roadmap.undoable): the item's latest change, never Build's. */}
        {e.undoable && <Button size="sm" disabled={busy} onClick={() => void undo()}>Undo</Button>}
      </span>
    </li>
  );
}

/** Reorder among siblings: up places it after the sibling two above (or first); down after the next sibling. */
export const countDescendants = (n: RoadmapNode): number => n.children.reduce((k, c) => k + 1 + countDescendants(c), 0);

export async function move(place: Place, dir: -1 | 1) {
  const { node: n, siblings, parent } = place;
  const i = siblings.findIndex(x => x.id === n.id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= siblings.length) return;
  const afterId = dir < 0 ? (i >= 2 ? siblings[i - 2].id : null) : siblings[j].id;
  const ok = await attempt(() => api.moveRoadmapItem(n.id, { parentId: parent?.id ?? null, afterId }));
  if (ok) await loadRoadmap();
}

export function LinkRow({ link }: { link: RoadmapLink }) {
  const docs = useStore(s => s.docs);
  const kb = useStore(s => s.kb);
  if (link.type === 'spec' || link.type === 'design' || link.type === 'tech') {
    const doc = docs.find(d => d.id === link.ref);
    const newer = doc?.headNumber != null && link.version != null && doc.headNumber > link.version;
    return (
      <li>
        <LinkButton onClick={() => void openSpecLink(link.ref, link.section)}>
          {link.type === 'design' ? 'Design: ' : link.type === 'tech' ? 'Technical design: ' : ''}{doc?.title ?? (link.type === 'design' ? 'design' : link.type === 'tech' ? 'document' : 'Spec')}{link.section ? ` § ${link.section}` : ''}</LinkButton>
        {link.version != null && <span className="hint"> · version {link.version}{newer ? ` (now ${doc!.headNumber})` : ''}</span>}
        {link.note && <span className="hint"> — {link.note}</span>}
      </li>
    );
  }
  if (link.type === 'knowledge') {
    const k = kb.find(x => x.id === link.ref);
    return (
      <li>
        <LinkButton onClick={() => openKnowledgeItem(link.ref)}>Knowledge: {k?.title ?? 'item'}</LinkButton>
        {link.note && <span className="hint"> — {link.note}</span>}
      </li>
    );
  }
  if (link.type === 'message') {
    return (
      <li>
        <LinkButton onClick={() => void openMessage(link.ref)}>Open the message</LinkButton>
        {link.note && <span className="hint"> — {link.note}</span>}
      </li>
    );
  }
  return <li><span className="rm-link-static">{link.type}: {link.ref}</span>{link.note && <span className="hint"> — {link.note}</span>}</li>;
}

export function EditForm({ item, onDone }: { item: RoadmapItem; onDone: () => void }) {
  const [title, setTitle] = useState(item.title);
  const [summary, setSummary] = useState(item.summary);
  const [acceptance, setAcceptance] = useState(item.acceptance.join('\n'));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const list = acceptance.split('\n').map(x => x.trim()).filter(Boolean);
    const patch: { title?: string; summary?: string; acceptance?: string[] } = {};
    if (title.trim() !== item.title) patch.title = title.trim();
    if (summary !== item.summary) patch.summary = summary;
    if (JSON.stringify(list) !== JSON.stringify(item.acceptance)) patch.acceptance = list;
    if (!Object.keys(patch).length) { onDone(); return; }
    setBusy(true);
    const ok = await attempt(() => api.updateRoadmapItem(item.id, patch));
    setBusy(false);
    if (ok) { await loadRoadmap(); onDone(); }
  };
  return (
    <form className="rm-edit" onSubmit={e => { e.preventDefault(); if (title.trim()) void save(); }}
      onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onDone(); } }}>
      <label className="rm-field"><span>Title</span>
        <input className="control" autoFocus value={title} onChange={e => setTitle(e.target.value)} maxLength={200} /></label>
      <label className="rm-field"><span>Summary</span>
        <textarea className="control" rows={3} value={summary} onChange={e => setSummary(e.target.value)} /></label>
      <label className="rm-field"><span>Acceptance criteria <span className="hint">one per line</span></span>
        <textarea className="control" rows={4} value={acceptance} onChange={e => setAcceptance(e.target.value)} /></label>
      <div className="row">
        <span className="spacer" />
        <Button size="sm" onClick={onDone}>Cancel</Button>
        <Button variant="primary" size="sm" type="submit" loading={busy} disabled={!title.trim()}>Save</Button>
      </div>
    </form>
  );
}

export function AddForm({ label, placeholder, onAdd, onCancel }: { label: string; placeholder: string; onAdd: (title: string) => Promise<void>; onCancel: () => void }) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form className="inline-form rm-add" onSubmit={async e => {
      e.preventDefault();
      if (!title.trim()) return;
      setBusy(true);
      try { await onAdd(title.trim()); setTitle(''); } finally { setBusy(false); }
    }} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onCancel(); } }}>
      <input className="control" autoFocus value={title} onChange={e => setTitle(e.target.value)} placeholder={placeholder} aria-label={label} maxLength={200} />
      <Button size="sm" onClick={onCancel}>Cancel</Button>
      <Button variant="primary" size="sm" type="submit" loading={busy} disabled={!title.trim()}>Add</Button>
    </form>
  );
}
