// Typed data access for the conversation domain. All writes are synchronous SQLite calls.
import { type Db, newId, nowIso, json, tx } from '../db/index.ts';
import type { Effort, LimitsReported, ProviderId, UsageMeasured } from '../providers/types.ts';
import type { RoleIcon } from './role-icons.ts';
import { DEFAULT_PROJECT_COLOR, DEFAULT_PROJECT_ICON, type ProjectColor, type ProjectIcon } from './project-icons.ts';

export type Mode = 'manual' | 'auto' | 'settle';
export type DiscussionStatus = 'active' | 'wrapping' | 'ended';
export type MessageStatus = 'complete' | 'stopped' | 'failed' | 'unknown';
export type RunStatus = 'queued' | 'awaiting_approval' | 'running' | 'done' | 'failed' | 'cancelled' | 'unknown';

export interface Project {
  id: string; name: string; description: string; instructions: string; createdAt: string; archivedAt: string | null;
  /** Orchestrator work mode (docs/ORCHESTRATOR.md §6): off = no implementation agent may start for this project. */
  workMode: boolean;
  /** The owner's chosen icon and its colour (fixed lists in project-icons.ts; a folder in neutral until chosen). */
  icon: ProjectIcon; color: ProjectColor;
}
/** Tool-call rounds one reply may make, unless the group says otherwise (owner setting, 1–500). */
export const DEFAULT_MAX_TOOL_ROUNDS = 40;
export const MAX_TOOL_ROUNDS_RANGE = [1, 500] as const;

/**
 * The assembly-line stage a group belongs to (explicit; set when it is created). Each stage has one room
 * (docs/ARCHITECTURE.md §6.7): define = Product, design = Design, plan = Engineering.
 */
export const GROUP_STAGES = ['define', 'design', 'plan'] as const;
export type GroupStage = typeof GROUP_STAGES[number];

export interface Group {
  id: string; projectId: string; name: string; instructions: string;
  /** The stage whose room this is: Define (Product), Design or Plan (Engineering). */
  stage: GroupStage;
  /** Set when the group was retired in favour of its stage's room (kept, hidden). */
  archivedAt: string | null;
  /** Explicit: this group is its stage's room (set once, by Rooms.ensure). */
  isRoom: boolean;
  defaultRoute: string; defaultMode: Mode; autoLimit: number; settleCeiling: number; approveEach: boolean;
  /** Owner setting: tool-call rounds one reply may make (GPT and OpenRouter; Claude Code runs its own loop). */
  maxToolRounds: number;
  synthesizerId: string | null; createdAt: string; lastActivityAt: string;
}
export interface Participant {
  id: string; groupId: string; name: string; handle: string; provider: ProviderId; model: string;
  effort: Effort | null; roleTitle: string; rolePrompt: string; color: string; position: number; active: boolean; createdAt: string;
  /** The role icon (one of ROLE_ICONS, role-icons.ts), chosen explicitly; null shows the participant's initials. */
  icon: RoleIcon | null;
}
/**
 * A chapter's lifecycle (a room's discussions are its chapters): open (the room's current chapter) → closing (the owner
 * closed it; the lead model is proposing a title and summary) → proposed (waiting for the owner to confirm or edit) →
 * closed. Every transition is an explicit owner action except closing → proposed (the lead's chapter_summary call or failure).
 */
export type ChapterState = 'open' | 'closing' | 'proposed' | 'closed';
export interface Discussion {
  id: string; groupId: string; topic: string; status: DiscussionStatus; mode: Mode; autoLimit: number;
  settleCeiling: number; approveEach: boolean; epoch: number; lastAddressedId: string | null;
  overrides: Record<string, { model?: string; effort?: Effort | null }>;
  synthesisMessageId: string | null; createdAt: string; endedAt: string | null;
  /** Why the most recent wrap-up did not produce a synthesis (null when none failed since the last request). */
  wrapError: string | null;
  chapterState: ChapterState;
  /** The confirmed chapter summary (the title is `topic`). */
  chapterSummary: string;
  /** The lead's proposal (chapter_summary tool), shown to the owner to confirm or edit. */
  proposedTitle: string | null; proposedSummary: string | null;
  closedAt: string | null;
}
/** Synthetic participant id for the project's CTO in discussions (docs/ORCHESTRATOR.md §3.5); never a participants row. */
export const CTO_PARTICIPANT_ID = 'cto';

