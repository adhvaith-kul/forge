// Local text extraction and chunking for uploaded sources. Nothing leaves the machine.
// PDF → one section per page ("p. N"); DOCX → Markdown (headings kept) → heading sections;
// Markdown → heading sections ("Design > Data model"); plain text → line windows ("lines a–b").

export type SourceKind = 'pdf' | 'docx' | 'md' | 'txt' | ImageKind;
/** Images: stored and shown, never extracted (no text, no chunks); agents whose model takes images see them. */
export type ImageKind = 'png' | 'jpeg' | 'gif' | 'webp';

export interface Section { locator: string; text: string }
export interface Chunk { locator: string; text: string }
export interface Extracted { sections: Section[]; pages?: number; note?: string }

export const CHUNK_MIN = 1200;
export const CHUNK_MAX = 2000;
export const NO_TEXT_NOTE = 'no extractable text (OCR not available)';

const EXT_KIND: Record<string, SourceKind> = {
  '.pdf': 'pdf', '.docx': 'docx', '.md': 'md', '.markdown': 'md', '.txt': 'txt', '.text': 'txt',
  '.png': 'png', '.jpg': 'jpeg', '.jpeg': 'jpeg', '.gif': 'gif', '.webp': 'webp',
};
export const KIND_MIME: Record<SourceKind, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  md: 'text/markdown',
  txt: 'text/plain',
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
};
export const SUPPORTED_EXTENSIONS = Object.keys(EXT_KIND);
/** The image MIME types sources store (exact list). Whether a source is an image is decided by its MIME type only. */
export const IMAGE_MIMES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
export const isImageMime = (mime: string) => IMAGE_MIMES.includes(mime);
export const isImageKind = (k: SourceKind): k is ImageKind => isImageMime(KIND_MIME[k]);
/**
 * Images are smaller than documents: Claude's API refuses an image over 5 MB once base64-encoded (5 MB × 3/4 of raw
 * bytes), the tightest limit of the providers that take images, so a larger image could never be shown to Claude.
 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024 * 3 / 4;

/** Decide the kind from the extension, confirmed by magic bytes for binary formats. */
export function detectKind(filename: string, data: Uint8Array): SourceKind | undefined {
  const ext = (filename.match(/\.[^./\\]+$/)?.[0] ?? '').toLowerCase();
  const kind = EXT_KIND[ext];
  const head = Buffer.from(data.subarray(0, 8)).toString('latin1');
  if (kind === 'pdf') return head.startsWith('%PDF-') ? 'pdf' : undefined;
  if (kind === 'docx') return head.startsWith('PK\u0003\u0004') ? 'docx' : undefined;
  if (kind === 'md' || kind === 'txt') return data.subarray(0, 8192).includes(0) ? undefined : kind;
  // Images: the format's fixed signature must match the extension (a mislabelled file is refused, never re-typed).
  if (kind === 'png') return head === '\x89PNG\r\n\x1a\n' ? 'png' : undefined;
  if (kind === 'jpeg') return head.startsWith('\xff\xd8\xff') ? 'jpeg' : undefined;
  if (kind === 'gif') return head.startsWith('GIF87a') || head.startsWith('GIF89a') ? 'gif' : undefined;
  if (kind === 'webp') {
    const riff = Buffer.from(data.subarray(0, 12)).toString('latin1');
    return riff.startsWith('RIFF') && riff.slice(8, 12) === 'WEBP' ? 'webp' : undefined;
  }
  return undefined;
}

export async function extract(kind: SourceKind, data: Uint8Array): Promise<Extracted> {
  switch (kind) {
    case 'pdf': return extractPdf(data);
    case 'docx': return { sections: markdownSections(await docxToMarkdown(data)) };
    case 'md': return { sections: markdownSections(decodeText(data)) };
    case 'txt': return { sections: textSections(decodeText(data)) };
    default: return { sections: [] };   // images have no text
  }
}

export function decodeText(data: Uint8Array): string {
  return new TextDecoder('utf-8').decode(data).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
}

async function extractPdf(data: Uint8Array): Promise<Extracted> {
  const { getDocumentProxy, extractText } = await import('unpdf');
  // Copy: pdf.js may transfer/detach the buffer it is given.
  const doc = await getDocumentProxy(new Uint8Array(data), { useSystemFonts: false, useWorkerFetch: false, stopAtErrors: false, verbosity: 0 });
  try {
    const { totalPages, text } = await extractText(doc, { mergePages: false });
    const sections: Section[] = [];
    text.forEach((t, i) => {
      const clean = t.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      if (clean) sections.push({ locator: `p. ${i + 1}`, text: clean });
    });
    return { sections, pages: totalPages, note: sections.length ? undefined : NO_TEXT_NOTE };
  } finally {
    await doc.loadingTask.destroy().catch(() => {});
  }
}

export async function docxToMarkdown(data: Uint8Array): Promise<string> {
  const mammoth = (await import('mammoth')).default;
  const TurndownService = (await import('turndown')).default;
  // Drop images instead of inlining them as base64 data URIs.
  const html = await mammoth.convertToHtml({ buffer: Buffer.from(data) },
    { convertImage: mammoth.images.imgElement(async () => ({ src: '' })) });
  const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  td.remove(['img', 'script', 'style']);
  return td.turndown(html.value);
}

