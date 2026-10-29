// Mirrors of the server's JSON shapes (server/core/store.ts, server/providers/types.ts).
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
}
export interface Group {
  id: string; projectId: string; name: string; instructions: string; defaultRoute: string; defaultMode: Mode;
  autoLimit: number; settleCeiling: number; approveEach: boolean; synthesizerId: string | null; createdAt: string; lastActivityAt: string;
}
export interface Participant {
  id: string; groupId: string; name: string; handle: string; provider: ProviderId; model: string; effort: Effort | null;
  roleTitle: string; rolePrompt: string; color: string; position: number; active: boolean;
}
export interface Discussion {
  id: string; groupId: string; topic: string; status: 'active' | 'wrapping' | 'ended'; mode: Mode; autoLimit: number;
  settleCeiling: number; approveEach: boolean; epoch: number; lastAddressedId: string | null;
  overrides: Record<string, { model?: string; effort?: Effort | null }>; synthesisMessageId: string | null;
  createdAt: string; endedAt: string | null;
  /** Why the latest wrap-up failed, was stopped or interrupted; null once a new wrap-up starts (server-recorded). */
  wrapError: string | null;
}
export interface MessageMeta {
  settled?: boolean; needsOwner?: boolean; passed?: boolean; pendingTargets?: string[];
  unrouted?: { participantId: string; reason: string }[]; editOf?: string; supersededBy?: string; command?: string;
  error?: { code: string; message: string }; modelReported?: string;
  /** Effort the run used and whether it was launched automatically — both recorded by the server. */
  effort?: string; automatic?: boolean;
  /** Document versions written by the run that produced this message. */
  documentEdits?: DocumentEdit[];
  /** Roadmap changes made by the run that produced this message (server/core/roadmap.ts summarizeEvents). */
  roadmapChanges?: { count: number; summary: string };
}
export interface DocumentEdit { artifactId: string; title: string; versionId: string; number: number; created: boolean }
/** The discussion's one living document. */
export interface DiscussionDocument { id: string; title: string; headNumber: number; approvedNumber: number | null; headVersionId: string }
export interface Message {
  id: string; discussionId: string; seq: number; authorKind: 'owner' | 'agent' | 'system'; participantId: string | null;
  kind: 'chat' | 'synthesis' | 'notice'; targets: string[]; replyToId: string | null; causeId: string | null;
  rootId: string | null; runId: string | null; status: 'complete' | 'stopped' | 'failed' | 'unknown'; text: string;
  meta: MessageMeta; clientId: string | null; createdAt: string;
}
export type RunStatus = 'queued' | 'awaiting_approval' | 'running' | 'done' | 'failed' | 'cancelled' | 'unknown';
export interface Run {
  id: string; discussionId: string; participantId: string; triggerMessageId: string; rootId: string; kind: 'reply' | 'synthesis';
  automatic: boolean; status: RunStatus; modelRequested: string; modelReported: string | null; effort: Effort | null;
  messageId: string | null; usage: Record<string, number> | null; errorCode: string | null; errorMessage: string | null;
  createdAt: string; startedAt: string | null;
}
export interface Budget { rootId: string; maxAuto: number; launches: number; closed: number | boolean; closeReason: string | null }
export interface ModelInfo { id: string; displayName: string; efforts?: Effort[]; defaultEffort?: Effort; notes?: string[] }
export interface ModelCatalog { provider: ProviderId; models: ModelInfo[]; fetchedAt: string; source: 'provider' | 'static-fallback' }
export interface ProviderStatus { provider: ProviderId; ready: boolean; account?: string; detail?: string }

export interface GroupView { group: Group; participants: Participant[]; discussions: Discussion[] }
export interface DiscussionView {
  discussion: Discussion; messages: Message[]; runs: Run[]; budgets: Budget[]; repoId?: string | null; repo?: Repo | null;
  document?: DiscussionDocument | null;
}