export interface MessageMeta {
  settled?: boolean;
  needsOwner?: boolean;
  passed?: boolean;
  /** Manual-mode agent mentions awaiting the owner's go-ahead. */
  pendingTargets?: string[];
  /** Agent mentions that were not routed, with the reason. */
  unrouted?: { participantId: string; reason: string }[];
  editOf?: string;
  supersededBy?: string;
  /** On a message superseded by Retry: the message the retry produced (explicit link, set when it is written). */
  retriedAs?: string;
  command?: string;
  notice?: string;
  error?: { code: string; message: string };
  modelReported?: string;
  /** Reasoning effort the run used. */
  effort?: string;
  /** True when this reply was launched automatically by agent-to-agent routing (recorded, never inferred). */
  automatic?: boolean;
  /** The owner's answer to an agent's decision request (core/decisions.ts), posted by the app from the Inbox. */
  decision?: { requestId: string; question: string; option: number; label: string; note: string | null; /** Linked requests (same_as) this answer also resolves. */ linked?: string[] };
  /** The owner addressed @CTO in this message (handed to the CTO's wake queue). */
  askedCto?: boolean;
  /** Written by the project's CTO (participantId is CTO_PARTICIPANT_ID). */
  cto?: boolean;
  /** The CTO raised an issue with a document section from Build (spec_issue_raise, docs/ORCHESTRATOR.md §2.2a). */
  specIssue?: { itemId: string; target: 'spec' | 'design' | 'tech'; documentId: string; section: string | null; questionId: string; ticketId: string | null };
  /** The owner's Clarify answer to a blocked roadmap item, posted to the room that owns the document (orchestrator/feedback.ts). */
  clarification?: { itemId: string; questionId: string | null; target: 'spec' | 'design' | 'tech' | null; documentId: string | null; section: string | null };
  /** Roadmap changes this message's run made (count + deterministic summary). */
  roadmapChanges?: { count: number; summary: string };
  /** Document versions this message's run wrote (B3). */
  documentEdits?: { artifactId: string; title: string; versionId: string; number: number; created: boolean;
    /** The section paths the version changed (its recorded sections; absent on messages written before they were recorded). */
    sections?: string[] }[];
  /** Mockup versions this message's run wrote (design discussions): the reply's mockup chips. */
  mockupEdits?: { documentId: string; screen: string; title: string; version: number; created: boolean }[];
  /** The owner's notes on screens this message sent to the Designer (core/mockupNotes.ts): explicit screen/version/device refs. */
  mockupNotes?: { noteId: string; documentId: string; screen: string; title: string; version: number; device: 'mobile' | 'tablet' | 'desktop'; text: string }[];
}
export interface Message {
  id: string; discussionId: string; seq: number; authorKind: 'owner' | 'agent' | 'system';
  participantId: string | null; kind: 'chat' | 'synthesis' | 'notice'; targets: string[];
  replyToId: string | null; causeId: string | null; rootId: string | null; runId: string | null;
  status: MessageStatus; text: string; meta: MessageMeta; clientId: string | null; createdAt: string;
  /** The sources the owner attached (message_sources, migration 31), in order; absent when there are none. */
  attachments?: Attachment[];
}
/**
 * A source attached to a message. title/filename/mime/size are the snapshot taken when it was sent; `deleted` when the
 * source has since been removed from the project's sources.
 */
export interface Attachment { sourceId: string; title: string; filename: string; mime: string; size: number; deleted: boolean }
/** At most this many files on one message. */
export const MAX_ATTACHMENTS = 10;
export interface Run {
  id: string; discussionId: string; participantId: string; triggerMessageId: string; rootId: string;
  /** reply; synthesis (Wrap up); chapter (the lead's title and summary when the owner closes a chapter). */
  kind: 'reply' | 'synthesis' | 'chapter'; automatic: boolean; status: RunStatus; epoch: number; provider: ProviderId;
  modelRequested: string; modelReported: string | null; effort: Effort | null; providerSessionId: string | null;
  messageId: string | null; partialText: string | null; usage: UsageMeasured | null; limits: LimitsReported | null;
  errorCode: string | null; errorMessage: string | null; createdAt: string; startedAt: string | null; endedAt: string | null;
  /** This reply starts only after that run has ended (one owner message to several agents: the lead first, §7). */
  afterRunId: string | null;
}
export interface ProviderSession {
  discussionId: string; participantId: string; provider: ProviderId; providerSessionId: string | null;
  model: string; effort: Effort | null; cursorSeq: number; fingerprint: string;
}
export interface Budget {
  rootId: string; discussionId: string; mode: Mode; maxAuto: number; launches: number; closed: boolean; closeReason: string | null;
}

type Row = Record<string, any>;

/** Merge a patch, ignoring keys whose value is `undefined` (null is kept as an explicit clear). */
function merge<T extends object>(cur: T, patch: Partial<T>): T {
  const out = { ...cur };
  for (const [k, v] of Object.entries(patch)) if (v !== undefined) (out as Record<string, unknown>)[k] = v;
  return out;
}

