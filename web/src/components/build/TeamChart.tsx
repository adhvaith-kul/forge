// Build › Team › Chart: a top-down org chart. The CTO on top, centred over the visible width; one box per ticket on
// the layer below, joined to the CTO by box-drawing connectors; under each ticket its agents stacked like a flowchart
// (workers, their sub-agents, then reviewers newest first); earlier attempts as one muted box; Done tickets folded into
// a single "Done (n)" box. Layout comes from teamModel.chartLayout; keys from the shortcut registry.
import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { readPref, selectBuildTab, selectWorkNode, useStore, writePref } from '../../store.ts';
import type { CtoView } from '../../types.ts';
import { EFFORT_LABEL } from '../../lib.ts';
import { LinkButton, RowButton, StateGlyph, cx } from '../../ui/index.ts';
import { is } from '../../shortcuts.ts';
import { PAUSE_LABEL, PHASE_LABEL, ctoState, effortOf, elapsed, fmtDuration, modelOf, tokensDetail, useNow } from './shared.tsx';
import { EFFORT_SHORT, agentName, agentPeek, chartLayout, chartMove, shownState, type ChartBox, type Team, type TicketGroup } from '../../teamModel.ts';

const CTO_ID = 'chart:cto';
const DONE_ID = 'chart:done';

