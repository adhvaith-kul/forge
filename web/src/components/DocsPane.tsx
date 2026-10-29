// Right pane: durable documents (versioned, with proposals and diffs) and the project knowledge base.
import { useEffect, useMemo, useState } from 'react';
import { api, download } from '../api.ts';
import { attempt, loadDocs, openMessage, selectDoc, setRightTab, toast, toggleDocs, useStore } from '../store.ts';
import type { DocDetail, DocVersion, Participant, Proposal } from '../types.ts';
import { timeLabel } from '../lib.ts';
import { Icon } from './ui.tsx';
import { Markdown } from './Markdown.tsx';
import { DiffView } from './DiffView.tsx';
import { KnowledgeTab } from './Knowledge.tsx';
import { SourcesTab } from './Sources.tsx';

export function DocsPane({ onBriefing }: { onBriefing: () => void }) {
  const open = useStore(s => s.docsOpen);
  const tab = useStore(s => s.rightTab);
  const pendingKb = useStore(s => s.kb.filter(i => i.status === 'proposed').length);
  const pendingDocs = useStore(s => s.docs.reduce((n, d) => n + (d.pendingProposals ?? 0), 0));
  const project = useStore(s => s.paneProjectId);
  const processing = useStore(s => s.sources.filter(x => x.status === 'pending').length + s.repos.filter(r => r.status === 'cloning' || r.status === 'syncing').length);
  if (!open) return null;
  return (
    <aside className="docs" aria-label="Documents and knowledge">
      <header className="docs-head">
        <div className="pane-tabs" role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'docs'} className={tab === 'docs' ? 'on' : ''} onClick={() => setRightTab('docs')}>
            Documents{pendingDocs > 0 && <span className="count">{pendingDocs}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'knowledge'} className={tab === 'knowledge' ? 'on' : ''} onClick={() => setRightTab('knowledge')}>
            Knowledge{pendingKb > 0 && <span className="count">{pendingKb}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'sources'} className={tab === 'sources' ? 'on' : ''} onClick={() => setRightTab('sources')}>
            Sources{processing > 0 && <span className="spinner" aria-label={`${processing} processing`} />}
          </button>
        </div>
        <span className="spacer" />
        {project && <button type="button" className="icon-btn" onClick={onBriefing} title="What the models know at the start of a discussion" aria-label="Show briefing">
          <Icon name="brief" />
        </button>}
        <button type="button" className="icon-btn" onClick={toggleDocs} aria-label="Hide pane" title="Hide pane"><Icon name="close" /></button>
      </header>
      {!project
        ? <div className="docs-empty"><p className="muted small">Open a group chat to see its documents and project knowledge.</p></div>
        : tab === 'docs' ? <DocumentsTab /> : tab === 'knowledge' ? <KnowledgeTab /> : <SourcesTab />}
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
              {d.title} — v{d.headNumber ?? '?'}{d.approvedNumber ? ` (approved v${d.approvedNumber})` : ' (draft)'}{d.pendingProposals ? ` · ${d.pendingProposals} proposed` : ''}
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
          <p className="muted small">Create a spec here, or ask a participant to draft one — their changes arrive as proposals you review.</p>
        </div>
      )}
      {detail && detail.document.id === selected && <DocumentView key={detail.document.id} detail={detail} />}
    </div>
  );
}

type DocMode = 'read' | 'edit' | 'history';

