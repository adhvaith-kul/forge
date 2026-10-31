// Tree-shaped tables and the one state glyph (docs/DESIGN.md → Components and roles).
//  - StateGlyph: an agent's or ticket's state as a one-character glyph (✓ ? ✗ ■ ! ○ ◔ and the live spinner/star).
//  - TreeTable: a full-width table whose rows nest (role=treegrid): fixed columns sized in ch with one heading row,
//    sections with a SectionHeader, group rows whose content spans columns, an optional peek line under a row, a
//    compact mode that keeps only the columns marked `compact`, and keyboard moves from the shortcut registry.
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react';
import { cx } from './Button.tsx';
import { SectionHeader } from './Display.tsx';
import { RowButton } from './Primitives.tsx';
import { is } from '../shortcuts.ts';

/**
 * A state as a glyph. `state` is the colour/glyph key (`st-<state>`): running, waiting_input, idle, starting, queued,
 * done, failed, stopped, interrupted, and the CTO's tones cto-busy/idle/queued/blocked/stopped/off. `claude` makes a
 * live glyph Claude's star. With `label` it is announced; otherwise it is decorative (the state word sits beside it).
 */
export function StateGlyph({ state, claude, label, className }: { state: string; claude?: boolean; label?: string; className?: string }) {
  return <span className={cx('state-glyph', claude && 'is-claude', `st-${state}`, className)}
    {...(label ? { role: 'img', 'aria-label': label } : { 'aria-hidden': true })} />;
}

export interface TreeColumn {
  key: string; head: ReactNode;
  /** Width in ch, or 'flex' (takes the rest; at least `min` ch). */
  width: number | 'flex'; min?: number; align?: 'end';
  /** Kept in compact mode. */
  compact?: boolean;
  /** Hidden when the table is narrower than this many ch (its value then belongs in the row tooltip). */
  hideBelow?: number;
}
export interface TreeRowSpec {
  key: string; depth: number; kind: 'group' | 'item';
  glyph?: ReactNode; cells?: Record<string, ReactNode>;
  /** Content spanning columns `from`…`to` (group rows); hidden columns are skipped. */
  spans?: { from: string; to: string; content: ReactNode; align?: 'end' }[];
  muted?: boolean; selected?: boolean;
  /** undefined = the row has no children. */
  expanded?: boolean;
  /** One extra line under the row (what it waits for, why it failed). */
  peek?: ReactNode; peekError?: boolean;
  tip?: string; label?: string;
  onOpen?: () => void; onToggle?: () => void;
}
export interface TreeSection { key: string; title?: ReactNode; count?: number; rows: TreeRowSpec[] }

/** The width of one ch in px for this element's font (measured, so Grid density and font settings are followed). */
function useWidthInCh<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [ch, setCh] = useState(200);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const probe = document.createElement('span');
    probe.textContent = '0'.repeat(10);
    probe.className = 'tt-probe';
    el.appendChild(probe);
    const ro = new ResizeObserver(() => { const w = probe.getBoundingClientRect().width / 10 || 8; setCh(Math.floor(el.clientWidth / w)); });
    ro.observe(el);
    return () => { ro.disconnect(); probe.remove(); };
  }, []);
  return { ref, ch };
}

