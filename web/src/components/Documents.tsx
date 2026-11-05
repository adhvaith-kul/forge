import type React from 'react';
// Documents: a room's durable documents (versioned, with proposals and diffs) — Define's Spec view, Design's Document
// view and Plan's Technical design tab show them.
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, download } from '../api.ts';
import { NOTE_KINDS, approveVersion, attempt, clearDocFocus, openMessage, openRoomView, selectDoc, setSectionNotesOpen, toast, useStore } from '../store.ts';
import { ChangedSections, DocText, NotesButton, copySectionLink, noteOn, scrollToSection, useOpenNoteCounts, useSectionFocus, type DocStage } from './DocSections.tsx';
import type { DocDetail, DocVersion, Participant, Proposal } from '../types.ts';
import { timeLabel } from '../lib.ts';
import {
  Banner, Button, EmptyState, FileIcon, IconButton, Menu, MenuItem, MenuSeparator, OutputBar, Segmented, Select, Status, SectionHeader, RowButton, LinkButton, ParticipantName,
  useInOutput, useOutputBarWidth,
} from '../ui/index.ts';
import { docKind } from '../fileIcons.ts';
import { Markdown } from './Markdown.tsx';
import { DiffView } from './DiffView.tsx';
import { ChangesView } from './Changes.tsx';
import { hunkLabel, undoHunk, type Hunk } from '../docDiff.ts';
import { is } from '../shortcuts.ts';
import { docStatus, reviewLabel } from '../docStatus.ts';
import { docBarFolded } from '../layout.ts';

// ------------------------------------------------------------------ documents

/** The open room's documents: the picker, the selected document and its versions. Define's Spec view shows it as its main surface. */
export function DocumentsTab({ showApprove = true, stage }: {
  /** false: the output's bar holds the stage's approve action (Design's "Approve design…"), so the document line has none. */
  showApprove?: boolean;
  /** The stage whose output this is: its sections get links (…/<stage>?doc=<id>#<anchor>) and, for a spec or technical design, notes. */
  stage?: DocStage;
} = {}) {
  const docs = useStore(s => s.docs);
  const selected = useStore(s => s.selectedDocId);
  const detail = useStore(s => s.docDetail);
  const discussionId = useStore(s => s.selectedDiscussionId);
  const focus = useStore(s => s.docFocus);
  const lead = useStore(s => { const r = openRoomView(s); return r?.participants.find(p => p.id === r.leadId) ?? null; });

  const picker = (
    <Select size="sm" label="Document" className="doc-select" value={selected} placeholder={docs.length ? 'Choose a document…' : 'No documents yet'} disabled={!docs.length}
      onChange={id => void attempt(() => selectDoc(id))}
      options={docs.map(d => ({
        value: d.id, label: d.title, text: d.title, secondary: docState(d.headNumber, d.approvedNumber), leading: <FileIcon kind={docKind(d.kind)} />,
        group: d.discussionId && d.discussionId === discussionId ? 'This chat' : 'Other documents in the project',
      }))} />
  );

  return (
    <div className="docs-body">
      {/* Documents come only from the stage's lead agent (single writer); the owner edits and approves them. */}
      {!docs.length && (
        <EmptyState icon="doc" title="No document yet">{lead ? `${lead.name}, the lead agent, writes this chat's document here.` : 'The lead agent writes this chat\'s document here.'}</EmptyState>
      )}
      {docs.length > 0 && !(detail && detail.document.id === selected) && <DocLine>{picker}</DocLine>}
      {detail && detail.document.id === selected && (focus && focus.artifactId === selected
        ? <FocusedVersion key={`${focus.fromVersionId ?? ''}:${focus.versionId}`} detail={detail} versionId={focus.versionId} fromVersionId={focus.fromVersionId} />
        : <DocumentView key={detail.document.id} detail={detail} picker={picker} showApprove={showApprove} stage={stage} />)}
    </div>
  );
}

/** The document's line: in the output's bar inside a stage's output (OutputBar), else a row of its own. */
function DocLine({ children }: { children: React.ReactNode }) {
  return useInOutput() ? <OutputBar><span className="doc-line-sep" aria-hidden="true" />{children}</OutputBar> : <div className="doc-line">{children}</div>;
}

type DocMode = 'read' | 'edit' | 'history';

/** Status in words; version numbers stay inside History. */
function docState(headNumber?: number | null, approvedNumber?: number | null) {
  if (!approvedNumber) return 'draft';
  return approvedNumber === headNumber ? 'approved' : 'unapproved changes';
}

