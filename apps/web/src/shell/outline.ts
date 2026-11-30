/**
 * Document outline: the h2 and h3 headings of a markdown document, with deterministic ids.
 * Pure (no React/DOM). Headings come from the same CommonMark + GFM parse (micromark/mdast) that the renderer
 * (react-markdown + remark-gfm) uses, so every outline entry has a rendered heading and every rendered h2/h3
 * is in the outline. The renderer looks ids up by source line (`headingIdsByLine`).
 */
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { toString } from 'mdast-util-to-string';
import { gfm } from 'micromark-extension-gfm';

export interface OutlineHeading {
  /** Anchor id, unique within the document. */
  id: string;
  level: 2 | 3;
  /** Heading text with inline markup removed. */
  text: string;
  /** 1-based source line of the heading. */
  line: number;
}

/** Lowercase, every run of non-alphanumeric characters becomes one `-`, no leading/trailing `-`. */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
}

type MdNode = ReturnType<typeof fromMarkdown>['children'][number] | ReturnType<typeof fromMarkdown>;

function visit(node: MdNode, fn: (node: MdNode) => void): void {
  fn(node);
  if ('children' in node) for (const child of node.children) visit(child as MdNode, fn);
}

/** h2 and h3 headings in document order (any depth of nesting); duplicate slugs get `-2`, `-3`, ... */
export function extractHeadings(markdown: string): OutlineHeading[] {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  const headings: OutlineHeading[] = [];
  const used = new Set<string>();
  visit(tree, (node) => {
    if (node.type !== 'heading' || (node.depth !== 2 && node.depth !== 3)) return;
    const line = node.position?.start.line;
    const text = toString(node).trim();
    if (line === undefined || !text) return;
    const base = slugify(text) || 'section';
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}-${n}`;
    used.add(id);
    headings.push({ id, level: node.depth, text, line });
  });
  return headings;
}

/** Source line → heading id, for the markdown renderer. */
export function headingIdsByLine(headings: OutlineHeading[]): Map<number, string> {
  return new Map(headings.map((h) => [h.line, h.id]));
}
