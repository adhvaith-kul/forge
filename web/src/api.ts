// Thin API client. The per-launch token is injected by the server into <meta name="al-token">.
import type { RoadmapProposal } from './roadmapProposals.ts';
import type { CodexAgentsView,
  ActivityEntry,
  Discussion, DiscussionView, DocDetail, DocVersion, DocumentSummary, Effort, GroupView, KbHistory, KbItem, KbKind, Message, Mode,
  ModelCatalog, OpenRouterAccountView, Participant, Project, Proposal, ProviderStatus, Repo, ReviewData, RoadmapEvent, RoadmapItem, RoadmapLevel,
  BlockResolution, RoadmapLink, RoadmapLinkTarget, RoadmapStatus, RoadmapView, RoomView, Run, SearchResult, Source, SourceChunk, SourceHit, SourceOutline, UsageView,
  AgentEvent, AgentsView, CtoDecision, CtoMessage, CtoNote, CtoNoteLog, CtoQuestion, CtoSettings, CtoView, Ticket, TicketDetail,
  MergeCard, MergesView, TicketDiff, TicketDiffFile, RequiredReviewer, OrchSettings, AppSettingsView, DiscussionDefaults, WorkDefaults, SystemInfo, BackupInfo, StageSummary, Mockup, MockupsView,
  AllInboxView, InboxView, RunConfig, RunConfigInput, RunConfigLogEntry, RunConfigProposal, RunLogs, ProductRunStatus, RunTarget, RunView,
  BudgetsView, GlobalBudgetView, ProjectBudgetView, BudgetLogEntry, GlobalBudget, ProjectBudget, BudgetPause, PeriodLimit,
} from './types.ts';
import type { Appearance } from './theme.ts';
import type { RoleIcon } from './roleIcons.ts';
import type { SectionNote } from './types.ts';
import type { ProjectColor, ProjectIcon } from './projectIcons.ts';
import type { ChapterTurns } from './conversationMap.ts';
import { IMAGE_TOO_LARGE, IMAGE_TYPES, TOO_LARGE, UNSUPPORTED, uploadProblem } from './uploads.ts';

export const token = document.querySelector<HTMLMetaElement>('meta[name="al-token"]')?.content ?? '';

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { 'x-al-token': token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? `Request failed (${res.status})`);
  return data as T;
}

export interface NewParticipant {
  name: string; handle?: string; provider: string; model: string; effort: Effort | null; roleTitle: string; rolePrompt: string; color: string; icon: RoleIcon | null;
}

