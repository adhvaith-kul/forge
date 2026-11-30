// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/ui/menu.tsx
import type { ReactElement, ReactNode } from 'react';
import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Check } from 'lucide-react';
import { cn } from './cn.ts';

/** Menu root: owns open state, keyboard navigation and typeahead (`@base-ui/react/menu`). */
export function Menu({
  open,
  onOpenChange,
  onClosed,
  children,
}: {
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  /** The menu has fully closed (after its exit transition). */
  onClosed?: () => void;
  children: ReactNode;
}) {
  return (
    <BaseMenu.Root
      open={open}
      onOpenChange={onOpenChange ? (next) => onOpenChange(next) : undefined}
      onOpenChangeComplete={onClosed ? (next) => !next && onClosed() : undefined}
    >
      {children}
    </BaseMenu.Root>
  );
}

/** The element that opens the menu. `render` is the trigger element (it must accept a ref). */
export function MenuTrigger({ render, ...props }: { render: ReactElement; 'aria-label'?: string; disabled?: boolean }) {
  return <BaseMenu.Trigger render={render} {...props} />;
}

export function MenuPopup({
  children,
  className,
  side = 'bottom',
  align = 'start',
  sideOffset = 4,
  anchor,
  finalFocus,
}: {
  children: ReactNode;
  className?: string;
  side?: 'top' | 'bottom' | 'left' | 'right';
  align?: 'start' | 'center' | 'end';
  sideOffset?: number;
  /** Element to position against when the menu has no trigger (a context menu). */
  anchor?: Element | null;
  /** Element focused when the menu closes (default: its trigger). */
  finalFocus?: () => HTMLElement | null;
}) {
  return (
    <BaseMenu.Portal>
      <BaseMenu.Positioner side={side} align={align} sideOffset={sideOffset} anchor={anchor} className="z-[80] outline-none">
        <BaseMenu.Popup
          finalFocus={finalFocus}
          className={cn(
            'min-w-[min(12rem,calc(100vw-2rem))] max-w-[calc(100vw-2rem)] origin-[var(--transform-origin)] rounded-lg border border-[var(--line-strong)] bg-[var(--surface-elevated)] text-[var(--ink)] shadow-[var(--shadow-pop)] outline-none',
            'transition-[opacity,scale] duration-100 ease-out data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0',
            className,
          )}
        >
          <div className="max-h-[var(--available-height)] overflow-y-auto p-1">{children}</div>
        </BaseMenu.Popup>
      </BaseMenu.Positioner>
    </BaseMenu.Portal>
  );
}

const itemClass =
  'flex h-8 w-full cursor-default select-none items-center gap-2 rounded-md px-2 text-[13px] outline-none data-[highlighted]:bg-[var(--surface-hover)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45 [&_svg]:size-4 [&_svg]:shrink-0';

/**
 * One menu row: optional 16px icon, label, optional shortcut text. `checked` draws a trailing check
 * for the "current" entry. A disabled danger item is grey like any disabled item.
 */
export function MenuItem({
  icon,
  label,
  detail,
  shortcut,
  checked,
  disabled,
  variant = 'default',
  onClick,
}: {
  icon?: ReactNode;
  label: ReactNode;
  /** Muted text after the label that tells similar rows apart. */
  detail?: string;
  shortcut?: string;
  checked?: boolean;
  disabled?: boolean;
  variant?: 'default' | 'danger';
  onClick?: () => void;
}) {
  const danger = variant === 'danger' && !disabled;
  return (
    <BaseMenu.Item
      disabled={disabled}
      onClick={onClick}
      aria-current={checked ? 'true' : undefined}
      className={cn(itemClass, danger ? 'text-[var(--danger)]' : 'text-[var(--ink)]')}
    >
      {icon && <span className={cn('flex', danger ? 'text-[var(--danger)]' : 'text-[var(--ink-3)]')}>{icon}</span>}
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {detail && <span className="shrink-0 pl-4 font-mono text-[11px] text-[var(--ink-3)]">{detail}</span>}
      {shortcut && <span className="shrink-0 pl-4 font-mono text-[11px] text-[var(--ink-3)]">{shortcut}</span>}
      {checked !== undefined && (
        <span className="flex w-4 shrink-0 justify-end text-[var(--ink)]">{checked && <Check aria-hidden />}</span>
      )}
    </BaseMenu.Item>
  );
}

export function MenuSeparator() {
  return <BaseMenu.Separator className="mx-1 my-1 h-px bg-[var(--line)]" />;
}

/** Non-interactive heading text at the top of a menu or group. */
export function MenuGroupLabel({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('px-2 py-1.5 text-[11px] text-[var(--ink-3)]', className)}>{children}</div>;
}
