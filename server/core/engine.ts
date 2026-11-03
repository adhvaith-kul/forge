// Conversation engine: routing, scheduling, budgets, Stop / Wrap Up, crash recovery.
// Every automatic (agent-to-agent) launch is gated here, in code — never by prompt alone.
// Budget and stop semantics adapted from Parley (MIT, see NOTICE).
import { createHash } from 'node:crypto';
import { NO_IMAGES, type Effort, type ImageData, type ProviderAdapter, type ProviderId, type ToolCall, type ToolSpec, type ToolExecutor, type TurnEvent } from '../providers/types.ts';
import { nowIso } from '../db/index.ts';
import { buildTurn, type ContextDeps } from './context.ts';
import { findMentions, ownerRecipients, parseControlTokens, parseOwnerCommand } from './mentions.ts';
import type { EventBus } from './events.ts';
import { ActivityRecorder, RunActivity } from './activity.ts';
import { ReplySegments } from './replyText.ts';
import { fallbackLabel, type ToolLabel, type ToolOutcome } from './toolLabel.ts';
import { CTO_PARTICIPANT_ID, type Discussion, type Message, type MessageMeta, type Mode, type Participant, type Run, type Store } from './store.ts';

export class EngineError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

/** Providers whose native session keeps conversation state between turns. */
const STATEFUL: ReadonlySet<ProviderId> = new Set(['claude-cli']);

export interface ToolProvider {
  /** Tools available to a participant for this run (retrieval, proposals...). */
  /** `imageResults`: the run's adapter hands images in tool results to its model. */
  forRun(ctx: { run: Run; discussion: Discussion; participant: Participant; projectId: string; imageResults?: boolean }): RunTools | undefined;
}
export interface RunTools {
  tools: ToolSpec[];
  execute: ToolExecutor;
  /** The Activity label of a call to one of these tools (toolLabel.ts); undefined for a name it doesn't serve. */
  describe?: (call: ToolCall, outcome?: ToolOutcome) => ToolLabel | undefined;
}

export interface EngineOptions {
  transcriptChars?: number;
  runTimeoutMs?: number;
  checkpointMs?: number;
  maxToolRounds?: number;
  /** Optional deterministic project briefing (KB + artifacts). */
  briefing?: (projectId: string, discussionId: string) => string;
  tools?: ToolProvider;
  /**
   * The participant's view of the discussion's document for the turn note: exists / version / state and its writer;
   * for the writer, the pending proposals to decide; for a proposer, its own proposals' statuses.
   */
  documentLine?: (discussionId: string, participantId: string) => string | undefined;
  /** An image source's bytes, for images attached to the owner's messages (Sources.image). Absent = images aren't sent. */
  image?: (sourceId: string) => ImageData | undefined;
  /** Extra metadata for an agent's message, e.g. the document versions its run wrote. */
  annotate?: (run: Run) => Partial<MessageMeta>;
  /** Owner-explicit skills (`/skill-name` in the triggering owner message) → text added to the turn. */
  expandSkills?: (ownerText: string) => string | undefined;
  /**
   * The project's CTO (docs/ORCHESTRATOR.md §3.5): an owner message that addresses `@CTO` (same leading-mention rule
   * as participants) is handed to it. A group participant whose handle is "CTO" takes precedence.
   */
  cto?: { available(projectId: string): boolean; mention(discussion: Discussion, projectId: string, message: Message): void };
  /**
   * Guests (docs/ARCHITECTURE.md §6.7): participants of the project's other rooms the owner may @mention in this
   * discussion. A guest answers here; room membership does not change. Members' handles take precedence.
   */
  guests?: (discussion: Discussion) => Participant[];
  /** A chapter run (the lead's title and summary after the owner closed the chapter) ended with this outcome. */
  onChapterRun?: (run: Run, outcome: 'done' | 'cancelled' | 'error', error?: { code: string; message: string }) => void;
  /** Read-only repository dir for a participant's run, if repo access is enabled. */
  repoDir?: (projectId: string, discussionId: string) => string | undefined;
  /** Revision (commit SHA) of that repo dir; a change starts a fresh, caught-up native session so citations stay current. */
  repoRevision?: (projectId: string, discussionId: string) => string | undefined;
  /**
   * The plan gate (orchestrator/gating.ts) for a reply on a subscription plan (Claude, ChatGPT), checked before every
   * launch: refused replies fail with `usage_limit` and nothing is sent. Providers without a plan answer allowed.
   */
  planGate?: (provider: ProviderId) => { allowed: boolean; reason?: string };
}

interface Active { controller: AbortController; run: Run; partial: string; timer?: NodeJS.Timeout }

export class Engine {
  readonly store: Store;
  /** Each reply's stored activity (reasoning, tool calls/results); display only. */
  readonly activity: RunActivity;
  readonly bus: EventBus;
  private providers: Map<ProviderId, ProviderAdapter>;
  private opts: Required<Pick<EngineOptions, 'transcriptChars' | 'runTimeoutMs' | 'checkpointMs' | 'maxToolRounds'>> & EngineOptions;
  private active = new Map<string, Active>();            // runId → active run
  private wrapPending = new Set<string>();               // discussions waiting to launch the synthesis run
  private idleWaiters = new Map<string, (() => void)[]>();

  constructor(store: Store, bus: EventBus, providers: ProviderAdapter[], opts: EngineOptions = {}) {
    this.store = store;
    this.activity = new RunActivity(store.db);
    this.bus = bus;
    this.providers = new Map(providers.map(p => [p.id, p]));
    this.opts = { transcriptChars: 48_000, runTimeoutMs: 15 * 60_000, checkpointMs: 1500, maxToolRounds: 40, ...opts };
  }

  provider(id: ProviderId) { return this.providers.get(id); }

  // ------------------------------------------------------------------ recovery

