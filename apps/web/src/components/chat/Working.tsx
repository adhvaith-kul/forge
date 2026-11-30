import { useEffect, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { formatDuration } from '../../shell/duration.ts';
import { cn } from '../ui/index.ts';

/** Spinner + "Working 12s", ticking from `since`; "Working" when the start is not known. */
export function Working({ since, className }: { since: string | null; className?: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return (
    <span className={cn('inline-flex items-center gap-1.5 tabular-nums', className)}>
      <LoaderCircle aria-hidden className="size-3 shrink-0 animate-spin motion-reduce:animate-none" />
      <span>Working{since !== null && ` ${formatDuration(now - Date.parse(since))}`}</span>
    </span>
  );
}
