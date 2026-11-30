import { docKey } from '../../shell/selection.ts';
import { DocumentView } from '../../components/viewers/DocumentView.tsx';
import type { PanelContext } from '../types.ts';

/**
 * A Blueprint document in the panel; "Open in Blueprint" goes full page. Beside its own page it only reads: one
 * editor per document on screen.
 */
export default function DocSurface({ docId, ctx }: { docId: string; ctx: PanelContext }) {
  const doc = ctx.data.docs.find((d) => d.id === docId);
  if (!doc) return null;
  const inMain = ctx.mainSelection === docKey(doc.id);
  return (
    <DocumentView
      doc={doc}
      project={ctx.project}
      variant="panel"
      onRefresh={ctx.onRefresh}
      readOnly={inMain}
      onOpenFull={inMain ? undefined : () => ctx.openInBlueprint(docKey(doc.id))}
    />
  );
}