  /** Call once at startup. Runs interrupted by a crash become `unknown`; nothing re-runs automatically. */
  recover() {
    for (const run of this.store.runsByStatus(['running', 'queued', 'awaiting_approval'])) {
      if (run.status === 'running') {
        const { message } = this.store.appendMessage({
          discussionId: run.discussionId, authorKind: 'agent', participantId: run.participantId, causeId: run.triggerMessageId,
          rootId: run.rootId, runId: run.id, status: 'unknown', text: run.partialText ?? '',
          meta: { error: { code: 'interrupted', message: 'The app stopped while this reply was being written. Partial text was kept; use Retry to run it again.' } },
        });
        this.store.updateRun(run.id, { status: 'unknown', messageId: message.id, endedAt: nowIso(), errorCode: 'interrupted' });
      } else {
        this.store.updateRun(run.id, { status: 'cancelled', endedAt: nowIso(), errorCode: 'interrupted', errorMessage: 'App restarted before this turn started' });
      }
    }
    for (const row of this.store.db.prepare(`SELECT id FROM discussions WHERE status='wrapping'`).all() as { id: string }[]) {
      this.store.updateDiscussion(row.id, { status: 'active', wrapError: 'The app restarted before the wrap-up finished.' });
      this.notice(row.id, 'The wrap-up was interrupted when Assembly Line restarted. Choose Wrap up to write it again.');
    }
  }

  // ------------------------------------------------------------------ owner actions

  /**
   * `meta` adds structured facts to the stored message (e.g. a decision answer); `ignoreMentions` routes only by `targets`
   * (or the default route), never by @names in the text — for messages the app writes from structured input.
   */
  /** `sourceIds`: the sources attached to the message (uploaded first, through the sources endpoint), in order. */
  postOwnerMessage(input: { discussionId: string; text: string; clientId?: string; replyToId?: string; targets?: string[]; meta?: MessageMeta; ignoreMentions?: boolean; sourceIds?: string[] }) {
    const d = this.mustDiscussion(input.discussionId);
    if (d.status === 'ended') throw new EngineError('This chapter is closed. Continue in the current chapter.', 409);
    const text = input.text.trim();
    const sourceIds = input.sourceIds ?? [];
    if (!text && !sourceIds.length) throw new EngineError('Write a message before sending.');

    if (input.clientId) {
      const existing = this.store.db.prepare('SELECT id FROM messages WHERE client_id=?').get(input.clientId) as { id: string } | undefined;
      if (existing) return { message: this.store.message(existing.id)!, duplicate: true, runs: [] as Run[] };
    }

    const command = input.ignoreMentions ? null : parseOwnerCommand(text);
    if (command && sourceIds.length) throw new EngineError('Send the command without attachments.');
    const attachments = this.store.attachable(d.id, sourceIds);
    if (command) {
      const { message, duplicate } = this.store.appendMessage({
        discussionId: d.id, authorKind: 'owner', text, clientId: input.clientId, meta: { command: command.kind },
      });
      if (!duplicate) {
        this.emitMessage(message, true);
        if (command.kind === 'wrap') this.wrapUp(d.id); else this.stop(d.id);
      }
      return { message, duplicate, runs: [] as Run[] };
    }

    const people = this.store.participants(d.groupId);
    // Guests from the project's other rooms, addressable by @mention only; a member's handle always wins.
    const memberHandles = new Set(people.map(p => p.handle.toLowerCase()));
    const guests = (this.opts.guests?.(d) ?? []).filter(g => !memberHandles.has(g.handle.toLowerCase()));
    const ctoHandle = this.opts.cto && !people.some(p => p.handle.toLowerCase() === 'cto') ? [{ id: CTO_PARTICIPANT_ID, handle: 'CTO' }] : [];
    // The CTO is reached only by its reserved handle (@CTO), never by @all (which means the room's members).
    const withCto = ctoHandle.length && !input.ignoreMentions ? ownerRecipients(text, people, [...guests, ...ctoHandle]) : [];
    const asksCto = withCto.includes(CTO_PARTICIPANT_ID);
    const projectId = asksCto ? this.store.projectOfDiscussion(d.id)! : '';
    if (asksCto && !this.opts.cto!.available(projectId)) throw new EngineError('The CTO is available when Work mode is on for this project.', 409);
    const targets = asksCto ? withCto.filter(id => id !== CTO_PARTICIPANT_ID) : this.resolveOwnerTargets(d, input.ignoreMentions ? '' : text, people, input.targets, guests);
    if (!targets.length && !asksCto) throw new EngineError('No agent to send this to. Mention an agent with @, or add one in Chat settings.');

    // The owner speaking interrupts any automatic chain still in progress.
    this.interruptAutomaticChains(d.id, 'owner_intervened');

    const { message: posted, duplicate, runs } = this.store.tx(() => {
      const { message, duplicate } = this.store.appendMessage({
        discussionId: d.id, authorKind: 'owner', text, targets, replyToId: input.replyToId ?? null, clientId: input.clientId,
        meta: asksCto || input.meta ? { ...input.meta, ...(asksCto ? { askedCto: true } : {}) } : undefined,
      });
      if (duplicate) return { message, duplicate, runs: [] as Run[] };
      if (attachments.length) this.store.attach(message.id, attachments);
      const mode = d.mode;
      const maxAuto = mode === 'auto' ? d.autoLimit : mode === 'settle' ? d.settleCeiling : 0;
      this.store.createBudget({ rootId: message.id, discussionId: d.id, mode, maxAuto });
      // Several agents addressed at once reply one after another, in a fixed order (the room's lead — the writer — first,
      // then by participant position; guests last), each waiting for the previous run, so a review sees the author's work.
      const runs: Run[] = [];
      for (const pid of replyOrder(targets, this.store.group(d.groupId)?.synthesizerId ?? null, people, guests)) {
        runs.push(this.createRunFor(d, pid, message, message.id, false, 'reply', runs.at(-1)?.id ?? null));
      }
      this.store.updateDiscussion(d.id, { lastAddressedId: targets.length === 1 ? targets[0] : d.lastAddressedId });
      return { message, duplicate, runs };
    });
    const message = attachments.length && !duplicate ? this.store.message(posted.id)! : posted;
    if (!duplicate) {
      this.emitMessage(message, true);
      for (const r of runs) this.emitRun(r);
      this.emitDiscussion(d.id);
      this.store.touchGroup(d.groupId);
      this.pump(d.id);
      if (asksCto) this.opts.cto!.mention(d, projectId, message);
    }
    return { message, duplicate, runs };
  }

