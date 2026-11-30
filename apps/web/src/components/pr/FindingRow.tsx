import type { ReviewVerdict } from '#shared';
import { Badge, cn, focusRing } from '../ui/index.ts';

type Finding = ReviewVerdict['findings'][number];

/** One review finding. With a file and line it links to that line in Code. */
export function FindingRow({ finding: f, onOpenLine }: { finding: Finding; onOpenLine: ((file: string, line: number) => void) | null }) {
  const { file, line } = f;
  const where = file === undefined ? null : `${file}${line === undefined ? '' : `:${line}`}`;
  return (
    <li className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-snug">
      <Badge tone={f.severity === 'blocker' ? 'danger' : f.severity === 'warning' ? 'draft' : 'neutral'} mono>
        {f.category}
      </Badge>
      <span className="min-w-0 text-[var(--ink)]">{f.message}</span>
      {where !== null &&
        (onOpenLine && file !== undefined && line !== undefined ? (
          <button type="button" onClick={() => onOpenLine(file, line)} className={cn('rounded font-mono text-[11px] text-[var(--info)] hover:underline', focusRing)}>
            {where}
          </button>
        ) : (
          <span className="font-mono text-[11px] text-[var(--ink-3)]">{where}</span>
        ))}
      {f.suggestion && <span className="basis-full text-[var(--ink-2)]">{f.suggestion}</span>}
    </li>
  );
}
