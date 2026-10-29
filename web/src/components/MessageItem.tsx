import { memo, useState } from 'react';
import type { Message, Participant, Run } from '../types.ts';
import { Avatar, Icon } from './ui.tsx';
import { Markdown } from './Markdown.tsx';
import { REASON_LABEL, timeLabel } from '../lib.ts';
import { api } from '../api.ts';
import { attempt, toast } from '../store.ts';

export function scrollToMessage(id: string) {
  const el = document.getElementById(`m-${id}`);
  if (!el) return;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('flash');
  setTimeout(() => el.classList.remove('flash'), 1400);
}

interface Props {
  m: Message;
  people: Map<string, Participant>;
  byId: Map<string, Message>;
  onReply: (m: Message) => void;
  onEdit: (m: Message) => void;
  discussionActive: boolean;
  hideQuote?: boolean;
}

export const MessageItem = memo(function MessageItem({ m, people, byId, onReply, onEdit, discussionActive, hideQuote }: Props) {
  if (m.kind === 'notice' || m.authorKind === 'system') {
    return <div className="notice" id={`m-${m.id}`} role="status">{m.text}</div>;
  }
  const p = m.participantId ? people.get(m.participantId) : undefined;
  if (m.meta.passed) {
    return <div className="notice subtle" id={`m-${m.id}`}>{p?.name ?? 'Participant'} passed — nothing to add.</div>;
  }
  const owner = m.authorKind === 'owner';
  const cause = m.causeId ? byId.get(m.causeId) : undefined;
  const replyTo = m.replyToId && !hideQuote ? byId.get(m.replyToId) : undefined;
  const auto = !owner && cause?.authorKind === 'agent';
  const toNames = m.targets.map(t => people.get(t)?.name).filter(Boolean) as string[];
  const superseded = !!m.meta.supersededBy;
  const name = owner ? 'You' : p?.name ?? 'Unknown';
  const model = m.meta.modelReported ?? p?.model;

  const copy = () => void navigator.clipboard.writeText(m.text).then(() => toast('Copied', 'info'));
  const canRetry = !owner && (m.status === 'failed' || m.status === 'stopped' || m.status === 'unknown') && discussionActive && !superseded;

  return (
    <article id={`m-${m.id}`} className={`msg ${owner ? 'msg-owner' : 'msg-agent'}${m.kind === 'synthesis' ? ' msg-synthesis' : ''}${superseded ? ' superseded' : ''}`}
      aria-label={`${name}, message ${m.seq}`}>
      {!owner && <Avatar name={name} color={p?.color} />}
      <div className="msg-main">
        <header className="msg-head">
          <span className="msg-name" style={!owner && p ? { color: p.color } : undefined}>{name}</span>
          {!owner && p?.roleTitle && <span className="msg-role">{p.roleTitle}</span>}
          {toNames.length > 0 && <span className="msg-to">→ {toNames.join(', ')}</span>}
          {!owner && model && <span className="chip mono" title="Model that produced this reply">{model}</span>}
          <span className="msg-time" title={new Date(m.createdAt).toLocaleString()}>{timeLabel(m.createdAt)}</span>
          <span className="msg-seq">#{m.seq}</span>
        </header>
        {auto && cause && (
          <button type="button" className="provenance" onClick={() => scrollToMessage(cause.id)}>
            auto · triggered by #{cause.seq} {people.get(cause.participantId ?? '')?.name ?? ''}
          </button>
        )}
        {replyTo && (
          <button type="button" className="reply-quote" onClick={() => scrollToMessage(replyTo.id)}>
            <span className="reply-quote-name">{replyTo.authorKind === 'owner' ? 'You' : people.get(replyTo.participantId ?? '')?.name}</span>
            <span className="reply-quote-text">{replyTo.text.slice(0, 160)}</span>
          </button>
        )}
        <div className={`bubble${m.kind === 'synthesis' ? ' synthesis' : ''}`}>
          {m.kind === 'synthesis' && <div className="synthesis-label">Wrap-up synthesis</div>}
          {m.meta.command
            ? <span className="command-text">{m.text}</span>
            : m.text ? <Markdown text={m.text} /> : <span className="muted">(no text)</span>}
          {m.status !== 'complete' && (
            <div className={`status-line ${m.status}`}>
              {m.status === 'stopped' && 'Stopped before finishing.'}
              {m.status === 'failed' && <>Failed{m.meta.error ? `: ${m.meta.error.message}` : '.'}</>}
              {m.status === 'unknown' && (m.meta.error?.message ?? 'Outcome unknown (interrupted).')}
              {canRetry && <button type="button" className="link-btn" onClick={() => void attempt(() => api.retry(m.id))}>Retry</button>}
            </div>
          )}
        </div>
        <div className="msg-badges">
          {m.meta.settled && <span className="badge ok">settled</span>}
          {m.meta.needsOwner && <span className="badge warn">needs your input</span>}
          {superseded && <span className="badge">{m.meta.supersededBy?.startsWith('run:') ? 'retried' : 'edited'}</span>}
          {m.meta.editOf && <span className="badge">edited</span>}
          {(m.meta.unrouted ?? []).map(u => (
            <span key={u.participantId} className="badge muted">not sent to {people.get(u.participantId)?.name}: {REASON_LABEL[u.reason] ?? u.reason}</span>
          ))}
        </div>
        {(m.meta.pendingTargets ?? []).length > 0 && (
          <div className="pending-row">
            {(m.meta.pendingTargets ?? []).map(pid => (
              <PendingChip key={pid} m={m} pid={pid} from={name} to={people.get(pid)?.name ?? '?'} disabled={!discussionActive} />
            ))}
          </div>
        )}
      </div>
      <div className="msg-actions" role="toolbar" aria-label="Message actions">
        <button type="button" className="icon-btn subtle" onClick={() => onReply(m)} title="Reply" aria-label="Reply"><Icon name="reply" size={14} /></button>
        <button type="button" className="icon-btn subtle" onClick={copy} title="Copy" aria-label="Copy"><Icon name="copy" size={14} /></button>
        {owner && !m.meta.command && discussionActive && !superseded && (
          <button type="button" className="icon-btn subtle" onClick={() => onEdit(m)} title="Edit and resend" aria-label="Edit and resend"><Icon name="edit" size={14} /></button>
        )}
        {canRetry && (
          <button type="button" className="icon-btn subtle" onClick={() => void attempt(() => api.retry(m.id))} title="Retry" aria-label="Retry"><Icon name="retry" size={14} /></button>
        )}
      </div>
    </article>
  );
});

