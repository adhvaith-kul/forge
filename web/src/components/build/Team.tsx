// Build › Team (docs/ORCHESTRATOR.md §4): who is working on what. Two views of the same explicit fields:
//  - Table: one line per agent on fixed columns, grouped Waiting for you / In progress / Done (teamModel.ts rules).
//  - Chart: a top-down org chart — the CTO on top, a box per ticket below it, each ticket's agents stacked under it.
// Selecting a row or box opens that agent's transcript beside the view (the table turns compact); nothing is shown on
// the right until something is selected. Transcripts render stored events by a fixed mapping.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../../api.ts';
import { attempt, getState, readPref, selectBuildTab, selectWorkNode, toast, useStore, writePref } from '../../store.ts';
import type { AgentEvent, AgentNode, CtoView, Ticket } from '../../types.ts';
import { EFFORT_LABEL, timeLabel } from '../../lib.ts';
import { Markdown } from '../Markdown.tsx';
import {
  Button, Card, Checkbox, EmptyState, HelpPanel, HelpToggle, LinkButton, Segmented, Select, SidePane, StateGlyph, Tag, TreeTable, confirmAction, cx, useSidePane,
  type TreeColumn, type TreeRowSpec, type TreeSection,
} from '../../ui/index.ts';
import { is } from '../../shortcuts.ts';
import {
  MAX_ATTEMPTS, MAX_OUTPUTS, MergeDialog, PAUSE_LABEL, PHASE_LABEL, ctoState, effortOf, effortShown, elapsed, fmtDuration, fmtTokens, isTerminal, modelOf, nodeLabel,
  sumTokens, tokensDetail, useNow, clip,
} from './shared.tsx';
import {
  CTO_KEY, SECTION_TITLE, agentName, reviewerTitle, agentPeek, agentTask, buildTeam, isCollapsed, parseSelection, shownState, teamSections, type AgentLine, type Team, type TicketGroup,
} from '../../teamModel.ts';
import { TeamChart } from './TeamChart.tsx';
import { TicketPane, TicketPaneTitle } from './TicketPane.tsx';
import { CtoPanel, type CtoTab } from './Cto.tsx';

type TeamView = 'table' | 'chart';

/** Table effort words (lowercase so a reported default reads "low (default)"). */
const EFFORT_SHORT_TABLE: Record<string, string> = { none: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };

/** Build › Team: the table or chart, and the selected box's details (agent, ticket or CTO) in a docked side pane. */

