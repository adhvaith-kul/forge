import type React from 'react';
// Right pane: durable documents (versioned, with proposals and diffs) and the project knowledge base.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api, download } from '../api.ts';
import { attempt, clearDocFocus, effectiveRightTab, inDesignDiscussion, loadDocs, openMessage, selectDoc, setRightTab, toast, toggleDocs, togglePanePinned, togglePaneWide, useStore } from '../store.ts';
import { BREAK, canPin, paneLayout } from '../layout.ts';
import { paneTopTab } from '../routes.ts';
import type { DocDetail, DocVersion, Participant, Proposal } from '../types.ts';
import { participantInk, timeLabel } from '../lib.ts';
import { Banner, Button, EmptyState, Icon, IconButton, Menu, MenuItem, MenuSeparator, Segmented, Select, Status, Tabs, SectionHeader, RowButton, LinkButton, ParticipantName, Twisty, useSidePane } from '../ui/index.ts';
import { Markdown } from './Markdown.tsx';
import { DiffView } from './DiffView.tsx';
import { ChangesView } from './Changes.tsx';
import { hunkLabel, undoHunk, type Hunk } from '../docDiff.ts';
import { KnowledgeTab } from './Knowledge.tsx';
import { SourcesTab } from './Sources.tsx';
import { ReviewTab } from './Review.tsx';
import { RoadmapTab } from './Roadmap.tsx';
import { MockupsTab } from './Mockups.tsx';
import { is } from '../shortcuts.ts';
import { docStatus } from '../docStatus.ts';

export function DocsPane() {
  const open = useStore(s => s.docsOpen);
  const tab = useStore(s => effectiveRightTab(s));
  const design = useStore(s => inDesignDiscussion(s));
  const wide = useStore(s => s.paneWide);
  const windowW = useStore(s => s.windowW);
  const pinned = useStore(s => s.panePinned);
  const pane = paneLayout(windowW, pinned);
  const toReview = useStore(s => s.review?.count ?? 0);
  const roadmapNew = useStore(s => s.roadmap?.unseen.length ?? 0);
  const project = useStore(s => s.paneProjectId);
  const processing = useStore(s => s.sources.filter(x => x.status === 'pending').length + s.repos.filter(r => r.status === 'cloning' || r.status === 'syncing').length);
  const ref = useRef<HTMLElement>(null);
  const floating = pane.mode !== 'docked';
  // As a drawer (or overlay) the pane behaves like every side pane: Esc closes it and returns focus to its toggle;
  // ⌥Enter toggles the wide mode.
  const close = useCallback(() => { toggleDocs(); requestAnimationFrame(() => document.querySelector<HTMLElement>('.pane-toggle')?.focus()); }, []);
  useSidePane({ open: open && floating, pane: ref, onClose: close, onReturnFocus: close, full: wide, onToggleFull: togglePaneWide });
  if (!open) return null;
  const top = paneTopTab(tab);
  // The pin exists between the drawer breakpoints (layout.ts); below the chat's minimum width it is refused, with the reason.
  const pinnable = windowW >= BREAK.drawer && windowW < BREAK.docked;
  return (
    <aside className="docs" aria-label="Documents and knowledge" ref={ref}>
      <header className="docs-head">
        <Tabs label="Side pane" value={top} onChange={t => setRightTab(t === 'library' ? (tab === 'sources' ? 'sources' : 'knowledge') : t)} items={[
          // Counts only where something waits for the owner (Review); a dot marks unseen changes.
          { id: 'review' as const, label: 'Review', count: toReview },
          // A narrow (pinned) pane shows the short label; the long one stays the tab's accessible name.
          { id: 'docs' as const, label: <><span className="lbl-long">Documents</span><span className="lbl-short" aria-hidden="true">Docs</span></> },
          // Design discussions (explicit group.stage) also show the designer's mockups here.
          ...(design ? [{ id: 'mockups' as const, label: 'Mockups' }] : []),
          { id: 'roadmap' as const, label: 'Roadmap', dot: roadmapNew > 0, dotLabel: `${roadmapNew} unseen change${roadmapNew === 1 ? '' : 's'}` },
          { id: 'library' as const, label: <>Library{processing > 0 && <span className="spinner" aria-label={`${processing} processing`} />}</> },
        ]} />
        {pinnable && (
          <IconButton icon="pane" pressed={pinned && !pane.pinRefused} onClick={togglePanePinned}
            label={pinned ? 'Unpin: open the pane over the chat' : 'Pin the pane beside the chat'}
            tip={canPin(windowW) ? (pinned ? 'Unpin: the pane opens over the chat' : 'Pin the pane beside the chat') : 'Too narrow to pin: the chat needs at least 560px beside it'} />
        )}
        <IconButton label={wide ? 'Narrow the pane' : 'Widen the pane'} icon="expand" className="pane-wide-btn" pressed={wide} onClick={togglePaneWide} />
        {/* Only as a drawer or overlay, where the header toggle can be covered. */}
        <IconButton label="Close pane" icon="close" className="pane-close" onClick={close} />
      </header>
      {!project
        ? <EmptyState>Open a group chat to see its documents and project knowledge.</EmptyState>
        : tab === 'review' ? <ReviewTab /> : tab === 'docs' ? <DocumentsTab /> : tab === 'mockups' ? <MockupsTab /> : tab === 'roadmap' ? <RoadmapTab />
          : <LibraryTab tab={tab === 'sources' ? 'sources' : 'knowledge'} />}
    </aside>
  );
}

