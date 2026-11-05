// Plan (stage 3; docs/DESIGN.md → Plan). The Engineering chat with its output (ChatLayout), which has two views:
//  - Roadmap (default): the roadmap as an Explorer tree (VS Code's: indent guides, chevrons, a file icon per row from
//    fileIcons.ts, the title tinted by its state like a git decoration) with columns — one 32px row per item, Status · Gates
//    (Spec · Design · Tech) · Blocked by · Ticket — with the views Needs you · Blocked · Building · All (fixed server
//    rules, server/core/roadmap.ts Roadmap.readiness), a substring search, checkboxes for Mark Ready on several, and
//    inline add. The views, search, Changed and Add are in the output's one bar (OutputBar; G7): the views inline when
//    the output is wide enough, else a "View" select (one container query). A selected item's details (Path to Ready,
//    dependencies, status, history) open in a 320px panel beside the table when the output is ≥ 900px, else below it.
//    A step Build stopped on (its `blocked` marker, docs/ORCHESTRATOR.md §2.2a) shows an amber "Blocked" in its status
//    cell, a Blocked section at the top of its details (reason, since, ticket, message, and how to resolve it) and is
//    counted in the header's chip ("Roadmap · 1 blocked ●").
//    Agents' roadmap proposals (members who are not their chat's lead propose one roadmap call; docs/ARCHITECTURE.md
//    §6.8b) are counted in the bar ("Proposed changes n") and listed above the tree, each with Accept and Reject.
//  - Technical design: the room's technical design document.
// Everything shown is server data by explicit fields; nothing is inferred from text.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  actorName, attempt, getState, goToStage, loadRoadmap, loadRoadmapEvents, markRoadmapSeen, openInbox, openMessage, openSpecLink, openTicket, prefillComposer, readPref,
  clearRoadmapFocus, selectDoc, selectRoadmapItem, showSpec, setPlanView, setRoadmapChangesOpen, setRoadmapStage, toast, toastUndo, useStore, writePref,
} from '../store.ts';
import type {
  GateKey, GateState, InboxItem, ItemTicket, PlanView, Readiness, ReadyStep, RoadmapBlocked, RoadmapLevel, RoadmapLinkTarget,
  RoadmapNode, RoadmapStatus,
} from '../types.ts';
import {
  Button, Checkbox, EmptyState, HelpPanel, HelpToggle, IconButton, LinkButton, Menu, MenuItem, MenuItemCheckbox, MenuSeparator, OutputBar, OutputChip, Popover, Segmented,
  Select, ChatLayout, useChatView, Tag, Twisty, FileIcon, Icon, confirmAction, cx,
} from '../ui/index.ts';
import { roadmapKind } from '../fileIcons.ts';
import { proposalLine, type RoadmapProposal } from '../roadmapProposals.ts';
import { scrollMotion } from '../theme.ts';
import { chatLayoutId, revealConversation } from '../chatLayouts.ts';
import { is } from '../shortcuts.ts';
import { RoomHeader, type ChatActions } from './Chat.tsx';
import { RoomConversation } from './RoomConversation.tsx';
import { DocumentsTab } from './Documents.tsx';
import { WithSectionNotes } from './DocSections.tsx';
import { PHASE_LABEL } from './build/shared.tsx';
import { QuestionCard, asQuestion } from './build/Cto.tsx';
import { useBlockAnswer } from './BlockAnswer.tsx';
import { DecisionForm } from './DecisionCard.tsx';
import { planChip } from '../outputChips.ts';
import {
  BLOCK_OPTION_LABELS, blockInboxItem, blockQuestionIds, blockReasonText, blockedSteps, blockedTip,
} from '../planBlocked.ts';
import { dateTime, timeLabel } from '../lib.ts';
import {
  AddForm, CHILD_LEVEL, EditForm, EventRow, LEVEL_LABEL, LinkRow, PRE_READY, STAGE_LABEL, STATUS_LABEL, ancestors, countDescendants, glyph,
  indexTree, move, type Place,
} from './Roadmap.tsx';

// ------------------------------------------------------------------ fixed mappings

type ViewId = PlanView | 'all';
// The `blocked` view is wider than "blocked" (the chip and the sidebar count only steps Build stopped on, i.e. with a block
// marker): it also holds steps waiting on an unfinished dependency or a missing link, so it has its own name.
const VIEW_LABEL: Record<ViewId, string> = { needs_you: 'Needs you', blocked: 'Held up', building: 'Building', all: 'All' };
const VIEW_EMPTY: Record<ViewId, string> = {
  needs_you: 'Nothing waits for you: no step can be marked Ready, and none waits only on your approval.',
  blocked: 'Nothing is held up: Build has not stopped on any step, and none waits on an unfinished dependency or a missing link.',
  building: 'Nothing is in Build: no step is Ready, In progress or In review.',
  all: 'No items match.',
};
const GATE_LABEL: Record<GateKey, string> = { spec: 'Spec', design: 'Design', tech: 'Tech' };
const GATE_MARK: Record<GateState, string> = { pass: '✓', fail: '✗', na: '–' };
/** Where a link in the details goes: the Technical design view, or the Engineering chat. */
type ColumnTab = 'chat' | 'tech';
/** The product stages an item can be in (server stageOf); the All view can be narrowed to one (old ?stage= links). */
const STAGE_FILTERS = ['all', 'define', 'design', 'plan', 'build', 'done'] as const;
type StageFilter = typeof STAGE_FILTERS[number];

// ------------------------------------------------------------------ page

/**
 * Plan's page: the Engineering chat with its output (ChatLayout: chat, split or full view). The output has two views —
 * Roadmap (the tree-table; a selected item's details open beside it inside the output) and Technical design.
 */
export function PlanRoom(actions: ChatActions) {
  const view = useStore(s => s.planView);
  const data = useStore(s => s.roadmap);
  const pid = useStore(s => s.activeProjectId);
  const selected = useStore(s => s.roadmapSelected);
  const docFocus = useStore(s => s.docFocus);
  const layoutId = chatLayoutId(pid, 'plan');
  const layout = useChatView(layoutId);
  const notesOpen = useStore(s => s.sectionNotesOpen);
  useEffect(() => { if (!data) void loadRoadmap().catch(e => toast((e as Error).message)); }, [data, pid]);
  // Selecting an item (a row, the palette, a message link) shows the roadmap with its details; a document chip shows
  // the technical design. Both bring the output on screen (chat view becomes split).
  useEffect(() => { if (selected) setPlanView('roadmap'); }, [selected]);
  useEffect(() => { if (docFocus) setPlanView('tech'); }, [docFocus]);
  const onTab = (t: ColumnTab) => { if (t === 'tech') setPlanView('tech'); else revealConversation(pid, 'plan'); };
  const ask = (text: string) => { prefillComposer(text); revealConversation(pid, 'plan'); };

  const leaves = useMemo(() => (data ? leavesOf(data.tree) : []), [data]);
  const done = leaves.filter(l => l.status === 'done').length;
  const total = leaves.filter(l => l.status !== 'dropped').length;
  const docs = useStore(s => s.docs);
  const steps = useStore(s => s.stageSummary?.plan.needsTechDesign ?? 0);
  const toMark = useStore(s => s.stageSummary?.plan.toMarkReady ?? 0);
  const tech = docs.find(d => d.kind === 'tech') ?? null;
  const noTech = !tech && steps > 0;
  // The checked steps (Mark Ready on several): while any is checked, the bar's Mark Ready is the page's one strong action.
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const blocked = useMemo(() => (data ? blockedSteps(data.tree).length : 0), [data]);
  const chip = planChip(view, toMark, tech, blocked);
  const tabs = (
    <span className="cl-tabs">
      <Segmented label="Plan view" value={view} onChange={setPlanView}
        options={[{ value: 'roadmap' as const, label: 'Roadmap' },
          { value: 'tech' as const, label: noTech ? <span data-tip="No technical design yet; steps need one">Technical design<span className="seg-count">!</span></span> : 'Technical design' }]} />
    </span>
  );
  return (
    <main className="chat page-main" aria-label="Plan">
      <RoomHeader stage="plan" actions={actions} conversationVisible={layout.shown !== 'output'}
        meta={total ? `${done}/${total} done` : undefined} extra={<OutputChip id={layoutId} {...chip} />} />
      {/* The technical design is prose (without the Notes panel); the roadmap is a table and docks (A1). */}
      <ChatLayout id={layoutId} prose={view === 'tech' && !notesOpen} outputLabel={view === 'tech' ? 'Technical design' : 'Roadmap'} outputBar={tabs}
        output={view === 'tech' ? <TechDesignTab onAsk={ask} />
          : <div className={cx('pl-split', selected && 'has-details')}>
              <div className="pl-split-main"><RoadmapTable onAskTechLead={ask} checked={checked} setChecked={setChecked} /></div>
              {selected && (
                <aside className="pl-details" aria-label="Item details">
                  <ItemDetails key={selected} id={selected} onTab={onTab} strong={checked.size === 0} />
                </aside>
              )}
            </div>}
        conversation={<RoomConversation onProviders={actions.onProviders} />} />
    </main>
  );
}

// ------------------------------------------------------------------ tree helpers

function leavesOf(tree: RoadmapNode[]): RoadmapNode[] {
  const out: RoadmapNode[] = [];
  const walk = (n: RoadmapNode) => { if (!n.children.length) out.push(n); n.children.forEach(walk); };
  tree.forEach(walk);
  return out;
}
const isLeaf = (n: RoadmapNode) => n.children.length === 0;
const isFinished = (n: RoadmapNode) => n.status === 'done' || n.status === 'dropped';

