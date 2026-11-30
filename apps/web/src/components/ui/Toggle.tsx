import type { ReactNode } from 'react';
import { Toggle as BaseToggle } from '@base-ui/react/toggle';
import { cn, focusRing } from './cn.ts';

/** Pressable chip on Base UI (`@base-ui/react/toggle`), e.g. choosing which Studio roles to ask. */
export function ToggleChip({
  pressed,
  onPressedChange,
  children,
}: {
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
  children: ReactNode;
}) {
  return (
    <BaseToggle
      pressed={pressed}
      onPressedChange={(next) => onPressedChange(next)}
      className={cn(
        'inline-flex h-6 items-center rounded-full border px-2.5 text-[11px] font-medium transition-colors duration-150',
        'border-[var(--line-strong)] text-[var(--ink-3)] hover:text-[var(--ink)] hover:bg-[var(--surface-hover)]',
        'data-[pressed]:border-[var(--ink-3)] data-[pressed]:bg-[var(--sel-bg)] data-[pressed]:text-[var(--ink)]',
        focusRing,
      )}
    >
      {children}
    </BaseToggle>
  );
}