export const api = {
  providers: () => call<{ providers: ProviderStatus[] }>('GET', '/providers'),
  models: (id: string, refresh = false) => call<ModelCatalog>('GET', `/providers/${id}/models${refresh ? '?refresh=1' : ''}`),
  signIn: (id: string) => call<{ authorizeUrl: string }>('POST', `/providers/${id}/signin`, {}),
  signOut: (id: string) => call('POST', `/providers/${id}/signout`, {}),
  codexAgents: () => call<CodexAgentsView>('GET', '/codex-agents'),
  codexAgentsSignIn: () => call<CodexAgentsView>('POST', '/codex-agents/login', {}),
  codexAgentsCancelSignIn: () => call<CodexAgentsView>('DELETE', '/codex-agents/login'),
  codexAgentsSignOut: () => call<CodexAgentsView>('POST', '/codex-agents/logout', {}),
  openrouterAccount: () => call<OpenRouterAccountView>('GET', '/providers/openrouter/account'),
  setOpenRouterKey: (apiKey: string) => call('PUT', '/providers/openrouter/key', { apiKey }),
  removeOpenRouterKey: () => call('DELETE', '/providers/openrouter/key'),
  setOpenRouterManagementKey: (key: string) => call('PUT', '/providers/openrouter/management-key', { key }),
  removeOpenRouterManagementKey: () => call('DELETE', '/providers/openrouter/management-key'),

  settings: () => call<AppSettingsView>('GET', '/settings'),
  updateAppearance: (b: Partial<Appearance>) => call<Appearance>('PATCH', '/settings/appearance', b),
  updateDiscussionDefaults: (b: Partial<DiscussionDefaults> | { models: Record<string, { model: string; effort: string | null } | null> }) =>
    call<DiscussionDefaults>('PATCH', '/settings/defaults/discussions', b),
  updateWorkDefaults: (b: Partial<WorkDefaults>) => call<WorkDefaults>('PATCH', '/settings/defaults/work', b),
  system: () => call<SystemInfo>('GET', '/system'),
  licences: () => call<{ text: string }>('GET', '/system/licences'),
  reveal: (target: 'data' | 'backups') => call<{ ok: boolean; path: string }>('POST', '/system/reveal', { target }),
  backups: () => call<{ dir: string; backups: BackupInfo[] }>('GET', '/system/backups'),
  backupNow: () => call<{ backup: BackupInfo; backups: BackupInfo[] }>('POST', '/system/backups', {}),

  usage: (days = 7) => call<UsageView>('GET', `/usage?days=${days}`),
  // Owner budgets (server/http/api-budgets.ts). null clears a limit; total.reset restarts the total period now.
  budgets: () => call<BudgetsView>('GET', '/budgets'),
  updateGlobalBudget: (patch: { daily?: Partial<PeriodLimit>; workStopAtPercent?: number; discussionStopAtPercent?: number | null }) => call<GlobalBudgetView>('PATCH', '/budgets', patch),
  globalBudgetLog: () => call<{ log: BudgetLogEntry<GlobalBudget>[] }>('GET', '/budgets/log'),
  projectBudget: (projectId: string) => call<ProjectBudgetView>('GET', `/projects/${projectId}/budget`),
  updateProjectBudget: (projectId: string, patch: { daily?: Partial<PeriodLimit>; total?: Partial<PeriodLimit> & { reset?: true } }) =>
    call<ProjectBudgetView>('PATCH', `/projects/${projectId}/budget`, patch),
  projectBudgetLog: (projectId: string) => call<{ log: BudgetLogEntry<ProjectBudget>[]; pauses: BudgetPause[] }>('GET', `/projects/${projectId}/budget/log`),
  refreshUsage: (provider?: 'claude' | 'chatgpt' | 'openrouter') => call<UsageView>('POST', '/usage/refresh', provider ? { provider } : {}),

  projects: (includeArchived = false) => call<{ projects: Project[] }>('GET', `/projects${includeArchived ? '?include=archived' : ''}`),
  project: (id: string) => call<{ project: Project; groups: GroupView['group'][] }>('GET', `/projects/${id}`),
  createProject: (b: { name: string; description?: string; icon?: ProjectIcon; color?: ProjectColor }) => call<Project & { defaultsNotes?: string[] }>('POST', '/projects', b),
  updateProject: (id: string, b: { name?: string; description?: string; instructions?: string; icon?: ProjectIcon; color?: ProjectColor; archived?: boolean }) =>
    call<Project>('PATCH', `/projects/${id}`, b),

  group: (id: string) => call<GroupView>('GET', `/groups/${id}`),
  updateGroup: (id: string, b: Record<string, unknown>) => call<GroupView>('PATCH', `/groups/${id}`, b),
  addParticipant: (groupId: string, b: NewParticipant) => call<Participant>('POST', `/groups/${groupId}/participants`, b),
  updateParticipant: (id: string, b: Partial<Participant>) => call<Participant>('PATCH', `/participants/${id}`, b),

  // Rooms with chapters (server/http/api-rooms.ts)
  rooms: (projectId: string) => call<{ rooms: RoomView[] }>('GET', `/projects/${projectId}/rooms`),
  /** The conversation map: per chapter, the owner's messages (conversationMap.ts). */
  roomMap: (groupId: string) => call<{ chapters: ChapterTurns[] }>('GET', `/rooms/${groupId}/map`),
  newTopic: (groupId: string) => call<{ closed: Discussion | null; current: Discussion }>('POST', `/rooms/${groupId}/new-topic`),
  closeChapter: (discussionId: string) => call<{ closed: Discussion; current: Discussion }>('POST', `/discussions/${discussionId}/close-chapter`),
  confirmChapter: (discussionId: string, b: { title?: string; summary?: string; skip?: boolean }) =>
    call<{ chapter: Discussion }>('POST', `/discussions/${discussionId}/chapter`, b),
  /** Undo a confirmation (within the toast's window): the chapter waits for confirmation again. */
  undoConfirmChapter: (discussionId: string) => call<{ chapter: Discussion }>('POST', `/discussions/${discussionId}/chapter/undo`, {}),
  discussion: (id: string) => call<DiscussionView>('GET', `/discussions/${id}`),
  updateDiscussion: (id: string, b: { topic?: string; mode?: Mode; autoLimit?: number; settleCeiling?: number; approveEach?: boolean; repoId?: string | null }) =>
    call<Discussion & { repoId?: string | null; repo?: Repo | null }>('PATCH', `/discussions/${id}`, b),
  setOverride: (id: string, pid: string, b: { model?: string; effort?: Effort | null }) => call<Discussion>('PUT', `/discussions/${id}/overrides/${pid}`, b),
  clearOverride: (id: string, pid: string) => call<Discussion>('DELETE', `/discussions/${id}/overrides/${pid}`),
  send: (id: string, b: { text: string; clientId: string; replyToId?: string; targets?: string[]; sourceIds?: string[] }) =>
    call<{ message: Message; duplicate: boolean; runs: Run[] }>('POST', `/discussions/${id}/messages`, b),
  stop: (id: string) => call('POST', `/discussions/${id}/stop`, {}),
  wrap: (id: string, synthesizerId?: string) => call('POST', `/discussions/${id}/wrap`, synthesizerId ? { synthesizerId } : {}),
  end: (id: string) => call<{ discussion: Discussion; knowledgeProposals: number }>('POST', `/discussions/${id}/end`, {}),
  /** C2: apply the owner's review-sheet selections atomically, then end the discussion. */
  finish: (id: string, b: { approveKnowledge: string[]; rejectKnowledge?: string[]; approveVersionId?: string | null }) =>
    call<{ discussion: Discussion; remaining: number }>('POST', `/discussions/${id}/finish`, b),
  /** D1: everything awaiting the owner's approval in a project (optionally one discussion). */
  review: (projectId: string, discussionId?: string) =>
    call<ReviewData>('GET', `/projects/${projectId}/review${discussionId ? `?discussion=${encodeURIComponent(discussionId)}` : ''}`),

  message: (id: string) => call<{ message: Message; discussion: Discussion; groupId: string; projectId: string }>('GET', `/messages/${id}`),
  retry: (messageId: string) => call<Run>('POST', `/messages/${messageId}/retry`, {}),
  edit: (messageId: string, text: string, clientId: string) => call('POST', `/messages/${messageId}/edit`, { text, clientId }),
  sendPending: (messageId: string, participantId: string) => call<Run>('POST', `/messages/${messageId}/send-pending`, { participantId }),
  stopRun: (id: string) => call('POST', `/runs/${id}/stop`, {}),
  runActivity: (id: string, after = 0) => call<{ runId: string; entries: ActivityEntry[] }>('GET', `/runs/${id}/activity?after=${after}`),
  approveRun: (id: string) => call('POST', `/runs/${id}/approve`, {}),
  rejectRun: (id: string) => call('POST', `/runs/${id}/reject`, {}),

  search: (projectId: string, q: string) => call<{ results: SearchResult[] }>('GET', `/projects/${projectId}/search?q=${encodeURIComponent(q)}`),
  briefing: (projectId: string, groupId?: string) =>
    call<{ text: string }>('GET', `/projects/${projectId}/briefing${groupId ? `?group=${encodeURIComponent(groupId)}` : ''}`),

  documents: (projectId: string, groupId?: string) =>
    call<{ documents: DocumentSummary[]; roomDocumentId?: string | null }>('GET', `/projects/${projectId}/documents${groupId ? `?group=${encodeURIComponent(groupId)}` : ''}`),
  setRoomDocument: (groupId: string, documentId: string) => call<{ roomDocumentId: string }>('PUT', `/groups/${groupId}/document`, { documentId }),
  document: (id: string) => call<DocDetail>('GET', `/documents/${id}`),
  renameDocument: (id: string, title: string) => call<DocumentSummary>('PATCH', `/documents/${id}`, { title }),
  version: (id: string, vid: string) => call<DocVersion>('GET', `/documents/${id}/versions/${vid}`),
  editDocument: (id: string, content: string, baseVersionId: string, note?: string) =>
    call<DocVersion>('POST', `/documents/${id}/edit`, { content, baseVersionId, note }),
  /** Approve a version; `approvalId` (null for none recorded) is what the toast's Undo reverts. */
  approveVersion: (id: string, vid: string) => call<DocVersion & { approvalId: string | null }>('POST', `/documents/${id}/versions/${vid}/approve`, {}),
  undoApproval: (id: string, approvalId: string) => call<{ approved: DocVersion | null }>('POST', `/documents/${id}/approvals/${approvalId}/undo`, {}),
  sectionNotes: (id: string) => call<{ notes: SectionNote[] }>('GET', `/documents/${id}/notes/sections`),
  addSectionNote: (id: string, section: string, text: string) => call<SectionNote>('POST', `/documents/${id}/notes/sections`, { section, text }),
  updateSectionNote: (noteId: string, b: { text: string } | { status: 'open' | 'resolved' }) => call<SectionNote>('PATCH', `/section-notes/${noteId}`, b),
  deleteSectionNote: (noteId: string) => call<{ ok: true }>('DELETE', `/section-notes/${noteId}`),
  // The Design stage
  mockups: (documentId: string) => call<MockupsView>('GET', `/documents/${documentId}/mockups`),
  mockup: (documentId: string, screen: string, version: number) =>
    call<Mockup>('GET', `/documents/${documentId}/mockups/${encodeURIComponent(screen)}/${version}`),
  /** A short-lived link the preview iframe loads (the page is served with its own sandboxing policy). */
  mockupFrame: (mockupId: string) => call<{ url: string }>('POST', `/mockups/${mockupId}/frame`, {}),
  restoreVersion: (id: string, vid: string) => call<DocVersion>('POST', `/documents/${id}/versions/${vid}/restore`, {}),
  exportUrl: (id: string, which: 'head' | 'approved') => `/api/documents/${id}/export${which === 'approved' ? '?which=approved' : ''}`,
  previewProposal: (id: string) => call<{ base: string; result: string; stale: boolean }>('GET', `/proposals/${id}/preview`),
  acceptProposal: (id: string, editedText?: string) => call<DocVersion>('POST', `/proposals/${id}/accept`, editedText != null ? { editedText } : {}),
  rejectProposal: (id: string) => call<Proposal>('POST', `/proposals/${id}/reject`, {}),

  knowledge: (projectId: string) => call<{ items: KbItem[] }>('GET', `/projects/${projectId}/knowledge`),
  createKnowledge: (projectId: string, b: { kind: KbKind; title: string; body: string; status?: 'approved' | 'proposed' }) =>
    call<KbItem>('POST', `/projects/${projectId}/knowledge`, b),
  knowledgeItem: (id: string) => call<{ item: KbItem; history: KbHistory[] }>('GET', `/knowledge/${id}`),
  updateKnowledge: (id: string, b: { title?: string; body?: string; kind?: KbKind; status?: 'approved' | 'rejected' | 'proposed' }) =>
    call<KbItem>('PATCH', `/knowledge/${id}`, b),
  supersedeKnowledge: (id: string, b: { title: string; body?: string }) => call<KbItem>('POST', `/knowledge/${id}/supersede`, b),
  bulkKnowledge: (projectId: string, ids: string[], status: 'approved' | 'rejected') =>
    call<{ items: KbItem[] }>('POST', `/projects/${projectId}/knowledge/bulk`, { ids, status }),

  sources: (projectId: string, groupId?: string) =>
    call<{ sources: Source[] }>('GET', `/projects/${projectId}/sources${groupId ? `?group=${encodeURIComponent(groupId)}` : ''}`),
  source: (id: string) => call<{ source: Source; chunks: SourceOutline[] }>('GET', `/sources/${id}`),
  sourceChunk: (id: string, cid: string) => call<SourceChunk>('GET', `/sources/${id}/chunks/${cid}`),
  updateSource: (id: string, b: { title?: string; groupId?: string | null }) => call<Source>('PATCH', `/sources/${id}`, b),
  deleteSource: (id: string) => call('DELETE', `/sources/${id}`),
  searchSources: (projectId: string, q: string, groupId?: string) =>
    call<{ results: SourceHit[] }>('GET', `/projects/${projectId}/sources/search?q=${encodeURIComponent(q)}${groupId ? `&group=${encodeURIComponent(groupId)}` : ''}`),
  sourceOriginalUrl: (id: string) => `/api/sources/${id}/original`,

  roadmap: (projectId: string) => call<RoadmapView>('GET', `/projects/${projectId}/roadmap`),
  /** Explicit counts per product stage (server/http/api-stage-summary.ts); web/src/stageStatus.ts formats the lines. */
  stages: (projectId: string) => call<StageSummary>('GET', `/projects/${projectId}/stages`),
  /** Dismiss the setup checklist for good (×). */
  dismissSetup: (projectId: string) => call<StageSummary>('POST', `/projects/${projectId}/setup/dismiss`, {}),
  /** Everything waiting for the owner, as explicit item kinds, with per-stage counts (server/http/api-inbox.ts). */
  inbox: (projectId: string) => call<InboxView>('GET', `/projects/${projectId}/inbox`),
  /** Every project's Inbox and each project's "n to you" (the Inbox's All projects scope, the project switcher). */
  inboxAll: () => call<AllInboxView>('GET', '/inbox'),
  /** Snooze an Inbox item until a time; unsnooze; dismiss (only kinds the server's table allows). Each returns the project's Inbox. */
  snoozeInbox: (projectId: string, itemId: string, until: string) => call<InboxView>('POST', `/projects/${projectId}/inbox/snooze`, { itemId, until }),
  unsnoozeInbox: (projectId: string, itemId: string) => call<InboxView>('POST', `/projects/${projectId}/inbox/unsnooze`, { itemId }),
  dismissInbox: (projectId: string, itemId: string) => call<InboxView>('POST', `/projects/${projectId}/inbox/dismiss`, { itemId }),
  /** Answer an agent's decision request: an option index and an optional note (posted into its room). */
  answerDecision: (id: string, option: number, note?: string) => call<{ messageId: string }>('POST', `/decisions/${id}/answer`, { option, note }),
  dismissDecision: (id: string) => call<unknown>('POST', `/decisions/${id}/dismiss`, {}),
  roadmapEvents: (projectId: string, after = 0, limit = 500) =>
    call<{ events: RoadmapEvent[] }>('GET', `/projects/${projectId}/roadmap/events?after=${after}&limit=${limit}`),
  /** The roadmap changes made in one discussion (newest last). */
  roadmapEventsForDiscussion: (projectId: string, discussionId: string, limit = 200) =>
    call<{ events: RoadmapEvent[] }>('GET', `/projects/${projectId}/roadmap/events?discussion=${encodeURIComponent(discussionId)}&limit=${limit}`),
  /** Explicit only: the owner pressed "Mark all seen". */
  roadmapSeen: (projectId: string, seq?: number) => call<{ seenSeq: number }>('POST', `/projects/${projectId}/roadmap/seen`, seq != null ? { seq } : {}),
  addRoadmapItem: (projectId: string, b: { level: RoadmapLevel; parentId?: string | null; title: string; summary?: string; acceptance?: string[];
    afterId?: string | null }) => call<RoadmapItem>('POST', `/projects/${projectId}/roadmap/items`, b),
  updateRoadmapItem: (id: string, b: { title?: string; summary?: string; acceptance?: string[]; dependsOn?: string[]; hasUi?: boolean; needsTechDesign?: boolean }) =>
    call<RoadmapItem>('PATCH', `/roadmap/items/${id}`, b),
  /** What a move to `status` still needs (server gates, docs/ORCHESTRATOR.md §2.6); empty = allowed. */
  roadmapGate: (id: string, status: RoadmapStatus) => call<{ status: RoadmapStatus; missing: string[] }>('GET', `/roadmap/items/${id}/gate?status=${status}`),
  /** Owner's explicit, audited override: Ready although approvals are missing (reason required). */
  roadmapReadyOverride: (id: string, reason: string) => call<RoadmapItem>('POST', `/roadmap/items/${id}/ready-override`, { reason }),
  /** Resolve a blocked item (a block with an open question is resolved by answering it, server-side). */
  resolveRoadmapBlock: (id: string, b: { resolution: BlockResolution; text?: string; acceptance?: string[] }) =>
    call<{ item: RoadmapItem; result: unknown }>('POST', `/roadmap/items/${id}/resolve-block`, b),
  moveRoadmapItem: (id: string, b: { parentId: string | null; afterId: string | null }) => call<RoadmapItem>('POST', `/roadmap/items/${id}/move`, b),
  setRoadmapStatus: (id: string, status: RoadmapStatus) => call<RoadmapItem>('POST', `/roadmap/items/${id}/status`, { status }),
  addRoadmapLink: (id: string, link: RoadmapLink) => call<RoadmapItem>('POST', `/roadmap/items/${id}/links`, link),
  /** `eventId`: the item's own delete event; undoing it (undoRoadmapEvent) restores the item and the sub-items removed with it. */
  deleteRoadmapItem: (id: string) => call<{ ok: true; eventId: string }>('DELETE', `/roadmap/items/${id}`),
  /** Agents' pending roadmap proposals (docs/ARCHITECTURE.md §6.8b); the owner accepts (the call runs as the owner's) or rejects. */
  roadmapProposals: (projectId: string) =>
    call<{ proposals: RoadmapProposal[] }>('GET', `/projects/${projectId}/roadmap/proposals?status=pending`),
  acceptRoadmapProposal: (id: string) => call<{ result: string }>('POST', `/roadmap/proposals/${id}/accept`, {}),
  rejectRoadmapProposal: (id: string, reason: string) => call<unknown>('POST', `/roadmap/proposals/${id}/reject`, { reason }),
  /** PLAN — Mark Ready for several items, each through the gates; per item ok or the exact refusal. */
  markRoadmapReady: (projectId: string, ids: string[]) =>
    call<{ results: { id: string; title: string; ok: boolean; error?: string }[] }>('POST', `/projects/${projectId}/roadmap/ready`, { ids }),
  /** PLAN — documents an item can link to (spec, design, technical design) with their section paths. */
  roadmapLinkTargets: (projectId: string) => call<{ documents: RoadmapLinkTarget[] }>('GET', `/projects/${projectId}/roadmap/link-targets`),
  undoRoadmapEvent: (eventId: string) => call<RoadmapItem>('POST', `/roadmap/events/${eventId}/undo`, {}),

  // Orchestrator (server/http/api-orchestrator.ts) and the CTO (server/http/api-cto.ts).
  agents: (projectId: string) => call<AgentsView>('GET', `/projects/${projectId}/agents`),
  agentEvents: (nodeId: string, after = 0, limit = 500) =>
    call<{ rootId: string; events: AgentEvent[] }>('GET', `/agents/${nodeId}/events?after=${after}&limit=${limit}`),
  stopAgent: (nodeId: string) => call<{ stopped: boolean }>('POST', `/agents/${nodeId}/stop`, {}),
  messageAgent: (nodeId: string, text: string) => call<{ sent: boolean; via: 'agent' | 'cto_chat' }>('POST', `/agents/${nodeId}/messages`, { text }),
  dismissAgent: (nodeId: string) => call<{ dismissedAt: string }>('POST', `/agents/${nodeId}/dismiss`, {}),
  setWorkMode: (projectId: string, on: boolean) => call<{ workMode: boolean; stopped: number }>('POST', `/projects/${projectId}/work-mode`, { on }),
  tickets: (projectId: string) => call<{ tickets: Ticket[] }>('GET', `/projects/${projectId}/tickets`),
  ticket: (id: string) => call<TicketDetail>('GET', `/tickets/${id}`),
  // Run the product (server/http/api-run.ts): the run configuration and app-owned runs of main or a ticket's output.
  run: (projectId: string) => call<RunView>('GET', `/projects/${projectId}/run`),
  runConfig: (projectId: string) => call<{ config: RunConfig | null; log: RunConfigLogEntry[] }>('GET', `/projects/${projectId}/run/config`),
  setRunConfig: (projectId: string, config: RunConfigInput) => call<{ config: RunConfig }>('PUT', `/projects/${projectId}/run/config`, config),
  clearRunConfig: (projectId: string) => call<{ config: null }>('DELETE', `/projects/${projectId}/run/config`),
  runProposals: (projectId: string, status?: RunConfigProposal['status']) =>
    call<{ proposals: RunConfigProposal[] }>('GET', `/projects/${projectId}/run/proposals${status ? `?status=${status}` : ''}`),
  runStart: (projectId: string, target: RunTarget, o: { commit?: string; forceSetup?: boolean } = {}) =>
    call<{ run: ProductRunStatus }>('POST', `/projects/${projectId}/run/start`, { target, ...o }),
  runStop: (projectId: string, target: RunTarget) => call<{ run: ProductRunStatus }>('POST', `/projects/${projectId}/run/stop`, { target }),
  runRestart: (projectId: string, target: RunTarget, o: { commit?: string; forceSetup?: boolean } = {}) =>
    call<{ run: ProductRunStatus }>('POST', `/projects/${projectId}/run/restart`, { target, ...o }),
  runLogs: (projectId: string, target: RunTarget, o: { after?: number; limit?: number } = {}) =>
    call<RunLogs>('GET', `/projects/${projectId}/run/logs?target=${encodeURIComponent(target)}${o.after !== undefined ? `&after=${o.after}` : ''}${o.limit !== undefined ? `&limit=${o.limit}` : ''}`),
  runRemoveCheckout: (projectId: string, target: RunTarget) => call<{ removed: boolean }>('POST', `/projects/${projectId}/run/checkout/remove`, { target }),
  // Workers, reviews and merging (server/http/api-workers.ts).
  orchSettings: (projectId: string) => call<OrchSettings>('GET', `/projects/${projectId}/orchestrator/settings`),
  updateOrchSettings: (projectId: string, b: Partial<Omit<OrchSettings, 'notes'>>) => call<OrchSettings>('PATCH', `/projects/${projectId}/orchestrator/settings`, b),
  merges: (projectId: string) => call<MergesView>('GET', `/projects/${projectId}/merges`),
  /** Build › Tickets › Changes: the change's files (three-dot against the base), then each file's patch on its own. */
  ticketDiff: (ticketId: string, commit?: string) => call<TicketDiff>('GET', `/tickets/${ticketId}/diff${commit ? `?commit=${commit}` : ''}`),
  ticketDiffFile: (ticketId: string, path: string, commit?: string) =>
    call<TicketDiffFile>('GET', `/tickets/${ticketId}/diff/file?path=${encodeURIComponent(path)}${commit ? `&commit=${commit}` : ''}`),
  ticketReviewers: (ticketId: string) => call<{ reviewers: RequiredReviewer[] }>('GET', `/tickets/${ticketId}/reviewers`),
  resumeTicket: (ticketId: string) => call<Ticket>('POST', `/tickets/${ticketId}/resume`, {}),
  decideMerge: (ticketId: string, b: { decision: 'approve' | 'reject'; commitSha: string; note?: string }) =>
    call<{ merge: MergeCard; ticket: Ticket }>('POST', `/tickets/${ticketId}/merge`, b),
  revertMerge: (ticketId: string) => call<{ merge: MergeCard; ticket: Ticket }>('POST', `/tickets/${ticketId}/revert`, {}),
  cto: (projectId: string) => call<CtoView>('GET', `/projects/${projectId}/cto`),
  ctoBrief: (projectId: string) => call<{ brief: string }>('GET', `/projects/${projectId}/cto/brief`),
  ctoSend: (projectId: string, text: string) => call<{ message: CtoMessage }>('POST', `/projects/${projectId}/cto/messages`, { text }),
  ctoReset: (projectId: string) => call<CtoView['session']>('POST', `/projects/${projectId}/cto/reset`, {}),
  ctoSettings: (projectId: string, b: Partial<CtoSettings>) => call<CtoSettings>('PATCH', `/projects/${projectId}/cto/settings`, b),
  ctoDecide: (projectId: string, b: { text: string; rationale?: string; pinned?: boolean; supersedes?: string }) =>
    call<CtoDecision>('POST', `/projects/${projectId}/cto/decisions`, b),
  ctoPin: (decisionId: string, pinned: boolean) => call<CtoDecision>('POST', `/cto/decisions/${decisionId}/pin`, { pinned }),
  ctoWriteNote: (projectId: string, key: string, body: string) =>
    call<{ note: CtoNote | null }>('PUT', `/projects/${projectId}/cto/notes/${encodeURIComponent(key)}`, { body }),
  ctoNotesLog: (projectId: string) => call<{ log: CtoNoteLog[] }>('GET', `/projects/${projectId}/cto/notes/log`),
  /** `acceptance`: the new criteria when the answer to a blocking question is "Relax an acceptance criterion" (server/core/roadmap.ts BLOCK_TRANSITIONS). */
  answerQuestion: (questionId: string, b: { option?: number; text?: string; acceptance?: string[] }) =>
    call<{ question: CtoQuestion }>('POST', `/cto/questions/${questionId}/answer`, b),

  repos: (projectId: string) => call<{ repos: Repo[]; github: { ghAvailable: boolean } }>('GET', `/projects/${projectId}/repos`),
  connectRepo: (projectId: string, b: { remoteUrl?: string; localPath?: string; name?: string; branch?: string }) =>
    call<Repo>('POST', `/projects/${projectId}/repos`, b),
  syncRepo: (id: string) => call<Repo>('POST', `/repos/${id}/sync`, {}),
  deleteRepo: (id: string) => call('DELETE', `/repos/${id}`),
};

