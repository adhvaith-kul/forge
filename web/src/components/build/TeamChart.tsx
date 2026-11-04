// Build › Team › Chart (v2, docs/ORCHESTRATOR.md §4.3): role lanes. The CTO centred on top; one column per ticket,
// joined to the CTO by a bus line; below, one row per role (QA, Worker, each reviewer, Writer) with the current
// attempt's latest agent of that role in each column, or an aligned blank slot. No label margin: boxes name their role. Every box is the same size (ChartBox,
// 28ch × 3 lines); sub-agents and earlier attempts are badges, details live in the side pane. Layout: teamModel.chartLanes;
// keys: the shortcut registry. Explicit fields only.
import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { readPref, selectWorkNode, useStore, writePref } from '../../store.ts';
import type { AgentNode, CtoView, Ticket } from '../../types.ts';
import { ChartBox, LaneGrid, LinkButton, PhasePipeline, Segmented, StateGlyph, cx, type ChartTone } from '../../ui/index.ts';
import { is } from '../../shortcuts.ts';
import { PAUSE_LABEL, PHASE_LABEL, ctoState, effortShown, elapsed, fmtDuration, modelOf, providerOf, tokensDetail, useNow } from './shared.tsx';
import { ModelName } from '../ModelName.tsx';
import {
  CTO_KEY, EFFORT_SHORT, laneLabels, PIPELINE_STEPS, agentTone, boxName, chartLanes, kindIcon, laneMove, laneOf, pipelineOf, qaLine, reviewLine,
  shownState, ticketActionOf, ticketBadges, ticketTone, type Badge, type LaneColumn, type Team,
} from '../../teamModel.ts';