const mapProject = (r: Row): Project => ({
  id: r.id, name: r.name, description: r.description, instructions: r.instructions, createdAt: r.created_at, archivedAt: r.archived_at,
  workMode: !!r.work_mode, icon: r.icon ?? DEFAULT_PROJECT_ICON, color: r.color ?? DEFAULT_PROJECT_COLOR,
});
const mapGroup = (r: Row): Group => ({
  id: r.id, projectId: r.project_id, name: r.name, instructions: r.instructions, stage: (GROUP_STAGES as readonly string[]).includes(r.stage) ? r.stage : 'define',
  archivedAt: r.archived_at ?? null, isRoom: !!r.is_room, defaultRoute: r.default_route,
  defaultMode: r.default_mode, autoLimit: r.auto_limit, settleCeiling: r.settle_ceiling, approveEach: !!r.approve_each,
  maxToolRounds: r.max_tool_rounds ?? 40,
  synthesizerId: r.synthesizer_id, createdAt: r.created_at, lastActivityAt: r.last_activity_at,
});
const mapParticipant = (r: Row): Participant => ({
  id: r.id, groupId: r.group_id, name: r.name, handle: r.handle, provider: r.provider, model: r.model, effort: r.effort,
  roleTitle: r.role_title, rolePrompt: r.role_prompt, color: r.color, position: r.position, active: !!r.active, createdAt: r.created_at,
  icon: r.icon ?? null,
});
const mapDiscussion = (r: Row): Discussion => ({
  id: r.id, groupId: r.group_id, topic: r.topic, status: r.status, mode: r.mode, autoLimit: r.auto_limit,
  settleCeiling: r.settle_ceiling, approveEach: !!r.approve_each, epoch: r.epoch, lastAddressedId: r.last_addressed_id,
  overrides: json(r.overrides, {}), synthesisMessageId: r.synthesis_message_id, createdAt: r.created_at, endedAt: r.ended_at,
  wrapError: r.wrap_error ?? null,
  chapterState: r.chapter_state ?? 'open', chapterSummary: r.chapter_summary ?? '', proposedTitle: r.proposed_title ?? null,
  proposedSummary: r.proposed_summary ?? null, closedAt: r.closed_at ?? null,
});
const mapMessage = (r: Row): Message => {
  const m: Message = {
    id: r.id, discussionId: r.discussion_id, seq: r.seq, authorKind: r.author_kind, participantId: r.participant_id,
    kind: r.kind, targets: json(r.targets, []), replyToId: r.reply_to_id, causeId: r.cause_id, rootId: r.root_id,
    runId: r.run_id, status: r.status, text: r.text, meta: json(r.meta, {}), clientId: r.client_id, createdAt: r.created_at,
  };
  const att = r.attachments ? json<Row[]>(r.attachments, []) : [];
  if (att.length) m.attachments = att.map(a => ({ sourceId: a.sourceId, title: a.title, filename: a.filename, mime: a.mime, size: a.size, deleted: !!a.deleted }));
  return m;
};
/** Messages with their attachments (message_sources, in order; the source's current title while it exists). */
const MESSAGE_SELECT = `SELECT m.*, (SELECT json_group_array(json_object('sourceId', a.source_id, 'title', COALESCE(s.title, a.title),
    'filename', a.filename, 'mime', a.mime, 'size', a.size, 'deleted', s.id IS NULL))
  FROM (SELECT * FROM message_sources WHERE message_id = m.id ORDER BY ord) a LEFT JOIN sources s ON s.id = a.source_id
) AS attachments FROM messages m`;
const mapRun = (r: Row): Run => ({
  id: r.id, discussionId: r.discussion_id, participantId: r.participant_id, triggerMessageId: r.trigger_message_id,
  rootId: r.root_id, kind: r.kind, automatic: !!r.automatic, status: r.status, epoch: r.epoch, provider: r.provider,
  modelRequested: r.model_requested, modelReported: r.model_reported, effort: r.effort, providerSessionId: r.provider_session_id,
  messageId: r.message_id, partialText: r.partial_text, usage: json(r.usage, null), limits: json(r.limits, null),
  errorCode: r.error_code, errorMessage: r.error_message, createdAt: r.created_at, startedAt: r.started_at, endedAt: r.ended_at,
  afterRunId: r.after_run_id ?? null,
});
const mapSession = (r: Row): ProviderSession => ({
  discussionId: r.discussion_id, participantId: r.participant_id, provider: r.provider, providerSessionId: r.provider_session_id,
  model: r.model, effort: r.effort, cursorSeq: r.cursor_seq, fingerprint: r.fingerprint,
});
const mapBudget = (r: Row): Budget => ({
  rootId: r.root_id, discussionId: r.discussion_id, mode: r.mode, maxAuto: r.max_auto, launches: r.launches,
  closed: !!r.closed, closeReason: r.close_reason,
});

export class Store {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  tx<T>(fn: () => T): T { return tx(this.db, fn); }

