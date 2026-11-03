import { memo, useState, type ReactNode } from 'react';
import { ImageThumb, ImageViewer, type ViewedImage } from './ImageViewer.tsx';
import { isImageMime } from '../uploads.ts';
import { ModelName } from './ModelName.tsx';
import { useModelName } from '../catalogs.ts';
import type { Attachment, Message, Participant, Run } from '../types.ts';
import { RoleMark, Button, ClaudeStar, Collapsible, FileIcon, Icon, IconButton, Status, LinkButton, ParticipantName, Prose, Tag, cx } from '../ui/index.ts';
import { docKind, sourceKind } from '../fileIcons.ts';
import { Markdown } from './Markdown.tsx';
import { REASON_LABEL, fileSize, participantInk, startsWithMention, timeLabel } from '../lib.ts';
import { api } from '../api.ts';
import { attempt, openDocVersion, openMockup, openSource, openRoadmapChanges, openStage, openWork, readPref, selectRoadmapItem, toast, useStore, writePref } from '../store.ts';
import { setExpandedIn, mergeDocEdits, mergeMockupEdits, versionRange } from '../messageFooter.ts';
import { ActivityPanel, LiveActivity } from './Activity.tsx';
import { summarize, summaryLine } from '../activitySummary.ts';
import { scrollMotion } from '../theme.ts';
import { sectionName } from '../specSections.ts';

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
  /** A past chapter's message: read-only (no Reply or Edit; Copy stays). */
  readOnly?: boolean;
}

/** Replies longer than this many lines are cut, with "Show N more lines" (owner messages never are). */
export const REPLY_ROWS = 24;
const EXPANDED_KEY = 'expandedReplies';
const isExpanded = (id: string) => readPref<string[]>(EXPANDED_KEY, []).includes(id);
const setExpanded = (id: string, on: boolean) => {
  writePref(EXPANDED_KEY, setExpandedIn(readPref<string[]>(EXPANDED_KEY, []), id, on));
};

/**
 * One message (docs/DESIGN.md → Message anatomy): a row with the avatar in its own column; beside it a header line (name,
 * role, → recipients, time; details on hover), the body, then one footer row with everything the reply changed or asks
 * (documents, mockups, roadmap, Activity, hand-offs, states). Actions float over the row's top right on hover.
 */