function DocumentView({ detail }: { detail: DocDetail }) {
  const groupView = useStore(s => s.groupView);
  const people = useMemo(() => new Map((groupView?.participants ?? []).map(p => [p.id, p])), [groupView]);
  const [mode, setMode] = useState<DocMode>('read');
  const [viewing, setViewing] = useState<'head' | 'approved'>('head');
  const { document: doc, head, approved } = detail;
  const pending = detail.proposals.filter(p => p.status === 'pending');
  const draftAhead = !approved || approved.id !== head.id;
  const shown = viewing === 'approved' && approved ? approved : head;

  return (
    <div className="doc">
      <div className="doc-head">
        <DocTitle id={doc.id} title={doc.title} />
        <div className="doc-status">
          {head.status === 'approved'
            ? <span className="badge ok">v{head.number} approved</span>
            : <span className="badge warn">v{head.number} draft</span>}
          {approved && approved.id !== head.id && (
            <button type="button" className={`badge-btn${viewing === 'approved' ? ' on' : ''}`} onClick={() => setViewing(v => v === 'approved' ? 'head' : 'approved')}
              title="Toggle between the latest draft and the last approved version">
              {viewing === 'approved' ? `viewing approved v${approved.number}` : `approved: v${approved.number}`}
            </button>
          )}
          {!approved && <span className="muted small">never approved</span>}
        </div>
        <div className="doc-actions">
          <div className="segmented small">
            {(['read', 'edit', 'history'] as DocMode[]).map(m => (
              <button key={m} type="button" className={mode === m ? 'on' : ''} onClick={() => setMode(m)}>{m === 'read' ? 'Read' : m === 'edit' ? 'Edit' : 'History'}</button>
            ))}
          </div>
          <span className="spacer" />
          {draftAhead && head.status !== 'approved' && (
            <button type="button" className="btn small primary" title="Mark this version as approved by you"
              onClick={() => void attempt(async () => { await api.approveVersion(doc.id, head.id); toast(`Approved v${head.number}`, 'info'); })}>
              Approve v{head.number}
            </button>
          )}
          <ExportMenu id={doc.id} title={doc.title} hasApproved={!!approved} />
        </div>
      </div>

      {pending.length > 0 && mode === 'read' && (
        <section className="proposals" aria-label="Proposed changes">
          <h3>{pending.length} proposed change{pending.length === 1 ? '' : 's'}</h3>
          {pending.map(p => <ProposalCard key={p.id} p={p} author={people.get(p.participantId ?? '')} />)}
        </section>
      )}

      {mode === 'read' && (
        <div className={`doc-content${shown.status === 'approved' ? ' approved' : ' draft'}`}>
          {shown.content?.trim() ? <Markdown text={shown.content} /> : <p className="muted">This document is empty. Switch to Edit to start writing.</p>}
          <VersionFooter v={shown} people={people} />
        </div>
      )}
      {mode === 'edit' && <DocEditor detail={detail} onDone={() => setMode('read')} />}
      {mode === 'history' && <History detail={detail} people={people} />}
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

function VersionFooter({ v, people }: { v: DocVersion; people: Map<string, Participant> }) {
  const who = v.authorKind === 'owner' ? 'you' : people.get(v.participantId ?? '')?.name ?? 'a participant';
  return (
    <p className="doc-foot muted small">
      v{v.number} · {v.status} · by {who} · {timeLabel(v.createdAt)}{v.note ? ` · ${v.note}` : ''}
      {v.messageId && <> · <button type="button" className="link-btn small" onClick={() => void openMessage(v.messageId!)}>source message</button></>}
    </p>
  );
}

function ExportMenu({ id, title, hasApproved }: { id: string; title: string; hasApproved: boolean }) {
  const [open, setOpen] = useState(false);
  const get = (which: 'head' | 'approved') => {
    setOpen(false);
    void attempt(() => download(api.exportUrl(id, which), `${title}.md`));
  };
  return (
    <div className="menu-wrap">
      <button type="button" className="btn small ghost" onClick={() => setOpen(v => !v)} aria-haspopup="true" aria-expanded={open}>Export</button>
      {open && (
        <div className="menu" role="menu">
          <button type="button" role="menuitem" onClick={() => get('head')}>Latest version (.md)</button>
          <button type="button" role="menuitem" disabled={!hasApproved} onClick={() => get('approved')}>Approved version (.md)</button>
        </div>
      )}
    </div>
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
