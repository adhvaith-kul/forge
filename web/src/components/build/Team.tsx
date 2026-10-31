// Build › Team: the org chart (CTO › tickets › workers and reviewers › their sub-agents) and one agent's transcript.
// Every value shown comes from an explicit server field; transcripts render stored events by a fixed mapping.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { api } from '../../api.ts';
import { attempt, readPref, selectBuildTab, selectWorkNode, toast, useStore, writePref } from '../../store.ts';
import type { AgentEvent, AgentNode, CtoView, Ticket } from '../../types.ts';
import { EFFORT_LABEL, timeLabel } from '../../lib.ts';
import { Markdown } from '../Markdown.tsx';
import { Button, Card, Checkbox, EmptyState, IconButton, LinkButton, RowButton, Tag, confirmAction, cx } from '../../ui/index.ts';
import { is } from '../../shortcuts.ts';
import {
  STATE_LABEL, TicketProgress, TokenCount, clip, ctoState, effortOf, elapsed, fmtDuration, fmtTokens, isTerminal, modelOf, nodeLabel, sumTokens,
  tokensDetail, useNow,
} from './shared.tsx';

/** Build › Team: the org chart beside the open transcript (or a prompt to pick an agent). */
export function TeamTab() {
  const work = useStore(s => s.work)!;
  const selected = useStore(s => s.workSelected);
  const workMode = work.agents!.workMode;
  const nodes = work.agents!.nodes;
  const selectedNode = selected ? nodes.find(n => n.id === selected) : undefined;
  // Escape closes the open transcript wherever focus is in the view — but never while a dialog or menu is open, or a
  // field is being typed in (Escape belongs to them then).
  useEffect(() => {
    if (!selected) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!is('view.close', e) || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest('input, textarea, select, [contenteditable="true"]') || document.querySelector('[role=dialog], [role=menu], [role=listbox]')) return;
      e.preventDefault();
      selectWorkNode(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selected]);
  return (
    <div className="build-team">
      <section className="build-team-tree" aria-label="Org chart">
        <OrgChart nodes={nodes} tickets={work.tickets ?? []} cto={work.cto!} workMode={workMode} running={work.agents!.running} selected={selected} />
      </section>
      <section className="build-team-detail" aria-label="Transcript">
        {selected
          ? (selectedNode
            ? <Transcript key={selectedNode.id} node={selectedNode} nodes={nodes} running={work.agents!.running} tickets={work.tickets ?? []} />
            : <Card as="div"><EmptyState icon="search" title="Agent not found"
                action={<Button onClick={() => selectWorkNode(null)}>Close</Button>}>It is not part of this project.</EmptyState></Card>)
          : <Card as="div"><EmptyState icon="org" title="Pick an agent">Choose a row in the org chart to read its transcript: what it was told, every tool call and result, and its replies.</EmptyState></Card>}
      </section>
    </div>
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
        <RowButton data-row role="treeitem" className="org-row org-cto" selected={!!ctoRoot && selected === ctoRoot.id} aria-selected={!!ctoRoot && selected === ctoRoot.id}
          tabIndex={0} onClick={() => (ctoRoot ? selectWorkNode(ctoRoot.id) : selectBuildTab('cto'))}
          data-tip={ctoRoot ? 'Open the CTO\'s transcript' : 'The CTO has not run yet — open the CTO tab'}>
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
        <IconButton label="Close the transcript" icon="close" size="sm" onClick={() => selectWorkNode(null)} />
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
