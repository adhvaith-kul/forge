// Mirrors of the server's JSON shapes (server/core/store.ts, server/providers/types.ts).
import type { RoleIcon } from './roleIcons.ts';
import type { ProjectColor, ProjectIcon } from './projectIcons.ts';
export type Mode = 'manual' | 'auto' | 'settle';
export type Effort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ProviderId = 'chatgpt' | 'claude-cli' | 'openrouter' | 'fake';

export interface Project {
  id: string; name: string; description: string; instructions: string; createdAt: string;
  archivedAt?: string | null;
  /** Latest activity anywhere in the project (server-computed; used for ordering). */
  lastActivityAt?: string;
  /** Queued, waiting or running model turns in the project (server-computed). */
  activeRuns?: number;
  /** Work mode (docs/ORCHESTRATOR.md §6): when on, the CTO takes messages and may start agents. Off by default. */
  workMode?: boolean;
  /** The owner's chosen icon and colour (web/src/projectIcons.ts): a folder in neutral until chosen. */
  icon: ProjectIcon; color: ProjectColor;
}
/** The assembly-line stage a room belongs to (server/core/store.ts GROUP_STAGES): Product, Design, Engineering. */
export type GroupStage = 'define' | 'design' | 'plan';
export interface Group {
  id: string; projectId: string; name: string; instructions: string; defaultRoute: string; defaultMode: Mode;
  /** The stage whose room this is: Define (Product), Design (Design) or Plan (Engineering). */
  stage: GroupStage;
  /** Explicit: this group is its stage's room (server/core/rooms.ts). */
  isRoom?: boolean;
  autoLimit: number; settleCeiling: number; approveEach: boolean; synthesizerId: string | null; createdAt: string; lastActivityAt: string;
  /** Tool-call rounds one reply may make (owner setting, 1–500). */
  maxToolRounds: number;
}
export interface Participant {
  id: string; groupId: string; name: string; handle: string; provider: ProviderId; model: string; effort: Effort | null;
  roleTitle: string; rolePrompt: string; color: string; position: number; active: boolean;
  /** The role icon (web/src/roleIcons.ts), chosen explicitly; null shows initials. */
  icon: RoleIcon | null;
}
export interface Discussion {
  id: string; groupId: string; topic: string; status: 'active' | 'wrapping' | 'ended'; mode: Mode; autoLimit: number;
  settleCeiling: number; approveEach: boolean; epoch: number; lastAddressedId: string | null;
  overrides: Record<string, { model?: string; effort?: Effort | null }>; synthesisMessageId: string | null;
  createdAt: string; endedAt: string | null;
  /** Why the latest wrap-up failed, was stopped or interrupted; null once a new wrap-up starts (server-recorded). */
  wrapError: string | null;
  /** A room's chapter: open (the current one) → closing (the lead is proposing a title) → proposed → closed. */
  chapterState: ChapterState; chapterSummary: string; proposedTitle: string | null; proposedSummary: string | null; closedAt: string | null;
}
export type ChapterState = 'open' | 'closing' | 'proposed' | 'closed';
/** One chapter of a room (server/core/rooms.ts ChapterView): what the folded divider and the sidebar show. */
export interface ChapterView {
  id: string; n: number; title: string; state: ChapterState; summary: string; proposedTitle: string | null; proposedSummary: string | null;
  createdAt: string; closedAt: string | null; messageCount: number;
  documents: { artifactId: string; title: string; from: number; to: number }[];
  decisions: number; knowledge: number; roadmapChanges: number;
  proposalError: string | null;
}
/** A room (one per discussion stage): its members, lead, current chapter and chapters, oldest first. */
export interface RoomView {
  stage: GroupStage; name: string; purpose: string; group: Group; participants: Participant[]; leadId: string | null;
  current: Discussion; chapters: ChapterView[];
}
export interface MessageMeta {
  settled?: boolean; needsOwner?: boolean; passed?: boolean; pendingTargets?: string[];
  unrouted?: { participantId: string; reason: string }[]; editOf?: string; supersededBy?: string; retriedAs?: string; command?: string;
  error?: { code: string; message: string }; modelReported?: string;
  /** Effort the run used and whether it was launched automatically — both recorded by the server. */
  effort?: string; automatic?: boolean;
  /** Document versions written by the run that produced this message. */
  documentEdits?: DocumentEdit[];
  /** Mockup versions written by the run that produced this message (design discussions). */
  mockupEdits?: { documentId: string; screen: string; title: string; version: number; created: boolean }[];
  /** Roadmap changes made by the run that produced this message (server/core/roadmap.ts summarizeEvents). */
  roadmapChanges?: { count: number; summary: string };
  /** The owner addressed @CTO in this message (server engine). */
  askedCto?: boolean;
  /** The owner's answer to an agent's decision request, posted from the Inbox (server/core/decisions.ts). */
  decision?: { requestId: string; question: string; option: number; label: string; note: string | null; /** Linked requests (same_as) this answer also resolves. */ linked?: string[] };
  /** The owner's notes on screens this message sent to the Designer (server/core/mockupNotes.ts). */
  mockupNotes?: { noteId: string; documentId: string; screen: string; title: string; version: number; device: 'mobile' | 'tablet' | 'desktop'; text: string }[];
  /** Written by the project's CTO (participantId is CTO_PARTICIPANT_ID). */
  cto?: boolean;
  /** The CTO raised an issue with a document section from Build (spec_issue_raise; server/core/store.ts MessageMeta). */
  specIssue?: { itemId: string; target: 'spec' | 'design' | 'tech'; documentId: string; section: string | null; questionId: string; ticketId: string | null };
  /** The owner's Clarify answer to a blocked roadmap item, posted to the room that owns the document (orchestrator/feedback.ts). */
  clarification?: { itemId: string; questionId: string | null; target: 'spec' | 'design' | 'tech' | null; documentId: string | null; section: string | null };
}
export interface DocumentEdit { artifactId: string; title: string; versionId: string; number: number; created: boolean;
  /** The section paths the version changed (recorded by the server; absent on older messages). */
  sections?: string[] }
