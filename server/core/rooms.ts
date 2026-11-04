// Rooms with chapters (docs/ARCHITECTURE.md §6.7). A project has one room per discussion stage — Define: Product,
// Design: Design, Plan: Engineering (Build is the CTO). A room is a group with that stage; its discussions are chapters.
// Typing continues the current chapter. A chapter ends only by an explicit owner action (New topic or Close chapter);
// the room's lead then proposes a title and summary through the chapter_summary tool, which the owner confirms or edits.
// Nothing here infers a topic change or reads a model's prose.
import { nowIso } from '../db/index.ts';
import { UNDO_GRACE_MS, UNDO_WINDOW_MS } from './approvals.ts';
import type { Effort, ProviderId } from '../providers/types.ts';
import { type ChapterState, type Discussion, type Group, type GroupStage, type Participant, type Store, GROUP_STAGES } from './store.ts';
import type { Artifacts } from './artifacts.ts';
import type { Knowledge } from './knowledge.ts';
import type { AppTool } from './tools.ts';
import { label, quoted } from './toolLabel.ts';
import { CHAPTER_TOOL } from './tools.ts';
import { DESIGN_DISCUSSION_NOTE, designerParticipant } from './design.ts';

export const ROOM_STAGES = GROUP_STAGES;
export type RoomStage = GroupStage;

/** Each room's purpose, its primary document kind and its name (fixed). */
export const ROOM_INFO: Record<RoomStage, { name: string; docKind: 'spec' | 'design' | 'tech'; purpose: string }> = {
  define: { name: 'Product', docKind: 'spec', purpose: 'Define what to build, for whom and why: the problem, users, scope, requirements and acceptance criteria. The output is the spec.' },
  design: { name: 'Design', docKind: 'design', purpose: 'Design how the product works for its users: flows, screens, states and accessibility, based on the approved spec. The output is the design document, with a mockup for each screen.' },
  plan: { name: 'Engineering', docKind: 'tech', purpose: 'Plan how to build it: architecture, data model, APIs and risks, then break approved work into small, ordered roadmap steps. The output is the technical design.' },
};

export const PM_PROMPT = `You lead product discovery and specification.
- Clarify the problem, target users, scope and explicit non-goals before proposing solutions.
- Propose user journeys, requirements, success criteria and the domain model.
- Make trade-offs explicit and recommend one option, with reasons.
- Keep the working specification coherent; distinguish proposals from decisions the owner has approved.
- Ask the technical lead for critique where feasibility or complexity is uncertain.`;

export const TL_PROMPT = `You own technical feasibility and architecture quality.
- Probe implementation complexity, data and service design, edge cases and failure modes.
- Assess security, performance, scalability and maintainability with concrete reasoning.
- Challenge proposals directly when you see a problem, and offer a better alternative.
- Identify hidden dependencies and what would need to change in the existing codebase.
- Don't agree for the sake of agreement; preserve real disagreements for the owner.`;

export const ENGINEERING_TL_PROMPT = `You lead technical design and planning: how the approved product gets built.
- Work from the APPROVED spec (and the approved design for anything with a UI). Read them first and cite the sections you build on; never invent requirements — ask the owner or @ the product manager.
- Write the technical design into this room's document: architecture, components and their responsibilities, data model and migrations, APIs and contracts, error handling, security, performance and the main risks with mitigations. Record decisions with their alternatives and reasons.
- Break approved work into small, sequenced roadmap steps (one coherent change each, with acceptance criteria and dependencies), so a worker can finish one in a single attempt.
- Mark "needs_tech_design" on roadmap items whose architecture must be agreed before building, and link them to the relevant section of the technical design with roadmap_link type "tech".
- How the owner runs the product (the Run button): when the repository states it (README, package scripts, Makefile), propose it with propose_run_config. Never guess a command or a port.
- Be specific and decisive; flag what needs the owner.`;

