// Work: the project's implementation side (docs/ORCHESTRATOR.md §3–4, §8 O5) — Work mode, a "Needs you" strip, the org
// chart (CTO › tickets › workers and reviewers › their sub-agents), tickets, one agent's transcript, and the CTO itself
// (chat, questions, decisions, notes, settings). Every value shown comes from an explicit server field; nothing is estimated.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { api } from '../api.ts';
import {
  attempt, closeWork, loadReview, readPref, refreshCto, selectWorkNode, setWorkMode, toast, useStore, writePref,
} from '../store.ts';
import {
  TERMINAL_STATES, type AgentBlocked, type AgentEvent, type AgentNode, type CtoDecision, type CtoNote, type CtoNoteLog, type CtoQuestion, type CtoView, type ModelInfo,
  type NodeState, type Repo, type Ticket, type TicketDetail, type TicketPhase, type MergeCard,
} from '../types.ts';
import { EFFORT_LABEL, timeLabel } from '../lib.ts';
import { Markdown } from './Markdown.tsx';
import { MergeCardView, MergeFeed, OrchSettingsDialog } from './Merge.tsx';
import {
  Banner, Button, Card, Checkbox, ClaudeStar, Dialog, EmptyState, IconButton, RadioGroup, RowButton, Segmented, Select, Stepper, Switch, Tabs, confirmAction, cx,
  type ListOption,
  SectionHeader,
  LinkButton,
  Tag,
} from '../ui/index.ts';
import { scrollMotion } from '../theme.ts';
import { is } from '../shortcuts.ts';

// ------------------------------------------------------------------ fixed mappings (mirrors of server constants)

/** server/orchestrator/attempts.ts MAX_ATTEMPTS / MAX_OUTPUTS. */
const MAX_ATTEMPTS = 2;
const MAX_OUTPUTS = 3;
/** server/orchestrator/cto/memory.ts NOTE_MAX_CHARS / NOTE_KEY. */
const NOTE_MAX = 2000;
const NOTE_KEY = /^[A-Za-z0-9_.-]{1,64}$/;
/** Efforts the server accepts for the CTO (server/orchestrator/cto/service.ts updateSettings). */
const CTO_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

export const STATE_LABEL: Record<NodeState, string> = {
  queued: 'Queued', starting: 'Starting', running: 'Running', waiting_input: 'Waiting for input', idle: 'Idle',
  completed: 'Completed', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted',
};
const PHASE_LABEL: Record<TicketPhase, string> = {
  open: 'Open', working: 'Working', checking: 'Checking', reviewing: 'In review', cto_revision: 'CTO revising',
  awaiting_merge: 'Awaiting merge', merged: 'Merged', escalated: 'Escalated to you', cancelled: 'Cancelled',
};
const PAUSE_LABEL = { usage_limit: 'paused: usage limit', owner_stopped: 'paused: stopped by you', waiting_for_owner: 'paused: waiting for you' } as const;
const KIND_LABEL = { cto: 'CTO', worker: 'Worker', reviewer: 'Reviewer' } as const;

const isTerminal = (s: NodeState) => TERMINAL_STATES.includes(s);
/** A stable empty list for store selectors (a new [] each call would re-render forever). */
const NO_MERGES: MergeCard[] = [];
const nodeLabel = (n: AgentNode) => (n.kind === 'subagent' ? n.name : KIND_LABEL[n.kind]);
const modelOf = (n: AgentNode) => n.modelObserved ?? n.modelRequested;
const effortOf = (n: AgentNode) => n.effortObserved ?? n.effortRequested;

