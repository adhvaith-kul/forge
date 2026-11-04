// Define's Spec view: a Markdown document split into its heading sections, exactly as the server splits it
// (server/core/artifacts.ts parseSections: ATX headings outside code fences; a section's path is its heading titles from
// the top, joined with " > "). Paths are the keys of the server's per-version section records, so the outline and the
// changed-section marks match them by exact string equality. Pure — tested in test/define-sections.test.ts.

export interface SpecSection {
  /** "Spec > Data model > Attempts" (exact, as the server records it). */
  path: string;
  level: number;
  /** The heading's source text (Markdown, e.g. "Data **model**"). */
  title: string;
  /** Source offset of the heading line. */
  start: number;
  /** Where the section's own text ends: the next heading of any level (its first subsection) or the end. */
  ownEnd: number;
}

/** The headings of a Markdown document, in order, with their exact section paths. */
export function specSections(md: string): SpecSection[] {
  const lines = md.split('\n');
  const heads: { level: number; title: string; offset: number }[] = [];
  let offset = 0;
  let fence: string | null = null;
  for (const l of lines) {
    const f = l.match(/^\s{0,3}(```|~~~)/);
    if (f) fence = fence ? (l.trimStart().startsWith(fence) ? null : fence) : f[1];
    else if (!fence) {
      const h = l.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
      if (h) heads.push({ level: h[1].length, title: h[2].trim(), offset });
    }
    offset += l.length + 1;
  }
  const stack: { level: number; title: string }[] = [];
  return heads.map((h, i) => {
    while (stack.length && stack[stack.length - 1].level >= h.level) stack.pop();
    stack.push({ level: h.level, title: h.title });
    return { path: stack.map(s => s.title).join(' > '), level: h.level, title: h.title, start: h.offset, ownEnd: heads[i + 1]?.offset ?? md.length };
  });
}

/** The document cut at its headings: the text before the first heading (path ""), then each section's own text. */
export function specBlocks(md: string): { path: string; text: string; section: SpecSection | null }[] {
  const secs = specSections(md);
  const lead = md.slice(0, secs[0]?.start ?? md.length);
  return [
    ...(lead.trim() ? [{ path: '', text: lead, section: null }] : []),
    ...secs.map(s => ({ path: s.path, text: md.slice(s.start, s.ownEnd), section: s })),
  ];
}

/** A heading's title as plain text for the outline (Markdown emphasis and code marks removed; exact, no guessing). */
export const plainTitle = (t: string) => t.replace(/[*_`]+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim();

/** The last part of a section path ("Spec > Data model" → "Data model"); "" stands for the top of the document. */
export const sectionName = (path: string) => (path === '' ? 'Top of the document' : plainTitle(path.split(' > ').at(-1) ?? path));

/**
 * Each section's link anchor (GitHub's heading anchors; an explicit rule, no guessing): the heading's text without its
 * emphasis and code marks (`*`, backticks; a link keeps its text; underscores stay, as in identifiers),
 * lowercased; every character that is not a letter, digit, space, hyphen or underscore removed; each space a hyphen; a
 * repeat of an earlier anchor gets "-1", "-2", … in document order; an empty result is "section". One per section, in order.
 */
export function sectionSlugs(secs: readonly Pick<SpecSection, 'title'>[]): string[] {
  const seen = new Map<string, number>();
  return secs.map(s => {
    const base = s.title.replace(/[*`]+/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, '').replace(/ /g, '-') || 'section';
    const n = seen.get(base);
    seen.set(base, (n ?? 0) + 1);
    return n === undefined ? base : `${base}-${n}`;
  });
}