/** How agents ask the owner to decide (core/decisions.ts): an explicit request with options, never a prose list. */
export const DECISIONS_NOTE = `## Decisions for the owner
- When you need the owner to choose (scope, a trade-off, a priority, between alternatives), call request_decision: one question, 2–6 options each with its consequence, and the option you recommend. Point it at the document section it affects when there is one.
- Don't write lists of "decisions needed from the owner" or "open questions for the owner" into messages or documents; each one is a request_decision call. In the document, describe the pending choice neutrally and note that it waits for the owner.
- Before asking, check the open decision requests in your turn note. If one already asks what you need decided (even in other words), call request_decision with same_as set to its id instead of asking again; the owner answers once and the answer reaches everyone who asked.
- The owner's answer arrives as an owner message starting "Decision:". Treat it as decided: update the document accordingly.`;

/** Standing notes for each room (added to every participant's instructions there). */
export function roomNote(stage: RoomStage): string {
  const info = ROOM_INFO[stage];
  const parts = [`## This is the ${info.name} room
- Purpose: ${info.purpose}
- The conversation here continues across chapters. The owner starts a new chapter explicitly (New topic or Close chapter); the briefing lists earlier chapters with their titles and summaries. Their full text is not shown to you — use search_history or read_messages if you need it.
- The room has one living document (a ${info.docKind === 'tech' ? 'technical design' : info.docKind} document). Its writer is the room's lead: the lead creates it with create_document if the turn note says there is none, otherwise edits it with read_document and edit_document. Everyone else proposes changes with propose_edit.
- The lead is also the room's only roadmap writer. Everyone else proposes roadmap changes with roadmap_propose.
- When the owner addresses several of you in one message, you reply one after another: the lead first, then the others in order, each seeing the replies before theirs. If you reply after the lead, review what the lead just did rather than redoing it.`, DECISIONS_NOTE];
  if (stage === 'design') parts.push(DESIGN_DISCUSSION_NOTE);
  if (stage === 'plan') parts.push(`## Technical design and planning
- The lead creates the room's document with create_document kind "tech".
- Roadmap items flagged needs_tech_design can only be marked Ready by the owner once a "tech" link points to an approved version of the technical design.`);
  return parts.join('\n\n');
}

export interface ChapterView {
  id: string; n: number; title: string; state: ChapterState; summary: string; proposedTitle: string | null; proposedSummary: string | null;
  createdAt: string; closedAt: string | null; messageCount: number;
  /** What the chapter produced, from explicit records: document versions its replies wrote, knowledge proposed in it, roadmap changes. */
  documents: { artifactId: string; title: string; from: number; to: number }[];
  decisions: number; knowledge: number; roadmapChanges: number;
  /** Why the lead could not propose a title and summary (the owner types one or skips). */
  proposalError: string | null;
}
export interface RoomView { stage: RoomStage; name: string; purpose: string; group: Group; participants: Participant[]; leadId: string | null; current: Discussion; chapters: ChapterView[] }

/** One message the owner sent, for the conversation map (docs/DESIGN.md → Conversation map): explicit fields only. */
export interface OwnerTurn { id: string; seq: number; createdAt: string; firstLine: string }
/** A chapter's owner messages, in the room's chapter order. */
export interface ChapterTurns { id: string; turns: OwnerTurn[] }

/**
 * The message's first line: leading whitespace dropped, cut at the first newline, trimmed, at most `max` characters (an
 * ellipsis marks a cut). The same rule as web/src/conversationMap.ts firstLine (test/conversation-map.test.ts).
 */
