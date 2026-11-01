// Define's spec (docs/DESIGN.md → Define): the stage's output — the document with an outline of its
// headings, the sections changed since the approved version marked in both. Its controls are the output's one bar
// (ChatLayout's OutputBar): `Spec ▾ · ● Draft v4 · 3 changed ▾ · Review changes · [Approve v4] · ⋯` (G7). What else
// waits for the owner in Define is answered where it was asked (decision cards in the chat) and counted in the sidebar
// and the Inbox, not repeated over the spec. The conversation sits beside it (ChatLayout).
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
  attempt, clearSpecFocus, loadDocs, openRoomView, prefillComposer, selectDoc, setRoomDocument, toast, useStore, showSpec,
} from '../store.ts';
import { reviewOutput } from '../chatLayouts.ts';
import type { DocDetail, Participant, SectionChanges } from '../types.ts';
import { modeLabel } from '../lib.ts';
import {
  Button, Card, EmptyState, IconButton, LinkButton, RowButton, Menu, MenuGroup, MenuItem, MenuSeparator, OutputBar, Select, Status, cx,
} from '../ui/index.ts';
import { Markdown } from './Markdown.tsx';
import { ChangesView } from './Changes.tsx';
import { DocEditor, DocTitle, History, ProposalCard } from './Documents.tsx';
import { StarterChips } from './Starters.tsx';
import { hunkLabel, undoHunk, type Hunk } from '../docDiff.ts';
import { docStatus } from '../docStatus.ts';
import { plainTitle, sectionName, specBlocks, specSections } from '../specSections.ts';
import { scrollMotion } from '../theme.ts';


/** Define's output: the spec (or its empty state), its controls in the output's bar. */
export function SpecWorkspace() {
  const docs = useStore(s => s.docs);
  const selected = useStore(s => s.selectedDocId);
  const detail = useStore(s => s.docDetail);
  const projectId = useStore(s => s.paneProjectId);
  const groupId = useStore(s => s.paneGroupId);
  const roomDocId = useStore(s => s.roomDocId);
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState('');

  const create = async () => {
    if (!projectId || !title.trim()) return;
    const res = await attempt(() => api.createDocument(projectId, { title: title.trim(), content: `# ${title.trim()}\n\n`, groupId }));
    if (!res) return;
    setCreating(false);
    setTitle('');
    await loadDocs();
    await selectDoc(res.artifact.id);
  };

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
    <div className="spec-scroll">
      {!shown && <OutputBar>{docs.length ? picker : <span className="pane-title">Spec</span>}</OutputBar>}
      <div className="spec-page">
        {creating && (
          <form className="inline-form spec-create" onSubmit={e => { e.preventDefault(); void create(); }}>
            <input className="control" autoFocus value={title} onChange={e => setTitle(e.target.value)} placeholder="Document title, e.g. Recipe planner spec" aria-label="New document title"
              onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setCreating(false); } }} />
            <Button variant="primary" size="sm" type="submit" disabled={!title.trim()}>Create</Button>
            <Button size="sm" onClick={() => setCreating(false)}>Cancel</Button>
          </form>
        )}
        {!docs.length && !creating && (
          <EmptyState icon="doc" title="No spec yet" action={<Button size="sm" onClick={() => setCreating(true)}>New document</Button>}>
            Describe the product in the chat; the PM drafts the spec here. You approve the versions you want to keep.
          </EmptyState>
        )}
        {docs.length > 0 && !shown && <p className="hint spec-loading">Loading…</p>}
        {shown && <SpecDocument key={shown.document.id} detail={shown} picker={picker} isRoomDoc={shown.document.id === roomDocId}
          onNewDocument={() => setCreating(true)} />}
      </div>
    </div>
  );
}

type Mode = 'read' | 'review' | 'edit' | 'history';

