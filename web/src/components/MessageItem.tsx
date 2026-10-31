import type React from 'react';
import { memo, useState, type ReactNode } from 'react';
import type { Message, Participant, Run } from '../types.ts';
import { Avatar, Button, ClaudeStar, Icon, IconButton, Status, LinkButton, ParticipantName, Tag, cx } from '../ui/index.ts';
import { Markdown } from './Markdown.tsx';
import { REASON_LABEL, participantInk, startsWithMention, timeLabel } from '../lib.ts';
import { api } from '../api.ts';
import { attempt, openDocVersion, openMockup, openRoadmapChanges, openWork, toast, useStore } from '../store.ts';
import { ActivityDisclosure, LiveActivity, stopRun } from './Activity.tsx';
import { scrollMotion } from '../theme.ts';

export function scrollToMessage(id: string) {
  const el = document.getElementById(`m-${id}`);
  if (!el) return;
  el.scrollIntoView({ behavior: scrollMotion(), block: 'center' });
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
  // Recorded by the server when the run was launched by agent-to-agent routing; never inferred here.
  const auto = !owner && m.meta.automatic === true;
  const toNames = m.targets.map(t => people.get(t)?.name).filter(Boolean) as string[];
  // Explicit rules: recipients show on agent→agent messages, and on owner messages that don't begin with @mentions.
  const showTo = toNames.length > 0 && (owner ? !m.meta.command && !startsWithMention(m.text) : true);
  const superseded = !!m.meta.supersededBy;
  const name = owner ? 'You' : p?.name ?? 'Unknown';
  // Only what the provider reported for this reply (no fallback to the participant's current settings).
  const model = m.meta.modelReported;
  const edits = m.meta.documentEdits ?? [];
  const roadmap = m.runId ? m.meta.roadmapChanges : undefined;
  const shots = m.meta.mockupEdits ?? [];
  // Stored activity entries for this reply (from the server's count, or what streamed live).
  const activityCount = useStore(s => (m.runId ? s.discussionView?.activity?.[m.runId] : undefined)) ?? 0;

  const copy = () => void navigator.clipboard.writeText(m.text).then(() => toast('Copied', 'info'));
  const canRetry = !owner && (m.status === 'failed' || m.status === 'stopped' || m.status === 'unknown') && discussionActive && !superseded;

  return (
    <article id={`m-${m.id}`} className={`msg ${owner ? 'msg-owner' : 'msg-agent'}${m.kind === 'synthesis' ? ' msg-synthesis' : ''}${superseded ? ' superseded' : ''}`}
      aria-label={`${name}, message ${m.seq}`}>
      {!owner && <Avatar name={name} color={p?.color} />}
      <div className="msg-main">
        <header className="msg-head">
          {!owner && <ParticipantName className="msg-name" color={p?.color}>{name}</ParticipantName>}
          {!owner && p?.roleTitle && <span className="msg-role">{p.roleTitle}</span>}
          {showTo && <span className="msg-to">→ {toNames.join(', ')}</span>}
          {!owner && <span className="msg-time" data-tip={new Date(m.createdAt).toLocaleString()}>{timeLabel(m.createdAt)}</span>}
          {/* Details on hover / keyboard focus only. */}
          <span className="msg-hover">
            {owner && <span className="msg-time" data-tip={new Date(m.createdAt).toLocaleString()}>{timeLabel(m.createdAt)}</span>}
            {!owner && model && <span className="msg-meta" data-tip="Model that produced this reply">{model}</span>}
            {!owner && model && m.meta.effort && <span className="msg-meta" data-tip="Reasoning effort">{m.meta.effort} effort</span>}
            <span className="msg-meta msg-seq">#{m.seq}</span>
            {auto && cause && (
              <LinkButton size="sm" className="provenance" onClick={() => scrollToMessage(cause.id)}>
                Automatic reply to {people.get(cause.participantId ?? '')?.name ?? 'message'} #{cause.seq}
              </LinkButton>
            )}
          </span>
        </header>
        {replyTo && (
          <LinkButton look="block" className="reply-quote" onClick={() => scrollToMessage(replyTo.id)}>
            <span className="reply-quote-name">{replyTo.authorKind === 'owner' ? 'You' : people.get(replyTo.participantId ?? '')?.name}</span>
            <span className="reply-quote-text">{replyTo.text.slice(0, 160)}</span>
          </LinkButton>
        )}
        <div className={`bubble${m.kind === 'synthesis' ? ' synthesis' : ''}`}>
          {m.kind === 'synthesis' && <div className="synthesis-label"><Tag>Wrap-up</Tag></div>}
          {m.meta.command
            ? <span className="command-text">{m.text}</span>
            : m.text ? <Markdown text={m.text} /> : m.status === 'complete' && <span className="muted">(no text)</span>}
          {m.status !== 'complete' && (
            <div className={`status-line ${m.status}`}>
              {m.status === 'stopped' && 'Stopped before finishing.'}
              {m.status === 'failed' && <span>Failed{m.meta.error ? `: ${m.meta.error.message}` : '.'}</span>}
              {m.status === 'unknown' && (m.meta.error?.message ?? 'Outcome unknown (interrupted).')}
              {canRetry && <Button size="sm" onClick={() => void attempt(() => api.retry(m.id))}>Retry</Button>}
            </div>
          )}
        </div>
        {!owner && m.runId && activityCount > 0 && <ActivityDisclosure runId={m.runId} count={activityCount} />}
        {(edits.length > 0 || roadmap || shots.length > 0) && (
          <div className="doc-edits">
            {edits.map(e => (
              <EditChip key={e.versionId} label={<>{e.created ? 'Created' : 'Edited'} <strong>{e.title}</strong></>}
                text={`${e.created ? 'Created' : 'Edited'} ${e.title}`} version={`version ${e.number}`}
                tip="Show what changed in this version" onClick={() => void openDocVersion(e.artifactId, e.versionId)} />
            ))}
            {shots.map(x => (
              <EditChip key={`${x.documentId}:${x.screen}:${x.version}`} kind="mockup"
                label={<>{x.created ? 'Mockup' : 'Updated mockup'} <strong>{x.title}</strong></>}
                text={`${x.created ? 'Mockup' : 'Updated mockup'} ${x.title}`} version={`v${x.version}`}
                tip="Open this screen in Mockups" onClick={() => openMockup(x.documentId, x.screen, x.version)} />
            ))}
            {roadmap && (
              <EditChip kind="roadmap" label={<>Roadmap: {roadmap.summary}</>} text={`Roadmap: ${roadmap.summary}`}
                tip="Show these changes on the roadmap" onClick={() => openRoadmapChanges(m.runId!, roadmap.count)} />
            )}
          </div>
        )}
        <div className="msg-badges">
          {m.meta.askedCto && <Status kind="neutral" tip="The CTO answers in this thread">Sent to the CTO</Status>}
          {m.meta.cto && <LinkButton size="sm" onClick={() => openWork()}>Open Work</LinkButton>}
          {m.meta.settled && <Status kind="approved" dot>Settled</Status>}
          {m.meta.needsOwner && <Status kind="review" dot>Needs your input</Status>}
          {superseded && <Status kind="neutral">{m.meta.supersededBy?.startsWith('run:') ? 'Retried' : 'Edited'}</Status>}
          {m.meta.editOf && <Status kind="neutral">Edited</Status>}
          {(m.meta.unrouted ?? []).map(u => (
            <Status key={u.participantId} kind="neutral">Not sent to {people.get(u.participantId)?.name}: {REASON_LABEL[u.reason] ?? u.reason}</Status>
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
        <IconButton label="Reply" icon="reply" size="sm" onClick={() => onReply(m)} />
        <IconButton label="Copy" icon="copy" size="sm" onClick={copy} />
        {owner && !m.meta.command && discussionActive && !superseded && (
          <IconButton label="Edit and resend" icon="edit" size="sm" onClick={() => onEdit(m)} />
        )}
        {canRetry && (
          <IconButton label="Retry" icon="retry" size="sm" onClick={() => void attempt(() => api.retry(m.id))} />
        )}
      </div>
    </article>
  );
});

function PendingChip({ m, pid, from, to, disabled }: { m: Message; pid: string; from: string; to: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <div className="pending">
      <span>{from} asked {to} a question.</span>
      <Button size="sm" disabled={disabled} loading={busy}
        onClick={async () => { setBusy(true); await attempt(() => api.sendPending(m.id, pid)); setBusy(false); }}>Send to {to}</Button>
    </div>
  );
}

export function LiveRun({ run, text, p }: { run: Run; text: string | undefined; p?: Participant }) {
  const name = p?.name ?? 'Participant';
  if (run.status === 'awaiting_approval') {
    return (
      <div className="approval-row">
        <Avatar name={name} color={p?.color} size={24} />
        <span>{name} wants to take an automatic turn.</span>
        <Button variant="primary" size="sm" onClick={() => void attempt(() => api.approveRun(run.id))}>Approve</Button>
        <Button size="sm" onClick={() => void attempt(() => api.rejectRun(run.id))}>Skip</Button>
      </div>
    );
  }
  if (run.status === 'queued') {
    return (
      <div className="queued-row">
        <span className="typing" aria-hidden="true"><i /><i /><i /></span>
        <span>{name} is {run.kind === 'synthesis' ? 'preparing the synthesis' : 'up next'}{run.automatic ? ' (auto)' : ''}</span>
        <Button size="sm" onClick={() => void attempt(() => api.stopRun(run.id))}>Cancel</Button>
      </div>
    );
  }
  return (
    <article className={`msg msg-agent live${run.kind === 'synthesis' ? ' msg-synthesis' : ''}`} aria-live="polite" aria-busy="true">
      <Avatar name={name} color={p?.color} />
      <div className="msg-main">
        <header className="msg-head">
          <ParticipantName className="msg-name" color={p?.color} tip={`${run.modelRequested}${run.effort ? `, ${run.effort} effort` : ''}`}>{name}</ParticipantName>
          {p?.roleTitle && <span className="msg-role">{p.roleTitle}</span>}
          {run.automatic && <span className="msg-meta">Automatic</span>}
          {run.kind === 'synthesis' && <span className="msg-meta">Writing the wrap-up</span>}
        </header>
        <LiveActivity runId={run.id} onStop={stopRun(run.id)} />
        <div className={`bubble${run.kind === 'synthesis' ? ' synthesis' : ''}`}>
          {text ? <Markdown text={text} />
            : p?.provider === 'claude-cli' ? <ClaudeStar color={participantInk(p.color)} label={`${name} is thinking`} />
              : <span className="typing" aria-label={`${name} is thinking`}><i /><i /><i /></span>}
        </div>
      </div>
      <div className="msg-actions visible">
        <IconButton label="Stop this reply" icon="stop" size="sm" onClick={() => void attempt(() => api.stopRun(run.id))} />
      </div>
    </article>
  );
}

/**
 * A change a reply made (document version, mockup version, roadmap changes), as one chip. Always one row (Grid rule:
 * heights are whole rows): the label is cut with … and shown in full in the tooltip; the version never hides.
 */
function EditChip({ kind = 'doc', label, text, version, tip, onClick }: {
  kind?: 'doc' | 'mockup' | 'roadmap'; label: ReactNode; text: string; version?: string; tip: string; onClick: () => void;
}) {
  return (
    <LinkButton look="block" className={cx('doc-chip', kind !== 'doc' && `${kind === 'roadmap' ? 'rm' : 'mk'}-chip`)} onClick={onClick}
      data-tip={`${text}${version ? ` · ${version}` : ''} — ${tip}`} aria-label={`${text}${version ? `, ${version}` : ''}. ${tip}`}>
      <span className="doc-chip-text">{label}</span>
      {version && <span className="doc-chip-version">{version}</span>}
    </LinkButton>
  );
}