function DocumentView({ detail, picker, showApprove = true, stage }: { detail: DocDetail; picker: React.ReactNode; showApprove?: boolean; stage?: DocStage }) {
  const groupView = useStore(s => s.groupView);
  const people = useMemo(() => new Map((groupView?.participants ?? []).map(p => [p.id, p])), [groupView]);
  const [mode, setMode] = useState<DocMode>('read');
  const [viewing, setViewing] = useState<'head' | 'approved'>('head');
  const { document: doc, head, approved } = detail;
  const pending = detail.proposals.filter(p => p.status === 'pending');
  const headApproved = !!approved && approved.id === head.id;
  const shown = viewing === 'approved' && approved ? approved : head;
  const st = docStatus(head.number, approved?.number);
  const status = <Status kind={st.kind} dot={st.kind === 'draft'} tip={st.tip}>{st.text}</Status>;
  const [renaming, setRenaming] = useState(false);

  // Approve, then a toast with Undo for that one approval (A5).
  const approve = () => void attempt(() => approveVersion(doc.id, head.id, head.number));
  // D4: show changes since the last approved version (default on whenever the draft is newer than the approval).
  const canCompare = !!approved && !headApproved && approved.content != null && head.content != null;
  const [showChanges, setShowChanges] = useState(true);
  const [undoing, setUndoing] = useState<string | null>(null);
  const undo = async (h: Hunk) => {
    if (!approved?.content || head.content == null) return;
    setUndoing(h.id);
    try {
      const content = undoHunk(head.content, approved.content, h.id);
      await api.editDocument(doc.id, content, head.id, `Undid change: ${hunkLabel(h)}`);
      toast('Change undone — saved as a new draft version', 'info');
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) toast('The document changed — reloading the latest version.');
      else toast((e as Error).message);
    } finally {
      setUndoing(null);
      void selectDoc(doc.id).catch(() => {});
    }
  };
  const exportAs = (which: 'head' | 'approved') => void attempt(() => download(api.exportUrl(doc.id, which), `${doc.title}.md`));
  const inOutput = useInOutput();
  // Sections: links in a stage's output; notes on the spec and the technical design (B4).
  const bodyRef = useRef<HTMLDivElement>(null);
  const takesNotes = !!stage && NOTE_KINDS.includes(doc.kind);
  const reviewing = canCompare && showChanges && viewing === 'head';
  useSectionFocus(doc.id, bodyRef, mode === 'read' && !reviewing);
  const noteCounts = useOpenNoteCounts(doc.id);
  const tools = stage && viewing === 'head' ? { onLink: (slug: string) => copySectionLink(stage, doc.id, slug),
    ...(takesNotes ? { onNote: noteOn(doc.id), notes: noteCounts, onShowNotes: () => setSectionNotesOpen(true) } : {}) } : undefined;
  const changes = !headApproved ? detail.changes ?? null : null;
  // Under a 760px output bar (layout.ts DOC_BAR_FOLD) Edit moves into ⋯ and "n changed" becomes Review's count.
  const folded = docBarFolded(useOutputBarWidth());
  const reviewShown = mode === 'read' && viewing === 'head' && canCompare;
  const toggleEdit = () => setMode(m => m === 'edit' ? 'read' : 'edit');

  return (
    <div className="doc">
      {/* One line in every document's order (A4): the title (a document picker; Rename in ⋯ edits it in place), the
          status, n changed … Notes n, Review changes, Edit, Approve vN and ⋯ — in the output's bar when the document is a
          stage's output (Design's Document, Plan's Technical design: G7), else its own row. */}
      <DocLine>
        {renaming ? <DocTitle id={doc.id} title={doc.title} onDone={() => setRenaming(false)} /> : picker}
        {status}
        {mode === 'read' && viewing === 'head' && approved && !headApproved && !(folded && reviewShown) && <ChangedSections changes={changes} approvedNumber={approved.number}
          onPick={p => { setShowChanges(false); requestAnimationFrame(() => scrollToSection(bodyRef.current, { paths: [p] })); }} />}
        <span className="spacer" />
        {mode === 'history' && <LinkButton size="sm" className="back-link" onClick={() => setMode('read')}>Back to document</LinkButton>}
        {takesNotes && mode !== 'history' && <NotesButton documentId={doc.id} />}
        {reviewShown && (
          <Button size="sm" pressed={showChanges} onClick={() => setShowChanges(v => !v)}
            data-tip={`Every change since version ${approved!.number}, with Undo per change`}>{folded ? reviewLabel(changes?.sections.length ?? 0) : 'Review changes'}</Button>
        )}
        {mode !== 'history' && !folded && (
          <Button size="sm" pressed={mode === 'edit'} onClick={toggleEdit}
            data-tip={mode === 'edit' ? 'Close the editor (unsaved text is kept until you leave)' : 'Write a new draft version yourself'}>
            {mode === 'edit' ? 'Done editing' : 'Edit'}</Button>
        )}
        {showApprove && !headApproved && mode !== 'edit' && (
          <Button variant="positive" size="sm" onClick={approve} data-tip={approved ? `Approve version ${head.number}; changes are then tracked from it` : `Version ${head.number} has never been approved`}>Approve v{head.number}</Button>
        )}
        <Menu label="Document actions" placement="bottom-end" trigger={({ triggerProps }) => (
          <IconButton label="Document actions" icon="more" size={inOutput ? 'sm' : undefined} {...triggerProps} />
        )}>
          {() => <>
            {folded && mode !== 'history' && <><MenuItem onSelect={toggleEdit}>{mode === 'edit' ? 'Done editing' : 'Edit'}</MenuItem><MenuSeparator /></>}
            <MenuItem onSelect={() => setRenaming(true)}>Rename…</MenuItem>
            <MenuSeparator />
            <MenuItem onSelect={() => setMode('history')}>Version history</MenuItem>
            {approved && !headApproved && (
              <MenuItem onSelect={() => { setMode('read'); setViewing(v => v === 'approved' ? 'head' : 'approved'); }}>
                {viewing === 'approved' ? 'Show latest draft' : `Show approved version ${approved.number}`}
              </MenuItem>
            )}
            <MenuSeparator />
            <MenuItem onSelect={() => exportAs('head')}>Export latest as Markdown</MenuItem>
            <MenuItem disabled={!approved} onSelect={() => exportAs('approved')}>Export approved as Markdown</MenuItem>
            {approved && !headApproved && <>
              <MenuSeparator />
              <MenuItem onSelect={() => void attempt(async () => {
                await api.restoreVersion(doc.id, approved.id); toast('Restored the approved version as the latest draft', 'info');
              })}>Restore approved version</MenuItem>
            </>}
          </>}
        </Menu>
      </DocLine>
      {viewing === 'approved' && mode === 'read' && <p className="hint doc-note">Showing approved version {approved?.number}. <LinkButton size="sm" onClick={() => setViewing('head')}>Show latest draft</LinkButton></p>}

      {pending.length > 0 && mode === 'read' && (
        <section className="proposals" aria-label="Proposed changes">
          <SectionHeader title="Proposed changes" count={pending.length} />
          {pending.map(p => <ProposalCard key={p.id} p={p} author={people.get(p.participantId ?? '')} />)}
        </section>
      )}

      {mode === 'read' && (reviewing
        ? <div className="doc-content doc-prose"><ChangesView approved={approved!.content!} head={head.content!} onUndo={h => void undo(h)} busyHunk={undoing} /></div>
        : <div ref={bodyRef}><DocText className="doc-sections" content={shown.content ?? ''} changes={viewing === 'head' ? changes : null} tools={tools} /></div>)}
      {mode === 'edit' && <DocEditor detail={detail} onDone={() => setMode('read')} />}
      {mode === 'history' && <History detail={detail} people={people} />}
    </div>
  );
}