export const MessageItem = memo(function MessageItem({ m, people, byId, onReply, onEdit, discussionActive, hideQuote, readOnly }: Props) {
  const [expanded, setExpandedState] = useState(() => isExpanded(m.id));
  const [actOpen, setActOpen] = useState(false);
  // The reply's activity in one line: from its entries when they are loaded (streamed live, or opened), else the server's
  // per-verb counts (activitySummary.ts). Explicit counts only.
  const entries = useStore(s => (m.runId ? s.activity[m.runId] : undefined));
  const stored = useStore(s => (m.runId ? s.discussionView?.activitySummary?.[m.runId] : undefined));
  const actLine = m.authorKind === 'owner' ? '' : summaryLine(entries?.length ? summarize(entries) : stored);
  if (m.kind === 'notice' || m.authorKind === 'system') {
    return <div className="notice" id={`m-${m.id}`} role="status">{m.text}</div>;
  }
  const p = m.participantId ? people.get(m.participantId) : undefined;
  if (m.meta.passed) {
    return <div className="notice subtle" id={`m-${m.id}`}>{p?.name ?? 'Agent'} had nothing to add.</div>;
  }
  const owner = m.authorKind === 'owner';
  const superseded = !!m.meta.supersededBy;
  const name = owner ? 'You' : p?.name ?? 'Unknown';
  // A reply that failed and was retried: one muted line pointing at the retry (explicit meta.retriedAs).
  if (!owner && superseded && m.status !== 'complete' && m.meta.supersededBy?.startsWith('run:')) {
    const retry = m.meta.retriedAs ? byId.get(m.meta.retriedAs) : undefined;
    const why = m.status === 'stopped' ? 'stopped' : m.meta.error ? (ERROR_LABEL[m.meta.error.code] ?? 'failed') : 'failed';
    return (
      <div className="msg-retried" id={`m-${m.id}`} role="note">
        <span className="msg-retried-mark" aria-hidden="true">✗</span>
        <span>{name} · {why}</span>
        {retry ? <LinkButton size="sm" onClick={() => scrollToMessage(retry.id)}>retried as #{retry.seq}</LinkButton> : <span>· retrying</span>}
      </div>
    );
  }
  const cause = m.causeId ? byId.get(m.causeId) : undefined;
  const replyTo = m.replyToId && !hideQuote ? byId.get(m.replyToId) : undefined;
  // Recorded by the server when the run was launched by agent-to-agent routing; never inferred here.
  const auto = !owner && m.meta.automatic === true;
  const toNames = m.targets.map(t => people.get(t)?.name).filter(Boolean) as string[];
  // Explicit rules: recipients show on agent→agent messages, and on owner messages that don't begin with @mentions.
  const showTo = toNames.length > 0 && (owner ? !m.meta.command && !startsWithMention(m.text) : true);
  // Only what the provider reported for this reply (no fallback to the participant's current settings).
  const model = m.meta.modelReported;
  const docs = mergeDocEdits(m.meta.documentEdits ?? []);
  const projectDocs = useStore(s => s.docs);
  const shots = mergeMockupEdits(m.meta.mockupEdits ?? []);
  // The owner's notes on screens this message carried (explicit refs written by the app): one chip per screen version and device.
  const noted = (m.meta.mockupNotes ?? []).filter((r, i, all) => all.findIndex(x => x.screen === r.screen && x.version === r.version && x.device === r.device) === i);
  const roadmap = m.runId ? m.meta.roadmapChanges : undefined;
  const pending = m.meta.pendingTargets ?? [];

  const copy = () => void navigator.clipboard.writeText(m.text).then(() => toast('Copied', 'info'));
  const canRetry = !owner && (m.status === 'failed' || m.status === 'stopped' || m.status === 'unknown') && discussionActive && !superseded;
  const states: ReactNode[] = [
    m.meta.askedCto && <Status key="cto" kind="neutral" tip="The CTO answers in this thread">Sent to the CTO</Status>,
    m.meta.cto && <LinkButton key="work" size="sm" onClick={() => openWork()}>Open Build</LinkButton>,
    (m.meta.specIssue ?? m.meta.clarification) && (
      <LinkButton key="item" size="sm" onClick={() => { openStage('plan'); selectRoadmapItem((m.meta.specIssue ?? m.meta.clarification)!.itemId); }}>Open the roadmap item</LinkButton>
    ),
    m.meta.settled && <Status key="settled" kind="approved" dot>Settled</Status>,
    m.meta.needsOwner && <Status key="owner" kind="review" dot>Needs your input</Status>,
    superseded && <Status key="sup" kind="neutral">{m.meta.supersededBy?.startsWith('run:') ? 'Retried' : 'Edited'}</Status>,
    m.meta.editOf && <Status key="edit" kind="neutral">Edited</Status>,
    ...(m.meta.unrouted ?? []).map(u => (
      <Status key={`u-${u.participantId}`} kind="neutral">Not sent to {people.get(u.participantId)?.name}: {REASON_LABEL[u.reason] ?? u.reason}</Status>
    )),
  ].filter(Boolean);
  const hasFooter = docs.length > 0 || shots.length > 0 || noted.length > 0 || !!roadmap || pending.length > 0 || states.length > 0;
  const body = m.meta.command
    ? <span className="command-text">{m.text}</span>
    : m.text ? <Markdown text={m.text} /> : m.status === 'complete' && <span className="muted">(no text)</span>;

  return (
    <article id={`m-${m.id}`} className={cx('msg', owner && 'msg-owner', superseded && 'superseded')}
      aria-label={`${name}, message ${m.seq}`}>
      <header className="msg-head">
        {!owner && <RoleMark p={p ?? { name }} />}
        {owner ? <span className="msg-name msg-you">You</span> : <ParticipantName className="msg-name" color={p?.color}>{name}</ParticipantName>}
        {!owner && p?.roleTitle && <span className="msg-role">{p.roleTitle}</span>}
        {/* Build → Define feedback (docs/ORCHESTRATOR.md §2.2a): the CTO's issue with a document, and the owner's answer to it. */}
        {m.meta.specIssue && <Tag tone="warn" tip="The CTO raised this from Build: a step cannot go on as the document says. Answer it in the Inbox.">Issue from Build</Tag>}
        {m.meta.clarification && <Tag tip="Your Clarify answer to a blocked roadmap step, sent to this room's lead">Clarification for Build</Tag>}
        {showTo && <span className="msg-to">→ {toNames.join(', ')}</span>}
        <span className="msg-time" data-tip={new Date(m.createdAt).toLocaleString()}>{timeLabel(m.createdAt)}</span>
        {/* Details on hover / keyboard focus only. */}
        <span className="msg-hover">
          {!owner && model && <span className="msg-meta">{p ? <ModelName provider={p.provider} id={model} tip="Model that produced this reply" /> : model}</span>}
          {!owner && model && m.meta.effort && <span className="msg-meta" data-tip="Reasoning effort">{m.meta.effort} effort</span>}
          <span className="msg-meta msg-seq">#{m.seq}</span>
          {auto && cause && (
            <LinkButton size="sm" onClick={() => scrollToMessage(cause.id)}>
              Automatic reply to {people.get(cause.participantId ?? '')?.name ?? 'message'} #{cause.seq}
            </LinkButton>
          )}
        </span>
        <span className="msg-actions" role="toolbar" aria-label="Message actions">
          {!readOnly && <IconButton label="Reply" icon="reply" size="sm" onClick={() => onReply(m)} />}
          <IconButton label="Copy" icon="copy" size="sm" onClick={copy} />
          {owner && !m.meta.command && discussionActive && !superseded && !readOnly && (
            <IconButton label="Edit and resend" icon="edit" size="sm" onClick={() => onEdit(m)} />
          )}
          {canRetry && <IconButton label="Retry" icon="retry" size="sm" onClick={() => void attempt(() => api.retry(m.id))} />}
        </span>
      </header>
      {replyTo && (
        <LinkButton look="block" className="reply-quote" onClick={() => scrollToMessage(replyTo.id)}>
          <span className="reply-quote-name">{replyTo.authorKind === 'owner' ? 'You' : people.get(replyTo.participantId ?? '')?.name}</span>
          <span className="reply-quote-text">{replyTo.text.slice(0, 160)}</span>
        </LinkButton>
      )}
      {/* Claude Code's "Ran 2 commands, read 2 files ▸": one quiet line before the reply; open, every call. */}
      {actLine && m.runId && (
        <div className="msg-act">
          <Button variant="more" size="sm" className="msg-act-toggle" aria-expanded={actOpen} onClick={() => setActOpen(v => !v)}
            data-tip="The reply's reasoning and tool calls, as the provider streamed them">{actLine}</Button>
          {actOpen && <ActivityPanel runId={m.runId} />}
        </div>
      )}
      {/* A message of attachments only has no text box: its files are the message. */}
      {!(owner && !m.text && m.attachments?.length) && <Prose className={cx('msg-body', owner && 'is-owner', m.kind === 'synthesis' && 'synthesis')}>
        {m.kind === 'synthesis' && <div className="synthesis-label"><Tag>Wrap-up</Tag></div>}
        {owner ? body : (
          <Collapsible rows={REPLY_ROWS} expanded={expanded} onToggle={on => { setExpandedState(on); setExpanded(m.id, on); }}>{body}</Collapsible>
        )}
        {m.status !== 'complete' && (
          <div className={`status-line ${m.status}`}>
            {m.status === 'stopped' && 'Stopped before finishing.'}
            {m.status === 'failed' && <span>Failed{m.meta.error ? `: ${m.meta.error.message}` : '.'}</span>}
            {m.status === 'unknown' && (m.meta.error?.message ?? 'Outcome unknown (interrupted).')}
            {canRetry && <Button size="sm" onClick={() => void attempt(() => api.retry(m.id))}>Retry</Button>}
          </div>
        )}
      </Prose>}
      {m.attachments?.length ? <AttachmentChips list={m.attachments} /> : null}
      {hasFooter && (
        <footer className="msg-foot">
          {docs.map(d => (
            <EditChip key={d.artifactId} icon={<FileIcon kind={docKind(projectDocs.find(x => x.id === d.artifactId)?.kind)} size={14} />} text={`${d.created && d.from === d.to ? 'Created ' : ''}${d.title}${chipSections(d.sections)}`} version={versionRange(d.from, d.to)}
              tip={d.sections?.length ? 'Show the sections this reply changed in the document' : d.from === d.to ? 'Show what changed in this version' : 'Show what this reply changed, across its versions'}
              onClick={() => void openDocVersion(d.artifactId, d.toVersionId, d.fromVersionId, d.sections)} />
          ))}
          {shots.map(x => (
            <EditChip key={`${x.documentId}:${x.screen}`} icon={<FileIcon kind="screen" size={14} />} text={`${x.created && x.from === x.to ? 'Mockup ' : ''}${x.title}`} version={versionRange(x.from, x.to)}
              tip="Open this screen in Design" onClick={() => openMockup(x.documentId, x.screen, x.to)} />
          ))}
          {noted.map(x => (
            <EditChip key={`n:${x.screen}:${x.version}:${x.device}`} icon={<Icon name="note" size={14} />} text={`Notes · ${x.title} · ${x.device[0].toUpperCase()}${x.device.slice(1)}`} version={`v${x.version}`}
              tip="Open the screen these notes are about" onClick={() => openMockup(x.documentId, x.screen, x.version)} />
          ))}
          {roadmap && (
            <EditChip icon={<Icon name="branch" size={14} />} text={`Roadmap: ${roadmap.summary}`} tip="Show these changes on the roadmap" onClick={() => openRoadmapChanges(m.runId!, roadmap.count)} />
          )}
          {pending.map(pid => <PendingChip key={pid} m={m} pid={pid} to={people.get(pid)?.name ?? '?'} disabled={!discussionActive} />)}
          {states}
        </footer>
      )}
    </article>
  );
});

/** Plain names for the error codes a failed reply can carry (the full message stays on the failed reply itself). */
const ERROR_LABEL: Record<string, string> = {
  tool_rounds_exceeded: 'failed (tool limit)', usage_limit: 'failed (usage limit)', auth: 'failed (sign-in)', interrupted: 'interrupted',
  model_mismatch: 'failed (model mismatch)', billing_source: 'failed (billing)', timeout: 'failed (timed out)',
};

/** A participant @mentioned another without automatic turns on: "? asked Claude [ Send ]". */
function PendingChip({ m, pid, to, disabled }: { m: Message; pid: string; to: string; disabled: boolean }) {
  const [busy, setBusy] = useState(false);
  return (
    <span className="pending">
      <span className="pending-mark" aria-hidden="true">?</span> asked {to}
      <Button size="sm" disabled={disabled} loading={busy} data-tip={`Send this message to ${to}`}
        onClick={async () => { setBusy(true); await attempt(() => api.sendPending(m.id, pid)); setBusy(false); }}>Send</Button>
    </span>
  );
}

export function LiveRun({ run, text, p }: { run: Run; text: string | undefined; p?: Participant }) {
  const name = p?.name ?? 'Agent';
  const friendly = useModelName(p?.provider ?? '', run.modelRequested);
  const modelLabel = friendly === run.modelRequested ? friendly : `${friendly} (${run.modelRequested})`;
  if (run.status === 'awaiting_approval') {
    return (
      <div className="approval-row">
        <RoleMark p={p ?? { name }} />
        <span>{name} asks to reply automatically.</span>
        <Button variant="primary" size="sm" onClick={() => void attempt(() => api.approveRun(run.id))}>Approve</Button>
        <Button size="sm" onClick={() => void attempt(() => api.rejectRun(run.id))}>Skip</Button>
      </div>
    );
  }
  if (run.status === 'queued') {
    return (
      <div className="queued-row">
        <span className="typing" aria-hidden="true"><i /><i /><i /></span>
        <span>{name} is {run.kind === 'synthesis' ? 'writing the wrap-up next' : 'up next'}{run.automatic ? ' (automatic reply)' : ''}</span>
        <Button size="sm" onClick={() => void attempt(() => api.stopRun(run.id))}>Cancel</Button>
      </div>
    );
  }
  return (
    <article className="msg" aria-live="polite" aria-busy="true">
      <header className="msg-head">
        <RoleMark p={p ?? { name }} />
        <ParticipantName className="msg-name" color={p?.color} tip={`${modelLabel}${run.effort ? `, ${run.effort} effort` : ''}`}>{name}</ParticipantName>
        {p?.roleTitle && <span className="msg-role">{p.roleTitle}</span>}
        {run.automatic && <span className="msg-meta">Automatic</span>}
        {run.kind === 'synthesis' && <span className="msg-meta">Writing the wrap-up</span>}
        <span className="msg-actions visible">
          <IconButton label="Stop this reply" icon="stop" size="sm" onClick={() => void attempt(() => api.stopRun(run.id))} />
        </span>
      </header>
      <LiveActivity runId={run.id} />
      <Prose className={cx('msg-body', run.kind === 'synthesis' && 'synthesis')}>
        {text ? <Markdown text={text} />
          : p?.provider === 'claude-cli' ? <ClaudeStar color={participantInk(p.color)} label={`${name} is thinking`} />
            : <span className="typing" aria-label={`${name} is thinking`}><i /><i /><i /></span>}
      </Prose>
    </article>
  );
}

/** " › Scoring" for one changed section, " › 3 sections" for several (the server's recorded section paths). */
function chipSections(sections?: string[]) {
  if (!sections?.length) return '';
  if (sections.length > 1) return ` › ${sections.length} sections`;
  return ` › ${sectionName(sections[0])}`;
}

/**
 * The files attached to one of your messages (message_sources): one chip each, its type's icon, title and size; a chip
 * opens the source in the Library's Sources. An image is its thumbnail instead, which opens the image viewer. A source
 * deleted since is named but no longer opens.
 */
export function AttachmentChips({ list }: { list: Attachment[] }) {
  const [viewing, setViewing] = useState<ViewedImage | null>(null);
  const images = list.filter(a => isImageMime(a.mime) && !a.deleted);
  const files = list.filter(a => !images.includes(a));
  return (
    <div className="msg-files" role="group" aria-label="Attached files">
      {images.map(a => (
        <LinkButton look="block" key={a.sourceId} className="msg-image" onClick={() => setViewing(a)}
          aria-label={`${a.title}, ${fileSize(a.size)}. View the image`} data-tip={`${a.title} · ${fileSize(a.size)} — View the image`}>
          <ImageThumb sourceId={a.sourceId} />
        </LinkButton>
      ))}
      {files.map(a => (
        <EditChip key={a.sourceId} icon={<FileIcon kind={sourceKind(a)} size={14} />} text={a.title} version={fileSize(a.size)}
          tip={a.deleted ? 'Deleted from the project’s Sources' : 'Open in the project’s Sources'} disabled={a.deleted}
          onClick={() => openSource(a.sourceId)} />
      ))}
      {viewing && <ImageViewer image={viewing} onClose={() => setViewing(null)} />}
    </div>
  );
}

/**
 * A change a reply made (a document version range, a mockup screen, roadmap changes), as one item of the footer row.
 * Always one row (Grid rule: heights are whole rows): the text is cut with … and shown in full in the tooltip; the
 * version never hides.
 */
function EditChip({ icon, text, version, tip, onClick, disabled }: { icon: ReactNode; text: string; version?: string; tip: string; onClick: () => void; disabled?: boolean }) {
  return (
    <LinkButton look="block" className="edit-chip" onClick={onClick} disabled={disabled}
      data-tip={`${text}${version ? ` · ${version}` : ''} — ${tip}`} aria-label={`${text}${version ? `, ${version}` : ''}. ${tip}`}>
      <span className="edit-chip-icon" aria-hidden="true">{icon}</span>
      <span className="edit-chip-text">{text}</span>
      {version && <span className="edit-chip-version">{version}</span>}
    </LinkButton>
  );
}
