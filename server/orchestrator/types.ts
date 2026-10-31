// Org-chart nodes (docs/ORCHESTRATOR.md §4). Every value is either set by the app (requested, spawn info)
// or copied from a provider event field (observed). Nothing is estimated.

export type NodeKind = 'cto' | 'worker' | 'reviewer' | 'subagent';
export type Harness = 'claude_code' | 'codex';
export type NodeState = 'queued' | 'starting' | 'running' | 'waiting_input' | 'idle' | 'completed' | 'failed' | 'stopped' | 'interrupted';
export const TERMINAL_STATES: NodeState[] = ['completed', 'failed', 'stopped', 'interrupted'];

export interface Tokens { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }

export interface AgentNode {
  id: string;
  projectId: string;
  rootId: string;
  parentId: string | null;
  /** 'root' for the app-owned process; the provider's task/agent/thread id for everything below it. */
  externalKey: string;
  kind: NodeKind;
  harness: Harness;
  location: 'local' | 'cloud';
  role: string | null;
  name: string;
  sessionId: string | null;
  spawnDepth: number;
  modelRequested: string | null;
  modelObserved: string | null;
  effortRequested: string | null;
  effortObserved: string | null;
  /** View only (orchestrator/nodeView.ts): with no requested or observed effort, the model's reported default and its source. */
  effortDefault?: { value: string | null; source: string } | null;
  taskLabel: string;
  /** Written by the model itself (e.g. a task notification summary); always shown labelled as such. */
  modelSummary: string | null;
  lastToolName: string | null;
  state: NodeState;
  waitingFor: string | null;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number | null;
  tokens: Tokens;
  toolUses: number;
  ticketId: string | null;
  /** The ticket attempt (workers and reviewers) and, for reviewers, the output under review. Set by the app at spawn. */
  ticketAttempt: number | null;
  ticketOutput: number | null;
  /** Why this agent cannot run, from an explicit app check (e.g. the OS sandbox report). */
  blocked: { reason: string; detail: string } | null;
  /** When the owner dismissed this (failed) agent from Needs you. */
  dismissedAt: string | null;
  /** Who asked for this process to stop (the app's own `stop_requested` event), or null if nobody did. */
  stoppedBy: 'owner' | 'cto' | 'app' | null;
  /** Reviewer nodes: the recorded review this process produced (ticket procedure records; set by the API view). */
  review?: NodeReview | null;
  /** Top-level workers and reviewers: how many sub-agents they started (org chart badge; nodeView.ts). */
  subagentCount?: number;
  worktreePath: string | null;
  branch: string | null;
  cwd: string | null;
  error: string | null;
  cliVersion: string | null;
  stateEventSeq: number | null;
  meta: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** What the app knows when it starts a root process. Stored as the root's first event so nodes can be rebuilt. */
export interface RootSpec {
  id: string;
  projectId: string;
  kind: Exclude<NodeKind, 'subagent'>;
  harness: Harness;
  name: string;
  role?: string | null;
  modelRequested?: string | null;
  effortRequested?: string | null;
  taskLabel: string;
  ticketId?: string | null;
  ticketAttempt?: number | null;
  ticketOutput?: number | null;
  worktreePath?: string | null;
  branch?: string | null;
  cwd: string;
  sessionId?: string | null;
}

/** One stored event: raw provider messages verbatim, plus the app's own lifecycle events (type 'al'). */
export interface StoredEvent {
  seq: number;
  rootId: string;
  projectId: string;
  type: string;
  subtype: string | null;
  payload: Record<string, unknown>;
  receivedAt: string;
}

export const zeroTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

/** A reviewer node's finished review, from the ticket procedure's record (never from the model's text). */
export interface NodeReview {
  id: string; reviewer: string; output: number;
  /** null = a reviewer the owner selected; otherwise the explicit review rule's role (e.g. 'designer'). */
  role: string | null;
  verdict: 'approve' | 'request_changes' | 'failed'; findings: number; flaggedForOwner: boolean;
}