/** A shown node: its kept children, and how many finished leaves the "Show done" switch hides under it. */
interface Shown { node: RoadmapNode; children: Shown[]; hiddenDone: number }

/**
 * The rows a view shows (fixed rules): a leaf is kept when it is in the view (server readiness views; All keeps every
 * leaf, finished ones only with "Show done"), matches the search (its title or an ancestor's, case-insensitive substring),
 * and — with "Changed" on — changed since the owner last looked. Parents are kept for the leaves under them; in All
 * (no search, no Changed) every parent stays, so finished subtrees fold to "n done".
 */
function shownTree(tree: RoadmapNode[], o: { view: ViewId; readiness: Record<string, Readiness>; showDone: boolean; query: string;
  changed: Set<string> | null; stage: StageFilter }): Shown[] {
  const q = o.query.trim().toLowerCase();
  const keepEmptyParents = o.view === 'all' && !q && !o.changed && o.stage === 'all';
  const walk = (n: RoadmapNode, matched: boolean): Shown | null => {
    const hit = matched || !q || n.title.toLowerCase().includes(q);
    if (isLeaf(n)) {
      const inView = o.view === 'all' ? (o.showDone || !isFinished(n)) : o.readiness[n.id]?.views.includes(o.view);
      const inStage = o.stage === 'all' || n.stage === o.stage;
      const ok = inView && inStage && hit && (!o.changed || o.changed.has(n.id));
      return ok ? { node: n, children: [], hiddenDone: 0 } : null;
    }
    const hiddenDone = o.view === 'all' && !o.showDone ? leavesOf(n.children).filter(isFinished).length : 0;
    // A finished subtree folds into its parent's row ("n done") instead of a stack of empty parents.
    if (keepEmptyParents && !o.showDone && leavesOf(n.children).every(isFinished)) return { node: n, children: [], hiddenDone };
    const kids = n.children.map(c => walk(c, hit)).filter((c): c is Shown => c !== null);
    if (kids.length || (keepEmptyParents) || (o.changed?.has(n.id) && hit)) return { node: n, children: kids, hiddenDone };
    return null;
  };
  return tree.map(n => walk(n, false)).filter((n): n is Shown => n !== null);
}

/** A shown row: its depth, its ancestors' ids from the top (one indent guide each, VS Code's), and whether it is open. */
interface Row { shown: Shown; depth: number; ancestors: string[]; open: boolean }
function flatten(nodes: Shown[], collapsed: Set<string>, forceOpen: boolean): Row[] {
  const rows: Row[] = [];
  const walk = (list: Shown[], depth: number, ancestors: string[]) => {
    for (const s of list) {
      const open = s.children.length > 0 && (forceOpen || !collapsed.has(s.node.id));
      rows.push({ shown: s, depth, ancestors, open });
      if (open) walk(s.children, depth + 1, [...ancestors, s.node.id]);
    }
  };
  walk(nodes, 0, []);
  return rows;
}
/**
 * The branch whose indent guide is lit (VS Code's active indent guide): the hovered row's, else the selected row's — an
 * open parent lights its own children's guide, any other row its parent's.
 */
function activeBranch(rows: Row[], id: string | null): string | null {
  const r = id ? rows.find(x => x.shown.node.id === id) : undefined;
  if (!r) return null;
  return r.open ? r.shown.node.id : r.ancestors.at(-1) ?? null;
}

// ------------------------------------------------------------------ main surface: the tree-table