/** The changes one version made (opened from a message's document chip). */
function FocusedVersion({ detail, versionId, fromVersionId }: { detail: DocDetail; versionId: string; fromVersionId?: string }) {
  const groupView = useStore(s => s.groupView);
  const [pair, setPair] = useState<{ v: DocVersion; parent: DocVersion | null; from: DocVersion | null } | null>(null);
  useEffect(() => {
    let live = true;
    void attempt(async () => {
      const v = await api.version(detail.document.id, versionId);
      // A merged range (one reply wrote several versions): diff from before the first to the last.
      const from = fromVersionId ? await api.version(detail.document.id, fromVersionId) : null;
      const base = from ?? v;
      const parent = base.parentId ? await api.version(detail.document.id, base.parentId) : null;
      if (live) setPair({ v, parent, from });
    });
    return () => { live = false; };
  }, [versionId, fromVersionId, detail.document.id]);
  const who = (v: DocVersion) => v.authorKind === 'owner' ? 'You' : groupView?.participants.find(p => p.id === v.participantId)?.name ?? 'An agent';
  return (
    <div className="doc">
      <div className="doc-head">
        <LinkButton size="sm" className="back-link" onClick={clearDocFocus}>Back to document</LinkButton>
        <h3 className="focus-title">{detail.document.title}</h3>
        {pair && (
          <p className="meta-line">
            <span>{pair.parent ? 'Changes' : 'Created'} by {who(pair.v)}</span><span>{timeLabel(pair.v.createdAt)}</span><span>{pair.from ? `Versions ${pair.from.number}–${pair.v.number}` : `Version ${pair.v.number}`}</span>
            {pair.v.id !== detail.head.id && <span>A newer version exists</span>}
          </p>
        )}
      </div>
      {!pair ? <p className="hint">Loading…</p>
        : <DiffView before={pair.parent?.content ?? ''} after={pair.v.content ?? ''} />}
    </div>
  );
}