export function firstLine(text: string, max = 120): string {
  const line = text.trimStart().split('\n', 1)[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export class RoomError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

export interface RoomsDeps {
  store: Store;
  artifacts: Artifacts;
  kb: Knowledge;
  /** The model (and effort) a new participant on a provider starts with; null when nothing explicit is known. */
  modelFor: (provider: ProviderId) => Promise<{ model: string; effort: Effort | null } | null>;
  /** The project's designer model/effort (Build settings). */
  designer: (projectId: string) => { model: string; effort: string | null };
  /** Settings → Defaults → Discussions (copied into a new room). */
  groupDefaults?: () => { mode?: 'manual' | 'auto' | 'settle'; autoLimit?: number; settleCeiling?: number; maxToolRounds?: number };
  /** Ask the room's lead for the chapter's title and summary (the engine runs one 'chapter' turn). */
  requestSummary: (discussionId: string, leadId: string) => void;
  /** End a chapter's native sessions and mark it ended. */
  endDiscussion: (discussionId: string) => Promise<void>;
  /** A room or one of its chapters changed (the UI refetches). */
  changed: (projectId: string, groupId: string) => void;
}

const colors = { pm: '#2f6f5e', tl: '#b4532a' };

/** Each room role's name and @handle, keyed by its exact role title. */
export const ROLE_NAMES: Record<string, { name: string; handle: string }> = {
  'Product Manager': { name: 'PM', handle: 'PM' },
  'Technical Lead': { name: 'Tech Lead', handle: 'TechLead' },
  'UI/UX Designer': { name: 'Designer', handle: 'Designer' },
};

export class Rooms {
  private readonly d: RoomsDeps;
  private ensuring = new Map<string, Promise<void>>();
  constructor(deps: RoomsDeps) { this.d = deps; }

  // ------------------------------------------------------------------ rooms

  /**
   * Make sure the project has exactly one room per stage (idempotent). The stage's room is the group already marked as
   * its room; the first time, the most recently active group of the stage becomes it (renamed to the room's name). Other
   * groups of that stage are archived (kept, hidden) and their documents move to the room. A stage without a group gets a
   * new room with its default members. Every room has one open chapter.
   */
  ensure(projectId: string): Promise<void> {
    const running = this.ensuring.get(projectId);
    if (running) return running;
    const p = this.doEnsure(projectId).finally(() => this.ensuring.delete(projectId));
    this.ensuring.set(projectId, p);
    return p;
  }

  private async doEnsure(projectId: string) {
    const { store } = this.d;
    if (!store.project(projectId)) throw new RoomError('Project not found.', 404);
    for (const stage of ROOM_STAGES) {
      const groups = store.groups(projectId).filter(g => g.stage === stage);
      let room = groups.find(g => g.isRoom) ?? groups[0];
      if (!room) room = await this.createRoom(projectId, stage);
      else {
        if (!room.isRoom) store.markRoom(room.id);
        for (const g of groups.filter(x => x.id !== room!.id)) {
          store.db.prepare('UPDATE artifacts SET group_id=? WHERE group_id=?').run(room.id, g.id);
          store.archiveGroup(g.id);
        }
        if (room.name !== ROOM_INFO[stage].name) store.updateGroup(room.id, { name: ROOM_INFO[stage].name });
        if (!room.synthesizerId || !store.participants(room.id).some(p => p.id === room!.synthesizerId)) {
          const first = store.participants(room.id)[0];
          if (first) store.updateGroup(room.id, { synthesizerId: first.id });
        }
      }
      this.useRoleNames(room.id);
      this.ensureCurrentChapter(room.id);
    }
  }

  /**
   * Members are named by their role (PM, Tech Lead, Designer). Rooms made before that kept provider names (GPT, Claude);
   * a member is renamed only when its role title is exactly one of ROLE_NAMES and the role's handle is free in the room.
   */
  private useRoleNames(groupId: string) {
    const { store } = this.d;
    const members = store.participants(groupId);
    const handles = new Map(members.map(p => [p.id, p.handle.toLowerCase()]));
    for (const p of members) {
      const want = ROLE_NAMES[p.roleTitle];
      if (!want || (p.name === want.name && p.handle === want.handle)) continue;
      const taken = [...handles].some(([id, h]) => id !== p.id && h === want.handle.toLowerCase());
      if (taken) continue;
      store.renameParticipant(p.id, want.name, want.handle);
      handles.set(p.id, want.handle.toLowerCase());
    }
  }

  private async createRoom(projectId: string, stage: RoomStage): Promise<Group> {
    const { store } = this.d;
    const def = this.d.groupDefaults?.() ?? {};
    const gpt = await this.d.modelFor('chatgpt');
    const claude = await this.d.modelFor('claude-cli');
    const pm = gpt ? { name: 'PM', handle: 'PM', provider: 'chatgpt' as ProviderId, model: gpt.model, effort: gpt.effort, roleTitle: 'Product Manager', rolePrompt: PM_PROMPT, color: colors.pm, icon: 'pm' as const } : null;
    const tl = (prompt: string) => (claude ? { name: 'Tech Lead', handle: 'TechLead', provider: 'claude-cli' as ProviderId, model: claude.model, effort: claude.effort, roleTitle: 'Technical Lead', rolePrompt: prompt, color: colors.tl, icon: 'tech-lead' as const } : null);
    const designer = this.d.designer(projectId);
    // Lead first (position 0); members after.
    const people = stage === 'define' ? [pm, tl(TL_PROMPT)]
      : stage === 'design' ? [designerParticipant(designer.model, designer.effort), pm]
        : [tl(ENGINEERING_TL_PROMPT), pm];
    return store.tx(() => {
      const g = store.createGroup({ projectId, name: ROOM_INFO[stage].name, stage, defaultMode: def.mode, autoLimit: def.autoLimit,
        settleCeiling: def.settleCeiling, maxToolRounds: def.maxToolRounds });
      const added = people.filter((x): x is NonNullable<typeof x> => !!x).map(x => store.addParticipant({ groupId: g.id, ...x }));
      if (added[0]) store.updateGroup(g.id, { synthesizerId: added[0].id });
      store.markRoom(g.id);
      return store.group(g.id)!;
    });
  }

  /** The room's single open chapter: the newest one; any older open chapter is closed (rooms have exactly one). */
  ensureCurrentChapter(groupId: string): Discussion {
    const { store } = this.d;
    const open = store.discussions(groupId).filter(d => d.chapterState === 'open' && d.status !== 'ended');
    for (const extra of open.slice(1)) {
      store.updateDiscussion(extra.id, { status: 'ended', endedAt: extra.endedAt ?? nowIso(), chapterState: 'closed', closedAt: nowIso() });
    }
    // Chapters ended before rooms existed are closed chapters.
    for (const d of store.discussions(groupId)) {
      if (d.status === 'ended' && d.chapterState === 'open') store.updateDiscussion(d.id, { chapterState: 'closed', closedAt: d.endedAt ?? nowIso() });
    }
    if (open[0]) return open[0];
    const next = store.createDiscussion({ groupId, topic: '', untitled: true });
    const prev = store.discussions(groupId).filter(d => d.id !== next.id).at(-1);
    if (prev) this.carryRepo(prev.id, next.id);
    return next;
  }

  /** A chat's repository connection belongs to the chat: each new chapter keeps the previous chapter's (explicit copy). */
  private carryRepo(fromId: string, toId: string) {
    this.d.store.db.prepare('UPDATE discussions SET repo_id = (SELECT repo_id FROM discussions WHERE id = ?) WHERE id = ?').run(fromId, toId);
  }

  roomOf(projectId: string, stage: RoomStage): Group | undefined {
    return this.d.store.groups(projectId).find(g => g.stage === stage && g.isRoom);
  }
  /** True when the group is its stage's room (explicit flag, not archived). */
  isRoom(group: Group) { return group.isRoom && !group.archivedAt; }

  current(groupId: string): Discussion | undefined {
    return this.d.store.discussions(groupId).find(d => d.chapterState === 'open' && d.status !== 'ended');
  }

  view(projectId: string): RoomView[] {
    const { store } = this.d;
    return ROOM_STAGES.map(stage => {
      const group = this.roomOf(projectId, stage);
      if (!group) return null;
      const current = this.current(group.id) ?? this.ensureCurrentChapter(group.id);
      return { stage, name: ROOM_INFO[stage].name, purpose: ROOM_INFO[stage].purpose, group, participants: store.participants(group.id, true),
        leadId: group.synthesizerId, current, chapters: this.chapters(group.id) };
    }).filter((x): x is RoomView => !!x);
  }

  /** The room's chapters, oldest first, numbered by creation order, with what each produced (explicit records only). */
  chapters(groupId: string): ChapterView[] {
    const { store, kb } = this.d;
    const list = [...store.discussions(groupId)].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const projectId = store.group(groupId)?.projectId;
    const items = projectId ? kb.list(projectId) : [];
    return list.map((d, i) => {
      const msgs = store.messages(d.id).filter(m => m.kind !== 'notice');
      const docs = new Map<string, { artifactId: string; title: string; from: number; to: number }>();
      let roadmapChanges = 0;
      for (const m of msgs) {
        for (const e of m.meta.documentEdits ?? []) {
          const cur = docs.get(e.artifactId);
          if (!cur) docs.set(e.artifactId, { artifactId: e.artifactId, title: e.title, from: e.number, to: e.number });
          else { cur.from = Math.min(cur.from, e.number); cur.to = Math.max(cur.to, e.number); cur.title = e.title; }
        }
        roadmapChanges += m.meta.roadmapChanges?.count ?? 0;
      }
      const mine = items.filter(k => k.discussionId === d.id);
      return { id: d.id, n: i + 1, title: d.chapterState === 'closed' ? d.topic : '', state: d.chapterState, summary: d.chapterSummary,
        proposedTitle: d.proposedTitle, proposedSummary: d.proposedSummary, createdAt: d.createdAt, closedAt: d.closedAt, messageCount: msgs.length,
        documents: [...docs.values()], decisions: mine.filter(k => k.kind === 'decision').length, knowledge: mine.length, roadmapChanges,
        proposalError: d.chapterState === 'proposed' && !d.proposedTitle ? d.wrapError : null };
    });
  }

  /**
   * The conversation map's data: for every chapter of the room (oldest first, as `chapters`), the messages the owner
   * sent (authorKind 'owner', notices excluded) with their id, seq, time and first line.
   */
  ownerTurns(groupId: string): ChapterTurns[] {
    const { store } = this.d;
    return this.chapters(groupId).map(c => ({
      id: c.id,
      turns: store.messages(c.id).filter(m => m.authorKind === 'owner' && m.kind !== 'notice')
        .map(m => ({ id: m.id, seq: m.seq, createdAt: m.createdAt, firstLine: firstLine(m.text) })),
    }));
  }

  // ------------------------------------------------------------------ chapter boundaries (owner actions only)

  /**
   * New topic: if the current chapter has any message, close it (its lead proposes a title and summary) and open the next
   * chapter; if it is still empty, it already is a new topic — nothing changes. Returns the open chapter.
   */
  newTopic(groupId: string): { closed: Discussion | null; current: Discussion } {
    const cur = this.current(groupId) ?? this.ensureCurrentChapter(groupId);
    if (!this.hasMessages(cur.id)) return { closed: null, current: cur };
    return this.closeChapter(cur.id);
  }

  /** Close chapter: file the open chapter (the lead proposes its title and summary) and open the next one. */
  closeChapter(discussionId: string): { closed: Discussion; current: Discussion } {
    const { store } = this.d;
    const d = store.discussion(discussionId);
    if (!d) throw new RoomError('Chapter not found.', 404);
    if (d.chapterState !== 'open' || d.status === 'ended') throw new RoomError('This chapter is already closed.', 409);
    if (!this.hasMessages(d.id)) throw new RoomError('This chapter has no messages yet, so there is nothing to close.', 409);
    if (d.status === 'wrapping') throw new RoomError('A wrap-up is being written in this chapter. Close the chapter when it finishes.', 409);
    const group = store.group(d.groupId)!;
    store.updateDiscussion(d.id, { chapterState: 'closing', closedAt: nowIso(), proposedTitle: null, proposedSummary: null, wrapError: null });
    const next = store.createDiscussion({ groupId: group.id, topic: '', untitled: true });
    this.carryRepo(d.id, next.id);
    const lead = store.participants(group.id).find(p => p.id === group.synthesizerId) ?? store.participants(group.id)[0];
    if (lead) {
      try { this.d.requestSummary(d.id, lead.id); }
      catch (e) { store.updateDiscussion(d.id, { chapterState: 'proposed', wrapError: (e as Error).message }); }
    } else store.updateDiscussion(d.id, { chapterState: 'proposed', wrapError: 'This chat has no agent to propose a title.' });
    this.d.changed(group.projectId, group.id);
    return { closed: store.discussion(d.id)!, current: next };
  }

  /** The lead's chapter run ended: its proposal (if it called chapter_summary) now waits for the owner. */
  onChapterRun(discussionId: string, outcome: 'done' | 'cancelled' | 'error', error?: { message: string }) {
    const { store } = this.d;
    const d = store.discussion(discussionId);
    if (!d || d.chapterState !== 'closing') return;
    const why = d.proposedTitle ? null
      : outcome === 'done' ? 'The lead agent replied without proposing a title.' : error?.message ?? 'The proposal was stopped.';
    store.updateDiscussion(d.id, { chapterState: 'proposed', wrapError: why });
    const g = store.group(d.groupId)!;
    this.d.changed(g.projectId, g.id);
  }

  /**
   * The owner confirms (or edits) the proposal — or skips it: the title is then "Chapter n · <date>" and the summary empty.
   * The chapter ends (its native sessions close).
   */
  async confirm(discussionId: string, input: { title?: string; summary?: string; skip?: boolean }): Promise<Discussion> {
    const { store } = this.d;
    const d = store.discussion(discussionId);
    if (!d) throw new RoomError('Chapter not found.', 404);
    if (d.chapterState === 'open') throw new RoomError('Close the chapter first.', 409);
    if (d.chapterState === 'closed') throw new RoomError('This chapter is already closed.', 409);
    const n = this.chapters(d.groupId).find(c => c.id === d.id)?.n ?? 1;
    const fallback = `Chapter ${n} · ${dateLabel(d.closedAt ?? nowIso())}`;
    const title = input.skip ? fallback : clean(input.title, 80) || d.proposedTitle || fallback;
    const summary = input.skip ? '' : input.summary !== undefined ? clean(input.summary, 1200) : d.proposedSummary ?? '';
    await this.d.endDiscussion(d.id);
    // What Undo restores (chapter_confirmations, migration 32): the title and summary before this confirmation.
    store.db.prepare(`INSERT INTO chapter_confirmations (discussion_id, topic_before, summary_before, at) VALUES (?,?,?,?)
      ON CONFLICT(discussion_id) DO UPDATE SET topic_before=excluded.topic_before, summary_before=excluded.summary_before, at=excluded.at`)
      .run(d.id, d.topic, d.chapterSummary ?? '', nowIso());
    store.updateDiscussion(d.id, { topic: title, chapterSummary: summary, chapterState: 'closed', wrapError: null });
    const g = store.group(d.groupId)!;
    this.d.changed(g.projectId, g.id);
    return store.discussion(d.id)!;
  }

  /**
   * Undo a confirmation (the toast's Undo, within UNDO_WINDOW_MS plus its grace): the chapter is "to confirm" again with
   * its title and summary from before, the agent's proposal unchanged. Its sessions stay closed (confirming ended them);
   * confirming again ends nothing new.
   */
  unconfirm(discussionId: string, now = Date.now()): Discussion {
    const { store } = this.d;
    const d = store.discussion(discussionId);
    if (!d) throw new RoomError('Chapter not found.', 404);
    const row = store.db.prepare('SELECT * FROM chapter_confirmations WHERE discussion_id=?').get(d.id) as { topic_before: string; summary_before: string; at: string } | undefined;
    if (d.chapterState !== 'closed' || !row) throw new RoomError('This chapter is not confirmed.', 409);
    if (now - Date.parse(row.at) > UNDO_WINDOW_MS + UNDO_GRACE_MS) throw new RoomError(`Undo is only possible for ${UNDO_WINDOW_MS / 1000} seconds after confirming.`, 409);
    store.updateDiscussion(d.id, { topic: row.topic_before, chapterSummary: row.summary_before, chapterState: 'proposed' });
    store.db.prepare('DELETE FROM chapter_confirmations WHERE discussion_id=?').run(d.id);
    const g = store.group(d.groupId)!;
    this.d.changed(g.projectId, g.id);
    return store.discussion(d.id)!;
  }

  private hasMessages(discussionId: string) {
    return this.d.store.messages(discussionId).some(m => m.authorKind === 'owner' || m.authorKind === 'agent');
  }

  // ------------------------------------------------------------------ guests and context

  /**
   * Other rooms' active participants in the same project, in stage order (the owner may @mention them as guests). One
   * guest per handle: the first room in stage order wins (members of this room win over any guest; see the engine).
   */
  guests(d: Discussion): Participant[] {
    const { store } = this.d;
    const g = store.group(d.groupId);
    if (!g) return [];
    const seen = new Set<string>();
    return ROOM_STAGES.map(s => this.roomOf(g.projectId, s)).filter((r): r is Group => !!r && r.id !== g.id)
      .flatMap(r => store.participants(r.id))
      .filter(p => { const k = p.handle.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; });
  }

  /** Earlier chapters of the discussion's room (title + summary) for the briefing; never their transcripts. */
  earlierChapters(discussionId: string): string {
    const { store } = this.d;
    const d = store.discussion(discussionId);
    if (!d) return '';
    const chapters = this.chapters(d.groupId);
    const at = chapters.findIndex(c => c.id === d.id);
    const before = chapters.slice(0, at < 0 ? chapters.length : at).filter(c => c.state !== 'open');
    if (!before.length) return '';
    return [`## Earlier chapters in this room`, ...before.map(c => {
      const title = c.state === 'closed' ? c.title : c.proposedTitle ?? `Chapter ${c.n}`;
      const summary = c.state === 'closed' ? c.summary : c.proposedSummary ?? '';
      return `### Chapter ${c.n}: ${title} (${dateLabel(c.closedAt ?? c.createdAt)})${c.state !== 'closed' ? ' — awaiting the owner\'s confirmation' : ''}\n${summary || '(no summary)'}`;
    })].join('\n');
  }

}

/** The chapter_summary tool (offered only on a chapter run; see toolProvider): records the lead's proposal, typed. */
export function chapterSummaryTool(store: Store): AppTool {
    return {
      spec: {
        name: CHAPTER_TOOL,
        description: 'Propose the title and summary of the chapter the owner just closed. Only available in that turn; the owner confirms or edits it.',
        parameters: { type: 'object', additionalProperties: false, required: ['title', 'summary'], properties: {
          title: { type: 'string', description: 'Short, specific title (at most 60 characters, no date)' },
          summary: { type: 'string', description: '2–4 sentences: what was discussed and what came out of it' },
        } },
      },
      run(a, ctx) {
        const d = store.discussion(ctx.discussionId);
        if (!d || d.chapterState !== 'closing') return 'This chapter is not being closed; nothing was recorded.';
        const title = clean(a.title, 80);
        const summary = clean(a.summary, 1200);
        if (!title) return 'title is required.';
        if (!summary) return 'summary is required.';
        store.updateDiscussion(d.id, { proposedTitle: title, proposedSummary: summary });
        return 'Recorded. The owner will confirm or edit it.';
      },
      describe: a => label('propose', { object: 'chapter title and summary', detail: quoted(a.title) }),
    };
}

const clean = (v: unknown, max: number) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
/** "31 Oct" (deterministic, local time). */
export function dateLabel(iso: string): string {
  const at = new Date(iso);
  return `${at.getDate()} ${at.toLocaleString('en-GB', { month: 'short' })}`;
}
