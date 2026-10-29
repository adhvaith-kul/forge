// C2: Finish = wrap up (if needed) → review what came out → approve selected & end, in one sheet.
// All states come from explicit server fields: discussion.status, discussion.synthesisMessageId, the synthesis message
// status/error, and GET /projects/:id/review. Nothing is inferred from message text.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { attempt, loadReview, refreshGroup, scheduleRefetch, toast, useStore } from '../store.ts';
import type { KbItem, ReviewDocument } from '../types.ts';
import { Icon, Modal } from './ui.tsx';
import { Markdown } from './Markdown.tsx';
import { DiffView } from './DiffView.tsx';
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
  const [sawWrapping, setSawWrapping] = useState(false);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [requestSeq, setRequestSeq] = useState(0);
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const [rejected, setRejected] = useState<Set<string>>(new Set());
  const [skipDoc, setSkipDoc] = useState(false);
  const [busy, setBusy] = useState(false);
  const started = useRef(false);

  const requestWrap = async (from: string | null) => {
    if (!d) return;
    setBaseline(from);
    setRequestSeq(view?.messages.at(-1)?.seq ?? 0);
    setSawWrapping(false);
    setRequestError(null);
    try {
      await api.wrap(d.id);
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
    if (d.status === 'wrapping') { setBaseline(d.synthesisMessageId); setRequested(true); setSawWrapping(true); return; }
    if (!d.synthesisMessageId) void requestWrap(null);
    else setBaseline(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d?.id]);

  useEffect(() => { if (projectId) void loadReview().catch(() => {}); }, [projectId, d?.synthesisMessageId]);
  // The server sets status 'wrapping' when it accepts the request; it returns to 'active' when the wrap-up ends.
  useEffect(() => { if (requested && d?.status === 'wrapping') setSawWrapping(true); }, [requested, d?.status]);

  if (!view || !d) return null;
  const synthId = d.synthesisMessageId;
  const waiting = baseline !== undefined && requested && synthId === baseline;
  const writing = waiting && !(sawWrapping && d.status !== 'wrapping');
  // The wrap-up we asked for ended without producing a new synthesis (failed or stopped): status went back from
  // 'wrapping' while the synthesis id did not change. Or the request itself was refused.
  const failed = (waiting && sawWrapping && d.status !== 'wrapping') || !!requestError;
  const synthesis = synthId ? view.messages.find(m => m.id === synthId) : undefined;
  if (synthId && !synthesis) scheduleRefetch(100);
  const failedMsg = failed
    ? [...view.messages].reverse().find(m => m.kind === 'synthesis' && m.status !== 'complete' && m.seq > requestSeq)
    : undefined;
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
    toast(`Discussion finished${n ? ` — ${n} item${n === 1 ? '' : 's'} approved` : ''}${res.remaining ? `; ${res.remaining} left for later review` : ''}.`, 'info');
    await refreshGroup();
    onClose();
  };
  const endWithoutReview = async () => {
    if (!confirm('End this discussion without approving anything? Proposed items stay in the Review tab.')) return;
    const ok = await attempt(() => api.end(d.id));
    if (ok) { await refreshGroup(); onClose(); }
  };

  const footer = writing || failed || !synthesis ? (
    <>
      {failed && <button type="button" className="btn ghost" onClick={() => void endWithoutReview()}>End without review</button>}
      <span className="spacer" />
      <button type="button" className="btn ghost" onClick={onClose}>Close</button>
      {failed && <button type="button" className="btn primary" onClick={() => void requestWrap(synthId)}>Retry wrap-up</button>}
    </>
  ) : (
    <>
      <span className="muted small">{approveIds.length + (approveVersionId ? 1 : 0)} selected{rejectIds.length ? ` · ${rejectIds.length} to reject` : ''}</span>
      <span className="spacer" />
      <button type="button" className="btn ghost" onClick={onClose}>Cancel</button>
      <button type="button" className="btn primary" disabled={busy} onClick={() => void finish()}>Approve selected & end</button>
    </>
  );

  return (
    <Modal wide title={`Finish — ${d.topic || 'discussion'}`} onClose={onClose} footer={footer}>
      {writing || (!synthesis && !failed) ? (
        <div className="finish-writing" role="status">
          <span className="typing" aria-hidden="true"><i /><i /><i /></span>
          <div>
            <strong>Writing the wrap-up…</strong>
            <p className="muted small">Replies already running finish first; no further debate starts. The synthesis and the knowledge it proposes will appear here for your review.</p>
          </div>
        </div>
      ) : failed ? (
        <div className="finish-failed" role="alert">
          <strong>The wrap-up didn't complete.</strong>
          <p className="small">{requestError ?? failedMsg?.meta.error?.message ?? (failedMsg?.status === 'stopped' ? 'It was stopped before finishing.' : 'It was stopped before a synthesis was written.')}</p>
        </div>
      ) : (
        <div className="finish-review">
          {continued && (
            <div className="banner subtle">
              <span>The discussion continued after this wrap-up.</span>
              <span className="spacer" />
              <button type="button" className="btn small" onClick={() => void requestWrap(synthId)}>Write a new wrap-up</button>
            </div>
          )}
          <section className="finish-synthesis">
            <h3 className="section-title">Wrap-up</h3>
            <div className="bubble synthesis"><Markdown text={synthesis!.text} /></div>
          </section>

          <section>
            <h3 className="section-title">Document</h3>
            {doc ? <DocChoice doc={doc} checked={!skipDoc} onToggle={() => setSkipDoc(v => !v)} />
              : <p className="muted small">{view.document ? 'The current version is already approved.' : 'This discussion has no document.'}</p>}
          </section>

          <section>
            <h3 className="section-title">Knowledge proposed in this discussion <span className="muted">({knowledge.length})</span></h3>
            {!knowledge.length && <p className="muted small">Nothing proposed.</p>}
            <ul className="finish-list">
              {knowledge.map(i => (
                <KnowledgeChoice key={i.id} item={i} author={author(i.proposedBy)} checked={!unticked.has(i.id) && !rejected.has(i.id)}
                  rejected={rejected.has(i.id)}
                  onToggle={() => setUnticked(s => { const n = new Set(s); if (n.has(i.id)) n.delete(i.id); else n.add(i.id); return n; })}
                  onReject={() => setRejected(s => { const n = new Set(s); if (n.has(i.id)) n.delete(i.id); else n.add(i.id); return n; })} />
              ))}
            </ul>
            <p className="muted small">Unticked items stay proposed in the Review tab. Approved items join the briefing for future discussions.</p>
          </section>
        </div>
      )}
    </Modal>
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
      <label className="check">
        <input type="checkbox" checked={checked} onChange={onToggle} />
        <span>Approve <strong>{doc.document.title}</strong> v{doc.head.number}</span>
      </label>
      <span className="muted small">{doc.approved ? `last approved v${doc.approved.number}` : 'never approved'}</span>
      <button type="button" className="link-btn small" aria-expanded={open} onClick={() => setOpen(v => !v)}>
        {open ? 'Hide changes' : doc.approved ? `View changes since v${doc.approved.number}` : 'View document'}
      </button>
      {open && (diff ? <div className="finish-diff"><DiffView before={diff.before} after={diff.after} /></div> : <p className="muted small">Loading…</p>)}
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
      <label className="check">
        <input type="checkbox" checked={checked} disabled={rejected} onChange={onToggle} />
        <span className="chip">{label}</span>
        <span className="finish-item-title">{item.title}</span>
      </label>
      <span className="muted small">by {author}</span>
      {item.body.trim() && (
        <button type="button" className="link-btn small" aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Less' : 'Details'}</button>
      )}
      <button type="button" className={`link-btn small${rejected ? '' : ' danger-text'}`} onClick={onReject}>
        {rejected ? 'Undo reject' : <><Icon name="close" size={11} /> Reject</>}
      </button>
      {open && <div className="kb-body"><Markdown text={item.body} /></div>}
    </li>
  );
}