export function TeamTab() {
  const work = useStore(s => s.work)!;
  const pid = useStore(s => s.activeProjectId)!;
  const selected = useStore(s => s.workSelected);
  const workMode = work.agents!.workMode;
  const nodes = work.agents!.nodes;
  const tickets = work.tickets ?? [];
  const team = useMemo(() => buildTeam(nodes, tickets), [nodes, tickets]);
  const [view, setViewState] = useState<TeamView>(() => readPref<TeamView>(`team.view.${pid}`, 'table'));
  const setView = (v: TeamView) => { setViewState(v); writePref(`team.view.${pid}`, v); };
  const [help, setHelp] = useState(false);
  const [mergeOpen, setMergeOpen] = useState<string | null>(null);
  const [ctoTab, setCtoTab] = useState<CtoTab>('chat');
  const pane = useRef<HTMLDivElement>(null);
  const sel = parseSelection(selected);
  const boxSelector = (key: string) => `[data-tt-row="${CSS.escape(key)}"], [data-chart-id="${CSS.escape(key)}"]`;
  const focusBox = (key: string) => requestAnimationFrame(() => document.querySelector<HTMLElement>(boxSelector(key))?.focus());
  const enterPane = () => requestAnimationFrame(() => pane.current?.querySelector<HTMLElement>('.side-pane-body button, .side-pane-body [href], .side-pane-body textarea, .side-pane-body input, .side-pane-body [tabindex="0"]')?.focus());
  const onAnswer = () => { setCtoTab('questions'); selectWorkNode(CTO_KEY); };
  const close = useCallback(() => { const was = getState().workSelected; selectWorkNode(null); if (was) focusBox(was); }, []);
  const returnFocus = useCallback(() => { const was = getState().workSelected; if (was) focusBox(was); }, []);
  // Esc in the pane → back to the box; Esc on the chart/table → close; ⌥Enter → full width (useSidePane).
  const { full, toggleFull } = useSidePane({ open: !!selected, pane, onClose: close, onReturnFocus: returnFocus });
  const totals = sumTokens(nodes);

  let paneTitle: ReactNode = null; let paneBody: ReactNode = null; let paneLabel = 'Details';
  if (sel?.kind === 'agent') {
    const node = nodes.find(n => n.id === sel.id);
    paneLabel = 'Transcript';
    paneTitle = node ? <TranscriptTitle node={node} /> : 'Agent';
    paneBody = node
      ? <Transcript key={node.id} node={node} nodes={nodes} running={work.agents!.running} tickets={tickets} ctoProcesses={team.ctoProcesses} />
      : <EmptyState icon="search" title="Agent not found" inline>It is not part of this project.</EmptyState>;
  } else if (sel?.kind === 'ticket') {
    const t = tickets.find(x => x.id === sel.id);
    paneLabel = 'Ticket';
    paneTitle = t ? <TicketPaneTitle t={t} /> : 'Ticket';
    paneBody = t ? <TicketPane key={t.id} t={t} onMerge={setMergeOpen} onAnswer={onAnswer} />
      : <EmptyState icon="search" title="Ticket not found" inline>It is not part of this project.</EmptyState>;
  } else if (sel?.kind === 'cto') {
    paneLabel = 'CTO';
    paneTitle = <span className="pane-title"><StateGlyph state={`cto-${ctoState(work.cto!, workMode, team.cto).tone}`} claude /> <span className="pane-title-text">CTO</span></span>;
    paneBody = (
      <CtoPanel cto={work.cto!} workMode={workMode} tab={ctoTab} onTab={setCtoTab} root={team.cto} className="cto-in-pane"
        extra={team.ctoProcesses.length > 0 && (
          <Select size="sm" label="Open a CTO process's transcript" value="" placeholder={`Transcript · ${team.ctoProcesses.length} process${team.ctoProcesses.length === 1 ? '' : 'es'}`}
            onChange={(id: string) => selectWorkNode(id)}
            options={team.ctoProcesses.map((p, i) => ({ value: p.id, label: `Process ${i + 1} of ${team.ctoProcesses.length}`, secondary: timeLabel(p.createdAt) }))} />
        )} />
    );
  }
  return (
    <div className="team-view">
      <Card className="team-card" label="Team" title="Team"
        meta={<span data-tip={tokensDetail(totals)}>{`${team.totals.running} running · ${team.totals.agents} agent${team.totals.agents === 1 ? '' : 's'} · ${fmtTokens(totals.output)} out · ${fmtTokens(totals.cacheRead)} cached`}</span>}
        actions={<>
          <HelpToggle open={help} onToggle={setHelp} controls="team-legend" />
          <Segmented label="Team view" value={view} onChange={setView} options={[{ value: 'table', label: 'Table' }, { value: 'chart', label: 'Chart' }]} />
        </>}>
        {help && <HelpPanel id="team-legend"><TeamHelp /></HelpPanel>}
        <div className={cx('build-team', selected && 'is-open', full && selected && 'is-full', `is-${view}`)}>
          <section className="build-team-main" aria-label={view === 'table' ? 'Agents' : 'Org chart'}>
            {view === 'table'
              ? <TeamTable team={team} cto={work.cto!} workMode={workMode} selected={selected} compact={!!selected} onMerge={setMergeOpen} />
              : <TeamChart team={team} cto={work.cto!} workMode={workMode} selected={selected} onMerge={setMergeOpen} onAnswer={onAnswer} onEnterPane={enterPane} />}
          </section>
          {selected && (
            <div className="build-team-detail" ref={pane}>
              <SidePane label={paneLabel} title={paneTitle} full={full} onToggleFull={toggleFull} onClose={close}>{paneBody}</SidePane>
            </div>
          )}
        </div>
      </Card>
      {mergeOpen && <MergeDialog ticketId={mergeOpen} onClose={() => setMergeOpen(null)} />}
    </div>
  );
}