/** Rename in place: Enter or leaving the field saves, Esc cancels. */
export function DocTitle({ id, title, onDone }: { id: string; title: string; onDone: () => void }) {
  const [t, setT] = useState(title);
  useEffect(() => setT(title), [title]);
  return (
    <input className="doc-title" value={t} aria-label="Document title" autoFocus onChange={e => setT(e.target.value)}
      onBlur={() => { if (t.trim() && t !== title) void attempt(() => api.renameDocument(id, t.trim())); onDone(); }}
      onKeyDown={e => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        if (e.key === 'Escape') { e.stopPropagation(); setT(title); onDone(); }
      }} />
  );
}

export function DocEditor({ detail, onDone }: { detail: DocDetail; onDone: () => void }) {
  const [text, setText] = useState(detail.head.content ?? '');
  const [note, setNote] = useState('');
  const [base] = useState(detail.head.id);
  const [busy, setBusy] = useState(false);
  const stale = detail.head.id !== base;
  const dirty = text !== (detail.head.content ?? '') || stale;
  const save = async () => {
    setBusy(true);
    try {
      await api.editDocument(detail.document.id, text, base, note || undefined);
      toast('Saved as a new draft version', 'info');
      onDone();
    } catch (e) {
      toast((e as { status?: number }).status === 409
        ? 'The document changed while you were editing. Your text is kept — review the latest version, then save again.'
        : (e as Error).message);
    } finally { setBusy(false); }
  };
  return (
    <div className="doc-editor">
      {stale && <Banner tone="warn">A newer version (version {detail.head.number}) arrived while you were editing. Copy your text, reload, and apply it again.</Banner>}
      <textarea className="md-source" value={text} onChange={e => setText(e.target.value)} spellCheck aria-label="Document Markdown source"
        onKeyDown={e => { if (is('docs.save', e)) { e.preventDefault(); if (dirty && !stale) void save(); } }} />
      <div className="row">
        <input className="control note-input" value={note} onChange={e => setNote(e.target.value)} placeholder="Change note (optional)" aria-label="Change note" />
        <Button size="sm" onClick={onDone}>Cancel</Button>
        <Button variant="primary" size="sm" disabled={!dirty || busy || stale} onClick={() => void save()}>Save draft</Button>
      </div>
      <p className="hint">Saving creates a new draft version; approving it is a separate step. Press ⌘S to save.</p>
    </div>
  );
}

export function ProposalCard({ p, author }: { p: Proposal; author?: Participant }) {
  const [preview, setPreview] = useState<{ base: string; result: string; stale: boolean } | null>(null);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [edited, setEdited] = useState(p.newText);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open || preview) return;
    void attempt(async () => setPreview(await api.previewProposal(p.id)));
  }, [open, preview, p.id]);
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    setBusy(true);
    const ok = await attempt(fn);
    setBusy(false);
    if (ok !== undefined) toast(msg, 'info');
  };
  return (
    <article className="proposal">
      <header>
        <ParticipantName color={author?.color}>{author?.name ?? 'Agent'}</ParticipantName>
        <span className="hint">proposes a change to <strong>{p.sectionPath || 'the whole document'}</strong></span>
        {preview?.stale && <Status kind="draft">Out of date</Status>}
        {p.messageId && <LinkButton size="sm" onClick={() => void openMessage(p.messageId!)}>Show in chat</LinkButton>}
      </header>
      {p.rationale && <p className="proposal-why">{p.rationale}</p>}
      <Button variant="more" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Hide changes' : 'Show changes'}</Button>
      {open && (preview
        ? preview.stale
          ? <p className="hint">The section changed since this was proposed, so it can't be applied automatically. Ask the agent to propose it again against the latest version.</p>
          : <DiffView before={preview.base} after={preview.result} />
        : <p className="hint">Loading…</p>)}
      {editing && (
        <textarea className="md-source small" value={edited} onChange={e => setEdited(e.target.value)} aria-label="Edit proposed text" />
      )}
      <div className="row">
        <Button size="sm" onClick={() => void act(() => api.rejectProposal(p.id), 'Proposal rejected')} disabled={busy}>Reject</Button>
        <Button size="sm" onClick={() => setEditing(v => !v)} disabled={busy || preview?.stale}>{editing ? 'Discard edits' : 'Edit first'}</Button>
        <span className="spacer" />
        <Button variant="primary" size="sm" disabled={busy || preview?.stale}
          onClick={() => void act(() => api.acceptProposal(p.id, editing ? edited : undefined), 'Accepted as a new draft version')}>Accept</Button>
      </div>
    </article>
  );
}