/** Library: the project's reference material — approved knowledge and uploaded sources — behind one tab with a sub-switch. */
function LibraryTab({ tab }: { tab: 'knowledge' | 'sources' }) {
  return (
    <div className="library">
      <div className="library-switch">
        <Segmented label="Library" value={tab} onChange={v => setRightTab(v)}
          options={[{ value: 'knowledge' as const, label: 'Knowledge' }, { value: 'sources' as const, label: 'Sources' }]} />
      </div>
      {tab === 'knowledge' ? <KnowledgeTab /> : <SourcesTab />}
    </div>
  );
}

// ------------------------------------------------------------------ documents

function DocumentsTab() {
  const docs = useStore(s => s.docs);
  const selected = useStore(s => s.selectedDocId);
  const detail = useStore(s => s.docDetail);
  const projectId = useStore(s => s.paneProjectId);
  const groupId = useStore(s => s.paneGroupId);
  const discussionId = useStore(s => s.selectedDiscussionId);
  const focus = useStore(s => s.docFocus);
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

  const picker = (
    <Select label="Document" className="doc-select" value={selected} placeholder={docs.length ? 'Choose a document…' : 'No documents yet'} disabled={!docs.length}
      onChange={id => void attempt(() => selectDoc(id))}
      options={docs.map(d => ({
        value: d.id, label: d.title, text: d.title, secondary: docState(d.headNumber, d.approvedNumber),
        group: d.discussionId && d.discussionId === discussionId ? 'This discussion' : 'Other documents in the project',
      }))} />
  );
  const newDocument = () => setCreating(true);

  return (
    <div className="docs-body">
      {creating && (
        <form className="inline-form" onSubmit={e => { e.preventDefault(); void create(); }}>
          <input className="control" autoFocus value={title} onChange={e => setTitle(e.target.value)} placeholder="Document title, e.g. Assessment engine spec" aria-label="New document title"
            onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); setCreating(false); } }} />
          <Button variant="primary" size="sm" type="submit" disabled={!title.trim()}>Create</Button>
          <Button size="sm" onClick={() => setCreating(false)}>Cancel</Button>
        </form>
      )}
      {!docs.length && !creating && (
        <EmptyState icon="doc" title="No documents yet" action={<Button size="sm" onClick={newDocument}>New document</Button>}>
          Each discussion has one living document. When a participant drafts a spec or plan it appears here, and you approve the versions you're happy with.
        </EmptyState>
      )}
      {docs.length > 0 && !(detail && detail.document.id === selected) && <div className="doc-line">{picker}</div>}
      {detail && detail.document.id === selected && (focus && focus.artifactId === selected
        ? <FocusedVersion key={`${focus.fromVersionId ?? ''}:${focus.versionId}`} detail={detail} versionId={focus.versionId} fromVersionId={focus.fromVersionId} />
        : <DocumentView key={detail.document.id} detail={detail} picker={picker} onNewDocument={newDocument} />)}
    </div>
  );
}

type DocMode = 'read' | 'edit' | 'history';

interface DocSection { key: string; title: string; body: string; isTldr: boolean }

