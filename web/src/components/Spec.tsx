// Define's spec (docs/DESIGN.md → Define): the stage's output — the document with an outline of its
// headings, the sections changed since the approved version marked in both. Its controls are the output's one bar
// (ChatLayout's OutputBar): `Spec ▾ · ● Draft v4 · 3 changed ▾ · Review changes · [Approve v4] · ⋯` (G7). What else
// waits for the owner in Define is answered where it was asked (decision cards in the chat) and counted in the sidebar
// and the Inbox, not repeated over the spec. The conversation sits beside it (ChatLayout).
//
// Documents come only from the stage's lead agent (single writer): the owner edits and approves them but never creates
// one, so the empty state only says who writes the spec.
//
// Explicit sources only:
// - Which document: the room's document (groups.document_id, the server's record), listed first in the switcher; the
//   owner can open the room's other documents or make another one the room's document (⋯).
// - Which sections changed: the server's per-version section records (GET /documents/:id → changes), matched to the
//   document's headings by exact path (web/src/specSections.ts splits the text exactly as the server does).
// - "Review changes": the exact block diff against the approved version (web/src/docDiff.ts), with Undo per change.
// - A message's document chip scrolls the spec to the sections that reply changed (store.specFocus), in place.
import type React from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, download } from '../api.ts';
import {
  approveVersion, attempt, clearSpecFocus, openRoomView, selectDoc, setRoomDocument, setSectionNotesOpen, toast, useStore, showSpec,
} from '../store.ts';
import { reviewOutput } from '../chatLayouts.ts';
import type { DocDetail, Participant, SectionChanges } from '../types.ts';
import { AccountsLine, AgentList } from './RoomConversation.tsx';
import {
  Button, Card, EmptyState, IconButton, LinkButton, RowButton, Menu, MenuGroup, MenuItem, MenuSeparator, OutputBar, Select, Status, cx, useOutputBarWidth,
} from '../ui/index.ts';
import { Markdown } from './Markdown.tsx';
import { ChangesView } from './Changes.tsx';
import { DocEditor, DocTitle, History, ProposalCard } from './Documents.tsx';
import { hunkLabel, undoHunk, type Hunk } from '../docDiff.ts';
import { docStatus, reviewLabel } from '../docStatus.ts';
import { docBarFolded } from '../layout.ts';
import { sectionName } from '../specSections.ts';
import { ChangedSections, DocOutline, DocText, NotesButton, WithSectionNotes, copySectionLink, noteOn, scrollToSection, useOpenNoteCounts, useSectionFocus } from './DocSections.tsx';
import { scrollMotion } from '../theme.ts';


/** Define's output: the spec (or its empty state), its controls in the output's bar. */
export function SpecWorkspace() {
  const docs = useStore(s => s.docs);
  const selected = useStore(s => s.selectedDocId);
  const detail = useStore(s => s.docDetail);
  const roomDocId = useStore(s => s.roomDocId);
  const lead = useStore(s => { const r = openRoomView(s); return r?.participants.find(p => p.id === r.leadId) ?? null; });
  const groupView = useStore(s => s.groupView);
  const people = useMemo(() => new Map<string, Participant>((groupView?.participants ?? []).map(p => [p.id, p])), [groupView]);

  // The switcher: the room's document first, then the room's other documents and the project-wide ones (explicit order).
  const ordered = useMemo(() => [...docs].sort((a, b) => Number(b.id === roomDocId) - Number(a.id === roomDocId)), [docs, roomDocId]);
  const picker = (
    <Select size="sm" label="Document" className="doc-select" value={selected} placeholder={docs.length ? 'Choose a document…' : 'No documents yet'} disabled={!docs.length}
      onChange={id => void attempt(() => selectDoc(id))}
      options={ordered.map(d => ({
        value: d.id, label: d.title, text: d.title, secondary: d.approvedNumber === d.headNumber ? `approved v${d.headNumber}` : `draft v${d.headNumber}`,
        group: d.id === roomDocId ? 'This chat\'s document' : 'Other documents',
      }))} />
  );
  const shown = detail && detail.document.id === selected ? detail : null;

  return (
    <WithSectionNotes people={people}>
    <div className="spec-scroll">
      {!shown && <OutputBar>{docs.length ? picker : <span className="pane-title">Spec</span>}</OutputBar>}
      <div className="spec-page">
        {/* Documents come only from the stage's lead agent (single writer); the owner edits and approves them. */}
        {!docs.length && <EmptyState icon="doc" title="No spec yet">{lead ? `${lead.name}, the lead agent, writes it here.` : 'The lead agent writes it here.'}</EmptyState>}
        {docs.length > 0 && !shown && <p className="hint spec-loading">Loading…</p>}
        {shown && <SpecDocument key={shown.document.id} detail={shown} picker={picker} isRoomDoc={shown.document.id === roomDocId} />}
      </div>
    </div>
    </WithSectionNotes>
  );
}

