import type { TaskEvent, TaskEventKind, TaskEventLevel } from '#shared';

/** One row of the run log: a separator where a run begins, or what happened. */
export type LogRow =
  | { readonly type: 'run'; readonly key: string; readonly run: number }
  | { readonly type: 'event'; readonly key: string; readonly at: string; readonly level: TaskEventLevel; readonly kind: TaskEventKind; readonly text: string };

/** What an event says in the log. A tool's start and end are told apart. */
function logText(event: TaskEvent): string {
  return event.kind === 'tool' ? `${event.data.name} ${event.data.phase === 'start' ? 'started' : 'finished'}` : event.text;
}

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
    if (event.kind === 'agent_text' && before?.kind === 'agent_text' && before.run === event.run && last?.type === 'event') {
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