/** The discussion's one living document. */
export interface DiscussionDocument { id: string; title: string; kind?: 'spec' | 'design' | 'tech' | 'other'; headNumber: number; approvedNumber: number | null; headVersionId: string }
export interface Message {
  id: string; discussionId: string; seq: number; authorKind: 'owner' | 'agent' | 'system'; participantId: string | null;
  kind: 'chat' | 'synthesis' | 'notice'; targets: string[]; replyToId: string | null; causeId: string | null;
  rootId: string | null; runId: string | null; status: 'complete' | 'stopped' | 'failed' | 'unknown'; text: string;
  meta: MessageMeta; clientId: string | null; createdAt: string;
  /** The sources the owner attached (server: message_sources), in order; absent when there are none. */
  attachments?: Attachment[];
}
/** A source attached to a message: the snapshot taken when it was sent; `deleted` once removed from the project's sources. */
export interface Attachment { sourceId: string; title: string; filename: string; mime: string; size: number; deleted: boolean }
export type RunStatus = 'queued' | 'awaiting_approval' | 'running' | 'done' | 'failed' | 'cancelled' | 'unknown';
export interface Run {
  id: string; discussionId: string; participantId: string; triggerMessageId: string; rootId: string; kind: 'reply' | 'synthesis';
  automatic: boolean; status: RunStatus; modelRequested: string; modelReported: string | null; effort: Effort | null;
  messageId: string | null; usage: Record<string, number> | null; errorCode: string | null; errorMessage: string | null;
  createdAt: string; startedAt: string | null;
}
export interface Budget { rootId: string; maxAuto: number; launches: number; closed: number | boolean; closeReason: string | null }
export interface ModelInfo {
  id: string; displayName: string; efforts?: Effort[]; defaultEffort?: Effort; notes?: string[];
  /** The model takes image input, as the provider's catalog reports it (server ModelInfo.imageInput); absent = not reported. */
  imageInput?: boolean;
  /** ChatGPT models: what Codex `model/list` reports (Codex runs GPT reviewers and workers). null = no default reported. */
  codexDefaultEffort?: Effort | null; codexEfforts?: Effort[];
}
export interface ModelCatalog { provider: ProviderId; models: ModelInfo[]; fetchedAt: string; source: 'provider' | 'static-fallback' }
export interface ProviderStatus { provider: ProviderId; ready: boolean; account?: string; detail?: string }
/** The app's own Codex profile for agents (server/orchestrator/codexProfile.ts), from `codex login status` against it. */
export interface CodexAgentsView {
  state: 'signed_in' | 'not_signed_in' | 'other_login' | 'cli_missing' | 'error';
  detail: string | null;
  home: string;
  login: { running: boolean; startedAt: string | null; output: string; exitCode: number | null };
}

export interface GroupView { group: Group; participants: Participant[]; discussions: Discussion[] }
export interface DiscussionView {
  discussion: Discussion; messages: Message[]; runs: Run[]; budgets: Budget[]; repoId?: string | null; repo?: Repo | null;
  document?: DiscussionDocument | null;
  /** runId → number of stored activity entries (reasoning, tool calls/results). */
  activity?: Record<string, number>;
  /** runId → its tool calls by verb, failures and reasoning (server/core/activity.ts summaries; web/src/activitySummary.ts). */
  activitySummary?: Record<string, import('./activitySummary.ts').ActivitySummary>;
}

/** One entry of a reply's activity, exactly as the provider streamed it (server/core/activity.ts). */
/** narration: reply text written before a tool call (the message body is the text after the last call). */
export type ActivityKind = 'reasoning' | 'narration' | 'tool_call' | 'tool_result' | 'notice' | 'truncated';
export interface ActivityEntry {
  seq: number; kind: ActivityKind; createdAt?: string;
  text?: string; callId?: string; name?: string; ok?: boolean;
  /** tool_call / tool_result: how the call reads (server/core/toolLabel.ts); the result's carries its outcome. */
  label?: ToolLabel;
  /** tool_call: the arguments, each string value cut at the server's ARG_FIELD_CHARS; `cut` = field path → full length. */
  input?: unknown; cut?: Record<string, number>;
  /** tool_result: the result text's full length when `text` was cut. */
  textLength?: number;
  /** Rows recorded before labels: the arguments as compact JSON, first 500 characters (shown raw). */
  args?: string;
}
/** Mirrors server/core/toolLabel.ts. `forms` = [base (failed), doing (running), done]. */
export interface ToolLabel {
  verb: string; forms: [string, string, string];
  noun?: string; object?: string; mono?: boolean; detail?: string; note?: string; link?: ToolLink;
}
export type ToolLink =
  | { kind: 'document'; documentId: string; versionId?: string; section?: string }
  | { kind: 'mockup'; documentId: string; screen: string; version: number }
  | { kind: 'roadmap'; itemId: string }
  | { kind: 'knowledge'; id: string }
  | { kind: 'message'; id: string }
  | { kind: 'ticket'; id: string }
  | { kind: 'url'; href: string };
export interface ActivityUpdate extends ActivityEntry { append?: boolean }

/** Every event carries the project it belongs to (provider.status, handled separately, has none). */
export type AppEvent =
  | { type: 'message.created' | 'message.updated'; projectId?: string; discussionId: string; message: Message }
  | { type: 'run.updated'; projectId?: string; discussionId: string; run: Run }
  | { type: 'run.delta'; projectId?: string; discussionId: string; runId: string; delta: string }
  | { type: 'run.activity'; projectId?: string; discussionId: string; runId: string; update: ActivityUpdate }
  | { type: 'discussion.updated'; projectId?: string; discussionId: string; discussion: Discussion }
  | { type: 'artifact.updated'; discussionId?: string; projectId: string; artifactId: string }
  | { type: 'kb.updated'; projectId: string }
  | { type: 'sources.updated'; projectId: string }
  | { type: 'usage.updated'; provider: string }
  | { type: 'consumption.updated'; provider: string }
  | { type: 'roadmap.updated'; projectId: string }
  | { type: 'agent.updated'; projectId: string; nodes: AgentNode[] }
  | { type: 'ticket.updated'; projectId: string; ticketId: string }
  | { type: 'work_mode.updated'; projectId: string; on: boolean }
  | { type: 'cto.updated'; projectId: string; what: string }
  | { type: 'settings.updated'; what: string }
  | { type: 'room.updated'; projectId: string; groupId: string }
  | { type: 'decision.updated'; projectId: string }
  | { type: 'inbox.updated'; projectId: string }
  // Run the product (not tied to a discussion; the chat store ignores them).
  | { type: 'product_run.updated'; projectId: string; discussionId?: undefined; target: RunTarget; run: ProductRunStatus }
  | { type: 'product_run.log'; projectId: string; discussionId?: undefined; target: RunTarget; runId: string; lines: RunLogLine[] }
  | { type: 'run_config.updated'; projectId: string; discussionId?: undefined }
  // A budget or a budget pause changed (projectId absent: the global settings).
  | { type: 'budget.updated'; projectId?: string; discussionId?: undefined };

