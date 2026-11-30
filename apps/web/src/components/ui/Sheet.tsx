// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/ui/sheet.tsx
import type { ReactNode, RefObject } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { cn } from './cn.ts';

/**
 * Edge-anchored panel on Base UI Dialog: overlay, focus trap, scroll lock, Esc and overlay click close.
 * `label` names the dialog for assistive tech.
 */
export function Sheet({
  open,
  onOpenChange,
  side,
  label,
  finalFocus,
  className = 'w-[calc(100%-3rem)] max-w-md',
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  side: 'left' | 'right';
  label: string;
  /** Element that receives focus when the sheet closes (default: the element that opened it). */
  finalFocus?: RefObject<HTMLElement | null>;
  /** Width and other overrides. */
  className?: string;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-50 bg-black/55 transition-opacity duration-200 data-[starting-style]:opacity-0 data-[ending-style]:opacity-0" />
        <Dialog.Viewport className={cn('fixed inset-0 z-50 flex', side === 'left' ? 'justify-start' : 'justify-end')}>
          <Dialog.Popup
            aria-label={label}
            finalFocus={finalFocus}
            className={cn(
              'relative flex h-full min-h-0 flex-col bg-[var(--sidebar)] text-[var(--ink)] shadow-[var(--shadow-pop)] outline-none',
              'transition-[opacity,translate] duration-200 ease-in-out data-[starting-style]:opacity-0 data-[ending-style]:opacity-0',
              side === 'left'
                ? 'border-r border-[var(--line)] data-[starting-style]:-translate-x-8 data-[ending-style]:-translate-x-8'
                : 'border-l border-[var(--line)] data-[starting-style]:translate-x-8 data-[ending-style]:translate-x-8',
              className,
            )}
          >
            {children}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
