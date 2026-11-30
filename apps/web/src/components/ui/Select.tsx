import { Select as BaseSelect } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import { cn, fieldBase } from './cn.ts';

export interface SelectOption<V extends string> {
  value: V;
  label: string;
  /** Muted text shown after the label inside the list only. */
  detail?: string;
  disabled?: boolean;
}

/**
 * Single-value select on Base UI (`@base-ui/react/select`): keyboard navigation, typeahead,
 * focus management and a portalled popup that drops below the trigger.
 */
export function Select<V extends string>({
  value,
  onValueChange,
  options,
  placeholder = 'Select…',
  mono = false,
  disabled = false,
  size = 'md',
  className,
  id,
  'aria-label': ariaLabel,
}: {
  value: V | null;
  onValueChange: (value: V) => void;
  options: Array<SelectOption<V>>;
  placeholder?: string;
  mono?: boolean;
  disabled?: boolean;
  /** `sm` is the 28px trigger used in dense rows. */
  size?: 'sm' | 'md';
  className?: string;
  id?: string;
  'aria-label'?: string;
}) {
  const items = options.map((o) => ({ value: o.value, label: o.label }));
  return (
    <BaseSelect.Root<V>
      items={items}
      value={value}
      disabled={disabled}
      onValueChange={(next) => {
        if (next !== null) onValueChange(next);
      }}
    >
      <BaseSelect.Trigger
        id={id}
        aria-label={ariaLabel}
        className={cn(
          fieldBase,
          'group inline-flex cursor-default select-none items-center justify-between gap-2 pl-2.5 pr-2 text-left text-xs data-[popup-open]:border-[var(--ink-3)]',
          size === 'sm' ? 'h-7' : 'h-8',
          mono && 'font-mono',
          className,
        )}
      >
        {/* Base UI takes an empty value for none; here it can be an option of its own ("Default"). */}
        <BaseSelect.Value className="min-w-0 truncate">
          {(shown: V | null) => items.find((i) => i.value === shown)?.label ?? <span className="text-[var(--ink-3)]">{placeholder}</span>}
        </BaseSelect.Value>
        <BaseSelect.Icon className="flex shrink-0 text-[var(--ink-3)] transition-transform duration-150 group-data-[popup-open]:rotate-180">
          <ChevronDown className="size-3.5" />
        </BaseSelect.Icon>
      </BaseSelect.Trigger>
      <BaseSelect.Portal>
        <BaseSelect.Positioner alignItemWithTrigger={false} sideOffset={4} className="z-[60] outline-none">
          <BaseSelect.Popup
            className={cn(
              'min-w-[var(--anchor-width)] max-w-[min(28rem,var(--available-width))] origin-[var(--transform-origin)] rounded-lg border border-[var(--line-strong)] bg-[var(--surface-elevated)] p-1 text-xs text-[var(--ink)] shadow-[var(--shadow-pop)] outline-none',
              'transition-[opacity,scale] duration-100 ease-out data-[starting-style]:scale-[0.97] data-[starting-style]:opacity-0 data-[ending-style]:scale-[0.97] data-[ending-style]:opacity-0',
            )}
          >
            <BaseSelect.List className="max-h-[min(20rem,var(--available-height))] overflow-y-auto scroll-py-1">
              {options.map((o) => (
                <BaseSelect.Item
                  key={o.value}
                  value={o.value}
                  disabled={o.disabled}
                  className={cn(
                    'grid min-h-7 cursor-default select-none grid-cols-[1rem_1fr] items-center gap-1.5 rounded-md py-1.5 pl-1.5 pr-2.5 outline-none',
                    'data-[highlighted]:bg-[var(--surface-hover)] data-[selected]:font-medium data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45',
                    mono && 'font-mono',
                  )}
                >
                  <BaseSelect.ItemIndicator className="col-start-1 flex text-[var(--accent)]">
                    <Check className="size-3.5" />
                  </BaseSelect.ItemIndicator>
                  <span className="col-start-2 flex min-w-0 items-baseline gap-2">
                    <BaseSelect.ItemText className="truncate">{o.label}</BaseSelect.ItemText>
                    {o.detail && <span className="shrink-0 text-[11px] font-normal text-[var(--ink-3)]">{o.detail}</span>}
                  </span>
                </BaseSelect.Item>
              ))}
            </BaseSelect.List>
          </BaseSelect.Popup>
        </BaseSelect.Positioner>
      </BaseSelect.Portal>
    </BaseSelect.Root>
  );
}