export function TeamChart({ team, cto, workMode, selected, onMerge, onAnswer, onEnterPane }: {
  team: Team; cto: CtoView; workMode: boolean; selected: string | null;
  onMerge: (ticketId: string) => void; onAnswer: () => void; onEnterPane: () => void;
}) {
  const pid = useStore(s => s.activeProjectId)!;
  const [showDone, setShowDoneState] = useState<boolean>(() => readPref(`team.chartAll.${pid}`, false));
  const setShowDone = (v: boolean) => { setShowDoneState(v); writePref(`team.chartAll.${pid}`, v); };
  const layout = useMemo(() => chartLanes(team, showDone), [team, showDone]);
  const now = useNow(team.totals.running > 0);
  const grid = useRef<HTMLDivElement>(null);
  const cs = ctoState(cto, workMode, team.cto);
  const ticketsById = useMemo(() => new Map(team.groups.map(g => [g.ticket.id, g.ticket])), [team]);

  const ids = useMemo(() => new Set([CTO_KEY, ...layout.columns.map(c => c.id), ...layout.columns.flatMap(c => Object.values(c.cells).map(n => n!.id))]), [layout]);
  const tabStop = selected && ids.has(selected) ? selected : CTO_KEY;
  const focus = (id: string | null) => { if (id) grid.current?.querySelector<HTMLElement>(`[data-chart-id="${CSS.escape(id)}"]`)?.focus(); };
  const open = (id: string) => { if (id !== 'others') selectWorkNode(id); };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = (document.activeElement as HTMLElement | null)?.dataset.chartId;
    if (!cur) return;
    if (is('chart.enterPane', e)) { e.preventDefault(); open(cur); onEnterPane(); return; }
    const dir = is('tree.up', e) ? 'up' : is('tree.down', e) ? 'down' : is('tree.collapse', e) ? 'left' : is('tree.expand', e) ? 'right' : null;
    if (!dir) return;
    e.preventDefault();
    const to = laneMove(layout, cur, dir);
    if (!to) return;
    focus(to);
    // With a pane open, it follows the selection (the URL is replaced, not pushed, for each step).
    if (selected && to !== 'others') selectWorkNode(to, { replace: true });
  };

  const ctoBox = (
    <ChartBox id={CTO_KEY} icon="cto" level={1} expanded name="CTO" label={`CTO, ${cs.label}`} tabStop={tabStop === CTO_KEY} selected={selected === CTO_KEY}
      tone={cs.tone === 'busy' ? 'live' : cs.tone === 'blocked' ? 'attention' : cs.tone === 'asleep' || cs.tone === 'off' ? 'quiet' : 'normal'}
      state={<><StateGlyph state={`cto-${cs.tone}`} claude /> {cs.label}</>}
      line2={<><ModelName provider="claude-cli" id={cto.settings.model} /> · {EFFORT_SHORT[cto.settings.effort] ?? cto.settings.effort}</>} line3={<span className="hint">{cs.detail}</span>}
      tip={team.cto ? tokensDetail(team.cto.tokens) : 'The CTO hasn\'t started yet'} onSelect={() => open(CTO_KEY)} />
  );

  const head = (c: LaneColumn): ReactNode => {
    if (!c.group) {
      return <ChartBox id={c.id} icon="org" level={2} name={c.title} line2={<span className="hint">agents without a ticket</span>}
        tabStop={tabStop === c.id} onSelect={() => focus(c.id)} />;
    }
    const t = c.group.ticket;
    const action = ticketActionOf(t);
    const badges = ticketBadges(t);
    const act = action && action.kind !== 'escalated'
      ? <LinkButton wrap size="sm" className="chart-action" onClick={e => {
          e.stopPropagation();
          if (action.kind === 'merge') onMerge(t.id); else if (action.kind === 'answer') onAnswer(); else if (t.waitingQuestion?.nodeId) selectWorkNode(t.waitingQuestion.nodeId);
        }}><span className="chart-action-glyph" aria-hidden="true">{action.kind === 'merge' ? '●' : '?'}</span> {action.label}</LinkButton>
      : null;
    return (
      <ChartBox id={c.id} icon="ticket" level={2} expanded name={t.title} label={`Ticket ${t.title}, ${phaseText(t)}`} tabStop={tabStop === c.id} selected={selected === c.id}
        tone={ticketTone(c.group)} tip={`${t.title} · ${phaseText(t)}`}
        line2={<><PhasePipeline steps={pipelineOf(t.state.phase)} labels={PIPELINE_STEPS} /> <span className={`tk-phase ph-${t.state.phase}`}>{phaseText(t)}</span></>}
        line3={<>{act}{act && badges.length ? ' ' : ''}<Badges badges={act ? badges.filter(b => b.tone !== 'plain') : badges} /></>}
        onSelect={() => open(c.id)} />
    );
  };

  const agentBox = (n: AgentNode, c: LaneColumn): ReactNode => {
    const st = shownState(n);
    const age = elapsed(n, now);
    const model = modelOf(n); const eff = effortShown(n, EFFORT_SHORT);
    const lane = laneOf(n);
    const t = c.group ? ticketsById.get(c.group.ticket.id) : undefined;
    let line3: ReactNode;
    if (n.state === 'waiting_input' && n.waitingFor) line3 = <span className="chart-peek">? {n.waitingFor}</span>;
    else if (n.state === 'failed' && n.error) line3 = <span className="chart-peek is-error">✗ {n.error}</span>;
    else if (lane?.startsWith('review:')) { const r = reviewLine(n); line3 = <span className={`badge tone-${r.tone}`}>{r.text}</span>; }
    else if (lane === 'qa') line3 = qaLine(t);
    else {
      const parts = [age !== null ? fmtDuration(age) : null, n.state === 'running' && n.lastToolName ? `using ${n.lastToolName}` : null,
        n.subagentCount ? `⑂${n.subagentCount}` : null, lane === 'writer' && n.ticketOutput ? `docs · output ${n.ticketOutput}` : null].filter(Boolean);
      line3 = <span className="num">{parts.join(' · ') || ' '}</span>;
    }
    return (
      <ChartBox id={n.id} icon={kindIcon(n)} level={3} name={boxName(n)}
        label={`${boxName(n)}${c.group ? ` for ${c.group.ticket.title}` : ''}, ${st.label}`} tabStop={tabStop === n.id} selected={selected === n.id}
        tone={agentTone(n) as ChartTone} state={<><StateGlyph state={st.key} claude={n.harness === 'claude_code'} /> {st.label}</>}
        line2={<>{model ? <ModelName provider={providerOf(n)} id={model} /> : '—'}{eff.text ? ` · ${eff.text}` : ''}</>} line3={line3}
        tip={`${model ?? 'model not reported'} · ${eff.long} · ${tokensDetail(n.tokens)}${n.subagentCount ? ` · ${n.subagentCount} sub-agent${n.subagentCount === 1 ? '' : 's'}` : ''}`}
        onSelect={() => open(n.id)} />
    );
  };

  return (
    <div className="team-chart">
      <div className="team-chart-bar">
        <Segmented label="Tickets shown" value={showDone ? 'all' : 'active'} onChange={(v: string) => setShowDone(v === 'all')}
          options={[{ value: 'active', label: 'Active' }, { value: 'all', label: layout.doneCount ? `All (${layout.doneCount} done)` : 'All' }]} />
      </div>
      <LaneGrid label="Org chart" headLabel="Tickets" top={ctoBox} gridRef={grid} onKeyDown={onKey}
        lanes={laneLabels(layout)}
        columns={layout.columns.map(c => ({ id: c.id, muted: c.muted, head: head(c), cells: layout.lanes.map(k => (c.cells[k] ? agentBox(c.cells[k]!, c) : null)) }))} />
      {layout.columns.length === 0 && (
        <p className="hint team-chart-empty">{layout.doneCount ? `No active tickets. Choose All to see the ${layout.doneCount} done.` : 'No tickets yet. The CTO creates tickets from Ready roadmap items.'}</p>
      )}
    </div>
  );
}

const phaseText = (t: Ticket) => `${PHASE_LABEL[t.state.phase]}${t.state.paused ? ` · ${PAUSE_LABEL[t.state.paused.reason]}` : ''}`;

/** Verdict and position badges (glyph + text, never colour alone). */
export function Badges({ badges }: { badges: Badge[] }) {
  return <>{badges.map((b, i) => <span key={i} className={cx('badge', `tone-${b.tone}`)} data-tip={b.tip}>{b.text}</span>)}</>;
}
