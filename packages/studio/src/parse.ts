import { PIPELINE_LIMITS, assert } from '#shared';

/** Pure parsing and normalization of model output; no I/O, no state. */

export function extractJsonObject(raw: string): unknown {
  const trimmed = raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start >= 0 && end > start) {
    return JSON.parse(candidate.slice(start, end + 1));
  }
  return JSON.parse(candidate);
}

export function asRecord(value: unknown): Record<string, unknown> {
  assert(typeof value === 'object' && value !== null && !Array.isArray(value), 'MODEL_OUTPUT_INVALID', 'Model output must be a JSON object');
  return value as Record<string, unknown>;
}

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Lowercase kebab id; falls back to `${prefix}-${n}` when nothing usable remains. Deduped within `taken`. */
export function normalizeId(raw: unknown, prefix: string, index: number, taken: Set<string>): string {
  const base =
    String(typeof raw === 'string' ? raw : '')
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[-_]+|[-_]+$/g, '')
      .slice(0, 40) || `${prefix}-${index + 1}`;
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

export function formatTokens(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

export function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'initiative'
  );
}

export function bullets(items: readonly string[]): string {
  return items.map((i) => `- ${i}`).join('\n');
}

/** How many messages the newest `max` leave out. */
export function beyond(messages: readonly unknown[], max: number): number {
  return Math.max(0, messages.length - max);
}

export function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/**
 * The conversational reply a structured phase call returns in `chatReply`. It is what the Studio chat shows;
 * the structured fields fill the right rail. Empty, missing, or non-string falls back to the call's own summary.
 */
export function chatReplyOf(raw: Record<string, unknown>, fallback: string): string {
  const reply = typeof raw.chatReply === 'string' ? raw.chatReply.trim() : '';
  return (reply || fallback).slice(0, PIPELINE_LIMITS.maxLongText);
}