function splitDocSections(markdown: string): { intro: string; sections: DocSection[] } {
  const lines = markdown.split('\n');
  const introLines: string[] = [];
  const sections: DocSection[] = [];
  let cur: { title: string; lines: string[] } | null = null;
  let fence = false;
  for (const line of lines) {
    if (/^```/.test(line.trim())) fence = !fence;
    const m = !fence ? /^##\s+(.+)$/.exec(line) : null;
    if (m) {
      if (cur) sections.push({ key: `${sections.length}:${cur.title}`, title: cur.title, body: cur.lines.join('\n').trim(), isTldr: /^tl;?dr\b/i.test(cur.title.trim()) });
      cur = { title: m[1].trim(), lines: [] };
    } else if (cur) {
      cur.lines.push(line);
    } else {
      introLines.push(line);
    }
  }
  if (cur) sections.push({ key: `${sections.length}:${cur.title}`, title: cur.title, body: cur.lines.join('\n').trim(), isTldr: /^tl;?dr\b/i.test(cur.title.trim()) });
  return { intro: introLines.join('\n').trim(), sections };
}

function DocSectionsView({ content }: { content: string }) {
  const { intro, sections } = useMemo(() => splitDocSections(content), [content]);
  const [openKeys, setOpenKeys] = useState<Set<string>>(() => {
    const init = new Set<string>();
    const tldr = sections.find(s => s.isTldr);
    if (tldr) init.add(tldr.key);
    else if (sections[0]) init.add(sections[0].key);
    return init;
  });
  useEffect(() => {
    setOpenKeys(prev => {
      const next = new Set<string>();
      for (const s of sections) if (s.isTldr || prev.has(s.key)) next.add(s.key);
      if (next.size === 0 && sections[0]) next.add(sections[0].key);
      return next;
    });
  }, [sections]);
  const allOpen = sections.every(s => openKeys.has(s.key));
  const toggleAll = () => setOpenKeys(allOpen ? new Set(sections.filter(s => s.isTldr).map(s => s.key)) : new Set(sections.map(s => s.key)));
  const toggleOne = (key: string) => setOpenKeys(prev => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });
  return (
    <div className="doc-sections">
      {intro && <Markdown text={intro} />}
      <div className="doc-sec-bar">
        <span className="hint">{sections.length} sections</span>
        <LinkButton size="sm" onClick={toggleAll}>{allOpen ? 'Collapse all' : 'Expand all'}</LinkButton>
      </div>
      {sections.map(s => {
        const open = openKeys.has(s.key);
        return (
          <section key={s.key} className={`doc-sec${s.isTldr ? ' is-tldr' : ''}`}>
            <button type="button" className="doc-sec-head" aria-expanded={open} onClick={() => toggleOne(s.key)}>
              <Twisty open={open} />
              <span className="doc-sec-title">{s.title}</span>
              {!open && <span className="hint doc-sec-preview">{s.body.split('\n').filter(Boolean).length} lines</span>}
            </button>
            {open && <div className="doc-sec-body">{s.body ? <Markdown text={s.body} /> : <p className="muted">Empty section.</p>}</div>}
          </section>
        );
      })}
    </div>
  );
}

/** Status in words; version numbers stay inside History. */
function docState(headNumber?: number | null, approvedNumber?: number | null) {
  if (!approvedNumber) return 'draft';
  return approvedNumber === headNumber ? 'approved' : 'unapproved changes';
}

function DocumentView({ detail, picker, onNewDocument }: { detail: DocDetail; picker: React.ReactNode; onNewDocument: () => void }) {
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

  const approve = () => void attempt(async () => { await api.approveVersion(doc.id, head.id); toast('Approved', 'info'); });
  // D4: show changes since the last approved version (default on whenever the draft is newer than the approval).
  const canCompare = !!approved && !headApproved && approved.content != null && head.content != null;
  const [showChanges, setShowChanges] = useState(true);
  const [sectioned, setSectioned] = useState(true);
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

  return (
    <div className="doc">
      {/* One line: the title (a document picker; Rename in ⋯ edits it in place), the status, Edit, Approve and ⋯. */}
      <div className="doc-line">
        {renaming ? <DocTitle id={doc.id} title={doc.title} onDone={() => setRenaming(false)} /> : picker}
        {status}
        <span className="spacer" />
        {mode !== 'history' && (
          <Button size="sm" pressed={mode === 'edit'} onClick={() => setMode(m => m === 'edit' ? 'read' : 'edit')}>
            {mode === 'edit' ? 'Done' : 'Edit'}</Button>
        )}
        {mode === 'history' && <LinkButton size="sm" className="back-link" onClick={() => setMode('read')}>Back to document</LinkButton>}
        {!headApproved && mode !== 'edit' && (
          <Button variant="primary" size="sm" onClick={approve} data-tip={`Approve version ${head.number}`}>Approve</Button>
        )}
        <Menu label="Document actions" placement="bottom-end" trigger={({ triggerProps }) => (
          <IconButton label="Document actions" icon="more" {...triggerProps} />
        )}>
          {() => <>
            <MenuItem onSelect={() => setRenaming(true)}>Rename…</MenuItem>
            <MenuItem onSelect={onNewDocument}>New document…</MenuItem>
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
      </div>
      {viewing === 'approved' && mode === 'read' && <p className="hint doc-note">Showing approved version {approved?.number}. <LinkButton size="sm" onClick={() => setViewing('head')}>Show latest draft</LinkButton></p>}
      {mode === 'read' && (viewing === 'approved' || !canCompare || !showChanges) && splitDocSections(shown.content ?? '').sections.length >= 2 && (
        <div className="doc-view-switch">
          {canCompare && viewing === 'head' && (
            <Segmented label="Document view" value={showChanges ? 'changes' : 'full'} onChange={v => setShowChanges(v === 'changes')} options={[
              { value: 'changes', label: `Changes since v${approved!.number}` }, { value: 'full', label: 'Full' },
            ]} />
          )}
          <Segmented label="Reading layout" value={sectioned ? 'sections' : 'continuous'} onChange={v => setSectioned(v === 'sections')} options={[
            { value: 'sections', label: 'Sections' }, { value: 'continuous', label: 'Continuous' },
          ]} />
        </div>
      )}
      {mode === 'read' && viewing === 'head' && canCompare && showChanges && (
        <div className="doc-view-switch">
          <Segmented label="Document view" value={showChanges ? 'changes' : 'full'} onChange={v => setShowChanges(v === 'changes')} options={[
            { value: 'changes', label: `Changes since v${approved!.number}` }, { value: 'full', label: 'Full' },
          ]} />
        </div>
      )}

      {pending.length > 0 && mode === 'read' && (
        <section className="proposals" aria-label="Proposed changes">
          <SectionHeader title="Proposed changes" count={pending.length} />
          {pending.map(p => <ProposalCard key={p.id} p={p} author={people.get(p.participantId ?? '')} />)}
        </section>
      )}

      {mode === 'read' && (
        <div className="doc-content doc-prose">
          {canCompare && showChanges && viewing === 'head'
            ? <ChangesView approved={approved!.content!} head={head.content!} onUndo={h => void undo(h)} busyHunk={undoing} />
            : shown.content?.trim()
              ? (sectioned && splitDocSections(shown.content).sections.length >= 2
                ? <DocSectionsView content={shown.content} />
                : <Markdown text={shown.content} />)
              : <p className="muted">This document is empty. Choose Edit to start writing.</p>}
        </div>
      )}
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
  const who = (v: DocVersion) => v.authorKind === 'owner' ? 'You' : groupView?.participants.find(p => p.id === v.participantId)?.name ?? 'A participant';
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
function DocTitle({ id, title, onDone }: { id: string; title: string; onDone: () => void }) {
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

function DocEditor({ detail, onDone }: { detail: DocDetail; onDone: () => void }) {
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

function ProposalCard({ p, author }: { p: Proposal; author?: Participant }) {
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
        <ParticipantName color={author?.color}>{author?.name ?? 'Participant'}</ParticipantName>
        <span className="hint">proposes a change to <strong>{p.sectionPath || 'the whole document'}</strong></span>
        {preview?.stale && <Status kind="draft">Out of date</Status>}
        {p.messageId && <LinkButton size="sm" onClick={() => void openMessage(p.messageId!)}>Show in chat</LinkButton>}
      </header>
      {p.rationale && <p className="proposal-why">{p.rationale}</p>}
      <Button variant="more" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Hide changes' : 'Show changes'}</Button>
      {open && (preview
        ? preview.stale
          ? <p className="hint">The section changed since this was proposed, so it can't be applied automatically. Ask the participant to re-propose against the latest version.</p>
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

function History({ detail, people }: { detail: DocDetail; people: Map<string, Participant> }) {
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
                <span>{v.authorKind === 'owner' ? 'You' : people.get(v.participantId ?? '')?.name ?? 'Participant'}</span>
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
              <Button size="sm" onClick={() => void attempt(async () => { await api.approveVersion(detail.document.id, pair.v.id); toast('Approved', 'info'); })}>Approve version</Button>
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
                <span>{people.get(p.participantId ?? '')?.name ?? 'Participant'}, {p.sectionPath || 'whole document'}</span>
                {p.rationale && <span className="hint">{p.rationale.slice(0, 120)}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
