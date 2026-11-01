// Project roadmap (docs/ORCHESTRATOR.md §2): a vertical rail of phases with a nested checklist of features,
// subfeatures and steps. Changes apply live (models edit through tools); the owner sees what changed since they last
// marked the roadmap seen, and can undo any change. Plan's Roadmap view (/p/<id>/plan) is the editor: the tree with the
// selected item in the shared SidePane (Plan's Room view is the Engineering room). A discussion's Roadmap tab lists only that discussion's changes and items.
import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { api } from '../api.ts';
import {
  actorName, attempt, clearRoadmapFocus, getState, setState, loadRoadmap, loadRoadmapEvents, markRoadmapSeen, openKnowledgeItem, openMessage,
  openRoadmapItem, openSpecLink, openStage, readPref, selectRoadmapItem, setRoadmapChangesOpen, setRoadmapStage, toast, useStore, writePref,
} from '../store.ts';
import {
  ROADMAP_STATUSES, type RoadmapEvent, type RoadmapItem, type RoadmapLevel, type RoadmapLink, type RoadmapNode, type RoadmapStage, type RoadmapStatus,
} from '../types.ts';
import { participantInk, timeLabel } from '../lib.ts';
import { Button, Checkbox, EmptyState, HelpPanel, HelpToggle, IconButton, RowButton, Segmented, Select, SidePane, confirmAction, cx, SectionHeader, LinkButton, ParticipantName, Tag, useSidePane, Twisty } from '../ui/index.ts';
import { scrollMotion } from '../theme.ts';
import { PlanViewSwitch } from './Chat.tsx';
import { is } from '../shortcuts.ts';

// ------------------------------------------------------------------ fixed mappings

export const STATUS_LABEL: Record<RoadmapStatus, string> = {
  planned: 'Planned', specified: 'Specified', designed: 'Designed', ready: 'Ready', in_progress: 'In progress', in_review: 'In review', done: 'Done',
  dropped: 'Dropped',
};
/** The product stage of an item (server stageOf, a fixed table of status + hasUi). */
export const STAGE_LABEL: Record<RoadmapStage, string> = { define: 'Define', design: 'Design', plan: 'Plan', build: 'Build', done: 'Done', dropped: 'Dropped' };
/** The same values as routes.ts PlanFilter. */
type StageFilter = 'all' | Exclude<RoadmapStage, 'dropped'>;
const STAGE_FILTERS: StageFilter[] = ['all', 'define', 'design', 'plan', 'build', 'done'];
/** Statuses before Ready: the forward moves out of these are gated (approvals). */
const PRE_READY: RoadmapStatus[] = ['planned', 'specified', 'designed'];
const LEVEL_LABEL: Record<RoadmapLevel, string> = { phase: 'Phase', feature: 'Feature', subfeature: 'Subfeature', step: 'Step' };
/** The level a new child gets (the server enforces exactly one level down). */
const CHILD_LEVEL: Record<RoadmapLevel, RoadmapLevel | null> = { phase: 'feature', feature: 'subfeature', subfeature: 'step', step: null };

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

