// Project knowledge: a review queue for proposed items plus the approved knowledge base, and the briefing viewer.
import { useEffect, useMemo, useState } from 'react';
import { api } from '../api.ts';
import { attempt, clearKbFocus, loadKb, openMessage, setRightTab, toast, useStore } from '../store.ts';
import { KB_KINDS, type KbHistory, type KbItem, type KbKind } from '../types.ts';
import { timeLabel } from '../lib.ts';
import { Prose, Button, Dialog, EmptyState, FileIcon, Icon, Select, Status, confirmAction, type ListOption, SectionHeader, LinkButton, Tag } from '../ui/index.ts';
import { KB_KIND } from '../fileIcons.ts';
import { Markdown } from './Markdown.tsx';
import { scrollMotion } from '../theme.ts';

export const KIND_LABELS: Record<KbKind, string> = {
  objective: 'Objectives', requirement: 'Requirements', constraint: 'Constraints', decision: 'Decisions',
  rejected: 'Rejected alternatives', question: 'Open questions', disagreement: 'Unresolved disagreements',
  discovery: 'Technical discoveries', status: 'Status',
};
export const KIND_SINGULAR: Record<KbKind, string> = {
  objective: 'Objective', requirement: 'Requirement', constraint: 'Constraint', decision: 'Decision', rejected: 'Rejected alternative',
  question: 'Open question', disagreement: 'Disagreement', discovery: 'Discovery', status: 'Status',
};

const KIND_OPTIONS: ListOption<KbKind>[] = KB_KINDS.map(k => ({ value: k, label: KIND_SINGULAR[k] }));

/**
 * D5: the nine stored kinds shown under four headings (storage unchanged). `main` is the kind the heading already names:
 * its rows carry no kind tag (G23: no "Decision" tag on every row under "Decisions"); the group's other kinds keep theirs.
 */
