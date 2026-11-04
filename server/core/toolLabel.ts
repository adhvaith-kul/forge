// How a tool call reads in a reply's Activity panel: "Edited Recipe Planner — MVP spec › Behaviour → v5".
// Every app tool has an explicit `describe(args, ctx, outcome?)` that builds a ToolLabel from its own structured
// arguments and the objects they name (document id → title, item id → title), at record time. Claude Code's own tools
// use the fixed table in providers/claude-cli/builtinTools.ts; anything else gets `fallbackLabel`. Nothing here reads
// model prose or tool output: labels never come from parsing text.

/** The verbs a label can use, each with its three fixed forms: base (a failed call), doing (running), done. */
export const VERBS = {
  read: ['Read', 'Reading', 'Read'],
  search: ['Search', 'Searching', 'Searched'],
  list: ['List', 'Listing', 'Listed'],
  find: ['Find', 'Finding', 'Found'],
  edit: ['Edit', 'Editing', 'Edited'],
  write: ['Write', 'Writing', 'Wrote'],
  create: ['Create', 'Creating', 'Created'],
  update: ['Update', 'Updating', 'Updated'],
  add: ['Add', 'Adding', 'Added'],
  move: ['Move', 'Moving', 'Moved'],
  mark: ['Mark', 'Marking', 'Marked'],
  link: ['Link', 'Linking', 'Linked'],
  delete: ['Delete', 'Deleting', 'Deleted'],
  propose: ['Propose', 'Proposing', 'Proposed'],
  load: ['Load', 'Loading', 'Loaded'],
  run: ['Run', 'Running', 'Ran'],
  fetch: ['Fetch', 'Fetching', 'Fetched'],
  delegate: ['Delegate', 'Delegating', 'Delegated'],
  start: ['Start', 'Starting', 'Started'],
  stop: ['Stop', 'Stopping', 'Stopped'],
  send: ['Send', 'Sending', 'Sent'],
  ask: ['Ask', 'Asking', 'Asked'],
  post: ['Post', 'Posting', 'Posted'],
  record: ['Record', 'Recording', 'Recorded'],
  request: ['Request', 'Requesting', 'Requested'],
  approve: ['Approve', 'Approving', 'Approved'],
  accept: ['Accept', 'Accepting', 'Accepted'],
  reject: ['Reject', 'Rejecting', 'Rejected'],
  merge: ['Merge', 'Merging', 'Merged'],
  resume: ['Resume', 'Resuming', 'Resumed'],
  check: ['Check', 'Checking', 'Checked'],
  reply: ['Reply', 'Replying', 'Replied'],
  use: ['Use', 'Using', 'Used'],
  resolve: ['Resolve', 'Resolving', 'Resolved'],
} as const satisfies Record<string, readonly [string, string, string]>;
export type Verb = keyof typeof VERBS;

/** An explicit app target the label's object opens (the web app maps each kind to an existing store action). */
export type ToolLink =
  | { kind: 'document'; documentId: string; versionId?: string; section?: string }
  | { kind: 'mockup'; documentId: string; screen: string; version: number }
  | { kind: 'roadmap'; itemId: string }
  | { kind: 'knowledge'; id: string }
  | { kind: 'message'; id: string }
  | { kind: 'ticket'; id: string }
  | { kind: 'url'; href: string };

/** Stored on the activity entry. `forms` are VERBS[verb], stored so the client needs no copy of the table. */
export interface ToolLabel {
  verb: Verb;
  forms: readonly [string, string, string];
  /** What kind of thing the object is, shown muted before it: "screen", "step", "issue". */
  noun?: string;
  /** The thing acted on: a title, a path, a command. */
  object?: string;
  /** The object is a path, id, pattern or command (shown in monospace). */
  mono?: boolean;
  /** A qualifier after the object, built from arguments: "› Scoring", "for “rubric”", "→ v5", "lines 1–40". */
  detail?: string;
  /** A one-line summary the model passed as an argument (e.g. edit_document's `summary`), shown verbatim and muted. */
  note?: string;
  link?: ToolLink;
}

/** What describe() is told about a finished call: whether the tool reported success. Never the output text. */
export interface ToolOutcome { ok: boolean }

export type LabelParts = Omit<ToolLabel, 'verb' | 'forms'>;
/** Builds a label; empty parts are dropped so stored rows stay small. */
export function label(verb: Verb, parts: LabelParts = {}): ToolLabel {
  const out: ToolLabel = { verb, forms: VERBS[verb] };
  for (const [k, v] of Object.entries(parts) as [keyof LabelParts, unknown][]) {
    if (v === undefined || v === null || v === '' || v === false) continue;
    (out as unknown as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** A tool no table knows: "Used <name>", the raw arguments under Details. */
export const fallbackLabel = (name: string): ToolLabel => label('use', { object: name, mono: true });

// --------------------------------------------------------------------------------------------- argument helpers
/** An argument as a trimmed string ('' when absent or not a string/number). */
export const arg = (v: unknown): string => (typeof v === 'string' ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : '');
/** Shortened for a one-line label (whole string kept under Details). */
export const clip = (s: string, n = 80): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** “text” — a quoted argument (search query, title). */
export const quoted = (v: unknown, n = 60): string => { const s = arg(v); return s ? `“${clip(s.replace(/\s+/g, ' '), n)}”` : ''; };
/** "1 message" / "3 messages". */
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** "› Data model > Questions" for a section path argument ('' = the whole document). */
export const sectionDetail = (section: unknown): string => {
  if (typeof section !== 'string') return '';
  return section.trim() ? `› ${clip(section.trim(), 60)}` : '› whole document';
};
/** Joins the non-empty parts of a detail with spaces. */
export const join = (...parts: (string | false | undefined | null)[]) => parts.filter(Boolean).join(' ');
