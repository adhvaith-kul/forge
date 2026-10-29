// Sources library (uploaded documents, extracted locally) and connected read-only repositories.
import { useEffect, useRef, useState } from 'react';
import { api, download, uploadSource, UPLOAD_EXTENSIONS } from '../api.ts';
import { attempt, loadRepos, loadSources, toast, useStore } from '../store.ts';
import type { Repo, Source, SourceChunk, SourceHit, SourceOutline } from '../types.ts';
import { timeLabel } from '../lib.ts';
import { Icon } from './ui.tsx';
import { Markdown } from './Markdown.tsx';

const fmtSize = (n: number) => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
const kind = (s: Source) => {
  const ext = s.filename.slice(s.filename.lastIndexOf('.') + 1).toLowerCase();
  return ext === 'markdown' ? 'md' : ext;
};
const isMarkdown = (s: Source) => kind(s) === 'md';

export function SourcesTab() {
  const sources = useStore(s => s.sources);
  const [openId, setOpenId] = useState<string | null>(null);
  const [focusChunk, setFocusChunk] = useState<string | null>(null);
  const [q, setQ] = useState('');
  const open = sources.find(s => s.id === openId);

  const [dragging, setDragging] = useState(false);
  const uploader = useUploader();
  // Sources can be added outside this pane (another window, the API); refresh whenever the tab opens.
  useEffect(() => { void loadSources().catch(() => {}); }, []);
  if (open) return <SourceDetail source={open} initialChunk={focusChunk} onBack={() => { setOpenId(null); setFocusChunk(null); }} />;
  return (
    // E3: files can be dropped anywhere on the pane; a full-size drop zone is shown only while there are no sources.
    <div className={`docs-body sources${dragging ? ' dragging' : ''}`}
      onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDragLeave={e => { if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
      onDrop={e => { e.preventDefault(); setDragging(false); void uploader.upload([...e.dataTransfer.files]); }}>
      {dragging && <div className="drop-overlay" aria-hidden="true"><Icon name="upload" size={22} /><span>Drop to add to {uploader.scopeLabel}</span></div>}
      <SourceSearch q={q} setQ={setQ} onOpen={(id, cid) => { setOpenId(id); setFocusChunk(cid); }} />
      {!q.trim() && <>
        {sources.length === 0 ? <Uploader u={uploader} /> : <CompactUploader u={uploader} />}
        <section className="kb-section">
          <h3>Sources {sources.length > 0 && <span className="muted">({sources.length})</span>}</h3>
          {sources.length === 0 && <p className="muted small">No sources yet. Uploaded files are stored and indexed on this Mac; participants retrieve only the passages they need.</p>}
          {uploader.busy.length > 0 && <p className="small">Uploading {uploader.busy.join(', ')}…</p>}
          <ul className="source-list">
            {sources.map(s => <SourceRow key={s.id} s={s} onOpen={() => setOpenId(s.id)} />)}
          </ul>
        </section>
        <Repositories />
      </>}
    </div>
  );
}

function SourceSearch({ q, setQ, onOpen }: { q: string; setQ: (v: string) => void; onOpen: (id: string, chunkId: string) => void }) {
  const projectId = useStore(s => s.paneProjectId);
  const groupId = useStore(s => s.paneGroupId);
  const [hits, setHits] = useState<SourceHit[] | null>(null);
  useEffect(() => {
    const query = q.trim();
    if (!query || !projectId) { setHits(null); return; }
    let live = true;
    const t = setTimeout(async () => {
      try { const r = await api.searchSources(projectId, query, groupId ?? undefined); if (live) setHits(r.results); }
      catch { if (live) setHits([]); }
    }, 250);
    return () => { live = false; clearTimeout(t); };
  }, [q, projectId, groupId]);
  return (
    <>
      <div className="search-box">
        <Icon name="search" size={14} />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="Search sources…" aria-label="Search sources"
          onKeyDown={e => { if (e.key === 'Escape') setQ(''); }} />
        {q && <button type="button" className="icon-btn subtle" onClick={() => setQ('')} aria-label="Clear search"><Icon name="close" size={12} /></button>}
      </div>
      {hits && (
        <ul className="source-hits" aria-label="Source search results">
          {hits.length === 0 && <li className="muted small">No matches in ready sources.</li>}
          {hits.map(h => (
            <li key={h.chunk.id}>
              <button type="button" className="search-hit" onClick={() => onOpen(h.source.id, h.chunk.id)}>
                <span className="search-where">{h.source.title} · {h.chunk.locator}</span>
                <span className="search-snippet">{renderSnippet(h.snippet)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function renderSnippet(s: string) {
  return s.split(/(\[[^\]]*\])/g).map((p, i) => p.startsWith('[') && p.endsWith(']') ? <mark key={i}>{p.slice(1, -1)}</mark> : <span key={i}>{p}</span>);
}

type UploaderState = ReturnType<typeof useUploader>;

function useUploader() {
  const projectId = useStore(st => st.paneProjectId);
  const groupId = useStore(st => st.paneGroupId);
  const groupName = useStore(st => st.groupView?.group.name);
  const [scope, setScope] = useState<'project' | 'group'>('project');
  const [busy, setBusy] = useState<string[]>([]);
  const upload = async (files: File[]) => {
    if (!projectId || !files.length) return;
    setBusy(b => [...b, ...files.map(f => f.name)]);
    for (const f of files) {
      try {
        const r = await uploadSource(projectId, f, scope === 'group' ? groupId : null);
        if (r.duplicate) toast(`${f.name} was already uploaded.`, 'info');
      } catch (e) {
        toast((e as Error).message);
      } finally {
        setBusy(b => b.filter(n => n !== f.name));
      }
    }
    await loadSources().catch(() => {});
  };
  const scopeLabel = scope === 'group' && groupName ? `#${groupName} only` : 'the whole project';
  return { upload, scope, setScope, busy, groupId, groupName, scopeLabel };
}

function ScopeSelect({ u }: { u: UploaderState }) {
  return (
    <select value={u.scope} onChange={e => u.setScope(e.target.value as 'project' | 'group')} aria-label="Source scope">
      <option value="project">the whole project</option>
      {u.groupId && <option value="group">#{u.groupName} only</option>}
    </select>
  );
}

/** Full drop zone, shown only while the project has no sources. */
function Uploader({ u }: { u: UploaderState }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="dropzone">
      <Icon name="upload" size={20} />
      <p>Drop PDF, Word, Markdown or text files here, or{' '}
        <button type="button" className="link-btn" onClick={() => input.current?.click()}>choose files</button>.
      </p>
      <input ref={input} type="file" multiple hidden accept={UPLOAD_EXTENSIONS.join(',')} onChange={e => { void u.upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
      <label className="scope-pick"><span>Available to</span><ScopeSelect u={u} /></label>
      <p className="muted small">Up to 50 MB each. Processed locally; scanned PDFs without a text layer can't be read (no OCR).</p>
    </div>
  );
}

/** E3: once sources exist, an "Add files" button (dropping anywhere on the pane still works). */
function CompactUploader({ u }: { u: UploaderState }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="compact-upload">
      <button type="button" className="btn small" onClick={() => input.current?.click()}><Icon name="upload" size={13} /> Add files</button>
      <label className="scope-pick"><span>for</span><ScopeSelect u={u} /></label>
      <input ref={input} type="file" multiple hidden accept={UPLOAD_EXTENSIONS.join(',')} onChange={e => { void u.upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
    </div>
  );
}

function StatusBadge({ s }: { s: Source }) {
  if (s.status === 'pending') return <span className="badge warn"><span className="spinner" aria-hidden="true" /> processing</span>;
  if (s.status === 'failed') return <span className="badge danger">failed</span>;
  return <span className="badge ok">ready</span>;
}

function ScopeBadge({ s }: { s: Source }) {
  const groupName = useStore(st => st.groupView?.group.id === s.groupId ? st.groupView?.group.name : undefined);
  return s.groupId ? <span className="badge">#{groupName ?? 'group'} only</span> : <span className="badge muted-badge">project</span>;
}

function SourceRow({ s, onOpen }: { s: Source; onOpen: () => void }) {
  return (
    <li>
      <button type="button" className="source-row" onClick={onOpen}>
        <span className={`file-icon ${kind(s)}`} aria-hidden="true">{kind(s).toUpperCase()}</span>
        <span className="source-main">
          <span className="source-title">{s.title}</span>
          <span className="source-meta">
            {fmtSize(s.size)}{s.pages ? ` · ${s.pages} pages` : ''}{s.status === 'ready' ? ` · ${s.chunkCount} passages` : ''} · {timeLabel(s.createdAt)}
          </span>
          {(s.error || s.note) && <span className={`source-note${s.status === 'failed' ? ' error-text' : ''}`}>{s.error ?? s.note}</span>}
        </span>
        <span className="source-badges"><StatusBadge s={s} /><ScopeBadge s={s} /></span>
      </button>
    </li>
  );
}

function SourceDetail({ source, initialChunk, onBack }: { source: Source; initialChunk: string | null; onBack: () => void }) {
  const groupId = useStore(s => s.paneGroupId);
  const groupName = useStore(s => s.groupView?.group.name);
  const [outline, setOutline] = useState<SourceOutline[] | null>(null);
  const [chunk, setChunk] = useState<SourceChunk | null>(null);
  const [title, setTitle] = useState(source.title);
  useEffect(() => setTitle(source.title), [source.title]);
  useEffect(() => {
    let live = true;
    void attempt(async () => {
      const r = await api.source(source.id);
      if (!live) return;
      setOutline(r.chunks);
      const first = initialChunk ?? r.chunks[0]?.id;
      if (first) setChunk(await api.sourceChunk(source.id, first));
    });
    return () => { live = false; };
  }, [source.id, source.status, initialChunk]);

  const openChunk = (cid: string) => void attempt(async () => setChunk(await api.sourceChunk(source.id, cid)));
  const remove = async () => {
    if (!confirm(`Delete "${source.title}"? The original file and its index are removed. Past messages that cited it are kept.`)) return;
    const ok = await attempt(() => api.deleteSource(source.id));
    if (ok !== undefined) { await loadSources(); onBack(); }
  };

  return (
    <div className="docs-body sources">
      <button type="button" className="link-btn small back" onClick={onBack}>← All sources</button>
      <input className="doc-title" value={title} aria-label="Source title" onChange={e => setTitle(e.target.value)}
        onBlur={() => { if (title.trim() && title !== source.title) void attempt(async () => { await api.updateSource(source.id, { title: title.trim() }); await loadSources(); }); else setTitle(source.title); }}
        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
      <div className="doc-status">
        <StatusBadge s={source} />
        <span className="muted small">{source.filename} · {fmtSize(source.size)}{source.pages ? ` · ${source.pages} pages` : ''}</span>
      </div>
      {(source.error || source.note) && <p className={`small ${source.status === 'failed' ? 'error-text' : 'muted'}`}>{source.error ?? source.note}</p>}
      <div className="doc-actions">
        <label className="scope-pick">
          <span>Available to</span>
          <select value={source.groupId ? 'group' : 'project'} aria-label="Source scope"
            onChange={e => void attempt(async () => { await api.updateSource(source.id, { groupId: e.target.value === 'group' ? groupId : null }); await loadSources(); })}>
            <option value="project">the whole project</option>
            {(groupId || source.groupId) && <option value="group">#{source.groupId && source.groupId !== groupId ? 'another group' : groupName} only</option>}
          </select>
        </label>
        <span className="spacer" />
        <button type="button" className="btn small ghost" onClick={() => void attempt(() => download(api.sourceOriginalUrl(source.id), source.filename))}>Download</button>
        <button type="button" className="btn small ghost danger-text" onClick={() => void remove()}>Delete</button>
      </div>
      {outline && outline.length > 0 && (
        <div className="source-split">
          <ol className="outline" aria-label="Passages">
            {outline.map(c => (
              <li key={c.id}>
                <button type="button" className={chunk?.id === c.id ? 'on' : ''} onClick={() => openChunk(c.id)} title={`${c.chars.toLocaleString()} characters`}>
                  {c.locator || `Passage ${c.ord + 1}`}
                </button>
              </li>
            ))}
          </ol>
          {chunk && (
            <div className="chunk">
              <div className="chunk-head"><strong>{chunk.locator}</strong><span className="muted small">passage {chunk.ord + 1} of {outline.length}</span></div>
              {isMarkdown(source) ? <Markdown text={chunk.text} /> : <div className="chunk-text">{chunk.text}</div>}
            </div>
          )}
        </div>
      )}
      {outline && outline.length === 0 && source.status === 'ready' && <p className="muted small">No text could be extracted from this file.</p>}
    </div>
  );
}

// ------------------------------------------------------------------ repositories

function Repositories() {
  const repos = useStore(s => s.repos);
  const gh = useStore(s => s.ghAvailable);
  const projectId = useStore(s => s.paneProjectId);
  const [adding, setAdding] = useState(false);
  const busy = repos.some(r => r.status === 'cloning' || r.status === 'syncing');
  const [open, setOpen] = useState(false);
  const expanded = open || adding;
  return (
    <section className="kb-section repos-section">
      <button type="button" className="collapse-head" aria-expanded={expanded} onClick={() => setOpen(v => !v)}>
        <Icon name="chevron" size={12} />
        <span>Repositories ({repos.length})</span>
        {busy && <span className="spinner" aria-label="Working" />}
      </button>
      {expanded && <>
      <p className="muted small">
        Cloned locally and opened read-only — participants can read and search the code, never change it.
        {gh ? ' GitHub CLI detected: issue and PR metadata is available.' : ' Install and sign in to the GitHub CLI (gh) for issue and PR metadata.'}
      </p>
      <ul className="source-list">
        {repos.map(r => <RepoRow key={r.id} r={r} />)}
      </ul>
      {adding && projectId
        ? <ConnectRepo projectId={projectId} onDone={() => setAdding(false)} />
        : <button type="button" className="btn small" onClick={() => setAdding(true)}><Icon name="plus" size={12} /> Connect repository</button>}
      </>}
    </section>
  );
}

function RepoRow({ r }: { r: Repo }) {
  const busy = r.status === 'cloning' || r.status === 'syncing';
  return (
    <li className="repo-row">
      <span className="file-icon repo" aria-hidden="true">GIT</span>
      <span className="source-main">
        <span className="source-title">{r.name}</span>
        <span className="source-meta mono">
          {r.branch ?? 'default branch'}{r.shortSha ? `@${r.shortSha}` : ''}{r.syncedAt ? ` · synced ${timeLabel(r.syncedAt)}` : ''}
        </span>
        <span className="source-meta">{r.githubRepo ?? r.remoteUrl ?? 'local folder'}</span>
        {r.error && <span className="source-note error-text">{r.error}</span>}
        <span className="row-actions">
          <button type="button" className="link-btn small" disabled={busy} onClick={() => void attempt(async () => { await api.syncRepo(r.id); await loadRepos(); })}>Sync</button>
          <button type="button" className="link-btn small danger-text" disabled={busy} onClick={() => {
            if (confirm(`Remove ${r.name}? The local clone is deleted; the original repository is untouched.`)) void attempt(async () => { await api.deleteRepo(r.id); await loadRepos(); });
          }}>Remove</button>
        </span>
      </span>
      <span className="source-badges">
        {busy ? <span className="badge warn"><span className="spinner" aria-hidden="true" /> {r.status}</span>
          : r.status === 'failed' ? <span className="badge danger">failed</span> : <span className="badge ok">ready</span>}
      </span>
    </li>
  );
}

function ConnectRepo({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [kindSel, setKind] = useState<'remote' | 'local'>('remote');
  const [where, setWhere] = useState('');
  const [name, setName] = useState('');
  const [branch, setBranch] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    setBusy(true);
    const ok = await attempt(() => api.connectRepo(projectId, {
      ...(kindSel === 'remote' ? { remoteUrl: where.trim() } : { localPath: where.trim() }),
      name: name.trim() || undefined, branch: branch.trim() || undefined,
    }));
    setBusy(false);
    if (ok) { await loadRepos(); onDone(); }
  };
  return (
    <form className="kb-form" onSubmit={e => { e.preventDefault(); if (where.trim()) void submit(); }}>
      <div className="segmented small" role="radiogroup" aria-label="Repository location">
        <button type="button" role="radio" aria-checked={kindSel === 'remote'} className={kindSel === 'remote' ? 'on' : ''} onClick={() => setKind('remote')}>GitHub / remote URL</button>
        <button type="button" role="radio" aria-checked={kindSel === 'local'} className={kindSel === 'local' ? 'on' : ''} onClick={() => setKind('local')}>Local folder</button>
      </div>
      <input autoFocus value={where} onChange={e => setWhere(e.target.value)} aria-label={kindSel === 'remote' ? 'Repository URL' : 'Local path'}
        placeholder={kindSel === 'remote' ? 'https://github.com/owner/repo' : '/Users/you/code/project'} />
      <div className="grid-2">
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Name (optional)" aria-label="Name" />
        <input value={branch} onChange={e => setBranch(e.target.value)} placeholder="Branch (default)" aria-label="Branch" />
      </div>
      <div className="row">
        <span className="muted small">{kindSel === 'local' ? 'A separate read-only clone is made; your working copy is never touched.' : 'Uses your existing git / gh credentials.'}</span>
        <span className="spacer" />
        <button type="button" className="btn small ghost" onClick={onDone}>Cancel</button>
        <button type="submit" className="btn small primary" disabled={!where.trim() || busy}>Connect</button>
      </div>
    </form>
  );
}