// ---------- the Inbox (server/http/api-inbox.ts) ----------
export type InboxStage = 'define' | 'design' | 'plan' | 'build';
export type InboxKind = InboxItem['kind'];
export interface DecisionOption { label: string; consequence: string }
interface InboxBase {
  /** Stable key `<kind>:<record id>`. */
  id: string;
  /** null: project-wide (an account, knowledge added outside a chat). */
  stage: InboxStage | null;
  title: string;
  /** Where it is after its stage, one segment per level (explicit fields; server/http/api-inbox.ts): "Stage › a › b". */
  where: string[];
  createdAt: string;
  /** Whether the owner may dismiss it (the server's fixed per-kind table, core/inboxMarks.ts). */
  dismissable?: boolean;
  /** In the snoozed list: when it returns. */
  snoozedUntil?: string;
  /** In the all-projects Inbox: the project it belongs to. */
  projectId?: string;
}
/** One thing waiting for the owner; each kind is created and cleared by an explicit event (see the server file). */
export type InboxItem = InboxBase & (
  | { kind: 'chapter_title'; groupId: string; discussionId: string; n: number; state: 'closing' | 'proposed'; proposedTitle: string | null }
  | { kind: 'document_version'; documentId: string; versionId: string; number: number; approvedNumber: number | null; note: string }
  /** A design waits for approval: its head (documentChanged) and/or `screens` screens not in its latest approval set. */
  | { kind: 'design_version'; documentId: string; versionId: string; number: number; approvedNumber: number | null; note: string; documentChanged: boolean; screens: number }
  | { kind: 'knowledge'; itemId: string; kbKind: string; body: string }
  /** runProposal: the run configuration this decision would apply (option 0 = "Use this run configuration"). */
  | { kind: 'decision'; requestId: string; participantId: string; options: DecisionOption[]; recommended: number | null; documentId: string | null; section: string | null; discussionId: string; runProposal?: RunConfigProposal }
  | { kind: 'cto_question'; questionId: string; options: string[]; blocksTickets: string[]; runProposal?: RunConfigProposal; block?: QuestionBlock }
  | { kind: 'worker_input'; nodeId: string; ticketId: string | null; waitingFor: string | null }
  | { kind: 'merge'; mergeId: string; ticketId: string; reasons: string[] }
  | { kind: 'ticket_escalated'; ticketId: string; reason: string | null }
  | { kind: 'agent_failed'; nodeId: string; ticketId: string | null; error: string | null }
  | { kind: 'account'; provider: string; detail: string | null }
  /** Work is paused because a budget was reached (one open pause per project; server/usage/budgets.ts). */
  | { kind: 'budget'; pauseId: string; scope: 'project' | 'global'; period: BudgetPeriod; unit: BudgetUnit; limit: number; spent: number }
);
export interface InboxCounts { define: number; design: number; plan: number; build: number; project: number; total: number }
/** items: what waits now (the counts are theirs); snoozed: snoozed items, soonest return first. */
export interface InboxView { items: InboxItem[]; snoozed: InboxItem[]; counts: InboxCounts }
/** Every project's Inbox (GET /inbox): items carry projectId; byProject is each project's "n to you". */
export interface AllInboxView extends InboxView { byProject: Record<string, number> }

// ---------- usage (server/usage) ----------
/** One plan-limit window, exactly as the provider reported it. */
export interface LimitWindow { key: string; label: string; usedPercent: number; resetsAt: string | null; windowMinutes?: number | null; severity?: string | null }
export interface LimitsSnapshot {
  provider: 'claude-cli' | 'chatgpt'; source: string; fetchedAt: string; plan?: string | null; windows: LimitWindow[];
  extra?: Record<string, unknown> | null; error?: string;
}
export interface OpenRouterKeyStatus {
  label: string | null; limit: number | null; limitRemaining: number | null; limitReset: string | null;
  usage: number | null; usageDaily: number | null; usageWeekly: number | null; usageMonthly: number | null; isFreeTier: boolean | null;
}
export interface OpenRouterUsage {
  configured: boolean; fetchedAt: string; key?: OpenRouterKeyStatus; credits?: { totalCredits: number; totalUsage: number } | null; error?: string;
}
/** Measured by the app from recorded runs (provider-reported token counts; costUsd only where the provider returns it). */
/** Provider-reported counts. null = not reported by any request in the group; `missing` counts requests that did not report it. */
export type UsageField = 'input' | 'cached' | 'output' | 'reasoning' | 'costUsd';
export interface UsageSums {
  runs: number; input: number | null; cached: number | null; output: number | null; reasoning: number | null; costUsd: number | null;
  missing: Record<UsageField, number>;
}
/** Exact ratio of a group's count to the same provider's (or model's) count of the same type; null when not reported. */
export type UsageShares = Record<UsageField, number | null>;
export interface UsageCell extends UsageSums { share: UsageShares }
export interface ProjectUsage {
  projectId: string; project: string; icon: ProjectIcon; color: ProjectColor; all: UsageCell; discussion: UsageCell | null; work: UsageCell | null;
  models: { model: string; totals: UsageSums; all: UsageCell; discussion: UsageCell | null; work: UsageCell | null }[];
}
export interface ProviderProjectUsage { provider: ProviderId; totals: UsageSums; projects: ProjectUsage[] }
export interface RecentRun {
  id: string; provider: ProviderId; model: string; effort: string | null; status: string; kind: string; automatic: number;
  createdAt: string; endedAt: string | null; project: string; participant: string | null; source: 'discussion' | 'work';
  input: number | null; output: number | null; cached: number | null; reasoning: number | null; costUsd: number | null;
}
export interface UsageView {
  limits: { claude?: LimitsSnapshot; chatgpt?: LimitsSnapshot; openrouter?: OpenRouterUsage };
  consumption: {
    since: string;
    byProvider: (UsageSums & { provider: ProviderId })[];
    byModel: (UsageSums & { provider: ProviderId; model: string })[];
    byProject: (UsageSums & { projectId: string; project: string; provider: ProviderId })[];
    byDay: (UsageSums & { day: string; provider: ProviderId })[];
    byProjectModel: (UsageSums & { projectId: string; project: string; provider: ProviderId; model: string; source: 'discussion' | 'work' })[];
    projects: ProviderProjectUsage[];
    recent: RecentRun[];
  };
}
export interface OpenRouterAccountView {
  hasKey: boolean; hasManagementKey: boolean; keyStatus: OpenRouterKeyStatus | null; keyError?: string | null;
  credits: { totalCredits: number; totalUsage: number } | null; creditsError?: string | null;
}