export function TreeTable({ columns, sections, label, compact, followFocus, lead, className }: {
  columns: TreeColumn[]; sections: TreeSection[]; label: string;
  compact?: boolean;
  /** Moving the focus with ↑/↓ opens the focused row (compact mode beside an open detail). */
  followFocus?: boolean;
  /** Rows above the first section (e.g. the CTO). */
  lead?: TreeRowSpec[];
  className?: string;
}) {
  const { ref, ch } = useWidthInCh<HTMLDivElement>();
  const shown = useMemo(() => columns.filter(c => (compact ? c.compact : !c.hideBelow || ch >= c.hideBelow)), [columns, compact, ch]);
  const template = ['4ch', ...shown.map(c => (c.width === 'flex' ? `minmax(${c.min ?? 10}ch, 1fr)` : `${c.width}ch`))].join(' ');
  const specs = useMemo(() => {
    const m = new Map<string, TreeRowSpec>();
    for (const r of [...(lead ?? []), ...sections.flatMap(s => s.rows)]) m.set(r.key, r);
    return m;
  }, [lead, sections]);

  const rowsEls = () => [...(ref.current?.querySelectorAll<HTMLElement>('[data-tt-row]') ?? [])];
  const focusRow = (el: HTMLElement | undefined) => {
    if (!el) return;
    el.focus();
    if (followFocus) { const s = specs.get(el.dataset.ttRow!); if (s?.kind === 'item') s.onOpen?.(); }
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const items = rowsEls();
    const cur = document.activeElement as HTMLElement | null;
    const i = cur ? items.indexOf(cur) : -1;
    const spec = cur?.dataset.ttRow ? specs.get(cur.dataset.ttRow) : undefined;
    if (is('tree.down', e) || is('tree.up', e) || is('tree.first', e) || is('tree.last', e)) {
      if (i < 0 && !(is('tree.first', e) || is('tree.last', e))) return;
      e.preventDefault();
      const to = is('tree.down', e) ? i + 1 : is('tree.up', e) ? i - 1 : is('tree.first', e) ? 0 : items.length - 1;
      focusRow(items[Math.max(0, Math.min(items.length - 1, to))]);
    } else if (is('tree.collapse', e) && spec) {
      e.preventDefault();
      if (spec.expanded === true) { spec.onToggle?.(); return; }
      const depth = spec.depth;
      for (let j = i - 1; j >= 0; j--) if (Number(items[j].dataset.ttDepth) < depth) { focusRow(items[j]); return; }
    } else if (is('tree.expand', e) && spec) {
      if (spec.expanded === false) { e.preventDefault(); spec.onToggle?.(); }
    } else if ((is('tree.nextSection', e) || is('tree.prevSection', e)) && cur) {
      e.preventDefault();
      const sec = cur.dataset.ttSection;
      const firsts = items.filter((el, k) => k === 0 || items[k - 1].dataset.ttSection !== el.dataset.ttSection);
      const at = firsts.findIndex(el => el.dataset.ttSection === sec);
      focusRow(firsts[at + (is('tree.nextSection', e) ? 1 : -1)] ?? firsts[at]);
    }
  };

  const colIndex = (key: string) => shown.findIndex(c => c.key === key);
  const firstFocusable = sections.find(s => s.rows.length)?.rows[0]?.key ?? lead?.[0]?.key;
  const selectedKey = [...specs.values()].find(r => r.selected)?.key;
  const tabStop = selectedKey ?? firstFocusable;

  const row = (r: TreeRowSpec, section: string) => {
    const spans = (r.spans ?? []).flatMap(s => {
      let a = colIndex(s.from), b = colIndex(s.to);
      const order = columns.map(c => c.key);
      if (a < 0) { const next = order.slice(order.indexOf(s.from)).find(k => colIndex(k) >= 0); a = next ? colIndex(next) : -1; }
      if (b < 0) { const prev = order.slice(0, order.indexOf(s.to) + 1).reverse().find(k => colIndex(k) >= 0); b = prev ? colIndex(prev) : -1; }
      return a >= 0 && b >= a ? [{ ...s, a, b }] : [];
    });
    const covered = new Set(spans.flatMap(s => Array.from({ length: s.b - s.a + 1 }, (_, k) => s.a + k)));
    return (
      <RowButton key={r.key} role="row" data-tt-row={r.key} data-tt-depth={r.depth} data-tt-section={section}
        aria-level={r.depth + 1} aria-expanded={r.expanded} aria-selected={r.selected ?? false} aria-label={r.label}
        selected={r.selected} tabIndex={r.key === tabStop ? 0 : -1} data-tip={r.tip}
        className={cx('tt-row', `tt-${r.kind}`, r.muted && 'is-muted')}
        onClick={() => (r.kind === 'item' && r.onOpen ? r.onOpen() : r.onToggle?.())}>
        <span className="tt-lead" role="gridcell">
          <span className="tt-twisty" aria-hidden="true"
            onClick={e => { if (r.expanded !== undefined && r.kind === 'item') { e.stopPropagation(); r.onToggle?.(); } }}>
            {r.expanded === undefined ? ' ' : r.expanded ? '▾' : '▸'}
          </span>
          {r.glyph}
        </span>
        {shown.map((c, k) => {
          if (covered.has(k)) {
            const s = spans.find(x => x.a === k);
            if (!s) return null;
            return <span key={c.key} role="gridcell" className={cx('tt-cell tt-span', s.align === 'end' && 'is-end', k === 0 && 'tt-first')}
              style={{ gridColumn: `${s.a + 2} / ${s.b + 3}`, ...(k === 0 ? { paddingLeft: `${r.depth * 2}ch` } : {}) } as CSSProperties}>{s.content}</span>;
          }
          return <span key={c.key} role="gridcell" className={cx('tt-cell', c.align === 'end' && 'is-end', k === 0 && 'tt-first')}
            style={k === 0 && r.depth ? { paddingLeft: `${r.depth * 2}ch` } as CSSProperties : undefined}>{r.cells?.[c.key]}</span>;
        })}
        {r.peek && <span className={cx('tt-peek', r.peekError && 'is-error')} role="gridcell"
          style={{ paddingLeft: `${r.depth * 2}ch` } as CSSProperties}>↳ {r.peek}</span>}
      </RowButton>
    );
  };

  return (
    <div className={cx('tt', compact && 'is-compact', className)} role="treegrid" aria-label={label} ref={ref} onKeyDown={onKey}
      style={{ '--tt-cols': template } as CSSProperties}>
      <div className="tt-head" role="row">
        <span className="tt-lead" role="columnheader" aria-hidden="true" />
        {shown.map(c => <span key={c.key} role="columnheader" className={cx('tt-cell', c.align === 'end' && 'is-end')}>{c.head}</span>)}
      </div>
      {lead?.map(r => row(r, 'lead'))}
      {sections.map(s => (
        <div key={s.key} className="tt-section" role="rowgroup">
          {s.title != null && <SectionHeader as="h4" title={s.title} count={s.count} className="tt-section-h" />}
          {s.rows.map(r => row(r, s.key))}
        </div>
      ))}
    </div>
  );
}
