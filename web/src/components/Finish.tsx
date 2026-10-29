// C2: Finish = wrap up (if needed) → review what came out → approve selected & end, in one sheet.
// All states come from explicit server fields: discussion.status, discussion.synthesisMessageId, discussion.wrapError
// and GET /projects/:id/review. Nothing is inferred from message text.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { attempt, loadReview, markWrapAccepted, refreshGroup, scheduleRefetch, toast, useStore } from '../store.ts';
import type { KbItem, ReviewDocument } from '../types.ts';
import { Banner, Button, Checkbox, Dialog, confirmAction, cx } from '../ui/index.ts';
import { Markdown } from './Markdown.tsx';
import { ChangesView } from './Changes.tsx';
import { KIND_SINGULAR } from './Knowledge.tsx';

export function FinishSheet({ onClose }: { onClose: () => void }) {
  const view = useStore(s => s.discussionView);
  const review = useStore(s => s.review);
  const projectId = useStore(s => s.paneProjectId);
  const groupView = useStore(s => s.groupView);
  const d = view?.discussion;
  // The synthesis id we are waiting to replace (null = none yet). Set when this sheet requests a wrap-up.
  const [baseline, setBaseline] = useState<string | null | undefined>(undefined);
  const [requested, setRequested] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [rejected, setRejected] = useState<Set<string>>(new Set());
  const [skipDoc, setSkipDoc] = useState(false);
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  const requestWrap = async (from: string | null) => {
    if (!d) return;
    setBaseline(from);
    setRequestError(null);
    try {
      await api.wrap(d.id);
      // The server cleared wrapError and entered 'wrapping' when it accepted the request; any wrapError seen from
      // now on belongs to this wrap-up.
      markWrapAccepted(d.id);
      setRequested(true);
    } catch (e) {
      setRequested(false);
      setRequestError((e as Error).message);
    }
  };

  // On open: request a wrap-up only when the discussion has none and none is being written.
  useEffect(() => {
    if (!d || started.current) return;
    started.current = true;
    if (d.status === 'wrapping') { setBaseline(d.synthesisMessageId); setRequested(true); return; }
    if (!d.synthesisMessageId) void requestWrap(null);
    else setBaseline(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.id]);

  useEffect(() => { if (projectId) void loadReview().catch(() => {}); }, [projectId, d?.synthesisMessageId]);

  if (!view || !d) return null;
  const synthId = d.synthesisMessageId;
  const waiting = baseline !== undefined && requested && synthId === baseline;
  // Failure is recorded by the server on the discussion (wrapError), and only once the wrap-up is no longer running.
  const failed = !!requestError || (waiting && d.status !== 'wrapping' && !!d.wrapError);
  const writing = waiting && !failed;
  const synthesis = synthId ? view.messages.find(m => m.id === synthId) : undefined;
  if (synthId && !synthesis) scheduleRefetch(100);
  // Explicit rule: the discussion continued after this wrap-up if any chat message has a higher sequence number.
  const continued = !!synthesis && view.messages.some(m => m.seq > synthesis.seq && m.kind === 'chat' && !m.meta.passed);

  const knowledge = (review?.knowledge ?? []).filter(i => i.discussionId === d.id);
  const doc: ReviewDocument | undefined = (review?.documents ?? []).find(x => x.document.discussionId === d.id);
  const approveIds = knowledge.filter(i => !unticked.has(i.id) && !rejected.has(i.id)).map(i => i.id);
  const rejectIds = knowledge.filter(i => rejected.has(i.id)).map(i => i.id);
  const approveVersionId = doc && !skipDoc ? doc.head.id : null;
  const author = (pid: string) => pid === 'owner' ? 'You' : groupView?.participants.find(p => p.id === pid)?.name ?? 'A participant';

  const finish = async () => {
    setBusy(true);
    const res = await attempt(() => api.finish(d.id, { approveKnowledge: approveIds, rejectKnowledge: rejectIds, approveVersionId }));
    setBusy(false);
    if (!res) return;
    const n = approveIds.length + (approveVersionId ? 1 : 0);
    toast(`Discussion finished.${n ? ` Approved ${n} item${n === 1 ? '' : 's'}.` : ''}${res.remaining ? ` ${res.remaining} left in Review.` : ''}`, 'info');
    await refreshGroup();
    onClose();
  };
  const endWithoutReview = async () => {
    if (!(await confirmAction({ title: 'End without approving anything?', confirmLabel: 'End discussion', danger: true,
      body: 'The transcript stays and nothing is approved. Proposed items stay in the Review tab.' }))) return;
    const ok = await attempt(() => api.end(d.id));
    if (ok) { await refreshGroup(); onClose(); }
  };

  const footer = writing || failed || !synthesis ? (
    <>
      {failed && <Button variant="ghost" onClick={() => void endWithoutReview()}>End without review</Button>}
      <span className="spacer" />
      <Button variant="ghost" onClick={onClose}>Close</Button>
      {failed && <Button variant="primary" onClick={() => void requestWrap(synthId)}>Retry wrap-up</Button>}
    </>
  ) : (
    <>
      <span className="hint">{approveIds.length + (approveVersionId ? 1 : 0)} selected{rejectIds.length ? `, ${rejectIds.length} to reject` : ''}</span>
      <span className="spacer" />
      <Button variant="ghost" onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={busy} onClick={() => void finish()}>Approve selected & end</Button>
    </>
  );

  return (
    <Dialog variant="sheet" size="lg" label="Finish discussion" onClose={onClose} footer={footer}
      title={<>Finish discussion<span className="dialog-sub">{d.topic || 'Untitled discussion'}</span></>}>
      {writing || (!synthesis && !failed) ? (
        <div className="finish-writing" role="status">
          <span className="typing" aria-hidden="true"><i /><i /><i /></span>
          <div>
            <strong>Writing the wrap-up…</strong>
            <p className="hint">Replies already running finish first, and no further debate starts. The wrap-up and the knowledge it proposes appear here for your review.</p>
          </div>
        </div>
      ) : failed ? (
        <Banner tone="danger"><strong>The wrap-up didn't complete.</strong> {requestError ?? d.wrapError} Retry it, or end without review.</Banner>
      ) : (
        <div className="finish-review">
          {continued && (
            <Banner tone="info" actions={<Button size="sm" onClick={() => void requestWrap(synthId)}>Write a new wrap-up</Button>}>
              The discussion continued after this wrap-up.
            </Banner>
          )}
          <section className="finish-synthesis">
            <h3 className="section-title">Wrap-up</h3>
            <div className="synthesis-block"><Markdown text={synthesis!.text} /></div>
          </section>

          <section>
            <h3 className="section-title">Document</h3>
            {doc ? <DocChoice doc={doc} checked={!skipDoc} onToggle={() => setSkipDoc(v => !v)} />
              : <p className="hint">{view.document ? 'The current version is already approved.' : 'This discussion has no document.'}</p>}
          </section>

          <section>
            <h3 className="section-title">Knowledge proposed in this discussion <span className="hint num">{knowledge.length}</span></h3>
            {!knowledge.length && <p className="hint">Nothing proposed.</p>}
            <ul className="finish-list">
              {knowledge.map(i => (
                <KnowledgeChoice key={i.id} item={i} author={author(i.proposedBy)} checked={!unticked.has(i.id) && !rejected.has(i.id)}
                  rejected={rejected.has(i.id)}
                  onToggle={() => setUnticked(s => { const n = new Set(s); if (n.has(i.id)) n.delete(i.id); else n.add(i.id); return n; })}
                  onReject={() => setRejected(s => { const n = new Set(s); if (n.has(i.id)) n.delete(i.id); else n.add(i.id); return n; })} />
              ))}
            </ul>
            <p className="hint">Unticked items stay in the Review tab. Approved items join the briefing for future discussions.</p>
          </section>
        </div>
      )}
    </Dialog>
  );
}

function DocChoice({ doc, checked, onToggle }: { doc: ReviewDocument; checked: boolean; onToggle: () => void }) {
  const [diff, setDiff] = useState<{ before: string; after: string } | null>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open || diff) return;
    void attempt(async () => {
      const head = await api.version(doc.document.id, doc.head.id);
      const base = doc.approved ? await api.version(doc.document.id, doc.approved.id) : null;
      setDiff({ before: base?.content ?? '', after: head.content ?? '' });
    });
  }, [open, diff, doc]);
  return (
    <div className="finish-doc">
      <Checkbox checked={checked} onChange={onToggle} label={<>Approve <strong>{doc.document.title}</strong>, version {doc.head.number}</>}
        description={doc.approved ? `Version ${doc.approved.number} is the last approved version.` : 'Never approved.'} />
      <Button variant="link" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        {open ? 'Hide' : doc.approved ? 'Show changes' : 'View document'}
      </Button>
      {open && (diff ? <div className="review-preview">{doc.approved
        ? <ChangesView approved={diff.before} head={diff.after} />
        : <div className="doc-prose"><Markdown text={diff.after} /></div>}</div> : <p className="hint">Loading…</p>)}
    </div>
  );
}

function KnowledgeChoice({ item, author, checked, rejected, onToggle, onReject }: {
  item: KbItem; author: string; checked: boolean; rejected: boolean; onToggle: () => void; onReject: () => void;
}) {
  const [open, setOpen] = useState(false);
  const label = useMemo(() => KIND_SINGULAR[item.kind], [item.kind]);
  return (
    <li className={`finish-item${rejected ? ' rejected' : ''}`}>
      <Checkbox checked={checked} disabled={rejected} onChange={onToggle}
        label={<span className="finish-item-title">{item.title}</span>}
        description={<span className="meta-line"><span>{label}</span><span>Proposed by {author}</span></span>} />
      <span className="finish-item-actions">
        {item.body.trim() && (
          <Button variant="link" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Less' : 'Details'}</Button>
        )}
        <Button variant="link" size="sm" className={cx(!rejected && 'is-danger')} onClick={onReject}>{rejected ? 'Undo reject' : 'Reject'}</Button>
      </span>
      {open && <div className="kb-body"><Markdown text={item.body} /></div>}
    </li>
  );
}
