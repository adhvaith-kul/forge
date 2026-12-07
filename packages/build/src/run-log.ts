import { TASK_EVENT_LIMITS, clipText, safeCut, type TaskEvent, type TaskEventInput, type TaskEventLevel } from '#shared';
import type { Store } from '#store';

/** A tool call starting or ending, as a worker's runtime reports it (`RuntimeToolEvent`; build never imports runtime). */
export interface RunLogToolEvent {
  phase: 'start' | 'end';
  name: string;
  id?: string;
  kind?: string;
  input?: Record<string, unknown>;
  output?: string;
  status?: string;
}

/** What the worker writes as it goes: its text and its reasoning, each one kind of event. */
type Stream = 'agent_text' | 'agent_thought';

/** `input` as the log keeps it: JSON, bounded; undefined when there is none or it cannot be written. */
function inputJson(input: Record<string, unknown> | undefined): string | undefined {
  if (input === undefined) return undefined;
  try {
    return clipText(JSON.stringify(input), TASK_EVENT_LIMITS.maxToolInput);
  } catch {
    return undefined;
  }
}

/**
 * Writes one run's events. The worker's text (and its reasoning) arrives as many small deltas; it is kept in a bounded
 * buffer and written as one `agent_text` (`agent_thought`) event per second or per 2,000 characters, and before any
 * other event, so the log stays in the order things happened. After `endAgent()` nothing more is accepted from the agent
 * but the end of a call a stop cut short (`phase: 'end'`, `status: 'cancelled'`): a runtime may report it only once the
 * stop reaches it. After `close()` (the run is over) not even that.
 */
export class RunLog {
  readonly run: number;
  private readonly store: Store;
  private readonly taskId: string;
  private readonly emit: (event: TaskEvent) => void;
  private buffer = '';
  /** What `buffer` holds. */
  private stream: Stream = 'agent_text';
  private timer: NodeJS.Timeout | null = null;
  /** The worker's turn is over (`endAgent`): only cancelled tool ends are still written. */
  private agentEnded = false;
  /** The run is over (`close`): nothing more from the agent is written. */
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

  /** `onToolEvent` of the worker's turn: the call, with its detail (bounded) where the runtime gave it. */
  tool(ev: RunLogToolEvent): void {
    if (this.closed) return;
    if (this.agentEnded && !(ev.phase === 'end' && ev.status === 'cancelled')) return;
    const name = clipText(ev.name, TASK_EVENT_LIMITS.maxToolName);
    const field = (v: string | undefined) => (v === undefined || v.length === 0 ? undefined : clipText(v, TASK_EVENT_LIMITS.maxToolField));
    const id = field(ev.id);
    const kind = field(ev.kind);
    const status = ev.phase === 'end' ? field(ev.status) : undefined;
    const input = inputJson(ev.input);
    const output = ev.phase === 'end' && ev.output !== undefined ? clipText(ev.output, TASK_EVENT_LIMITS.maxToolOutput) : undefined;
    // A call that did not complete says so where it is read.
    const level: TaskEventLevel = status !== undefined && status !== 'completed' ? 'warn' : 'info';
    this.write({
      kind: 'tool',
      text: name,
      level,
      data: {
        name,
        phase: ev.phase,
        ...(id !== undefined ? { id } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(input !== undefined ? { input } : {}),
        ...(output !== undefined ? { output } : {}),
      },
    });
  }

  /** `onTextDelta` of the worker's turn. */
  text(delta: string): void {
    this.add('agent_text', delta);
  }

  /** `onThoughtDelta` of the worker's turn. */
  thought(delta: string): void {
    this.add('agent_thought', delta);
  }

  /** The worker's turn is over: writes the remaining text and ignores anything that still arrives from it. */
  endAgent(): void {
    this.agentEnded = true;
    this.flush();
  }

  /** The run is over: as {@link endAgent}, and the ends of cancelled calls are no longer accepted either. */
  close(): void {
    this.closed = true;
    this.endAgent();
  }

  private add(stream: Stream, delta: string): void {
    if (this.agentEnded || delta.length === 0) return;
    // Text and reasoning that take turns are written in the order they came.
    if (stream !== this.stream) {
      this.flush();
      this.stream = stream;
    }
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

  private flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.buffer.length > 0) this.appendText(this.buffer);
  }

  private appendText(text: string): void {
    this.buffer = this.buffer.slice(text.length);
    this.append({ kind: this.stream, text, data: {} });
  }

  private append(input: TaskEventInput): void {
    const event = this.store.taskEvents.append(this.taskId, this.run, input);
    if (event) this.emit(event);
  }
}
