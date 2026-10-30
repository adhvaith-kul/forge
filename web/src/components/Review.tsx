// D1: one Review inbox — every unapproved document version and proposed knowledge item in the project,
// grouped by the discussion it came from. The list is computed by the server (GET /projects/:id/review).
import { useEffect, useState } from 'react';
import { api } from '../api.ts';
import { attempt, loadKb, loadReview, openDocVersion, openWork, toast, useStore } from '../store.ts';
import type { KbItem, ReviewDocument } from '../types.ts';
import { timeLabel } from '../lib.ts';
import { ChangesView } from './Changes.tsx';
import { Markdown } from './Markdown.tsx';
import { KbCard } from './Knowledge.tsx';
import { QuestionCard } from './Work.tsx';
import { MergeCardView } from './Merge.tsx';
import { Button, EmptyState, Icon, confirmAction } from '../ui/index.ts';

interface Group { key: string; discussionId: string | null; label: string; documents: ReviewDocument[]; knowledge: KbItem[] }

export function ReviewTab() {
  const review = useStore(s => s.review);
  const projectId = useStore(s => s.paneProjectId);
  const current = useStore(s => s.selectedDiscussionId);
  const tickets = useStore(s => s.work?.tickets ?? undefined);
  useEffect(() => { void loadReview().catch(() => {}); }, [projectId]);
  if (!review) return <div className="docs-body"><p className="hint">Loading…</p></div>;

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
      <p className="hint review-intro">
        Nothing here counts as decided until you approve it. Approved document versions and knowledge go into the briefing for future discussions.
      </p>
      {(review.questions ?? []).length > 0 && (
        <section className="review-group">
          <header className="review-group-head">
            <span className="kb-group-name">Questions from the CTO</span>
            <span className="spacer" />
            <Button variant="link" size="sm" onClick={() => openWork()}>Open Work</Button>
            <span className="hint num">{review.questions!.length}</span>
          </header>
          {review.questions!.map(q => <QuestionCard key={q.id} q={q} tickets={tickets} />)}
        </section>
      )}
      {(review.merges ?? []).length > 0 && (
        <section className="review-group">
          <header className="review-group-head">
            <span className="kb-group-name">Merges waiting for you</span>
            <span className="spacer" />
            <Button variant="link" size="sm" onClick={() => openWork()}>Open Work</Button>
            <span className="hint num">{review.merges!.length}</span>
          </header>
          {review.merges!.map(m => <MergeCardView key={m.id} m={m} />)}
        </section>
      )}
      {list.length === 0 && !(review.questions ?? []).length && !(review.merges ?? []).length && (
        <EmptyState icon="doc" title="Nothing to review">
          Document versions written by participants, and knowledge they propose, appear here.
        </EmptyState>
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
    if (!(await confirmAction({ title: `Reject ${g.knowledge.length} proposed item${g.knowledge.length === 1 ? '' : 's'}?`,
      body: `From “${g.label}”. Rejected items stay in the project history and can be reconsidered later.`, confirmLabel: 'Reject all', danger: true }))) return;
    setBusy(true);
    const ok = await attempt(() => api.bulkKnowledge(projectId, g.knowledge.map(i => i.id), 'rejected'));
    setBusy(false);
    if (ok) { toast(`Rejected ${g.knowledge.length}`, 'info'); void loadKb(); void loadReview(); }
  };
  return (
    <section className="review-group">
      <header className="review-group-head">
        <span className="kb-group-name">{g.label}</span>
        {isCurrent && <span className="hint">This discussion</span>}
        <span className="spacer" />
        <span className="hint num">{g.documents.length + g.knowledge.length}</span>
      </header>
      {g.documents.map(d => <DocReviewCard key={d.document.id} d={d} />)}
      {g.knowledge.length > 0 && (
        <div className="review-kb">
          <div className="kb-group-head">
            <span className="subhead">Knowledge</span>
            <span className="spacer" />
            {g.knowledge.length > 1 && <>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void rejectAll()}>Reject all</Button>
              <Button variant="primary" size="sm" disabled={busy} onClick={() => void approveAll()}>Approve all</Button>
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
    toast('Approved', 'info');
    void loadReview();
  });
  return (
    <article className="kb-item review-doc">
      <header>
        <Icon name="doc" size={14} />
        <button type="button" className="kb-title" onClick={() => void openDocVersion(d.document.id, d.head.id)} data-tip="Open in the Documents tab">
          {d.document.title}
        </button>
      </header>
      <p className="meta-line">
        <span>Version {d.head.number} by {who}</span><span>{timeLabel(d.head.createdAt)}</span>
        <span>{d.approved ? `Version ${d.approved.number} is approved` : 'Never approved'}</span>
      </p>
      {d.head.note && <p className="hint">{d.head.note}</p>}
      {open && (diff ? <div className="review-preview">{d.approved
        ? <ChangesView approved={diff.before} head={diff.after} />
        : <div className="doc-prose"><Markdown text={diff.after} /></div>}</div> : <p className="hint">Loading…</p>)}
      <div className="row kb-actions">
        <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? 'Hide' : d.approved ? 'Show changes' : 'View document'}
        </Button>
        <span className="spacer" />
        <Button size="sm" onClick={approve}>Approve version</Button>
      </div>
    </article>
  );
}
