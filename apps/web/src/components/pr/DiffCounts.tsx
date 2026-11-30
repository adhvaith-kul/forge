import { cn } from '../ui/index.ts';

/** `+a −d` in mono. */
export function DiffCounts({ additions, deletions, className }: { additions: number; deletions: number; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-1.5 font-mono text-[12px] tabular-nums', className)}>
      <span className="text-[var(--approved)]">+{additions}</span>
      <span className="text-[var(--danger)]">−{deletions}</span>
    </span>
  );
}
