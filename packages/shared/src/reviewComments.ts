import { z } from 'zod';

export const REVIEW_COMMENT_LIMITS = {
  maxPerTask: 200,
  maxBody: 4_000,
  maxLines: 20,
  maxExcerpt: 4_000,
  maxPath: 4_096,
  /** The note of a Request changes call. */
  maxNote: 4_000,
} as const;

export const ReviewCommentSideSchema = z.enum(['additions', 'deletions']);
export type ReviewCommentSide = z.infer<typeof ReviewCommentSideSchema>;

export const ReviewCommentStatusSchema = z.enum(['open', 'sent', 'resolved']);
export type ReviewCommentStatus = z.infer<typeof ReviewCommentStatusSchema>;

/**
 * A human's comment on lines of a task's diff. It belongs to the commit it was written on (`headSha`) and
 * never moves to another line; `excerpt` is the exact text of those lines in that commit's diff.
 */
export interface ReviewComment {
  id: string;
  projectId: string;
  taskId: string;
  headSha: string;
  file: string;
  side: ReviewCommentSide;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  body: string;
  authorId: string;
  status: ReviewCommentStatus;
  /** The run it was sent to the worker with. Null while open, and for a comment resolved without being sent. */
  sentRun: number | null;
  createdAt: string;
  updatedAt: string;
}

const Body = z.string().trim().min(1).max(REVIEW_COMMENT_LIMITS.maxBody);
const Line = z.number().int().positive();

export const ReviewCommentInputSchema = z
  .object({
    file: z.string().min(1).max(REVIEW_COMMENT_LIMITS.maxPath),
    side: ReviewCommentSideSchema,
    lineStart: Line,
    lineEnd: Line,
    body: Body,
  })
  .strict()
  .refine((c) => c.lineEnd >= c.lineStart, { message: 'lineEnd must not be before lineStart', path: ['lineEnd'] })
  .refine((c) => c.lineEnd - c.lineStart < REVIEW_COMMENT_LIMITS.maxLines, {
    message: `A comment can cover at most ${REVIEW_COMMENT_LIMITS.maxLines} lines`,
    path: ['lineEnd'],
  });
export type ReviewCommentInput = z.infer<typeof ReviewCommentInputSchema>;

export const ReviewCommentPatchSchema = z
  .object({ body: Body.optional(), status: z.enum(['open', 'resolved']).optional() })
  .strict()
  .refine((p) => p.body !== undefined || p.status !== undefined, { message: 'Provide body or status' });
export type ReviewCommentPatch = z.infer<typeof ReviewCommentPatchSchema>;

export const RequestChangesSchema = z.object({ note: z.string().max(REVIEW_COMMENT_LIMITS.maxNote).nullish() }).strict();

/** One comment as the worker reads it: `- <file>:<lines> (<side>) <excerpt first line>: <body>`. */
export function reviewCommentLine(c: Pick<ReviewComment, 'file' | 'side' | 'lineStart' | 'lineEnd' | 'excerpt' | 'body'>): string {
  const lines = c.lineStart === c.lineEnd ? `${c.lineStart}` : `${c.lineStart}-${c.lineEnd}`;
  const firstLine = c.excerpt.split(/\r?\n/, 1)[0] ?? '';
  return `- ${c.file}:${lines} (${c.side}) ${firstLine}: ${c.body}`;
}
