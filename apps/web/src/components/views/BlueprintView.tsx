import { useSyncExternalStore } from 'react';
import { BookOpen, Plus, RefreshCw } from 'lucide-react';
import type { BlueprintDoc, MockupScreen, Project } from '#shared';
import { api } from '../../api.ts';
import { runSync, subscribeBlueprintOps, syncBlocked } from '../../shell/blueprintOps.ts';
import { docKey, mockupKey } from '../../shell/selection.ts';
import { PanelLayout, PanelToggle, SidePanel } from '../panel/SidePanel.tsx';
import type { PanelHost } from '../../panel/types.ts';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import { DocumentView } from '../viewers/DocumentView.tsx';
import { MockupView } from '../viewers/MockupView.tsx';
import { Badge, Button, EmptyState } from '../ui/index.ts';
import { ErrorNotice, useGuarded } from './common.tsx';

/** Approved files that wait for the repo (its directory is missing, or a file could not be written). */
function PendingFiles({ count, blocked, onRetry }: { count: number; blocked: boolean; onRetry: () => void }) {
  return (
    <span role="status" className="inline-flex items-center gap-1">
      <Badge tone="draft">
        {count} {count === 1 ? 'file' : 'files'} not yet written to the repo
      </Badge>
      <Button variant="ghost" size="sm" className="h-6 px-1.5" disabled={blocked} onClick={onRetry}>
        Retry
      </Button>
    </span>
  );
}

/** Blueprint: the selected document or mockup (the list is in the sidebar). */
export function BlueprintView({
  project,
  docs,
  mockups,
  pendingFiles,
  selectedId,
  panel,
  onNewDoc,
  onRefresh,
}: {
  project: Project;
  docs: BlueprintDoc[];
  mockups: MockupScreen[];
  pendingFiles: number;
  /** Resolved selection, namespaced `doc:<id>` / `mockup:<id>` (see `resolveSelection`). */
  selectedId: string | null;
  panel: PanelHost | null;
  onNewDoc: () => void;
  onRefresh: () => void;
}) {
  const { error, setError, run } = useGuarded();
  /** A document is saving or approving (here or in a panel), or a Sync is running. */
  const blocked = useSyncExternalStore(subscribeBlueprintOps, () => syncBlocked(project.id));

  const doc = docs.find((d) => docKey(d.id) === selectedId) ?? null;
  const mockup = mockups.find((m) => mockupKey(m.id) === selectedId) ?? null;

  const pending = pendingFiles > 0 && (
    <PendingFiles
      count={pendingFiles}
      blocked={blocked}
      onRetry={() => void run(() => runSync(project.id, () => api.writeBlueprintFiles(project.id)).finally(onRefresh))}
    />
  );

  return (
    <PanelLayout host={panel} panel={panel && <SidePanel key={panel.handle.subject.key} host={panel} project={project} onRefresh={onRefresh} />}>
      <ViewHeader
        breadcrumb={[project.name, doc?.title ?? mockup?.title ?? 'Blueprint']}
        status={pending}
        actions={
          <>
            <Button
              variant="ghost"
              size="sm"
              disabled={blocked}
              title="Sync from git repo"
              onClick={() =>
                void run(() =>
                  runSync(project.id, async () => {
                    await api.importRepoBlueprints(project.id);
                    onRefresh();
                  }),
                )
              }
            >
              <RefreshCw />
              <span className="hidden sm:inline">Sync</span>
            </Button>
            {panel && <PanelToggle host={panel} />}
          </>
        }
      />

      {/* The header has no room for it on a phone. */}
      {pending && <div className="flex shrink-0 border-b border-[var(--line)] px-4 py-1.5 sm:hidden">{pending}</div>}

      <section aria-label="Blueprint" className="flex min-h-0 min-w-0 flex-1 flex-col">
        <ErrorNotice className="m-4 mb-0" message={error} onDismiss={() => setError(null)} />
        {mockup ? (
          <MockupView key={mockup.id} mockup={mockup} variant="page" onRefresh={onRefresh} />
        ) : doc ? (
          <DocumentView key={doc.id} doc={doc} project={project} variant="page" onRefresh={onRefresh} />
        ) : (
          <EmptyState
            className="flex-1"
            icon={<BookOpen />}
            title="No Blueprint documents yet"
            action={
              <Button variant="primary" onClick={onNewDoc}>
                <Plus /> New Doc
              </Button>
            }
          >
            Start a spec, or sync existing docs from {project.settings.blueprintDir}/ in the repo.
          </EmptyState>
        )}
      </section>
    </PanelLayout>
  );
}
