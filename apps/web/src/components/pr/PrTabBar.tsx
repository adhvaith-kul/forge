import { useRef, type KeyboardEvent, type ReactNode } from 'react';
import type { TabState } from '../../pr/page.ts';
import type { PrTab } from '../../shell/taskPages.ts';
import { Tooltip, cn, focusRing } from '../ui/index.ts';

const TABS: ReadonlyArray<{ id: PrTab; label: string }> = [
  { id: 'summary', label: 'Summary' },
  { id: 'diffmap', label: 'Diffmap' },
  { id: 'timeline', label: 'Timeline' },
  { id: 'code', label: 'Code' },
];

export const tabId = (pageKey: string, tab: PrTab) => `${pageKey}-tab-${tab}`;
export const tabPanelId = (pageKey: string, tab: PrTab) => `${pageKey}-panel-${tab}`;

/** Segmented tabs, and at their right what the active one offers. */
export function PrTabBar({
  pageKey,
  active,
  states,
  onShow,
  children,
}: {
  pageKey: string;
  active: PrTab;
  states: Record<PrTab, TabState>;
  onShow: (tab: PrTab) => void;
  children: ReactNode;
}) {
  const listRef = useRef<HTMLDivElement>(null);

  function onKeyDown(e: KeyboardEvent) {
    const open = TABS.filter((t) => states[t.id] === 'available').map((t) => t.id);
    const at = open.indexOf(active);
    const to: Record<string, number> = { ArrowRight: (at + 1) % open.length, ArrowLeft: (at - 1 + open.length) % open.length, Home: 0, End: open.length - 1 };
    const next = open[to[e.key] ?? -1];
    if (next === undefined) return;
    e.preventDefault();
    onShow(next);
    listRef.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
  }

  return (
    <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--line)] px-6 py-1.5">
      <div
        ref={listRef}
        role="tablist"
        aria-label="Task views"
        onKeyDown={onKeyDown}
        className="flex max-w-full shrink-0 items-center gap-0.5 overflow-x-auto rounded-lg bg-[var(--sel-bg)] p-0.5 [scrollbar-width:none]"
      >
        {TABS.map(({ id, label }) => {
          const state = states[id];
          if (state === 'hidden') return null;
          const selected = id === active;
          const base = 'inline-flex h-7 shrink-0 items-center rounded-md px-2.5 text-xs transition-colors';
          if (state !== 'available') {
            return (
              <Tooltip key={id} label={state.disabledReason}>
                <button type="button" role="tab" aria-selected={false} aria-disabled="true" className={cn(base, 'cursor-default text-[var(--ink-3)] opacity-55', focusRing)}>
                  {label}
                </button>
              </Tooltip>
            );
          }
          return (
            <button
              key={id}
              id={tabId(pageKey, id)}
              type="button"
              role="tab"
              data-tab={id}
              aria-selected={selected}
              aria-controls={tabPanelId(pageKey, id)}
              tabIndex={selected ? 0 : -1}
              onClick={() => onShow(id)}
              className={cn(
                base,
                focusRing,
                selected
                  ? 'bg-[var(--surface-elevated)] font-medium text-[var(--ink)] shadow-[0_1px_2px_rgba(0,0,0,0.12),0_0_0_1px_var(--line)]'
                  : 'text-[var(--ink-2)] hover:text-[var(--ink)]',
              )}
            >
              {label}
            </button>
          );
        })}
      </div>
      <div className="ml-auto flex min-w-0 items-center gap-1.5 text-xs text-[var(--ink-3)]">{children}</div>
    </div>
  );
}