  /** A reply written outside a provider run (the CTO's discussion_reply), threaded under the owner's message. */
  postExternalReply(input: { discussionId: string; participantId: string; replyToId: string; text: string; meta?: MessageMeta }): Message {
    const d = this.mustDiscussion(input.discussionId);
    if (d.status === 'ended') throw new EngineError('This chapter is closed.', 409);
    const { message } = this.store.appendMessage({
      discussionId: d.id, authorKind: 'agent', participantId: input.participantId, replyToId: input.replyToId, causeId: input.replyToId,
      rootId: input.replyToId, text: input.text, meta: input.meta,
    });
    this.emitMessage(message, true);
    this.store.touchGroup(d.groupId);
    return message;
  }

  /**
   * A message written outside a provider run that starts its own thread (the CTO's spec_issue_raise). It starts no
   * runs; the room's agents read it in their context like any other message.
   */
  postExternalMessage(input: { discussionId: string; participantId: string; text: string; meta?: MessageMeta }): Message {
    const d = this.mustDiscussion(input.discussionId);
    if (d.status === 'ended') throw new EngineError('This chapter is closed.', 409);
    const { message: m } = this.store.appendMessage({ discussionId: d.id, authorKind: 'agent', participantId: input.participantId, text: input.text, meta: input.meta });
    this.store.db.prepare('UPDATE messages SET root_id=id WHERE id=?').run(m.id); // its own thread, like an owner message
    const message = this.store.message(m.id)!;
    this.emitMessage(message, true);
    this.store.touchGroup(d.groupId);
    return message;
  }

  /** Owner edits a previous message: the old one is superseded, its chain stopped, and the new text sent. */
  editAndResend(messageId: string, text: string, clientId?: string) {
    const old = this.store.message(messageId);
    if (!old || old.authorKind !== 'owner') throw new EngineError('You can edit only your own messages.', 400);
    this.cancelRoot(old.discussionId, old.rootId ?? old.id, 'edited');
    // The edit keeps the message's attachments (those still in the project's sources).
    const sourceIds = (old.attachments ?? []).filter(a => !a.deleted).map(a => a.sourceId);
    const res = this.postOwnerMessage({ discussionId: old.discussionId, text, clientId, replyToId: old.replyToId ?? undefined, targets: undefined, sourceIds });
    this.store.patchMessageMeta(res.message.id, { editOf: old.id });
    this.store.patchMessageMeta(old.id, { supersededBy: res.message.id });
    this.emitMessage(this.store.message(old.id)!, false);
    this.emitMessage(this.store.message(res.message.id)!, false);
    return res;
  }

  /** Manual mode: owner forwards an agent's @mention to its target. */
  sendPending(messageId: string, participantId: string) {
    const m = this.store.message(messageId);
    if (!m || m.authorKind !== 'agent') throw new EngineError('This is not an agent reply.');
    const pending = m.meta.pendingTargets ?? [];
    if (!pending.includes(participantId)) throw new EngineError('No request is waiting for that agent.');
    const d = this.mustDiscussion(m.discussionId);
    if (d.status !== 'active') throw new EngineError('This chapter is not active.', 409);
    const run = this.store.tx(() => {
      this.store.patchMessageMeta(m.id, { pendingTargets: pending.filter(p => p !== participantId) });
      return this.createRunFor(d, participantId, m, m.rootId ?? m.id, false);
    });
    this.emitMessage(this.store.message(m.id)!, false);
    this.emitRun(run);
    this.pump(d.id);
    return run;
  }

  approveRun(runId: string) {
    const run = this.store.run(runId);
    if (!run || run.status !== 'awaiting_approval') throw new EngineError('This reply is no longer waiting for approval.');
    this.emitRun(this.store.updateRun(runId, { status: 'queued' }));
    this.pump(run.discussionId);
  }

  rejectRun(runId: string) {
    const run = this.store.run(runId);
    if (!run || run.status !== 'awaiting_approval') throw new EngineError('This reply is no longer waiting for approval.');
    this.emitRun(this.store.updateRun(runId, { status: 'cancelled', endedAt: nowIso(), errorCode: 'rejected' }));
    this.checkIdle(run.discussionId);
  }

  /** Retry a failed/stopped/unknown agent reply. Owner-initiated, so it does not consume the automatic budget. */
  retry(messageId: string) {
    const m = this.store.message(messageId);
    if (!m?.runId || m.authorKind !== 'agent') throw new EngineError('Nothing to retry.');
    const prev = this.store.run(m.runId)!;
    const d = this.mustDiscussion(m.discussionId);
    if (d.status === 'ended') throw new EngineError('This chapter is closed.', 409);
    const trigger = this.store.message(prev.triggerMessageId)!;
    const run = this.createRunFor(d, prev.participantId, trigger, prev.rootId, false, prev.kind);
    this.store.patchMessageMeta(m.id, { supersededBy: `run:${run.id}` });
    this.emitMessage(this.store.message(m.id)!, false);
    this.emitRun(run);
    this.pump(d.id);
    return run;
  }

  setMode(discussionId: string, patch: { mode?: Mode; autoLimit?: number; settleCeiling?: number; approveEach?: boolean }) {
    const d = this.mustDiscussion(discussionId);
    if (patch.autoLimit != null && (patch.autoLimit < 0 || patch.autoLimit > 50)) throw new EngineError('The automatic reply limit must be from 0 to 50.');
    if (patch.settleCeiling != null && (patch.settleCeiling < 1 || patch.settleCeiling > 100)) throw new EngineError('The maximum number of automatic replies must be from 1 to 100.');
    const next = this.store.updateDiscussion(d.id, patch);
    // Switching to manual stops any chain in progress from launching more automatic turns.
    if (patch.mode === 'manual') this.interruptAutomaticChains(d.id, 'mode_manual');
    this.emitDiscussion(d.id);
    return next;
  }

  /** Per-discussion model/effort override for a participant. Takes effect on that participant's next turn. */
  setOverride(discussionId: string, participantId: string, o: { model?: string; effort?: Effort | null } | null) {
    const d = this.mustDiscussion(discussionId);
    const overrides = { ...d.overrides };
    if (o) overrides[participantId] = o; else delete overrides[participantId];
    this.store.updateDiscussion(d.id, { overrides });
    this.emitDiscussion(d.id);
  }