type Mode = 'read' | 'review' | 'edit' | 'history';

function SpecDocument({ detail, picker, isRoomDoc }: { detail: DocDetail; picker: React.ReactNode; isRoomDoc: boolean }) {
  const groupView = useStore(s => s.groupView);
  const pid = useStore(s => s.activeProjectId);
  const focus = useStore(s => s.specFocus);
  const people = useMemo(() => new Map<string, Participant>((groupView?.participants ?? []).map(p => [p.id, p])), [groupView]);
  const [mode, setMode] = useState<Mode>('read');
  const [viewing, setViewing] = useState<'head' | 'approved'>('head');
  const [renaming, setRenaming] = useState(false);
  const [undoing, setUndoing] = useState<string | null>(null);
  const [approving, setApproving] = useState(false);
  const bodyRef = useRef<HTMLDivElement>(null);
  const { document: doc, head, approved } = detail;
  const headApproved = !!approved && approved.id === head.id;
  const shown = viewing === 'approved' && approved ? approved : head;
  const st = docStatus(head.number, approved?.number);
  const changes = !headApproved ? detail.changes ?? null : null;
  const pending = detail.proposals.filter(p => p.status === 'pending');
  const canReview = !!approved && !headApproved && approved.content != null && head.content != null;

  // Approve, then a toast with Undo for that one approval (A5).
  const approve = async () => {
    setApproving(true);
    const ok = await attempt(async () => { await approveVersion(doc.id, head.id, head.number); return true; });
    setApproving(false);
    if (ok) setMode('read');
  };
  const undo = async (h: Hunk) => {
    if (!approved?.content || head.content == null) return;
    setUndoing(h.id);
    try {
      await api.editDocument(doc.id, undoHunk(head.content, approved.content, h.id), head.id, `Undid change: ${hunkLabel(h)}`);
      toast('Change undone — saved as a new draft version', 'info');
    } catch (e) {
      toast(e instanceof ApiError && e.status === 409 ? 'The document changed — reloading the latest version.' : (e as Error).message);
    } finally {
      setUndoing(null);
      void selectDoc(doc.id).catch(() => {});
    }
  };
  const exportAs = (which: 'head' | 'approved') => void attempt(() => download(api.exportUrl(doc.id, which), `${doc.title}.md`));

  /** Scroll the spec to a section (exact path) and mark it briefly; false when the head has no such section. */
  const scrollTo = (paths: string[], flash = true) => scrollToSection(bodyRef.current, { paths }, flash);
  // A section link (…?doc=<id>#<anchor>): the latest version, scrolled to that section.
  useSectionFocus(doc.id, bodyRef, mode === 'read' && viewing === 'head');
  const noteCounts = useOpenNoteCounts(doc.id);
  const tools = { onLink: (slug: string) => copySectionLink('define', doc.id, slug), onNote: noteOn(doc.id), notes: noteCounts,
    onShowNotes: () => setSectionNotesOpen(true) };

  // A message's chip: the sections that reply changed (its record, else the versions' records), in the latest draft.
  useEffect(() => {
    if (!focus || focus.artifactId !== doc.id) return;
    const n = (id?: string) => detail.versions.find(v => v.id === id)?.number;
    const to = n(focus.versionId) ?? head.number;
    const from = n(focus.fromVersionId) ?? to;
    const paths = focus.sections ?? [...new Set(detail.versions.filter(v => v.number >= from && v.number <= to)
      .flatMap(v => (v.sections ?? []).filter(c => c.change !== 'removed').map(c => c.path)))];
    setMode('read');
    setViewing('head');
    clearSpecFocus();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (scrollTo(paths)) return;
      bodyRef.current?.closest('.spec-scroll')?.scrollTo({ top: 0, behavior: scrollMotion() });
      if (paths.length) toast(paths.length === 1 ? `“${sectionName(paths[0])}” is no longer in the latest version` : 'Those sections are no longer in the latest version', 'info');
    }));
  }, [focus, doc.id, detail.versions, head.number]);

  const deciding = !headApproved && mode !== 'edit' && mode !== 'history';
  // Under a 760px bar (layout.ts DOC_BAR_FOLD) Edit moves into ⋯ and "n changed" becomes Review's count.
  const folded = docBarFolded(useOutputBarWidth());
  const toggleEdit = () => setMode(mode === 'edit' ? 'read' : 'edit');
  return (
    <>
      {/* The output's one bar (G7), in every document's order (A4): the document (switcher), its state, the changed
          sections … Notes n, Review changes, Edit and the stage's one strong action, Approve vN; then ⋯ (ChatLayout adds
          Full view and Close). */}
      <OutputBar>
        {renaming ? <DocTitle id={doc.id} title={doc.title} onDone={() => setRenaming(false)} /> : picker}
        <Status kind={st.kind} dot={st.kind === 'draft'} tip={isRoomDoc ? st.tip : `${st.tip} · not this chat's document: its agents work on their own`}>{st.text}</Status>
        {!isRoomDoc && <span className="spec-other" data-tip="The agents in this chat work on its own document; this is another document of the project">Not this chat's</span>}
        {deciding && approved && !(folded && canReview) && <ChangedSections changes={changes} approvedNumber={approved.number} onPick={p => { setMode('read'); setViewing('head'); requestAnimationFrame(() => scrollTo([p])); }} />}
        <span className="spacer" />
        {mode === 'history' && <Button size="sm" onClick={() => setMode('read')}>Back to document</Button>}
        {mode !== 'history' && <NotesButton documentId={doc.id} />}
        {deciding && canReview && <Button size="sm" pressed={mode === 'review'} onClick={() => { setViewing('head'); if (mode !== 'review') reviewOutput(pid, 'define'); setMode(mode === 'review' ? 'read' : 'review'); }}
          data-tip={`Every change since version ${approved!.number}, with Undo per change`}>{folded ? reviewLabel(changes?.sections.length ?? 0) : 'Review changes'}</Button>}
        {mode !== 'history' && !folded && <Button size="sm" pressed={mode === 'edit'} onClick={toggleEdit}
          data-tip={mode === 'edit' ? 'Close the editor (unsaved text is kept until you leave)' : 'Write a new draft version yourself'}>{mode === 'edit' ? 'Done editing' : 'Edit'}</Button>}
        {deciding && <Button size="sm" variant="positive" loading={approving} onClick={() => void approve()}
          data-tip={approved ? `Approve version ${head.number}; changes are then tracked from it` : `Version ${head.number} has never been approved`}>Approve v{head.number}</Button>}
        <Menu label="Document actions" placement="bottom-end" trigger={({ triggerProps }) => <IconButton label="Document actions" icon="more" size="sm" {...triggerProps} />}>
          {() => <>
            {folded && mode !== 'history' && <><MenuItem onSelect={toggleEdit}>{mode === 'edit' ? 'Done editing' : 'Edit'}</MenuItem><MenuSeparator /></>}
            <MenuItem onSelect={() => setRenaming(true)}>Rename…</MenuItem>
            {!isRoomDoc && <MenuItem onSelect={() => void attempt(async () => { await setRoomDocument(doc.id); toast('This is now the chat\'s document', 'info'); })}
              description="Its agents edit it, and Define opens on it">Use as this chat's document</MenuItem>}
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
              <MenuItem onSelect={() => void attempt(async () => { await api.restoreVersion(doc.id, approved.id); toast('Restored the approved version as the latest draft', 'info'); })}>
                Restore approved version</MenuItem>
            </>}
          </>}
        </Menu>
      </OutputBar>

      {viewing === 'approved' && mode === 'read' && (
        <p className="hint spec-note">Showing approved version {approved?.number}. <LinkButton size="sm" onClick={() => setViewing('head')}>Show latest draft</LinkButton></p>
      )}
      {pending.length > 0 && mode === 'read' && (
        <section className="proposals" aria-label="Proposed changes">
          {pending.map(p => <ProposalCard key={p.id} p={p} author={people.get(p.participantId ?? '')} />)}
        </section>
      )}

      {mode === 'read' && (
        <div className="spec-body" ref={bodyRef}>
          <DocOutline content={shown.content ?? ''} changes={viewing === 'head' ? changes : null} onPick={p => scrollTo([p], false)}
            link={viewing === 'head' ? tools.onLink : undefined} />
          <DocText content={shown.content ?? ''} changes={viewing === 'head' ? changes : null} tools={viewing === 'head' ? tools : undefined} />
        </div>
      )}
      {mode === 'review' && canReview && (
        <div className="spec-review doc-content doc-prose">
          <ChangesView approved={approved!.content!} head={head.content!} onUndo={h => void undo(h)} busyHunk={undoing} />
        </div>
      )}
      {mode === 'edit' && <DocEditor detail={detail} onDone={() => setMode('read')} />}
      {mode === 'history' && <History detail={detail} people={people} />}
    </>
  );
}

