// D1: one Review inbox — every unapproved document version and proposed knowledge item in the project,
// grouped by the discussion it came from. The list is computed by the server (GET /projects/:id/review).
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { attempt, loadKb, loadReview, openDocVersion, toast, useStore } from '../store.ts';
import type { KbItem, ReviewDocument } from '../types.ts';
import { timeLabel } from '../lib.ts';
import { ChangesView } from './Changes.tsx';
import { Markdown } from './Markdown.tsx';
import { KbCard } from './Knowledge.tsx';

interface Group { key: string; discussionId: string | null; label: string; documents: ReviewDocument[]; knowledge: KbItem[] }

export function ReviewTab() {
  const review = useStore(s => s.review);
  const projectId = useStore(s => s.paneProjectId);
  const current = useStore(s => s.selectedDiscussionId);
  useEffect(() => { void loadReview().catch(() => {}); }, [projectId]);
  if (!review) return <div className="docs-body"><p className="muted small">Loading…</p></div>;

  const groups = new Map<string, Group>();
  const group = (discussionId: string | null, topic: string | null | undefined) => {
    const key = discussionId ?? 'none';
    if (!groups.has(key)) groups.set(key, { key, discussionId, label: discussionId ? topic || 'Discussion' : 'Added outside a discussion', documents: [], knowledge: [] });
    return groups.get(key)!;
  };
  for (const d of review.documents) group(d.document.discussionId, d.document.discussionTopic).documents.push(d);
  for (const k of review.knowledge) group(k.discussionId, k.discussionTopic).knowledge.push(k);
  // The open discussion first; the rest in the server's order.
  const list = [...groups.values()].sort((a, b) => (b.discussionId === current ? 1 : 0) - (a.discussionId === current ? 1 : 0));

  return (
    <div className="docs-body review">
      <p className="muted small review-intro">
        Nothing here counts as decided until you approve it. Approved document versions and knowledge go into the briefing for future discussions.
      </p>
      {list.length === 0 && (
        <div className="docs-empty">
          <p><strong>Nothing waiting for review</strong></p>
          <p className="muted small">Document versions written by participants and knowledge they propose appear here.</p>
        </div>
      )}
      {list.map(g => <ReviewSection key={g.key} g={g} projectId={projectId!} isCurrent={g.discussionId === current} />)}
    </div>
  );
}

function ReviewSection({ g, projectId, isCurrent }: { g: Group; projectId: string; isCurrent: boolean }) {
  const [busy, setBusy] = useState(false);
  const approveAll = async () => {
    setBusy(true);
    const ok = await attempt(() => api.bulkKnowledge(projectId, g.knowledge.map(i => i.id), 'approved'));
    setBusy(false);
    if (ok) { toast(`Approved ${g.knowledge.length} — included in future briefings`, 'info'); void loadKb(); void loadReview(); }
  };
  const rejectAll = async () => {
    if (!confirm(`Reject all ${g.knowledge.length} proposed item${g.knowledge.length === 1 ? '' : 's'} from “${g.label}”?`)) return;
    setBusy(true);
    const ok = await attempt(() => api.bulkKnowledge(projectId, g.knowledge.map(i => i.id), 'rejected'));
    setBusy(false);
    if (ok) { toast(`Rejected ${g.knowledge.length}`, 'info'); void loadKb(); void loadReview(); }
  };
  return (
    <section className="review-group">
      <header className="review-group-head">
        <span className="kb-group-name">{g.label}{isCurrent ? ' (this discussion)' : ''}</span>
        <span className="muted small">{g.documents.length + g.knowledge.length}</span>
      </header>
      {g.documents.map(d => <DocReviewCard key={d.document.id} d={d} />)}
      {g.knowledge.length > 0 && (
        <div className="review-kb">
          <div className="kb-group-head">
            <span className="muted small">Knowledge ({g.knowledge.length})</span>
            <span className="spacer" />
            {g.knowledge.length > 1 && <>
              <button type="button" className="btn small ghost" disabled={busy} onClick={() => void rejectAll()}>Reject all</button>
              <button type="button" className="btn small primary" disabled={busy} onClick={() => void approveAll()}>Approve all</button>
            </>}
          </div>
          {g.knowledge.map(i => <KbCard key={i.id} item={i} review />)}
        </div>
      )}
    </section>
  );
}

function DocReviewCard({ d }: { d: ReviewDocument }) {
  const groupView = useStore(s => s.groupView);
  const [open, setOpen] = useState(false);
  const [diff, setDiff] = useState<{ before: string; after: string } | null>(null);
  useEffect(() => {
    if (!open || diff) return;
    void attempt(async () => {
      const head = await api.version(d.document.id, d.head.id);
      const base = d.approved ? await api.version(d.document.id, d.approved.id) : null;
      setDiff({ before: base?.content ?? '', after: head.content ?? '' });
    });
  }, [open, diff, d]);
  const who = d.head.authorKind === 'owner' ? 'You' : groupView?.participants.find(p => p.id === d.head.participantId)?.name ?? 'A participant';
  const approve = () => void attempt(async () => {
    await api.approveVersion(d.document.id, d.head.id);
    toast(`Approved ${d.document.title} v${d.head.number}`, 'info');
    void loadReview();
  });
  return (
    <article className="kb-item review-doc">
      <header>
        <span className="chip">Document</span>
        <button type="button" className="kb-title" onClick={() => void openDocVersion(d.document.id, d.head.id)} title="Open in the Documents tab">
          {d.document.title}
        </button>
      </header>
      <p className="kb-meta muted small">
        v{d.head.number} by {who} · {timeLabel(d.head.createdAt)} · {d.approved ? `last approved v${d.approved.number}` : 'never approved'}
        {d.head.note ? ` — ${d.head.note}` : ''}
      </p>
      {open && (diff ? <div className="finish-diff">{d.approved
        ? <ChangesView approved={diff.before} head={diff.after} />
        : <Markdown text={diff.after} />}</div> : <p className="muted small">Loading…</p>)}
      <div className="row kb-actions">
        <button type="button" className="btn small ghost" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? 'Hide changes' : d.approved ? `Changes since v${d.approved.number}` : 'View document'}
        </button>
        <span className="spacer" />
        <button type="button" className="btn small primary" onClick={approve}>Approve v{d.head.number}</button>
      </div>
    </article>
  );
}
