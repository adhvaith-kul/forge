// The command palette's rules (components/Palette.tsx), pure so they are tested (test/palette.test.ts): case-insensitive
// substring matching on each entry's explicit name, sections in a fixed order, the kind filter pills, "Show all n", and
// message snippets as plain text. No ranking, no fuzzy matching.

/** One entry as the rules see it: its name (what is matched) and its section. */
export interface PaletteItem { id: string; section: string; name: string }

/** Case-insensitive substring over the entry's name; the empty query keeps every entry. Order is preserved. */
export function filterEntries<T extends { name: string }>(entries: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  return q ? entries.filter(e => e.name.toLowerCase().includes(q)) : entries;
}

/** Sections in their fixed order; the ones marked `typed` appear only once something is typed (they are long). */
export const SECTIONS: { name: string; typed?: boolean }[] = [
  { name: 'Go to' }, { name: 'Commands' }, { name: 'Chapters', typed: true }, { name: 'Documents', typed: true }, { name: 'Screens', typed: true },
  { name: 'Roadmap', typed: true }, { name: 'Tickets', typed: true }, { name: 'Settings', typed: true }, { name: 'Projects' },
];
/** The kind filter pills (Linear's search filters), in order: All, then each searchable kind — one section each. */
export const KINDS = ['All', 'Chapters', 'Documents', 'Screens', 'Roadmap', 'Tickets', 'Messages', 'Settings'] as const;
export type PaletteKind = typeof KINDS[number];
/** Under All, at most this many entries per section, then a "Show all n" row that expands the section. */
export const PER_SECTION = 8;
/** Messages come from the server's full-text search from this many typed characters. */
export const MESSAGE_MIN_CHARS = 3;
/** The Messages section's one line while the query is shorter than that (the palette has no footer hint). */
export const MESSAGES_SHORT = `Messages match from ${MESSAGE_MIN_CHARS} characters`;
/**
 * Whether the Messages section shows MESSAGES_SHORT: under All once 1–2 characters are typed (nothing typed shows no
 * Messages section), under Messages whenever fewer than three are.
 */
export function messagesTooShort(query: string, kind: PaletteKind): boolean {
  const n = query.trim().length;
  return n < MESSAGE_MIN_CHARS && (kind === 'Messages' || (kind === 'All' && n > 0));
}

/** The next or previous kind pill (Tab / ⇧Tab in the input), wrapping. */
export function stepKind(kind: PaletteKind, dir: 1 | -1): PaletteKind {
  const i = KINDS.indexOf(kind);
  return KINDS[(i + dir + KINDS.length) % KINDS.length];
}

export type PaletteRow<T extends PaletteItem> = T | { id: string; section: string; name: string; more: number };

/**
 * The rows shown for a query and a kind. All: every section in its fixed order (the long ones only once something is
 * typed), each cut at PER_SECTION unless expanded, with a "Show all n" row. A kind: only that section, uncut, also with
 * nothing typed. Messages are listed after the sections (they come from the server); under Settings or another kind but
 * Messages they are left out.
 */
export function paletteRows<T extends PaletteItem>(entries: T[], messages: T[], query: string, kind: PaletteKind, expanded: ReadonlySet<string>): PaletteRow<T>[] {
  const matched = filterEntries(entries, query);
  const typed = query.trim().length > 0;
  const rows: PaletteRow<T>[] = [];
  if (kind !== 'All') {
    if (kind === 'Messages') return messages;
    return matched.filter(e => e.section === kind);
  }
  for (const sec of SECTIONS) {
    if (sec.typed && !typed) continue;
    const inSec = matched.filter(e => e.section === sec.name);
    const open = expanded.has(sec.name);
    rows.push(...(open ? inSec : inSec.slice(0, PER_SECTION)));
    if (!open && inSec.length > PER_SECTION) rows.push({ id: `${sec.name}:more`, section: sec.name, name: `Show all ${inSec.length}`, more: inSec.length });
  }
  rows.push(...messages);
  return rows;
}

/**
 * A message snippet as plain text, by fixed rules: the server's hit marks [ ] are dropped; Markdown's emphasis and code
 * marks are dropped — every `*` and backtick, an `_` that is not between two letters or digits (so snake_case stays),
 * and a heading's leading #s (at a line's start, before a space); whitespace runs become one space.
 */
export function plainSnippet(s: string): string {
  return s.replace(/[[\]]/g, '')
    .replace(/^\s*#+\s/gm, '')
    .replace(/[*`]/g, '')
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '')
    .replace(/\s+/g, ' ').trim();
}