// ---------- documents (artifacts) ----------
export interface DocumentSummary {
  id: string; projectId: string; groupId: string | null; discussionId: string | null; title: string; kind: string;
  headVersionId: string | null; approvedVersionId: string | null; createdAt: string; updatedAt: string;
  headNumber?: number; approvedNumber?: number | null; pendingProposals?: number;
}
export interface DocVersion {
  id: string; artifactId: string; number: number; parentId: string | null; content?: string; authorKind: 'owner' | 'agent';
  participantId: string | null; messageId: string | null; status: 'draft' | 'approved'; note: string; createdAt: string;
  /** The sections this version changed (the server's record; in GET /documents/:id's version list). */
  sections?: SectionChange[] | null;
}
/** One section a version changed, by its exact heading path ("" = the text before the first heading). */
export interface SectionChange { path: string; change: 'edited' | 'added' | 'removed' }
/** The sections changed since a version (by default the approved one), from the versions' records. */
export interface SectionChanges {
  fromNumber: number; toNumber: number;
  sections: { path: string; change: SectionChange['change']; versions: number[]; inHead: boolean }[];
  unrecorded: number[];
}
export interface Proposal {
  id: string; artifactId: string; baseVersionId: string; sectionPath: string; baseHash: string; newText: string; rationale: string;
  participantId: string | null; messageId: string | null; runId: string | null; status: 'pending' | 'accepted' | 'rejected' | 'stale';
  resultVersionId: string | null; createdAt: string; resolvedAt: string | null;
  /** The writer's participant id, or null for the owner. */
  resolvedBy: string | null; resolutionNote: string;
}
/** The owner's note on one section of the spec or the technical design (server/core/sectionNotes.ts). */
export interface SectionNote {
  id: string; projectId: string; documentId: string; section: string; versionNumber: number; text: string; status: 'open' | 'resolved';
  /** 'owner', or the lead agent's participant id; null while open. */
  resolvedBy: string | null; resolution: string; createdAt: string; resolvedAt: string | null;
}
export interface DocDetail { document: DocumentSummary; head: DocVersion; approved: DocVersion | null; versions: DocVersion[]; proposals: Proposal[];
  /** Sections changed since the approved version (null: nothing approved yet). */
  changes?: SectionChanges | null }

// ---------- knowledge ----------
export const KB_KINDS = ['objective', 'requirement', 'constraint', 'decision', 'rejected', 'question', 'disagreement', 'discovery', 'status'] as const;
export type KbKind = typeof KB_KINDS[number];
export type KbStatus = 'proposed' | 'approved' | 'rejected' | 'superseded';
export interface Evidence { type: 'message' | 'source' | 'artifact' | 'repo'; ref: string; note?: string }
export interface KbItem {
  id: string; projectId: string; kind: KbKind; title: string; body: string; status: KbStatus; supersededBy: string | null;
  evidence: Evidence[]; proposedBy: string; discussionId: string | null; createdAt: string; updatedAt: string; approvedAt: string | null;
  /** Topic of the discussion the item came from (server-provided). */
  discussionTopic?: string | null;
}
export interface KbHistory { id: string; itemId: string; actor: string; action: string; before: unknown; after: unknown; at: string }

export interface SearchResult { message: Message; snippet: string; discussionTopic: string; groupName: string }

// ---------- sources & repositories ----------
export interface Source {
  id: string; projectId: string; groupId: string | null; title: string; filename: string; mime: string; sha256: string; size: number;
  status: 'pending' | 'ready' | 'failed'; error: string | null; note: string | null; pages: number | null; createdAt: string; chunkCount: number;
}
export interface SourceOutline { id: string; ord: number; locator: string; chars: number }
export interface SourceChunk { id: string; sourceId: string; ord: number; locator: string; text: string }
export interface SourceHit { source: Source; chunk: Omit<SourceChunk, 'text'>; snippet: string }
export interface Repo {
  id: string; projectId: string; name: string; remoteUrl: string | null; originKind: 'remote' | 'local'; clonePath: string; branch: string | null;
  syncedSha: string | null; shortSha: string | null; syncedAt: string | null; status: 'cloning' | 'syncing' | 'ready' | 'failed';
  error: string | null; githubRepo: string | null; createdAt: string;
}

// ---------- review (D1) ----------
export interface ReviewDocument {
  document: { id: string; title: string; discussionId: string | null; discussionTopic: string | null };
  head: { id: string; number: number; note: string; authorKind: 'owner' | 'agent'; participantId: string | null; createdAt: string };
  approved: { id: string; number: number } | null;
}
export interface ReviewData {
  knowledge: KbItem[]; documents: ReviewDocument[];
  /** The CTO's open questions (project-wide; absent when the listing is for one discussion). */
  questions?: CtoQuestion[];
  /** Approved changes waiting for the owner's merge decision (project-wide). */
  merges?: MergeCard[];
  count: number;
}

