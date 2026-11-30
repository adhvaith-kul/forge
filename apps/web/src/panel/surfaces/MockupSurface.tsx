import { mockupKey } from '../../shell/selection.ts';
import { MockupView } from '../../components/viewers/MockupView.tsx';
import type { PanelContext } from '../types.ts';

/** A mockup screen in the panel; "Open in Blueprint" goes full page. */
export default function MockupSurface({ mockupId, ctx }: { mockupId: string; ctx: PanelContext }) {
  const mockup = ctx.data.mockups.find((m) => m.id === mockupId);
  if (!mockup) return null;
  return (
    <MockupView mockup={mockup} variant="panel" onRefresh={ctx.onRefresh} onOpenFull={() => ctx.openInBlueprint(mockupKey(mockup.id))} />
  );
}