/** The legend, on demand (HelpToggle / HelpPanel; never always on). */
function TeamHelp() {
  const g = (state: string, text: string, claude?: boolean) => <li><StateGlyph state={state} claude={claude} /> {text}</li>;
  return (
    <>
      <ul className="team-help-list">
        {g('running', 'running (Claude agents show Claude\'s star)', false)}
        {g('waiting_input', 'waiting for input')}
        {g('idle', 'idle — the process is open, between turns')}
        {g('done', 'done — finished its turn')}
        {g('failed', 'failed')}
        {g('stopped', 'stopped by you or the CTO')}
      </ul>
      <p className="hint">Tickets are grouped: <strong>Waiting for you</strong> (a merge, an escalation or a question needs you), <strong>In progress</strong>, and <strong>Done</strong>.
        Finished agents are dimmed. Out and Cached are the tokens each agent's provider reported; hover a row for all four numbers.</p>
    </>
  );
}

// ------------------------------------------------------------------ table

const COLUMNS: TreeColumn[] = [
  { key: 'agent', head: 'Agent', width: 22, compact: true },
  { key: 'task', head: 'Task', width: 'flex', min: 28 },
  { key: 'model', head: 'Model', width: 18, hideBelow: 110 },
  // 13ch: "low (default)" — a model's reported default is labelled as such, never shown as if it were set.
  { key: 'effort', head: 'Effort', width: 13, hideBelow: 124 },
  { key: 'state', head: 'State', width: 15, compact: true },
  { key: 'time', head: 'Time', width: 8, align: 'end', compact: true },
  { key: 'out', head: 'Out', width: 6, align: 'end' },
  { key: 'cached', head: 'Cached', width: 7, align: 'end' },
];

const VERDICT_MARK = { approve: '✓', request_changes: '✗', failed: '!', pending: '…' } as const;
const CHECK_MARK = { passed: 'checks ✓', failed: 'checks ✗', running: 'checks …', not_configured: 'no checks' } as const;

/** attempt · output — beside the ticket's title. */
const ticketPosition = (t: Ticket) => `attempt ${Math.max(1, t.state.attempt)}/${MAX_ATTEMPTS} · output ${Math.max(1, t.state.output)}/${MAX_OUTPUTS}`;
/** checks · each reviewer's verdict for the current output (explicit `latest` fields). */
function ticketVerdicts(t: Ticket): string {
  const parts: string[] = [];
  if (t.latest?.checks) parts.push(CHECK_MARK[t.latest.checks]);
  for (const r of t.latest?.reviews ?? []) parts.push(`${reviewerTitle(r.role)} ${VERDICT_MARK[r.verdict]}`);
  return parts.join(' · ');
}
const phaseText = (t: Ticket) => `${PHASE_LABEL[t.state.phase]}${t.state.paused ? ` · ${PAUSE_LABEL[t.state.paused.reason]}` : ''}`;

function ticketAction(g: TicketGroup, onMerge: (id: string) => void): ReactNode {
  const t = g.ticket;
  if (t.latest?.mergeStatus === 'awaiting_owner') return <LinkButton wrap size="sm" onClick={e => { e.stopPropagation(); onMerge(t.id); }}>Review merge</LinkButton>;
  const waiting = [...g.current].map(l => l.node).find(n => n.state === 'waiting_input');
  if (waiting) return <LinkButton wrap size="sm" onClick={e => { e.stopPropagation(); selectWorkNode(waiting.id); }}>Reply</LinkButton>;
  if (t.state.phase === 'escalated') return <LinkButton wrap size="sm" onClick={e => { e.stopPropagation(); selectBuildTab('cto'); }}>Open the CTO</LinkButton>;
  return null;
}