export const KIND_GROUPS: { title: string; kinds: KbKind[]; main: KbKind | null }[] = [
  { title: 'Decisions', kinds: ['decision', 'rejected'], main: 'decision' },
  { title: 'Requirements', kinds: ['objective', 'requirement', 'constraint'], main: 'requirement' },
  { title: 'Open items', kinds: ['question', 'disagreement'], main: null },
  { title: 'Notes', kinds: ['discovery', 'status'], main: null },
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
    .map(g => [g, approved.filter(i => g.kinds.includes(i.kind)).sort((a, b) => g.kinds.indexOf(a.kind) - g.kinds.indexOf(b.kind))] as const)
    .filter(([, list]) => list.length > 0), [approved]);

  return (
    <div className="docs-body">
      <div className="doc-picker">
        <input className="control" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter knowledge…" aria-label="Filter knowledge" />
        <Button size="sm" onClick={() => setAdding(v => !v)} aria-expanded={adding}><Icon name="plus" size={14} />Add item</Button>
      </div>
      {adding && projectId && <AddItem projectId={projectId} onDone={() => setAdding(false)} />}

      {proposed.length > 0 && (
        <LinkButton look="block" className="review-link" onClick={() => setRightTab('review')}>
          <span>{proposed.length} proposed item{proposed.length === 1 ? '' : 's'} waiting for your review</span>
        </LinkButton>
      )}

      {byGroup.length === 0 && proposed.length === 0 && (
        <EmptyState inline title="No project knowledge yet" action={adding ? undefined : <Button size="sm" onClick={() => setAdding(true)}>Add item</Button>}>
          Approved decisions and requirements go into every new chapter's briefing.
        </EmptyState>
      )}

      {byGroup.map(([g, list]) => (
        <section key={g.title} className="kb-section">
          <SectionHeader title={g.title} count={list.length} />
          {list.map(i => <KbCard key={i.id} item={i} showKind={i.kind !== g.main} />)}
        </section>
      ))}

      {archived.length > 0 && (
        <section className="kb-section">
          <Button variant="more" size="sm" aria-expanded={showArchived} onClick={() => setShowArchived(v => !v)}>
            {showArchived ? 'Hide' : 'Show'} rejected and superseded items <span className="count-badge">{archived.length}</span>
          </Button>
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
  const label = !discussionId ? 'Added outside a chat' : d?.topic || items[0]?.discussionTopic || 'Current chapter';
  const bulk = async (status: 'approved' | 'rejected') => {
    if (status === 'rejected' && !(await confirmAction({ title: `Reject ${items.length} proposed item${items.length === 1 ? '' : 's'}?`,
      body: `From “${label}”. Rejected items stay in the project history and can be reconsidered later.`, confirmLabel: 'Reject all', danger: true }))) return;
    setBusy(true);
    const ok = await attempt(() => api.bulkKnowledge(projectId, items.map(i => i.id), status));
    setBusy(false);
    if (ok) { toast(status === 'approved' ? `Approved ${items.length}. They join future briefings.` : `Rejected ${items.length}`, 'info'); void loadKb(); }
  };
  return (
    <div className="kb-group">
      <SectionHeader title={label} count={items.length} meta={discussionId && discussionId === current ? 'This chapter' : undefined}
        actions={items.length > 1 ? <>
          <Button size="sm" disabled={busy} onClick={() => void bulk('rejected')}>Reject all</Button>
          <Button variant="primary" size="sm" disabled={busy} onClick={() => void bulk('approved')}>Approve all</Button>
        </> : undefined} />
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
      <Select label="Kind" value={kind} onChange={setKind} options={KIND_OPTIONS} />
      <input className="control" autoFocus value={title} onChange={e => setTitle(e.target.value)} placeholder="Title" aria-label="Title" />
      <textarea className="control" rows={3} value={body} onChange={e => setBody(e.target.value)} placeholder="Details and rationale (Markdown)" aria-label="Details" />
      <div className="row">
        <span className="hint">Items you add are approved.</span>
        <span className="spacer" />
        <Button size="sm" onClick={onDone}>Cancel</Button>
        <Button variant="primary" size="sm" type="submit" disabled={!title.trim()}>Add</Button>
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
  // Opened from a roadmap link: open this card and bring it into view.
  const focused = useStore(s => s.kbFocus === item.id);
  useEffect(() => {
    if (!focused) return;
    setOpen(true);
    const el = document.getElementById(`kb-${item.id}`);
    el?.scrollIntoView({ behavior: scrollMotion(), block: 'center' });
    el?.classList.add('flash');
    const t = setTimeout(() => el?.classList.remove('flash'), 1400);
    clearKbFocus();
    return () => clearTimeout(t);
  }, [focused, item.id]);
  const author = item.proposedBy === 'owner' ? 'You'
    : groupView?.participants.find(p => p.id === item.proposedBy)?.name ?? (item.proposedBy === 'synthesis' ? 'Wrap-up' : 'An agent');

  const setStatus = (status: 'approved' | 'rejected' | 'proposed', msg: string) =>
    void attempt(async () => { await api.updateKnowledge(item.id, { status }); toast(msg, 'info'); });
  const save = async (thenApprove: boolean) => {
    const ok = await attempt(() => api.updateKnowledge(item.id, { title: d.title.trim(), body: d.body, kind: d.kind, ...(thenApprove ? { status: 'approved' as const } : {}) }));
    if (ok) { setEditing(false); toast(thenApprove ? 'Edited and approved' : 'Saved', 'info'); }
  };

  return (
    <article id={`kb-${item.id}`} className={`kb-item ${item.status}`}>
      <header>
        <FileIcon kind={KB_KIND[item.kind]} />
        <LinkButton look="title" className="kb-title" onClick={() => setOpen(v => !v)} aria-expanded={open}>{item.title}</LinkButton>
        {(review || showKind || item.status !== 'approved') && <Tag>{KIND_SINGULAR[item.kind]}</Tag>}
        {item.status !== 'approved' && item.status !== 'proposed' && <Status kind="neutral">{item.status === 'rejected' ? 'Rejected' : 'Superseded'}</Status>}
      </header>
      {editing ? (
        <div className="kb-form">
          <Select label="Kind" value={d.kind} onChange={k => setD({ ...d, kind: k })} options={KIND_OPTIONS} />
          <input className="control" value={d.title} onChange={e => setD({ ...d, title: e.target.value })} aria-label="Title" />
          <textarea className="control" rows={4} value={d.body} onChange={e => setD({ ...d, body: e.target.value })} aria-label="Details" />
          <div className="row">
            <span className="spacer" />
            <Button size="sm" onClick={() => setEditing(false)}>Cancel</Button>
            {item.status === 'proposed'
              ? <Button variant="primary" size="sm" onClick={() => void save(true)}>Save and approve</Button>
              : <Button variant="primary" size="sm" onClick={() => void save(false)}>Save</Button>}
          </div>
        </div>
      ) : open && (
        <>
          {item.body.trim() && <Prose className="kb-body"><Markdown text={item.body} /></Prose>}
          <p className="meta-line">
            <span>{item.status === 'approved' ? `Approved ${item.approvedAt ? timeLabel(item.approvedAt) : ''}` : `Proposed by ${author}`}</span>
            <span>Created {timeLabel(item.createdAt)}</span>
          </p>
          {item.evidence.length > 0 && (
            <div className="evidence">
              <span className="hint">Evidence</span>
              {item.evidence.map((e, n) => e.type === 'message'
                ? <LinkButton key={n} size="sm" onClick={() => void openMessage(e.ref)}>{e.note ? `Message (${e.note})` : 'Message'}</LinkButton>
                : <span key={n} className="hint" data-tip={e.ref}>{e.type}{e.note ? ` (${e.note})` : ''}</span>)}
            </div>
          )}
          {history && (
            <ul className="kb-history">
              {history.map(h => <li key={h.id}><span>{timeLabel(h.at)}</span> <span>{h.action} by {h.actor === 'owner' ? 'you' : h.actor}</span></li>)}
              {!history.length && <li className="hint">No changes recorded.</li>}
            </ul>
          )}
        </>
      )}
      {!editing && (
        <div className="row kb-actions">
          {review ? (
            <>
              <Button size="sm" onClick={() => setStatus('rejected', 'Rejected')}>Reject</Button>
              <Button size="sm" onClick={() => { setEditing(true); setOpen(true); }}>Edit</Button>
              <span className="spacer" />
              <Button size="sm" onClick={() => setStatus('approved', 'Approved. It joins future briefings.')}>Approve</Button>
            </>
          ) : open && (
            <>
              <Button size="sm" onClick={() => setEditing(true)}>Edit</Button>
              <Button size="sm" onClick={() => void attempt(async () => setHistory((await api.knowledgeItem(item.id)).history))}>History</Button>
              {item.status === 'approved' && <Button size="sm" onClick={() => setStatus('proposed', 'Moved back to review')}>Unapprove</Button>}
              {(item.status === 'rejected') && <Button size="sm" onClick={() => setStatus('proposed', 'Moved back to review')}>Reconsider</Button>}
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
    <Dialog size="lg" title="Briefing" onClose={onClose}>
      <p className="hint">
        Built only from approved knowledge and documents; no agent summarises it. Each agent receives it when it starts afresh,
        together with the chapter so far. Agents can still search anything not shown here.
      </p>
      <pre className="briefing" aria-label="Briefing text">{text ?? 'Loading…'}</pre>
    </Dialog>
  );
}