/** Split Markdown into sections at ATX headings (outside code fences); locator = heading path. */
export function markdownSections(md: string): Section[] {
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const sections: Section[] = [];
  const stack: { level: number; title: string }[] = [];
  let cur: { locator: string; lines: string[] } = { locator: 'Beginning', lines: [] };
  let fence: string | null = null;
  const flush = () => {
    const text = cur.lines.join('\n').trim();
    if (text) sections.push({ locator: cur.locator, text });
  };
  for (const line of lines) {
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (f) {
      if (!fence) fence = f[1][0];
      else if (f[1][0] === fence) fence = null;
    }
    const h = !fence && !f ? line.match(/^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/) : null;
    if (h) {
      flush();
      const level = h[1].length;
      const title = h[2].replace(/\\([\\`*_{}[\]()#+.!-])/g, '$1').replace(/[*_`]/g, '').trim() || '(untitled)';
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title });
      cur = { locator: stack.map(s => s.title).join(' > '), lines: [line] };
    } else {
      cur.lines.push(line);
    }
  }
  flush();
  return sections;
}

/** Plain text: windows of whole paragraphs, located by line range. */
export function textSections(text: string): Section[] {
  const lines = text.split('\n');
  const paras: { start: number; end: number; text: string }[] = [];
  let start = -1;
  for (let i = 0; i <= lines.length; i++) {
    const blank = i === lines.length || !lines[i].trim();
    if (!blank && start < 0) start = i;
    if (blank && start >= 0) {
      paras.push({ start: start + 1, end: i, text: lines.slice(start, i).join('\n') });
      start = -1;
    }
  }
  const out: Section[] = [];
  let acc: typeof paras = [];
  const size = (ps: typeof paras) => ps.reduce((n, p) => n + p.text.length + 2, 0);
  const emit = () => {
    if (!acc.length) return;
    const a = acc[0].start, b = acc[acc.length - 1].end;
    out.push({ locator: a === b ? `line ${a}` : `lines ${a}–${b}`, text: acc.map(p => p.text).join('\n\n') });
    acc = [];
  };
  for (const p of paras) {
    if (acc.length && (size(acc) >= CHUNK_MIN || size(acc) + p.text.length > CHUNK_MAX)) emit();
    if (p.text.length > CHUNK_MAX) {
      // One huge paragraph: split by lines, keeping exact line numbers.
      emit();
      const pl = p.text.split('\n');
      let s = 0;
      while (s < pl.length) {
        let e = s, n = 0;
        while (e < pl.length && (e === s || n + pl[e].length + 1 <= CHUNK_MAX)) { n += pl[e].length + 1; e++; }
        out.push(...splitHard(pl.slice(s, e).join('\n')).map(t => ({
          locator: e - s === 1 ? `line ${p.start + s}` : `lines ${p.start + s}–${p.start + e - 1}`, text: t })));
        s = e;
      }
      continue;
    }
    acc.push(p);
  }
  emit();
  return out;
}

/**
 * Turn sections into chunks of roughly CHUNK_MIN–CHUNK_MAX characters, never crossing a page and
 * preferring paragraph boundaries. Small adjacent heading sections are merged (locator "A – B").
 */
export function chunkSections(sections: Section[], kind: SourceKind): Chunk[] {
  const out: Chunk[] = [];
  const mergeable = kind === 'md' || kind === 'docx';
  let acc: Section[] = [];
  const emitAcc = () => {
    if (!acc.length) return;
    const first = acc[0].locator, last = acc[acc.length - 1].locator;
    // A parent merged with its own subsections is simply the parent; otherwise show the range.
    const nested = acc.every(x => x.locator === first || x.locator.startsWith(`${first} > `));
    const locator = acc.length === 1 || nested ? first : `${first} – ${last}`;
    out.push({ locator, text: acc.map(s => s.text).join('\n\n') });
    acc = [];
  };
  for (const s of sections) {
    if (s.text.length > CHUNK_MAX) {
      emitAcc();
      for (const t of splitText(s.text)) out.push({ locator: s.locator, text: t });
      continue;
    }
    if (!mergeable) { out.push(s); continue; }
    const accLen = acc.reduce((n, x) => n + x.text.length + 2, 0);
    if (acc.length && (accLen >= CHUNK_MIN || accLen + s.text.length > CHUNK_MAX)) emitAcc();
    acc.push(s);
  }
  emitAcc();
  return out;
}

/** Split long text at paragraph, then line, then sentence/hard boundaries into ≤ CHUNK_MAX pieces. */
export function splitText(text: string): string[] {
  const paras = text.split(/\n{2,}/);
  const out: string[] = [];
  let cur = '';
  const push = () => { if (cur.trim()) out.push(cur.trim()); cur = ''; };
  for (const p of paras) {
    const pieces = p.length > CHUNK_MAX ? splitLines(p) : [p];
    for (const piece of pieces) {
      if (cur && cur.length + piece.length + 2 > CHUNK_MAX) push();
      cur = cur ? `${cur}\n\n${piece}` : piece;
      if (cur.length >= CHUNK_MIN) push();
    }
  }
  push();
  return out;
}

function splitLines(p: string): string[] {
  const out: string[] = [];
  let cur = '';
  for (const line of p.split('\n')) {
    for (const piece of line.length > CHUNK_MAX ? splitHard(line) : [line]) {
      if (cur && cur.length + piece.length + 1 > CHUNK_MAX) { out.push(cur); cur = ''; }
      cur = cur ? `${cur}\n${piece}` : piece;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function splitHard(s: string): string[] {
  const out: string[] = [];
  let rest = s;
  while (rest.length > CHUNK_MAX) {
    let cut = rest.lastIndexOf('. ', CHUNK_MAX);
    if (cut < CHUNK_MIN) cut = rest.lastIndexOf(' ', CHUNK_MAX);
    if (cut < CHUNK_MIN) cut = CHUNK_MAX; else cut += 1;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut);
  }
  if (rest.trim()) out.push(rest.trim());
  return out;
}