function TeamTable({ team, cto, workMode, selected, compact, onMerge }: {
  team: Team; cto: CtoView; workMode: boolean; selected: string | null; compact: boolean; onMerge: (ticketId: string) => void;
}) {
  const pid = useStore(s => s.activeProjectId)!;
  const [overrides, setOverrides] = useState<Record<string, boolean>>(() => readPref(`team.collapsed.${pid}`, {}));
  const toggle = (key: string, now: boolean) => setOverrides(o => { const n = { ...o, [key]: !now }; writePref(`team.collapsed.${pid}`, n); return n; });
  const now = useNow(team.totals.running > 0);

  const agentRows = (ls: AgentLine[], depth: number, live: boolean): TreeRowSpec[] => ls.flatMap(l => {
    const n = l.node;
    const st = shownState(n);
    const age = elapsed(n, now);
    const kidsLive = l.children.some(c => !isTerminal(c.node.state));
    const collapsed = l.children.length ? isCollapsed(n.id, 'agent', { finished: st.finished, live: kidsLive }, overrides) : false;
    const peek = agentPeek(n);
    const model = modelOf(n); const eff = effortShown(n, EFFORT_SHORT_TABLE);
    const row: TreeRowSpec = {
      key: n.id, depth, kind: 'item', muted: st.finished, selected: selected === n.id,
      glyph: <StateGlyph state={st.key} claude={n.harness === 'claude_code'} />,
      expanded: l.children.length ? !collapsed : undefined, onToggle: () => toggle(n.id, collapsed), onOpen: () => selectWorkNode(n.id),
      label: `${agentName(n)}, ${st.label}`, tip: `${model ?? 'model not reported'} · ${eff.long} · ${tokensDetail(n.tokens)}`,
      peek: peek?.text, peekError: peek?.error,
      cells: {
        agent: <span className="tt-name">{agentName(n)}{n.location === 'cloud' && <> <Tag tip="Runs in the cloud">cloud</Tag></>}</span>,
        task: agentTask(n), model: model ?? '—', effort: eff.text ?? '—',
        state: <span className={`tt-state st-${st.key}`}>{st.label}</span>,
        time: <span className="num">{age === null ? '—' : fmtDuration(age)}</span>,
        out: <span className="num">{fmtTokens(n.tokens.output)}</span>, cached: <span className="num">{fmtTokens(n.tokens.cacheRead)}</span>,
      },
    };
    return [row, ...(collapsed ? [] : agentRows(l.children, depth + 1, live))];
  });

  const ticketRows = (g: TicketGroup): TreeRowSpec[] => {
    const t = g.ticket;
    const collapsed = isCollapsed(g.key, 'ticket', { section: g.section, live: g.live, waiting: g.waiting }, overrides);
    const agents = g.current.length + g.earlier.reduce((k, e) => k + e.agents.length, 0);
    const head: TreeRowSpec = {
      key: g.key, depth: 0, kind: 'group', expanded: agents ? !collapsed : undefined, onToggle: () => toggle(g.key, collapsed),
      muted: g.section === 'done', label: `Ticket ${t.title}, ${phaseText(t)}`, tip: t.title,
      glyph: <StateGlyph state={g.section === 'done' ? 'done' : g.section === 'waiting' ? 'attention' : g.live ? 'running' : 'idle'} />,
      spans: compact
        ? [{ from: 'agent', to: 'agent', content: t.title }, { from: 'state', to: 'time', content: phaseText(t) }]
        : [{ from: 'agent', to: 'task', content: <span className="tt-title"><span className="tt-title-text">{t.title}</span><span className="hint">{ticketPosition(t)}</span></span> },
          { from: 'model', to: 'effort', content: <span className="hint" data-tip={ticketVerdicts(t) || undefined}>{ticketVerdicts(t)}</span> },
          { from: 'state', to: 'state', content: <span className={`tk-phase ph-${t.state.phase}`}>{phaseText(t)}</span> },
          { from: 'time', to: 'cached', align: 'end', content: ticketAction(g, onMerge) ?? (collapsed && agents ? <span className="hint">{agents} agent{agents === 1 ? '' : 's'}</span> : null) }],
    };
    if (collapsed) return [head];
    const earlier = g.earlier.flatMap(e => {
      const ec = isCollapsed(e.key, 'earlier', {}, overrides);
      return [{
        key: e.key, depth: 1, kind: 'group' as const, muted: true, expanded: e.agents.length ? !ec : undefined, onToggle: () => toggle(e.key, ec),
        glyph: <StateGlyph state="failed" />, label: `Attempt ${e.attempt}`,
        spans: [{ from: 'agent', to: 'agent', content: `Attempt ${e.attempt}` },
          { from: 'task', to: 'state', content: e.failure ? `failed: ${e.failure}` : 'earlier attempt' },
          { from: 'time', to: 'cached', align: 'end' as const, content: <span className="hint">{e.agents.length} agent{e.agents.length === 1 ? '' : 's'}</span> }],
      }, ...(ec ? [] : agentRows(e.agents, 2, false))];
    });
    return [head, ...agentRows(g.current, 1, g.live), ...earlier];
  };

  const sections: TreeSection[] = teamSections(team).map(s => ({ key: s.key, title: SECTION_TITLE[s.key], count: s.groups.length, rows: s.groups.flatMap(ticketRows) }));
  if (team.others.length) sections.push({ key: 'other', title: SECTION_TITLE.other, count: team.others.length, rows: agentRows(team.others, 0, true) });

  const ctoRoot = team.cto;
  const cs = ctoState(cto, workMode, ctoRoot);
  const ctoTokens = ctoRoot ? sumTokensOf(ctoRoot) : null;
  const lead: TreeRowSpec[] = [{
    key: CTO_KEY, depth: 0, kind: 'item', selected: selected === CTO_KEY, label: `CTO, ${cs.label}`,
    glyph: <StateGlyph state={`cto-${cs.tone}`} claude />,
    onOpen: () => selectWorkNode(CTO_KEY),
    tip: ctoRoot ? tokensDetail(ctoRoot.tokens) : 'The CTO hasn\'t started yet · open the CTO tab',
    cells: {
      agent: <span className="tt-name">CTO</span>, task: 'Coordinates tickets, workers and merges', model: cto.settings.model,
      effort: EFFORT_LABEL[cto.settings.effort] ?? cto.settings.effort, state: <span className={`tt-state st-cto-${cs.tone}`}>{cs.label}</span>, time: '—',
      out: <span className="num">{ctoTokens ? fmtTokens(ctoTokens.output) : '—'}</span>, cached: <span className="num">{ctoTokens ? fmtTokens(ctoTokens.cacheRead) : '—'}</span>,
    },
  }];
  if (!sections.length) sections.push({ key: 'empty', rows: [] });
  return (
    <>
      <TreeTable label="Agents" columns={COLUMNS} sections={sections} lead={lead} compact={compact} followFocus={compact} />
      {!team.groups.length && !team.others.length && (
        <EmptyState inline icon="org">No workers yet. The CTO creates tickets from <strong>Ready</strong> roadmap items and starts workers on them.</EmptyState>
      )}
    </>
  );
}
/** One CTO process's own tokens (a CTO has no sub-agents of its own in the chart). */
const sumTokensOf = (n: AgentNode) => n.tokens;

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