function RoadmapTable({ onAskTechLead, checked, setChecked }: {
  onAskTechLead: (text: string) => void; checked: Set<string>; setChecked: (f: Set<string> | ((c: Set<string>) => Set<string>)) => void;
}) {
  const pid = useStore(s => s.activeProjectId);
  const data = useStore(s => s.roadmap);
  const selected = useStore(s => s.roadmapSelected);
  const focus = useStore(s => s.roadmapFocus);
  const events = useStore(s => s.roadmapEvents);
  const stage = useStore(s => s.roadmapStage) as StageFilter;
  const changesOpen = useStore(s => s.roadmapChangesOpen);
  const counts = data?.views;
  const [view, setViewState] = useState<ViewId>(() => readPref<ViewId | null>(`plan.view.${pid}`, null)
    ?? ((getState().roadmap?.views.needs_you ?? 0) > 0 ? 'needs_you' : 'all'));
  const setView = (v: ViewId) => { setViewState(v); writePref(`plan.view.${pid}`, v); };
  const [showDone, setShowDoneState] = useState(() => readPref<boolean>(`plan.showDone.${pid}`, false));
  const setShowDone = (v: boolean) => { setShowDoneState(v); writePref(`plan.showDone.${pid}`, v); };
  const [query, setQuery] = useState('');
  const [onlyChanged, setOnlyChanged] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(readPref<string[]>(`roadmap.collapsed.${pid}`, [])));
  const [results, setResults] = useState<{ title: string; error: string }[] | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ parentId: string | null; level: RoadmapLevel; afterId?: string; at: string | null } | null>(null);
  const search = useRef<HTMLInputElement>(null);
  // The bar's search: a ⌕ button that opens the field (/ too); the field stays while it has text.
  const [searching, setSearching] = useState(false);
  const [help, setHelp] = useState(false);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const proposals = useStore(s => s.roadmapProposals);
  const [showProposals, setShowProposals] = useState(false);

  // The sidebar's "changes" and a message's roadmap chip open Plan on these; ?stage= (old links) narrows All.
  useEffect(() => { if (changesOpen) { setOnlyChanged(true); setView('all'); setRoadmapChangesOpen(false); } }, [changesOpen]);
  useEffect(() => { if (stage !== 'all') setView('all'); }, [stage]);
  useEffect(() => { if (focus && !events) void loadRoadmapEvents().catch(() => {}); }, [focus, events]);

  const tree = data?.tree ?? [];
  const readiness = data?.readiness ?? {};
  const index = useMemo(() => indexTree(tree), [tree]);
  const changed = useMemo(() => new Set((data?.unseen ?? []).map(e => e.itemId)), [data]);
  const focusIds = useMemo(() => new Set(focus && events ? events.filter(e => e.runId === focus.runId).map(e => e.itemId) : []), [focus, events]);
  const shown = useMemo(() => shownTree(tree, { view, readiness, showDone, query, changed: onlyChanged ? changed : null, stage }),
    [tree, readiness, view, showDone, query, onlyChanged, changed, stage]);
  // Filtered views show every match (nothing hidden behind a fold); All keeps the owner's folds.
  const filtered = view !== 'all' || !!query.trim() || onlyChanged;
  const rows = useMemo(() => flatten(shown, collapsed, filtered), [shown, collapsed, filtered]);
  const hiddenDoneTotal = view === 'all' && !showDone ? leavesOf(tree).filter(isFinished).length : 0;
  const lit = activeBranch(rows, hoverId ?? selected);

  const saveCollapsed = (next: Set<string>) => { setCollapsed(next); writePref(`roadmap.collapsed.${pid}`, [...next]); };
  const toggle = (id: string, open?: boolean) => {
    const next = new Set(collapsed);
    if (open ?? next.has(id)) next.delete(id); else next.add(id);
    saveCollapsed(next);
  };
  const reveal = (id: string) => {
    const up = ancestors(id, index).filter(a => collapsed.has(a));
    if (up.length) { const next = new Set(collapsed); up.forEach(a => next.delete(a)); saveCollapsed(next); }
    setFocusId(id);
    requestAnimationFrame(() => document.getElementById(`pl-${id}`)?.scrollIntoView({ behavior: scrollMotion(), block: 'nearest' }));
  };
  // Selected from elsewhere (palette, a message, a dependency link): show it — switch to All when this view hides it.
  useEffect(() => {
    if (!selected || !index.has(selected)) return;
    if (!rows.some(r => r.shown.node.id === selected)) { setQuery(''); setOnlyChanged(false); if (view !== 'all') setView('all'); }
    reveal(selected);
  }, [selected, index.size]);
  // A message chip: bring the first changed item into view once.
  const shownFocus = useRef<string | null>(null);
  useEffect(() => {
    if (!focus || shownFocus.current === focus.runId || !focusIds.size) return;
    shownFocus.current = focus.runId;
    const first = [...index.keys()].find(id => focusIds.has(id));
    if (first) { if (view !== 'all') setView('all'); reveal(first); }
  }, [focus, focusIds]);

  if (!data) return <EmptyState>Loading the roadmap…</EmptyState>;

  const leafIds = rows.filter(r => isLeaf(r.shown.node)).map(r => r.shown.node.id);
  const checkedIds = [...checked].filter(id => index.has(id));
  const eligible = checkedIds.filter(id => readiness[id]?.canMarkReady);
  const toggleCheck = (id: string) => setChecked(c => { const n = new Set(c); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allChecked = leafIds.length > 0 && leafIds.every(id => checked.has(id));
  const markReady = async (ids: string[]) => {
    if (!pid || !ids.length) return;
    const res = await attempt(() => api.markRoadmapReady(pid, ids));
    if (!res) return;
    const ok = res.results.filter(r => r.ok);
    const refused = res.results.filter(r => !r.ok).map(r => ({ title: r.title || 'Unknown item', error: r.error ?? 'Refused' }));
    setResults(refused.length ? refused : null);
    setChecked(c => { const n = new Set(c); ok.forEach(r => n.delete(r.id)); return n; });
    if (ok.length) toast(`Marked ${ok.length} Ready`, 'info');
    await loadRoadmap();
  };
  /** Add next to an item: under a parent (at the end), after a leaf (its sibling), or a phase at the end. */
  const startAdd = (id: string | null) => {
    const n = id ? index.get(id)?.node : undefined;
    if (!n) { setAdding({ parentId: null, level: 'phase', at: null }); return; }
    const child = CHILD_LEVEL[n.level];
    if (!isLeaf(n) && child) { toggle(n.id, true); setAdding({ parentId: n.id, level: child, at: n.id }); return; }
    const parent = index.get(n.id)?.parent ?? null;
    setAdding({ parentId: parent?.id ?? null, level: n.level, afterId: n.id, at: n.id });
  };
  /** The row after which the add row shows: the anchor itself (a leaf) or its last shown descendant (a parent). */
  const addAfterRow = (() => {
    if (!adding) return null;
    if (adding.at === null) return rows.at(-1)?.shown.node.id ?? null;
    const i = rows.findIndex(r => r.shown.node.id === adding.at);
    if (i < 0) return null;
    if (adding.afterId) return adding.at;
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].depth > rows[i].depth) j++;
    return rows[j].shown.node.id;
  })();
  const addDepth = adding?.at ? (index.get(adding.at)?.depth ?? 0) + (adding.afterId ? 0 : 1) : 0;

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('input, textarea, [role="menu"], [role="listbox"]') && !(e.target as HTMLElement).classList.contains('pl-check')) return;
    const ids = rows.map(r => r.shown.node.id);
    const cur = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-pl-id]')?.dataset.plId ?? focusId ?? ids[0];
    const i = Math.max(0, ids.indexOf(cur ?? ''));
    const row = rows[i];
    if (!row) return;
    const n = row.shown.node;
    const go = (j: number) => { const id = ids[Math.max(0, Math.min(ids.length - 1, j))]; setFocusId(id); document.getElementById(`pl-${id}`)?.focus(); };
    const up = is('roadmap.moveUp', e);
    if (up || is('roadmap.moveDown', e)) {
      e.preventDefault();
      const place = index.get(n.id);
      if (place) void move(place, up ? -1 : 1).then(() => requestAnimationFrame(() => document.getElementById(`pl-${n.id}`)?.focus()));
      return;
    }
    if (is('tree.down', e)) { e.preventDefault(); go(i + 1); }
    else if (is('tree.up', e)) { e.preventDefault(); go(i - 1); }
    else if (is('tree.first', e)) { e.preventDefault(); go(0); }
    else if (is('tree.last', e)) { e.preventDefault(); go(ids.length - 1); }
    else if (is('tree.expand', e)) {
      if (row.shown.children.length && collapsed.has(n.id) && !filtered) { e.preventDefault(); toggle(n.id, true); }
      else if (row.shown.children.length) { e.preventDefault(); go(i + 1); }
    } else if (is('tree.collapse', e)) {
      e.preventDefault();
      if (row.shown.children.length && !collapsed.has(n.id) && !filtered) toggle(n.id, false);
      else { const parent = index.get(n.id)?.parent; if (parent) go(ids.indexOf(parent.id)); }
    } else if (is('plan.check', e)) { if (isLeaf(n)) { e.preventDefault(); toggleCheck(n.id); } }
    else if (is('plan.ready', e)) { e.preventDefault(); void markReady(checkedIds.length ? checkedIds : isLeaf(n) ? [n.id] : []); }
    else if (is('plan.add', e)) { e.preventDefault(); startAdd(n.id); }
    else if (is('tree.open', e)) { e.preventDefault(); selectRoadmapItem(selected === n.id ? null : n.id); }
    else if (is('view.close', e)) {
      if (checked.size) { e.preventDefault(); setChecked(new Set()); }
      else if (selected) { e.preventDefault(); selectRoadmapItem(null); }
    }
  };
  const openSearch = () => { setSearching(true); requestAnimationFrame(() => search.current?.focus()); };
  const onSurfaceKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (is('plan.search', e) && !(e.target as HTMLElement).closest('input, textarea')) { e.preventDefault(); openSearch(); }
  };

  const tabStop = focusId && rows.some(r => r.shown.node.id === focusId) ? focusId : rows[0]?.shown.node.id;
  const empty = !tree.length;
  const VIEWS = ['needs_you', 'blocked', 'building', 'all'] as ViewId[];
  const viewOptions = VIEWS.map(v => ({
    value: v, label: <>{VIEW_LABEL[v]}{v !== 'all' && <span className={cx('pl-count', v === 'needs_you' && !!counts?.needs_you && 'is-attention')}>{counts?.[v] ?? 0}</span>}</>,
  }));
  const pickView = (v: ViewId) => { setView(v); setChecked(new Set()); };
  const searchOpen = searching || !!query;

  return (
    <div className="pl-main" onKeyDown={onSurfaceKey}>
      {/* The output's one bar (G7): the views (inline, or a select in a narrow output), ⌕, Changed n, Add — or, while
          steps are checked, the selection and its Mark Ready. */}
      <OutputBar>
        {checkedIds.length > 0 ? <>
          <span className="pl-selcount" role="status">{checkedIds.length} selected</span>
          <Button variant="primary" size="sm" disabled={!eligible.length} onClick={() => void markReady(checkedIds)}
            data-tip={eligible.length < checkedIds.length ? 'Marks the eligible items; the others are listed with what they still need' : 'Marks every selected item Ready'}>
            Mark Ready ({eligible.length} eligible)</Button>
          <span className="spacer" />
          <Button size="sm" onClick={() => setChecked(new Set())} data-tip="Uncheck every step · Esc">Clear</Button>
        </> : <>
          <span className="pl-views-inline"><Segmented label="Roadmap view" value={view} onChange={pickView} options={viewOptions} /></span>
          <span className="pl-views-select">
            <Select size="sm" label="Roadmap view" value={view} onChange={pickView}
              options={VIEWS.map(v => ({ value: v, label: <><span className="pl-view-prefix">View: </span>{VIEW_LABEL[v]}</>, text: `View: ${VIEW_LABEL[v]}`, secondary: v !== 'all' ? String(counts?.[v] ?? 0) : undefined }))} />
          </span>
          {view === 'all' && stage !== 'all' && (
            <Tag tone="accent" tip="From a link: only items in this product stage">{STAGE_LABEL[stage]} stage
              <IconButton icon="close" size="sm" label="Show every stage" onClick={() => setRoadmapStage('all')} /></Tag>
          )}
          <span className="spacer" />
          {searchOpen ? (
            <label className="pl-search">
              <span className="sr-only">Search the roadmap</span>
              <input ref={search} className="control" type="search" value={query} placeholder="Search steps…" onChange={e => setQuery(e.target.value)}
                onBlur={() => { if (!query) setSearching(false); }}
                onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setQuery(''); setSearching(false); (e.target as HTMLInputElement).blur(); } }} />
            </label>
          ) : <IconButton size="sm" icon="search" label="Search the roadmap (/)" onClick={openSearch} />}
          {/* Under a 900px output (split view) Changed, Proposed changes and Add fold into one menu so the views keep
              their pills (plan.css); the menu's trigger is pressed while a filter is on. */}
          <span className="pl-more">
            <Menu label="Roadmap actions" placement="bottom-end" trigger={({ triggerProps }) => (
              <Button size="sm" pressed={onlyChanged || showProposals} {...triggerProps}
                aria-label={`Roadmap actions${changed.size ? `, ${changed.size} changed` : ''}${proposals.length ? `, ${proposals.length} proposed` : ''}`}
                data-tip="Changed, proposed changes and Add">
                {changed.size > 0 && <span className="pl-dot" aria-hidden="true" />}
                <Icon name="more" size={14} />
                {changed.size + proposals.length > 0 && <span className="pl-count">{changed.size + proposals.length}</span>}
              </Button>
            )}>
              {() => <>
                {changed.size > 0 && <MenuItemCheckbox checked={onlyChanged} onSelect={() => setOnlyChanged(v => !v)} secondary={String(changed.size)}
                  description="Only the items changed since you last looked">Changed</MenuItemCheckbox>}
                {proposals.length > 0 && <MenuItemCheckbox checked={showProposals} onSelect={() => setShowProposals(v => !v)} secondary={String(proposals.length)}
                  description="Roadmap changes agents proposed">Proposed changes</MenuItemCheckbox>}
                {(changed.size > 0 || proposals.length > 0) && <MenuSeparator />}
                <MenuItem onSelect={() => startAdd(selected)} secondary="N">{selected ? 'Add next to the selected item' : 'Add a phase'}</MenuItem>
              </>}
            </Menu>
          </span>
          {changed.size > 0 && (
            <Button size="sm" className="pl-wide" pressed={onlyChanged} aria-pressed={onlyChanged} onClick={() => setOnlyChanged(v => !v)} aria-label={`Changed since you last looked: ${changed.size}`}
              data-tip="Only the items changed since you last looked">
              <span className="pl-dot" aria-hidden="true" />Changed<span className="pl-count">{changed.size}</span></Button>
          )}
          {proposals.length > 0 && (
            <Button size="sm" className="pl-wide" pressed={showProposals} aria-pressed={showProposals} onClick={() => setShowProposals(v => !v)}
              aria-label={`Proposed changes: ${proposals.length}`} data-tip="Roadmap changes agents proposed: the chat's lead decides, or you">
              <Icon name="pr" size={14} />Proposed changes<span className="pl-count">{proposals.length}</span></Button>
          )}
          <Button size="sm" className="pl-wide" onClick={() => startAdd(selected)} data-tip={selected ? 'Add next to the selected item (N)' : 'Add a phase (N on a row adds next to it)'}>Add</Button>
        </>}
      </OutputBar>
      {focus && (
        <div className="pl-banner" role="status">
          <span>Highlighting {focus.count} change{focus.count === 1 ? '' : 's'} from one reply</span>
          {events && !focusIds.size && <span className="hint">(no longer in the recent history)</span>}
          <span className="spacer" />
          <Button size="sm" onClick={clearRoadmapFocus}>Clear</Button>
        </div>
      )}
      {results && (
        <div className="pl-banner is-refused" role="alert">
          <div className="pl-refusals">
            <strong>{results.length} not marked Ready</strong>
            <ul>{results.map((r, i) => <li key={i}>{r.error}</li>)}</ul>
          </div>
          <IconButton icon="close" size="sm" label="Dismiss" onClick={() => setResults(null)} />
        </div>
      )}

      {showProposals && proposals.length > 0 && <Proposals proposals={proposals} index={index} onClose={() => setShowProposals(false)} />}
      {empty && !adding ? (
        <EmptyState icon="branch" action={<Button variant="primary" size="sm" onClick={() => startAdd(null)}>Add phase</Button>}>
          No roadmap yet. Ask the Tech Lead in the Engineering chat to draft one, or add a phase.
        </EmptyState>
      ) : (
        <div className="pl-scroll">
          <div className="pl-table" role="treegrid" aria-label="Roadmap" aria-multiselectable="true" onKeyDown={onKey} onMouseLeave={() => setHoverId(null)}>
            <div className="pl-row pl-head" role="row">
              <span className="pl-c-check" role="columnheader">
                <input type="checkbox" className="pl-check" aria-label={allChecked ? 'Uncheck every shown step' : 'Check every shown step'} checked={allChecked}
                  disabled={!leafIds.length} onChange={() => setChecked(allChecked ? new Set() : new Set(leafIds))} />
              </span>
              <span className="pl-c-title" role="columnheader">Item</span>
              <span className="pl-c-status" role="columnheader">Status</span>
              <span className="pl-c-gates" role="columnheader" data-tip="Spec · Design · Tech: ✓ passed · ✗ missing · – not needed">
                {(['spec', 'design', 'tech'] as GateKey[]).map(g => <span key={g} className="pl-gate-h">{GATE_LABEL[g][0]}</span>)}</span>
              <span className="pl-c-blocked" role="columnheader">Blocked by</span>
              <span className="pl-c-ticket" role="columnheader">Ticket</span>
            </div>
            {rows.map(r => (
              <RowFrag key={r.shown.node.id} row={r} index={index} readiness={readiness} tickets={data.tickets}
                selected={selected === r.shown.node.id} checked={checked.has(r.shown.node.id)} changed={changed.has(r.shown.node.id)}
                focused={focusIds.has(r.shown.node.id)} collapsed={!filtered && collapsed.has(r.shown.node.id)} tabbable={tabStop === r.shown.node.id} lit={lit}
                onHover={() => setHoverId(r.shown.node.id)}
                onToggle={() => toggle(r.shown.node.id)} onCheck={() => toggleCheck(r.shown.node.id)}
                onSelect={() => { setFocusId(r.shown.node.id); selectRoadmapItem(selected === r.shown.node.id ? null : r.shown.node.id); }}
                onReveal={id => selectRoadmapItem(id)}
                after={adding && addAfterRow === r.shown.node.id ? <AddRow depth={addDepth} adding={adding} pid={pid} onDone={() => setAdding(null)}
                  onAdded={(id) => setAdding(a => a && { ...a, afterId: id, at: id })} /> : null} />
            ))}
            {adding && addAfterRow === null && <AddRow depth={0} adding={adding} pid={pid} onDone={() => setAdding(null)}
              onAdded={(id) => setAdding(a => a && { ...a, afterId: id, at: id })} />}
          </div>
          {!rows.length && <p className="pl-empty hint">{query.trim() ? `No item matches “${query.trim()}”.` : onlyChanged ? 'No changed item in this view.' : VIEW_EMPTY[view]}
            {view === 'needs_you' && (counts?.blocked ?? 0) > 0 && <> <LinkButton onClick={() => setView('blocked')}>Show the {counts!.blocked} blocked</LinkButton></>}</p>}
          <div className="pl-foot">
            {onlyChanged && <span className="hint">Only changed items · <LinkButton onClick={() => void attempt(async () => { await markRoadmapSeen(); setOnlyChanged(false); })}>Mark all seen</LinkButton></span>}
            {hiddenDoneTotal > 0 && <span className="hint">{hiddenDoneTotal} done or dropped hidden · <LinkButton onClick={() => setShowDone(true)}>Show them</LinkButton></span>}
            {view === 'all' && showDone && <span className="hint"><LinkButton onClick={() => setShowDone(false)}>Hide done and dropped</LinkButton></span>}
            <span className="spacer" />
            <HelpToggle open={help} onToggle={setHelp} controls="pl-help" />
          </div>
          {help && (
            <HelpPanel id="pl-help">
              <p><strong>Gates</strong> (Spec · Design · Tech): ✓ passed · ✗ missing · – not needed. A step can be marked Ready when every gate passes.</p>
              <p><span className="pl-dot" aria-hidden="true" /> Changed since you last looked · ⚠ waits on an unfinished dependency · <span className="pl-status is-blocked">Blocked</span>: Build stopped and waits for your answer.</p>
              <p><strong>Keys</strong>: ↑↓ move · Enter details · X check · R Mark Ready · N add · ⌥↑↓ reorder · / search · Esc clears.</p>
            </HelpPanel>
          )}
        </div>
      )}
      {view === 'blocked' && (counts?.blocked ?? 0) > 0 && (
        <p className="pl-ask hint">Missing links are the agents' work: <LinkButton onClick={() => onAskTechLead('Link the blocked steps in Plan to their technical design and design, and add what each still needs.')}>Ask in the Engineering chat</LinkButton></p>
      )}
    </div>
  );
}