function SpecDocument({ detail, picker, isRoomDoc, onNewDocument }: { detail: DocDetail; picker: React.ReactNode; isRoomDoc: boolean; onNewDocument: () => void }) {
  const groupView = useStore(s => s.groupView);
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

  const approve = async () => {
    setApproving(true);
    const ok = await attempt(async () => { await api.approveVersion(doc.id, head.id); return true; });
    setApproving(false);
    if (ok) { toast(`Approved v${head.number}`, 'info'); setMode('read'); }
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
  const scrollTo = (paths: string[], flash = true) => {
    const root = bodyRef.current;
    if (!root) return false;
    const els = paths.map(p => root.querySelector<HTMLElement>(`[data-path="${CSS.escape(p)}"]`)).filter((e): e is HTMLElement => !!e);
    if (!els.length) return false;
    els[0].scrollIntoView({ behavior: scrollMotion(), block: 'start' });
    if (flash) for (const el of els) { el.classList.remove('is-flash'); void el.offsetWidth; el.classList.add('is-flash'); }
    return true;
  };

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
  return (
    <>
      {/* The output's one bar (G7): the document (switcher), its state, the changed sections, Review changes and the
          stage's one strong action, Approve vN; then ⋯ (ChatLayout adds Full view and Close). */}
      <OutputBar>
        {renaming ? <DocTitle id={doc.id} title={doc.title} onDone={() => setRenaming(false)} /> : picker}
        <Status kind={st.kind} dot={st.kind === 'draft'} tip={isRoomDoc ? st.tip : `${st.tip} · not this chat's document: its agents work on their own`}>{st.text}</Status>
        {!isRoomDoc && <span className="spec-other" data-tip="The agents in this chat work on its own document; this is another document of the project">Not this chat's</span>}
        {deciding && approved && <ChangedSections changes={changes} approvedNumber={approved.number} onPick={p => { setMode('read'); setViewing('head'); requestAnimationFrame(() => scrollTo([p])); }} />}
        <span className="spacer" />
        {mode === 'edit' && <Button size="sm" pressed onClick={() => setMode('read')} data-tip="Close the editor (unsaved text is kept until you leave)">Done editing</Button>}
        {mode === 'history' && <Button size="sm" onClick={() => setMode('read')}>Back to document</Button>}
        {deciding && canReview && <Button size="sm" pressed={mode === 'review'} onClick={() => { setViewing('head'); if (mode !== 'review') reviewOutput('define'); setMode(mode === 'review' ? 'read' : 'review'); }}
          data-tip={`Every change since version ${approved!.number}, with Undo per change`}>Review changes</Button>}
        {deciding && <Button size="sm" variant="positive" loading={approving} onClick={() => void approve()}
          data-tip={approved ? `Approve version ${head.number}; changes are then tracked from it` : `Version ${head.number} has never been approved`}>Approve v{head.number}</Button>}
        <Menu label="Document actions" placement="bottom-end" trigger={({ triggerProps }) => <IconButton label="Document actions" icon="more" size="sm" {...triggerProps} />}>
          {() => <>
            {mode !== 'edit' && <MenuItem onSelect={() => setMode('edit')} description="Write a new draft version yourself">Edit</MenuItem>}
            <MenuItem onSelect={() => setRenaming(true)}>Rename…</MenuItem>
            <MenuItem onSelect={onNewDocument}>New document…</MenuItem>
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
          <SpecOutline content={shown.content ?? ''} changes={viewing === 'head' ? changes : null} onPick={p => scrollTo([p], false)} />
          <SpecText content={shown.content ?? ''} changes={viewing === 'head' ? changes : null} />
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

/** "3 sections changed since v2 ▾": the recorded sections, each one scrolls the spec to it. */
function ChangedSections({ changes, approvedNumber, onPick }: { changes: SectionChanges | null; approvedNumber: number; onPick: (path: string) => void }) {
  const list = changes?.sections ?? [];
  if (!list.length) return <span className="spec-changed-text" data-tip={`Changed since version ${approvedNumber}`}>Changed</span>;
  const label = `${list.length} changed`;
  const gone = list.filter(s => !s.inHead);
  return (
    <Menu label="Changed sections" placement="bottom-start" width={320} trigger={({ triggerProps }) => (
      <Button size="sm" variant="more" {...triggerProps} className="spec-changed" aria-label={`${list.length} section${list.length === 1 ? '' : 's'} changed since version ${approvedNumber}`}
        data-tip={`Sections changed since version ${approvedNumber}`}>{label}</Button>
    )}>
      {() => <>
        <MenuGroup label={`Since version ${approvedNumber}`}>
          {list.filter(s => s.inHead).map(s => (
            <MenuItem key={s.path} onSelect={() => onPick(s.path)} secondary={versionsLabel(s.versions)}
              description={s.change === 'added' ? 'New section' : undefined}>{sectionName(s.path)}</MenuItem>
          ))}
        </MenuGroup>
        {gone.length > 0 && <MenuGroup label="No longer in the document">
          {gone.map(s => <MenuItem key={s.path} onSelect={() => {}} disabled secondary={versionsLabel(s.versions)}>{sectionName(s.path)}</MenuItem>)}
        </MenuGroup>}
      </>}
    </Menu>
  );
}

const versionsLabel = (v: number[]) => `v${v.join(', v')}`;

/** The headings of the shown version; a changed one is marked (exact path in the server's records). */
function SpecOutline({ content, changes, onPick }: { content: string; changes: SectionChanges | null; onPick: (path: string) => void }) {
  const secs = useMemo(() => specSections(content), [content]);
  const changed = useMemo(() => new Map((changes?.sections ?? []).map(s => [s.path, s])), [changes]);
  if (secs.length < 2) return <nav className="spec-outline is-empty" aria-label="Outline" />;
  const min = Math.min(...secs.map(s => s.level));
  return (
    <nav className="spec-outline" aria-label="Outline">
      <p className="spec-outline-label">Outline</p>
      <ul>
        {secs.map(s => {
          const c = changed.get(s.path);
          return (
            <li key={`${s.start}`}>
              <RowButton className={cx('spec-outline-row', `depth-${Math.min(3, s.level - min)}`, c && 'is-changed')} onClick={() => onPick(s.path)}
                aria-label={`${plainTitle(s.title)}${c ? `, ${c.change === 'added' ? 'added' : 'changed'} in ${versionsLabel(c.versions)}` : ''}`}
                data-tip={c ? `${c.change === 'added' ? 'Added' : 'Changed'} in ${versionsLabel(c.versions)}` : undefined}>
                <span className="spec-outline-text">{plainTitle(s.title)}</span>
                {c && <span className="spec-mark" aria-hidden="true" />}
              </RowButton>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** The document, one block per section (cut exactly at its headings); changed sections carry a rule and their versions. */
function SpecText({ content, changes }: { content: string; changes: SectionChanges | null }) {
  const blocks = useMemo(() => specBlocks(content), [content]);
  const changed = useMemo(() => new Map((changes?.sections ?? []).map(s => [s.path, s])), [changes]);
  if (!content.trim()) return <article className="spec-text doc-content doc-prose"><p className="muted">This document is empty. Choose Edit to start writing.</p></article>;
  return (
    <article className="spec-text doc-content doc-prose">
      {blocks.map((b, i) => {
        const c = changed.get(b.path);
        return (
          <section key={`${i}:${b.path}`} className={cx('spec-sec', c && 'is-changed')} data-path={b.path}>
            {c && <span className="spec-sec-tag">{c.change === 'added' ? 'Added' : 'Changed'} in {versionsLabel(c.versions)}</span>}
            <Markdown text={b.text} />
          </section>
        );
      })}
    </article>
  );
}

/**
 * An empty chapter in Define: the stage's purpose, the spec's state (from the room's document record) and starters.
 * Who is in the room and how replies work are in the participants menu and the To: bar.
 */
export function DefineWelcome() {
  const room = useStore(s => openRoomView(s));
  const d = useStore(s => s.discussionView?.discussion);
  const docs = useStore(s => s.docs);
  const roomDocId = useStore(s => s.roomDocId);
  const detail = useStore(s => s.docDetail);
  if (!room || !d) return null;
  const doc = docs.find(x => x.id === roomDocId);
  const lead = room.participants.find(p => p.id === room.leadId);
  const active = d.status !== 'ended';
  const head = doc?.headNumber ?? 0;
  const changed = detail?.document.id === doc?.id ? detail?.changes?.sections.length : undefined;
  const state = !doc ? `None yet. ${lead?.name ?? 'The lead agent'} drafts it once you describe the product.`
    : doc.approvedNumber === head ? `${doc.title} · approved v${head}.`
    : !doc.approvedNumber ? `${doc.title} · draft v${head}, never approved.`
    : `${doc.title} · draft v${head}${changed ? `, ${changed} section${changed === 1 ? '' : 's'} changed` : ''} since approved v${doc.approvedNumber}.`;
  const names = room.participants.filter(p => p.active).map(p => `${p.name}${p.id === room.leadId ? ' (lead)' : ''}`).join(', ');
  return (
    <Card as="div" className="welcome define-welcome" title="Define" headingAs="h3">
      <p>{room.purpose}</p>
      <p className="define-welcome-spec"><span className="define-welcome-label">Spec</span><span>{state}</span>
        {doc && <LinkButton size="sm" onClick={() => showSpec()}>Show spec</LinkButton>}</p>
      {active && <StarterChips stage="define" onPick={prefillComposer} />}
      <p className="hint">{names} · replies {modeLabel(d.mode, d.mode === 'settle' ? d.settleCeiling : d.autoLimit).toLowerCase()}</p>
    </Card>
  );
}
