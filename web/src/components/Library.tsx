// The Library (/p/<id>/library): the project's reference material on one page — knowledge (approved, with proposed ones
// linked to the Inbox and rejected ones folded), every document with its versions, and uploaded sources.
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { attempt, openDocument, openLibrary, useStore, type LibraryTab } from '../store.ts';
import type { DocDetail, DocumentSummary } from '../types.ts';
import { STAGE_NAME } from '../routes.ts';
import { Button, EmptyState, FileIcon, PageHeader, Status, Twisty, RowButton } from '../ui/index.ts';
import { docKind } from '../fileIcons.ts';
import { KnowledgeTab } from './Knowledge.tsx';
import { SourcesTab } from './Sources.tsx';
import { age } from './Inbox.tsx';

const TAB_LABEL: Record<LibraryTab, string> = { knowledge: 'Knowledge', documents: 'Documents', sources: 'Sources' };
const KIND_LABEL: Record<string, string> = { spec: 'Spec', design: 'Design', tech: 'Technical design', other: 'Document' };

export function LibraryPage() {
  const tab = useStore(s => s.libraryTab);
  return (
    <main className="chat page-main" aria-label="Library">
      <PageHeader title="Library" views={{
        label: 'Library section', value: tab, onChange: openLibrary,
        options: (['knowledge', 'documents', 'sources'] as LibraryTab[]).map(t => ({ value: t, label: TAB_LABEL[t] })),
      }} />
      <div className="page-scroll">
        <div className="page library-page">
          <h1 className="page-h1">{TAB_LABEL[tab]}</h1>
          {tab === 'knowledge' ? <KnowledgeTab /> : tab === 'documents' ? <LibraryDocuments /> : <SourcesTab />}
        </div>
      </div>
    </main>
  );
}

/** Every document in the project, with its approval state; a row unfolds its versions. */
function LibraryDocuments() {
  const projectId = useStore(s => s.activeProjectId);
  const rooms = useStore(s => s.rooms);
  const tick = useStore(s => s.designTick);
  const [docs, setDocs] = useState<DocumentSummary[] | null>(null);
  useEffect(() => {
    if (!projectId) return;
    let live = true;
    void api.documents(projectId).then(r => { if (live) setDocs(r.documents); }).catch(() => { if (live) setDocs([]); });
    return () => { live = false; };
  }, [projectId, tick]);
  if (!docs) return <p className="hint">Loading…</p>;
  if (!docs.length) return <EmptyState inline title="No documents yet">Each stage's chat writes one: the spec, the design and the technical design.</EmptyState>;
  const stageOf = (groupId: string | null) => rooms?.find(r => r.group.id === groupId)?.stage;
  return (
    <ul className="lib-docs">
      {docs.map(d => <DocRow key={d.id} d={d} stage={stageOf(d.groupId)} />)}
    </ul>
  );
}

function DocRow({ d, stage }: { d: DocumentSummary; stage?: 'define' | 'design' | 'plan' }) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<DocDetail | null>(null);
  useEffect(() => {
    if (!open || detail) return;
    void attempt(async () => setDetail(await api.document(d.id)));
  }, [open, detail, d.id]);
  const draft = d.headVersionId !== d.approvedVersionId;
  return (
    <li className="lib-doc">
      <div className="lib-doc-line">
        <RowButton className="lib-doc-toggle" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          <Twisty open={open} />
          <FileIcon kind={docKind(d.kind)} />
          <span className="lib-doc-title">{d.title}</span>
          <span className="lib-doc-meta">{KIND_LABEL[d.kind] ?? d.kind}{stage ? ` · ${STAGE_NAME[stage]}` : ''}</span>
        </RowButton>
        <span className="lib-doc-state">
          {d.headNumber ? `v${d.headNumber}` : ''}{' '}
          {draft ? <Status kind="draft">{d.approvedNumber ? `v${d.approvedNumber} approved` : 'never approved'}</Status> : <Status kind="approved" dot>approved</Status>}
        </span>
        <span className="lib-doc-age hint">{age(d.updatedAt)}</span>
        <Button size="sm" onClick={() => void openDocument(d.id, d.groupId)}>Open</Button>
      </div>
      {open && (
        <ol className="lib-versions" aria-label={`Versions of ${d.title}`}>
          {!detail ? <li className="hint">Loading…</li> : detail.versions.slice().sort((a, b) => b.number - a.number).map(v => (
            <li key={v.id} className="lib-version">
              <span className="lib-version-n">v{v.number}</span>
              <span className="lib-version-note">{v.note || (v.parentId ? 'Edited' : 'Created')}</span>
              <span className="hint">{v.authorKind === 'owner' ? 'You' : 'Agent'} · {age(v.createdAt)}</span>
              {v.id === d.approvedVersionId && <Status kind="approved" dot>approved</Status>}
            </li>
          ))}
        </ol>
      )}
    </li>
  );
}