  /** Stop: cancel queued work, interrupt running work, and fence off late events. */
  stop(discussionId: string) {
    const d = this.mustDiscussion(discussionId);
    this.store.bumpEpoch(d.id);
    this.store.closeAllBudgets(d.id, 'stopped');
    this.wrapPending.delete(d.id);
    for (const r of this.store.runs(d.id, ['queued', 'awaiting_approval'])) {
      this.emitRun(this.store.updateRun(r.id, { status: 'cancelled', endedAt: nowIso(), errorCode: 'stopped' }));
    }
    for (const a of this.active.values()) if (a.run.discussionId === d.id) a.controller.abort();
    if (d.status === 'wrapping') this.store.updateDiscussion(d.id, { status: 'active', wrapError: 'The wrap-up was stopped before it started.' });
    this.emitDiscussion(d.id);
    this.checkIdle(d.id);
  }

  /** Stop a single running or queued run. */
  stopRun(runId: string) {
    const a = this.active.get(runId);
    if (a) { a.controller.abort(); return; }
    const run = this.store.run(runId);
    if (run && (run.status === 'queued' || run.status === 'awaiting_approval')) {
      this.emitRun(this.store.updateRun(runId, { status: 'cancelled', endedAt: nowIso(), errorCode: 'stopped' }));
      this.checkIdle(run.discussionId);
    }
  }

  /**
   * Wrap Up: no new automatic turns; running turns finish; then exactly one synthesis turn.
   * Synthesis output is never routed, so it cannot restart the debate.
   */
  wrapUp(discussionId: string, synthesizerId?: string, purpose: 'synthesis' | 'chapter' = 'synthesis') {
    const d = this.mustDiscussion(discussionId);
    if (d.status === 'ended') throw new EngineError('This chapter is closed.', 409);
    if (d.status === 'wrapping') return;
    const people = this.store.participants(d.groupId);
    if (!people.length) throw new EngineError('No agent is available to write the wrap-up.');
    const group = this.store.group(d.groupId)!;
    const synth = synthesizerId ?? group.synthesizerId ?? people[0].id;
    if (!people.some(p => p.id === synth)) throw new EngineError('The agent chosen to write the wrap-up is not in this chat.');
    this.store.updateDiscussion(d.id, { status: 'wrapping', wrapError: null });
    this.store.closeAllBudgets(d.id, 'wrap_up');
    for (const r of this.store.runs(d.id, ['queued', 'awaiting_approval'])) {
      if (r.automatic) this.emitRun(this.store.updateRun(r.id, { status: 'cancelled', endedAt: nowIso(), errorCode: 'wrap_up' }));
    }
    this.wrapSynth.set(d.id, synth);
    this.wrapPurpose.set(d.id, purpose);
    this.wrapPending.add(d.id);
    this.emitDiscussion(d.id);
    this.pump(d.id);
  }
  private wrapSynth = new Map<string, string>();
  private wrapPurpose = new Map<string, 'synthesis' | 'chapter'>();

  /**
   * The owner closed a chapter (docs/ARCHITECTURE.md §6.7): exactly one turn of the room's lead, asked to propose the
   * chapter's title and summary with the chapter_summary tool. Same mechanics as Wrap up (no automatic turns; running
   * turns finish first; the output is never routed), but it writes no chat message.
   */
  requestChapterSummary(discussionId: string, leadId: string) { this.wrapUp(discussionId, leadId, 'chapter'); }

  /** End the discussion: native sessions closed; the transcript and synthesis stay. */
  async endDiscussion(discussionId: string) {
    const d = this.mustDiscussion(discussionId);
    if (this.store.runs(d.id, ['running', 'queued', 'awaiting_approval']).length) this.stop(d.id);
    await this.waitIdle(d.id);
    for (const s of this.store.sessions(d.id)) {
      await this.providers.get(s.provider)?.closeSession(sessionKey(d.id, s.participantId, s.fingerprint)).catch(() => {});
    }
    this.store.updateDiscussion(d.id, { status: 'ended', endedAt: nowIso() });
    this.emitDiscussion(d.id);
  }

  /** Resolves once the discussion has no queued, waiting or running runs (and no pending synthesis). */
  waitIdle(discussionId: string): Promise<void> {
    if (this.isIdle(discussionId)) return Promise.resolve();
    return new Promise(res => {
      const list = this.idleWaiters.get(discussionId) ?? [];
      list.push(res);
      this.idleWaiters.set(discussionId, list);
    });
  }

  // ------------------------------------------------------------------ scheduling

  private resolveOwnerTargets(d: Discussion, text: string, people: Participant[], explicit?: string[], guests: Participant[] = []): string[] {
    const ids = new Set(people.map(p => p.id));
    // Guests are reached only by an explicit @mention; default routing stays within the room's members.
    const mentioned = ownerRecipients(text, people, guests);
    if (mentioned.length) return mentioned;
    if (explicit?.length) return explicit.filter(id => ids.has(id));
    const group = this.store.group(d.groupId)!;
    return defaultTargets(group.defaultRoute, d.lastAddressedId, people);
  }

  private createRunFor(d: Discussion, participantId: string, trigger: Message, rootId: string, automatic: boolean,
    kind: Run['kind'] = 'reply', afterRunId: string | null = null): Run {
    const p = this.store.participant(participantId);
    if (!p) throw new EngineError('Agent not found.');
    const { model, effort } = effectiveSettings(d, p);
    const fresh = this.store.discussion(d.id)!;
    return this.store.createRun({
      discussionId: d.id, participantId, triggerMessageId: trigger.id, rootId, kind, automatic,
      status: automatic && fresh.approveEach ? 'awaiting_approval' : 'queued',
      epoch: fresh.epoch, provider: p.provider, model, effort, afterRunId,
    });
  }

