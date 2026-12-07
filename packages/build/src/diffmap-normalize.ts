import { excerptOf } from '#git';
import {
  DIFFMAP_LIMITS,
  DiffmapAttentionSchema,
  DiffmapExcerptSchema,
  clipText,
  type CommitDiff,
  type Diffmap,
  type DiffmapAttention,
  type DiffmapExcerpt,
} from '#shared';

type Node = Diffmap['nodes'][number];

/**
 * An excerpt as stored, or null when the diff does not show every one of its lines. Line ranges from a model are
 * often wrong: one is kept only when its file is in the diff, has a patch (not binary, not too large) and that patch
 * shows each line of the range on its side. A range longer than `maxExcerptLines` is cut to its first lines.
 */
function verifiedExcerpt(excerpt: DiffmapExcerpt, diff: CommitDiff): DiffmapExcerpt | null {
  if (excerpt.start > excerpt.end) return null;
  const file = diff.files.find((f) => f.path === excerpt.path);
  if (!file || file.binary || file.tooLarge || file.patch === '') return null;
  const end = Math.min(excerpt.end, excerpt.start + DIFFMAP_LIMITS.maxExcerptLines - 1);
  const side = excerpt.side === 'new' ? 'additions' : 'deletions';
  if (excerptOf(file.patch, side, excerpt.start, end) === null) return null;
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

function normalizeNode(node: Node, diff: CommitDiff): Node {
  const excerpts: DiffmapExcerpt[] = [];
  for (const candidate of node.excerpts ?? []) {
    if (excerpts.length === DIFFMAP_LIMITS.maxExcerptsPerNode) break;
    const kept = verifiedExcerpt(candidate, diff);
    if (kept) excerpts.push(kept);
  }
  const questions = (node.questions ?? [])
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
  return {
    ...diffmap,
    nodes: diffmap.nodes.slice(0, DIFFMAP_LIMITS.maxNodes).map((node) => normalizeNode(node, diff)),
    headSha,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A model's walkthrough JSON with its tour fields made parseable one by one: a malformed `attention` reads as none, and
 * malformed excerpts or questions are left out, so one bad line range never fails the whole walkthrough. Everything
 * else is left for `DiffmapSchema` to check as it is.
 */
export function dropMalformedTourFields(raw: unknown): unknown {
  if (!isRecord(raw) || !Array.isArray(raw.nodes)) return raw;
  const nodes = raw.nodes.map((node) => {
    if (!isRecord(node)) return node;
    const attention = node.attention === undefined ? undefined : DiffmapAttentionSchema.safeParse(node.attention);
    return {
      ...node,
      attention: attention?.success ? attention.data : null,
      excerpts: Array.isArray(node.excerpts) ? node.excerpts.filter((e) => DiffmapExcerptSchema.safeParse(e).success) : [],
      questions: Array.isArray(node.questions) ? node.questions.filter((q): q is string => typeof q === 'string') : [],
    };
  });
  return { ...raw, nodes };
}
