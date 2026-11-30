import { useEffect, useState } from 'react';
import { Maximize2 } from 'lucide-react';
import type { MockupScreen } from '#shared';
import { api } from '../../api.ts';
import { Badge, Button, Tooltip, cn } from '../ui/index.ts';
import { ErrorNotice, useGuarded } from '../views/common.tsx';

type Frame = { state: 'loading' } | { state: 'ready'; url: string } | { state: 'error'; message: string };

/** One mockup screen in a sandboxed iframe (the only mockup iframe in the app). */
export function MockupView({
  mockup,
  variant,
  onRefresh,
  readOnly = false,
  onOpenFull,
}: {
  mockup: MockupScreen;
  variant: 'page' | 'panel';
  onRefresh: () => void;
  /** Shown elsewhere on screen with its actions. */
  readOnly?: boolean;
  onOpenFull?: () => void;
}) {
  const page = variant === 'page';
  const { busy, error, setError, run } = useGuarded();
  const [frame, setFrame] = useState<Frame>({ state: 'loading' });
  const [attempt, setAttempt] = useState(0);

  // Load the sandboxed frame URL; a new version of the mockup loads again.
  useEffect(() => {
    setFrame({ state: 'loading' });
    let live = true;
    api
      .getMockupFrame(mockup.id)
      .then((res) => live && setFrame({ state: 'ready', url: res.url }))
      .catch((e) => live && setFrame({ state: 'error', message: (e as Error).message }));
    return () => {
      live = false;
    };
  }, [mockup.id, mockup.version, attempt]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className={cn('flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--line)] py-3', page ? 'px-6' : 'px-4')}>
        <h1 className="min-w-0 flex-1 basis-[10rem] truncate text-[15px] font-semibold leading-snug">{mockup.title}</h1>
        <Badge tone={mockup.approved ? 'approved' : 'draft'} mono>
          v{mockup.version} {mockup.approved ? 'approved' : 'draft'}
        </Badge>
        {!mockup.approved && !readOnly && (
          <Button
            size="sm"
            variant="primary"
            disabled={busy}
            onClick={() =>
              void run(async () => {
                await api.approveMockup(mockup.id);
                onRefresh();
              })
            }
          >
            Approve
          </Button>
        )}
        {!page && onOpenFull && (
          <Tooltip label="Open in Blueprint">
            <Button variant="ghost" size="icon-sm" aria-label="Open in Blueprint" onClick={onOpenFull}>
              <Maximize2 />
            </Button>
          </Tooltip>
        )}
      </header>

      <div className={cn('flex min-h-0 flex-1 flex-col gap-3', page ? 'p-6' : 'p-3')}>
        <ErrorNotice message={error} onDismiss={() => setError(null)} />
        {frame.state === 'ready' ? (
          <iframe
            title={`Mockup: ${mockup.title}`}
            src={frame.url}
            sandbox="allow-scripts"
            className="min-h-0 w-full flex-1 rounded-lg border border-[var(--line)] bg-[var(--canvas)]"
          />
        ) : frame.state === 'error' ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-lg border border-[var(--line)] bg-[var(--canvas)] p-6 text-center">
            <ErrorNotice className="max-w-md text-left" message={frame.message} />
            <Button size="sm" onClick={() => setAttempt((n) => n + 1)}>
              Retry
            </Button>
          </div>
        ) : (
          <div
            role="status"
            className="flex flex-1 items-center justify-center rounded-lg border border-[var(--line)] bg-[var(--canvas)] text-xs text-[var(--ink-3)]"
          >
            Loading preview…
          </div>
        )}
      </div>
    </div>
  );
}