function RowFrag({ row, index, readiness, tickets, selected, checked, changed, focused, collapsed, tabbable, lit, onHover, onToggle, onCheck, onSelect, onReveal, after }: {
  row: Row; index: Map<string, Place>; readiness: Record<string, Readiness>; tickets: Record<string, ItemTicket>;
  selected: boolean; checked: boolean; changed: boolean; focused: boolean; collapsed: boolean; tabbable: boolean;
  /** The branch whose indent guide is lit (activeBranch). */
  lit: string | null;
  onHover: () => void; onToggle: () => void; onCheck: () => void; onSelect: () => void; onReveal: (id: string) => void; after: ReactNode;
}) {
  const n = row.shown.node;
  const leaf = isLeaf(n);
  const r = readiness[n.id];
  const s = n.effectiveStatus;
  const blockers = (r?.blockedBy ?? []).map(id => index.get(id)?.node).filter((x): x is RoadmapNode => !!x);
  const ticket = tickets[n.id];
  const parentHasKids = n.children.length > 0;
  return (
    <>
      <div id={`pl-${n.id}`} data-pl-id={n.id} role="row" aria-level={row.depth + 1} aria-selected={selected}
        aria-expanded={parentHasKids ? !collapsed : undefined} tabIndex={tabbable ? 0 : -1}
        className={cx('pl-row', `lvl-${n.level}`, `st-${s}`, selected && 'is-selected', checked && 'is-checked', focused && 'is-focus', !leaf && 'is-parent',
          leaf && n.blocked && 'is-blocked')}
        onClick={onSelect} onMouseEnter={onHover}>
        <span className="pl-c-check" role="gridcell" onClick={e => e.stopPropagation()}>
          {leaf && <input type="checkbox" className="pl-check" tabIndex={-1} checked={checked} onChange={onCheck} aria-label={`Check “${n.title}”`} />}
        </span>
        <span className="pl-c-title" role="gridcell">
          {row.depth > 0 && <span className="pl-guides" aria-hidden="true">
            {row.ancestors.map(a => <span key={a} className={cx('pl-guide', a === lit && 'is-lit')} />)}
          </span>}
          {/* The chevron's slot is kept on steps too, so every icon of a level sits in one column (VS Code's twistie). */}
          <span className="pl-twisty" onClick={parentHasKids ? e => { e.stopPropagation(); onToggle(); } : undefined}>
            {parentHasKids && <Twisty open={!collapsed} />}
          </span>
          <FileIcon kind={roadmapKind(n, parentHasKids && !collapsed)} />
          {changed && <span className="pl-dot" role="img" aria-label="Changed since you last looked" data-tip="Changed since you last looked" />}
          <span className="pl-title-text" data-tip={n.title}>{n.title}</span>
          {!leaf && collapsed && <span className="pl-meta-note">{countDescendants(n)} inside</span>}
          {!leaf && row.shown.hiddenDone > 0 && <span className="pl-meta-note">{row.shown.hiddenDone} done</span>}
        </span>
        <span className="pl-c-status" role="gridcell">
          {leaf ? <>
              {n.blocked ? <BlockedWord b={n.blocked} status={s} /> : <StatusWord level={n.level} status={s} />}
              {/* Narrow tables drop the Blocked by column; the mark stays here (docs/DESIGN.md → Plan). */}
              {blockers.length > 0 && <span className="pl-status-warn" role="img" aria-label={`Blocked by ${blockers.map(b => b.title).join(', ')}`}
                data-tip={`Waits on: ${blockers.map(b => `${b.title} (${STATUS_LABEL[b.effectiveStatus]})`).join(', ')}`}>⚠</span>}
            </>
            : <span className="pl-progress" data-tip={`${n.progress.done} of ${n.progress.total} steps done (dropped steps not counted)`}>
                {n.level === 'phase' && <span className="pl-bar" aria-hidden="true"><span className="pl-bar-fill" style={{ inlineSize: `${n.progress.total ? (100 * n.progress.done) / n.progress.total : 0}%` /* ui-allow: the bar's fill is data */ }} /></span>}
                <span className="pl-frac">{n.progress.done}/{n.progress.total}</span>
              </span>}
        </span>
        <span className="pl-c-gates" role="gridcell">{leaf && r && n.status !== 'dropped' && <Gates r={r} />}</span>
        <span className="pl-c-blocked" role="gridcell">
          {blockers.length > 0 && (
            <span className={cx('pl-blocked', n.status === 'ready' && 'is-ready')}
              data-tip={`${n.status === 'ready' ? 'Ready, but no ticket until these are Done: ' : 'Waits on: '}${blockers.map(b => `${b.title} (${STATUS_LABEL[b.effectiveStatus]})`).join(', ')}`}>
              {n.status === 'ready' && <span className="pl-warn" aria-hidden="true">⚠</span>}
              <LinkButton look="row" className="pl-blocked-link" onClick={e => { e.stopPropagation(); onReveal(blockers[0].id); }}>{blockers[0].title}</LinkButton>
              {blockers.length > 1 && <span className="pl-more">+{blockers.length - 1}</span>}
            </span>
          )}
        </span>
        <span className="pl-c-ticket" role="gridcell">
          {ticket && <LinkButton look="row" className="pl-ticket" onClick={e => { e.stopPropagation(); openTicket(ticket.id); }}
            data-tip={`Ticket “${ticket.title}” · open in Build`}>{PHASE_LABEL[ticket.phase]}</LinkButton>}
        </span>
      </div>
      {after}
    </>
  );
}