// ---------- roadmap (server/core/roadmap.ts) ----------
export const ROADMAP_LEVELS = ['phase', 'feature', 'subfeature', 'step'] as const;
export type RoadmapLevel = typeof ROADMAP_LEVELS[number];
export const ROADMAP_STATUSES = ['planned', 'specified', 'designed', 'ready', 'in_progress', 'in_review', 'done', 'dropped'] as const;
export type RoadmapStatus = typeof ROADMAP_STATUSES[number];
export type RoadmapLinkType = 'spec' | 'design' | 'tech' | 'knowledge' | 'message' | 'ticket' | 'pr' | 'commit';
/** server/core/roadmap.ts stageOf: the product stage of an item, from its status and hasUi (fixed table). */
export type RoadmapStage = 'define' | 'design' | 'plan' | 'build' | 'done' | 'dropped';
export interface RoadmapLink { type: RoadmapLinkType; ref: string; section?: string; version?: number; note?: string }
export interface RoadmapItem {
  id: string; projectId: string; parentId: string | null; level: RoadmapLevel; title: string; summary: string; position: number;
  status: RoadmapStatus; acceptance: string[]; dependsOn: string[]; links: RoadmapLink[];
  /** 'owner', a participant id, or 'orchestrator:<run>'. */
  createdBy: string; createdInDiscussion: string | null; createdAt: string; updatedAt: string; deletedAt: string | null;
  /** Explicit: the item has a user interface, so it is designed before Ready. */
  hasUi: boolean;
  /** Explicit: its architecture must be agreed first — Ready needs a "tech" link to an approved technical design. */
  needsTechDesign: boolean;
  /** Build stopped and waits for the owner (server/core/roadmap.ts Blocked, docs/ORCHESTRATOR.md §2.2a); null when not blocked. */
  blocked: RoadmapBlocked | null;
}
export type BlockReason = 'escalated' | 'attempts_failed' | 'cancelled' | 'spec_issue';
export interface RoadmapBlocked {
  reason: BlockReason; since: string; ticketId: string | null; questionId: string | null; messageId: string | null; detail: string;
  /** Every Inbox question linked to the block (answering any one resolves it). */
  questionIds?: string[];
  target?: 'spec' | 'design' | 'tech' | null; documentId?: string | null; section?: string | null;
}
/** The owner's resolutions, in the order of a blocking question's options (server/core/roadmap.ts BLOCK_RESOLUTIONS). */
export const BLOCK_RESOLUTIONS = ['clarify', 'relax', 'change_approach', 'drop'] as const;
export type BlockResolution = typeof BLOCK_RESOLUTIONS[number];
export interface RoadmapNode extends RoadmapItem {
  /** Own status for leaves; derived from sub-items for parents (server rule). */
  effectiveStatus: RoadmapStatus; stage: RoadmapStage; derived: boolean; progress: { done: number; total: number }; children: RoadmapNode[];
}
export type RoadmapAction = 'create' | 'update' | 'move' | 'status' | 'link' | 'delete' | 'restore' | 'undo' | 'ready_override';
export interface RoadmapEvent {
  seq: number; id: string; projectId: string; itemId: string;
  /** 'owner', a participant id, or 'orchestrator:<run>'. */
  actor: string; action: RoadmapAction; before: RoadmapItem | null; after: RoadmapItem | null; reason: string;
  evidence: Record<string, unknown>; runId: string | null; discussionId: string | null; undoOf: string | null; undoneBy: string | null; at: string;
  /** The owner's Undo would be accepted now (server Roadmap.undoable). */
  undoable?: boolean;
}
export interface RoadmapView {
  tree: RoadmapNode[]; nextUp: RoadmapNode[]; lastSeq: number; seenSeq: number; unseen: RoadmapEvent[];
  /** PLAN — every item's readiness (server Roadmap.readiness), the view counts and each item's latest ticket. */
  readiness: Record<string, Readiness>; views: Record<PlanView, number>; tickets: Record<string, ItemTicket>;
}
/** PLAN (server/core/roadmap.ts Readiness): fixed rules over explicit fields. */
export type GateKey = 'spec' | 'design' | 'tech';
export type GateState = 'pass' | 'fail' | 'na';
export type ReadyStepKey = 'acceptance' | 'spec_link' | 'spec_approved' | 'design_link' | 'design_approved' | 'tech_link' | 'tech_approved';
export type ReadyStepFix = 'edit_acceptance' | 'link_spec' | 'approve_spec' | 'link_design' | 'approve_design' | 'link_tech' | 'approve_tech';
export interface ReadyStep {
  key: ReadyStepKey; gate: GateKey; label: string; passed: boolean; pending: boolean; missing?: string; fix: ReadyStepFix;
  ownerOnly: boolean; documentId?: string;
}
export type PlanView = 'needs_you' | 'blocked' | 'building';
export interface Readiness {
  itemId: string; gates: Record<GateKey, GateState>; steps: ReadyStep[]; canMarkReady: boolean; blockedBy: string[]; blocks: string[]; views: PlanView[];
}
export interface ItemTicket { id: string; title: string; phase: TicketPhase }
export interface RoadmapLinkTarget { id: string; title: string; kind: 'spec' | 'design' | 'tech'; headNumber: number | null; approvedNumber: number | null; sections: string[] }

export type { StageSummary } from './stageStatus.ts';

