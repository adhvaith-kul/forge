// Project knowledge: a review queue for proposed items plus the approved knowledge base, and the briefing viewer.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.ts';
import { attempt, loadKb, openMessage, setRightTab, toast, useStore } from '../store.ts';
import { KB_KINDS, type KbHistory, type KbItem, type KbKind } from '../types.ts';
import { timeLabel } from '../lib.ts';
import { Icon, Modal } from './ui.tsx';
import { Markdown } from './Markdown.tsx';

export const KIND_LABELS: Record<KbKind, string> = {
  objective: 'Objectives', requirement: 'Requirements', constraint: 'Constraints', decision: 'Decisions',
  rejected: 'Rejected alternatives', question: 'Open questions', disagreement: 'Unresolved disagreements',
  discovery: 'Technical discoveries', status: 'Status',
};
export const KIND_SINGULAR: Record<KbKind, string> = {
  objective: 'Objective', requirement: 'Requirement', constraint: 'Constraint', decision: 'Decision', rejected: 'Rejected alternative',
  question: 'Open question', disagreement: 'Disagreement', discovery: 'Discovery', status: 'Status',
};

/** D5: the nine stored kinds shown under four headings (storage unchanged). */
const KIND_GROUPS: { title: string; kinds: KbKind[] }[] = [
  { title: 'Decisions', kinds: ['decision', 'rejected'] },
  { title: 'Requirements', kinds: ['objective', 'requirement', 'constraint'] },
  { title: 'Open items', kinds: ['question', 'disagreement'] },
  { title: 'Notes', kinds: ['discovery', 'status'] },
];

export function KnowledgeTab() {
  const items = useStore(s => s.kb);
  const projectId = useStore(s => s.paneProjectId);
  const [adding, setAdding] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [filter, setFilter] = useState('');
  const q = filter.trim().toLowerCase();
  const match = (i: KbItem) => !q || i.title.toLowerCase().includes(q) || i.body.toLowerCase().includes(q);
  const proposed = items.filter(i => i.status === 'proposed' && match(i));
  const approved = items.filter(i => i.status === 'approved' && match(i));
  const archived = items.filter(i => (i.status === 'rejected' || i.status === 'superseded') && match(i));
  const byGroup = useMemo(() => KIND_GROUPS
    .map(g => [g.title, approved.filter(i => g.kinds.includes(i.kind)).sort((a, b) => g.kinds.indexOf(a.kind) - g.kinds.indexOf(b.kind))] as const)
    .filter(([, list]) => list.length > 0), [approved]);

  return (
    <div className="docs-body kb">
      <div className="doc-picker">
        <input className="kb-filter" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter knowledge…" aria-label="Filter knowledge" />
        <button type="button" className="btn small" onClick={() => setAdding(v => !v)}><Icon name="plus" size={12} /> Add</button>
      </div>
      {adding && projectId && <AddItem projectId={projectId} onDone={() => setAdding(false)} />}

      {proposed.length > 0 && (
        <button type="button" className="review-link" onClick={() => setRightTab('review')}>
          {proposed.length} proposed item{proposed.length === 1 ? '' : 's'} waiting for your review <Icon name="chevron" size={12} />
        </button>
      )}

      {byGroup.length === 0 && proposed.length === 0 && (
        <div className="docs-empty">
          <p><strong>No project knowledge yet</strong></p>
          <p className="muted small">Approved decisions, requirements and constraints appear here and are included in every new discussion's briefing. Participants propose items — for example in a wrap-up — for you to review.</p>
        </div>
      )}

      {byGroup.map(([title, list]) => (
        <section key={title} className="kb-section">
          <h3>{title} <span className="muted">({list.length})</span></h3>
          {list.map(i => <KbCard key={i.id} item={i} showKind />)}
        </section>
      ))}

      {archived.length > 0 && (
        <section className="kb-section">
          <button type="button" className="link-btn small muted" onClick={() => setShowArchived(v => !v)}>
            {showArchived ? 'Hide' : 'Show'} rejected & superseded ({archived.length})
          </button>
          {showArchived && archived.map(i => <KbCard key={i.id} item={i} />)}
        </section>
      )}
    </div>
  );
}

export function groupByDiscussion(items: KbItem[]): [string | null, KbItem[]][] {
  const m = new Map<string | null, KbItem[]>();
  for (const i of items) m.set(i.discussionId, [...(m.get(i.discussionId) ?? []), i]);
  return [...m.entries()];
}

