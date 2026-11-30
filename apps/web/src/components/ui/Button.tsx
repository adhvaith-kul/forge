import type { ButtonHTMLAttributes, Ref } from 'react';
import { cn, focusRing } from './cn.ts';

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'positive' | 'danger';
export type ButtonSize = 'sm' | 'md' | 'icon' | 'icon-sm';

const VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-[var(--ink)] text-[var(--canvas)] font-semibold hover:bg-[color-mix(in_oklab,var(--ink),var(--canvas)_14%)]',
  secondary:
    'border border-[var(--line-strong)] bg-[var(--surface-elevated)] text-[var(--ink)] font-medium hover:bg-[color-mix(in_oklab,var(--surface-elevated),var(--ink)_6%)]',
  ghost: 'text-[var(--ink-2)] font-medium hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]',
  positive: 'bg-[var(--approved-solid)] text-[var(--on-approved)] font-semibold hover:bg-[color-mix(in_oklab,var(--approved-solid),white_8%)]',
  danger: 'bg-[var(--danger-bg)] text-[var(--danger)] font-semibold hover:bg-[color-mix(in_oklab,var(--danger-bg),var(--danger)_14%)]',
};

const SIZES: Record<ButtonSize, string> = {
  sm: 'h-7 px-2.5 text-xs gap-1.5',
  md: 'h-8 px-3 text-xs gap-1.5',
  icon: 'h-8 w-8 shrink-0',
  'icon-sm': 'h-7 w-7 shrink-0',
};

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  size?: ButtonSize;
  ref?: Ref<HTMLButtonElement>;
};

export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md', className?: string): string {
  return cn(
    'inline-flex select-none items-center justify-center whitespace-nowrap rounded-md leading-none transition-[background-color,border-color,color,opacity] duration-150 [&_svg]:size-3.5 [&_svg]:shrink-0 disabled:pointer-events-none disabled:opacity-45',
    focusRing,
    VARIANTS[variant],
    SIZES[size],
    className,
  );
}

export function Button({ variant = 'secondary', size = 'md', className, type = 'button', ...props }: ButtonProps) {
  return <button type={type} className={buttonClass(variant, size, className)} {...props} />;
}
