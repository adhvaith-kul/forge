// Chart parts (docs/DESIGN.md → Components and roles):
//  - ChartBox: one fixed-size box (28ch × 3 lines) for every node of an org chart: a kind icon, a name, a state on the
//    right, two more single lines (cut with … and the full text in the tooltip) and an optional action. Its tone sets the
//    emphasis by a fixed table: attention and danger are loud, live medium, quiet for finished work.
//  - LaneGrid: boxes on a grid of role lanes — a centred top box, a row of column heads joined to it by a bus line, then
//    one row per lane with pinned labels; empty slots keep the columns aligned and connectors pass straight through.
//    When it is wider than its card, "← n" / "n more columns →" buttons say how many columns are out of view and scroll
//    to them (keyboard reachable).
//  - SidePane: a docked pane beside a view (close, full width), for the details of the selected box.
//  - PhasePipeline: the steps a ticket moves through, as dots (compact) or words.
import { useCallback, useEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { Button, cx } from './Button.tsx';
import { IconButton } from './Button.tsx';
import { Icon } from './Icon.tsx';
import { scrollMotion } from '../theme.ts';
import { RowButton } from './Primitives.tsx';

export type ChartTone = 'attention' | 'danger' | 'live' | 'normal' | 'quiet';

export function ChartBox({ id, icon, name, state, line2, line3, tone = 'normal', selected, tip, tabStop, level, expanded, onSelect, className }: {
  id: string; icon: string; name: ReactNode;
  /** The right side of line 1: a state glyph and word. */
  state?: ReactNode;
  line2?: ReactNode; line3?: ReactNode;
  tone?: ChartTone; selected?: boolean; tip?: string; tabStop?: boolean; level: number; expanded?: boolean;
  onSelect: () => void; className?: string;
}) {
  return (
    <RowButton data-chart-id={id} role="treeitem" aria-level={level} aria-selected={!!selected} aria-expanded={expanded}
      selected={selected} tabIndex={tabStop ? 0 : -1} data-tip={tip} onClick={onSelect}
      className={cx('chart-box', `tone-${tone}`, className)}>
      <span className="chart-line chart-l1">
        <span className="chart-icon"><Icon name={icon} size={14} /></span>
        <span className="chart-name">{name}</span>
        {state && <span className="chart-state">{state}</span>}
      </span>
      <span className="chart-line chart-l2">{line2 ?? ' '}</span>
      <span className="chart-line chart-l3">{line3 ?? ' '}</span>
    </RowButton>
  );
}

/** An empty slot in a lane: the box's footprint with a muted dot, so the columns stay aligned. */
export function ChartSlot() {
  return <span className="chart-slot" aria-hidden="true">·</span>;
}

export interface LaneGridColumn { id: string; head: ReactNode; cells: (ReactNode | null)[]; muted?: boolean }

/**
 * Lanes × columns. `top` sits centred over the span of the columns; column heads join it by a bus line; each lane row has a
 * pinned label. A vertical connector runs down a column from its head to its last filled cell, through empty slots.
 */
export function LaneGrid({ top, headLabel, lanes, columns, label, onKeyDown, gridRef }: {
  top: ReactNode; headLabel: string; lanes: string[]; columns: LaneGridColumn[]; label: string;
  onKeyDown?: (e: KeyboardEvent<HTMLDivElement>) => void; gridRef?: React.Ref<HTMLDivElement>;
}) {
  const lastFilled = columns.map(c => { for (let i = c.cells.length - 1; i >= 0; i--) if (c.cells[i]) return i; return -1; });
  const scroller = useRef<HTMLDivElement | null>(null);
  const { left, right, show } = useColumnOverflow(scroller, columns.length);
  const setRef = (el: HTMLDivElement | null) => {
    scroller.current = el;
    if (typeof gridRef === 'function') gridRef(el); else if (gridRef) (gridRef as React.MutableRefObject<HTMLDivElement | null>).current = el;
  };
  return (
    <div className="lane-wrap">
    {(left > 0 || right > 0) && (
      <div className="lane-overflow">
        {left > 0 && <Button size="sm" className="lane-more is-left" onClick={() => show('left')}
          aria-label={`Scroll to the ${left} column${left === 1 ? '' : 's'} on the left`}>← {left}</Button>}
        <span className="spacer" />
        {right > 0 && <Button size="sm" className="lane-more is-right" onClick={() => show('right')}
          aria-label={`Scroll to the ${right} column${right === 1 ? '' : 's'} on the right`}>{right} more column{right === 1 ? '' : 's'} →</Button>}
      </div>
    )}
    <div className="lane-scroll" role="tree" aria-label={label} onKeyDown={onKeyDown} ref={setRef}>
      {/* ui-allow: --cols is the column count, the one dynamic value the centring of the top box needs. */}
      <div className="lane-grid" style={{ '--cols': columns.length } as CSSProperties}>
        <div className="lane-top-row">
          <span className="lane-label lane-label-top" aria-hidden="true" />
          <div className={cx('lane-top', columns.length === 0 && 'is-alone')}>{top}</div>
        </div>
        <div className={cx('lane-row lane-heads', columns.length === 1 && 'is-single')}>
          <span className="lane-label">{headLabel}</span>
          {columns.map(c => <div key={c.id} className={cx('lane-cell lane-head', c.muted && 'is-muted')}>{c.head}</div>)}
        </div>
        {lanes.map((lane, li) => (
          <div key={lane} className="lane-row">
            <span className="lane-label">{lane}</span>
            {columns.map((c, ci) => {
              const cell = c.cells[li];
              const through = li <= lastFilled[ci];
              return (
                <div key={c.id} className={cx('lane-cell', through && 'is-joined', !cell && 'is-empty', c.muted && 'is-muted')}>
                  {cell ?? <span className="chart-slot" aria-hidden="true">·</span>}
                </div>
              );
            })}
          </div>
        ))}
      </div>
    </div>
    </div>
  );
}

/**
 * How many columns are out of view on each side of a scrolling LaneGrid (a column counts when any part of its head is
 * hidden; the pinned lane labels cover the left edge), and a scroll that brings the next hidden ones into view.
 */
function useColumnOverflow(scroller: React.RefObject<HTMLDivElement | null>, count: number) {
  const [state, setState] = useState({ left: 0, right: 0 });
  const measure = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const label = el.querySelector<HTMLElement>('.lane-heads > .lane-label')?.getBoundingClientRect().width ?? 0;
    let left = 0; let right = 0;
    for (const h of el.querySelectorAll<HTMLElement>('.lane-heads > .lane-head')) {
      const r = h.getBoundingClientRect();
      if (r.left < box.left + label - 1) left++;
      else if (r.right > box.right + 1) right++;
    }
    setState(s => (s.left === left && s.right === right ? s : { left, right }));
  }, [scroller]);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => { el.removeEventListener('scroll', measure); ro.disconnect(); };
  }, [measure, count]);
  const show = (side: 'left' | 'right') => {
    const el = scroller.current;
    if (!el) return;
    const box = el.getBoundingClientRect();
    const label = el.querySelector<HTMLElement>('.lane-heads > .lane-label')?.getBoundingClientRect().width ?? 0;
    const heads = [...el.querySelectorAll<HTMLElement>('.lane-heads > .lane-head')];
    // The first hidden head on that side ends up fully in view at that edge.
    const target = side === 'right' ? heads.find(h => h.getBoundingClientRect().right > box.right + 1)
      : [...heads].reverse().find(h => h.getBoundingClientRect().left < box.left + label - 1);
    if (!target) return;
    const r = target.getBoundingClientRect();
    const delta = side === 'right' ? r.right - box.right : r.left - (box.left + label);
    el.scrollBy({ left: delta, behavior: scrollMotion() });
  };
  return { ...state, show };
}

