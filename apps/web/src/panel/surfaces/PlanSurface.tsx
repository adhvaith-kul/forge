import { useState } from 'react';
import { api } from '../../api.ts';
import { ScopeContent, SpecContent, type PlanContentProps } from '../../components/views/StudioPlan.tsx';
import { ErrorNotice } from '../../components/views/common.tsx';
import { docSurface, mockupSurface } from '../panelState.ts';
import type { PanelContext } from '../types.ts';

/** Scope or Spec of an initiative. Editable through Studio's plan host; read-only everywhere else. */
export default function PlanSurface({ view, initiativeId, ctx }: { view: 'scope' | 'spec'; initiativeId: string; ctx: PanelContext }) {
  const [error, setError] = useState<string | null>(null);
  const studio = ctx.plan && ctx.plan.initiative.id === initiativeId ? ctx.plan : null;
  const initiative = studio?.initiative ?? ctx.data.initiatives.find((i) => i.id === initiativeId);
  if (!initiative) return null;

  async function resolveDecision(id: string, optionId: string): Promise<boolean> {
    try {
      await api.resolveInbox(id, { chosenOption: optionId });
      ctx.onRefresh();
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    }
  }

  const docIds = new Set(ctx.data.docs.filter((d) => d.initiativeId === initiative.id).map((d) => d.id));
  const props: PlanContentProps = {
    initiative,
    decisions:
      studio?.decisions ??
      ctx.data.inbox.filter((i) => i.entityType === 'initiative' && i.entityId === initiative.id),
    mockups: ctx.data.mockups.filter((m) => docIds.has(m.docId)),
    onPatchDraft: studio?.onPatchDraft,
    editsHere: studio !== null,
    onResolveDecision: studio?.onResolveDecision ?? resolveDecision,
    onAskWhy: studio?.onAskWhy,
    onOpenMockup: (m) => ctx.open(mockupSurface(m.id)),
    onOpenDoc: (docId) => ctx.open(docSurface(docId)),
  };

  return (
    <div data-panel-scroll className="min-h-0 flex-1 overflow-y-auto text-xs">
      <ErrorNotice className="m-4 mb-0" message={error} onDismiss={() => setError(null)} />
      {view === 'scope' ? <ScopeContent {...props} /> : <SpecContent {...props} />}
    </div>
  );
}
