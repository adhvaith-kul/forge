// Model-facing tools over uploaded sources. Read-only. Scope: project-wide sources + the run's group.
// Output is capped (never a whole large document) and always wrapped as untrusted data.
import { untrusted, type AppTool } from '../core/tools.ts';
import { normalizeLocator, type Source, type SourceChunk, type Sources } from './sources.ts';
import { isImageMime } from './extract.ts';
import { arg, clip, join, label as toolLabel, quoted } from '../core/toolLabel.ts';

export const SOURCE_OUTPUT_CAP = 12_000;

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const S = (description: string) => ({ type: 'string', description });

const label = (s: Source) => `"${s.title}" [${s.id}]`;
/** The source's type by its exact MIME type (the server's KIND_MIME). */
const KIND_LABEL: Record<string, string> = {
  'application/pdf': 'PDF', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'DOCX',
  'text/markdown': 'Markdown', 'text/plain': 'text',
  'image/png': 'PNG image', 'image/jpeg': 'JPEG image', 'image/gif': 'GIF image', 'image/webp': 'WebP image',
};
const kindOf = (s: Source) => KIND_LABEL[s.mime] ?? s.mime;
/** What read_source says when the model can't be given images. */
export const IMAGE_UNSUPPORTED = (s: Source) =>
  `${label(s)} is an image (${kindOf(s)}). This model can't view images, so its content can't be read; it has no text. Ask the owner to describe it if you need it.`;

