import { TASK_EVENT_LIMITS, clipText, safeCut, type TaskEvent, type TaskEventInput, type TaskEventLevel } from '#shared';
import type { Store } from '#store';

/**
 * Writes one run's events. The worker's text arrives as many small deltas; it is kept in a bounded buffer and
 * written as one `agent_text` event per second or per 2,000 characters, and before any other event, so the log
 * stays in the order things happened. After `endAgent()` nothing more is accepted from the agent.
 */
export class RunLog {
  readonly run: number;
  private readonly store: Store;
  private readonly taskId: string;
  private readonly emit: (event: TaskEvent) => void;
  private buffer = '';
  private timer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(deps: { store: Store; taskId: string; run: number; emit: (event: TaskEvent) => void }) {
    this.store = deps.store;
    this.taskId = deps.taskId;
    this.run = deps.run;
    this.emit = deps.emit;
  }

  write(input: TaskEventInput): void {
    this.flush();
    this.append(input);
  }

  log(text: string, level: TaskEventLevel = 'info'): void {
    this.write({ kind: 'log', text, level, data: {} });
  }

  /** `onToolEvent` of the worker's turn. */
  tool(ev: { phase: 'start' | 'end'; name: string }): void {
    if (this.closed) return;
    const name = clipText(ev.name, TASK_EVENT_LIMITS.maxToolName);
    this.write({ kind: 'tool', text: name, data: { name, phase: ev.phase } });
  }

  /** `onTextDelta` of the worker's turn. */
  text(delta: string): void {
    if (this.closed || delta.length === 0) return;
    this.buffer += delta;
    while (this.buffer.length >= TASK_EVENT_LIMITS.agentTextChars) {
      this.appendText(this.buffer.slice(0, safeCut(this.buffer, TASK_EVENT_LIMITS.agentTextChars)));
    }
    if (this.buffer.length > 0 && this.timer === null) {
      this.timer = setTimeout(() => {
        this.timer = null;
        try {
          this.flush();
        } catch {
          // A timer must never crash the server; the run's own next write reports a failing database.
        }
      }, TASK_EVENT_LIMITS.agentTextMs);
      this.timer.unref();
    }
  }

  /** The worker's turn is over: writes the remaining text and ignores anything that still arrives from it. */
  endAgent(): void {
    this.closed = true;
    this.flush();
  }

  private flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.buffer.length > 0) this.appendText(this.buffer);
  }

  private appendText(text: string): void {
    this.buffer = this.buffer.slice(text.length);
    this.append({ kind: 'agent_text', text, data: {} });
  }

  private append(input: TaskEventInput): void {
    const event = this.store.taskEvents.append(this.taskId, this.run, input);
    if (event) this.emit(event);
  }
}
