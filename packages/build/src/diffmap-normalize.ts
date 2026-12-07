import { patchLines, type PatchLines } from '#git';
import {
  DIFFMAP_LIMITS,
  DiffmapAttentionSchema,
  DiffmapExcerptSchema,
  clipText,
  type CommitDiff,
  type DiffFile,
  type Diffmap,
  type DiffmapAttention,
  type DiffmapExcerpt,
} from '#shared';

type Node = Diffmap['nodes'][number];

/**
 * How many of a node's excerpts (or questions) a model's walkthrough has checked at all: what a model sends beyond
 * this is dropped unread, so pathological output costs bounded work.
 */
const MAX_CANDIDATES_PER_NODE = DIFFMAP_LIMITS.maxExcerptsPerNode * 4;

/** One walkthrough's view of its diff: files by path, each patch parsed at most once. */
class DiffLines {
  private readonly byPath = new Map<string, DiffFile>();
  private readonly parsed = new Map<string, PatchLines>();

  constructor(diff: CommitDiff) {
    for (const f of diff.files) if (!this.byPath.has(f.path)) this.byPath.set(f.path, f);
  }

  /** The lines the diff shows of `path`, or null when it shows none (not in it, binary, too large). */
  of(path: string): PatchLines | null {
    const file = this.byPath.get(path);
    if (!file || file.binary || file.tooLarge || file.patch === '') return null;
    let lines = this.parsed.get(path);
    if (!lines) {
      lines = patchLines(file.patch);
      this.parsed.set(path, lines);
    }
    return lines;
  }
}

/**
 * An excerpt as stored, or null when the diff does not show every one of its lines. Line ranges from a model are
 * often wrong: one is kept only when its file is in the diff, has a patch (not binary, not too large) and that patch
 * shows each line of the range on its side. A range longer than `maxExcerptLines` is cut to its first lines.
 */
function verifiedExcerpt(excerpt: DiffmapExcerpt, lines: DiffLines): DiffmapExcerpt | null {
  if (excerpt.start > excerpt.end) return null;
  const shown = lines.of(excerpt.path);
  if (!shown) return null;
  const end = Math.min(excerpt.end, excerpt.start + DIFFMAP_LIMITS.maxExcerptLines - 1);
  const side = excerpt.side === 'new' ? shown.additions : shown.deletions;
  for (let n = excerpt.start; n <= end; n++) if (!side.has(n)) return null;
  const caption = excerpt.caption?.trim();
  return {
    path: excerpt.path,
    side: excerpt.side,
    start: excerpt.start,
    end,
    ...(caption ? { caption: clipText(caption, DIFFMAP_LIMITS.maxCaptionChars) } : {}),
  };
}

function attentionOf(attention: DiffmapAttention | null | undefined): DiffmapAttention | null {
  const note = attention?.note.trim() ?? '';
  return attention && note !== '' ? { kind: attention.kind, note: clipText(note, DIFFMAP_LIMITS.maxNoteChars) } : null;
}

function normalizeNode(node: Node, lines: DiffLines): Node {
  const excerpts: DiffmapExcerpt[] = [];
  for (const candidate of (node.excerpts ?? []).slice(0, MAX_CANDIDATES_PER_NODE)) {
    if (excerpts.length === DIFFMAP_LIMITS.maxExcerptsPerNode) break;
    const kept = verifiedExcerpt(candidate, lines);
    if (kept) excerpts.push(kept);
  }
  const questions = (node.questions ?? [])
    .slice(0, MAX_CANDIDATES_PER_NODE)
    .map((q) => q.trim())
    .filter((q) => q !== '')
    .slice(0, DIFFMAP_LIMITS.maxQuestionsPerNode)
    .map((q) => clipText(q, DIFFMAP_LIMITS.maxQuestionChars));
  return { ...node, attention: attentionOf(node.attention), excerpts, questions };
}

/**
 * The walkthrough as it is stored: every excerpt checked against the diff it describes (`diff`, the task's
 * `baseSha..headSha`), every list and text bounded by {@link DIFFMAP_LIMITS}, and the head it was written for.
 * Node order is the model's: it is the reading tour.
 */
export function normalizeDiffmap(diffmap: Diffmap, diff: CommitDiff, headSha: string | null): Diffmap {
  const lines = new DiffLines(diff);
  return {
    ...diffmap,
    nodes: diffmap.nodes.slice(0, DIFFMAP_LIMITS.maxNodes).map((node) => normalizeNode(node, lines)),
    headSha,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A model's walkthrough JSON with its tour fields made parseable one by one: a malformed `attention` reads as none, and
 * malformed excerpts or questions are left out, so one bad line range never fails the whole walkthrough. Nodes past
 * {@link DIFFMAP_LIMITS.maxNodes} and candidates past a bound are dropped unchecked (they would never be stored).
 * `headSha` is never the model's: it is removed here and set by `normalizeDiffmap`. Everything else is left for
 * `DiffmapSchema` to check as it is.
 */
export function dropMalformedTourFields(raw: unknown): unknown {
  if (!isRecord(raw)) return raw;
  const { headSha: _fromModel, ...rest } = raw;
  if (!Array.isArray(rest.nodes)) return rest;
  const nodes = rest.nodes.slice(0, DIFFMAP_LIMITS.maxNodes).map((node) => {
    if (!isRecord(node)) return node;
    const attention = node.attention === undefined ? undefined : DiffmapAttentionSchema.safeParse(node.attention);
    const candidates = (list: unknown): unknown[] => (Array.isArray(list) ? list.slice(0, MAX_CANDIDATES_PER_NODE) : []);
    return {
      ...node,
      attention: attention?.success ? attention.data : null,
      excerpts: candidates(node.excerpts).flatMap((e) => {
        const parsed = DiffmapExcerptSchema.safeParse(e);
        return parsed.success ? [parsed.data] : [];
      }),
      questions: candidates(node.questions).filter((q): q is string => typeof q === 'string'),
    };
  });
  return { ...rest, nodes };
}