/**
 * Agents' pending roadmap proposals, above the tree: per proposal one readable line from its tool and arguments
 * (roadmapProposals.ts proposalLine), who proposed it and when, the rationale, then Accept (the call runs as yours) or
 * Reject with a reason. The list refreshes with the roadmap (roadmap.updated).
 */
function Proposals({ proposals, index, onClose }: { proposals: RoadmapProposal[]; index: Map<string, Place>; onClose: () => void }) {
  const people = useStore(s => s.people);
  const docs = useStore(s => s.docs);
  const names = { item: (id: string) => index.get(id)?.node.title, doc: (id: string) => docs.find(d => d.id === id)?.title };
  return (
    <section className="pl-proposals" aria-label="Proposed changes">
      <div className="pl-proposals-head">
        <h3 className="pl-h">Proposed changes · {proposals.length}</h3>
        <span className="hint">From agents who are not their chat's lead. The lead decides in its turn, or you here.</span>
        <span className="spacer" />
        <IconButton icon="close" size="sm" label="Hide proposed changes" onClick={onClose} />
      </div>
      <ul className="pl-proposal-list">
        {proposals.map(p => <ProposalRow key={p.id} p={p} line={proposalLine(p, names)} who={actorName(p.participantId, people)} />)}
      </ul>
    </section>
  );
}

function ProposalRow({ p, line, who }: { p: RoadmapProposal; line: string; who: string }) {
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const accept = () => void attempt(async () => { await api.acceptRoadmapProposal(p.id); toast('Accepted: the change is on the roadmap', 'info'); await loadRoadmap(); });
  const reject = () => void attempt(async () => { await api.rejectRoadmapProposal(p.id, reason.trim()); toast('Rejected', 'info'); await loadRoadmap(); });
  return (
    <li className="pl-proposal">
      <div className="pl-proposal-main">
        <span className="pl-proposal-line">{line}</span>
        <span className="pl-proposal-meta">{who} · {timeLabel(p.createdAt)}</span>
        {p.rationale && <span className="pl-proposal-why">{p.rationale}</span>}
        {rejecting && (
          <form className="pl-proposal-reject" onSubmit={e => { e.preventDefault(); if (reason.trim()) reject(); }}>
            <input className="control" value={reason} autoFocus maxLength={2000} placeholder="Why not? The agent sees this." aria-label={`Reason for rejecting: ${line}`}
              onChange={e => setReason(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setRejecting(false); } }} />
            <Button size="sm" variant="danger" type="submit" disabled={!reason.trim()}>Reject</Button>
            <Button size="sm" onClick={() => setRejecting(false)}>Cancel</Button>
          </form>
        )}
      </div>
      {!rejecting && (
        <span className="pl-proposal-actions">
          <Button size="sm" onClick={accept}>Accept</Button>
          <Button size="sm" variant="danger" onClick={() => setRejecting(true)}>Reject…</Button>
        </span>
      )}
    </li>
  );
}

/** A blocked step's status cell: the amber word "Blocked" (amber = waits for you); the reason and its status in the tooltip. */
function BlockedWord({ b, status }: { b: RoadmapBlocked; status: RoadmapStatus }) {
  const tip = `${blockedTip(b)} Status: ${STATUS_LABEL[status]}.`;
  return <span className="pl-status is-blocked" role="img" aria-label={tip} data-tip={tip}><span className="pl-glyph" aria-hidden="true">!</span>Blocked</span>;
}

function StatusWord({ level, status }: { level: RoadmapLevel; status: RoadmapStatus }) {
  return <span className={cx('pl-status', `st-${status}`)}><span className="pl-glyph" aria-hidden="true">{glyph(level, status)}</span>{STATUS_LABEL[status]}</span>;
}

function Gates({ r }: { r: Readiness }) {
  return (
    <span className="pl-gates">
      {(['spec', 'design', 'tech'] as GateKey[]).map(g => {
        const st = r.gates[g];
        const missing = r.steps.filter(s => s.gate === g && !s.passed).map(s => s.missing).filter(Boolean);
        const tip = st === 'na' ? `${GATE_LABEL[g]}: not needed` : st === 'pass' ? `${GATE_LABEL[g]}: passed` : `${GATE_LABEL[g]}: needs ${missing.join(', ')}`;
        return <span key={g} className={cx('pl-gate', `is-${st}`)} role="img" aria-label={tip} data-tip={tip}>{GATE_MARK[st]}</span>;
      })}
    </span>
  );
}

function AddRow({ depth, adding, pid, onDone, onAdded }: {
  depth: number; adding: { parentId: string | null; level: RoadmapLevel; afterId?: string }; pid: string | null; onDone: () => void; onAdded: (id: string) => void;
}) {
  return (
    <div className="pl-addrow" role="row">
      <span className="pl-c-check" />
      {/* ui-allow: the add row's indent follows the tree depth (data) */}
      <span className="pl-addrow-form" style={{ paddingInlineStart: `calc(${depth} * var(--tree-indent))` }}>
        <AddForm label={`New ${LEVEL_LABEL[adding.level].toLowerCase()}`} placeholder={`${LEVEL_LABEL[adding.level]} name`} onCancel={onDone}
          onAdd={async title => {
            if (!pid) return;
            const item = await attempt(() => api.addRoadmapItem(pid, { level: adding.level, parentId: adding.parentId, title, afterId: adding.afterId }));
            if (item) { await loadRoadmap(); onAdded(item.id); }
          }} />
      </span>
    </div>
  );
}

// ------------------------------------------------------------------ column: details