function PendingChip({ m, pid, from, to, disabled }: { m: Message; pid: string; from: string; to: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <button type="button" className="pending-chip" disabled={disabled || busy}
      onClick={async () => { setBusy(true); await attempt(() => api.sendPending(m.id, pid)); setBusy(false); }}>
      <span>{from} asked {to}</span><strong>Send to {to}</strong>
    </button>
  );
}

export function LiveRun({ run, text, p }: { run: Run; text: string | undefined; p?: Participant }) {
  const name = p?.name ?? 'Participant';
  if (run.status === 'awaiting_approval') {
    return (
      <div className="approval-card">
        <Avatar name={name} color={p?.color} size={24} />
        <span>{name} wants to take an automatic turn.</span>
        <button type="button" className="btn small primary" onClick={() => void attempt(() => api.approveRun(run.id))}>Approve</button>
        <button type="button" className="btn small" onClick={() => void attempt(() => api.rejectRun(run.id))}>Skip</button>
      </div>
    );
  }
  if (run.status === 'queued') {
    return (
      <div className="queued-row">
        <span className="typing" aria-hidden="true"><i /><i /><i /></span>
        <span>{name} is {run.kind === 'synthesis' ? 'preparing the synthesis' : 'up next'}{run.automatic ? ' (auto)' : ''}</span>
        <button type="button" className="link-btn small" onClick={() => void attempt(() => api.stopRun(run.id))}>Cancel</button>
      </div>
    );
  }
  return (
    <article className={`msg msg-agent live${run.kind === 'synthesis' ? ' msg-synthesis' : ''}`} aria-live="polite" aria-busy="true">
      <Avatar name={name} color={p?.color} />
      <div className="msg-main">
        <header className="msg-head">
          <span className="msg-name" style={p ? { color: p.color } : undefined}>{name}</span>
          {p?.roleTitle && <span className="msg-role">{p.roleTitle}</span>}
          <span className="chip mono">{run.modelRequested}{run.effort ? ` · ${run.effort}` : ''}</span>
          {run.automatic && <span className="chip">auto</span>}
          {run.kind === 'synthesis' && <span className="chip">synthesis</span>}
        </header>
        <div className={`bubble${run.kind === 'synthesis' ? ' synthesis' : ''}`}>
          {text ? <Markdown text={text} /> : <span className="typing" aria-label={`${name} is thinking`}><i /><i /><i /></span>}
        </div>
      </div>
      <div className="msg-actions visible">
        <button type="button" className="icon-btn subtle" onClick={() => void attempt(() => api.stopRun(run.id))} title="Stop this reply" aria-label="Stop this reply">
          <Icon name="stop" size={14} />
        </button>
      </div>
    </article>
  );
}
