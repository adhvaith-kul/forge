import type { ReactElement, ReactNode } from 'react';
import { Tooltip as BaseTooltip } from '@base-ui/react/tooltip';
import { cn } from './cn.ts';

/** Shared hover delay for every tooltip in the app; moving between triggers opens the next instantly. */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <BaseTooltip.Provider delay={450} closeDelay={0}>
      {children}
    </BaseTooltip.Provider>
  );
}

/** Keyboard shortcut chip shown inside tooltips, menus and the command palette. */
export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-[var(--line-strong)] bg-[var(--canvas)] px-1 font-mono text-[10.5px] font-medium leading-none text-[var(--ink-3)]',
        className,
      )}
    >
      {children}
    </kbd>
  );
}

/**
 * Tooltip on Base UI (`@base-ui/react/tooltip`). `children` is the trigger element; it must accept
 * a ref (any native element or a component that forwards `ref`).
 */
export function Tooltip({
  label,
  shortcut,
  side = 'bottom',
  disabled = false,
  children,
}: {
  label: ReactNode;
  shortcut?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  disabled?: boolean;
  children: ReactElement;
}) {
  return (
    <BaseTooltip.Root disabled={disabled}>
      <BaseTooltip.Trigger render={children} />
      <BaseTooltip.Portal>
        <BaseTooltip.Positioner side={side} sideOffset={6} className="z-[70]">
          <BaseTooltip.Popup
            className={cn(
              'flex origin-[var(--transform-origin)] items-center gap-2 rounded-md border border-[var(--line-strong)] bg-[var(--surface-elevated)] px-2 py-1 text-xs text-[var(--ink)] shadow-[var(--shadow-pop)]',
              'transition-[opacity,scale] duration-100 data-[starting-style]:scale-95 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0 data-[instant]:duration-0',
            )}
          >
            {label}
            {shortcut && <Kbd>{shortcut}</Kbd>}
          </BaseTooltip.Popup>
        </BaseTooltip.Positioner>
      </BaseTooltip.Portal>
    </BaseTooltip.Root>
  );
}
