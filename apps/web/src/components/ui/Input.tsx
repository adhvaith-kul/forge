import type { InputHTMLAttributes, Ref } from 'react';
import { cn, fieldBase } from './cn.ts';

export type InputProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'size'> & {
  /** `md` = h-8 (dense toolbars), `lg` = h-9 (forms and composers). */
  size?: 'md' | 'lg';
  mono?: boolean;
  ref?: Ref<HTMLInputElement>;
};

export function Input({ size = 'md', mono = false, className, ...props }: InputProps) {
  return (
    <input
      className={cn(fieldBase, size === 'lg' ? 'h-9 px-3 text-sm' : 'h-8 px-2.5 text-xs', mono && 'font-mono', className)}
      {...props}
    />
  );
}