  /** Start every runnable queued run: one run per participant at a time. */
  pump(discussionId: string) {
    const d = this.store.discussion(discussionId);
    if (!d) return;
    const busy = new Set([...this.active.values()].filter(a => a.run.discussionId === d.id).map(a => a.run.participantId));
    const queued = this.store.runs(d.id, ['queued']);
    for (const run of queued) {
      if (run.epoch < d.epoch || d.status === 'ended') {
        this.emitRun(this.store.updateRun(run.id, { status: 'cancelled', endedAt: nowIso(), errorCode: 'stale' }));
        continue;
      }
      if (d.status === 'wrapping' && run.kind === 'reply') continue; // owner turns wait until the synthesis (or chapter summary) is done
      if (busy.has(run.participantId)) continue;
      // Sequential replies: wait while the run it follows is still queued, waiting for approval or running.
      if (run.afterRunId && ['queued', 'awaiting_approval', 'running'].includes(this.store.run(run.afterRunId)?.status ?? '')) continue;
      busy.add(run.participantId);
      void this.execute(run);
    }
    // Wrap-up: once nothing else is running, launch exactly one synthesis run.
    if (d.status === 'wrapping' && this.wrapPending.has(d.id) && ![...this.active.values()].some(a => a.run.discussionId === d.id)) {
      this.wrapPending.delete(d.id);
      const synthId = this.wrapSynth.get(d.id)!;
      const last = this.store.messages(d.id).filter(m => m.kind !== 'notice').at(-1);
      if (!last) { this.store.updateDiscussion(d.id, { status: 'active' }); this.emitDiscussion(d.id); this.checkIdle(d.id); return; }
      const run = this.createRunFor(d, synthId, last, last.rootId ?? last.id, false, this.wrapPurpose.get(d.id) ?? 'synthesis');
      this.wrapPurpose.delete(d.id);
      this.emitRun(run);
      void this.execute(run);
      return;
    }
    this.checkIdle(d.id);
  }

  private async execute(queuedRun: Run) {
    const run = this.store.updateRun(queuedRun.id, { status: 'running', startedAt: nowIso() });
    const active: Active = { controller: new AbortController(), run, partial: '' };
    this.active.set(run.id, active);
    this.emitRun(run);
    let finalText = '';
    let outcome: 'done' | 'cancelled' | 'error' = 'error';
    let recorder: ActivityRecorder | undefined;
    let errorInfo: { code: string; message: string } | undefined;
    let reported: string | null = null;
    let packetSeq = 0;
    let sess: { key: string; fingerprint: string } | undefined;
    // Text between tool calls is narration (activity); the message body is the text after the last call (replyText.ts).
    const segments = new ReplySegments();
    try {
      const d = this.mustDiscussion(run.discussionId);
      const p = this.store.participant(run.participantId)!;
      const adapter = this.providers.get(p.provider);
      if (!adapter) throw Object.assign(new Error(`Provider "${p.provider}" is not available`), { code: 'provider_unavailable' });
      const plan = this.opts.planGate?.(p.provider);
      if (plan && !plan.allowed) throw Object.assign(new Error(plan.reason ?? 'The provider reports a usage limit.'), { code: 'usage_limit' });
      const group = this.store.group(d.groupId)!;
      const project = this.store.project(group.projectId)!;
      // Members plus the guests taking part in this discussion (a guest's own run makes it one).
      const people = this.store.discussionParticipants(d.id);
      const stateful = STATEFUL.has(p.provider);
      const existing = this.store.session(d.id, p.id);
      const deps: ContextDeps = {
        project, group, discussion: d, participants: people, self: p, briefing: this.opts.briefing?.(project.id, d.id),
      };
      const trigger = this.store.message(run.triggerMessageId)!;
      const budget = this.store.budget(run.rootId);
      const budgetLeft = budget && !budget.closed && budget.mode !== 'manual' ? Math.max(0, budget.maxAuto - budget.launches) : undefined;
      const repoDir = this.opts.repoDir?.(project.id, d.id);
      const messages = this.store.messages(d.id);
      const probe = buildTurn(deps, { messages, cursorSeq: 0, stateful, freshSession: true, note: { run, trigger, budgetLeft, documentLine: this.opts.documentLine?.(d.id, p.id) } });
      const repoKey = repoDir ? `${repoDir}@${this.opts.repoRevision?.(project.id, d.id) ?? ''}` : undefined;
      const fp = sessionFingerprint(probe.fingerprint, run.modelRequested, run.effort, repoKey);
      const freshSession = !existing || existing.fingerprint !== fp;
      if (existing && existing.fingerprint !== fp) {
        await adapter.closeSession(sessionKey(d.id, p.id, existing.fingerprint)).catch(() => {});
        if (stateful) this.notice(d.id, `${p.name}'s settings changed, so ${p.name} started afresh with a summary of this chapter so far.`);
      }
      // Images: what the adapter says this model takes (never assumed); the owner's attached images go with the turn.
      const imageSupport = await adapter.imageSupport?.(run.modelRequested).catch(() => NO_IMAGES) ?? NO_IMAGES;
      const image = this.opts.image;
      const packet = buildTurn(deps, {
        messages, cursorSeq: freshSession ? 0 : existing!.cursorSeq, stateful, freshSession,
        note: { run, trigger, budgetLeft, documentLine: this.opts.documentLine?.(d.id, p.id) }, maxChars: this.opts.transcriptChars,
        images: image ? { supported: imageSupport.input, load: image } : undefined,
      });
      if (trigger.authorKind === 'owner' && this.opts.expandSkills) {
        const extra = this.opts.expandSkills(trigger.text);
        const last = packet.input[packet.input.length - 1];
        if (extra && last) last.text += `\n\nThe owner explicitly invoked these skills for this turn:\n${extra}`;
      }
      packetSeq = packet.deliveredSeq;
      sess = { key: sessionKey(d.id, p.id, fp), fingerprint: fp };
      if (freshSession) {
        this.store.upsertSession({ discussionId: d.id, participantId: p.id, provider: p.provider, providerSessionId: null,
          model: run.modelRequested, effort: run.effort, cursorSeq: 0, fingerprint: fp });
      }
      const tools = this.opts.tools?.forRun({ run, discussion: d, participant: p, projectId: project.id, imageResults: imageSupport.toolResults });
      active.timer = setTimeout(() => {
        errorInfo = { code: 'timeout', message: `No result after ${Math.round(this.opts.runTimeoutMs / 60000)} min` };
        active.controller.abort();
      }, this.opts.runTimeoutMs);
      let lastCheckpoint = Date.now();
      // Each call's Activity label: the app tool's own describe(), else the provider's table for its native tools, else
      // "Used <name>". A label never breaks a run.
      const describe = (call: ToolCall, outcome?: ToolOutcome): ToolLabel => {
        try { return tools?.describe?.(call, outcome) ?? adapter.describeTool?.(call, { repoDir }) ?? fallbackLabel(call.name); }
        catch { return fallbackLabel(call.name); }
      };
      recorder = new ActivityRecorder({ store: this.activity, runId: run.id, flushMs: this.opts.checkpointMs, describe,
        emit: update => { if (this.store.discussion(d.id)!.epoch === run.epoch) this.bus.emit({ type: 'run.activity', discussionId: d.id, runId: run.id, update }); } });

      const events: AsyncIterable<TurnEvent> = adapter.runTurn({
        sessionKey: sess.key, model: run.modelRequested, effort: run.effort ?? undefined, instructions: packet.instructions,
        input: packet.input, tools: tools?.tools, executeTool: tools?.execute, maxToolRounds: group.maxToolRounds ?? this.opts.maxToolRounds,
        repoDir, signal: active.controller.signal,
      });
      for await (const ev of events) {
        if (this.store.discussion(d.id)!.epoch !== run.epoch && !active.controller.signal.aborted) active.controller.abort();
        switch (ev.type) {
          case 'session':
            this.store.updateRun(run.id, { providerSessionId: ev.providerSessionId });
            break;
          case 'model':
            reported = ev.reported;
            break;
          case 'text':
            active.partial += ev.delta;
            segments.text(ev.delta);
            if (this.store.discussion(d.id)!.epoch === run.epoch) this.bus.emit({ type: 'run.delta', discussionId: d.id, runId: run.id, delta: ev.delta });
            if (Date.now() - lastCheckpoint > this.opts.checkpointMs) {
              this.store.updateRun(run.id, { partialText: active.partial });
              lastCheckpoint = Date.now();
            }
            break;
          case 'reasoning':
            recorder.reasoning(ev.delta);
            break;
          case 'tool_call': {
            const narration = segments.toolCall();
            if (narration) recorder.narration(narration);
            recorder.toolCall(ev.call);
            break;
          }
          case 'tool_result':
            recorder.toolResult(ev.result);
            break;
          case 'usage':
            this.store.updateRun(run.id, { usage: mergeUsage(this.store.run(run.id)!.usage, ev.usage) });
            break;
          case 'limits':
            this.store.updateRun(run.id, { limits: ev.limits });
            break;
          case 'notice':
            if (ev.code === 'reasoning_summary_unavailable') recorder.notice(ev.message);
            else if (ev.level === 'warn') this.notice(d.id, `${p.name}: ${ev.message}`);
            break;
          case 'done':
            finalText = segments.body(ev.text || active.partial);
            outcome = 'done';
            break;
          case 'cancelled':
            finalText = segments.body(ev.partialText || active.partial);
            outcome = errorInfo ? 'error' : 'cancelled';
            break;
          case 'error':
            finalText = segments.body(active.partial);
            errorInfo = { code: ev.code, message: ev.message };
            outcome = 'error';
            break;
        }
      }
      if (outcome === 'error' && !errorInfo) {
        errorInfo = { code: 'no_result', message: 'The provider ended the turn without a result' };
      }
    } catch (e) {
      outcome = 'error';
      errorInfo = { code: (e as { code?: string }).code ?? 'internal', message: (e as Error).message };
      finalText = segments.body(active.partial);
    } finally {
      if (active.timer) clearTimeout(active.timer);
      recorder?.close();
    }

    // Deliveries count as seen when the provider processed the turn (done or interrupted mid-stream).
    if ((outcome === 'done' || outcome === 'cancelled') && sess) {
      const cur = this.store.session(run.discussionId, run.participantId);
      if (cur) this.store.upsertSession({ ...cur, cursorSeq: Math.max(cur.cursorSeq, packetSeq),
        providerSessionId: this.store.run(run.id)!.providerSessionId ?? cur.providerSessionId });
    }
    this.active.delete(run.id);
    try {
      this.finish(run, outcome, finalText, errorInfo, reported);
    } finally {
      this.pump(run.discussionId);
    }
  }