/** Every event carries the project it belongs to (provider.status, handled separately, has none). */
export type AppEvent =
  | { type: 'message.created' | 'message.updated'; projectId?: string; discussionId: string; message: Message }
  | { type: 'run.updated'; projectId?: string; discussionId: string; run: Run }
  | { type: 'run.delta'; projectId?: string; discussionId: string; runId: string; delta: string }
  | { type: 'discussion.updated'; projectId?: string; discussionId: string; discussion: Discussion }
  | { type: 'artifact.updated'; discussionId?: string; projectId: string; artifactId: string }
  | { type: 'kb.updated'; projectId: string }
  | { type: 'sources.updated'; projectId: string }
  | { type: 'usage.updated'; provider: string }
  | { type: 'roadmap.updated'; projectId: string };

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
export interface UsageSums { runs: number; input: number; output: number; cached: number; reasoning: number; costUsd: number | null }
export interface RecentRun {
  id: string; provider: ProviderId; model: string; effort: string | null; status: string; kind: string; automatic: number;
  createdAt: string; endedAt: string | null; project: string; participant: string | null;
  input: number; output: number; cached: number; reasoning: number; costUsd: number | null;
}
export interface UsageView {
  limits: { claude?: LimitsSnapshot; chatgpt?: LimitsSnapshot; openrouter?: OpenRouterUsage };
  consumption: {
    since: string;
    byProvider: (UsageSums & { provider: ProviderId })[];
    byModel: (UsageSums & { provider: ProviderId; model: string })[];
    byProject: (UsageSums & { projectId: string; project: string; provider: ProviderId })[];
    byDay: (UsageSums & { day: string; provider: ProviderId })[];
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
}
export interface Proposal {
  id: string; artifactId: string; baseVersionId: string; sectionPath: string; baseHash: string; newText: string; rationale: string;
  participantId: string | null; messageId: string | null; runId: string | null; status: 'pending' | 'accepted' | 'rejected' | 'stale';
  resultVersionId: string | null; createdAt: string; resolvedAt: string | null;
}
export interface DocDetail { document: DocumentSummary; head: DocVersion; approved: DocVersion | null; versions: DocVersion[]; proposals: Proposal[] }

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
export interface ReviewData { knowledge: KbItem[]; documents: ReviewDocument[]; count: number }

// ---------- roadmap (server/core/roadmap.ts) ----------
export const ROADMAP_LEVELS = ['phase', 'feature', 'subfeature', 'step'] as const;
export type RoadmapLevel = typeof ROADMAP_LEVELS[number];
export const ROADMAP_STATUSES = ['planned', 'specified', 'ready', 'in_progress', 'in_review', 'done', 'dropped'] as const;
export type RoadmapStatus = typeof ROADMAP_STATUSES[number];
export type RoadmapLinkType = 'spec' | 'knowledge' | 'message' | 'ticket' | 'pr' | 'commit';
export interface RoadmapLink { type: RoadmapLinkType; ref: string; section?: string; version?: number; note?: string }
export interface RoadmapItem {
  id: string; projectId: string; parentId: string | null; level: RoadmapLevel; title: string; summary: string; position: number;
  status: RoadmapStatus; acceptance: string[]; dependsOn: string[]; links: RoadmapLink[];
  /** 'owner', a participant id, or 'orchestrator:<run>'. */
  createdBy: string; createdInDiscussion: string | null; createdAt: string; updatedAt: string; deletedAt: string | null;
}
export interface RoadmapNode extends RoadmapItem {
  /** Own status for leaves; derived from sub-items for parents (server rule). */
  effectiveStatus: RoadmapStatus; derived: boolean; progress: { done: number; total: number }; children: RoadmapNode[];
}
export type RoadmapAction = 'create' | 'update' | 'move' | 'status' | 'link' | 'delete' | 'restore' | 'undo';
export interface RoadmapEvent {
  seq: number; id: string; projectId: string; itemId: string;
  /** 'owner', a participant id, or 'orchestrator:<run>'. */
  actor: string; action: RoadmapAction; before: RoadmapItem | null; after: RoadmapItem | null; reason: string;
  evidence: Record<string, unknown>; runId: string | null; discussionId: string | null; undoOf: string | null; undoneBy: string | null; at: string;
}
export interface RoadmapView { tree: RoadmapNode[]; nextUp: RoadmapNode[]; lastSeq: number; seenSeq: number; unseen: RoadmapEvent[] }