/** One item's details. `strong`: its Mark Ready is the page's strong action (not while steps are checked: the bar's is). */
function ItemDetails({ id, onTab, strong }: { id: string; onTab: (t: ColumnTab) => void; strong: boolean }) {
  const data = useStore(s => s.roadmap);
  const events = useStore(s => s.roadmapEvents);
  const people = useStore(s => s.people);
  const pid = useStore(s => s.activeProjectId);
  const index = useMemo(() => indexTree(data?.tree ?? []), [data]);
  const place = index.get(id);
  const [editing, setEditing] = useState(false);
  const [overriding, setOverriding] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [adding, setAdding] = useState(false);
  const [moving, setMoving] = useState(false);
  useEffect(() => { if (historyOpen && !events) void loadRoadmapEvents().catch(() => {}); }, [historyOpen, events]);
  useEffect(() => setMoving(false), [id]);
  if (!data) return null;
  if (!place) return <EmptyState inline title="This item is no longer on the roadmap" action={<Button size="sm" onClick={() => selectRoadmapItem(null)}>Close</Button>}>It was removed.</EmptyState>;
  const n = place.node;
  const r = data.readiness[n.id];
  const leaf = isLeaf(n);
  const ticket = data.tickets[n.id];
  const path = ancestors(n.id, index).reverse().map(a => index.get(a)!.node.title);
  const titleOf = (x: string | null | undefined) => (x ? index.get(x)?.node.title : undefined);
  const history = (events ?? []).filter(e => e.itemId === n.id).reverse();
  const child = CHILD_LEVEL[n.level];
  const i = place.siblings.findIndex(x => x.id === n.id);
  const pre = leaf && PRE_READY.includes(n.status);

  // Delete acts at once with Undo in its toast (docs/DESIGN.md → Undo); it asks first only when sub-items go with it.
  const remove = async () => {
    const kids = countDescendants(n);
    if (kids && !(await confirmAction({
      title: `Delete ${LEVEL_LABEL[n.level].toLowerCase()} “${n.title}”?`,
      body: `Its ${kids} sub-item${kids === 1 ? ' is' : 's are'} removed too; Undo in the toast restores them all.`,
      confirmLabel: 'Delete', danger: true,
    }))) return;
    const r = await attempt(() => api.deleteRoadmapItem(n.id));
    if (!r) return;
    selectRoadmapItem(null);
    void loadRoadmap();
    toastUndo(`Deleted “${n.title}”`, async () => {
      await api.undoRoadmapEvent(r.eventId);
      await loadRoadmap();
      selectRoadmapItem(n.id);
      toast(`Restored “${n.title}”`, 'info');
    });
  };
  // Move to: another parent of the same level as its current one (the rule the server and the agents' roadmap_move_item
  // follow), appended after that parent's last child.
  const parentLevel = place.parent?.level ?? null;
  const targets: PickOption[] = parentLevel ? [...index.values()]
    .filter(p => p.node.level === parentLevel && p.node.id !== place.parent!.id)
    .map(p => ({ id: p.node.id, label: p.node.title, secondary: ancestors(p.node.id, index).reverse().map(a => index.get(a)!.node.title).join(' › ') || undefined })) : [];
  const moveTo = async (o: PickOption) => {
    const to = index.get(o.id)!.node;
    const r = await attempt(() => api.moveRoadmapItem(n.id, { parentId: to.id, afterId: to.children.at(-1)?.id ?? null }));
    if (!r) return;
    setMoving(false);
    await loadRoadmap();
    toast(`Moved to “${to.title}”`, 'info');
  };

  return (
    <article className="pl-detail" aria-label={`${LEVEL_LABEL[n.level]} details`}>
      <header className="pl-detail-head">
        {path.length > 0 && <p className="pl-crumbs">{path.join(' › ')}</p>}
        <div className="pl-detail-titlerow">
          <h3 className={cx('pl-detail-title', `st-${n.effectiveStatus}`)}>{n.title}</h3>
          <Menu label={`${LEVEL_LABEL[n.level]} actions`} trigger={({ triggerProps }) => <IconButton {...triggerProps} icon="more" size="sm" label={`${LEVEL_LABEL[n.level]} actions`} />}>
            {() => <>
              <MenuItem onSelect={() => setEditing(true)}>Edit title, summary and acceptance</MenuItem>
              {child && <MenuItem onSelect={() => setAdding(true)}>Add {LEVEL_LABEL[child].toLowerCase()}</MenuItem>}
              <MenuItem disabled={i <= 0} onSelect={() => void move(place, -1)} secondary="⌥↑">Move up</MenuItem>
              <MenuItem disabled={i >= place.siblings.length - 1} onSelect={() => void move(place, 1)} secondary="⌥↓">Move down</MenuItem>
              {parentLevel && <MenuItem disabled={!targets.length} onSelect={() => setMoving(true)}
                description={targets.length ? undefined : `There is no other ${LEVEL_LABEL[parentLevel].toLowerCase()} to move it to`}>Move to…</MenuItem>}
              {pre && r && !r.canMarkReady && <><MenuSeparator /><MenuItem onSelect={() => setOverriding(true)}
                description="Recorded in the history as Ready without approval, with your reason">Mark Ready without approval…</MenuItem></>}
              <MenuSeparator />
              <MenuItem danger onSelect={() => void remove()}>Delete…</MenuItem>
            </>}
          </Menu>
          <IconButton icon="close" size="sm" label="Close details" onClick={() => selectRoadmapItem(null)} />
        </div>
        <StatusControl node={n} ticket={ticket} blocked={!!r?.blockedBy.length} />
      </header>

      {leaf && n.blocked && <BlockedSection node={n} b={n.blocked} ticket={ticket} onTab={onTab} />}

      {overriding && (
        <section className="pl-section">
          <AddForm label="Reason for marking it Ready without approval" placeholder="Why the missing approvals are not needed"
            onCancel={() => setOverriding(false)}
            onAdd={async reason => { if (await attempt(() => api.roadmapReadyOverride(n.id, reason))) { setOverriding(false); await loadRoadmap(); } }} />
        </section>
      )}

      {moving && parentLevel && (
        <section className="pl-section" aria-label="Move to"
          onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setMoving(false); } }}>
          <div className="pl-h-row">
            <h4 className="pl-h">Move to another {LEVEL_LABEL[parentLevel].toLowerCase()}</h4>
            <LinkButton onClick={() => setMoving(false)}>Cancel</LinkButton>
          </div>
          <PickList placeholder={`Find a ${LEVEL_LABEL[parentLevel].toLowerCase()}…`} empty={`No ${LEVEL_LABEL[parentLevel].toLowerCase()} matches.`}
            options={targets} onPick={o => void moveTo(o)} />
        </section>
      )}

      {pre && r && <PathToReady node={n} r={r} onEditAcceptance={() => setEditing(true)} onTab={onTab} strong={strong} />}
      {leaf && !pre && r && n.status !== 'dropped' && (
        <section className="pl-section" aria-label="Gates">
          <h4 className="pl-h">Gates</h4>
          <p className="pl-gatesline"><Gates r={r} /> <span className="hint">{n.status === 'done' ? 'Built and merged.' : 'Passed when it was marked Ready.'}</span></p>
        </section>
      )}

      <Dependencies node={n} r={r} index={index} />

      {editing ? <section className="pl-section"><EditForm item={n} onDone={() => setEditing(false)} /></section> : (
        <section className="pl-section" aria-label="Summary">
          <div className="pl-h-row"><h4 className="pl-h">Summary</h4><LinkButton onClick={() => setEditing(true)}>Edit</LinkButton></div>
          {n.summary ? <p className="pl-summary">{n.summary}</p> : <p className="hint">No summary.</p>}
          {leaf && <>
            <h4 className="pl-h">Acceptance criteria</h4>
            {n.acceptance.length ? <ul className="pl-acceptance">{n.acceptance.map((a, k) => <li key={k}>{a}</li>)}</ul>
              : <p className="hint">None yet. <LinkButton onClick={() => setEditing(true)}>Add acceptance criteria</LinkButton></p>}
          </>}
        </section>
      )}
      {adding && child && pid && (
        <section className="pl-section">
          <AddForm label={`New ${LEVEL_LABEL[child].toLowerCase()}`} placeholder={`${LEVEL_LABEL[child]} name`} onCancel={() => setAdding(false)}
            onAdd={async title => {
              const item = await attempt(() => api.addRoadmapItem(pid, { level: child, parentId: n.id, title }));
              if (item) { await loadRoadmap(); toast(`Added ${LEVEL_LABEL[child].toLowerCase()}`, 'info'); }
            }} />
        </section>
      )}

      {n.links.length > 0 && (
        <section className="pl-section" aria-label="Links">
          <h4 className="pl-h">Links</h4>
          <ul className="rm-links">{n.links.map((l, k) => l.type === 'spec' || l.type === 'design' || l.type === 'tech'
            ? <DocLink key={k} type={l.type} docId={l.ref} section={l.section} version={l.version} onTab={onTab} />
            : <LinkRow key={k} link={l} />)}</ul>
        </section>
      )}

      <section className="pl-section" aria-label="History">
        <Button variant="more" size="sm" aria-expanded={historyOpen} onClick={() => setHistoryOpen(v => !v)}>
          {historyOpen ? 'Hide history' : 'History'}</Button>
        {historyOpen && (!events ? <p className="hint">Loading…</p> : !history.length ? <p className="hint">No changes recorded.</p> : (
          <ul className="rm-history">{history.map(e => <EventRow key={e.id} e={e} people={people} titleOf={titleOf} exists={false} />)}</ul>
        ))}
      </section>
    </article>
  );
}

/**
 * A blocked step's details (docs/ORCHESTRATOR.md §2.2a): why Build stopped and since when, the ticket and the CTO's message
 * (links), and the resolution — one answer form everywhere (BlockAnswer.tsx: Clarify needs your text, Relax the new
 * acceptance criteria as an editable list prefilled with the current ones). With an open question linked to the block,
 * its decision card is answered here (answering it resolves the block; the Inbox shows the same card). Without one (a
 * cancelled ticket), the same form resolves the block directly (POST /roadmap/items/:id/resolve-block).
 */