export function fmtTokens(n: number) {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}
/** Sums the reported token fields of several nodes. */
const sumTokens = (ns: AgentNode[]) => ns.reduce((t, n) => ({ input: t.input + n.tokens.input, output: t.output + n.tokens.output,
  cacheRead: t.cacheRead + n.tokens.cacheRead, cacheWrite: t.cacheWrite + n.tokens.cacheWrite, total: t.total + n.tokens.total }),
  { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
/** All four reported numbers, for tooltips and details. */
const tokensDetail = (t: AgentNode['tokens']) =>
  `Reported: output ${t.output.toLocaleString()} · cache read ${t.cacheRead.toLocaleString()} · cache write ${t.cacheWrite.toLocaleString()} · input ${t.input.toLocaleString()}`;
/** Output and cached tokens shown apart (cache reads re-send context and dominate the total), with every number in the tooltip. */
function TokenCount({ tokens }: { tokens: AgentNode['tokens'] }) {
  return <span className="num" data-tip={tokensDetail(tokens)}>{fmtTokens(tokens.output)} out · {fmtTokens(tokens.cacheRead)} cached</span>;
}
export function fmtDuration(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
/** Running time from the node's own start/end times (it stops counting when the agent finishes). */
function elapsed(n: AgentNode, now: number): number | null {
  if (!n.startedAt) return null;
  if (isTerminal(n.state)) return n.durationMs ?? (n.endedAt ? Date.parse(n.endedAt) - Date.parse(n.startedAt) : null);
  return now - Date.parse(n.startedAt);
}
/** A clock that ticks once a second while `on` (live ages). */
function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

type CtoTab = 'chat' | 'questions' | 'decisions' | 'notes' | 'settings';

// ------------------------------------------------------------------ the view

export function WorkView() {
  const project = useStore(s => s.projects.find(p => p.id === s.activeProjectId));
  const work = useStore(s => s.work);
  const selected = useStore(s => s.workSelected);
  const [tab, setTab] = useState<CtoTab>('chat');
  const [openTicket, setOpenTicket] = useState<string | null>(null);
  const [mergeOpen, setMergeOpen] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const workMode = work?.agents?.workMode ?? project?.workMode ?? false;
  const nodes = work?.agents?.nodes ?? [];
  const selectedNode = selected ? nodes.find(n => n.id === selected) : undefined;
  return (
    <main className="chat work-main" aria-label="Work"
      onKeyDown={e => { if (is('view.close', e) && selected && !e.defaultPrevented) { e.preventDefault(); selectWorkNode(null); } }}>
      <header className="chat-head">
        <IconButton label="Back to the discussion" icon="arrowLeft" onClick={closeWork} />
        <div className="chat-title">
          <span className="group-title">Work</span>
          {project && <span className="usage-sub">{project.name}</span>}
        </div>
        <span className="spacer" />
        <Button size="sm" onClick={() => setSettingsOpen(true)} data-tip="Reviewers, merge policy, protected paths, check commands">Reviews and merging</Button>
      </header>
      {settingsOpen && <OrchSettingsDialog onClose={() => setSettingsOpen(false)} />}
      {mergeOpen && <MergeDialog ticketId={mergeOpen} onClose={() => setMergeOpen(null)} />}
      {!work?.agents || !work.cto ? <div className="work-scroll"><p className="hint work-loading">Loading…</p></div> : (
        <div className="work-scroll">
          <div className="work-inner">
            <WorkModeSwitch on={workMode} running={work.agents.running.length} />
            {!workMode && (
              <Banner tone="info" actions={<Button size="sm" variant="primary" onClick={() => void toggleWorkMode(true, 0)}>Turn on Work mode</Button>}>
                Work mode is off: the CTO does not run and no agents start. Your roadmap, tickets and past transcripts stay readable.
              </Banner>
            )}
            <NeedsYou nodes={nodes} tickets={work.tickets ?? []} cto={work.cto} onQuestions={() => setTab('questions')}
              onTicket={id => setOpenTicket(id)} onMerge={id => setMergeOpen(id)} />
            <div className="work-grid">
              <section className="work-left" aria-label="Org chart and tickets">
                <OrgChart nodes={nodes} tickets={work.tickets ?? []} cto={work.cto} workMode={workMode} running={work.agents.running} selected={selected} />
                <TicketList tickets={work.tickets ?? []} nodes={nodes} open={openTicket} onOpen={setOpenTicket} />
                <MergeFeed />
              </section>
              <section className="work-right" aria-label={selectedNode ? 'Transcript' : 'CTO'}>
                {selected
                  ? (selectedNode
                    ? <Transcript key={selectedNode.id} node={selectedNode} nodes={nodes} running={work.agents.running} tickets={work.tickets ?? []} />
                    : <Card as="div"><EmptyState icon="search" title="Agent not found"
                        action={<Button onClick={() => selectWorkNode(null)}>Back to the CTO</Button>}>It is not part of this project.</EmptyState></Card>)
                  : <CtoPanel cto={work.cto} workMode={workMode} tab={tab} onTab={setTab} />}
              </section>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

/** The ticket's undecided merge candidate, as a dialog (from Needs you). */
function MergeDialog({ ticketId, onClose }: { ticketId: string; onClose: () => void }) {
  const m = useStore(s => s.work?.merges?.merges.find(x => x.ticketId === ticketId && ['awaiting_owner', 'ready_to_merge', 'merging'].includes(x.status)));
  const last = useStore(s => s.work?.merges?.merges.find(x => x.ticketId === ticketId));
  const shown = m ?? last;
  return (
    <Dialog title="Merge" onClose={onClose} size="lg">
      {shown ? <MergeCardView m={shown} /> : <p className="hint">This ticket has no merge candidate.</p>}
    </Dialog>
  );
}

async function toggleWorkMode(on: boolean, running: number) {
  if (!on && running > 0 && !(await confirmAction({
    title: 'Turn off Work mode?', confirmLabel: 'Turn off and stop agents', danger: true,
    body: `${running} running agent${running === 1 ? '' : 's'} will be stopped. Stopped agents are recorded as stopped, not failed; tickets keep their place.`,
  }))) return;
  const res = await attempt(() => setWorkMode(on));
  if (res) toast(on ? 'Work mode on' : `Work mode off${res.stopped ? ` · stopped ${res.stopped}` : ''}`, 'info');
}

function WorkModeSwitch({ on, running }: { on: boolean; running: number }) {
  return (
    <div className="work-mode">
      <Switch checked={on} onChange={e => void toggleWorkMode(e.target.checked, running)} label={`Work mode ${on ? 'on' : 'off'}`}
        description={on ? 'The CTO takes your messages, cuts tickets from Ready roadmap items and starts workers and reviewers on your Claude and ChatGPT plans.'
          : 'Nothing runs. Turning it on lets the CTO take your messages and start agents on your plans.'} />
    </div>
  );
}

// ------------------------------------------------------------------ Needs you (explicit states only)

function NeedsYou({ nodes, tickets, cto, onQuestions, onTicket, onMerge }: {
  nodes: AgentNode[]; tickets: Ticket[]; cto: CtoView; onQuestions: () => void; onTicket: (id: string) => void; onMerge: (ticketId: string) => void;
}) {
  const pid = useStore(s => s.activeProjectId)!;
  const allMerges = useStore(s => s.work?.merges?.merges);
  const merges = allMerges ?? NO_MERGES;
  const roots = nodes.filter(n => n.parentId === null);
  const ticketTitle = (id: string | null) => (id ? tickets.find(t => t.id === id)?.title : undefined);
  const items: { key: string; tone: 'review' | 'error' | 'approved'; text: ReactNode; action: ReactNode }[] = [];
  const open = cto.questions.filter(q => q.status === 'open');
  if (open.length) {
    items.push({ key: 'q', tone: 'review', text: <>The CTO asked {open.length === 1 ? 'a question' : `${open.length} questions`}: <span className="needs-quote"><Markdown text={open[0].text} /></span></>,
      action: <Button size="sm" onClick={onQuestions}>Answer</Button> });
  }
  for (const n of nodes.filter(x => x.state === 'waiting_input')) {
    items.push({ key: `w-${n.id}`, tone: 'review',
      text: <>{nodeLabel(n)}{ticketTitle(n.ticketId) ? <> on <strong>{ticketTitle(n.ticketId)}</strong></> : ''} is waiting for input{n.waitingFor ? `: ${n.waitingFor}` : ''}</>,
      action: <Button size="sm" onClick={() => selectWorkNode(n.id)}>Open</Button> });
  }
  for (const t of tickets.filter(x => x.state.phase === 'escalated' || x.state.paused?.reason === 'waiting_for_owner')) {
    items.push({ key: `e-${t.id}`, tone: 'review',
      text: <><strong>{t.title}</strong> {t.state.phase === 'escalated' ? `was escalated to you${t.escalation ? `: ${t.escalation.reason}` : ''}` : 'is waiting for you'}</>,
      action: <Button size="sm" onClick={() => onTicket(t.id)}>Show ticket</Button> });
  }
  // Approved changes waiting for the owner's merge decision (eligible ones are the CTO's to merge under the policy).
  for (const m of merges.filter(x => x.status === 'awaiting_owner')) {
    items.push({ key: `m-${m.id}`, tone: 'approved',
      text: <><strong>{m.ticketTitle}</strong> was approved by its reviewers and waits for your merge decision{m.reasons.length ? <span className="needs-quote"> — {m.reasons[0]}{m.reasons.length > 1 ? ` (+${m.reasons.length - 1})` : ''}</span> : null}</>,
      action: <Button size="sm" onClick={() => onMerge(m.ticketId)}>Review merge</Button> });
  }
  for (const n of roots.filter(x => x.state === 'failed' && !x.dismissedAt)) {
    items.push({ key: `f-${n.id}`, tone: 'error',
      text: <>{nodeLabel(n)}{ticketTitle(n.ticketId) ? <> on <strong>{ticketTitle(n.ticketId)}</strong></> : ''} failed{n.error ? `: ${n.error}` : ''}</>,
      action: <span className="row needs-actions">
        <Button size="sm" onClick={() => selectWorkNode(n.id)}>Open</Button>
        <Button size="sm" onClick={() => void attempt(() => api.dismissAgent(n.id))}>Dismiss</Button>
      </span> });
  }
  if (!items.length) return null;
  return (
    <section className="needs-you" aria-label="Needs you">
      <SectionHeader as="h2" title="Needs you" count={items.length} />
      <ul>
        {items.map(i => (
          <li key={i.key} className={`needs-item tone-${i.tone}`}>
            <span className="needs-text">{i.text}</span>
            {i.action}
          </li>
        ))}
      </ul>
    </section>
  );
}

// ------------------------------------------------------------------ org chart

interface Row { key: string; depth: number; guides: string; node?: AgentNode; ticket?: Ticket; group?: string; count?: number; collapsible: boolean }

/** CTO › tickets (by each agent's ticketId) › workers and reviewers › their sub-agents (by parentId). */
function buildRows(nodes: AgentNode[], tickets: Ticket[], collapsed: Set<string>): Row[] {
  const byParent = new Map<string | null, AgentNode[]>();
  for (const n of [...nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))) {
    const k = n.parentId;
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k)!.push(n);
  }
  const roots = byParent.get(null) ?? [];
  const ctoRoots = roots.filter(n => n.kind === 'cto');
  const others = roots.filter(n => n.kind !== 'cto');
  const rows: Row[] = [];
  const walk = (n: AgentNode, depth: number, guides: string, last: boolean) => {
    const kids = byParent.get(n.id) ?? [];
    rows.push({ key: n.id, depth, guides: guides + (last ? '└─ ' : '├─ '), node: n, collapsible: kids.length > 0 });
    if (collapsed.has(n.id)) return;
    kids.forEach((k, i) => walk(k, depth + 1, guides + (last ? '   ' : '│  '), i === kids.length - 1));
  };
  // Tickets that have agents, then tickets still in play without one yet; agents without a ticket last.
  const withAgents = tickets.filter(t => others.some(n => n.ticketId === t.id));
  const pending = tickets.filter(t => !withAgents.includes(t) && !['merged', 'cancelled'].includes(t.state.phase));
  const groups: { key: string; ticket?: Ticket; label?: string; members: AgentNode[] }[] = [
    ...[...withAgents, ...pending].map(t => ({ key: `t-${t.id}`, ticket: t, members: others.filter(n => n.ticketId === t.id) })),
  ];
  const loose = others.filter(n => !n.ticketId || !tickets.some(t => t.id === n.ticketId));
  if (loose.length) groups.push({ key: 'loose', label: 'Without a ticket', members: loose });
  const earlier = ctoRoots.slice(0, -1);
  if (earlier.length) groups.push({ key: 'cto-earlier', label: 'Earlier CTO processes', members: earlier });
  groups.forEach((g, gi) => {
    const last = gi === groups.length - 1;
    rows.push({ key: g.key, depth: 1, guides: last ? '└─ ' : '├─ ', ticket: g.ticket, group: g.label, count: g.members.length,
      collapsible: g.members.length > 0 });
    if (collapsed.has(g.key)) return;
    g.members.forEach((n, i) => walk(n, 2, last ? '   ' : '│  ', i === g.members.length - 1));
  });
  return rows;
}

function OrgChart({ nodes, tickets, cto, workMode, running, selected }: {
  nodes: AgentNode[]; tickets: Ticket[]; cto: CtoView; workMode: boolean; running: string[]; selected: string | null;
}) {
  const pid = useStore(s => s.activeProjectId)!;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(readPref<string[]>(`work.collapsed.${pid}`, ['cto-earlier'])));
  const toggle = (k: string) => setCollapsed(c => {
    const n = new Set(c);
    if (n.has(k)) n.delete(k); else n.add(k);
    writePref(`work.collapsed.${pid}`, [...n]);
    return n;
  });
  const rows = useMemo(() => buildRows(nodes, tickets, collapsed), [nodes, tickets, collapsed]);
  const now = useNow(nodes.some(n => !isTerminal(n.state) && n.startedAt));
  const ctoRoot = [...nodes].filter(n => n.parentId === null && n.kind === 'cto').sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
  const list = useRef<HTMLDivElement>(null);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = [...(list.current?.querySelectorAll<HTMLElement>('[data-row]') ?? [])];
    const i = items.indexOf(document.activeElement as HTMLElement);
    const edge = is('tree.first', e) || is('tree.last', e);
    const to = is('tree.down', e) ? i + 1 : is('tree.up', e) ? i - 1 : is('tree.first', e) ? 0 : is('tree.last', e) ? items.length - 1 : -2;
    if (to === -2 || i < 0 && !edge) return;
    e.preventDefault();
    items[Math.max(0, Math.min(items.length - 1, to))]?.focus();
  };
  const totals = sumTokens(nodes);
  const active = nodes.filter(n => !isTerminal(n.state)).length;
  return (
    <Card className="org" label="Org chart" title="Org chart" meta={<span data-tip={tokensDetail(totals)}>{`${active} active · ${nodes.length} agent${nodes.length === 1 ? '' : 's'} · ${fmtTokens(totals.output)} out · ${fmtTokens(totals.cacheRead)} cached`}</span>}>
      <div className="org-tree" role="tree" aria-label="Agents" ref={list} onKeyDown={onKey}>
        <RowButton data-row role="treeitem" className="org-row org-cto" selected={!selected} aria-selected={!selected}
          tabIndex={0} onClick={() => selectWorkNode(null)}>
          <span className={cx('org-glyph is-claude', `st-cto-${ctoState(cto, workMode).tone}`)} aria-hidden="true" />
          <span className="org-main">
            <span className="org-name">CTO</span>
            <span className="org-task">{cto.settings.model} · {EFFORT_LABEL[cto.settings.effort] ?? cto.settings.effort} effort</span>
          </span>
          <span className="org-meta">
            {ctoRoot && <TokenCount tokens={sumTokens(nodes.filter(n => n.rootId === ctoRoot.id))} />}
            <span className="org-state">{ctoState(cto, workMode).label}</span>
          </span>
        </RowButton>
        {rows.map(r => r.node
          ? <NodeRow key={r.key} row={r} n={r.node} now={now} selected={selected === r.node.id}
              collapsed={collapsed.has(r.key)} onToggle={() => toggle(r.key)} />
          : <GroupRow key={r.key} row={r} collapsed={collapsed.has(r.key)} onToggle={() => toggle(r.key)} />)}
        {rows.length === 0 && (
          <p className="hint org-empty">No workers yet. The CTO cuts tickets from <strong>Ready</strong> roadmap items and starts workers on them.</p>
        )}
      </div>
      <p className="hint rm-legend org-legend">
        <span className="org-glyph st-running" aria-hidden="true" /> running · <span className="org-glyph st-waiting_input" aria-hidden="true" /> waiting for
        input · <span className="org-glyph st-idle" aria-hidden="true" /> idle · <span className="org-glyph st-completed" aria-hidden="true" /> completed ·{' '}
        <span className="org-glyph st-failed" aria-hidden="true" /> failed · <span className="org-glyph st-stopped" aria-hidden="true" /> stopped or interrupted
      </p>
    </Card>
  );
}

function GroupRow({ row, collapsed, onToggle }: { row: Row; collapsed: boolean; onToggle: () => void }) {
  const t = row.ticket;
  return (
    <RowButton data-row role="treeitem" expanded={row.collapsible ? !collapsed : undefined}
      className={cx('org-row org-group', t && 'is-ticket')} tabIndex={-1} onClick={onToggle}
      onKeyDown={e => { if ((is('tree.collapse', e) && !collapsed) || (is('tree.expand', e) && collapsed)) { e.preventDefault(); onToggle(); } }}>
      <span className="org-guide" aria-hidden="true">{row.guides}</span>
      <span className="org-twisty" aria-hidden="true">{row.collapsible ? (collapsed ? '▸' : '▾') : ' '}</span>
      <span className="org-head">
        {t ? <><Tag>ticket</Tag><span className="org-name org-clip" data-tip={t.title}>{t.title}</span></> : <span className="org-name is-muted">{row.group}</span>}
      </span>
      <span className="org-meta">
        {t && <TicketProgress t={t} />}
        {!t && <span className="num">{row.count}</span>}
      </span>
    </RowButton>
  );
}

function TicketProgress({ t }: { t: Ticket }) {
  const s = t.state;
  return (
    <>
      {s.attempt > 0 && <span className="num" data-tip="Attempt (of 2)">attempt {s.attempt}/{MAX_ATTEMPTS}</span>}
      {s.output > 0 && <span className="num" data-tip="Output in this attempt (of 3)">output {s.output}/{MAX_OUTPUTS}</span>}
      <span className={`tk-phase ph-${s.phase}`}>{PHASE_LABEL[s.phase]}{s.paused ? ` · ${PAUSE_LABEL[s.paused.reason]}` : ''}</span>
    </>
  );
}

function NodeRow({ row, n, now, selected, collapsed, onToggle }: {
  row: Row; n: AgentNode; now: number; selected: boolean; collapsed: boolean; onToggle: () => void;
}) {
  const age = elapsed(n, now);
  const model = modelOf(n);
  const effort = effortOf(n);
  // Lines below the first continue the guides of the levels above (│), so the tree reads as one drawing.
  const cont = row.guides.slice(0, -3) + (row.guides.endsWith('└─ ') ? '   ' : '│  ');
  const peek = n.state === 'waiting_input' ? n.waitingFor : n.state === 'failed' ? n.error : null;
  return (
    <RowButton data-row role="treeitem" aria-selected={selected} expanded={row.collapsible ? !collapsed : undefined}
      className={cx('org-row org-node', `kind-${n.kind}`)} selected={selected} tabIndex={-1}
      onClick={() => selectWorkNode(n.id)}
      onKeyDown={e => {
        if (row.collapsible && ((is('tree.collapse', e) && !collapsed) || (is('tree.expand', e) && collapsed))) { e.preventDefault(); onToggle(); }
      }}>
      <span className="org-guide" aria-hidden="true">{row.guides}<span className="org-guide-cont">{`${cont}\n`.repeat(8)}</span></span>
      <span className="org-twisty" aria-hidden="true" onClick={e => { if (row.collapsible) { e.stopPropagation(); onToggle(); } }}>
        {row.collapsible ? (collapsed ? '▸' : '▾') : ' '}
      </span>
      <span className="org-head">
        <span className={cx('org-glyph', n.harness === 'claude_code' && 'is-claude', `st-${n.state}`)} aria-hidden="true" />
        <span className="org-name">{nodeLabel(n)}</span>
        {n.location === 'cloud' && <Tag tip="Runs in the cloud">cloud</Tag>}
        {model && <span className="org-model">{model}{effort ? ` · ${effort}` : ''}</span>}
      </span>
      <span className="org-meta">
        {n.state === 'running' && n.lastToolName && <span className="org-tool" data-tip="Last tool used">{n.lastToolName}</span>}
        {n.tokens.total > 0 && <TokenCount tokens={n.tokens} />}
        {age !== null && <span className="num org-age" data-tip={isTerminal(n.state) ? 'Ran for' : 'Running for'}>{fmtDuration(age)}</span>}
        <span className={cx('org-state', `st-${n.state}`)}>{STATE_LABEL[n.state]}</span>
      </span>
      {n.taskLabel && n.kind !== 'cto' && <span className="org-task">{n.taskLabel}{n.parentId === null && n.ticketAttempt ? ` · attempt ${n.ticketAttempt}${n.ticketOutput ? `, output ${n.ticketOutput}` : ''}` : ''}</span>}
      {n.blocked && <span className="org-task is-error">{n.blocked.detail}</span>}
      {/* Peek: what it is waiting for, or why it failed (explicit fields). */}
      {peek && <span className={cx('org-peek', n.state === 'failed' && 'is-error')}>{peek}</span>}
    </RowButton>
  );
}

// ------------------------------------------------------------------ tickets

function TicketList({ tickets, nodes, open, onOpen }: { tickets: Ticket[]; nodes: AgentNode[]; open: string | null; onOpen: (id: string | null) => void }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => { if (open) ref.current?.querySelector(`[data-ticket="${open}"]`)?.scrollIntoView({ block: 'nearest', behavior: scrollMotion() }); }, [open]);
  return (
    <Card label="Tickets" ref={ref} title="Tickets" meta={`${tickets.filter(t => !['merged', 'cancelled'].includes(t.state.phase)).length} open · ${tickets.length} total`}>
      {tickets.length === 0 ? (
        <p className="hint">No tickets yet. The CTO cuts one per <strong>Ready</strong> leaf item on the roadmap.</p>
      ) : (
        <ul className="tk-list">
          {tickets.map(t => (
            <li key={t.id} data-ticket={t.id} className={cx('tk', open === t.id && 'is-open')}>
              <RowButton className="tk-row" expanded={open === t.id} onClick={() => onOpen(open === t.id ? null : t.id)}>
                <span className="org-twisty" aria-hidden="true">{open === t.id ? '▾' : '▸'}</span>
                <span className="tk-title">{t.title}</span>
                <span className="org-meta"><TicketProgress t={t} /><span className="hint">{timeLabel(t.updatedAt)}</span></span>
              </RowButton>
              {open === t.id && <TicketDetailView id={t.id} updatedAt={t.updatedAt} nodes={nodes} />}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function TicketDetailView({ id, updatedAt, nodes }: { id: string; updatedAt: string; nodes: AgentNode[] }) {
  const [d, setD] = useState<TicketDetail | null>(null);
  const allMerges = useStore(s => s.work?.merges?.merges);
  const merges = useMemo(() => (allMerges ?? NO_MERGES).filter(m => m.ticketId === id), [allMerges, id]);
  useEffect(() => { void attempt(async () => setD(await api.ticket(id))); }, [id, updatedAt]);
  if (!d) return <p className="hint tk-detail">Loading…</p>;
  const t = d.ticket;
  return (
    <div className="tk-detail">
      {t.escalation && (
        <div className="tk-escalation">
          <p><strong>Escalated:</strong> {t.escalation.reason}</p>
          <ul>{t.escalation.attempts.map(a => (
            <li key={a.number}>Attempt {a.number}: {a.outcome ?? 'no outcome'}{a.failureReason ? ` — ${a.failureReason}` : ''}{a.findings.length ? ` (${a.findings.length} findings)` : ''}
              {a.branch && <code> {a.branch}</code>}</li>
          ))}</ul>
        </div>
      )}
      <div className="rm-section">
        <h4>Instructions from the CTO</h4>
        {t.instructions ? <div className="tk-instructions"><Markdown text={t.instructions} /></div> : <p className="hint">None yet.</p>}
      </div>
      <div className="rm-section">
        <h4>Attempts</h4>
        {d.attempts.length === 0 ? <p className="hint">Not started.</p> : (
          <ul className="tk-attempts">
            {d.attempts.map(a => {
              const worker = a.workerNodeId ? nodes.find(n => n.id === a.workerNodeId) : undefined;
              return (
                <li key={a.id}>
                  <span className="subhead">Attempt {a.number}</span>{' '}
                  <span className={cx('tk-outcome', a.outcome && `is-${a.outcome}`)}>{a.outcome === 'approved' ? 'Approved' : a.outcome === 'failed' ? 'Failed' : 'In progress'}</span>
                  {a.branch && <code className="tk-branch">{a.branch}</code>}
                  {worker && <LinkButton size="sm" onClick={() => selectWorkNode(worker.id)}>Worker transcript</LinkButton>}
                  {a.failureReason && <p className="hint">{a.failureReason}</p>}
                  {a.findings.length > 0 && <ul className="tk-findings">{a.findings.map((f, i) => <li key={i}>{f}</li>)}</ul>}
                </li>
              );
            })}
          </ul>
        )}
      </div>
      {merges.length > 0 && (
        <div className="rm-section">
          <h4>Merge</h4>
          <MergeCardView m={merges[0]} compact />
          {merges.length > 1 && (
            <details className="cto-older"><summary>Earlier candidates ({merges.length - 1})</summary>
              {merges.slice(1).map(m => <MergeCardView key={m.id} m={m} compact />)}
            </details>
          )}
        </div>
      )}
      <details className="tk-log">
        <summary>Procedure log ({d.log.length})</summary>
        <ol>
          {d.log.map(l => (
            <li key={l.seq}><span className="rm-time">{timeLabel(l.at)}</span> <code>{l.event.type}</code> {PHASE_LABEL[l.before.phase]} → {PHASE_LABEL[l.after.phase]}</li>
          ))}
        </ol>
      </details>
    </div>
  );
}

// ------------------------------------------------------------------ transcript

/** Which stored events belong to a node: the main thread for a root; for a sub-agent, events tagged with its id. */
function eventsFor(node: AgentNode, events: AgentEvent[]): AgentEvent[] {
  if (node.parentId === null) {
    return events.filter(e => {
      const p = e.payload;
      if (e.type === 'codex') return !p.threadId || p.threadId === node.sessionId;
      return !(typeof p.agent_id === 'string') && (p.parent_tool_use_id === undefined || p.parent_tool_use_id === null);
    });
  }
  const key = node.externalKey;
  const toolUses = new Set(events.filter(e => e.type === 'system' && e.subtype === 'task_started' && e.payload.task_id === key && typeof e.payload.tool_use_id === 'string')
    .map(e => e.payload.tool_use_id as string));
  return events.filter(e => {
    const p = e.payload;
    if (e.type === 'codex') return p.threadId === key || p.thread?.id === key;
    return p.agent_id === key || p.task_id === key || (typeof p.parent_tool_use_id === 'string' && toolUses.has(p.parent_tool_use_id));
  });
}

function Transcript({ node, nodes, running, tickets }: { node: AgentNode; nodes: AgentNode[]; running: string[]; tickets: Ticket[] }) {
  const [events, setEvents] = useState<AgentEvent[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [raw, setRaw] = useState(false);
  const last = useRef(0);
  const root = nodes.find(n => n.id === node.rootId) ?? node;
  // Any node of this root changing (agent.updated) means new events were stored: fetch what came after the last one seen.
  const rootStamp = nodes.filter(n => n.rootId === node.rootId).reduce((m, n) => (n.updatedAt > m ? n.updatedAt : m), '');
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        for (;;) {
          const r = await api.agentEvents(node.id, last.current, 500);
          if (!live) return;
          if (r.events.length) { last.current = r.events.at(-1)!.seq; setEvents(prev => [...prev, ...r.events]); }
          if (r.events.length < 500) break;
        }
      } catch (e) { toast((e as Error).message); }
      if (live) setLoaded(true);
    })();
    return () => { live = false; };
  }, [node.id, rootStamp]);
  const mine = useMemo(() => (raw ? events : eventsFor(node, events)), [events, node, raw]);
  const now = useNow(!isTerminal(node.state));
  const age = elapsed(node, now);
  const ticket = node.ticketId ? tickets.find(t => t.id === node.ticketId) : undefined;
  const parent = node.parentId ? nodes.find(n => n.id === node.parentId) : undefined;
  const canStop = node.parentId === null && !isTerminal(node.state) && running.includes(node.id);
  const scroller = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => { if (atBottom.current) scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [mine.length]);

  const stop = async () => {
    if (!(await confirmAction({ title: `Stop this ${nodeLabel(node).toLowerCase()}?`, confirmLabel: 'Stop agent', danger: true,
      body: 'Its process is stopped, together with any sub-agents. It is recorded as stopped, not as a failure.' }))) return;
    const r = await attempt(() => api.stopAgent(node.id));
    if (r) toast(r.stopped ? 'Stopped' : 'It was not running', 'info');
  };
  return (
    <Card as="div" className="transcript">
      <header className="tr-head">
        <IconButton label="Back to the CTO" icon="arrowLeft" size="sm" onClick={() => selectWorkNode(null)} />
        <span className={cx('org-glyph', node.harness === 'claude_code' && 'is-claude', `st-${node.state}`)} aria-hidden="true" />
        <h2 className="section-h-title tr-title">{nodeLabel(node)}{node.taskLabel && node.kind !== 'cto' ? <span className="tr-task"> — {node.taskLabel}</span> : null}</h2>
        <span className={cx('org-state', `st-${node.state}`)}>{STATE_LABEL[node.state]}</span>
        {canStop && <Button variant="danger" size="sm" onClick={() => void stop()}>Stop</Button>}
      </header>
      <dl className="ukv tr-facts">
        {parent && <><dt>Started by</dt><dd><LinkButton size="sm" onClick={() => selectWorkNode(parent.id)}>{nodeLabel(parent)}</LinkButton></dd></>}
        {ticket && <><dt>Ticket</dt><dd>{ticket.title}</dd></>}
        <dt>Model</dt><dd>{node.modelObserved ?? '—'}{node.modelRequested && node.modelRequested !== node.modelObserved ? ` (requested ${node.modelRequested})` : ''}</dd>
        <dt>Effort</dt><dd>{node.effortObserved ?? node.effortRequested ?? '—'}{node.effortObserved && node.effortRequested && node.effortObserved !== node.effortRequested ? ` (requested ${node.effortRequested})` : ''}</dd>
        <dt>Harness</dt><dd>{node.harness === 'codex' ? 'Codex' : 'Claude Code'}{root.cliVersion ? ` ${root.cliVersion}` : ''} · {node.location}</dd>
        {node.branch && <><dt>Branch</dt><dd><code>{node.branch}</code></dd></>}
        <dt>Tokens</dt><dd className="num">{node.tokens.output.toLocaleString()} output · {node.tokens.cacheRead.toLocaleString()} cache read · {node.tokens.cacheWrite.toLocaleString()} cache write · {node.tokens.input.toLocaleString()} input{node.toolUses ? ` · ${node.toolUses} tool uses` : ''}</dd>
        {age !== null && <><dt>{isTerminal(node.state) ? 'Ran for' : 'Running for'}</dt><dd className="num">{fmtDuration(age)}</dd></>}
        {node.waitingFor && <><dt>Waiting for</dt><dd>{node.waitingFor}</dd></>}
        {node.error && <><dt>Error</dt><dd className="is-error">{node.error}</dd></>}
      </dl>
      {node.modelSummary && <p className="tr-summary"><Tag>Model-written summary</Tag> {node.modelSummary}</p>}
      <div className="tr-bar">
        <span className="hint">{mine.length} event{mine.length === 1 ? '' : 's'}{node.parentId === null && !raw ? ' · main thread' : ''}</span>
        <span className="spacer" />
        <Checkbox label="Raw events" checked={raw} onChange={e => setRaw(e.target.checked)} />
      </div>
      <div className="tr-scroll" ref={scroller} onScroll={() => {
        const el = scroller.current!; atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
      }}>
        {!loaded ? <p className="hint">Loading…</p>
          : mine.length === 0 ? <p className="hint">No events recorded yet.</p>
            : <ol className="tr-list">{mine.map(e => <EventLine key={e.seq} e={e} raw={raw} rootId={node.rootId} />)}</ol>}
      </div>
      {node.parentId === null && <AgentReply node={node} live={running.includes(node.id) || node.kind === 'cto'} />}
    </Card>
  );
}

const clip = (s: string, n = 400) => (s.length > n ? `${s.slice(0, n)}…` : s);
function toolInput(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const o = input as Record<string, unknown>;
  for (const k of ['command', 'file_path', 'path', 'pattern', 'description', 'prompt', 'query']) if (typeof o[k] === 'string') return clip(o[k] as string, 140);
  return clip(JSON.stringify(o), 140);
}
function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(c => (typeof c?.text === 'string' ? c.text : '')).join('\n');
  return '';
}

/** One stored event as a transcript line (fixed mapping by type/subtype; unknown events only in "Raw events"). */
function EventLine({ e, raw, rootId }: { e: AgentEvent; raw: boolean; rootId: string }) {
  const p = e.payload;
  const t = <span className="rm-time">{timeLabel(e.receivedAt)}</span>;
  const line = (cls: string, body: ReactNode) => <li className={`tr-ev ${cls}`}>{t}<div className="tr-body">{body}</div></li>;
  if (raw) return line('ev-raw', <><code>{e.type}{e.subtype ? `/${e.subtype}` : ''}</code><pre className="tr-json">{clip(JSON.stringify(p, null, 1), 4000)}</pre></>);
  if (e.type === 'al') {
    switch (e.subtype) {
      case 'spawn': return line('ev-app', <>Started by the app · {String(p.modelRequested ?? 'default model')}{p.effortRequested ? ` · ${p.effortRequested} effort` : ''}{p.cwd ? <> · in <code>{String(p.cwd)}</code></> : null}</>);
      case 'stop_requested': return line('ev-app', 'Stop requested');
      case 'exit': return line('ev-app', `Process exited${p.code !== undefined && p.code !== null ? ` (code ${p.code})` : ''}${p.signal ? ` · ${p.signal}` : ''}`);
      case 'failed': return line('ev-error', `Failed: ${String(p.error ?? '')}`);
      case 'error': return line('ev-error', `Error: ${String(p.error ?? '')}`);
      case 'interrupted': return line('ev-app', `Interrupted${p.reason ? `: ${p.reason}` : ''}`);
      case 'session': return line('ev-app', `Session ${String(p.sessionId ?? '')}`);
      case 'input': return line(p.from === 'owner' ? 'ev-owner' : 'ev-input', <>
        <Tag tone={p.from === 'owner' ? 'accent' : undefined}>{p.from === 'owner' ? 'You' : p.from === 'cto' ? 'From the CTO' : 'From the app'}</Tag>
        <details className="tr-result" open={p.from === 'owner'}><summary>{clip(String(p.text ?? '').split('\n')[0], 120)}</summary>
          <pre className="tr-json">{clip(String(p.text ?? ''), 8000)}</pre></details></>);
      case 'dismissed': return line('ev-app', 'Dismissed by you');
      case 'sandbox': return p.ok === false ? line('ev-error', `Sandbox not running: ${String(p.reason ?? '')}`) : line('ev-app', 'Sandbox running');
      default: return null;
    }
  }
  if (e.type === 'system') {
    switch (e.subtype) {
      case 'init': return line('ev-app', <>Session started · {String(p.model ?? '')}{p.claude_code_version ? ` · Claude Code ${p.claude_code_version}` : ''}</>);
      case 'task_started': return line('ev-sub', <>Started sub-agent <strong>{String(p.subagent_type ?? p.agent_type ?? 'agent')}</strong>{p.description ? `: ${p.description}` : ''}
        {typeof p.task_id === 'string' && <> <LinkButton size="sm" onClick={() => selectWorkNode(`${rootId}~${p.task_id}`)}>Open</LinkButton></>}</>);
      case 'task_notification': return line('ev-sub', <>Sub-agent {String(p.status ?? 'update')}{p.summary ? <> · <Tag>model-written</Tag> {String(p.summary)}</> : null}</>);
      case 'compact_boundary': return line('ev-app', 'Context compacted');
      default: return null;
    }
  }
  if (e.type === 'assistant') {
    const blocks = (Array.isArray(p.message?.content) ? p.message.content : []) as Record<string, any>[];
    const parts = blocks.map((b, i) => b.type === 'text' && b.text ? <div key={i} className="tr-text"><Markdown text={String(b.text)} /></div>
      : b.type === 'tool_use' ? <div key={i} className="tr-tool"><span className="tr-tool-name">{String(b.name)}</span> <code>{toolInput(b.input)}</code></div> : null).filter(Boolean);
    return parts.length ? line('ev-assistant', parts) : null;
  }
  if (e.type === 'user') {
    const blocks = (Array.isArray(p.message?.content) ? p.message.content : []) as Record<string, any>[];
    const parts = blocks.filter(b => b.type === 'tool_result').map((b, i) => (
      <details key={i} className={cx('tr-result', b.is_error && 'is-error')}><summary>{b.is_error ? 'Tool error' : 'Tool result'}</summary>
        <pre className="tr-json">{clip(resultText(b.content), 4000)}</pre></details>));
    return parts.length ? line('ev-user', parts) : null;
  }
  if (e.type === 'result') {
    const u = (p.usage ?? {}) as Record<string, number>;
    const tok = (u.input_tokens ?? 0) + (u.output_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    return line(p.is_error ? 'ev-error' : 'ev-app', `Turn ended · ${p.is_error ? 'error' : String(p.subtype ?? 'done')}${p.num_turns ? ` · ${p.num_turns} steps` : ''} · ${tok.toLocaleString()} tokens`);
  }
  if (e.type === 'rate_limit_event') return line('ev-app', `Rate limit: ${String(p.rate_limit_info?.status ?? 'update')}`);
  if (e.type === 'codex') {
    const item = (p.item ?? {}) as Record<string, any>;
    if (e.subtype === 'item/completed' && item.type === 'agentMessage') return line('ev-assistant', <div className="tr-text"><Markdown text={String(item.text ?? '')} /></div>);
    if (e.subtype === 'item/completed' && item.type === 'commandExecution') return line('ev-assistant', <div className="tr-tool"><span className="tr-tool-name">$</span> <code>{clip(String(item.command ?? ''), 200)}</code>{item.exitCode !== undefined ? <span className="hint"> exit {item.exitCode}</span> : null}</div>);
    if (e.subtype === 'item/completed' && item.type === 'fileChange') return line('ev-assistant', <div className="tr-tool"><span className="tr-tool-name">Edit</span> <code>{(item.changes ?? []).map((c: any) => c.path).join(', ')}</code></div>);
    if (e.subtype === 'turn/started') return line('ev-app', 'Turn started');
    if (e.subtype === 'turn/completed') return line('ev-app', `Turn ${String(p.turn?.status ?? 'ended')}`);
    if (e.subtype === 'thread/started') return line('ev-app', <>Thread started · {String(p.thread?.model ?? '')}</>);
    return null;
  }
  return null;
}

/** The owner's reply box under a top-level agent's transcript; refusals come back as typed codes with a message. */
function AgentReply({ node, live }: { node: AgentNode; live: boolean }) {
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (!live) return <p className="hint tr-note">{nodeLabel(node)} is not running; messages reach running agents only.</p>;
  const send = async () => {
    if (!text.trim()) return;
    setBusy(true); setError(null);
    try { const r = await api.messageAgent(node.id, text.trim()); setText(''); toast(r.via === 'cto_chat' ? 'Sent to the CTO chat' : 'Sent', 'info'); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <form className="tr-reply" onSubmit={e => { e.preventDefault(); void send(); }}>
      <textarea className="control" rows={2} value={text} placeholder={`Message ${nodeLabel(node).toLowerCase()}…`} aria-label={`Message ${nodeLabel(node)}`}
        onChange={e => setText(e.target.value)} onKeyDown={e => { if (is('agent.reply', e)) { e.preventDefault(); void send(); } }} />
      <div className="row">
        {error && <span className="is-error tr-reply-error" role="alert">Not sent: {error}</span>}
        <span className="spacer" />
        <Button size="sm" type="submit" disabled={busy || !text.trim()}>Send</Button>
      </div>
      {node.kind === 'worker' && <p className="hint">Changes the worker makes after your message belong to its next output.</p>}
    </form>
  );
}

// ------------------------------------------------------------------ the CTO

/** Typed blocked reasons (server/orchestrator/cto/service.ts AgentBlocked) in words. */
const BLOCKED_LABEL: Record<AgentBlocked['reason'], string> = {
  rate_limited: 'Paused by a usage limit', usage_warning: 'Paused: usage warning', extra_usage: 'Paused: extra usage in use',
  sandbox_unavailable: 'Sandbox not running', work_mode_off: 'Off', error: 'Waiting',
};

/** The CTO's state in words, from explicit server fields only. */
function ctoState(cto: CtoView, workMode: boolean): { label: string; tone: 'off' | 'busy' | 'blocked' | 'queued' | 'idle' | 'stopped' } {
  if (!workMode) return { label: 'Off', tone: 'off' };
  if (cto.session.busy) return { label: 'Thinking', tone: 'busy' };
  if (cto.blocked && cto.blocked.reason !== 'work_mode_off' && (cto.wakingEvents > 0 || cto.blocked.reason !== 'error')) return { label: BLOCKED_LABEL[cto.blocked.reason], tone: 'blocked' };
  if (cto.wakingEvents > 0) return { label: `${cto.wakingEvents} queued`, tone: 'queued' };
  // Information that waits for the next wake (it never starts a turn on its own).
  const later = cto.pendingEvents > 0 ? ` · ${cto.pendingEvents} for the next wake` : '';
  if (cto.session.running) return { label: `Idle${later}`, tone: 'idle' };
  return { label: cto.session.sessionId ? 'Stopped' : 'Not started', tone: 'stopped' };
}

function CtoPanel({ cto, workMode, tab, onTab }: { cto: CtoView; workMode: boolean; tab: CtoTab; onTab: (t: CtoTab) => void }) {
  const open = cto.questions.filter(q => q.status === 'open').length;
  const st = ctoState(cto, workMode);
  return (
    <Card as="div" className="cto">
      <header className="cto-head">
        <span className="avatar cto-avatar" aria-hidden="true">CTO</span>
        <div className="cto-title">
          <h2 className="section-h-title cto-name">CTO</h2>
          <span className={cx('cto-state', `tone-${st.tone}`)} role="status">
            {st.tone === 'busy' && <ClaudeStar />}{st.tone === 'busy' ? ' ' : ''}{st.label}
            {st.tone === 'blocked' && cto.blocked && <span className="cto-state-detail"> — {cto.blocked.detail}</span>}
            {st.tone === 'idle' && <span className="cto-state-detail"> — session open</span>}
            {st.tone === 'stopped' && workMode && <span className="cto-state-detail"> — {cto.session.sessionId ? 'resumes its session on the next event' : 'starts on your first message'}</span>}
          </span>
        </div>
      </header>
      {cto.session.rotatePending && <p className="hint cto-rotate">Next turn starts a fresh session ({cto.session.rotatePending}).</p>}
      <Tabs className="cto-tabs" label="CTO" value={tab} onChange={onTab} items={[
        { id: 'chat', label: 'Chat' }, { id: 'questions', label: 'Questions', count: open }, { id: 'decisions', label: 'Decisions' },
        { id: 'notes', label: 'Notes' }, { id: 'settings', label: 'Settings' },
      ]} />
      <div className="cto-body">
        {tab === 'chat' && <CtoChat cto={cto} workMode={workMode} />}
        {tab === 'questions' && <CtoQuestions cto={cto} />}
        {tab === 'decisions' && <CtoDecisions decisions={cto.decisions} />}
        {tab === 'notes' && <CtoNotes notes={cto.notes} />}
        {tab === 'settings' && <CtoSettingsForm cto={cto} />}
      </div>
    </Card>
  );
}

type ChatItem = { id: string; at: string; kind: 'owner' | 'cto' | 'app' | 'post'; text: string };

function CtoChat({ cto, workMode }: { cto: CtoView; workMode: boolean }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [text, setText] = useState(() => readPref<string>(`ctoDraft.${pid}`, ''));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const items: ChatItem[] = useMemo(() => [
    ...cto.messages.map(m => ({ id: m.id, at: m.createdAt, kind: m.role, text: m.text })),
    ...cto.statusPosts.map(p => ({ id: p.id, at: p.createdAt, kind: 'post' as const, text: p.text })),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id)), [cto.messages, cto.statusPosts]);
  useLayoutEffect(() => { scroller.current?.scrollTo({ top: scroller.current.scrollHeight }); }, [items.length, cto.session.busy]);
  useEffect(() => { writePref(`ctoDraft.${pid}`, text); }, [text, pid]);
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true); setError(null);
    try { await api.ctoSend(pid, t); setText(''); void refreshCto(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  return (
    <div className="cto-chat">
      <div className="cto-scroll" ref={scroller}>
        {items.length === 0 && <p className="hint cto-empty">Ask the CTO what is being built, what is blocked, or to plan the next tickets. It reads the roadmap, tickets and agent runs, and can only read the repository.</p>}
        {items.map(i => i.kind === 'app' ? <p key={i.id} className="notice">{i.text}</p> : (
          <article key={i.id} className={cx('cto-msg', `is-${i.kind}`)}>
            <header className="msg-head">
              <span className="msg-name">{i.kind === 'owner' ? 'You' : i.kind === 'post' ? 'CTO · status' : 'CTO'}</span>
              <span className="msg-time" data-tip={new Date(i.at).toLocaleString()}>{timeLabel(i.at)}</span>
            </header>
            <div className="bubble">{i.kind === 'owner' ? <span className="pre-wrap">{i.text}</span> : <Markdown text={i.text} />}</div>
          </article>
        ))}
        {cto.session.busy && <p className="cto-thinking"><ClaudeStar /> CTO is working{cto.pendingEvents ? ` · ${cto.pendingEvents} more queued` : ''}</p>}
      </div>
      {error && <div className="composer-bar is-error" role="alert"><span>{error}</span>
        <IconButton label="Dismiss" icon="close" size="sm" onClick={() => setError(null)} /></div>}
      {workMode ? (
        <div className="input-wrap cto-input">
          <textarea value={text} rows={2} aria-label="Message the CTO" placeholder="Message the CTO…" onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (is('cto.send', { ...e, isComposing: e.nativeEvent.isComposing })) { e.preventDefault(); void send(); } }} />
          <IconButton label="Send" icon="send" className="send-btn" disabled={!text.trim() || busy} onClick={() => void send()} />
        </div>
      ) : (
        <p className="hint cto-off">The CTO takes messages when Work mode is on.</p>
      )}
    </div>
  );
}

/** A CTO question with its answer options. Shared by the Questions tab and the Review inbox. */
export function QuestionCard({ q, tickets, onAnswered }: { q: CtoQuestion; tickets?: Ticket[]; onAnswered?: () => void }) {
  const [option, setOption] = useState<string>(q.options.length ? '' : 'none');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const answered = q.status === 'answered';
  const submit = async () => {
    const o = option === '' || option === 'none' ? undefined : Number(option);
    if (o === undefined && !note.trim()) return;
    setBusy(true);
    const r = await attempt(() => api.answerQuestion(q.id, { option: o, text: note.trim() || undefined }));
    setBusy(false);
    if (r) { toast('Answer sent to the CTO', 'info'); void refreshCto(); void loadReview().catch(() => {}); onAnswered?.(); }
  };
  // Ticket titles when the Work data is loaded; otherwise just how many tickets wait on the answer.
  const titles = q.blocksTickets.map(id => tickets?.find(t => t.id === id)?.title);
  const blocked = titles.every(Boolean) ? titles as string[] : q.blocksTickets.length ? [`${q.blocksTickets.length} ticket${q.blocksTickets.length === 1 ? '' : 's'}`] : [];
  return (
    <article className={cx('kb-item cto-q', answered && 'is-answered')}>
      <header><span className="cto-q-who">CTO asks</span><span className="hint">{timeLabel(q.createdAt)}</span>
        {blocked.length > 0 && <span className="hint">blocks {blocked.join(', ')}</span>}</header>
      <div className="cto-q-text"><Markdown text={q.text} /></div>
      {answered ? (
        <p className="cto-q-answer"><Tag>Your answer</Tag>{' '}
          {q.answerOption !== null ? <strong>{q.options[q.answerOption]}</strong> : null}{q.answerOption !== null && q.answerText ? ' — ' : ''}{q.answerText}
          {q.answeredAt && <span className="hint"> · {timeLabel(q.answeredAt)}</span>}</p>
      ) : (
        <div className="cto-q-form">
          {q.options.length > 0 && (
            <RadioGroup label="Your answer" value={option} onChange={setOption}
              options={q.options.map((o, i) => ({ value: String(i), label: o }))} />
          )}
          <textarea className="control" rows={2} value={note} onChange={e => setNote(e.target.value)}
            placeholder={q.options.length ? 'Add a note (optional)' : 'Your answer'} aria-label={q.options.length ? 'Note for the CTO' : 'Your answer'} />
          <div className="row"><span className="spacer" />
            <Button variant="primary" size="sm" loading={busy} disabled={(option === '' || option === 'none') && !note.trim()} onClick={() => void submit()}>Answer</Button>
          </div>
        </div>
      )}
    </article>
  );
}

function CtoQuestions({ cto }: { cto: CtoView }) {
  const tickets = useStore(s => s.work?.tickets ?? []);
  const open = cto.questions.filter(q => q.status === 'open');
  const answered = cto.questions.filter(q => q.status === 'answered').reverse();
  return (
    <div className="cto-section">
      {open.length === 0 && <p className="hint">No open questions. When the CTO needs a decision from you it asks here and in the Review inbox.</p>}
      {open.map(q => <QuestionCard key={q.id} q={q} tickets={tickets} />)}
      {answered.length > 0 && (
        <details className="cto-older"><summary>Answered ({answered.length})</summary>
          {answered.map(q => <QuestionCard key={q.id} q={q} tickets={tickets} />)}
        </details>
      )}
    </div>
  );
}

function DecisionForm({ initial, supersedes, onDone }: { initial?: CtoDecision; supersedes?: string; onDone: () => void }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [text, setText] = useState(initial?.text ?? '');
  const [rationale, setRationale] = useState(initial?.rationale ?? '');
  const [pinned, setPinned] = useState(initial?.pinned ?? false);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!text.trim()) return;
    setBusy(true);
    const r = await attempt(() => api.ctoDecide(pid, { text: text.trim(), rationale: rationale.trim(), pinned, supersedes }));
    setBusy(false);
    if (r) { toast(supersedes ? 'Decision revised' : 'Decision recorded', 'info'); void refreshCto(); onDone(); }
  };
  return (
    <div className="rm-edit cto-form">
      <label className="rm-field">Decision<textarea className="control" data-autofocus rows={2} value={text} onChange={e => setText(e.target.value)} /></label>
      <label className="rm-field">Rationale<textarea className="control" rows={2} value={rationale} onChange={e => setRationale(e.target.value)} /></label>
      <Checkbox label="Pin it" description="Pinned decisions are always in the CTO's opening brief." checked={pinned} onChange={e => setPinned(e.target.checked)} />
      {supersedes && <p className="hint">Saving records a new decision by you that replaces this one; the original stays in the log.</p>}
      <div className="row"><span className="spacer" /><Button size="sm" onClick={onDone}>Cancel</Button>
        <Button size="sm" variant="primary" loading={busy} disabled={!text.trim()} onClick={() => void save()}>{supersedes ? 'Save revision' : 'Record decision'}</Button></div>
    </div>
  );
}

function CtoDecisions({ decisions }: { decisions: CtoDecision[] }) {
  const [adding, setAdding] = useState(false);
  const [revising, setRevising] = useState<string | null>(null);
  const inForce = decisions.filter(d => !d.supersededBy).sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt.localeCompare(a.createdAt));
  const replaced = decisions.filter(d => d.supersededBy).reverse();
  const byId = new Map(decisions.map(d => [d.id, d]));
  const pin = (d: CtoDecision) => void attempt(async () => { await api.ctoPin(d.id, !d.pinned); void refreshCto(); });
  const card = (d: CtoDecision, old = false) => (
    <article key={d.id} className={cx('kb-item cto-dec', d.pinned && 'is-pinned', old && 'superseded')}>
      <header>
        {d.pinned && <span className="cto-pin">pinned</span>}
        <span className="cto-dec-text">{d.text}</span>
      </header>
      {d.rationale && <p className="hint cto-dec-why">{d.rationale}</p>}
      <p className="meta-line">
        <span>{d.decidedBy === 'owner' ? 'Decided by you' : 'Decided by the CTO'}</span><span>{timeLabel(d.createdAt)}</span>
        {d.supersedes && byId.get(d.supersedes) && <span>replaces “{clip(byId.get(d.supersedes)!.text, 60)}”</span>}
        {old && d.supersededBy && byId.get(d.supersededBy) && <span>replaced by “{clip(byId.get(d.supersededBy)!.text, 60)}”</span>}
      </p>
      {!old && (revising === d.id ? <DecisionForm initial={d} supersedes={d.id} onDone={() => setRevising(null)} /> : (
        <div className="row-actions">
          <Button size="sm" onClick={() => pin(d)}>{d.pinned ? 'Unpin' : 'Pin'}</Button>
          <Button size="sm" onClick={() => setRevising(d.id)}>Revise</Button>
        </div>
      ))}
    </article>
  );
  return (
    <div className="cto-section">
      <div className="row"><span className="hint">The CTO cannot change a decision you made.</span><span className="spacer" />
        {!adding && <Button size="sm" onClick={() => setAdding(true)}>Record a decision</Button>}</div>
      {adding && <DecisionForm onDone={() => setAdding(false)} />}
      {inForce.length === 0 && !adding && <p className="hint">No decisions yet.</p>}
      {inForce.map(d => card(d))}
      {replaced.length > 0 && <details className="cto-older"><summary>Replaced ({replaced.length})</summary>{replaced.map(d => card(d, true))}</details>}
    </div>
  );
}

function NoteEditor({ note, onDone }: { note?: CtoNote; onDone: () => void }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [key, setKey] = useState(note?.key ?? '');
  const [body, setBody] = useState(note?.body ?? '');
  const [busy, setBusy] = useState(false);
  const keyOk = NOTE_KEY.test(key);
  const save = async () => {
    if (!keyOk || !body.trim()) return;
    setBusy(true);
    const r = await attempt(() => api.ctoWriteNote(pid, key, body));
    setBusy(false);
    if (r) { toast('Note saved', 'info'); void refreshCto(); onDone(); }
  };
  return (
    <div className="rm-edit cto-form">
      {!note && (
        <label className="rm-field">Key<input className="control" data-autofocus value={key} onChange={e => setKey(e.target.value)} placeholder="e.g. conventions" />
          {key && !keyOk && <span className="field-error">Letters, digits, dot, dash and underscore; up to 64 characters.</span>}</label>
      )}
      <label className="rm-field">Note
        <textarea className="control" rows={6} value={body} maxLength={NOTE_MAX} onChange={e => setBody(e.target.value)} data-autofocus={note ? true : undefined} />
        <span className={cx('field-hint num', body.length >= NOTE_MAX && 'is-limit')}>{body.length}/{NOTE_MAX}</span>
      </label>
      <div className="row"><span className="spacer" /><Button size="sm" onClick={onDone}>Cancel</Button>
        <Button size="sm" variant="primary" loading={busy} disabled={!keyOk || !body.trim()} onClick={() => void save()}>Save note</Button></div>
    </div>
  );
}

function CtoNotes({ notes }: { notes: CtoNote[] }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [editing, setEditing] = useState<string | null>(null);
  const [log, setLog] = useState<CtoNoteLog[] | null>(null);
  const showLog = async () => { if (log) { setLog(null); return; } const r = await attempt(() => api.ctoNotesLog(pid)); if (r) setLog(r.log); };
  const remove = async (n: CtoNote) => {
    if (!(await confirmAction({ title: `Delete the note “${n.key}”?`, confirmLabel: 'Delete note', danger: true, body: 'The change is kept in the notes history.' }))) return;
    const r = await attempt(() => api.ctoWriteNote(pid, n.key, ''));
    if (r) { toast('Note deleted', 'info'); void refreshCto(); }
  };
  return (
    <div className="cto-section">
      <div className="row"><span className="hint">The CTO's notes are in every fresh session's brief. Up to {NOTE_MAX} characters each.</span><span className="spacer" />
        {editing !== '' && <Button size="sm" onClick={() => setEditing('')}>Add a note</Button>}</div>
      {editing === '' && <NoteEditor onDone={() => setEditing(null)} />}
      {notes.length === 0 && editing !== '' && <p className="hint">No notes yet.</p>}
      {notes.map(n => (
        <article key={n.key} className="kb-item cto-note">
          <header><span className="cto-note-key">{n.key}</span><span className="spacer" /><span className="hint num">{n.body.length}/{NOTE_MAX}</span></header>
          {editing === n.key ? <NoteEditor note={n} onDone={() => setEditing(null)} /> : <>
            <div className="cto-note-body"><Markdown text={n.body} /></div>
            <p className="meta-line"><span>Updated by {n.updatedBy === 'owner' ? 'you' : 'the CTO'}</span><span>{timeLabel(n.updatedAt)}</span></p>
            <div className="row-actions"><Button size="sm" onClick={() => setEditing(n.key)}>Edit</Button>
              <Button variant="danger" size="sm" onClick={() => void remove(n)}>Delete</Button></div>
          </>}
        </article>
      ))}
      <Button variant="more" size="sm" aria-expanded={!!log} onClick={() => void showLog()}>{log ? 'Hide history' : 'Show history'}</Button>
      {log && (log.length === 0 ? <p className="hint">No changes yet.</p> : (
        <ol className="rm-history cto-log">
          {[...log].reverse().map(l => (
            <li key={l.seq} className="rm-event">
              <span className="rm-event-text"><span className="rm-actor">{l.actor === 'owner' ? 'You' : 'CTO'}</span>{' '}
                <span className="rm-event-what">{l.before === null ? 'created' : l.after === null ? 'deleted' : 'edited'} “{l.key}”</span></span>
              <span className="rm-time">{timeLabel(l.at)}</span>
            </li>
          ))}
        </ol>
      ))}
    </div>
  );
}

function CtoSettingsForm({ cto }: { cto: CtoView }) {
  const pid = useStore(s => s.activeProjectId)!;
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [model, setModel] = useState(cto.settings.model);
  const [effort, setEffort] = useState(cto.settings.effort);
  const [rotate, setRotate] = useState<'never' | 'after'>(cto.settings.maxCompactions ? 'after' : 'never');
  const [max, setMax] = useState(cto.settings.maxCompactions ?? 3);
  const [repoId, setRepoId] = useState(cto.settings.repoId ?? '');
  const [busy, setBusy] = useState(false);
  const [brief, setBrief] = useState<string | null>(null);
  useEffect(() => {
    void api.models('claude-cli').then(c => setModels(c.models)).catch(() => setModels([]));
    void api.repos(pid).then(r => setRepos(r.repos)).catch(() => setRepos([]));
  }, [pid]);
  const modelOptions: ListOption[] = [
    ...(models ?? []).map(m => ({ value: m.id, label: m.displayName, secondary: m.id })),
    ...(models?.some(m => m.id === model) ? [] : [{ value: model, label: model, secondary: 'current' }]),
  ];
  const info = models?.find(m => m.id === model);
  const efforts = CTO_EFFORTS.filter(e => !info?.efforts || info.efforts.includes(e as never));
  const dirty = model !== cto.settings.model || effort !== cto.settings.effort || (rotate === 'never' ? null : max) !== cto.settings.maxCompactions
    || (repoId || null) !== cto.settings.repoId;
  const save = async () => {
    setBusy(true);
    const r = await attempt(() => api.ctoSettings(pid, { model, effort, maxCompactions: rotate === 'never' ? null : max, repoId: repoId || null }));
    setBusy(false);
    if (r) { toast('CTO settings saved · used from its next turn', 'info'); void refreshCto(); }
  };
  const reset = async () => {
    if (!(await confirmAction({ title: 'Reset the CTO?', confirmLabel: 'Reset CTO', danger: true,
      body: 'Its next turn starts a fresh session with a new opening brief built from the roadmap, tickets, decisions and notes. Its memory tables are kept.' }))) return;
    const r = await attempt(() => api.ctoReset(pid));
    if (r) { toast('The CTO starts fresh on its next turn', 'info'); void refreshCto(); }
  };
  return (
    <div className="cto-section cto-settings">
      <div className="grid-2">
        <div className="field"><span className="field-label">Model</span>
          <Select label="CTO model" value={model} onChange={setModel} options={modelOptions} showSecondary mono />
          <span className="field-hint">Runs on your Claude subscription through Claude Code.</span></div>
        <div className="field"><span className="field-label">Reasoning effort</span>
          <Select label="CTO effort" value={effort} onChange={setEffort} options={efforts.map(e => ({ value: e, label: EFFORT_LABEL[e] ?? e }))} /></div>
      </div>
      <div className="field"><span className="field-label">Fresh session</span>
        <div className="row">
          <Segmented label="Fresh session" value={rotate} onChange={setRotate}
            options={[{ value: 'never', label: 'Only when I reset' }, { value: 'after', label: 'After compactions' }]} />
          {rotate === 'after' && <Stepper label="Compactions" value={max} min={1} max={50} onChange={setMax} />}
        </div>
        <span className="field-hint">A finished roadmap phase also starts a fresh session. This session has compacted {cto.session.compactions} time{cto.session.compactions === 1 ? '' : 's'} (session #{cto.session.generation}).</span>
      </div>
      <div className="field"><span className="field-label">Repository it reads</span>
        <Select label="CTO repository" value={repoId} onChange={setRepoId}
          options={[{ value: '', label: 'None', secondary: 'an empty folder' }, ...repos.map(r => ({ value: r.id, label: r.name, secondary: r.shortSha ?? r.status }))]} showSecondary />
        <span className="field-hint">Read-only: it can read files and git history, never write.</span></div>
      <div className="row"><Button size="sm" onClick={() => void attempt(async () => setBrief((await api.ctoBrief(pid)).brief))}>View the opening brief</Button>
        <span className="spacer" /><Button variant="primary" size="sm" disabled={!dirty} loading={busy} onClick={() => void save()}>Save settings</Button></div>
      <div className="cto-danger">
        <div><span className="subhead">Reset the CTO</span><p className="hint">Starts a fresh session on its next turn. Decisions, notes and questions stay.</p></div>
        <Button variant="danger" size="sm" onClick={() => void reset()}>Reset CTO</Button>
      </div>
      {brief !== null && (
        <Dialog title="Opening brief" onClose={() => setBrief(null)} size="lg">
          <p className="hint">What a fresh CTO session receives first, built from the database (no model summaries).</p>
          <pre className="cto-brief">{brief}</pre>
        </Dialog>
      )}
    </div>
  );
}