/** The side pane's title for an agent: its state glyph, name and state word. */
function TranscriptTitle({ node }: { node: AgentNode }) {
  const st = shownState(node);
  return (
    <span className="pane-title">
      <StateGlyph state={st.key} claude={node.harness === 'claude_code'} />
      <span className="pane-title-text">{agentName(node)}</span>
      <span className={cx('tt-state', `st-${st.key}`)}>{st.label}</span>
    </span>
  );
}

function Transcript({ node, nodes, running, tickets, ctoProcesses }: { node: AgentNode; nodes: AgentNode[]; running: string[]; tickets: Ticket[]; ctoProcesses: AgentNode[] }) {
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
        <span className="tr-task hint">{node.kind === 'cto' ? 'CTO process' : node.taskLabel}</span>
        <span className="spacer" />
        {node.kind === 'cto' && ctoProcesses.length > 1 && (
          <Select size="sm" label="CTO process" value={node.id} onChange={(id: string) => selectWorkNode(id)}
            options={ctoProcesses.map((p, i) => ({ value: p.id, label: `Process ${i + 1} of ${ctoProcesses.length}`, secondary: timeLabel(p.createdAt) }))} />
        )}
        {canStop && <Button variant="danger" size="sm" onClick={() => void stop()}>Stop</Button>}
      </header>
      <dl className="ukv tr-facts">
        {parent && <><dt>Started by</dt><dd><LinkButton size="sm" onClick={() => selectWorkNode(parent.id)}>{nodeLabel(parent)}</LinkButton></dd></>}
        {ticket && <><dt>Ticket</dt><dd>{ticket.title}</dd></>}
        <dt>Model</dt><dd>{node.modelObserved ?? '—'}{node.modelRequested && node.modelRequested !== node.modelObserved ? ` (requested ${node.modelRequested})` : ''}</dd>
        <dt>Effort</dt><dd>{effortOf(node) ? <>{effortOf(node)}{node.effortObserved && node.effortRequested && node.effortObserved !== node.effortRequested ? ` (requested ${node.effortRequested})` : ''}</> : effortShown(node, EFFORT_LABEL).long}</dd>
        <dt>Harness</dt><dd>{node.harness === 'codex' ? 'Codex' : 'Claude Code'}{root.cliVersion ? ` ${root.cliVersion}` : ''} · {node.location}</dd>
        {node.branch && <><dt>Branch</dt><dd><code>{node.branch}</code></dd></>}
        <dt>Tokens</dt><dd className="num">{node.tokens.output.toLocaleString()} output · {node.tokens.cacheRead.toLocaleString()} cache read · {node.tokens.cacheWrite.toLocaleString()} cache write · {node.tokens.input.toLocaleString()} input{node.toolUses ? ` · ${node.toolUses} tool uses` : ''}</dd>
        {age !== null && <><dt>{isTerminal(node.state) ? 'Ran for' : 'Running for'}</dt><dd className="num">{fmtDuration(age)}</dd></>}
        {node.waitingFor && <><dt>Waiting for</dt><dd>{node.waitingFor}</dd></>}
        {node.error && <><dt>Error</dt><dd className="is-error">{node.error}</dd></>}
      </dl>
      {node.modelSummary && <p className="tr-summary"><Tag>Summary written by the agent</Tag> {node.modelSummary}</p>}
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
      case 'spawn': return line('ev-app', <>Started by Assembly Line · {String(p.modelRequested ?? 'default model')}{p.effortRequested ? ` · ${p.effortRequested} effort` : ''}{p.cwd ? <> · in <code>{String(p.cwd)}</code></> : null}</>);
      case 'stop_requested': return line('ev-app', 'Stop requested');
      case 'exit': return line('ev-app', `Process exited${p.code !== undefined && p.code !== null ? ` (code ${p.code})` : ''}${p.signal ? ` · ${p.signal}` : ''}`);
      case 'failed': return line('ev-error', `Failed: ${String(p.error ?? '')}`);
      case 'error': return line('ev-error', `Error: ${String(p.error ?? '')}`);
      case 'interrupted': return line('ev-app', `Interrupted${p.reason ? `: ${p.reason}` : ''}`);
      case 'session': return line('ev-app', `Session ${String(p.sessionId ?? '')}`);
      case 'input': return line(p.from === 'owner' ? 'ev-owner' : 'ev-input', <>
        <Tag tone={p.from === 'owner' ? 'accent' : undefined}>{p.from === 'owner' ? 'You' : p.from === 'cto' ? 'From the CTO' : 'From Assembly Line'}</Tag>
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
    return line(p.is_error ? 'ev-error' : 'ev-app', `Response ended · ${p.is_error ? 'error' : String(p.subtype ?? 'done')}${p.num_turns ? ` · ${p.num_turns} steps` : ''} · ${tok.toLocaleString()} tokens`);
  }
  if (e.type === 'rate_limit_event') return line('ev-app', `Rate limit: ${String(p.rate_limit_info?.status ?? 'update')}`);
  if (e.type === 'codex') {
    const item = (p.item ?? {}) as Record<string, any>;
    if (e.subtype === 'item/completed' && item.type === 'agentMessage') return line('ev-assistant', <div className="tr-text"><Markdown text={String(item.text ?? '')} /></div>);
    if (e.subtype === 'item/completed' && item.type === 'commandExecution') return line('ev-assistant', <div className="tr-tool"><span className="tr-tool-name">$</span> <code>{clip(String(item.command ?? ''), 200)}</code>{item.exitCode !== undefined ? <span className="hint"> exit {item.exitCode}</span> : null}</div>);
    if (e.subtype === 'item/completed' && item.type === 'fileChange') return line('ev-assistant', <div className="tr-tool"><span className="tr-tool-name">Edit</span> <code>{(item.changes ?? []).map((c: any) => c.path).join(', ')}</code></div>);
    if (e.subtype === 'turn/started') return line('ev-app', 'Response started');
    if (e.subtype === 'turn/completed') return line('ev-app', `Response ${String(p.turn?.status ?? 'ended')}`);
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