function BlockedSection({ node: n, b, ticket, onTab }: { node: RoadmapNode; b: RoadmapBlocked; ticket?: ItemTicket; onTab: (t: ColumnTab) => void }) {
  const inbox = useStore(s => s.inbox);
  const question = blockInboxItem(b, inbox?.items);
  const asked = blockQuestionIds(b).length > 0;
  const ticketTitle = ticket && ticket.id === b.ticketId ? ticket.title : null;
  return (
    <section className="pl-section" aria-label="Blocked">
      <div className="pl-h-row"><h4 className="pl-h pl-block-h">Blocked</h4>
        <span className="hint" data-tip={dateTime(b.since)}>since {timeLabel(b.since)}</span></div>
      <p className="pl-block-reason">{blockReasonText(b)}.</p>
      {b.detail && <p className="pl-block-detail">{b.detail}</p>}
      {(b.ticketId || b.messageId || b.documentId) && (
        <ul className="pl-block-links">
          {b.ticketId && <li><LinkButton onClick={() => openTicket(b.ticketId)}>{ticketTitle ? <>Ticket “{ticketTitle}”</> : 'Its ticket'}</LinkButton>
            {ticket && ticket.id === b.ticketId && <span className="hint"> · {PHASE_LABEL[ticket.phase]}</span>}</li>}
          {b.messageId && <li><LinkButton onClick={() => void attempt(() => openMessage(b.messageId!))}>The CTO's message in the chat</LinkButton></li>}
          {b.documentId && b.target && <DocLink type={b.target} docId={b.documentId} section={b.section ?? undefined} onTab={onTab} />}
        </ul>
      )}
      {!asked ? <ResolveForm node={n} />
        : question?.kind === 'cto_question'
          ? <QuestionCard key={question.questionId} q={asQuestion(question)} onAnswered={() => void loadRoadmap()} />
          : <div className="pl-block-resolve">
              <Button size="sm" onClick={() => openInboxItem(question)}>Answer in the Inbox</Button>
              <span className="hint">Answering its question resolves the block.</span>
            </div>}
    </section>
  );
}

/** Opens the Inbox on the question's stage and expands its answer (the row's own Answer… button). */
function openInboxItem(item: InboxItem | undefined) {
  openInbox(item?.stage ?? 'all');
  if (!item) return;
  let tries = 0;
  const find = () => {
    const row = document.querySelector<HTMLElement>(`[data-inbox-row="${CSS.escape(item.id)}"]`);
    if (!row) { if (++tries < 30) requestAnimationFrame(find); return; }
    row.scrollIntoView({ block: 'nearest', behavior: scrollMotion() });
    const act = row.querySelector<HTMLElement>('[data-inbox-act]');
    if (act && act.getAttribute('aria-expanded') === 'false') act.click();
    row.focus({ preventScroll: true });
  };
  requestAnimationFrame(find);
}

/** The owner's resolution of a block without a question: the blocking question's form (BlockAnswer.tsx) without the card. */
function ResolveForm({ node: n }: { node: RoadmapNode }) {
  const answer = useBlockAnswer({ acceptance: n.acceptance, target: n.blocked?.target ?? null });
  const resolve = async (option: number | undefined, note: string) => {
    const resolution = answer.resolution(option);
    if (!resolution) return false;
    const res = await attempt(() => api.resolveRoadmapBlock(n.id, { resolution, text: note || undefined, acceptance: answer.acceptance(option) }));
    if (!res) return false;
    toast(`Resolved: ${BLOCK_OPTION_LABELS[resolution]}`, 'info'); await loadRoadmap();
    return true;
  };
  return <DecisionForm {...answer.form} legend="How should Build go on?" answerLabel="Resolve" onAnswer={resolve} />;
}

/**
 * The status, with only what the owner sets here: before Ready, Planned · Specified · (Designed, with a UI) · Dropped
 * (forward moves pass the gates — Ready is the Path to Ready's button); Ready can go back while no ticket is open; In
 * progress, In review and Done come from Build (tickets and merges) and are shown, not set.
 */
function StatusControl({ node: n, ticket, blocked }: { node: RoadmapNode; ticket?: ItemTicket; blocked: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const set = async (status: RoadmapStatus) => {
    setError(null);
    try { await api.setRoadmapStatus(n.id, status); await loadRoadmap(); } catch (e) { setError((e as Error).message); }
  };
  if (!isLeaf(n)) {
    return <p className="pl-statusline"><StatusWord level={n.level} status={n.effectiveStatus} />
      <span className="hint"> from its sub-items · {n.progress.done}/{n.progress.total} done</span></p>;
  }
  const open = ticket && !['merged', 'cancelled'].includes(ticket.phase);
  const ticketLink = ticket && <LinkButton onClick={() => openTicket(ticket.id)}>ticket “{ticket.title}” ({PHASE_LABEL[ticket.phase]})</LinkButton>;
  let body: ReactNode;
  if (PRE_READY.includes(n.status) || n.status === 'dropped') {
    const opts: RoadmapStatus[] = n.status === 'dropped' ? ['dropped', 'planned'] : ['planned', 'specified', ...(n.hasUi ? ['designed' as const] : []), 'dropped'];
    body = <>
      <Select label="Status" size="sm" value={n.status} onChange={v => void set(v)}
        options={opts.map(s => ({ value: s, label: `${glyph(n.level, s)} ${STATUS_LABEL[s]}`, text: STATUS_LABEL[s] }))} />
      {n.status === 'dropped' && <span className="hint">Not built.</span>}
    </>;
  } else if (n.status === 'ready') {
    const back: RoadmapStatus = n.hasUi ? 'designed' : 'specified';
    body = <>
      <StatusWord level={n.level} status="ready" />
      {open ? <span className="hint">· {ticketLink}</span>
        : <><span className="hint">· {n.blocked ? 'no ticket until you resolve the block' : blocked ? 'no ticket until its dependencies are Done' : 'the CTO can cut its ticket'}</span>
            {/* A blocked step goes back only through its resolution (Clarify → Specified), not around it. */}
            {!n.blocked && <Button size="sm" onClick={() => void set(back)} data-tip="Takes it out of Build's queue">Back to {STATUS_LABEL[back]}</Button>}</>}
    </>;
  } else {
    body = <><StatusWord level={n.level} status={n.status} /><span className="hint">· from Build{ticket ? <> · {ticketLink}</> : null}</span></>;
  }
  return (
    <>
      <div className="pl-statusline">{body}</div>
      {error && <p className="field-error" role="alert">{error}</p>}
    </>
  );
}

/** The Path to Ready: one line per requirement (server readiness steps), each failing line with the action that fixes it. */
function PathToReady({ node: n, r, onEditAcceptance, onTab, strong }: { node: RoadmapNode; r: Readiness; onEditAcceptance: () => void; onTab: (t: ColumnTab) => void; strong: boolean }) {
  const [busy, setBusy] = useState(false);
  const editable = ['planned', 'specified'].includes(n.status);
  const requireUi = (v: boolean) => void attempt(async () => { await api.updateRoadmapItem(n.id, { hasUi: v }); await loadRoadmap(); });
  const requireTech = (v: boolean) => void attempt(async () => { await api.updateRoadmapItem(n.id, { needsTechDesign: v }); await loadRoadmap(); });
  const ready = async () => {
    setBusy(true);
    const res = await attempt(() => api.markRoadmapReady(n.projectId, [n.id]));
    setBusy(false);
    if (!res) return;
    const one = res.results[0];
    if (one?.ok) { toast('Marked Ready', 'info'); await loadRoadmap(); } else if (one) toast(one.error ?? 'Refused');
  };
  const open = r.steps.filter(s => !s.passed).length;
  return (
    <section className="pl-section" aria-label="Path to Ready">
      <div className="pl-h-row"><h4 className="pl-h">Path to Ready</h4>{open > 0 && <span className="hint">{open} to go</span>}</div>
      <ul className="pl-steps">
        {r.steps.map(s => <StepRow key={s.key} step={s} node={n} onEditAcceptance={onEditAcceptance} onTab={onTab} />)}
      </ul>
      <div className="pl-requires">
        <Checkbox label="Has a user interface" checked={n.hasUi} disabled={!editable} onChange={e => requireUi(e.target.checked)}
          data-tip={editable ? 'Its design is linked and approved before Ready' : 'Changes only while Planned or Specified'} />
        <Checkbox label="Needs a technical design" checked={n.needsTechDesign} disabled={!editable} onChange={e => requireTech(e.target.checked)}
          data-tip={editable ? 'An approved technical design is linked before Ready' : 'Changes only while Planned or Specified'} />
      </div>
      <div className="pl-ready-row">
        <Button variant={strong ? 'primary' : 'secondary'} size="sm" disabled={!r.canMarkReady} loading={busy} onClick={() => void ready()}
          data-tip={r.canMarkReady ? (n.hasUi && n.status !== 'designed' ? 'Records Designed, then Ready' : 'The CTO can cut its ticket') : 'Every line above must pass first'}>Mark Ready</Button>
        {!r.canMarkReady && <span className="hint">{open} line{open === 1 ? '' : 's'} still open</span>}
      </div>
    </section>
  );
}

function StepRow({ step: s, node: n, onEditAcceptance, onTab }: { step: ReadyStep; node: RoadmapNode; onEditAcceptance: () => void; onTab: (t: ColumnTab) => void }) {
  const label = s.key === 'acceptance' && s.passed ? `${n.acceptance.length} acceptance criteri${n.acceptance.length === 1 ? 'on' : 'a'}` : s.label;
  let fix: ReactNode = null;
  if (!s.passed && !s.pending) {
    if (s.fix === 'edit_acceptance') fix = <Button size="sm" onClick={onEditAcceptance}>Add criteria</Button>;
    else if (s.fix === 'link_spec') fix = <LinkPicker kind="spec" itemId={n.id} label="Link spec…" />;
    else if (s.fix === 'link_design') fix = <LinkPicker kind="design" itemId={n.id} label="Link design…" />;
    else if (s.fix === 'link_tech') fix = <LinkPicker kind="tech" itemId={n.id} label="Link technical design…" />;
    else if (s.documentId) fix = <Button size="sm" onClick={() => void openDocument(s.gate, s.documentId!, onTab)}
      data-tip="Open the document to review and approve it">Review…</Button>;
  }
  return (
    <li className={cx('pl-step', s.passed ? 'is-pass' : s.pending ? 'is-pending' : 'is-fail')}>
      <span className="pl-step-mark" aria-hidden="true">{s.passed ? '✓' : s.pending ? '·' : '✗'}</span>
      <span className="pl-step-text">
        <span>{label}</span>
        {!s.passed && <span className="hint">{s.pending ? 'after the line above' : s.ownerOnly ? `needs you: ${s.missing}` : `needs ${s.missing}`}</span>}
      </span>
      {fix}
    </li>
  );
}

/** A linked document opens where it lives: a spec in Define, a design in Design, a technical design in this column. */
async function openDocument(gate: GateKey, documentId: string, onTab: (t: ColumnTab) => void, section?: string) {
  if (gate === 'tech') { onTab('tech'); await attempt(() => selectDoc(documentId)); return; }
  await goToStage(gate === 'spec' ? 'define' : 'design');
  if (gate === 'spec') showSpec();
  await openSpecLink(documentId, section);
}

/** The project's linkable documents (titles, versions, sections), fetched once per roadmap change. */
function useLinkTargets(): RoadmapLinkTarget[] | null {
  const pid = useStore(s => s.activeProjectId);
  const seq = useStore(s => s.roadmap?.lastSeq);
  const [docs, setDocs] = useState<RoadmapLinkTarget[] | null>(null);
  useEffect(() => {
    if (!pid) return;
    let live = true;
    void api.roadmapLinkTargets(pid).then(r => { if (live) setDocs(r.documents); }).catch(() => {});
    return () => { live = false; };
  }, [pid, seq]);
  return docs;
}

const LINK_NOUN = { spec: 'Spec', design: 'Design', tech: 'Technical design' } as const;
function DocLink({ type, docId, section, version, onTab }: { type: GateKey; docId: string; section?: string; version?: number; onTab: (t: ColumnTab) => void }) {
  const docs = useLinkTargets();
  const d = docs?.find(x => x.id === docId);
  const sec = section ? section.split(' > ').slice(d ? 1 : 0).join(' › ') || section : '';
  return (
    <li>
      <span className="hint">{LINK_NOUN[type]}: </span>
      <LinkButton onClick={() => void openDocument(type, docId, onTab, section)}>{d?.title ?? (docs ? 'removed document' : '…')}{sec ? ` › ${sec}` : ''}</LinkButton>
      {d && <span className="hint"> · {d.approvedNumber != null ? `approved v${d.approvedNumber}` : 'not approved'}{version != null && d.headNumber != null && d.headNumber > version ? ` · linked at v${version}, now v${d.headNumber}` : ''}</span>}
    </li>
  );
}

// ------------------------------------------------------------------ pickers (explicit lists, substring filter)

interface PickOption { id: string; label: string; secondary?: string }
/** A filter box over a fixed list (case-insensitive substring of the label); ↑↓ move, Enter picks, Esc closes. */
function PickList({ options, onPick, placeholder, empty }: { options: PickOption[]; onPick: (o: PickOption) => void; placeholder: string; empty: string }) {
  const [q, setQ] = useState('');
  const [active, setActive] = useState(0);
  const shown = options.filter(o => o.label.toLowerCase().includes(q.trim().toLowerCase()));
  const listId = useRef(`pl-pick-${Math.random().toString(36).slice(2, 8)}`).current;
  return (
    <div className="pl-pick">
      <input className="control" autoFocus value={q} placeholder={placeholder} aria-label={placeholder} role="combobox" aria-expanded="true"
        aria-controls={listId} aria-activedescendant={shown[active] ? `${listId}-${active}` : undefined}
        onChange={e => { setQ(e.target.value); setActive(0); }}
        onKeyDown={e => {
          if (is('tree.down', e)) { e.preventDefault(); setActive(a => Math.min(shown.length - 1, a + 1)); }
          else if (is('tree.up', e)) { e.preventDefault(); setActive(a => Math.max(0, a - 1)); }
          else if (e.key === 'Enter' && shown[active]) { e.preventDefault(); onPick(shown[active]); }
        }} />
      <ul className="pl-pick-list" role="listbox" id={listId} aria-label={placeholder}>
        {shown.map((o, k) => (
          <li key={o.id} id={`${listId}-${k}`} role="option" aria-selected={k === active} className={cx('pl-pick-opt', k === active && 'is-active')}
            onMouseEnter={() => setActive(k)} onMouseDown={e => { e.preventDefault(); onPick(o); }}>
            <span>{o.label}</span>{o.secondary && <span className="pl-pick-sec">{o.secondary}</span>}
          </li>
        ))}
        {!shown.length && <li className="pl-pick-empty hint">{empty}</li>}
      </ul>
    </div>
  );
}

/** Link the item to a document of one kind, at a section (the document's own headings) or the whole document. */
function LinkPicker({ kind, itemId, label }: { kind: 'spec' | 'design' | 'tech'; itemId: string; label: string }) {
  const pid = useStore(s => s.activeProjectId);
  const [docs, setDocs] = useState<RoadmapLinkTarget[] | null>(null);
  const noun = kind === 'spec' ? 'spec' : kind === 'design' ? 'design document' : 'technical design';
  return (
    <Popover kind="dialog" label={label} width={380} placement="bottom-end"
      onOpenChange={o => { if (o && pid) void api.roadmapLinkTargets(pid).then(r => setDocs(r.documents)).catch(e => toast((e as Error).message)); }}
      trigger={({ triggerProps }) => <Button size="sm" {...triggerProps}>{label}</Button>}>
      {close => !docs ? <p className="hint pl-pick-empty">Loading…</p> : (
        <PickList placeholder={`Find a ${noun} section…`} empty={docs.some(d => d.kind === kind) ? 'No section matches.' : `No ${noun} in this project yet.`}
          options={docs.filter(d => d.kind === kind).flatMap(d => [
            { id: `${d.id}|`, label: d.title, secondary: `whole document · ${d.approvedNumber != null ? `approved v${d.approvedNumber}` : 'not approved'}` },
            ...d.sections.map(sec => ({ id: `${d.id}|${sec}`, label: `${d.title} › ${sec.split(' > ').slice(1).join(' › ') || sec}`, secondary: 'section' })),
          ])}
          onPick={async o => {
            const [ref, section] = o.id.split('|');
            close();
            if (await attempt(() => api.addRoadmapLink(itemId, { type: kind, ref, ...(section ? { section } : {}) }))) await loadRoadmap();
          }} />
      )}
    </Popover>
  );
}

/** Depends on (owner-editable: add from the roadmap, remove) and Blocks (read-only), with each item's status. */
function Dependencies({ node: n, r, index }: { node: RoadmapNode; r?: Readiness; index: Map<string, Place> }) {
  const deps = n.dependsOn.map(id => ({ id, node: index.get(id)?.node }));
  const blocks = (r?.blocks ?? []).map(id => index.get(id)?.node).filter((x): x is RoadmapNode => !!x);
  const unfinished = new Set(r?.blockedBy ?? []);
  const save = (dependsOn: string[]) => void attempt(async () => { await api.updateRoadmapItem(n.id, { dependsOn }); await loadRoadmap(); });
  const own = new Set([n.id, ...collectIds(n)]);
  const options: PickOption[] = [...index.values()].filter(p => !own.has(p.node.id) && !n.dependsOn.includes(p.node.id))
    .map(p => ({ id: p.node.id, label: p.node.title, secondary: `${LEVEL_LABEL[p.node.level]} · ${STATUS_LABEL[p.node.effectiveStatus]}` }));
  return (
    <section className="pl-section" aria-label="Dependencies">
      <div className="pl-h-row">
        <h4 className="pl-h">Depends on</h4>
        <Popover kind="dialog" label="Add a dependency" width={380} placement="bottom-end"
          trigger={({ triggerProps }) => <LinkButton {...triggerProps}>Add…</LinkButton>}>
          {close => <PickList placeholder="Find an item…" empty="No item matches." options={options}
            onPick={o => { close(); save([...n.dependsOn, o.id]); }} />}
        </Popover>
      </div>
      {deps.length ? (
        <ul className="pl-deps">
          {deps.map(d => (
            <li key={d.id} className={cx(unfinished.has(d.id) && 'is-open')}>
              {d.node ? <>
                <StatusWord level={d.node.level} status={d.node.effectiveStatus} />
                <LinkButton look="row" onClick={() => selectRoadmapItem(d.id)}>{d.node.title}</LinkButton>
              </> : <span className="hint">(removed item: never blocks)</span>}
              <span className="spacer" />
              <IconButton icon="close" size="sm" label={`Remove the dependency on “${d.node?.title ?? 'removed item'}”`} onClick={() => save(n.dependsOn.filter(x => x !== d.id))} />
            </li>
          ))}
        </ul>
      ) : <p className="hint">Nothing. It can be built on its own.</p>}
      {unfinished.size > 0 && isLeaf(n) && <p className="hint pl-note">Build starts it only when every dependency is Done.</p>}
      {blocks.length > 0 && <>
        <h4 className="pl-h">Blocks</h4>
        <ul className="pl-deps">{blocks.map(b => (
          <li key={b.id}><StatusWord level={b.level} status={b.effectiveStatus} /><LinkButton look="row" onClick={() => selectRoadmapItem(b.id)}>{b.title}</LinkButton></li>
        ))}</ul>
      </>}
    </section>
  );
}
const collectIds = (n: RoadmapNode): string[] => n.children.flatMap(c => [c.id, ...collectIds(c)]);

// ------------------------------------------------------------------ column: technical design

/** The Engineering room's document: the project's technical design (explicit kind 'tech'), or how to get one. */
function TechDesignTab({ onAsk }: { onAsk: (text: string) => void }) {
  const docs = useStore(s => s.docs);
  const selectedDoc = useStore(s => s.selectedDocId);
  const steps = useStore(s => s.stageSummary?.plan.needsTechDesign ?? 0);
  const tech = docs.filter(d => d.kind === 'tech');
  const current = docs.find(d => d.id === selectedDoc);
  // Show a technical design here unless a document was opened on purpose (a chip or a link).
  useEffect(() => { if (tech.length && (!current || current.kind !== 'tech') && !getState().docFocus) void attempt(() => selectDoc(tech[0].id)); }, [tech.length, current?.id]);
  if (!tech.length) {
    return (
      <EmptyState icon="doc" title="No technical design yet"
        action={<Button size="sm" onClick={() => onAsk('Write the technical design for the steps that need one: storage, interfaces and the order of the work.')}>Ask in the Engineering chat</Button>}>
        {steps ? `${steps} step${steps === 1 ? ' needs' : 's need'} an approved technical design before Ready.` : 'Steps marked “Needs a technical design” link to it before Ready.'}
      </EmptyState>
    );
  }
  return <WithSectionNotes><div className="doc-scroll pl-tech"><DocumentsTab stage="plan" /></div></WithSectionNotes>;
}
