import type { ReactNode } from 'react';
import { SETTINGS_SPACE, SPACES, shortcut, type NavSpace, type SpaceDef } from '../workbench.ts';
import { Tooltip, cn, focusRing } from './ui/index.ts';

/**
 * The 48px Activity Bar (desktop only): one icon per space, Settings pinned to the bottom.
 * Clicking the active space toggles its side bar; the parent decides what a click does.
 */
export function ActivityBar({
  space,
  onSelect,
  inboxCount,
  readyProviders,
  totalProviders,
}: {
  space: NavSpace;
  onSelect: (space: NavSpace) => void;
  inboxCount: number;
  readyProviders: number;
  totalProviders: number;
}) {
  return (
    <nav
      aria-label="Spaces"
      className="hidden w-12 shrink-0 flex-col items-center justify-between border-r border-[var(--line)] bg-[var(--sidebar)] py-1 md:flex"
    >
      <div className="flex flex-col items-center gap-1">
        {SPACES.map((def) => (
          <ActivityItem
            key={def.id}
            def={def}
            active={space === def.id}
            onSelect={onSelect}
            shortcutLabel={def.digit ? shortcut(String(def.digit)) : undefined}
            tooltip={def.id === 'inbox' && inboxCount > 0 ? `Inbox · ${inboxCount} waiting` : def.label}
            ariaLabel={def.id === 'inbox' && inboxCount > 0 ? `Inbox, ${inboxCount} waiting` : def.label}
            badge={
              def.id === 'inbox' && inboxCount > 0 ? (
                <span
                  aria-hidden
                  className="absolute -bottom-1.5 -right-2 flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--badge)] px-1 font-sans text-[10px] font-bold leading-none tabular-nums text-[var(--on-badge)] ring-2 ring-[var(--sidebar)]"
                >
                  {inboxCount > 99 ? '99+' : inboxCount}
                </span>
              ) : undefined
            }
          />
        ))}
      </div>

      <ActivityItem
        def={SETTINGS_SPACE}
        active={space === 'settings'}
        onSelect={onSelect}
        ariaLabel={`${SETTINGS_SPACE.label}, ${readyProviders} of ${totalProviders} providers ready`}
        tooltip={
          <span className="flex items-center gap-2">
            {SETTINGS_SPACE.label}
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-[var(--ink-3)]">
              <span
                aria-hidden
                className="size-1.5 rounded-full"
                style={{ background: readyProviders > 0 ? 'var(--approved)' : 'var(--line-strong)' }}
              />
              {readyProviders}/{totalProviders} ready
            </span>
          </span>
        }
        badge={
          <span
            aria-hidden
            className="absolute -bottom-0.5 -right-0.5 size-[7px] rounded-full ring-2 ring-[var(--sidebar)]"
            style={{ background: readyProviders > 0 ? 'var(--approved)' : 'var(--line-strong)' }}
          />
        }
      />
    </nav>
  );
}

function ActivityItem({
  def,
  active,
  onSelect,
  tooltip,
  ariaLabel,
  shortcutLabel,
  badge,
}: {
  def: SpaceDef;
  active: boolean;
  onSelect: (space: NavSpace) => void;
  tooltip: ReactNode;
  ariaLabel: string;
  shortcutLabel?: string;
  badge?: ReactNode;
}) {
  const { Icon } = def;
  return (
    <Tooltip label={tooltip} shortcut={shortcutLabel} side="right">
      <button
        type="button"
        onClick={() => onSelect(def.id)}
        aria-label={ariaLabel}
        aria-current={active ? 'page' : undefined}
        className={cn(
          'relative flex size-10 items-center justify-center rounded-md transition-colors duration-100',
          focusRing,
          active ? 'text-[var(--ink)]' : 'text-[var(--ink-3)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
        )}
      >
        {/* Active indicator: 2px pill flush with the bar's left edge (bar is 48px, button 40px → 4px inset). */}
        <span
          aria-hidden
          className={cn(
            'absolute -left-1 top-1/2 h-5 w-0.5 -translate-y-1/2 rounded-full bg-[var(--ink)] transition-opacity duration-100',
            active ? 'opacity-100' : 'opacity-0',
          )}
        />
        <span className="relative flex">
          <Icon aria-hidden className="size-5" strokeWidth={1.6} />
          {badge}
        </span>
      </button>
    </Tooltip>
  );
}