interface Place { node: RoadmapNode; parent: RoadmapNode | null; siblings: RoadmapNode[]; depth: number; phaseIndex: number }
function indexTree(tree: RoadmapNode[]): Map<string, Place> {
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
function ancestors(id: string, index: Map<string, Place>): string[] {
  const out: string[] = [];
  let p = index.get(id)?.parent ?? null;
  while (p) { out.push(p.id); p = index.get(p.id)?.parent ?? null; }
  return out;
}

/** Only the branches that contain a leaf in `stage` (their ancestors kept for context). `all` keeps everything. */
function filterTree(tree: RoadmapNode[], stage: StageFilter): RoadmapNode[] {
  if (stage === 'all') return tree;
  const keep = (n: RoadmapNode): RoadmapNode | null => {
    if (!n.children.length) return n.stage === stage ? n : null;
    const children = n.children.map(keep).filter((c): c is RoadmapNode => c !== null);
    return children.length ? { ...n, children } : null;
  };
  return tree.map(keep).filter((n): n is RoadmapNode => n !== null);
}

interface Row { node: RoadmapNode; depth: number; prefix: string; lastPhase: boolean }
/** Visible rows in roadmap order, with box-drawing guides: the timeline rail, then one column per nesting level. */
function flatten(tree: RoadmapNode[], collapsed: Set<string>): Row[] {
  const rows: Row[] = [];
  tree.forEach((phase, pi) => {
    const lastPhase = pi === tree.length - 1;
    rows.push({ node: phase, depth: 0, prefix: '', lastPhase });
    const rail = lastPhase ? '   ' : '│  ';
    const walk = (nodes: RoadmapNode[], guides: string, depth: number) => {
      nodes.forEach((n, i) => {
        const last = i === nodes.length - 1;
        rows.push({ node: n, depth, prefix: rail + guides + (last ? '└─ ' : '├─ '), lastPhase });
        if (n.children.length && !collapsed.has(n.id)) walk(n.children, guides + (last ? '   ' : '│  '), depth + 1);
      });
    };
    if (!collapsed.has(phase.id)) walk(phase.children, '', 1);
  });
  return rows;
}

const bar = (done: number, total: number, cells = 8) => {
  const n = total ? Math.round((done / total) * cells) : 0;
  return ['━'.repeat(n), '─'.repeat(cells - n)] as const;
};

// ------------------------------------------------------------------ event wording

const quote = (t?: string) => `“${t ?? 'item'}”`;
function describe(e: RoadmapEvent, titleOf: (id: string | null | undefined) => string | undefined): string {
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

/** Full width in place of the discussion (/p/<project>/roadmap). */
export function RoadmapFull() {
  const project = useStore(s => s.projects.find(p => p.id === s.activeProjectId));
  const data = useStore(s => s.roadmap);
  const total = data?.tree.reduce((n, p) => n + p.progress.total, 0) ?? 0;
  const done = data?.tree.reduce((n, p) => n + p.progress.done, 0) ?? 0;
  return (
    <main className="chat rm-main" aria-label="Roadmap">
      <header className="chat-head">
        <IconButton label="Open sidebar" icon="menu" className="mobile-only" onClick={() => setState({ sidebarOpen: true })} />
        <div className="chat-title">
          <span className="group-title">Roadmap</span>
          {project && <span className="usage-sub">{project.name}{total > 0 && ` · ${done}/${total} done`}</span>}
        </div>
        {/* Plan's two views: the Engineering room and this roadmap (the same switch is in the room's header). */}
        <div className="head-right"><PlanViewSwitch value="roadmap" /></div>
      </header>
      <div className="page-scroll"><div className="page"><RoadmapBody /></div></div>
    </main>
  );
}

// ------------------------------------------------------------------ body

function RoadmapBody() {
  const pid = useStore(s => s.activeProjectId);
  const data = useStore(s => s.roadmap);
  const events = useStore(s => s.roadmapEvents);
  const focus = useStore(s => s.roadmapFocus);
  const selected = useStore(s => s.roadmapSelected);
  const people = useStore(s => s.people);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(readPref<string[]>(`roadmap.collapsed.${pid}`, [])));
  const [focusId, setFocusId] = useState<string | null>(null);
  const [addingPhase, setAddingPhase] = useState(false);
  // Shared with the other roadmap view and set by a Plan URL's ?stage= (store.roadmapStage, remembered per project).
  const stage = useStore(s => s.roadmapStage);
  const pickStage = (v: StageFilter) => setRoadmapStage(v);
  const changesOpen = useStore(s => s.roadmapChangesOpen);
  const [help, setHelp] = useState(false);
  // The selected item's details: the shared SidePane (Esc closes it and returns focus to the row; ⌥Enter widens it).
  const pane = useRef<HTMLDivElement>(null);
  const closePane = useCallback(() => {
    const was = getState().roadmapSelected;
    selectRoadmapItem(null);
    if (was) requestAnimationFrame(() => document.getElementById(`rm-${was}`)?.focus());
  }, []);
  const returnFocus = useCallback(() => { const was = getState().roadmapSelected; if (was) document.getElementById(`rm-${was}`)?.focus(); }, []);
  const { full: paneFull, toggleFull: togglePaneFull } = useSidePane({ open: !!selected, pane, onClose: closePane, onReturnFocus: returnFocus });

  useEffect(() => { if (!data) void loadRoadmap().catch(e => toast((e as Error).message)); }, [data]);

  const tree = data?.tree ?? [];
  const index = useMemo(() => indexTree(tree), [tree]);
  const shown = useMemo(() => filterTree(tree, stage), [tree, stage]);
  const rows = useMemo(() => flatten(shown, collapsed), [shown, collapsed]);
  const titleOf = (id: string | null | undefined) => (id ? index.get(id)?.node.title : undefined);
  const nextIds = useMemo(() => new Set((data?.nextUp ?? []).map(n => n.id)), [data]);
  const changed = useMemo(() => new Set((data?.unseen ?? []).map(e => e.itemId)), [data]);
  const focusEvents = useMemo(() => (focus && events ? events.filter(e => e.runId === focus.runId) : []), [focus, events]);
  const focused = useMemo(() => new Set(focusEvents.map(e => e.itemId)), [focusEvents]);

  const saveCollapsed = (next: Set<string>) => { setCollapsed(next); writePref(`roadmap.collapsed.${pid}`, [...next]); };
  const toggle = (id: string, open?: boolean) => {
    const next = new Set(collapsed);
    if (open ?? next.has(id)) next.delete(id); else next.add(id);
    saveCollapsed(next);
  };
  /** Show an item: expand its ancestors, open its details and scroll it into view. */
  const reveal = (id: string, select = true) => {
    const up = ancestors(id, index).filter(a => collapsed.has(a));
    if (up.length) { const next = new Set(collapsed); up.forEach(a => next.delete(a)); saveCollapsed(next); }
    if (select) selectRoadmapItem(id);
    setFocusId(id);
    requestAnimationFrame(() => document.getElementById(`rm-${id}`)?.scrollIntoView({ behavior: scrollMotion(), block: 'center' }));
  };

  // Opened from a message chip: bring the first changed item that still exists into view, once per focus.
  const shownFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!focus || shownFocus.current === focus.runId || !focusEvents.length) return;
    const first = [...index.keys()].find(id => focused.has(id));   // index is in roadmap order
    shownFocus.current = focus.runId;
    if (first) reveal(first, false);
  }, [focus, focusEvents]);

  // An item selected from outside (the sidebar outline, a message) is brought into view with its ancestors expanded.
  useEffect(() => { if (selected && index.has(selected)) reveal(selected, false); }, [selected, index.size]);

  // Item history needs the full event list; load it once details are shown (the selected item, or Next up).
  useEffect(() => { if ((selected || data?.nextUp.length) && !events) void loadRoadmapEvents().catch(() => {}); }, [selected, events, data]);

  if (!data) return <EmptyState>Loading the roadmap…</EmptyState>;

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const ids = rows.map(r => r.node.id);
    const cur = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-rm-id]')?.dataset.rmId ?? focusId ?? ids[0];
    const i = Math.max(0, ids.indexOf(cur ?? ''));
    const row = rows[i];
    const go = (j: number) => { const id = ids[Math.max(0, Math.min(ids.length - 1, j))]; setFocusId(id); document.getElementById(`rm-${id}`)?.focus(); };
    if (!row) return;
    const up = is('roadmap.moveUp', e);
    if (up || is('roadmap.moveDown', e)) {
      e.preventDefault();
      const place = index.get(row.node.id);
      if (place) void move(place, up ? -1 : 1).then(() => requestAnimationFrame(() => document.getElementById(`rm-${row.node.id}`)?.focus()));
      return;
    }
    if (is('tree.down', e)) { e.preventDefault(); go(i + 1); }
    else if (is('tree.up', e)) { e.preventDefault(); go(i - 1); }
    else if (is('tree.first', e)) { e.preventDefault(); go(0); }
    else if (is('tree.last', e)) { e.preventDefault(); go(ids.length - 1); }
    else if (is('tree.expand', e)) {
      if (row.node.children.length && collapsed.has(row.node.id)) { e.preventDefault(); toggle(row.node.id, true); }
      else if (row.node.children.length) { e.preventDefault(); go(i + 1); }
    } else if (is('tree.collapse', e)) {
      e.preventDefault();
      if (row.node.children.length && !collapsed.has(row.node.id)) toggle(row.node.id, false);
      else { const parent = index.get(row.node.id)?.parent; if (parent) go(ids.indexOf(parent.id)); }
    } else if (is('tree.open', e)) {
      e.preventDefault(); selectRoadmapItem(selected === row.node.id ? null : row.node.id);
    } else if (is('view.close', e)) {
      if (selected) { e.preventDefault(); selectRoadmapItem(null); }
    }
  };

  const sel = selected ? index.get(selected) : undefined;
  const nextPlace = !sel && data.nextUp[0] ? index.get(data.nextUp[0].id) : undefined;
  const empty = !tree.length;
  const tabStop = focusId && rows.some(r => r.node.id === focusId) ? focusId : rows[0]?.node.id;

  const rail = (
    <div className="rm-rail" role="tree" aria-label="Roadmap" onKeyDown={onKey}>
      {rows.map(r => {
        const n = r.node;
        const isSel = selected === n.id;
        return (
          <div key={n.id} className="rm-row-wrap">
            <RowView row={r} selected={isSel} next={nextIds.has(n.id)} changed={changed.has(n.id)} focused={focused.has(n.id)}
              collapsed={collapsed.has(n.id)} tabbable={tabStop === n.id}
              onToggle={() => toggle(n.id)} onSelect={() => { setFocusId(n.id); selectRoadmapItem(isSel ? null : n.id); }} />
          </div>
        );
      })}
    </div>
  );

  const left = (
    <>
      <div className="rm-toolbar">
        {!empty && <NextUp nodes={data.nextUp} onPick={id => reveal(id)} />}
        <span className="spacer" />
        {data.unseen.length > 0 && (
          <Button size="sm" pressed={changesOpen} aria-expanded={changesOpen} onClick={() => setRoadmapChangesOpen(!changesOpen)}>
            Changes since you last looked ({data.unseen.length})</Button>
        )}
      </div>
      {!empty && (
        <div className="rm-toolbar">
          <Segmented label="Show items in stage" value={stage} onChange={pickStage}
            options={STAGE_FILTERS.map(f => ({ value: f, label: f === 'all' ? 'All' : STAGE_LABEL[f] }))} />
          <span className="spacer" />
          <HelpToggle open={help} onToggle={setHelp} controls="rm-help" />
        </div>
      )}
      {help && !empty && <HelpPanel id="rm-help"><RoadmapHelp /></HelpPanel>}
      {focus && (
        <div className="rm-focus" role="status">
          <span>Highlighting {focus.count} change{focus.count === 1 ? '' : 's'} from one reply</span>
          {events && !focusEvents.length && <span className="hint">(no longer in the recent history)</span>}
          <span className="spacer" />
          <Button size="sm" onClick={clearRoadmapFocus}>Clear</Button>
        </div>
      )}
      {focus && focusEvents.length > 0 && (
        <EventList title="Changes from that reply" events={focusEvents} people={people} titleOf={titleOf} index={index} onReveal={reveal} />
      )}
      {changesOpen && data.unseen.length > 0 && (
        <EventList title="Changes since you last looked" count={data.unseen.length} events={data.unseen} people={people} titleOf={titleOf}
          index={index} onReveal={reveal} limit={8}
          action={<Button size="sm" onClick={() => void attempt(markRoadmapSeen)}>Mark all seen</Button>} />
      )}
      {!empty && !rows.length && <p className="hint">No items are in the {STAGE_LABEL[stage as Exclude<StageFilter, 'all'>]} stage.</p>}
      {empty && !addingPhase ? (
        <EmptyState icon="branch" action={<Button variant="primary" size="sm" onClick={() => setAddingPhase(true)}>+ Add phase</Button>}>
          No roadmap yet. Ask the Tech Lead in the Engineering chat to draft one, or add a phase.
        </EmptyState>
      ) : rail}
      {pid && (addingPhase
        ? <AddForm label="New phase" placeholder="Phase name, e.g. Foundations" onCancel={() => setAddingPhase(false)}
            onAdd={async title => {
              const item = await attempt(() => api.addRoadmapItem(pid, { level: 'phase', title }));
              if (item) { await loadRoadmap(); setAddingPhase(false); reveal(item.id, false); }
            }} />
        : !empty && <div className="rm-add-row"><Button size="sm" onClick={() => setAddingPhase(true)}>Add phase</Button></div>)}
    </>
  );

  return (
    <div className={cx('rm-full', sel && 'is-open', paneFull && sel && 'is-full', !sel && !nextPlace && 'no-side')}>
      <div className="rm-full-left">{left}</div>
      {sel ? (
        <div className="rm-full-detail" ref={pane}>
          <SidePane label="Item details" title={<span className="pane-title-text">{LEVEL_LABEL[sel.node.level]} · {sel.node.title}</span>}
            full={paneFull} onToggleFull={togglePaneFull} onClose={closePane}>
            <ItemDetail key={sel.node.id} place={sel} index={index} events={events} onReveal={reveal} />
          </SidePane>
        </div>
      ) : nextPlace ? (
        // Nothing selected: the first Next up item (explicit server data), never an empty placeholder.
        <aside className="rm-full-detail rm-next-pane" aria-label="Next up">
          <SectionHeader title="Next up" />
          <ItemDetail key={nextPlace.node.id} place={nextPlace} index={index} events={events} onReveal={reveal} />
        </aside>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------ rows

function RowView({ row, selected, next, changed, focused, collapsed, tabbable, onToggle, onSelect }: {
  row: Row; selected: boolean; next: boolean; changed: boolean; focused: boolean; collapsed: boolean; tabbable: boolean;
  onToggle: () => void; onSelect: () => void;
}) {
  const n = row.node;
  const s = n.effectiveStatus;
  const parent = n.children.length > 0;
  const tip = `${STATUS_LABEL[s]}${n.derived ? ' — from sub-items' : ''}`;
  const [fill, rest] = bar(n.progress.done, n.progress.total);
  return (
    <div id={`rm-${n.id}`} data-rm-id={n.id} role="treeitem" aria-level={row.depth + 1} aria-selected={selected}
      aria-expanded={parent ? !collapsed : undefined} tabIndex={tabbable ? 0 : -1}
      className={cx('rm-row', `lvl-${n.level}`, `st-${s}`, selected && 'is-selected', changed && 'is-changed', focused && 'is-focused')}
      onClick={onSelect}>
      <span className="rm-guide" aria-hidden="true">{row.prefix}</span>
      <span className="rm-glyph" data-tip={tip} aria-label={tip}>{glyph(n.level, s)}</span>
      <span className="rm-title">
        {parent && (
          <Twisty open={!collapsed} onClick={e => { e.stopPropagation(); onToggle(); }} />
        )}
        <span className="rm-title-text">{n.title}</span>
        {collapsed && <span className="rm-hidden-count"> +{countDescendants(n)}</span>}
      </span>
      <span className="rm-meta">
        {next && <span className="rm-next">← next</span>}
        {!parent && !['done', 'dropped'].includes(n.stage) && <Tag>{STAGE_LABEL[n.stage]}</Tag>}
        {!parent && n.hasUi && <span className="hint" data-tip="Has a user interface: its design is approved before it is Ready">UI</span>}
        {!parent && n.needsTechDesign && <span className="hint" data-tip="Needs a technical design: an approved one is linked before it is Ready">Tech</span>}
        {!parent && s !== 'done' && <span className={`rm-status st-${s}`}>{s === 'dropped' ? 'dropped' : STATUS_LABEL[s]}</span>}
        {parent && n.level === 'phase' && n.progress.total > 0 && (
          <span className="rm-bar" aria-hidden="true"><span className="rm-bar-fill">{fill}</span>{rest}</span>
        )}
        {parent && <span className="rm-progress" data-tip={`${n.progress.done} of ${n.progress.total} steps done (dropped steps not counted)`}>
          {n.progress.done}/{n.progress.total}</span>}
      </span>
    </div>
  );
}
const countDescendants = (n: RoadmapNode): number => n.children.reduce((k, c) => k + 1 + countDescendants(c), 0);

function NextUp({ nodes, onPick }: { nodes: RoadmapNode[]; onPick: (id: string) => void }) {
  if (!nodes.length) return <span className="rm-nextup hint">Next up: nothing ready yet</span>;
  return (
    <span className="rm-nextup">
      <span className="rm-nextup-label">Next up</span>
      {nodes.map((n, i) => (
        <span key={n.id}>
          {i > 0 && <span className="rm-sep"> · </span>}
          <LinkButton onClick={() => onPick(n.id)} data-tip={STATUS_LABEL[n.status]}>{n.title}</LinkButton>
        </span>
      ))}
    </span>
  );
}

/** How to read the roadmap: glyphs and stages (HelpToggle / HelpPanel; never always on). */
function RoadmapHelp() {
  return (
    <>
      <ul className="help-list">
        <li>● done phase · ✓ done item</li><li>◐ in progress or in review</li><li>○ not started (planned, specified, designed, ready)</li>
        <li>✗ dropped</li><li>← next = next up</li>
      </ul>
      <p className="hint">Stages: Define (planned) › Design (specified, has a UI) › Plan (specified or designed) › Build (Ready and later).
        Keys: ↑↓ move · → ← expand · Enter open · ⌥↑↓ reorder.</p>
    </>
  );
}

// ------------------------------------------------------------------ change lists

function EventList({ title, count, events, people, titleOf, index, onReveal, limit, action, highlight }: {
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

function EventRow({ e, people, titleOf, exists, onReveal, highlighted }: {
  e: RoadmapEvent; people: Record<string, { name: string; color: string }>; titleOf: (id: string | null | undefined) => string | undefined;
  exists: boolean; onReveal?: (id: string) => void; highlighted?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const who = actorName(e.actor, people);
  const color = people[e.actor]?.color;
  const undoable = !e.undoneBy && e.action !== 'undo' && e.action !== 'restore';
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
        {e.reason && e.action !== 'undo' && e.action !== 'restore' && <span className="rm-reason"> — {e.reason}</span>}
      </span>
      <span className="rm-event-side">
        <span className="rm-time" data-tip={new Date(e.at).toLocaleString()}>{timeLabel(e.at)}</span>
        {undoable && <Button size="sm" disabled={busy} onClick={() => void undo()}>Undo</Button>}
      </span>
    </li>
  );
}

// ------------------------------------------------------------------ item detail

function ItemDetail({ place, index, events, onReveal, onClose }: {
  place: Place; index: Map<string, Place>; events: RoadmapEvent[] | null; onReveal: (id: string) => void; onClose?: () => void;
}) {
  const { node: n, siblings } = place;
  const pid = useStore(s => s.activeProjectId);
  const people = useStore(s => s.people);
  const [editing, setEditing] = useState(false);
  const [adding, setAdding] = useState(false);
  const leaf = n.children.length === 0;
  const child = CHILD_LEVEL[n.level];
  const i = siblings.findIndex(x => x.id === n.id);
  const history = (events ?? []).filter(e => e.itemId === n.id).reverse();
  const titleOf = (id: string | null | undefined) => (id ? index.get(id)?.node.title : undefined);
  const creator = actorName(n.createdBy, people);
  const discussion = useStore(s => s.groupView?.discussions.find(d => d.id === n.createdInDiscussion)?.topic);

  const [statusError, setStatusError] = useState<string | null>(null);
  const [overriding, setOverriding] = useState(false);
  // What Ready (or Designed, for UI items not designed yet) still needs, from the server's gates — shown before the owner tries.
  const nextGated: RoadmapStatus | null = !leaf || !PRE_READY.includes(n.status) ? null : n.hasUi && n.status !== 'designed' ? 'designed' : 'ready';
  const [gate, setGate] = useState<{ status: RoadmapStatus; missing: string[] } | null>(null);
  useEffect(() => {
    setGate(null);
    if (nextGated) void api.roadmapGate(n.id, nextGated).then(setGate).catch(() => {});
  }, [n.id, n.status, n.hasUi, n.needsTechDesign, JSON.stringify(n.links), n.acceptance.length, nextGated]);
  const setStatus = async (status: RoadmapStatus) => {
    setStatusError(null);
    try { await api.setRoadmapStatus(n.id, status); await loadRoadmap(); }
    catch (e) { setStatusError((e as Error).message); }
  };
  const setHasUi = (v: boolean) => void attempt(async () => { await api.updateRoadmapItem(n.id, { hasUi: v }); await loadRoadmap(); });
  const setNeedsTech = (v: boolean) => void attempt(async () => { await api.updateRoadmapItem(n.id, { needsTechDesign: v }); await loadRoadmap(); });
  // The project's technical design documents (explicit kind 'tech'); one click links the item to one of them.
  const techDocs = useStore(s => s.docs).filter(d => d.kind === 'tech');
  const hasTechLink = n.links.some(l => l.type === 'tech');
  const linkTech = (ref: string) => void attempt(async () => { await api.addRoadmapLink(n.id, { type: 'tech', ref }); await loadRoadmap(); });
  const remove = async () => {
    const kids = countDescendants(n);
    const ok = await confirmAction({
      title: `Delete ${LEVEL_LABEL[n.level].toLowerCase()} “${n.title}”?`,
      body: `${kids ? `Its ${kids} sub-item${kids === 1 ? ' is' : 's are'} removed too. ` : ''}You can undo this from the roadmap's changes.`,
      confirmLabel: 'Delete', danger: true,
    });
    if (!ok) return;
    const done = await attempt(() => api.deleteRoadmapItem(n.id));
    if (done) { selectRoadmapItem(null); toast('Deleted — undo it from the changes list', 'info'); void loadRoadmap(); }
  };

  return (
    <article className="rm-detail" aria-label={`${LEVEL_LABEL[n.level]} details`}>
      <header className="rm-detail-head">
        <Tag>{LEVEL_LABEL[n.level]}</Tag>
        <span className="spacer" />
        {!editing && <Button size="sm" onClick={() => setEditing(true)}>Edit</Button>}
        {onClose && <IconButton label="Close details" icon="close" size="sm" onClick={onClose} />}
      </header>

      {editing ? <EditForm item={n} onDone={() => setEditing(false)} /> : <>
        <h3 className={cx('rm-detail-title', `st-${n.effectiveStatus}`)}>{n.title}</h3>
        <div className="rm-detail-status">
          {leaf ? (
            <Select label="Status" size="sm" value={n.status} onChange={v => void setStatus(v)}
              options={ROADMAP_STATUSES.map(s => ({ value: s, label: `${glyph(n.level, s)} ${STATUS_LABEL[s]}`, text: STATUS_LABEL[s] }))} />
          ) : (
            <span className="rm-derived" data-tip="A parent item takes its status from its sub-items. Set the status on its steps">
              {glyph(n.level, n.effectiveStatus)} {STATUS_LABEL[n.effectiveStatus]} <span className="hint">from sub-items · {n.progress.done}/{n.progress.total} done</span>
            </span>
          )}
        </div>
        {statusError && <p className="field-error" role="alert">{statusError}</p>}
        {gate && gate.missing.length > 0 && (
          <div className="rm-gate">
            <p className="hint">To mark it {STATUS_LABEL[gate.status]}, it needs {gate.missing.join(', ')}.</p>
            {gate.status === 'ready' && !overriding && (
              <Button size="sm" variant="danger" onClick={() => setOverriding(true)}
                data-tip="Recorded in the history as Ready without approval, with your reason">Mark Ready without approval</Button>
            )}
          </div>
        )}
        {overriding && (
          <AddForm label="Reason for marking it Ready without approval" placeholder="Why the missing approvals are not needed"
            onCancel={() => setOverriding(false)}
            onAdd={async reason => {
              const r = await attempt(() => api.roadmapReadyOverride(n.id, reason));
              if (r) { setOverriding(false); await loadRoadmap(); }
            }} />
        )}
        <Checkbox label="Has a user interface" description="Its design must be approved before it is Ready."
          checked={n.hasUi} disabled={!['planned', 'specified'].includes(n.status)} onChange={e => setHasUi(e.target.checked)} />
        <Checkbox label="Needs a technical design" description="Before it is Ready, it needs a link to an approved technical design, written in the Engineering chat."
          checked={n.needsTechDesign} disabled={!['planned', 'specified'].includes(n.status)} onChange={e => setNeedsTech(e.target.checked)} />
        {n.needsTechDesign && !hasTechLink && leaf && techDocs.length > 0 && (
          <div className="row">
            {techDocs.map(d => <Button key={d.id} size="sm" onClick={() => linkTech(d.id)}>Link “{d.title}”</Button>)}
          </div>
        )}
        <p className="rm-provenance hint">
          <Tag>{STAGE_LABEL[n.stage]}</Tag> Added by {creator}{discussion ? <> in “{discussion}”</> : null} · {timeLabel(n.createdAt)}
        </p>
        {n.summary ? <p className="rm-summary">{n.summary}</p> : <p className="hint">No summary.</p>}
        {n.acceptance.length > 0 && (
          <section className="rm-section">
            <h4>Acceptance</h4>
            <ul className="rm-acceptance">{n.acceptance.map((a, k) => <li key={k}>{a}</li>)}</ul>
          </section>
        )}
      </>}

      {n.links.length > 0 && (
        <section className="rm-section">
          <h4>Links</h4>
          <ul className="rm-links">{n.links.map((l, k) => <LinkRow key={k} link={l} />)}</ul>
        </section>
      )}
      {n.dependsOn.length > 0 && (
        <section className="rm-section">
          <h4>Depends on</h4>
          <ul className="rm-links">
            {n.dependsOn.map(d => {
              const dep = index.get(d)?.node;
              return (
                <li key={d}>
                  {dep ? <LinkButton onClick={() => onReveal(d)}>
                    {glyph(dep.level, dep.effectiveStatus)} {dep.title}</LinkButton> : <span className="hint">(removed item)</span>}
                  {dep && <span className="hint"> · {STATUS_LABEL[dep.effectiveStatus]}</span>}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      <div className="rm-actions">
        <Button size="sm" disabled={i <= 0} onClick={() => void move(place, -1)} data-tip="⌥↑ on the row">Move up</Button>
        <Button size="sm" disabled={i >= siblings.length - 1} onClick={() => void move(place, 1)} data-tip="⌥↓ on the row">Move down</Button>
        {child && <Button size="sm" onClick={() => setAdding(v => !v)} aria-expanded={adding}>Add {LEVEL_LABEL[child].toLowerCase()}</Button>}
        <span className="spacer" />
        <Button size="sm" variant="danger" onClick={() => void remove()}>Delete</Button>
      </div>
      {adding && child && pid && (
        <AddForm label={`New ${LEVEL_LABEL[child].toLowerCase()}`} placeholder={`${LEVEL_LABEL[child]} name`} onCancel={() => setAdding(false)}
          onAdd={async title => {
            const item = await attempt(() => api.addRoadmapItem(pid, { level: child, parentId: n.id, title }));
            if (item) { await loadRoadmap(); onReveal(item.id); toast(`Added ${LEVEL_LABEL[child].toLowerCase()}`, 'info'); }
          }} />
      )}

      <section className="rm-section">
        <h4>History</h4>
        {!events ? <p className="hint">Loading…</p> : !history.length ? <p className="hint">No changes recorded.</p> : (
          <ul className="rm-history">{history.map(e => <EventRow key={e.id} e={e} people={people} titleOf={titleOf} exists={false} />)}</ul>
        )}
      </section>
    </article>
  );
}

/** Reorder among siblings: up places it after the sibling two above (or first); down after the next sibling. */
async function move(place: Place, dir: -1 | 1) {
  const { node: n, siblings, parent } = place;
  const i = siblings.findIndex(x => x.id === n.id);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= siblings.length) return;
  const afterId = dir < 0 ? (i >= 2 ? siblings[i - 2].id : null) : siblings[j].id;
  const ok = await attempt(() => api.moveRoadmapItem(n.id, { parentId: parent?.id ?? null, afterId }));
  if (ok) await loadRoadmap();
}

function LinkRow({ link }: { link: RoadmapLink }) {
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

function EditForm({ item, onDone }: { item: RoadmapItem; onDone: () => void }) {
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

function AddForm({ label, placeholder, onAdd, onCancel }: { label: string; placeholder: string; onAdd: (title: string) => Promise<void>; onCancel: () => void }) {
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
