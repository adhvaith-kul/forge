import { ContextGrid } from '../../components/ContextGrid.tsx';
import type { PanelContext } from '../types.ts';

/** One agent session's context window, as the Context space shows it. */
export default function SessionSurface({ sessionId, ctx }: { sessionId: string; ctx: PanelContext }) {
  const snapshot = ctx.data.sessions.find((s) => s.sessionId === sessionId);
  if (!snapshot) return null;
  return (
    <ContextGrid
      snapshot={snapshot}
      onChange={ctx.onRefresh}
      renderHeader={(actions) => (
        <header className="flex shrink-0 flex-wrap items-center justify-end gap-1.5 border-b border-[var(--line)] px-4 py-2">{actions}</header>
      )}
    />
  );
}