/** D2: one discussion's proposed items, with Approve all / Reject all. */
export function ReviewGroup({ projectId, discussionId, items }: { projectId: string; discussionId: string | null; items: KbItem[] }) {
  const discussions = useStore(s => s.groupView?.discussions ?? []);
  const current = useStore(s => s.selectedDiscussionId);
  const [busy, setBusy] = useState(false);
  const d = discussions.find(x => x.id === discussionId);
  const label = !discussionId ? 'Added outside a discussion' : d?.topic || items[0]?.discussionTopic || 'Discussion';
  const bulk = async (status: 'approved' | 'rejected') => {
    if (status === 'rejected' && !confirm(`Reject all ${items.length} proposed item${items.length === 1 ? '' : 's'} from “${label}”?`)) return;
    setBusy(true);
    const ok = await attempt(() => api.bulkKnowledge(projectId, items.map(i => i.id), status));
    setBusy(false);
    if (ok) { toast(status === 'approved' ? `Approved ${items.length} — included in future briefings` : `Rejected ${items.length}`, 'info'); void loadKb(); }
  };
  return (
    <div className="kb-group">
      <div className="kb-group-head">
        <span className="kb-group-name">{label}{discussionId && discussionId === current ? ' (this discussion)' : ''}</span>
        <span className="muted small">{items.length}</span>
        <span className="spacer" />
        {items.length > 1 && <>
          <button type="button" className="btn small ghost" disabled={busy} onClick={() => void bulk('rejected')}>Reject all</button>
          <button type="button" className="btn small primary" disabled={busy} onClick={() => void bulk('approved')}>Approve all</button>
        </>}
      </div>
      {items.map(i => <KbCard key={i.id} item={i} review />)}
    </div>
  );
}

function AddItem({ projectId, onDone }: { projectId: string; onDone: () => void }) {
  const [kind, setKind] = useState<KbKind>('decision');
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const save = async () => {
    const ok = await attempt(() => api.createKnowledge(projectId, { kind, title: title.trim(), body, status: 'approved' }));
    if (ok) { toast('Added to project knowledge', 'info'); onDone(); }
  };
  return (
    <form className="kb-form" onSubmit={e => { e.preventDefault(); if (title.trim()) void save(); }}>
      <select value={kind} onChange={e => setKind(e.target.value as KbKind)} aria-label="Kind">
        {KB_KINDS.map(k => <option key={k} value={k}>{KIND_SINGULAR[k]}</option>)}
      </select>
      <input autoFocus value={title} onChange={e => setTitle(e.target.value)} placeholder="Title" aria-label="Title" />
      <textarea rows={3} value={body} onChange={e => setBody(e.target.value)} placeholder="Details and rationale (Markdown)" aria-label="Details" />
      <div className="row">
        <span className="muted small">Items you add are approved.</span>
        <span className="spacer" />
        <button type="button" className="btn small ghost" onClick={onDone}>Cancel</button>
        <button type="submit" className="btn small primary" disabled={!title.trim()}>Add</button>
      </div>
    </form>
  );
}