// ---------- orchestrator (server/orchestrator/types.ts, tickets.ts, attempts.ts) ----------
export type NodeKind = 'cto' | 'worker' | 'reviewer' | 'subagent';
export type NodeState = 'queued' | 'starting' | 'running' | 'waiting_input' | 'idle' | 'completed' | 'failed' | 'stopped' | 'interrupted';
export const TERMINAL_STATES: NodeState[] = ['completed', 'failed', 'stopped', 'interrupted'];
export interface Tokens { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
/** One org-chart node. Every value is set by the app or copied from a provider event field (server reducer). */
export interface AgentNode {
  id: string; projectId: string; rootId: string; parentId: string | null; externalKey: string; kind: NodeKind; harness: 'claude_code' | 'codex';
  location: 'local' | 'cloud'; role: string | null; name: string; sessionId: string | null; spawnDepth: number;
  modelRequested: string | null; modelObserved: string | null; effortRequested: string | null; effortObserved: string | null;
  /** Started without an effort: the model's default as its harness reports it (value null = not reported). */
  effortDefault?: { value: string | null; source: string } | null;
  taskLabel: string;
  /** Written by the model itself; always shown labelled as such. */
  modelSummary: string | null;
  lastToolName: string | null; state: NodeState; waitingFor: string | null; startedAt: string | null; endedAt: string | null;
  durationMs: number | null; tokens: Tokens; toolUses: number; ticketId: string | null; worktreePath: string | null; branch: string | null;
  /** Ticket attempt (workers, reviewers) and the output under review (reviewers). */
  ticketAttempt?: number | null; ticketOutput?: number | null;
  blocked?: AgentBlocked | null; dismissedAt?: string | null;
  /** Who asked this process to stop (the app's own stop_requested event), or null. */
  stoppedBy?: 'owner' | 'cto' | 'app' | null;
  /** Reviewer nodes: the recorded review this process produced (server/orchestrator/nodeView.ts). */
  review?: NodeReview | null;
  /** Top-level workers and reviewers: how many sub-agents they started (the chart's ⑂ badge). */
  subagentCount?: number;
  cwd: string | null; error: string | null; cliVersion: string | null; stateEventSeq: number | null; meta: Record<string, unknown>;
  createdAt: string; updatedAt: string;
}
/** One stored agent event: raw provider messages verbatim, plus the app's own lifecycle events (type 'al'). */
export interface AgentEvent { seq: number; rootId: string; projectId: string; type: string; subtype: string | null; payload: Record<string, any>; receivedAt: string;
  /** Activity labels of the event's tool calls, by tool_use id (the server's describe(); the CTO's tools). */
  labels?: Record<string, ToolLabel> }
export interface AgentsView { workMode: boolean; nodes: AgentNode[]; running: string[] }

/** Why a ticket is paused (server/orchestrator/attempts.ts PauseReason); none counts as a failure. */
export type PauseReason = 'usage_limit' | 'budget_exhausted' | 'owner_stopped' | 'waiting_for_owner' | 'review_failed';
export type TicketPhase = 'open' | 'working' | 'checking' | 'reviewing' | 'cto_revision' | 'awaiting_merge' | 'merged' | 'escalated' | 'cancelled';
export interface TicketState {
  phase: TicketPhase; attempt: number; output: number;
  paused: null | { reason: PauseReason; resumePhase: TicketPhase };
  reachedReview: boolean;
}
export interface EscalationPackage { reason: string; at: string; attempts: { number: number; outcome: string | null; failureReason: string | null; findings: string[]; branch: string | null }[] }
export interface Ticket {
  id: string; projectId: string; roadmapItemId: string; title: string; state: TicketState; instructions: string;
  escalation: EscalationPackage | null; createdAt: string; updatedAt: string;
  /** The current output's checks, reviewer verdicts and merge status (GET /projects/:id/tickets). */
  latest?: TicketLatest;
  /** What the ticket waits on from the owner: an open CTO question blocking it, or an agent waiting for input. */
  waitingQuestion?: WaitingQuestion | null;
  /** Why the undecided merge candidate waits for the owner (the merge policy's reasons). */
  mergeReasons?: string[];
  /** Its roadmap item: title, stage, acceptance criteria and the spec/design it links to. */
  item?: ItemSummary | null;
  kind?: 'step' | 'docs';
}
export interface WaitingQuestion { source: 'cto' | 'agent'; text: string; questionId: string | null; nodeId: string | null }
export interface LinkSummary { ref: string; section: string | null; version: number | null; title: string | null }
export interface ItemSummary { id: string; title: string; stage: string; acceptance: string[]; hasUi: boolean; specLink: LinkSummary | null; designLink: LinkSummary | null }
/** The latest QA run (S4): explicit run status and report counts. */
export interface TicketQa { status: 'running' | 'red' | 'satisfied' | 'failed' | 'cancelled' | 'skipped'; redCheck: 'failed_as_expected' | 'passed_unexpectedly' | null; covered: number; total: number }
/** A reviewer node's finished review, from the ticket procedure's record. */
export interface NodeReview { id: string; reviewer: string; output: number; role: string | null; verdict: 'approve' | 'request_changes' | 'failed'; findings: number; flaggedForOwner: boolean }
export interface TicketLatest {
  attempt: number; output: number; checks: 'running' | 'passed' | 'failed' | 'not_configured' | null;
  reviews: { reviewer: string; role: string | null; nodeId: string | null; verdict: NodeReview['verdict'] | 'pending'; findings?: number; flaggedForOwner?: boolean }[];
  mergeStatus: 'awaiting_owner' | 'ready_to_merge' | 'merging' | 'merged' | null;
  qa?: TicketQa | null;
}
export interface Attempt {
  id: string; ticketId: string; number: number; workerNodeId: string | null; worktreePath: string | null; branch: string | null;
  baseSha: string | null; outcome: 'approved' | 'failed' | null; failureReason: string | null; findings: string[]; createdAt: string; endedAt: string | null;
}
// ---------- merging (server/orchestrator/merger.ts, controller.ts MergeRow; docs/ORCHESTRATOR.md §8 O4) ----------
export type MergeStatus = 'ready_to_merge' | 'awaiting_owner' | 'merging' | 'merged' | 'refused' | 'rejected' | 'superseded' | 'reverted';
export interface MergeCheckRun { command: string; exitCode: number | null; timedOut: boolean; tail?: string }
export interface ReviewFinding { file: string; line?: number | null; severity: string; summary: string; /** The designer's findings only. */ area?: string; /** The security reviewer's findings only. */ category?: string }
export interface MergeCard {
  id: string; ticketId: string; projectId: string; attempt: number; output: number; commitSha: string; eligible: boolean;
  reasons: string[]; reasonCodes: string[]; status: MergeStatus; createdAt: string; baseSha: string | null; changedPaths: string[]; diffStat: string | null;
  requestedBy: 'cto' | 'owner' | null; requestedAt: string | null; overrideCodes: string[] | null; note: string | null;
  /** Held while the ticket's roadmap item is blocked (§2.2a): not mergeable, not offered as an owner decision, until resolved. */
  heldBy?: { itemId: string; reason: BlockReason; questionIds: string[] } | null;
  mergeChecks: { status: 'passed' | 'failed' | 'not_configured' | 'same_tree'; results: MergeCheckRun[] } | null;
  mergeCommit: string | null; mergedBy: 'cto' | 'owner' | null; mergedAt: string | null; outcome: string | null; revertCommit: string | null; revertedAt: string | null;
  ticketTitle: string; roadmapItemId: string | null; mergePolicy: MergePolicy;
  reviews: { reviewer: ReviewerKind; /** Set when an explicit review rule added it (e.g. 'designer'). */ role?: ReviewRole | null; model: string; status: string; findings: ReviewFinding[]; flagForOwner: boolean; flagReason: string | null }[];
  checks: { status: 'running' | 'passed' | 'failed' | 'not_configured' | 'cancelled'; results: MergeCheckRun[] } | null;
  files: { path: string; protected: boolean }[];
}
export interface MergeBase { branch: string; clonePath: string; tip: string; syncedSha: string; aheadOfSynced: number; behindSynced: number; pullCommand: string }
export interface MergesView { merges: MergeCard[]; base: MergeBase | null }
/** GET /tickets/:id/diff (server/orchestrator/ticketDiff.ts): `git diff <base.sha>...<commit>` file by file. */
export interface TicketDiff {
  commit: string; attempt: number; output: number; mergedAs: string | null;
  /** 'current' = the base branch tip now; 'before_merge' = the base just before this change merged. */
  base: { branch: string; sha: string; kind: 'current' | 'before_merge' }; mergeBase: string;
  files: { path: string; status: 'added' | 'modified' | 'deleted' | 'type_changed' | 'other'; additions: number | null; deletions: number | null; binary: boolean; protected: boolean }[];
  /** Each file's patch is cut at this many bytes (`truncated`). */
  limit: number;
}
export interface TicketDiffFile { path: string; patch: string; truncated: boolean; limit: number }
/** GET /tickets/:id/reviewers: the reviewers the current output needs (`key` = the rule role, else the reviewer kind). */
export interface RequiredReviewer { key: string; kind: ReviewerKind; role: ReviewRole | null; model: string }

// ---------- orchestrator settings (server/orchestrator/settings.ts) ----------
export type ReviewerKind = 'gpt' | 'claude' | 'openrouter';
/** Reviewers added by an explicit review rule (server/orchestrator/reviewRules.ts). */
export type ReviewRole = 'designer' | 'security';
export const REVIEW_ROLE_LABEL: Record<ReviewRole, string> = { designer: 'Designer', security: 'Security' };
export const REVIEWER_LABEL: Record<ReviewerKind, string> = { gpt: 'ChatGPT', claude: 'Claude', openrouter: 'OpenRouter' };
/** A reviewer's name: a rule reviewer by its role (Designer, Security), a selected reviewer by its kind ("ChatGPT reviewer"). */
export const reviewerLabel = (r: { reviewer: string; role?: string | null }) =>
  r.role && r.role in REVIEW_ROLE_LABEL ? REVIEW_ROLE_LABEL[r.role as ReviewRole] : `${REVIEWER_LABEL[r.reviewer as ReviewerKind] ?? r.reviewer} reviewer`;
/** Worker-kind agents with a specialist role (S4): the QA engineer and the technical writer. */
export type WorkerRole = 'qa' | 'writer';
export const WORKER_ROLE_LABEL: Record<WorkerRole, string> = { qa: 'QA', writer: 'Writer' };
export type MergePolicy = 'owner_approves_all' | 'cto_merges_eligible';
export interface ReviewerSetting { kind: ReviewerKind; model: string; effort?: string }
export interface OrchSettings {
  reviewers: ReviewerSetting[]; mergePolicy: MergePolicy; protectedGlobs: string[]; checkCommands: string[]; workerMaxTurns: number | null; allowedDomains: string[]; readablePaths: string[];
  /** The UI/UX designer (Claude): Design stage preset and required reviewer of UI tickets. */
  designer: { model: string; effort: string | null };
  /** S4 specialists: each enforced by the app (write scope, trigger, input, typed report). */
  specialists: Specialists;
  /** Information only (e.g. a reviewer on a model the workers use); never a refusal. */
  notes?: string[];
}
export interface Specialists {
  qa: { enabled: boolean; model: string; effort: string | null; testGlobs: string[] };
  /** reviewer null = the default: the selected GPT reviewer's model, else Claude (the designer's model). */
  security: { enabled: boolean; reviewer: ReviewerSetting | null; securityGlobs: string[] };
  writer: { enabled: boolean; model: string; effort: string | null; docsGlobs: string[] };
}

export interface TicketLogEntry { seq: number; event: { type: string } & Record<string, unknown>; before: TicketState; after: TicketState; at: string }
export interface TicketDetail { ticket: Ticket; attempts: Attempt[]; log: TicketLogEntry[]; outputs?: OutputTimelineEntry[]; qaRuns?: QaRunView[] }
/** One output of one attempt with its commit, checks and every review's findings (GET /tickets/:id). */
export interface OutputTimelineEntry {
  attempt: number; output: number; commit: string | null; at: string | null; filesChanged: number | null; diffStat: string | null;
  workerNodeId: string | null; report: { summary?: string; tests_run?: { command: string; result: string }[]; known_gaps?: string[];
    spec_gaps?: { item_id: string; target: 'spec' | 'design' | 'tech'; section: string | null; text: string }[] } | null;
  /** 'conflict': produced only to resolve conflicts with a moved base branch (not counted toward the 3 outputs). Older servers omit it. */
  reason?: 'conflict' | null;
  checks: { status: string; commands: { command: string; exitCode: number | null; timedOut: boolean }[]; tail: string | null } | null;
  reviews: { id: string; reviewer: string; role: string | null; model: string; nodeId: string | null; status: string;
    verdict: NodeReview['verdict'] | 'pending' | null; findings: ReviewFinding[]; flaggedForOwner: boolean; flagReason: string | null; error: string | null }[];
}
/** A QA run as stored (S4): the typed report maps each acceptance criterion to its tests. */
export interface QaRunView {
  id: string; status: TicketQa['status']; nodeId: string | null; testFiles: string[];
  report: { tests: { file: string; name: string; criterion: number }[]; criteriaCovered: number[]; notCovered: { index: number; reason: string }[]; alreadySatisfied?: { index: number; reason: string }[] } | null;
  error: string | null; reason: string | null; createdAt: string;
}

// ---------- the CTO (server/orchestrator/cto/memory.ts, service.ts view) ----------
export interface CtoMessage { id: string; projectId: string; role: 'owner' | 'cto' | 'app'; text: string; turnId: string | null; createdAt: string }
export interface CtoDecision {
  id: string; projectId: string; text: string; rationale: string; decidedBy: 'owner' | 'cto'; pinned: boolean;
  supersedes: string | null; supersededBy: string | null; turnId: string | null; createdAt: string;
}
export interface CtoNote { key: string; body: string; updatedBy: 'owner' | 'cto'; updatedAt: string }
export interface CtoNoteLog { seq: number; key: string; before: string | null; after: string | null; actor: string; turnId: string | null; at: string }
export interface CtoQuestion {
  /** superseded: closed without an answer because another question about the same blocked item was answered (supersededBy). */
  id: string; projectId: string; text: string; options: string[]; blocksTickets: string[]; status: 'open' | 'answered' | 'superseded';
  answerOption: number | null; answerText: string | null; turnId: string | null; createdAt: string; answeredAt: string | null;
  supersededBy?: string | null;
  /** Open questions that resolve a blocked roadmap item (§2.2a): the item, and its current acceptance criteria to prefill Relax. */
  block?: QuestionBlock;
}
export interface QuestionBlock { itemId: string; itemTitle: string; reason: BlockReason; target: 'spec' | 'design' | 'tech' | null; acceptance: string[]; questionIds: string[] }
export interface CtoStatusPost { id: string; projectId: string; text: string; turnId: string | null; eventSeqs: number[]; createdAt: string }
export interface CtoReviewRequest { id: string; projectId: string; ticketId: string; harness: string; model: string; effort: string | null; status: string; turnId: string | null; createdAt: string }
export interface CtoTurn { id: string; projectId: string; rootId: string; sessionId: string; fresh: boolean; startSeq: number; status: 'running' | 'done' | 'failed'; createdAt: string; endedAt: string | null }
export interface CtoSettings { model: string; effort: string; maxCompactions: number | null; repoId: string | null }
/** A typed reason an agent or the CTO cannot run (server/orchestrator/cto/service.ts AgentBlocked). */
export interface AgentBlocked { reason: 'rate_limited' | 'usage_warning' | 'extra_usage' | 'sandbox_unavailable' | 'work_mode_off' | 'error' | BudgetBlockedReason; detail: string }

export interface CtoView {
  blocked?: AgentBlocked | null;
  settings: CtoSettings;
  session: {
    sessionId: string | null; generation: number; compactions: number; rotatePending: string | null; lastError: string | null;
    /** A CTO process is alive. */
    running: boolean; rootId: string | null;
    /** A turn is starting or in progress. */
    busy: boolean;
  };
  /** Events queued for the CTO's next turn. */
  pendingEvents: number;
  /** Of those, the events that will start a turn; the rest wait for the next wake. */
  wakingEvents: number;
  messages: CtoMessage[]; questions: CtoQuestion[]; decisions: CtoDecision[]; notes: CtoNote[]; statusPosts: CtoStatusPost[];
  reviewRequests: CtoReviewRequest[]; turns: CtoTurn[];
}

// ---------- settings (server/core/appSettings.ts, http/api-settings.ts) ----------
export type DefaultsProvider = 'chatgpt' | 'claude-cli' | 'openrouter';
export interface DiscussionDefaults {
  template: 'product' | 'critical' | 'blank'; mode: Mode; autoLimit: number; settleCeiling: number; maxToolRounds: number;
  models: Partial<Record<DefaultsProvider, { model: string; effort: Effort | null }>>;
}
export interface WorkDefaults extends Omit<OrchSettings, 'notes'> { ctoModel: string; ctoEffort: string }
export interface AppSettingsView { appearance: import('./appearance.ts').Appearance; defaults: { discussions: DiscussionDefaults; work: WorkDefaults } }
export interface SystemInfo { version: string; dataDir: string; dbFile: string; node: string; platform: string }
export interface BackupInfo { file: string; path: string; bytes: number; createdAt: string }

// ---------- the Design stage (server/core/mockups.ts, server/http/api-design.ts) ----------
export interface MockupInfo {
  id: string; projectId: string; documentId: string; screen: string; title: string; version: number; summary: string;
  authorKind: 'agent' | 'owner'; participantId: string | null; runId: string | null; createdAt: string; bytes: number;
}
export interface Mockup extends Omit<MockupInfo, 'bytes'> { html: string }
/** A screen's state against the design's latest approval set (server/core/mockups.ts overview). */
export type ScreenState = 'approved' | 'changed' | 'new';
export interface MockupScreen extends MockupInfo {
  approvedVersion: number | null; changedSinceApproved: boolean; versions: number[];
  state: ScreenState;
  /** The screens this page links to (its data-screen attributes). */
  links: string[];
  /** The owner's notes on this screen not sent yet. */
  draftNotes: number;
}
export interface MockupsView {
  documentId: string; screens: MockupScreen[];
  /** The latest approval set: the approved document version and the screen versions approved with it. */
  approved: { setId: string; versionId: string; number: number; approvedAt: string; mockups: MockupInfo[] } | null;
}

// ---------- Run the product (server/run, server/http/api-run.ts) ----------
/** How the product runs; set by the owner (or an accepted agent proposal). Commands are argv lists; no shell runs. */
export interface RunConfig {
  command: string[];
  /** Folder inside the repository; null = its root. */
  cwd: string | null;
  env: Record<string, string>;
  /** The address to open. */
  url: string | null;
  /** Runs before start when the checkout's commit (or the setup) changed. */
  setup: string[] | null;
  /** Optional explicit health check (loopback): running once it answers 2xx. */
  healthUrl: string | null;
  healthTimeoutSec: number;
  setupTimeoutSec: number;
}
/** What PUT accepts: command/setup may also be one string split on spaces (no quotes, $, pipes…). */
export type RunConfigInput = Omit<RunConfig, 'command' | 'setup' | 'healthTimeoutSec' | 'setupTimeoutSec'> & {
  command: string[] | string; setup?: string[] | string | null; healthTimeoutSec?: number; setupTimeoutSec?: number;
};
export interface RunConfigLogEntry { seq: number; before: RunConfig | null; after: RunConfig | null; source: 'owner' | 'proposal'; proposalId: string | null; at: string }
export interface RunConfigProposal {
  id: string; projectId: string; config: RunConfig; reason: string; proposedBy: 'cto' | 'agent'; participantId: string | null;
  decisionId: string | null; questionId: string | null; status: 'open' | 'accepted' | 'rejected'; error: string | null; createdAt: string; decidedAt: string | null;
}
/** `main`, or `ticket:<ticketId>`. */
export type RunTarget = 'main' | `ticket:${string}`;
export type RunState = 'idle' | 'setting_up' | 'starting' | 'running' | 'stopped' | 'failed';
export interface ProductRunStatus {
  target: RunTarget; kind: 'main' | 'ticket'; ticketId: string | null; state: RunState; runId: string | null; commitSha: string | null;
  url: string | null; pid: number | null; exitCode: number | null; signal: string | null; stopRequested: boolean; setupRan: boolean;
  error: string | null; checkoutPath: string | null; hasCheckout: boolean; logPath: string | null; startedAt: string | null; runningAt: string | null; endedAt: string | null;
}
/** `failure`: the app's own line reporting that the run failed (the only lines shown as an error; server/run/runner.ts). */
export interface RunLogLine { seq: number; stream: 'stdout' | 'stderr' | 'system'; text: string; at: string; failure?: true }
export interface RunView { config: RunConfig | null; proposals: RunConfigProposal[]; targets: ProductRunStatus[] }
export interface RunLogs { runId: string | null; lines: RunLogLine[]; firstSeq: number | null; source: 'memory' | 'file' | 'none' }
// ---------- owner budgets (server/usage/budgets.ts, server/http/api-budgets.ts) ----------
export type BudgetPeriod = 'daily' | 'total';
/** output_tokens: provider-reported output tokens; cost_usd: dollars OpenRouter reported (plans report no dollars). */
export type BudgetUnit = 'output_tokens' | 'cost_usd';
/** null = no limit. */
export interface PeriodLimit { outputTokens: number | null; costUsd: number | null }
export interface ProjectBudget { daily: PeriodLimit; total: PeriodLimit & { since: string | null } }
export interface GlobalBudget { daily: PeriodLimit; workStopAtPercent: number; discussionStopAtPercent: number | null }
/** Explicit sums of recorded Work usage in [from, to). */
export interface BudgetSpend {
  from: string; to: string | null;
  outputTokens: number; outputNotReported: number;
  costUsd: number; costReports: number;
  rows: number;
}
export interface BudgetCheck {
  allowed: boolean; code?: 'budget_exhausted'; reason?: string;
  reached?: { scope: 'project' | 'global'; period: BudgetPeriod; unit: BudgetUnit; limit: number; spent: number; periodStart: string };
}
export interface BudgetPause {
  id: string; projectId: string; scope: 'project' | 'global'; period: BudgetPeriod; unit: BudgetUnit; limit: number; spent: number;
  periodStart: string; createdAt: string; clearedAt: string | null; clearedBy: 'budget_changed' | 'period_rollover' | null;
}
export interface ProjectBudgetView {
  settings: ProjectBudget; global: GlobalBudget;
  spend: { daily: BudgetSpend; total: BudgetSpend | null; globalDaily: BudgetSpend };
  check: BudgetCheck; pause: BudgetPause | null;
}
export interface GlobalBudgetView { settings: GlobalBudget; spend: { globalDaily: BudgetSpend } }
export interface BudgetsView extends GlobalBudgetView { projects: (ProjectBudgetView & { projectId: string; name: string } & Pick<Project, 'icon' | 'color'>)[] }
/** The CTO's / an agent's blocked reasons from budgets (§3.6): a plan window at the stop-at percentage; a budget reached. */
export type BudgetBlockedReason = 'plan_threshold' | 'budget_exhausted';
export interface BudgetLogEntry<T> { seq: number; scope: string; before: T; after: T; at: string }