  // ---------- projects ----------
  createProject(p: { name: string; description?: string; instructions?: string; icon?: ProjectIcon; color?: ProjectColor }): Project {
    const id = newId('p_');
    this.db.prepare('INSERT INTO projects (id, name, description, instructions, icon, color, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, p.name, p.description ?? '', p.instructions ?? '', p.icon ?? DEFAULT_PROJECT_ICON, p.color ?? DEFAULT_PROJECT_COLOR, nowIso());
    return this.project(id)!;
  }
  project(id: string) { const r = this.db.prepare('SELECT * FROM projects WHERE id=?').get(id); return r ? mapProject(r) : undefined; }
  projects(includeArchived = false) {
    return this.db.prepare(`SELECT * FROM projects ${includeArchived ? '' : 'WHERE archived_at IS NULL'} ORDER BY created_at`).all().map(mapProject);
  }
  /** Projects with their latest activity and how many runs are queued, awaiting approval or running. */
  projectSummaries(includeArchived = false) {
    const rows = this.db.prepare(`SELECT p.*,
        COALESCE((SELECT MAX(g.last_activity_at) FROM groups g WHERE g.project_id = p.id), p.created_at) AS last_activity,
        (SELECT COUNT(*) FROM runs r JOIN discussions d ON d.id = r.discussion_id JOIN groups g ON g.id = d.group_id
          WHERE g.project_id = p.id AND r.status IN ('queued','awaiting_approval','running')) AS active_runs
      FROM projects p ${includeArchived ? '' : 'WHERE p.archived_at IS NULL'}
      ORDER BY last_activity DESC`).all();
    return rows.map(r => ({ ...mapProject(r), lastActivityAt: r.last_activity as string, activeRuns: r.active_runs as number }));
  }
  setProjectArchived(id: string, archived: boolean) {
    this.db.prepare('UPDATE projects SET archived_at=? WHERE id=?').run(archived ? nowIso() : null, id);
    return this.project(id)!;
  }
  setWorkMode(id: string, on: boolean) {
    this.db.prepare('UPDATE projects SET work_mode=? WHERE id=?').run(on ? 1 : 0, id);
    return this.project(id)!;
  }
  /** The setup checklist (migration 33): whether it is gone for good — the owner dismissed it, or its four steps were done. */
  setupDismissed(id: string): boolean {
    const r = this.db.prepare('SELECT setup_dismissed_at AS at FROM projects WHERE id=?').get(id) as Row | undefined;
    return !!r?.at;
  }
  dismissSetup(id: string) {
    this.db.prepare('UPDATE projects SET setup_dismissed_at=COALESCE(setup_dismissed_at, ?) WHERE id=?').run(nowIso(), id);
  }
  /** Project that owns a discussion (used to tag live events). */
  projectOfDiscussion(discussionId: string): string | undefined {
    const r = this.db.prepare('SELECT g.project_id AS p FROM discussions d JOIN groups g ON g.id = d.group_id WHERE d.id=?').get(discussionId) as Row | undefined;
    return r?.p as string | undefined;
  }
  updateProject(id: string, patch: Partial<Pick<Project, 'name' | 'description' | 'instructions' | 'icon' | 'color'>>) {
    const cur = this.project(id); if (!cur) throw new Error('project not found');
    const n = merge(cur, patch);
    this.db.prepare('UPDATE projects SET name=?, description=?, instructions=?, icon=?, color=? WHERE id=?')
      .run(n.name, n.description, n.instructions, n.icon, n.color, id);
    return this.project(id)!;
  }

  // ---------- groups ----------
  createGroup(g: { projectId: string; name: string; instructions?: string; defaultRoute?: string; defaultMode?: Mode;
    autoLimit?: number; settleCeiling?: number; approveEach?: boolean; maxToolRounds?: number; stage?: GroupStage }): Group {
    const id = newId('g_'); const now = nowIso();
    if (g.stage !== undefined && !(GROUP_STAGES as readonly string[]).includes(g.stage)) throw new Error(`stage must be one of ${GROUP_STAGES.join(', ')}`);
    this.db.prepare(`INSERT INTO groups (id, project_id, name, instructions, stage, default_route, default_mode, auto_limit,
      settle_ceiling, approve_each, max_tool_rounds, created_at, last_activity_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, g.projectId, g.name, g.instructions ?? '', g.stage ?? 'define', g.defaultRoute ?? 'last', g.defaultMode ?? 'manual',
        g.autoLimit ?? 4, g.settleCeiling ?? 12, g.approveEach ? 1 : 0, g.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS, now, now);
    return this.group(id)!;
  }
  group(id: string) { const r = this.db.prepare('SELECT * FROM groups WHERE id=?').get(id); return r ? mapGroup(r) : undefined; }
  groups(projectId: string, includeArchived = false) {
    return this.db.prepare(`SELECT * FROM groups WHERE project_id=? ${includeArchived ? '' : 'AND archived_at IS NULL'} ORDER BY last_activity_at DESC`)
      .all(projectId).map(mapGroup);
  }
  archiveGroup(id: string) { this.db.prepare('UPDATE groups SET archived_at=? WHERE id=?').run(nowIso(), id); }
  markRoom(id: string) { this.db.prepare('UPDATE groups SET is_room=1 WHERE id=?').run(id); }
  updateGroup(id: string, patch: Partial<Omit<Group, 'id' | 'projectId' | 'createdAt' | 'lastActivityAt' | 'stage'>>) {
    const cur = this.group(id); if (!cur) throw new Error('group not found');
    const n = merge(cur, patch);
    this.db.prepare(`UPDATE groups SET name=?, instructions=?, default_route=?, default_mode=?, auto_limit=?, settle_ceiling=?,
      approve_each=?, max_tool_rounds=?, synthesizer_id=? WHERE id=?`)
      .run(n.name, n.instructions, n.defaultRoute, n.defaultMode, n.autoLimit, n.settleCeiling, n.approveEach ? 1 : 0, n.maxToolRounds,
        n.synthesizerId, id);
    return this.group(id)!;
  }
  touchGroup(id: string) { this.db.prepare('UPDATE groups SET last_activity_at=? WHERE id=?').run(nowIso(), id); }

  // ---------- participants ----------
  addParticipant(p: { groupId: string; name: string; handle?: string; provider: ProviderId; model: string; effort?: Effort | null;
    roleTitle?: string; rolePrompt?: string; color?: string; icon?: RoleIcon | null }): Participant {
    const id = newId('a_');
    const handle = (p.handle ?? p.name).replace(/[^A-Za-z0-9_-]/g, '');
    if (!handle) throw new Error('participant needs a handle made of letters, digits, _ or -');
    if (/^(all|everyone|owner|me|you)$/i.test(handle)) throw new Error(`"${handle}" is reserved`);
    const pos = (this.db.prepare('SELECT COALESCE(MAX(position),-1)+1 n FROM participants WHERE group_id=?').get(p.groupId) as Row).n;
    const clash = this.db.prepare('SELECT 1 FROM participants WHERE group_id=? AND lower(handle)=lower(?)').get(p.groupId, handle);
    if (clash) throw new Error(`handle @${handle} already used in this group`);
    this.db.prepare(`INSERT INTO participants (id, group_id, name, handle, provider, model, effort, role_title, role_prompt, color,
      position, created_at, icon) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, p.groupId, p.name, handle, p.provider, p.model, p.effort ?? null, p.roleTitle ?? '', p.rolePrompt ?? '',
        p.color ?? '#6b7280', pos, nowIso(), p.icon ?? null);
    // The first participant added to a group is its lead (synthesizer, and its document's writer) unless one is set.
    this.db.prepare('UPDATE groups SET synthesizer_id=? WHERE id=? AND synthesizer_id IS NULL').run(id, p.groupId);
    return this.participant(id)!;
  }
  participant(id: string) { const r = this.db.prepare('SELECT * FROM participants WHERE id=?').get(id); return r ? mapParticipant(r) : undefined; }
  participants(groupId: string, includeInactive = false) {
    return this.db.prepare(`SELECT * FROM participants WHERE group_id=? ${includeInactive ? '' : 'AND active=1'} ORDER BY position`)
      .all(groupId).map(mapParticipant);
  }
  /**
   * Everyone taking part in a discussion: its room's active members, plus guests from other rooms the owner @mentioned in
   * it (explicit: a guest is anyone with a run in this discussion who is not a member). Members first, then guests.
   */
  discussionParticipants(discussionId: string): Participant[] {
    const d = this.discussion(discussionId);
    if (!d) return [];
    const members = this.participants(d.groupId);
    const guests = this.db.prepare(`SELECT DISTINCT p.* FROM participants p JOIN runs r ON r.participant_id = p.id
      WHERE r.discussion_id = ? AND p.group_id != ? ORDER BY p.position`).all(discussionId, d.groupId).map(mapParticipant);
    return [...members, ...guests];
  }
  updateParticipant(id: string, patch: Partial<Pick<Participant, 'name' | 'model' | 'effort' | 'roleTitle' | 'rolePrompt' | 'color' | 'active' | 'provider' | 'icon'>>) {
    const cur = this.participant(id); if (!cur) throw new Error('participant not found');
    const n = merge(cur, patch);
    this.db.prepare(`UPDATE participants SET name=?, provider=?, model=?, effort=?, role_title=?, role_prompt=?, color=?, active=?, icon=? WHERE id=?`)
      .run(n.name, n.provider, n.model, n.effort, n.roleTitle, n.rolePrompt, n.color, n.active ? 1 : 0, n.icon, id);
    return this.participant(id)!;
  }

  /** Rename a participant and its @handle (the handle must stay unique in the group; the caller checks). */
  renameParticipant(id: string, name: string, handle: string) {
    this.db.prepare('UPDATE participants SET name=?, handle=? WHERE id=?').run(name, handle, id);
  }

  // ---------- discussions ----------
  /** `untitled`: a room's chapter, titled only when it is closed (otherwise an empty topic gets the date and time). */
  createDiscussion(d: { groupId: string; topic?: string; mode?: Mode; untitled?: boolean }): Discussion {
    const g = this.group(d.groupId); if (!g) throw new Error('group not found');
    const id = newId('d_');
    const topic = d.topic?.trim() || (d.untitled ? '' : defaultDiscussionName(new Date()));
    this.db.prepare(`INSERT INTO discussions (id, group_id, topic, mode, auto_limit, settle_ceiling, approve_each, created_at)
      VALUES (?,?,?,?,?,?,?,?)`).run(id, g.id, topic, d.mode ?? g.defaultMode, g.autoLimit, g.settleCeiling, g.approveEach ? 1 : 0, nowIso());
    this.touchGroup(g.id);
    return this.discussion(id)!;
  }
  discussion(id: string) { const r = this.db.prepare('SELECT * FROM discussions WHERE id=?').get(id); return r ? mapDiscussion(r) : undefined; }
  discussions(groupId: string) {
    return this.db.prepare('SELECT * FROM discussions WHERE group_id=? ORDER BY created_at DESC').all(groupId).map(mapDiscussion);
  }
  updateDiscussion(id: string, patch: Partial<Pick<Discussion, 'topic' | 'status' | 'mode' | 'autoLimit' | 'settleCeiling' | 'approveEach' |
    'lastAddressedId' | 'overrides' | 'synthesisMessageId' | 'endedAt' | 'wrapError' | 'chapterState' | 'chapterSummary' | 'proposedTitle' |
    'proposedSummary' | 'closedAt'>>) {
    const cur = this.discussion(id); if (!cur) throw new Error('discussion not found');
    const n = merge(cur, patch);
    this.db.prepare(`UPDATE discussions SET topic=?, status=?, mode=?, auto_limit=?, settle_ceiling=?, approve_each=?,
      last_addressed_id=?, overrides=?, synthesis_message_id=?, ended_at=?, wrap_error=?, chapter_state=?, chapter_summary=?,
      proposed_title=?, proposed_summary=?, closed_at=? WHERE id=?`)
      .run(n.topic, n.status, n.mode, n.autoLimit, n.settleCeiling, n.approveEach ? 1 : 0, n.lastAddressedId,
        JSON.stringify(n.overrides), n.synthesisMessageId, n.endedAt, n.wrapError, n.chapterState, n.chapterSummary,
        n.proposedTitle, n.proposedSummary, n.closedAt, id);
    return this.discussion(id)!;
  }
  bumpEpoch(id: string): number {
    this.db.prepare('UPDATE discussions SET epoch = epoch + 1 WHERE id=?').run(id);
    return this.discussion(id)!.epoch;
  }

  // ---------- messages ----------
  /** Appends a message, assigning the next seq atomically. Returns existing message if clientId was already used. */
  appendMessage(m: { discussionId: string; authorKind: Message['authorKind']; participantId?: string | null; kind?: Message['kind'];
    targets?: string[]; replyToId?: string | null; causeId?: string | null; rootId?: string | null; runId?: string | null;
    status?: MessageStatus; text: string; meta?: MessageMeta; clientId?: string | null }): { message: Message; duplicate: boolean } {
    return this.tx(() => {
      if (m.clientId) {
        const dup = this.db.prepare('SELECT * FROM messages WHERE client_id=?').get(m.clientId);
        if (dup) return { message: mapMessage(dup), duplicate: true };
      }
      const seqRow = this.db.prepare('SELECT next_seq FROM discussions WHERE id=?').get(m.discussionId) as Row | undefined;
      if (!seqRow) throw new Error('discussion not found');
      const seq = seqRow.next_seq as number;
      this.db.prepare('UPDATE discussions SET next_seq = next_seq + 1 WHERE id=?').run(m.discussionId);
      const id = newId('m_'); const now = nowIso();
      this.db.prepare(`INSERT INTO messages (id, discussion_id, seq, author_kind, participant_id, kind, targets, reply_to_id, cause_id,
        root_id, run_id, status, text, meta, client_id, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, m.discussionId, seq, m.authorKind, m.participantId ?? null, m.kind ?? 'chat', JSON.stringify(m.targets ?? []),
          m.replyToId ?? null, m.causeId ?? null, m.rootId ?? null, m.runId ?? null, m.status ?? 'complete', m.text,
          JSON.stringify(m.meta ?? {}), m.clientId ?? null, now, now);
      // Owner messages are their own root.
      if (m.authorKind === 'owner' && !m.rootId) this.db.prepare('UPDATE messages SET root_id=id WHERE id=?').run(id);
      return { message: this.message(id)!, duplicate: false };
    });
  }
  message(id: string) { const r = this.db.prepare(`${MESSAGE_SELECT} WHERE m.id=?`).get(id); return r ? mapMessage(r) : undefined; }
  messages(discussionId: string, opts: { afterSeq?: number; limit?: number } = {}) {
    return this.db.prepare(`${MESSAGE_SELECT} WHERE m.discussion_id=? AND m.seq > ? ORDER BY m.seq LIMIT ?`)
      .all(discussionId, opts.afterSeq ?? 0, opts.limit ?? 1_000_000).map(mapMessage);
  }
  /**
   * The sources the owner attaches to a message, checked one by one: each must exist, belong to the discussion's project
   * and be visible to its chat (project-wide or this chat's group), with no repeats. Returns their snapshots in order.
   */
  attachable(discussionId: string, sourceIds: string[]): Omit<Attachment, 'deleted'>[] {
    if (sourceIds.length > MAX_ATTACHMENTS) throw Object.assign(new Error(`Attach at most ${MAX_ATTACHMENTS} files to one message.`), { status: 400 });
    if (new Set(sourceIds).size !== sourceIds.length) throw Object.assign(new Error('A file is attached twice.'), { status: 400 });
    const d = this.discussion(discussionId);
    const projectId = d ? this.group(d.groupId)?.projectId : undefined;
    return sourceIds.map(id => {
      const s = this.db.prepare('SELECT id, project_id, group_id, title, filename, mime, size, status FROM sources WHERE id=?').get(id) as Row | undefined;
      if (!s || !d || s.project_id !== projectId) throw Object.assign(new Error(`Source ${id} is not in this project.`), { status: 400 });
      if (s.group_id && s.group_id !== d.groupId) throw Object.assign(new Error(`“${s.title}” belongs to another chat's sources. Make it project-wide in the Library to attach it here.`), { status: 400 });
      if (s.status !== 'ready') throw Object.assign(new Error(`“${s.title}” is ${s.status === 'failed' ? 'unreadable' : 'still being processed'}.`), { status: 400 });
      return { sourceId: s.id, title: s.title, filename: s.filename, mime: s.mime, size: s.size };
    });
  }
  /** Record a message's attachments (from attachable), in order. */
  attach(messageId: string, list: Omit<Attachment, 'deleted'>[]) {
    const ins = this.db.prepare('INSERT INTO message_sources (message_id, source_id, ord, title, filename, mime, size) VALUES (?,?,?,?,?,?,?)');
    list.forEach((a, i) => ins.run(messageId, a.sourceId, i, a.title, a.filename, a.mime, a.size));
  }
  patchMessageMeta(id: string, patch: Partial<MessageMeta>) {
    const m = this.message(id); if (!m) return;
    this.db.prepare('UPDATE messages SET meta=?, updated_at=? WHERE id=?').run(JSON.stringify({ ...m.meta, ...patch }), nowIso(), id);
  }

  // ---------- runs ----------
  createRun(r: { discussionId: string; participantId: string; triggerMessageId: string; rootId: string; kind?: Run['kind'];
    automatic: boolean; status?: RunStatus; epoch: number; provider: ProviderId; model: string; effort: Effort | null; afterRunId?: string | null }): Run {
    const id = newId('r_');
    this.db.prepare(`INSERT INTO runs (id, discussion_id, participant_id, trigger_message_id, root_id, kind, automatic, status, epoch,
      provider, model_requested, effort, created_at, after_run_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, r.discussionId, r.participantId, r.triggerMessageId, r.rootId, r.kind ?? 'reply', r.automatic ? 1 : 0,
        r.status ?? 'queued', r.epoch, r.provider, r.model, r.effort, nowIso(), r.afterRunId ?? null);
    return this.run(id)!;
  }
  run(id: string) { const r = this.db.prepare('SELECT * FROM runs WHERE id=?').get(id); return r ? mapRun(r) : undefined; }
  runs(discussionId: string, statuses?: RunStatus[]) {
    const rows = this.db.prepare('SELECT * FROM runs WHERE discussion_id=? ORDER BY created_at, rowid').all(discussionId).map(mapRun);
    return statuses ? rows.filter(r => statuses.includes(r.status)) : rows;
  }
  runsByStatus(statuses: RunStatus[]) {
    const ph = statuses.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM runs WHERE status IN (${ph}) ORDER BY created_at, rowid`).all(...statuses).map(mapRun);
  }
  updateRun(id: string, patch: Partial<Pick<Run, 'status' | 'modelReported' | 'providerSessionId' | 'messageId' | 'partialText' |
    'usage' | 'limits' | 'errorCode' | 'errorMessage' | 'startedAt' | 'endedAt'>>) {
    const cur = this.run(id); if (!cur) throw new Error('run not found');
    const n = merge(cur, patch);
    this.db.prepare(`UPDATE runs SET status=?, model_reported=?, provider_session_id=?, message_id=?, partial_text=?, usage=?, limits=?,
      error_code=?, error_message=?, started_at=?, ended_at=? WHERE id=?`)
      .run(n.status, n.modelReported, n.providerSessionId, n.messageId, n.partialText, n.usage ? JSON.stringify(n.usage) : null,
        n.limits ? JSON.stringify(n.limits) : null, n.errorCode, n.errorMessage, n.startedAt, n.endedAt, id);
    return this.run(id)!;
  }

  // ---------- provider sessions ----------
  session(discussionId: string, participantId: string) {
    const r = this.db.prepare('SELECT * FROM provider_sessions WHERE discussion_id=? AND participant_id=?').get(discussionId, participantId);
    return r ? mapSession(r) : undefined;
  }
  sessions(discussionId: string) {
    return this.db.prepare('SELECT * FROM provider_sessions WHERE discussion_id=?').all(discussionId).map(mapSession);
  }
  upsertSession(s: ProviderSession) {
    const now = nowIso();
    this.db.prepare(`INSERT INTO provider_sessions (discussion_id, participant_id, provider, provider_session_id, model, effort, cursor_seq,
      fingerprint, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT (discussion_id, participant_id) DO UPDATE SET provider=excluded.provider, provider_session_id=excluded.provider_session_id,
      model=excluded.model, effort=excluded.effort, cursor_seq=excluded.cursor_seq, fingerprint=excluded.fingerprint, updated_at=excluded.updated_at`)
      .run(s.discussionId, s.participantId, s.provider, s.providerSessionId, s.model, s.effort, s.cursorSeq, s.fingerprint, now, now);
  }
  deleteSession(discussionId: string, participantId: string) {
    this.db.prepare('DELETE FROM provider_sessions WHERE discussion_id=? AND participant_id=?').run(discussionId, participantId);
  }

  // ---------- budgets ----------
  createBudget(b: { rootId: string; discussionId: string; mode: Mode; maxAuto: number }) {
    this.db.prepare('INSERT OR IGNORE INTO budgets (root_id, discussion_id, mode, max_auto, created_at) VALUES (?,?,?,?,?)')
      .run(b.rootId, b.discussionId, b.mode, b.maxAuto, nowIso());
    return this.budget(b.rootId)!;
  }
  budget(rootId: string) { const r = this.db.prepare('SELECT * FROM budgets WHERE root_id=?').get(rootId); return r ? mapBudget(r) : undefined; }
  /** Atomically reserves one automatic launch. Returns false if the budget is closed or exhausted. */
  reserveLaunch(rootId: string): boolean {
    const res = this.db.prepare('UPDATE budgets SET launches = launches + 1 WHERE root_id=? AND closed=0 AND launches < max_auto').run(rootId);
    return res.changes === 1;
  }
  closeBudget(rootId: string, reason: string) {
    this.db.prepare('UPDATE budgets SET closed=1, close_reason=COALESCE(close_reason, ?) WHERE root_id=? AND closed=0').run(reason, rootId);
  }
  closeAllBudgets(discussionId: string, reason: string) {
    this.db.prepare('UPDATE budgets SET closed=1, close_reason=COALESCE(close_reason, ?) WHERE discussion_id=? AND closed=0').run(reason, discussionId);
  }

  // ---------- search ----------
  searchMessages(projectId: string, query: string, limit = 20, excludeDiscussionId = '') {
    return this.db.prepare(`SELECT m.*, d.topic AS d_topic, g.name AS g_name, snippet(messages_fts, 0, '[', ']', '…', 24) AS snip
      FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid
      JOIN discussions d ON d.id = m.discussion_id JOIN groups g ON g.id = d.group_id
      WHERE messages_fts MATCH ? AND g.project_id = ? AND m.discussion_id != ? AND m.kind != 'notice'
      ORDER BY rank LIMIT ?`).all(ftsQuery(query), projectId, excludeDiscussionId, limit)
      .map(r => ({ message: mapMessage(r), snippet: r.snip as string, discussionTopic: r.d_topic as string, groupName: r.g_name as string }));
  }
}

/** Month names as docs/COPY.md writes dates ("3 Sep", never the en-GB locale's "Sept"). */
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Deterministic default name when the owner gives no topic: "Discussion · 29 Oct, 14:05" (local time). */
export function defaultDiscussionName(at: Date): string {
  const day = at.getDate();
  const month = MONTHS[at.getMonth()];
  const hh = String(at.getHours()).padStart(2, '0');
  const mm = String(at.getMinutes()).padStart(2, '0');
  return `Discussion · ${day} ${month}, ${hh}:${mm}`;
}

/** Turn free text into a safe FTS5 query: quoted terms joined by OR, prefix match on the last word. */
export function ftsQuery(q: string): string {
  const terms = q.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (!terms.length) return '""';
  return terms.map(t => `"${t}"`).join(' OR ');
}
