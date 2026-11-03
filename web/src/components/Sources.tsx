// Sources library (uploaded documents, extracted locally) and connected read-only repositories.
import { useEffect, useRef, useState } from 'react';
import { api, download, uploadSource, UPLOAD_EXTENSIONS } from '../api.ts';
import { attempt, loadRepos, loadSources, setState, toast, useStore } from '../store.ts';
import type { Repo, Source, SourceChunk, SourceHit, SourceOutline } from '../types.ts';
import { fileSize, timeLabel } from '../lib.ts';
import { Button, FileIcon, Icon, IconButton, Segmented, Select, Status, confirmAction, SectionHeader, RowButton, LinkButton } from '../ui/index.ts';
import { FILE_ICONS, sourceKind } from '../fileIcons.ts';
import { Markdown } from './Markdown.tsx';
import { ImageThumb, ImageViewer } from './ImageViewer.tsx';
import { prepareUpload } from '../imageShrink.ts';
import { isImageMime } from '../uploads.ts';

const kind = (s: Source) => {
  const ext = s.filename.slice(s.filename.lastIndexOf('.') + 1).toLowerCase();
  return ext === 'markdown' ? 'md' : ext;
};
const isMarkdown = (s: Source) => kind(s) === 'md';

export function SourcesTab() {
  const sources = useStore(s => s.sources);
  // The open source lives in the store, so a message's attachment chip can open it (openSource).
  const openId = useStore(s => s.openSourceId);
  const setOpenId = (id: string | null) => setState({ openSourceId: id });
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
    <div className="docs-body sources"
      onDragEnter={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDragging(true); } }}
      onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }}
      onDragLeave={e => { if (e.currentTarget === e.target || !e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false); }}
      onDrop={e => { e.preventDefault(); setDragging(false); void uploader.upload([...e.dataTransfer.files]); }}>
      {dragging && <div className="drop-overlay" aria-hidden="true"><Icon name="upload" size={22} /><span>Drop to add to {uploader.scopeLabel}</span></div>}
      <SourceSearch q={q} setQ={setQ} onOpen={(id, cid) => { setOpenId(id); setFocusChunk(cid); }} />
      {!q.trim() && <>
        {sources.length === 0 ? <Uploader u={uploader} /> : <CompactUploader u={uploader} />}
        <section className="kb-section">
          <SectionHeader title="Sources" count={sources.length > 0 ? sources.length : null} />
          {sources.length === 0 && <p className="hint">No sources yet. Files you add are stored and indexed on this Mac, and agents retrieve only the passages they need.</p>}
          {uploader.busy.length > 0 && <p className="hint">Uploading {uploader.busy.join(', ')}…</p>}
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
        {q && <IconButton label="Clear search" icon="close" size="sm" onClick={() => setQ('')} />}
      </div>
      {hits && (
        <ul className="source-hits" aria-label="Source search results">
          {hits.length === 0 && <li className="hint">No matches in ready sources.</li>}
          {hits.map(h => (
            <li key={h.chunk.id}>
              <RowButton className="search-hit" onClick={() => onOpen(h.source.id, h.chunk.id)}>
                <span className="search-where"><span>{h.source.title}</span><span>{h.chunk.locator}</span></span>
                <span className="search-snippet">{renderSnippet(h.snippet)}</span>
              </RowButton>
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
        // A large image is shrunk first, as in the message box (prepareUpload).
        const prepared = await prepareUpload(f);
        if ('error' in prepared) { toast(prepared.error); continue; }
        const r = await uploadSource(projectId, prepared.file, scope === 'group' ? groupId : null);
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
    <Select size="sm" label="Available to" value={u.scope} onChange={u.setScope} options={[
      { value: 'project' as const, label: 'The whole project' },
      ...(u.groupId ? [{ value: 'group' as const, label: `#${u.groupName} only` }] : []),
    ]} />
  );
}

/** Full drop zone, shown only while the project has no sources. */
function Uploader({ u }: { u: UploaderState }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="dropzone">
      <Icon name="upload" size={20} />
      <p>Drop PDF, Word, Markdown or text files, or PNG, JPEG, GIF or WebP images here, or{' '}
        <LinkButton onClick={() => input.current?.click()}>choose files</LinkButton>.
      </p>
      <input ref={input} type="file" multiple hidden accept={UPLOAD_EXTENSIONS.join(',')} onChange={e => { void u.upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
      <label className="scope-pick"><span>Available to</span><ScopeSelect u={u} /></label>
      <p className="hint">Documents up to 50 MB; large images are shrunk to 2000px and 3.75 MB (GIFs up to 3.75 MB). Processed locally; scanned PDFs without a text layer can't be read (no OCR).</p>
    </div>
  );
}

/** E3: once sources exist, an "Add files" button (dropping anywhere on the pane still works). */
function CompactUploader({ u }: { u: UploaderState }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className="compact-upload">
      <Button size="sm" onClick={() => input.current?.click()}><Icon name="upload" size={13} /> Add files</Button>
      <label className="scope-pick"><span>for</span><ScopeSelect u={u} /></label>
      <input ref={input} type="file" multiple hidden accept={UPLOAD_EXTENSIONS.join(',')} onChange={e => { void u.upload([...(e.target.files ?? [])]); e.target.value = ''; }} />
    </div>
  );
}

function StatusBadge({ s }: { s: Source }) {
  if (s.status === 'pending') return <Status kind="progress">Processing</Status>;
  if (s.status === 'failed') return <Status kind="error" dot>Failed</Status>;
  return <Status kind="approved" dot>Ready</Status>;
}

function ScopeBadge({ s }: { s: Source }) {
  const groupName = useStore(st => st.groupView?.group.id === s.groupId ? st.groupView?.group.name : undefined);
  return <span className="hint">{s.groupId ? `#${groupName ?? 'group'} only` : 'Whole project'}</span>;
}

function SourceRow({ s, onOpen }: { s: Source; onOpen: () => void }) {
  return (
    <li>
      <RowButton className="source-row" onClick={onOpen}>
        {isImageMime(s.mime)
          ? <ImageThumb className="source-thumb" sourceId={s.status === 'ready' ? s.id : null} />
          : <span className="file-icon"><FileIcon kind={sourceKind(s)} label={FILE_ICONS[sourceKind(s)].label} /></span>}
        <span className="source-main">
          <span className="source-title">{s.title}</span>
          <span className="source-meta">
            <span>{fileSize(s.size)}</span>{s.pages ? <span>{s.pages} pages</span> : null}
            {s.status === 'ready' ? <span>{isImageMime(s.mime) ? 'Image' : `${s.chunkCount} passages`}</span> : null}<span>{timeLabel(s.createdAt)}</span>
          </span>
          {(s.error || s.note) && <span className={`source-note${s.status === 'failed' ? ' error-text' : ''}`}>{s.error ?? s.note}</span>}
        </span>
        <span className="source-badges"><StatusBadge s={s} /><ScopeBadge s={s} /></span>
      </RowButton>
    </li>
  );
}

function SourceDetail({ source, initialChunk, onBack }: { source: Source; initialChunk: string | null; onBack: () => void }) {
  const groupId = useStore(s => s.paneGroupId);
  const groupName = useStore(s => s.groupView?.group.name);
  const [outline, setOutline] = useState<SourceOutline[] | null>(null);
  const [chunk, setChunk] = useState<SourceChunk | null>(null);
  const [title, setTitle] = useState(source.title);
  const [viewing, setViewing] = useState(false);
  const image = isImageMime(source.mime);
  useEffect(() => setTitle(source.title), [source.title]);
  useEffect(() => {
    if (image) return;   // an image has no passages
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
    if (!(await confirmAction({ title: `Delete “${source.title}”?`, confirmLabel: 'Delete source', danger: true,
      body: 'The original file and its index are removed. Past messages that cited it are kept.' }))) return;
    const ok = await attempt(() => api.deleteSource(source.id));
    if (ok !== undefined) { await loadSources(); onBack(); }
  };

  return (
    <div className="docs-body sources">
      <LinkButton size="sm" className="back-link" onClick={onBack}>All sources</LinkButton>
      <input className="doc-title" value={title} aria-label="Source title" onChange={e => setTitle(e.target.value)}
        onBlur={() => { if (title.trim() && title !== source.title) void attempt(async () => { await api.updateSource(source.id, { title: title.trim() }); await loadSources(); }); else setTitle(source.title); }}
        onKeyDown={e => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />
      <div className="doc-status">
        <StatusBadge s={source} />
        <span className="meta-line"><span>{source.filename}</span><span>{fileSize(source.size)}</span>{source.pages ? <span>{source.pages} pages</span> : null}</span>
      </div>
      {(source.error || source.note) && <p className={source.status === 'failed' ? 'error-text' : 'hint'}>{source.error ?? source.note}</p>}
      <div className="doc-actions">
        <div className="scope-pick">
          <span>Available to</span>
          <Select size="sm" label="Available to" value={source.groupId ? 'group' : 'project'}
            onChange={v => void attempt(async () => { await api.updateSource(source.id, { groupId: v === 'group' ? groupId : null }); await loadSources(); })}
            options={[
              { value: 'project', label: 'The whole project' },
              ...((groupId || source.groupId) ? [{ value: 'group', label: `#${source.groupId && source.groupId !== groupId ? 'another group' : groupName} only` }] : []),
            ]} />
        </div>
        <span className="spacer" />
        <Button size="sm" onClick={() => void attempt(() => download(api.sourceOriginalUrl(source.id), source.filename))}>Download</Button>
        <Button variant="danger" size="sm" onClick={() => void remove()}>Delete source</Button>
      </div>
      {image && source.status === 'ready' && <>
        <LinkButton look="block" className="source-image" onClick={() => setViewing(true)} aria-label={`View ${source.title} at full size`} data-tip="View at full size">
          <ImageThumb sourceId={source.id} />
        </LinkButton>
        <p className="hint">An image has no text to search. Agents whose model takes images see it when it is attached to a message, or with read_source.</p>
        {viewing && <ImageViewer image={{ sourceId: source.id, title: source.title, filename: source.filename, size: source.size }} onClose={() => setViewing(false)} />}
      </>}
      {outline && outline.length > 0 && (
        <div className="source-split">
          <ol className="outline" aria-label="Passages">
            {outline.map(c => (
              <li key={c.id}>
                <RowButton className="outline-row" selected={chunk?.id === c.id} onClick={() => openChunk(c.id)} data-tip={`${c.chars.toLocaleString()} characters`}>
                  {c.locator || `Passage ${c.ord + 1}`}
                </RowButton>
              </li>
            ))}
          </ol>
          {chunk && (
            <div className="chunk">
              <div className="chunk-head"><strong>{chunk.locator}</strong><span className="hint">passage {chunk.ord + 1} of {outline.length}</span></div>
              {isMarkdown(source) ? <Markdown text={chunk.text} /> : <div className="chunk-text">{chunk.text}</div>}
            </div>
          )}
        </div>
      )}
      {outline && outline.length === 0 && source.status === 'ready' && <p className="hint">No text could be extracted from this file.</p>}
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
      <span className="row">
        <Button variant="more" aria-expanded={expanded} onClick={() => setOpen(v => !v)}>Repositories <span className="count-badge">{repos.length}</span></Button>
        {busy && <span className="spinner" aria-label="Working" />}
      </span>
      {expanded && <>
      <p className="hint">
        Cloned to this Mac and opened read-only. Agents can read and search the code but never change it.
        {gh ? ' GitHub CLI detected: issue and PR metadata is available.' : ' Install and sign in to the GitHub CLI (gh) for issue and PR metadata.'}
      </p>
      <ul className="source-list">
        {repos.map(r => <RepoRow key={r.id} r={r} />)}
      </ul>
      {adding && projectId
        ? <ConnectRepo projectId={projectId} onDone={() => setAdding(false)} />
        : <Button size="sm" onClick={() => setAdding(true)}><Icon name="plus" size={12} /> Connect repository</Button>}
      </>}
    </section>
  );
}

function RepoRow({ r }: { r: Repo }) {
  const busy = r.status === 'cloning' || r.status === 'syncing';
  return (
    <li className="repo-row">
      <span className="file-icon"><FileIcon kind="repo" label="Repository" /></span>
      <span className="source-main">
        <span className="source-title">{r.name}</span>
        <span className="source-meta">
          <span>{r.branch ?? 'default branch'}{r.shortSha && <> at <code>{r.shortSha}</code></>}</span>
          {r.syncedAt && <span>Synced {timeLabel(r.syncedAt)}</span>}
        </span>
        <span className="source-meta">{r.githubRepo ?? r.remoteUrl ?? 'local folder'}</span>
        {r.error && <span className="source-note error-text">{r.error}</span>}
        <span className="row-actions">
          <Button size="sm" disabled={busy} onClick={() => void attempt(async () => { await api.syncRepo(r.id); await loadRepos(); })}>Sync</Button>
          <Button variant="danger" size="sm" disabled={busy} onClick={async () => {
            if (await confirmAction({ title: `Remove ${r.name}?`, confirmLabel: 'Remove repository', danger: true,
              body: 'The local clone is deleted. The original repository is untouched.' })) void attempt(async () => { await api.deleteRepo(r.id); await loadRepos(); });
          }}>Remove</Button>
        </span>
      </span>
      <span className="source-badges">
        {busy ? <Status kind="progress">{r.status === 'cloning' ? 'Cloning' : 'Syncing'}</Status>
          : r.status === 'failed' ? <Status kind="error" dot>Failed</Status> : <Status kind="approved" dot>Ready</Status>}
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
      <Segmented label="Repository location" value={kindSel} onChange={setKind} options={[
        { value: 'remote', label: 'GitHub or remote URL' }, { value: 'local', label: 'Local folder' },
      ]} />
      <input className="control" autoFocus value={where} onChange={e => setWhere(e.target.value)} aria-label={kindSel === 'remote' ? 'Repository URL' : 'Local path'}
        placeholder={kindSel === 'remote' ? 'https://github.com/owner/repo' : '/Users/you/code/project'} />
      <div className="grid-2">
        <input value={name} onChange={e => setName(e.target.value)} placeholder="Name (optional)" aria-label="Name" />
        <input value={branch} onChange={e => setBranch(e.target.value)} placeholder="Branch (default)" aria-label="Branch" />
      </div>
      <div className="row">
        <span className="hint">{kindSel === 'local' ? 'A separate read-only clone is made; your working copy is never touched.' : 'Uses your existing git / gh credentials.'}</span>
        <span className="spacer" />
        <Button size="sm" onClick={onDone}>Cancel</Button>
        <Button variant="primary" size="sm" type="submit" disabled={!where.trim() || busy}>Connect</Button>
      </div>
    </form>
  );
}