export function TeamChart({ team, cto, workMode, selected, onMerge }: {
  team: Team; cto: CtoView; workMode: boolean; selected: string | null; onMerge: (ticketId: string) => void;
}) {
  const pid = useStore(s => s.activeProjectId)!;
  const [doneOpen, setDoneOpenState] = useState<boolean>(() => readPref(`team.chartDone.${pid}`, false));
  const setDoneOpen = (v: boolean) => { setDoneOpenState(v); writePref(`team.chartDone.${pid}`, v); };
  const [openEarlier, setOpenEarlier] = useState<Set<string>>(new Set());
  const layout = useMemo(() => chartLayout(team, doneOpen), [team, doneOpen]);
  const now = useNow(team.totals.running > 0);
  const root = useRef<HTMLDivElement>(null);
  const cs = ctoState(cto, workMode);

  const focus = (id: string | null) => { if (id) root.current?.querySelector<HTMLElement>(`[data-chart-id="${CSS.escape(id)}"]`)?.focus(); };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const cur = (document.activeElement as HTMLElement | null)?.dataset.chartId;
    if (!cur) return;
    const dir = is('tree.up', e) ? 'up' : is('tree.down', e) ? 'down' : is('tree.collapse', e) ? 'left' : is('tree.expand', e) ? 'right' : null;
    if (!dir) return;
    e.preventDefault();
    focus(chartMove(layout, { cto: CTO_ID, done: DONE_ID }, cur, dir));
  };
  const tabStop = selected ?? CTO_ID;

  const agentBox = (b: Extract<ChartBox, { kind: 'agent' }>, level: number) => {
    const n = b.node; const st = shownState(n); const age = elapsed(n, now);
    const model = modelOf(n); const effort = effortOf(n); const peek = agentPeek(n);
    return (
      <RowButton key={b.id} data-chart-id={b.id} role="treeitem" aria-level={level + b.depth} aria-selected={selected === n.id}
        selected={selected === n.id} tabIndex={tabStop === b.id ? 0 : -1} data-tip={tokensDetail(n.tokens)}
        className={cx('tchart-box', st.finished && 'is-muted', b.depth > 0 && 'is-sub')} onClick={() => selectWorkNode(n.id)}>
        <span className="tchart-line tchart-name"><StateGlyph state={st.key} claude={n.harness === 'claude_code'} /> {b.depth > 0 ? '└ ' : ''}{agentName(n)}</span>
        <span className="tchart-line hint" data-tip={`${model ?? 'model not reported'}${effort ? ` · ${EFFORT_LABEL[effort] ?? effort} effort` : ''}`}>{model ?? '—'}{effort ? ` · ${EFFORT_SHORT[effort] ?? effort}` : ''}</span>
        <span className="tchart-line"><span className={`tt-state st-${st.key}`}>{st.label}</span>{age !== null && <span className="num"> · {fmtDuration(age)}</span>}</span>
        {peek && <span className={cx('tchart-line tchart-peek', peek.error && 'is-error')}>↳ {peek.text}</span>}
      </RowButton>
    );
  };

  const earlierBox = (b: Extract<ChartBox, { kind: 'earlier' }>) => {
    const open = openEarlier.has(b.id);
    const toggle = () => setOpenEarlier(s => { const n = new Set(s); if (n.has(b.id)) n.delete(b.id); else n.add(b.id); return n; });
    const kids = b.attempt.agents.flatMap(function flat(l): Extract<ChartBox, { kind: 'agent' }>[] {
      return [{ kind: 'agent', id: l.node.id, node: l.node, depth: 0 }, ...l.children.flatMap(flat).map(x => ({ ...x, depth: x.depth + 1 }))];
    });
    return (
      <div key={b.id} className="tchart-item">
        <RowButton data-chart-id={b.id} role="treeitem" aria-level={3} aria-expanded={open} tabIndex={-1}
          className="tchart-box is-muted is-earlier" onClick={toggle}>
          <span className="tchart-line"><StateGlyph state="failed" /> {open ? '▾' : '▸'} Attempt {b.attempt.attempt}</span>
          <span className="tchart-line hint">{b.attempt.failure ? `failed: ${b.attempt.failure}` : 'earlier attempt'}</span>
          <span className="tchart-line hint">{b.attempt.agents.length} agent{b.attempt.agents.length === 1 ? '' : 's'}</span>
        </RowButton>
        {open && kids.map(k => <div key={k.id} className="tchart-item">{agentBox(k, 4)}</div>)}
      </div>
    );
  };

  const ticketBox = (g: TicketGroup | null, id: string, title: string): ReactNode => {
    const t = g?.ticket;
    const action = t && t.latest?.mergeStatus === 'awaiting_owner'
      ? <LinkButton wrap size="sm" onClick={e => { e.stopPropagation(); onMerge(t.id); }}>Review merge</LinkButton> : null;
    return (
      <RowButton data-chart-id={id} role="treeitem" aria-level={2} aria-expanded tabIndex={tabStop === id ? 0 : -1}
        className={cx('tchart-box tchart-ticket', g?.section === 'done' && 'is-muted', g?.section === 'waiting' && 'is-waiting')}
        data-tip={title} onClick={() => focus(id)}>
        <span className="tchart-line tchart-name tchart-title">
          <StateGlyph state={!g ? 'idle' : g.section === 'done' ? 'done' : g.section === 'waiting' ? 'attention' : g.live ? 'running' : 'idle'} /> {title}
        </span>
        {t && <span className="tchart-line"><span className={`tt-phase ph-${t.state.phase}`}>{PHASE_LABEL[t.state.phase]}{t.state.paused ? ` · ${PAUSE_LABEL[t.state.paused.reason]}` : ''}</span></span>}
        {t && <span className="tchart-line hint">attempt {Math.max(1, t.state.attempt)} · output {Math.max(1, t.state.output)}</span>}
        {action && <span className="tchart-line">{action}</span>}
      </RowButton>
    );
  };

  const ctoRoot = team.cto;
  const doneCount = layout.done.length;
  const cols = [...layout.columns.map(c => ({ key: c.id, head: ticketBox(c.group, c.id, c.title), boxes: c.boxes })),
    ...(doneCount && !doneOpen ? [{ key: DONE_ID, head: (
      <RowButton data-chart-id={DONE_ID} role="treeitem" aria-level={2} aria-expanded={false} tabIndex={-1}
        className="tchart-box tchart-ticket is-muted" onClick={() => setDoneOpen(true)}>
        <span className="tchart-line tchart-name"><StateGlyph state="done" /> ▸ Done ({doneCount})</span>
        <span className="tchart-line hint">merged or cancelled tickets</span>
      </RowButton>), boxes: [] as ChartBox[] }] : [])];

  return (
    <div className="tchart" role="tree" aria-label="Org chart" ref={root} onKeyDown={onKey}>
      <div className="tchart-scroll">
        <div className="tchart-top">
          <RowButton data-chart-id={CTO_ID} role="treeitem" aria-level={1} aria-expanded tabIndex={tabStop === CTO_ID || (ctoRoot && selected === ctoRoot.id) ? 0 : -1}
            selected={!!ctoRoot && selected === ctoRoot.id} aria-selected={!!ctoRoot && selected === ctoRoot.id}
            className="tchart-box tchart-cto" data-tip={ctoRoot ? tokensDetail(ctoRoot.tokens) : 'The CTO has not run yet — open the CTO tab'}
            onClick={() => (ctoRoot ? selectWorkNode(ctoRoot.id) : selectBuildTab('cto'))}>
            <span className="tchart-line tchart-name"><StateGlyph state={`cto-${cs.tone}`} claude /> CTO <span className={`tt-state st-cto-${cs.tone}`}>{cs.label}</span></span>
            <span className="tchart-line hint">{cto.settings.model} · {EFFORT_LABEL[cto.settings.effort] ?? cto.settings.effort}</span>
          </RowButton>
        </div>
        {cols.length > 0 && (
          <div className={cx('tchart-cols', cols.length === 1 && 'is-single')} role="group">
            {cols.map(c => (
              <div key={c.key} className="tchart-col">
                <div className="tchart-item">{c.head}</div>
                {c.boxes.map(b => (b.kind === 'agent' ? <div key={b.id} className="tchart-item">{agentBox(b, 3)}</div> : earlierBox(b)))}
              </div>
            ))}
          </div>
        )}
        {doneOpen && doneCount > 0 && (
          <p className="tchart-foot"><LinkButton size="sm" onClick={() => setDoneOpen(false)}>Fold the {doneCount} done ticket{doneCount === 1 ? '' : 's'}</LinkButton></p>
        )}
      </div>
    </div>
  );
}