  /**
   * A retried reply (Retry marks the old message `supersededBy: run:<id>`) links forward to the message the retry produced,
   * as an explicit `retriedAs`, so the transcript can show the old one as "retried as #n".
   */
  private linkRetry(run: Run, message: Message | undefined) {
    if (!message) return;
    const old = this.store.messages(run.discussionId).find(m => m.meta.supersededBy === `run:${run.id}`);
    if (!old) return;
    this.store.patchMessageMeta(old.id, { retriedAs: message.id });
    this.emitMessage(this.store.message(old.id)!, false);
  }

  private finish(run: Run, outcome: 'done' | 'cancelled' | 'error', text: string, err: { code: string; message: string } | undefined,
    reported: string | null) {
    const d = this.mustDiscussion(run.discussionId);
    const p = this.store.participant(run.participantId)!;
    const trigger = this.store.message(run.triggerMessageId)!;
    const base = { discussionId: d.id, authorKind: 'agent' as const, participantId: p.id, causeId: trigger.id,
      rootId: run.rootId, runId: run.id, replyToId: trigger.authorKind === 'owner' ? trigger.id : null };
    const extra: Partial<MessageMeta> = { ...(this.opts.annotate?.(run) ?? {}), effort: run.effort ?? undefined,
      automatic: run.automatic || undefined };

    if (run.kind === 'chapter') {
      // The proposal arrives through the chapter_summary tool (explicit fields); the turn's text is not a chat message.
      this.emitRun(this.store.updateRun(run.id, { status: outcome === 'done' ? 'done' : outcome === 'cancelled' ? 'cancelled' : 'failed',
        endedAt: nowIso(), partialText: null, modelReported: reported, errorCode: err?.code ?? null, errorMessage: err?.message ?? null }));
      this.store.updateDiscussion(d.id, { status: 'active', mode: 'manual' });
      this.opts.onChapterRun?.(this.store.run(run.id)!, outcome, err);
      this.emitDiscussion(d.id);
      return;
    }

    if (outcome !== 'done') {
      const status = outcome === 'cancelled' ? 'stopped' as const : 'failed' as const;
      let message: Message | undefined;
      if (text.trim() || status === 'failed') {
        message = this.store.appendMessage({ ...base, kind: run.kind === 'synthesis' ? 'synthesis' : 'chat', status, text,
          meta: { ...extra, ...(err ? { error: err, modelReported: reported ?? undefined } : {}) } }).message;
        this.emitMessage(message, true);
        this.linkRetry(run, message);
      }
      this.emitRun(this.store.updateRun(run.id, {
        status: status === 'stopped' ? 'cancelled' : 'failed', endedAt: nowIso(), messageId: message?.id ?? null,
        partialText: null, modelReported: reported, errorCode: err?.code ?? (status === 'stopped' ? 'stopped' : null), errorMessage: err?.message ?? null,
      }));
      if (err?.code === 'usage_limit' || err?.code === 'model_mismatch' || err?.code === 'billing_source') this.store.closeBudget(run.rootId, err.code);
      if (run.kind === 'synthesis') {
        this.store.updateDiscussion(d.id, { status: 'active',
          wrapError: err?.message ?? (status === 'stopped' ? 'The wrap-up was stopped before it finished.' : 'The wrap-up failed.') });
        this.emitDiscussion(d.id);
      }
      return;
    }

    const tokens = parseControlTokens(text);
    const people = this.store.discussionParticipants(d.id);
    if (run.kind === 'synthesis') {
      const { message } = this.store.appendMessage({ ...base, kind: 'synthesis', text: tokens.cleaned || text, meta: { ...extra, modelReported: reported ?? undefined } });
      this.emitMessage(message, true);
      this.linkRetry(run, message);
      this.emitRun(this.store.updateRun(run.id, { status: 'done', endedAt: nowIso(), messageId: message.id, partialText: null, modelReported: reported }));
      // Back to manual after a wrap-up so the debate cannot restart on its own.
      this.store.updateDiscussion(d.id, { status: 'active', mode: 'manual', synthesisMessageId: message.id });
      this.emitDiscussion(d.id);
      return;
    }

    if (tokens.pass) {
      const { message } = this.store.appendMessage({ ...base, text: '', meta: { ...extra, passed: true, modelReported: reported ?? undefined } });
      this.emitMessage(message, true);
      this.linkRetry(run, message);
      this.emitRun(this.store.updateRun(run.id, { status: 'done', endedAt: nowIso(), messageId: message.id, partialText: null, modelReported: reported }));
      return;
    }

    // Only explicit @mentions route (no implicit answer-return).
    const others = people.filter(x => x.id !== p.id);
    const targets = findMentions(tokens.cleaned, others);
    const { message } = this.store.appendMessage({
      ...base, text: tokens.cleaned, targets,
      meta: { ...extra, settled: tokens.settled || undefined, needsOwner: tokens.needsOwner || undefined, modelReported: reported ?? undefined },
    });
    this.emitRun(this.store.updateRun(run.id, { status: 'done', endedAt: nowIso(), messageId: message.id, partialText: null, modelReported: reported }));
    this.route(d, message, run, tokens);
    this.emitMessage(this.store.message(message.id)!, true);
    this.linkRetry(run, message);
  }

