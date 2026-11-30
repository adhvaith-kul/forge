// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/ui/popover.tsx
import type { ReactElement, ReactNode } from 'react';
import { Popover as BasePopover } from '@base-ui/react/popover';
import { cn } from './cn.ts';

/** Popover root on `@base-ui/react/popover`: click to open, Esc and outside click close, focus returns. */
export function Popover({
  open,
  onOpenChange,
  children,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <BasePopover.Root open={open} onOpenChange={onOpenChange ? (next) => onOpenChange(next) : undefined}>
      {children}
    </BasePopover.Root>
  );
}

/** The element that opens the popover. `render` is the trigger element (it must accept a ref). */
export function PopoverTrigger({ render, ...props }: { render: ReactElement; 'aria-label'?: string; disabled?: boolean }) {
  return <BasePopover.Trigger render={render} {...props} />;
}

export function PopoverPopup({
  children,
  className,
  side = 'bottom',
  align = 'center',
  sideOffset = 4,
}: {
  children: ReactNode;
  className?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
}) {
  return (
    <BasePopover.Portal>
      <BasePopover.Positioner side={side} align={align} sideOffset={sideOffset} className="z-[80] outline-none">
        <BasePopover.Popup
          // A layer of its own: global shortcuts wait until it is closed.
          data-modal
          className={cn(
            'max-h-[var(--available-height)] max-w-[calc(100vw-2rem)] origin-[var(--transform-origin)] overflow-y-auto rounded-lg border border-[var(--line-strong)] bg-[var(--surface-elevated)] p-3 text-[13px] text-[var(--ink)] shadow-[var(--shadow-pop)] outline-none',
            'transition-[opacity,scale] duration-100 ease-out data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0',
            className,
          )}
        >
          {children}
        </BasePopover.Popup>
      </BasePopover.Positioner>
    </BasePopover.Portal>
  );
}
