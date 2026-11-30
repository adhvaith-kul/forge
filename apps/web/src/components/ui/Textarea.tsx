import type { Ref, TextareaHTMLAttributes } from 'react';
import { cn, fieldBase } from './cn.ts';

export type TextareaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
  mono?: boolean;
  ref?: Ref<HTMLTextAreaElement>;
};

export function Textarea({ mono = false, className, ...props }: TextareaProps) {
  return (
    <textarea
      className={cn(fieldBase, 'block resize-y px-2.5 py-2 text-xs leading-relaxed', mono && 'font-mono', className)}
      {...props}
    />
  );
}
