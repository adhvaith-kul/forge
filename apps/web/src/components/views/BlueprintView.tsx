import { useState } from 'react';
import { BookOpen, Check, Eye, FileText, Monitor, Plus, RefreshCw } from 'lucide-react';
import type { BlueprintDoc, MockupScreen, Project } from '#shared';
import { api } from '../../api.ts';
import { ActorLabel } from '../BrandIcons.tsx';
import { DOC_KINDS, NewDocModal, NewMockupModal, VersionHistory } from '../BlueprintForms.tsx';
import { BackButton, Badge, Breadcrumb, Button, EmptyState, Textarea, cn } from '../ui/index.ts';
import { ErrorNotice, ListRow, Md, RailLabel, relativeTime, useGuarded, useNarrowDetail, useReveal, type Reveal } from './common.tsx';

export function BlueprintView({
  project,
  docs,
  mockups,
  onRefresh,
  listOpen = true,
  reveal,
}: {
  project: Project;
  docs: BlueprintDoc[];
  mockups: MockupScreen[];
  onRefresh: () => void;
  /** Whether the documents rail shows beside the editor at `lg`+ (⌘B). */
  listOpen?: boolean;
  /** Blueprint doc to open (Command Palette). */
  reveal?: Reveal | null;
}) {
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null);
  const [mockupUrl, setMockupUrl] = useState<string | null>(null);
  const [openMockup, setOpenMockup] = useState<MockupScreen | null>(null);
  const [editing, setEditing] = useState(false);
  const [contentDraft, setContentDraft] = useState('');
  const [newDocOpen, setNewDocOpen] = useState(false);
  const [newMockupOpen, setNewMockupOpen] = useState(false);
  const { busy, error, setError, run } = useGuarded();
  const narrow = useNarrowDetail(listOpen);
  useReveal(reveal, (id) => {
    setSelectedDocId(id);
    setEditing(false);
    closeMockup();
    narrow.open();
  });

  // Docs grouped by kind, in the explicit DOC_KINDS order.
  const groups = DOC_KINDS.map((k) => ({ kind: k, docs: docs.filter((d) => d.kind === k.id) })).filter((g) => g.docs.length > 0);
  const selectedDoc = docs.find((d) => d.id === selectedDocId) ?? groups[0]?.docs[0] ?? null;
  const needsApproval = selectedDoc !== null && selectedDoc.approvedVersion !== selectedDoc.version;

  function closeMockup() {
    setMockupUrl(null);
    setOpenMockup(null);
  }

  function showMockup(m: MockupScreen) {
    void run(async () => {
      const res = await api.getMockupFrame(m.id);
      setOpenMockup(m);
      setMockupUrl(res.url);
      setEditing(false);
      narrow.open();
    });
  }

  function saveEdit(approve: boolean) {
    if (!selectedDoc) return;
    void run(async () => {
      await api.saveBlueprintDoc(project.id, {
        kind: selectedDoc.kind,
        slug: selectedDoc.slug,
        title: selectedDoc.title,
        content: contentDraft,
        summary: approve ? 'Edited and approved in Blueprint' : 'Draft edit in Blueprint',
        approve,
      });
      setEditing(false);
      onRefresh();
    });
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-[var(--line)] px-4">
        <div className="flex min-w-0 items-center gap-2 text-[13px]">
          <Breadcrumb items={[project.name, 'Blueprint']} />
          <span className="hidden truncate font-mono text-[11px] text-[var(--ink-3)] md:inline">{project.settings.blueprintDir}/</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={busy}
            title="Sync from git repo"
            onClick={() =>
              void run(async () => {
                await api.importRepoBlueprints(project.id);
                onRefresh();
              })
            }
          >
            <RefreshCw />
            <span className="hidden sm:inline">Sync</span>
          </Button>
          <Button size="sm" onClick={() => setNewMockupOpen(true)}>
            <Eye />
            <span className="hidden sm:inline">New Mockup</span>
          </Button>
          <Button size="sm" variant="primary" onClick={() => setNewDocOpen(true)}>
            <Plus />
            New Doc
          </Button>
        </div>
      </div>

      <div
        className={cn(
          'flex min-h-0 flex-1 flex-col lg:grid',
          listOpen ? 'lg:grid-cols-[240px_minmax(0,1fr)]' : 'lg:grid-cols-[minmax(0,1fr)]',
        )}
      >
        <aside
          aria-label="Documents"
          className={cn('min-h-0 flex-1 flex-col overflow-y-auto border-[var(--line)] bg-[var(--sidebar)] p-2 lg:border-r', narrow.masterClass)}
        >
          {docs.length === 0 && mockups.length === 0 && (
            <div className="px-2.5 py-6 text-center text-xs text-[var(--ink-3)]">No documents yet.</div>
          )}
          {groups.map((g) => (
            <div key={g.kind.id} className="mb-2">
              <RailLabel>{g.kind.label}</RailLabel>
              {g.docs.map((d) => {
                const approved = d.approvedVersion === d.version;
                return (
                  <ListRow
                    key={d.id}
                    active={!mockupUrl && selectedDoc?.id === d.id}
                    onClick={() => {
                      setSelectedDocId(d.id);
                      setEditing(false);
                      closeMockup();
                      narrow.open();
                    }}
                  >
                    <div className="flex items-center gap-2">
                      <FileText className="size-3.5 shrink-0 text-[var(--cyan)]" />
                      <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--ink)]">{d.title}</span>
                      <span
                        className="shrink-0 font-mono text-[10.5px]"
                        style={{ color: approved ? 'var(--approved)' : 'var(--draft)' }}
                        title={approved ? 'Approved' : 'Draft changes awaiting approval'}
                      >
                        v{d.version}
                      </span>
                    </div>
                  </ListRow>
                );
              })}
            </div>
          ))}

          {mockups.length > 0 && (
            <div className="mb-2">
              <RailLabel>Mockups</RailLabel>
              {mockups.map((m) => (
                <ListRow key={m.id} active={openMockup?.id === m.id} onClick={() => showMockup(m)}>
                  <div className="flex items-center gap-2">
                    <Monitor className="size-3.5 shrink-0 text-[var(--merged)]" />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-[var(--ink)]">{m.title}</span>
                    <span className="shrink-0 font-mono text-[10.5px]" style={{ color: m.approved ? 'var(--approved)' : 'var(--draft)' }}>
                      v{m.version}
                    </span>
                  </div>
                </ListRow>
              ))}
            </div>
          )}
        </aside>

        <section aria-label="Document" className={cn('min-h-0 min-w-0 flex-1 flex-col', narrow.detailClass)}>
          <ErrorNotice className="m-4 mb-0" message={error} onDismiss={() => setError(null)} />
          {mockupUrl ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--line)] px-6 py-3">
                <div className="min-w-0">
                  <BackButton onClick={narrow.back} label="Documents" />
                  <div className="flex items-center gap-2">
                    <h1 className="text-[15px] font-semibold">{openMockup?.title ?? 'Mockup'}</h1>
                    {openMockup && (
                      <Badge tone={openMockup.approved ? 'approved' : 'draft'} mono>
                        v{openMockup.version} {openMockup.approved ? 'approved' : 'draft'}
                      </Badge>
                    )}
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--ink-3)]">Sandboxed preview · strict zero-network CSP</div>
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="ghost" size="sm" onClick={closeMockup}>
                    Close
                  </Button>
                  {openMockup && !openMockup.approved && (
                    <Button
                      variant="positive"
                      size="sm"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const res = await api.approveMockup(openMockup.id);
                          setOpenMockup(res.mockup);
                          onRefresh();
                        })
                      }
                    >
                      <Check /> Approve Screen
                    </Button>
                  )}
                </div>
              </div>
              <div className="min-h-0 flex-1 bg-[var(--sidebar)] p-4">
                <iframe
                  title="Mockup preview"
                  src={mockupUrl}
                  sandbox="allow-scripts"
                  className="h-full min-h-[480px] w-full rounded-lg border border-[var(--line)] bg-[var(--canvas)]"
                />
              </div>
            </div>
          ) : selectedDoc ? (
            <div className="min-h-0 flex-1 overflow-y-auto">
              <article className="mx-auto w-full max-w-[780px] px-6 py-6">
                <BackButton onClick={narrow.back} label="Documents" />
                <div className="flex flex-wrap items-start justify-between gap-3 border-b border-[var(--line)] pb-5">
                  <div className="min-w-0 space-y-1.5">
                    <h1 className="text-[19px] font-semibold leading-snug tracking-tight">{selectedDoc.title}</h1>
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--ink-3)]">
                      <span className="font-mono">{selectedDoc.repoFilePath ?? `${selectedDoc.kind}/${selectedDoc.slug}.md`}</span>
                      <span aria-hidden>·</span>
                      <ActorLabel raw={selectedDoc.updatedBy} roles={project.settings.roles} iconClassName="size-3" />
                      <span aria-hidden>·</span>
                      <span>{relativeTime(selectedDoc.updatedAt)}</span>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge mono tone={needsApproval ? 'draft' : 'approved'}>
                      {needsApproval
                        ? selectedDoc.approvedVersion
                          ? `v${selectedDoc.version} draft · v${selectedDoc.approvedVersion} approved`
                          : `v${selectedDoc.version} draft`
                        : `v${selectedDoc.version} approved`}
                    </Badge>
                    {!editing ? (
                      <>
                        <Button
                          size="sm"
                          onClick={() => {
                            setContentDraft(selectedDoc.content);
                            setEditing(true);
                          }}
                        >
                          Edit
                        </Button>
                        {needsApproval && (
                          <Button
                            size="sm"
                            variant="positive"
                            disabled={busy}
                            onClick={() =>
                              void run(async () => {
                                await api.approveBlueprintDoc(selectedDoc.id);
                                onRefresh();
                              })
                            }
                          >
                            <Check /> Approve v{selectedDoc.version}
                          </Button>
                        )}
                      </>
                    ) : (
                      <>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(false)}>
                          Cancel
                        </Button>
                        <Button size="sm" disabled={busy} onClick={() => saveEdit(false)}>
                          Save Draft
                        </Button>
                        <Button size="sm" variant="positive" disabled={busy} onClick={() => saveEdit(true)}>
                          <Check /> Save & Approve
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                <div className="py-6">
                  {editing ? (
                    <Textarea rows={22} mono value={contentDraft} onChange={(e) => setContentDraft(e.target.value)} aria-label="Document content" />
                  ) : (
                    <Md className="text-[14.5px] leading-[1.65] text-[var(--ink)]">{selectedDoc.content}</Md>
                  )}
                </div>

                <VersionHistory doc={selectedDoc} />
              </article>
            </div>
          ) : (
            <EmptyState
              className="flex-1"
              icon={<BookOpen />}
              title="No Blueprint documents yet"
              action={
                <Button variant="primary" onClick={() => setNewDocOpen(true)}>
                  <Plus /> New Doc
                </Button>
              }
            >
              Start a spec, or sync existing docs from {project.settings.blueprintDir}/ in the repo.
            </EmptyState>
          )}
        </section>
      </div>

      <NewDocModal
        open={newDocOpen}
        projectId={project.id}
        onClose={() => setNewDocOpen(false)}
        onCreated={(doc) => {
          setSelectedDocId(doc.id);
          setEditing(false);
          closeMockup();
          onRefresh();
        }}
      />
      <NewMockupModal
        open={newMockupOpen}
        projectId={project.id}
        docs={docs}
        defaultDocId={selectedDoc?.id ?? null}
        onClose={() => setNewMockupOpen(false)}
        onCreated={onRefresh}
      />
    </div>
  );
}
