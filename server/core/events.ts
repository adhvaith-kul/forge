// In-process event bus with monotonically increasing ids and a replay buffer for SSE reconnects.
import type { Discussion, Message, Run } from './store.ts';
import type { AgentNode } from '../orchestrator/types.ts';
import type { ActivityUpdate } from './activity.ts';
import type { RunLogLine, RunStatus } from '../run/runner.ts';

export type AppEvent =
  | { type: 'message.created'; discussionId: string; message: Message }
  | { type: 'message.updated'; discussionId: string; message: Message }
  | { type: 'run.updated'; discussionId: string; run: Run }
  | { type: 'run.delta'; discussionId: string; runId: string; delta: string }
  /** A reply's live activity (reasoning, tool calls/results); see core/activity.ts. */
  | { type: 'run.activity'; discussionId: string; runId: string; update: ActivityUpdate }
  | { type: 'discussion.updated'; discussionId: string; discussion: Discussion }
  /** A room or its chapters changed (a chapter closed, a proposal arrived, a title was confirmed). */
  | { type: 'room.updated'; discussionId?: undefined; projectId: string; groupId: string }
  | { type: 'provider.status'; discussionId?: undefined; provider: string; detail: unknown }
  | { type: 'artifact.updated'; discussionId?: string; projectId: string; artifactId: string }
  | { type: 'kb.updated'; discussionId?: undefined; projectId: string }
  | { type: 'sources.updated'; discussionId?: undefined; projectId: string }
  | { type: 'usage.updated'; discussionId?: undefined; provider: string }
  /** New measured consumption was recorded (Work usage). Refreshes the dashboard only; limits are unchanged. */
  | { type: 'consumption.updated'; discussionId?: undefined; provider: string }
  | { type: 'roadmap.updated'; discussionId?: undefined; projectId: string }
  | { type: 'agent.updated'; discussionId?: undefined; projectId: string; nodes: AgentNode[] }
  | { type: 'ticket.updated'; discussionId?: undefined; projectId: string; ticketId: string }
  | { type: 'work_mode.updated'; discussionId?: undefined; projectId: string; on: boolean }
  | { type: 'cto.updated'; discussionId?: undefined; projectId: string; what: string }
  | { type: 'settings.updated'; discussionId?: undefined; what: string }
  /** A decision request was made, answered or dismissed (core/decisions.ts); the Inbox refetches. */
  | { type: 'decision.updated'; discussionId?: undefined; projectId: string }
  /** The owner snoozed, unsnoozed or dismissed an Inbox item (core/inboxMarks.ts); the Inbox refetches. */
  | { type: 'inbox.updated'; discussionId?: undefined; projectId: string }
  /** Run the product (server/run): a target's run changed state. */
  | { type: 'product_run.updated'; discussionId?: undefined; projectId: string; target: string; run: RunStatus }
  /** New output lines of a target's run (batched). */
  | { type: 'product_run.log'; discussionId?: undefined; projectId: string; target: string; runId: string; lines: RunLogLine[] }
  /** The run configuration or its proposals changed. */
  | { type: 'run_config.updated'; discussionId?: undefined; projectId: string }
  /** An owner budget changed, Work was paused because a budget was reached, or that pause cleared (usage/budgets.ts). No projectId = all projects. */
  | { type: 'budget.updated'; discussionId?: undefined; projectId?: string };

/** Every event carries the project it belongs to (when it belongs to one), so clients can scope updates. */
export type ScopedEvent = AppEvent & { projectId?: string };
export interface StampedEvent { id: number; event: ScopedEvent }
type Listener = (e: StampedEvent) => void;

export class EventBus {
  private nextId = 1;
  private buffer: StampedEvent[] = [];
  private listeners = new Set<Listener>();
  private readonly capacity: number;
  constructor(capacity = 5000) { this.capacity = capacity; }

  private projectOf?: (discussionId: string) => string | undefined;
  /** Resolves a discussion's project so events can be tagged with projectId. */
  setProjectResolver(fn: (discussionId: string) => string | undefined) { this.projectOf = fn; }

  emit(event: AppEvent) {
    let scoped: ScopedEvent = event;
    if (!('projectId' in event && event.projectId) && event.discussionId && this.projectOf) {
      const projectId = this.projectOf(event.discussionId);
      if (projectId) scoped = { ...event, projectId };
    }
    const stamped = { id: this.nextId++, event: scoped };
    this.buffer.push(stamped);
    if (this.buffer.length > this.capacity) this.buffer.splice(0, this.buffer.length - this.capacity);
    for (const l of this.listeners) { try { l(stamped); } catch { /* listener errors never break the engine */ } }
  }

  subscribe(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Events after `lastId`, or `null` if the gap is no longer in the buffer (client must refetch). */
  since(lastId: number): StampedEvent[] | null {
    if (lastId >= this.nextId - 1) return [];
    const first = this.buffer[0]?.id ?? this.nextId;
    if (lastId + 1 < first) return null;
    return this.buffer.filter(e => e.id > lastId);
  }

  get lastId() { return this.nextId - 1; }
}
