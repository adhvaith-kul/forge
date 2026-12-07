import type { TaskEvent, TaskEventKind, TaskEventLevel } from '#shared';

/** One row of the run log: a separator where a run begins, or what happened. */
export type LogRow =
  | { readonly type: 'run'; readonly key: string; readonly run: number }
  | { readonly type: 'event'; readonly key: string; readonly at: string; readonly level: TaskEventLevel; readonly kind: TaskEventKind; readonly text: string };

/**
 * What an event says in the log. A tool's start and end are told apart, with what it was given and what it returned
 * where the runtime reported them; a call that did not complete says how it ended. Reasoning is marked as such.
 */
function logText(event: TaskEvent): string {
  if (event.kind === 'agent_thought') return `Thinking: ${event.text}`;
  if (event.kind !== 'tool') return event.text;
  const { name, phase, status, input, output } = event.data;
  const head =
    phase === 'start' ? `${name} started` : status === undefined || status === 'completed' ? `${name} finished` : `${name} ${status}`;
  const detail = phase === 'start' ? input : output;
  return detail ? `${head}\n${detail}` : head;
}

/** Pieces of the worker's text, or of its reasoning, that follow each other are one row. */
const STREAMED: ReadonlySet<TaskEventKind> = new Set<TaskEventKind>(['agent_text', 'agent_thought']);

/**
 * The log with a separator before each run's first loaded event (run 0 is outside any run). The worker's text is
 * recorded in pieces that end anywhere, so pieces that follow each other are one row.
 */
export function logRows(events: readonly TaskEvent[]): LogRow[] {
  const rows: LogRow[] = [];
  let before: TaskEvent | null = null;
  for (const event of events) {
    const last = rows.at(-1);
    if (event.run !== before?.run) rows.push({ type: 'run', key: `run-${event.seq}`, run: event.run });
    const prev = before as TaskEvent | null;
    if (STREAMED.has(event.kind) && prev?.kind === event.kind && prev.run === event.run && last?.type === 'event') {
      rows[rows.length - 1] = { ...last, text: last.text + event.text };
    } else {
      rows.push({ type: 'event', key: event.id, at: event.at, level: event.level, kind: event.kind, text: logText(event) });
    }
    before = event;
  }
  return rows;
}

export function runLabel(run: number): string {
  return run === 0 ? 'Outside a run' : `Run ${run}`;
}

/** The time of day, to the second, as the log shows it. */
export function logTime(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, { hour12: false });
}

/** Every loaded event as text. */
export function logAsText(events: readonly TaskEvent[]): string {
  return logRows(events)
    .map((row) => (row.type === 'run' ? `── ${runLabel(row.run)} ──` : `${row.at} ${row.level.toUpperCase()} ${row.kind} ${row.text}`))
    .join('\n');
}
