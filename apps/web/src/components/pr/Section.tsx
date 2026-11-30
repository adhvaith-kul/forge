// Adapted from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.): apps/web/src/components/pullRequest/PullRequestSummaryTab.tsx
import type { ReactNode, Ref } from 'react';
import { ChevronRight } from 'lucide-react';
import { useFold } from '../../pr/data.ts';
import { cn, focusRing } from '../ui/index.ts';

/** A Summary section whose header folds it away. */
export function Section({ pageKey, title, ref, children }: { pageKey: string; title: string; ref?: Ref<HTMLElement>; children: ReactNode }) {
  const [open, setOpen] = useFold(pageKey, sectionFold(title), true);
  return (
    <section ref={ref} aria-label={title} className="scroll-mt-2 border-b border-[var(--line)] pb-4 last:border-b-0">
      <h2>
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
          className={cn('flex w-full items-center gap-1.5 rounded py-3 text-left text-xs font-medium text-[var(--ink-3)] hover:text-[var(--ink)]', focusRing)}
        >
          {title}
          <ChevronRight aria-hidden className={cn('size-3.5 transition-transform duration-150 motion-reduce:transition-none', open && 'rotate-90')} />
        </button>
      </h2>
      {open && children}
    </section>
  );
}

/** The fold of a section, so a link to something in it can open it. */
export const sectionFold = (title: string) => `section:${title}`;