  /** Agent → agent routing. All limits are enforced here. */
  private route(d0: Discussion, msg: Message, run: Run, tokens: { settled: boolean; needsOwner: boolean }) {
    const d = this.mustDiscussion(d0.id);
    // A mentioned agent that already has a reply queued for this owner message (sequential replies, §7) answers in that
    // turn, which reads this message; no second turn is started or offered for it.
    const queued = new Set(this.store.runs(d.id, ['queued', 'awaiting_approval']).filter(r => r.rootId === run.rootId).map(r => r.participantId));
    const targets = msg.targets.filter(t => !queued.has(t));
    if (!targets.length && !tokens.needsOwner && !tokens.settled) return;
    const budget = this.store.budget(run.rootId);
    const unrouted: { participantId: string; reason: string }[] = [];
    const block = (reason: string) => { for (const t of targets) unrouted.push({ participantId: t, reason }); };

    if (d.status !== 'active') block(d.status === 'wrapping' ? 'wrap_up' : 'ended');
    else if (run.epoch !== d.epoch) block('stopped');
    else if (d.mode === 'manual' || !budget || budget.mode === 'manual') {
      if (targets.length) this.store.patchMessageMeta(msg.id, { pendingTargets: targets });
      return;
    } else {
      if (budget.mode === 'settle') {
        if (tokens.needsOwner) this.store.closeBudget(run.rootId, 'needs_owner');
        else if (this.allSettled(d.id, run.rootId, d.groupId)) this.store.closeBudget(run.rootId, 'settled');
      }
      const created: Run[] = [];
      for (const t of targets) {
        const b = this.store.budget(run.rootId)!;
        if (b.closed) { unrouted.push({ participantId: t, reason: b.closeReason ?? 'closed' }); continue; }
        if (!this.store.reserveLaunch(run.rootId)) {
          this.store.closeBudget(run.rootId, 'limit');
          unrouted.push({ participantId: t, reason: 'limit' });
          continue;
        }
        created.push(this.createRunFor(d, t, msg, run.rootId, true));
      }
      for (const r of created) this.emitRun(r);
    }
    if (unrouted.length) {
      this.store.patchMessageMeta(msg.id, { unrouted });
      const b = this.store.budget(run.rootId);
      const reason = unrouted[0].reason;
      const people = this.store.discussionParticipants(d.id);
      const names = unrouted.map(u => people.find(p => p.id === u.participantId)?.name).filter(Boolean).join(', ');
      const text = reason === 'limit'
        ? `Automatic reply limit reached (${b?.launches} of ${b?.maxAuto}). ${names} did not reply. Mention ${names} to continue.`
        : reason === 'settled' ? `The agents agreed, so ${names} did not reply.`
          : reason === 'needs_owner' ? `An agent needs your input. Automatic replies are paused.`
              : reason === 'wrap_up' ? `Writing the wrap-up, so ${names} did not reply.`
                : `${names} did not reply (${reason.replace(/_/g, ' ')}).`;
      this.notice(d.id, text, msg.rootId ?? undefined);
    } else if (tokens.needsOwner || (budget?.mode === 'settle' && this.store.budget(run.rootId)?.closed)) {
      const b = this.store.budget(run.rootId)!;
      if (b.closeReason === 'needs_owner') this.notice(d.id, 'An agent needs your input. Automatic replies are paused.', msg.rootId ?? undefined);
      else if (b.closeReason === 'settled') this.notice(d.id, 'The agents agreed. Automatic replies have stopped.', msg.rootId ?? undefined);
    }
  }