export function History({ detail, people }: { detail: DocDetail; people: Map<string, Participant> }) {
  const versions = [...detail.versions].sort((a, b) => b.number - a.number);
  const [sel, setSel] = useState<string>(versions[0]?.id ?? '');
  const [pair, setPair] = useState<{ v: DocVersion; parent: DocVersion | null } | null>(null);
  const [showDiff, setShowDiff] = useState(true);
  useEffect(() => {
    if (!sel) return;
    let live = true;
    void attempt(async () => {
      const v = await api.version(detail.document.id, sel);
      const parent = v.parentId ? await api.version(detail.document.id, v.parentId) : null;
      if (live) setPair({ v, parent });
    });
    return () => { live = false; };
  }, [sel, detail.document.id, detail.head.id]);
  const resolved = detail.proposals.filter(p => p.status !== 'pending');

  return (
    <div className="history">
      <ol className="version-list">
        {versions.map(v => (
          <li key={v.id}>
            <RowButton className="version" selected={sel === v.id} onClick={() => setSel(v.id)}>
              <span className="version-num">Version {v.number}</span>
              {v.status === 'approved' ? <Status kind="approved" dot>Approved</Status> : <Status kind="draft" dot>Draft</Status>}
              {v.id === detail.head.id && <Status kind="neutral">Latest</Status>}
              <span className="version-meta">
                <span>{v.authorKind === 'owner' ? 'You' : people.get(v.participantId ?? '')?.name ?? 'Agent'}</span>
                <span>{timeLabel(v.createdAt)}</span>
                {v.note && <span className="version-note">{v.note}</span>}
              </span>
            </RowButton>
          </li>
        ))}
      </ol>
      {pair && pair.v.id === sel && (
        <div className="version-detail">
          <div className="row">
            <strong>Version {pair.v.number}</strong>
            <Segmented label="Version view" value={showDiff ? 'diff' : 'full'} onChange={v => setShowDiff(v === 'diff')} options={[
              { value: 'diff', label: pair.parent ? `Changes since version ${pair.parent.number}` : 'Changes' }, { value: 'full', label: 'Full text' },
            ]} />
            <span className="spacer" />
            {pair.v.status !== 'approved' && (
              <Button size="sm" onClick={() => void attempt(() => approveVersion(detail.document.id, pair.v.id, pair.v.number))}>Approve version</Button>
            )}
            {pair.v.id !== detail.head.id && (
              <Button size="sm" data-tip="Create a new latest version with this content"
                onClick={() => void attempt(async () => { await api.restoreVersion(detail.document.id, pair.v.id); toast(`Restored v${pair.v.number} as a new version`, 'info'); })}>Restore</Button>
            )}
          </div>
          {showDiff
            ? <DiffView before={pair.parent?.content ?? ''} after={pair.v.content ?? ''} />
            : <div className="doc-content doc-prose"><Markdown text={pair.v.content ?? ''} /></div>}
        </div>
      )}
      {resolved.length > 0 && (
        <details className="resolved">
          <summary>{resolved.length} resolved proposal{resolved.length === 1 ? '' : 's'}</summary>
          <ul>
            {resolved.map(p => (
              <li key={p.id}>
                <Status kind={p.status === 'accepted' ? 'approved' : 'neutral'}>{p.status === 'accepted' ? 'Accepted' : p.status === 'rejected' ? 'Rejected' : 'Out of date'}</Status>
                <span>{people.get(p.participantId ?? '')?.name ?? 'Agent'}, {p.sectionPath || 'whole document'}</span>
                {p.rationale && <span className="hint">{p.rationale.slice(0, 120)}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
