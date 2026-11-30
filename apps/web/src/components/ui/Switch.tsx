import type { ReactNode } from 'react';
import { Switch as BaseSwitch } from '@base-ui/react/switch';
import { cn, focusRing } from './cn.ts';

/** Toggle on Base UI (`@base-ui/react/switch`). With `label`, the whole row is clickable. */
export function Switch({
  checked,
  onCheckedChange,
  label,
  hint,
  disabled = false,
  className,
  'aria-label': ariaLabel,
}: {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label?: ReactNode;
  hint?: ReactNode;
  disabled?: boolean;
  className?: string;
  'aria-label'?: string;
}) {
  const control = (
    <BaseSwitch.Root
      checked={checked}
      onCheckedChange={(next) => onCheckedChange(next)}
      disabled={disabled}
      aria-label={label === undefined ? ariaLabel : undefined}
      className={cn(
        'relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent p-0.5 transition-colors duration-150',
        'bg-[var(--line-strong)] data-[checked]:bg-[var(--accent)] data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50',
        focusRing,
      )}
    >
      <BaseSwitch.Thumb className="block size-4 rounded-full bg-[var(--canvas)] shadow-sm transition-transform duration-150 data-[checked]:translate-x-4" />
    </BaseSwitch.Root>
  );
  if (label === undefined) return <span className={className}>{control}</span>;
  return (
    <label className={cn('flex cursor-pointer items-start gap-2.5 text-xs', disabled && 'cursor-not-allowed', className)}>
      {control}
      <span className="min-w-0 pt-px">
        <span className="font-medium text-[var(--ink)]">{label}</span>
        {hint !== undefined && <span className="mt-0.5 block text-[11px] leading-snug text-[var(--ink-3)]">{hint}</span>}
      </span>
    </label>
  );
}