export function sourceTools(sources: Sources): AppTool[] {
  return [
    {
      spec: {
        name: 'list_sources',
        description: 'List the documents uploaded to this project (and to this group): ids, titles, type and size. Use search_sources to find passages and read_source to read them.',
        parameters: obj({}),
      },
      run(_a, ctx) {
        const list = sources.list(ctx.projectId, { groupId: ctx.groupId });
        if (!list.length) return 'No sources have been uploaded to this project.';
        return untrusted('source-list', list.slice(0, 100).map(s => {
          const state = s.status === 'ready' ? (s.note ? `ready — ${s.note}` : 'ready') : s.status === 'failed' ? `failed: ${s.error}` : 'processing';
          const size = s.pages ? `${s.pages} pages, ` : '';
          const body = isImageMime(s.mime) ? (ctx.imageResults ? 'no text (view it with read_source)' : "no text (this model can't view images)") : `${s.chunkCount} chunks`;
          return `- ${label(s)} ${kindOf(s)}, ${size}${body}, ${s.groupId ? 'this group' : 'project-wide'} — ${state}`;
        }).join('\n'));
      },
      describe: () => toolLabel('list', { object: 'sources' }),
    },
    {
      spec: {
        name: 'search_sources',
        description: 'Full-text search over uploaded documents. Returns snippets with the source title, its page or section (cite these), and a chunk id for read_source. Images have no text and are never results.',
        parameters: obj({ query: S('Keywords to search for'), limit: { type: 'integer', minimum: 1, maximum: 30 } }, ['query']),
      },
      run(a, ctx) {
        const q = String(a.query ?? '').trim();
        if (!q) return 'Give a query.';
        const hits = sources.search(ctx.projectId, q, { groupId: ctx.groupId, limit: Math.min(30, Number(a.limit) || 10) });
        if (!hits.length) return 'No matching passages in the uploaded sources.';
        const lines = hits.map(h => `- ${label(h.source)} ${h.chunk.locator} (chunk ${h.chunk.id}): ${h.snippet.replace(/\s+/g, ' ')}`);
        return untrusted('source-search-results', `${lines.join('\n')}\n\nCite as: "<title>", <page or section>. Use read_source with a chunk_id to read the passage.`);
      },
      describe: a => toolLabel('search', { object: 'sources', detail: join('for', quoted(a.query)) }),
    },
    {
      spec: {
        name: 'read_source',
        description: 'Read part of an uploaded document: one chunk (by chunk_id, optionally with neighbours), or every chunk at a page/section locator (e.g. "p. 12" or "Design > Data model"). Without either, returns the outline of locators. Output is capped; follow the paging hint for more. For an image source, returns the image itself when this model can view images.',
        parameters: obj({
          source_id: S('Source id, e.g. src_...'),
          chunk_id: S('Chunk id from search_sources or the outline'),
          locator: S('Page ("p. 12") or heading path from the outline'),
          around: { type: 'integer', minimum: 0, maximum: 3, description: 'With chunk_id: also include this many chunks before and after' },
        }, ['source_id']),
      },
      run(a, ctx) {
        const s = sources.get(String(a.source_id ?? ''));
        if (!sources.visible(s, ctx.projectId, ctx.groupId)) return `Source ${a.source_id} not found in this project/group.`;
        if (s.status !== 'ready') return `Source ${label(s)} is ${s.status}${s.error ? `: ${s.error}` : ''}.`;
        if (isImageMime(s.mime)) {
          if (!ctx.imageResults) return IMAGE_UNSUPPORTED(s);
          const img = sources.image(s.id);
          if (!img) return `The image file of ${label(s)} is missing.`;
          return { text: untrusted('source', `${label(s)} (${kindOf(s)}): the image is attached to this result.`),
            images: [{ mime: img.mime, base64: img.data.toString('base64') }] };
        }
        const all = sources.chunks(s.id);
        const header = `${label(s)} (${kindOf(s)}${s.pages ? `, ${s.pages} pages` : ''})`;
        if (!all.length) return `${header} has no extracted text${s.note ? ` (${s.note})` : ''}.`;

        let picked: SourceChunk[];
        if (a.chunk_id) {
          const i = all.findIndex(c => c.id === String(a.chunk_id));
          if (i < 0) return `Chunk ${a.chunk_id} is not part of ${label(s)}.`;
          const around = Math.max(0, Math.min(3, Number(a.around) || 0));
          picked = all.slice(Math.max(0, i - around), i + around + 1);
        } else if (a.locator) {
          const want = normalizeLocator(String(a.locator)).toLowerCase();
          picked = all.filter(c => c.locator.toLowerCase() === want);
          if (!picked.length) picked = all.filter(c => c.locator.toLowerCase().includes(want));
          if (!picked.length) {
            // Small sections are merged into one chunk ("A – C"): find the chunk holding that heading.
            const leaf = want.split('>').pop()!.trim();
            picked = all.filter(c => c.text.split('\n').some(l => /^#{1,6}\s/.test(l) && l.replace(/^#{1,6}\s+/, '').replace(/[*_`]/g, '').trim().toLowerCase() === leaf));
          }
          if (!picked.length) return `No part of ${label(s)} matches locator "${a.locator}".\n${outlineText(all)}`;
        } else {
          return untrusted('source', `${header}\nOutline (locator — chunk id):\n${outlineText(all)}\n\nRead a part with read_source {source_id, chunk_id} or {source_id, locator}.`);
        }
        return untrusted('source', render(header, picked, all));
      },
      describe(a, ctx) {
        const s = sources.get(arg(a.source_id));
        const detail = arg(a.locator) ? `› ${clip(arg(a.locator), 50)}` : arg(a.chunk_id) ? '' : '(outline)';
        if (!s || !sources.visible(s, ctx.projectId, ctx.groupId)) return toolLabel('read', { noun: 'source', object: arg(a.source_id), mono: true, detail });
        return toolLabel('read', { noun: 'source', object: clip(s.title), detail });
      },
    },
  ];
}

function outlineText(all: SourceChunk[]): string {
  const lines = all.slice(0, 200).map(c => `- ${c.locator} — ${c.id}`);
  if (all.length > 200) lines.push(`- …${all.length - 200} more chunks`);
  return lines.join('\n');
}

/** Render chunks with their locators, stopping before SOURCE_OUTPUT_CAP and saying how to continue. */
function render(header: string, picked: SourceChunk[], all: SourceChunk[]): string {
  const parts: string[] = [header];
  let used = header.length;
  let shown = 0;
  for (const c of picked) {
    const block = `\n--- ${c.locator} (chunk ${c.id}) ---\n${c.text}`;
    if (used + block.length > SOURCE_OUTPUT_CAP) {
      if (shown === 0) { parts.push(`${block.slice(0, SOURCE_OUTPUT_CAP - used)}\n…(chunk truncated)`); shown = 1; }
      break;
    }
    parts.push(block);
    used += block.length;
    shown++;
  }
  const last = picked[Math.max(0, shown - 1)];
  const next = all[all.findIndex(c => c.id === last.id) + 1];
  if (shown < picked.length) {
    parts.push(`\n[Output capped at ~${SOURCE_OUTPUT_CAP} characters: ${picked.length - shown} more matching chunk(s). Continue with read_source chunk_id=${picked[shown].id}.]`);
  } else if (next) {
    parts.push(`\n[Next part: ${next.locator} — read_source chunk_id=${next.id}]`);
  }
  return parts.join('\n');
}