  /**
   * Settled = every agent that spoke in this chain has its latest message marked [settled], and at least
   * two agents have spoken (one agent declaring itself settled does not end a debate the other hasn't joined).
   */
  private allSettled(discussionId: string, rootId: string, groupId: string) {
    const chain = this.store.messages(discussionId).filter(m => m.rootId === rootId && m.authorKind === 'agent' && !m.meta.passed);
    const latest = new Map<string, Message>();
    for (const m of chain) latest.set(m.participantId!, m);
    const required = Math.min(2, this.store.participants(groupId).length);
    return latest.size >= required && [...latest.values()].every(m => m.meta.settled);
  }

  private interruptAutomaticChains(discussionId: string, reason: string) {
    this.store.closeAllBudgets(discussionId, reason);
    for (const r of this.store.runs(discussionId, ['queued', 'awaiting_approval'])) {
      if (r.automatic) this.emitRun(this.store.updateRun(r.id, { status: 'cancelled', endedAt: nowIso(), errorCode: reason }));
    }
  }

  private cancelRoot(discussionId: string, rootId: string, reason: string) {
    this.store.closeBudget(rootId, reason);
    for (const r of this.store.runs(discussionId, ['queued', 'awaiting_approval', 'running'])) {
      if (r.rootId !== rootId) continue;
      const a = this.active.get(r.id);
      if (a) a.controller.abort();
      else this.emitRun(this.store.updateRun(r.id, { status: 'cancelled', endedAt: nowIso(), errorCode: reason }));
    }
  }

  // ------------------------------------------------------------------ helpers

  private isIdle(discussionId: string) {
    return ![...this.active.values()].some(a => a.run.discussionId === discussionId)
      && !this.wrapPending.has(discussionId)
      && this.store.runs(discussionId, ['queued']).length === 0;
  }

  private checkIdle(discussionId: string) {
    if (!this.isIdle(discussionId)) return;
    const waiters = this.idleWaiters.get(discussionId);
    if (!waiters) return;
    this.idleWaiters.delete(discussionId);
    for (const w of waiters) w();
  }

  private mustDiscussion(id: string) {
    const d = this.store.discussion(id);
    if (!d) throw new EngineError('Chapter not found.', 404);
    return d;
  }

  notice(discussionId: string, text: string, rootId?: string) {
    const { message } = this.store.appendMessage({ discussionId, authorKind: 'system', kind: 'notice', text, rootId: rootId ?? null });
    this.emitMessage(message, true);
  }

  private emitMessage(message: Message, created: boolean) {
    this.bus.emit({ type: created ? 'message.created' : 'message.updated', discussionId: message.discussionId, message });
  }
  private emitRun(run: Run) { this.bus.emit({ type: 'run.updated', discussionId: run.discussionId, run }); }
  private emitDiscussion(id: string) {
    const discussion = this.store.discussion(id);
    if (discussion) this.bus.emit({ type: 'discussion.updated', discussionId: id, discussion });
  }

  async shutdown() {
    for (const a of this.active.values()) a.controller.abort();
    for (const p of this.providers.values()) await p.shutdown().catch(() => {});
  }
}

/**
 * The order in which several agents addressed by one owner message reply (fixed rule, docs/ARCHITECTURE.md §7): the
 * room's lead first (the writer of its document and roadmap), then the other members by participant position, then
 * guests in the order the room lists them. Only the given targets are returned; nothing else reorders them.
 */
export function replyOrder(targets: string[], leadId: string | null, members: Participant[], guests: Participant[] = []): string[] {
  const wanted = new Set(targets);
  const ordered = [...members].sort((a, b) => a.position - b.position).map(p => p.id);
  const out = [
    ...(leadId && wanted.has(leadId) ? [leadId] : []),
    ...ordered.filter(id => id !== leadId && wanted.has(id)),
    ...guests.map(g => g.id).filter(id => id !== leadId && wanted.has(id)),
  ];
  // Anything not found in either list keeps its given place at the end (not expected: targets come from those lists).
  for (const id of targets) if (!out.includes(id)) out.push(id);
  return [...new Set(out)];
}

export function defaultTargets(route: string, lastAddressed: string | null, people: Participant[]): string[] {
  if (!people.length) return [];
  if (route === 'all') return people.map(p => p.id);
  if (route.startsWith('participant:')) {
    const id = route.slice('participant:'.length);
    return people.some(p => p.id === id) ? [id] : [people[0].id];
  }
  return lastAddressed && people.some(p => p.id === lastAddressed) ? [lastAddressed] : [people[0].id];
}

export function effectiveSettings(d: Discussion, p: Participant): { model: string; effort: Effort | null } {
  const o = d.overrides[p.id];
  return { model: o?.model ?? p.model, effort: o && 'effort' in o ? o.effort ?? null : p.effort };
}

function sessionFingerprint(instructionsFp: string, model: string, effort: Effort | null, repoDir?: string) {
  return createHash('sha256').update([instructionsFp, model, effort ?? '', repoDir ?? ''].join('|')).digest('hex').slice(0, 16);
}

export function sessionKey(discussionId: string, participantId: string, fingerprint: string) {
  return `${discussionId}:${participantId}:${fingerprint}`;
}

function providerLabel(p: ProviderId) { return p === 'claude-cli' ? 'Claude' : p === 'chatgpt' ? 'ChatGPT' : p === 'openrouter' ? 'OpenRouter' : p; }

function mergeUsage(a: Run['usage'], b: NonNullable<Run['usage']>): NonNullable<Run['usage']> {
  const out: Record<string, number> = { ...(a ?? {}) } as Record<string, number>;
  for (const [k, v] of Object.entries(b)) if (typeof v === 'number') out[k] = (out[k] ?? 0) + v;
  return out;
}
