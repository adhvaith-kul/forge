import { mockupKey } from '../../shell/selection.ts';
import { MockupView } from '../../components/viewers/MockupView.tsx';
import type { PanelContext } from '../types.ts';

/** A mockup screen in the panel; "Open in Blueprint" goes full page. Beside its own page it only shows. */
export default function MockupSurface({ mockupId, ctx }: { mockupId: string; ctx: PanelContext }) {
  const mockup = ctx.data.mockups.find((m) => m.id === mockupId);
  if (!mockup) return null;
  const inMain = ctx.mainSelection === mockupKey(mockup.id);
  return (
    <MockupView
      mockup={mockup}
      variant="panel"
      onRefresh={ctx.onRefresh}
      readOnly={inMain}
      onOpenFull={inMain ? undefined : () => ctx.openInBlueprint(mockupKey(mockup.id))}
    />
  );
}