/** A docked pane for the selected item's details; ⤢ widens it to the full width. */
export function SidePane({ label, title, full, onToggleFull, onClose, children, className }: {
  label: string; title?: ReactNode; full: boolean; onToggleFull: () => void; onClose: () => void; children: ReactNode; className?: string;
}) {
  return (
    <aside className={cx('side-pane', full && 'is-full', className)} aria-label={label}>
      <header className="side-pane-head">
        <div className="side-pane-title">{title}</div>
        <IconButton label={full ? 'Back to the side' : 'Full width'} icon="expand" size="sm" onClick={onToggleFull} />
        <IconButton label="Close" icon="close" size="sm" onClick={onClose} />
      </header>
      <div className="side-pane-body">{children}</div>
    </aside>
  );
}

export type PipelineStep = 'done' | 'current' | 'attention' | 'todo';
const STEP_GLYPH: Record<PipelineStep, string> = { done: '●', current: '◐', attention: '▲', todo: '○' };

/** A ticket's progress through fixed steps: dots (compact) or the step words with the current one marked. */
export function PhasePipeline({ steps, labels, words, label }: { steps: PipelineStep[]; labels: readonly string[]; words?: boolean; label?: string }) {
  const at = steps.findIndex(s => s === 'current' || s === 'attention');
  const aria = label ?? (at >= 0 ? `At ${labels[at]}` : steps.every(s => s === 'done') ? 'All steps done' : 'Not started');
  return (
    <span className="phase-pipe" role="img" aria-label={aria}>
      {steps.map((s, i) => (
        <span key={i} className={cx('phase-step', `is-${s}`)} data-tip={words ? undefined : `${labels[i]}: ${s === 'todo' ? 'not yet' : s === 'done' ? 'done' : s === 'attention' ? 'needs you' : 'now'}`}>
          {words ? <>{i > 0 && <span className="phase-sep" aria-hidden="true"> › </span>}{labels[i]}</> : STEP_GLYPH[s]}
        </span>
      ))}
    </span>
  );
}