/**
 * An empty chapter in Define (Slack's and Teams' channel intro): the stage's purpose, the spec's state when there is a
 * spec (from the room's document record), and the agents in this chat as rows (AgentList: mark, name, Lead tag, role,
 * model, how it replies).
 */
export function DefineWelcome() {
  const room = useStore(s => openRoomView(s));
  const d = useStore(s => s.discussionView?.discussion);
  const docs = useStore(s => s.docs);
  const roomDocId = useStore(s => s.roomDocId);
  const detail = useStore(s => s.docDetail);
  if (!room || !d) return null;
  const doc = docs.find(x => x.id === roomDocId);
  const head = doc?.headNumber ?? 0;
  const changed = detail?.document.id === doc?.id ? detail?.changes?.sections.length : undefined;
  const state = !doc ? null
    : doc.approvedNumber === head ? `${doc.title} · approved v${head}.`
    : !doc.approvedNumber ? `${doc.title} · draft v${head}, never approved.`
    : `${doc.title} · draft v${head}${changed ? `, ${changed} section${changed === 1 ? '' : 's'} changed` : ''} since approved v${doc.approvedNumber}.`;
  return (
    <Card as="div" className="welcome define-welcome" title="Define" headingAs="h3">
      <p>{room.purpose}</p>
      {state && <p className="define-welcome-spec"><span className="define-welcome-label">Spec</span><span>{state}</span>
        <LinkButton size="sm" onClick={() => showSpec()}>Show spec</LinkButton></p>}
      <AgentList people={room.participants.filter(p => p.active)} leadId={room.leadId} d={d} />
      <AccountsLine people={room.participants.filter(p => p.active)} />
    </Card>
  );
}