export function KbCard({ item, review, showKind }: { item: KbItem; review?: boolean; showKind?: boolean }) {
  const groupView = useStore(s => s.groupView);
  const [editing, setEditing] = useState(false);
  const [open, setOpen] = useState(review ?? false);
  const [d, setD] = useState({ title: item.title, body: item.body, kind: item.kind });
  const [history, setHistory] = useState<KbHistory[] | null>(null);
  useEffect(() => setD({ title: item.title, body: item.body, kind: item.kind }), [item.title, item.body, item.kind]);
  const author = item.proposedBy === 'owner' ? 'You'
    : groupView?.participants.find(p => p.id === item.proposedBy)?.name ?? (item.proposedBy === 'synthesis' ? 'Wrap-up synthesis' : 'A participant');

  const setStatus = (status: 'approved' | 'rejected' | 'proposed', msg: string) =>
    void attempt(async () => { await api.updateKnowledge(item.id, { status }); toast(msg, 'info'); });
  const save = async (thenApprove: boolean) => {
    const ok = await attempt(() => api.updateKnowledge(item.id, { title: d.title.trim(), body: d.body, kind: d.kind, ...(thenApprove ? { status: 'approved' as const } : {}) }));
    if (ok) { setEditing(false); toast(thenApprove ? 'Edited and approved' : 'Saved', 'info'); }
  };

  return (
    <article className={`kb-item ${item.status}`}>
      <header>
        {(review || showKind || item.status !== 'approved') && <span className="chip">{KIND_SINGULAR[item.kind]}</span>}
        {item.status !== 'approved' && item.status !== 'proposed' && <span className="badge muted">{item.status}</span>}
        <button type="button" className="kb-title" onClick={() => setOpen(v => !v)} aria-expanded={open}>{item.title}</button>
      </header>
      {editing ? (
        <div className="kb-form">
          <select value={d.kind} onChange={e => setD({ ...d, kind: e.target.value as KbKind })} aria-label="Kind">
            {KB_KINDS.map(k => <option key={k} value={k}>{KIND_SINGULAR[k]}</option>)}
          </select>
          <input value={d.title} onChange={e => setD({ ...d, title: e.target.value })} aria-label="Title" />
          <textarea rows={4} value={d.body} onChange={e => setD({ ...d, body: e.target.value })} aria-label="Details" />
          <div className="row">
            <span className="spacer" />
            <button type="button" className="btn small ghost" onClick={() => setEditing(false)}>Cancel</button>
            {item.status === 'proposed'
              ? <button type="button" className="btn small primary" onClick={() => void save(true)}>Save & approve</button>
              : <button type="button" className="btn small primary" onClick={() => void save(false)}>Save</button>}
          </div>
        </div>
      ) : open && (
        <>
          {item.body.trim() && <div className="kb-body"><Markdown text={item.body} /></div>}
          <p className="kb-meta muted small">
            {item.status === 'approved' ? `Approved ${item.approvedAt ? timeLabel(item.approvedAt) : ''}` : `Proposed by ${author}`} · {timeLabel(item.createdAt)}
          </p>
          {item.evidence.length > 0 && (
            <div className="evidence">
              <span className="muted small">Evidence:</span>
              {item.evidence.map((e, n) => e.type === 'message'
                ? <button key={n} type="button" className="evidence-chip" onClick={() => void openMessage(e.ref)}>
                  message{e.note ? ` · ${e.note}` : ''}
                </button>
                : <span key={n} className="evidence-chip static" title={e.ref}>{e.type}{e.note ? ` · ${e.note}` : ''}</span>)}
            </div>
          )}
          {history && (
            <ul className="kb-history">
              {history.map(h => <li key={h.id}>{timeLabel(h.at)} — {h.action} by {h.actor === 'owner' ? 'you' : h.actor}</li>)}
              {!history.length && <li className="muted">No changes recorded.</li>}
            </ul>
          )}
        </>
      )}
      {!editing && (
        <div className="row kb-actions">
          {review ? (
            <>
              <button type="button" className="btn small ghost" onClick={() => setStatus('rejected', 'Rejected')}>Reject</button>
              <button type="button" className="btn small ghost" onClick={() => { setEditing(true); setOpen(true); }}>Edit</button>
              <span className="spacer" />
              <button type="button" className="btn small primary" onClick={() => setStatus('approved', 'Approved — included in future briefings')}>Approve</button>
            </>
          ) : open && (
            <>
              <button type="button" className="link-btn small" onClick={() => setEditing(true)}>Edit</button>
              <button type="button" className="link-btn small" onClick={() => void attempt(async () => setHistory((await api.knowledgeItem(item.id)).history))}>History</button>
              {item.status === 'approved' && <button type="button" className="link-btn small muted" onClick={() => setStatus('proposed', 'Moved back to review')}>Unapprove</button>}
              {(item.status === 'rejected') && <button type="button" className="link-btn small" onClick={() => setStatus('proposed', 'Moved back to review')}>Reconsider</button>}
            </>
          )}
        </div>
      )}
    </article>
  );
}

export function BriefingDialog({ onClose }: { onClose: () => void }) {
  const projectId = useStore(s => s.paneProjectId);
  const groupId = useStore(s => s.paneGroupId);
  const [text, setText] = useState<string | null>(null);
  useEffect(() => {
    if (!projectId) return;
    void attempt(async () => setText((await api.briefing(projectId, groupId ?? undefined)).text));
  }, [projectId, groupId]);
  return (
    <Modal wide title="Briefing for new discussions" onClose={onClose}>
      <p className="muted small">
        This is generated from approved knowledge and documents — no model summarization. Each participant receives it when a fresh
        session starts, together with the discussion so far. Anything not shown here stays retrievable through history search.
      </p>
      <pre className="briefing" aria-label="Briefing text">{text ?? 'Loading…'}</pre>
    </Modal>
  );
}