export { MAX_UPLOAD_BYTES, UPLOAD_EXTENSIONS, uploadProblem } from './uploads.ts';

/**
 * Uploads raw file bytes as a source. Size and type are checked here too so the owner gets a clear message early.
 * `onProgress` receives the share of the bytes sent (0–1); extraction runs on the server after the last byte.
 */
export function uploadSource(projectId: string, file: File, groupId?: string | null,
  opts: { onProgress?: (share: number) => void; signal?: AbortSignal } = {}): Promise<{ source: Source; duplicate: boolean }> {
  const problem = uploadProblem(file);
  if (problem) return Promise.reject(new ApiError(415, problem));
  const image = !!IMAGE_TYPES[file.name.slice(file.name.lastIndexOf('.')).toLowerCase()];
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/projects/${projectId}/sources`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    xhr.setRequestHeader('x-al-token', token);
    if (groupId) xhr.setRequestHeader('X-Group-Id', groupId);
    xhr.upload.onprogress = e => { if (e.lengthComputable) opts.onProgress?.(e.loaded / e.total); };
    xhr.onload = () => {
      let data: { error?: string } = {};
      try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) { resolve(data as { source: Source; duplicate: boolean }); return; }
      reject(new ApiError(xhr.status, xhr.status === 413 ? (image ? IMAGE_TOO_LARGE : TOO_LARGE)(file.name) : xhr.status === 415 ? UNSUPPORTED(file.name)
        : data.error ?? `Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new ApiError(0, `${file.name}: the upload failed. Check that Assembly Line is running and try again.`));
    xhr.onabort = () => reject(new ApiError(0, 'Upload cancelled.'));
    opts.signal?.addEventListener('abort', () => xhr.abort());
    xhr.send(file);
  });
}

/** Downloads need the token header, so fetch the file and save it via a blob URL. */
export async function download(url: string, fallbackName: string) {
  const res = await fetch(url, { headers: { 'x-al-token': token } });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new ApiError(res.status, (body as { error?: string }).error ?? `Download failed (${res.status})`);
  }
  const cd = res.headers.get('content-disposition') ?? '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd)?.[1];
  let name = /filename="([^"]+)"/.exec(cd)?.[1] ?? fallbackName;
  if (star) { try { name = decodeURIComponent(star); } catch { /* keep ascii name */ } }
  const blob = await res.blob();
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
