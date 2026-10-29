// Right pane: durable documents (versioned, with proposals and diffs) and the project knowledge base.
import { useEffect, useMemo, useState } from 'react';
import { ApiError, api, download } from '../api.ts';
import { attempt, clearDocFocus, loadDocs, openMessage, selectDoc, setRightTab, toast, toggleDocs, useStore } from '../store.ts';
import type { DocDetail, DocVersion, Participant, Proposal } from '../types.ts';
import { timeLabel } from '../lib.ts';
import { Icon, Popover } from './ui.tsx';
import { Markdown } from './Markdown.tsx';
import { DiffView } from './DiffView.tsx';
import { ChangesView } from './Changes.tsx';
import { hunkLabel, undoHunk, type Hunk } from '../docDiff.ts';
import { KnowledgeTab } from './Knowledge.tsx';
import { SourcesTab } from './Sources.tsx';
import { ReviewTab } from './Review.tsx';

export function DocsPane() {
  const open = useStore(s => s.docsOpen);
  const tab = useStore(s => s.rightTab);
  const toReview = useStore(s => s.review?.count ?? 0);
  const project = useStore(s => s.paneProjectId);
  const processing = useStore(s => s.sources.filter(x => x.status === 'pending').length + s.repos.filter(r => r.status === 'cloning' || r.status === 'syncing').length);
  if (!open) return null;
  return (
    <aside className="docs" aria-label="Documents and knowledge">
      <header className="docs-head">
        <div className="pane-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'review'} className={tab === 'review' ? 'on' : ''} onClick={() => setRightTab('review')}>
            Review{toReview > 0 && <span className="count">{toReview}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'docs'} className={tab === 'docs' ? 'on' : ''} onClick={() => setRightTab('docs')}>
            Documents
          </button>
          <button type="button" role="tab" aria-selected={tab === 'knowledge'} className={tab === 'knowledge' ? 'on' : ''} onClick={() => setRightTab('knowledge')}>
            Knowledge
          </button>
          <button type="button" role="tab" aria-selected={tab === 'sources'} className={tab === 'sources' ? 'on' : ''} onClick={() => setRightTab('sources')}>
            Sources{processing > 0 && <span className="spinner" aria-label={`${processing} processing`} />}
          </button>
        </div>
        {/* Only shown when the pane overlays the chat (narrow windows), where the header toggle is covered. */}
        <button type="button" className="icon-btn pane-close" onClick={toggleDocs} aria-label="Close pane" title="Close"><Icon name="close" /></button>
      </header>
      {!project
        ? <div className="docs-empty"><p className="muted small">Open a group chat to see its documents and project knowledge.</p></div>
        : tab === 'review' ? <ReviewTab /> : tab === 'docs' ? <DocumentsTab /> : tab === 'knowledge' ? <KnowledgeTab /> : <SourcesTab />}
    </aside>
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

  return (
    <div className="docs-body">
      <div className="doc-picker">
        <select value={selected ?? ''} onChange={e => void attempt(() => selectDoc(e.target.value || null))} aria-label="Document" disabled={!docs.length}>
          {!docs.length && <option value="">No documents yet</option>}
          {docs.map(d => (
            <option key={d.id} value={d.id}>
              {d.title}{d.discussionId && d.discussionId === discussionId ? ' (this discussion)' : ''} — {docState(d.headNumber, d.approvedNumber)}
            </option>
          ))}
        </select>
        <button type="button" className="btn small" onClick={() => setCreating(v => !v)}><Icon name="plus" size={12} /> New</button>
      </div>
      {creating && (
        <form className="inline-form" onSubmit={e => { e.preventDefault(); void create(); }}>
          <input autoFocus value={title} onChange={e => setTitle(e.target.value)} placeholder="Document title, e.g. Assessment engine spec" aria-label="New document title" />
          <button type="submit" className="btn primary small" disabled={!title.trim()}>Create</button>
        </form>
      )}
      {!docs.length && !creating && (
        <div className="docs-empty">
          <div className="docs-empty-icon" aria-hidden="true"><Icon name="doc" size={28} /></div>
          <p><strong>No documents yet</strong></p>
          <p className="muted small">Each discussion has one living document. When a participant drafts a spec or plan it appears here; you approve the versions you're happy with.</p>
        </div>
      )}
      {detail && detail.document.id === selected && (focus && focus.artifactId === selected
        ? <FocusedVersion key={focus.versionId} detail={detail} versionId={focus.versionId} />
        : <DocumentView key={detail.document.id} detail={detail} />)}
    </div>
  );
}

type DocMode = 'read' | 'edit' | 'history';

/** Status in words; version numbers stay inside History. */
function docState(headNumber?: number | null, approvedNumber?: number | null) {
  if (!approvedNumber) return 'draft';
  return approvedNumber === headNumber ? 'approved' : 'approved · newer draft';
}

function DocumentView({ detail }: { detail: DocDetail }) {
  const groupView = useStore(s => s.groupView);
  const people = useMemo(() => new Map((groupView?.participants ?? []).map(p => [p.id, p])), [groupView]);
  const [mode, setMode] = useState<DocMode>('read');
  const [viewing, setViewing] = useState<'head' | 'approved'>('head');
  const { document: doc, head, approved } = detail;
  const pending = detail.proposals.filter(p => p.status === 'pending');
  const headApproved = !!approved && approved.id === head.id;
  const shown = viewing === 'approved' && approved ? approved : head;
  const pill = !approved ? { cls: 'warn', text: 'Draft' } : headApproved ? { cls: 'ok', text: 'Approved' } : { cls: 'mixed', text: 'Approved · newer draft' };

  const approve = () => void attempt(async () => { await api.approveVersion(doc.id, head.id); toast('Approved', 'info'); });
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

  return (
    <div className="doc">
      <div className="doc-head">
        <DocTitle id={doc.id} title={doc.title} />
        <div className="doc-actions">
          <span className={`pill ${pill.cls}`}>{pill.text}</span>
          {viewing === 'approved' && <span className="muted small">showing the approved version</span>}
          <span className="spacer" />
          {mode !== 'history' && (
            <button type="button" className={`btn small${mode === 'edit' ? ' on' : ' ghost'}`} onClick={() => setMode(m => m === 'edit' ? 'read' : 'edit')}
              aria-pressed={mode === 'edit'}>{mode === 'edit' ? 'Done editing' : 'Edit'}</button>
          )}
          {mode === 'history' && <button type="button" className="btn small ghost" onClick={() => setMode('read')}>Back to document</button>}
          {!headApproved && mode !== 'edit' && (
            <button type="button" className="btn small primary" onClick={approve} title="Approve the latest version">Approve</button>
          )}
          <Popover trigger={({ open, toggle }) => (
            <button type="button" className="icon-btn" onClick={toggle} aria-haspopup="menu" aria-expanded={open} aria-label="Document actions" title="More">
              <Icon name="more" />
            </button>
          )}>
            {close => <>
              <button type="button" role="menuitem" onClick={() => { close(); setMode('history'); }}>History</button>
              {approved && !headApproved && (
                <button type="button" role="menuitem" onClick={() => { close(); setMode('read'); setViewing(v => v === 'approved' ? 'head' : 'approved'); }}>
                  {viewing === 'approved' ? 'Show latest draft' : 'Show approved version'}
                </button>
              )}
              <button type="button" role="menuitem" onClick={() => { close(); exportAs('head'); }}>Export latest (.md)</button>
              <button type="button" role="menuitem" disabled={!approved} onClick={() => { close(); exportAs('approved'); }}>Export approved (.md)</button>
              {approved && !headApproved && (
                <button type="button" role="menuitem" onClick={() => {
                  close();
                  void attempt(async () => { await api.restoreVersion(doc.id, approved.id); toast('Restored the approved version as the latest draft', 'info'); });
                }}>Restore approved version</button>
              )}
            </>}
          </Popover>
        </div>
      </div>

      {pending.length > 0 && mode === 'read' && (
        <section className="proposals" aria-label="Proposed changes">
          <h3>{pending.length} proposed change{pending.length === 1 ? '' : 's'}</h3>
          {pending.map(p => <ProposalCard key={p.id} p={p} author={people.get(p.participantId ?? '')} />)}
        </section>
      )}

      {mode === 'read' && viewing === 'head' && (canCompare ? (
        <div className="changes-toggle">
          <label className="check small">
            <input type="checkbox" checked={showChanges} onChange={() => setShowChanges(v => !v)} />
            <span>Changes since approved v{approved!.number}</span>
          </label>
        </div>
      ) : !approved && head.content?.trim() ? (
        <p className="muted small changes-note">Not approved yet — approve a version to track changes from it.</p>
      ) : null)}

      {mode === 'read' && (
        <div className={`doc-content${shown.status === 'approved' ? ' approved' : ' draft'}${canCompare && showChanges && viewing === 'head' ? ' comparing' : ''}`}>
          {canCompare && showChanges && viewing === 'head'
            ? <ChangesView approved={approved!.content!} head={head.content!} onUndo={h => void undo(h)} busyHunk={undoing} />
            : shown.content?.trim() ? <Markdown text={shown.content} /> : <p className="muted">This document is empty. Choose Edit to start writing.</p>}
        </div>
      )}
      {mode === 'edit' && <DocEditor detail={detail} onDone={() => setMode('read')} />}
      {mode === 'history' && <History detail={detail} people={people} />}
    </div>
  );
}

/** The changes one version made (opened from a message's document chip). */
function FocusedVersion({ detail, versionId }: { detail: DocDetail; versionId: string }) {
  const groupView = useStore(s => s.groupView);
  const [pair, setPair] = useState<{ v: DocVersion; parent: DocVersion | null } | null>(null);
  useEffect(() => {
    let live = true;
    void attempt(async () => {
      const v = await api.version(detail.document.id, versionId);
      const parent = v.parentId ? await api.version(detail.document.id, v.parentId) : null;
      if (live) setPair({ v, parent });
    });
    return () => { live = false; };
  }, [versionId, detail.document.id]);
  const who = (v: DocVersion) => v.authorKind === 'owner' ? 'You' : groupView?.participants.find(p => p.id === v.participantId)?.name ?? 'A participant';
  return (
    <div className="doc">
      <div className="doc-head">
        <button type="button" className="btn small ghost back-btn" onClick={clearDocFocus}><Icon name="chevron" size={12} /> Back to document</button>
        <h3 className="focus-title">{detail.document.title}</h3>
        {pair && (
          <p className="muted small">
            {pair.parent ? 'Changes' : 'Created'} by {who(pair.v)} · {timeLabel(pair.v.createdAt)} · v{pair.v.number}
            {pair.v.id !== detail.head.id && ' (a newer version exists)'}
          </p>
        )}
      </div>
      {!pair ? <p className="muted small">Loading…</p>
        : <DiffView before={pair.parent?.content ?? ''} after={pair.v.content ?? ''} />}
    </div>
  );
}

function DocTitle({ id, title }: { id: string; title: string }) {
  const [t, setT] = useState(title);
  useEffect(() => setT(title), [title]);
  return (
    <input className="doc-title" value={t} aria-label="Document title" onChange={e => setT(e.target.value)}
      onBlur={() => { if (t.trim() && t !== title) void attempt(() => api.renameDocument(id, t.trim())); else setT(title); }}
      onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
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
      {stale && <div className="banner small">A newer version (v{detail.head.number}) arrived while you were editing. Saving will be refused until you reload.</div>}
      <textarea className="md-source" value={text} onChange={e => setText(e.target.value)} spellCheck aria-label="Document Markdown source"
        onKeyDown={e => { if ((e.metaKey || e.ctrlKey) && e.key === 's') { e.preventDefault(); if (dirty && !stale) void save(); } }} />
      <div className="row">
        <input className="note-input" value={note} onChange={e => setNote(e.target.value)} placeholder="Change note (optional)" aria-label="Change note" />
        <button type="button" className="btn small ghost" onClick={onDone}>Cancel</button>
        <button type="button" className="btn small primary" disabled={!dirty || busy || stale} onClick={() => void save()}>Save draft</button>
      </div>
      <p className="muted small">Saving creates a new draft version. Approving it is a separate step. ⌘S saves.</p>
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
        <span className="proposal-author" style={author ? { color: author.color } : undefined}>{author?.name ?? 'Participant'}</span>
        <span className="muted small">proposes changes to</span>
        <span className="chip">{p.sectionPath || 'whole document'}</span>
        {preview?.stale && <span className="badge warn">stale</span>}
        {p.messageId && <button type="button" className="link-btn small" onClick={() => void openMessage(p.messageId!)}>context</button>}
      </header>
      {p.rationale && <p className="proposal-why">{p.rationale}</p>}
      <button type="button" className="link-btn small" onClick={() => setOpen(v => !v)}>{open ? 'Hide changes' : 'Show changes'}</button>
      {open && (preview
        ? preview.stale
          ? <p className="muted small">The section changed since this was proposed, so it can't be applied automatically. Ask the participant to re-propose against the latest version.</p>
          : <DiffView before={preview.base} after={preview.result} />
        : <p className="muted small">Loading…</p>)}
      {editing && (
        <textarea className="md-source small" value={edited} onChange={e => setEdited(e.target.value)} aria-label="Edit proposed text" />
      )}
      <div className="row">
        <button type="button" className="btn small ghost" onClick={() => void act(() => api.rejectProposal(p.id), 'Proposal rejected')} disabled={busy}>Reject</button>
        <button type="button" className="btn small ghost" onClick={() => setEditing(v => !v)} disabled={busy || preview?.stale}>{editing ? 'Discard edits' : 'Edit first'}</button>
        <span className="spacer" />
        <button type="button" className="btn small primary" disabled={busy || preview?.stale}
          onClick={() => void act(() => api.acceptProposal(p.id, editing ? edited : undefined), 'Accepted as a new draft version')}>Accept</button>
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
            <button type="button" className={`version${sel === v.id ? ' on' : ''}`} onClick={() => setSel(v.id)}>
              <span className="version-num">v{v.number}</span>
              <span className={`badge ${v.status === 'approved' ? 'ok' : 'warn'}`}>{v.status}</span>
              {v.id === detail.head.id && <span className="badge">latest</span>}
              <span className="version-meta">
                {v.authorKind === 'owner' ? 'You' : people.get(v.participantId ?? '')?.name ?? 'Participant'} · {timeLabel(v.createdAt)}
                {v.note && <span className="version-note">{v.note}</span>}
              </span>
            </button>
          </li>
        ))}
      </ol>
      {pair && pair.v.id === sel && (
        <div className="version-detail">
          <div className="row">
            <strong>v{pair.v.number}</strong>
            <div className="segmented small">
              <button type="button" className={showDiff ? 'on' : ''} onClick={() => setShowDiff(true)}>Changes{pair.parent ? ` vs v${pair.parent.number}` : ''}</button>
              <button type="button" className={!showDiff ? 'on' : ''} onClick={() => setShowDiff(false)}>Full text</button>
            </div>
            <span className="spacer" />
            {pair.v.status !== 'approved' && (
              <button type="button" className="btn small" onClick={() => void attempt(async () => { await api.approveVersion(detail.document.id, pair.v.id); toast(`Approved v${pair.v.number}`, 'info'); })}>Approve</button>
            )}
            {pair.v.id !== detail.head.id && (
              <button type="button" className="btn small" title="Create a new latest version with this content"
                onClick={() => void attempt(async () => { await api.restoreVersion(detail.document.id, pair.v.id); toast(`Restored v${pair.v.number} as a new version`, 'info'); })}>Restore</button>
            )}
          </div>
          {showDiff
            ? <DiffView before={pair.parent?.content ?? ''} after={pair.v.content ?? ''} />
            : <div className="doc-content"><Markdown text={pair.v.content ?? ''} /></div>}
        </div>
      )}
      {resolved.length > 0 && (
        <details className="resolved">
          <summary>{resolved.length} resolved proposal{resolved.length === 1 ? '' : 's'}</summary>
          <ul>
            {resolved.map(p => (
              <li key={p.id}><span className={`badge ${p.status === 'accepted' ? 'ok' : 'muted'}`}>{p.status}</span> {people.get(p.participantId ?? '')?.name ?? 'Participant'} · {p.sectionPath || 'whole document'}{p.rationale ? ` — ${p.rationale.slice(0, 120)}` : ''}</li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}
