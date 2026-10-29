// Mention, control-token and command parsing. Mentions inside code or quotes never route.
// Approach adapted from Parley's maskMentionSyntax (MIT, see NOTICE).

export interface Handle { id: string; handle: string }

/** Blank out fenced code, inline code and blockquote lines, preserving offsets. */
export function maskNonProse(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  let out = text.replace(/(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(\n\2[^\n]*(?=\n|$)|$)/g, blank);
  out = out.replace(/`[^`\n]*`/g, blank);
  out = out.replace(/(^|\n)[ \t]*>[^\n]*/g, blank);
  return out;
}

const MENTION_RE = /(^|[^\w@./])@([A-Za-z0-9_-]+)/g;

/** Participant ids mentioned in prose, in order of first appearance. `@all`/`@everyone` expands to all. */
export function findMentions(text: string, people: Handle[]): string[] {
  const masked = maskNonProse(text);
  const byHandle = new Map(people.map(p => [p.handle.toLowerCase(), p.id]));
  const out: string[] = [];
  for (const m of masked.matchAll(MENTION_RE)) {
    const h = m[2].toLowerCase();
    if (h === 'all' || h === 'everyone') {
      for (const p of people) if (!out.includes(p.id)) out.push(p.id);
      continue;
    }
    const id = byHandle.get(h);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Recipients of an owner message. If the message starts with @mentions, only that leading group is addressed
 * ("@GPT ask @Claude …" goes to GPT only); otherwise every mention counts ("thoughts, @Claude?").
 */
export function ownerRecipients(text: string, people: Handle[]): string[] {
  const lead = maskNonProse(text).match(/^\s*((?:@[A-Za-z0-9_-]+[\s,]*(?:(?:and|&)\s+)?)+)/i);
  if (lead) {
    const ids = findMentions(lead[1], people);
    if (ids.length) return ids;
  }
  return findMentions(text, people);
}

export interface ControlTokens { pass: boolean; settled: boolean; needsOwner: boolean; cleaned: string }

/** Detect and strip [pass], [settled], [needs-owner] tokens that appear in prose. */
export function parseControlTokens(text: string): ControlTokens {
  const masked = maskNonProse(text);
  const found = { pass: false, settled: false, needsOwner: false };
  const spans: [number, number][] = [];
  for (const m of masked.matchAll(/\[(pass|settled|needs-owner|needs_owner)\]/gi)) {
    const t = m[1].toLowerCase();
    if (t === 'pass') found.pass = true;
    else if (t === 'settled') found.settled = true;
    else found.needsOwner = true;
    spans.push([m.index!, m.index! + m[0].length]);
  }
  let cleaned = text;
  for (const [a, b] of spans.reverse()) cleaned = cleaned.slice(0, a) + cleaned.slice(b);
  cleaned = cleaned.replace(/[ \t]+\n/g, '\n').trim();
  // A reply that is only [pass] is a pass; [pass] mixed with content is ignored as a pass.
  return { ...found, pass: found.pass && cleaned.length === 0, cleaned };
}

export type OwnerCommand = { kind: 'wrap' } | { kind: 'stop' } | null;

/** Owner commands: `/wrap`, `/stop`, or a short standalone "wrap it up". */
export function parseOwnerCommand(text: string): OwnerCommand {
  const t = text.trim();
  if (/^\/wrap(\s|$)/i.test(t)) return { kind: 'wrap' };
  if (/^\/stop(\s|$)/i.test(t)) return { kind: 'stop' };
  if (t.length <= 40 && !t.includes('@') &&
    /^(ok(ay)?[,.]?\s+)?(please\s+)?(let'?s\s+)?(wrap|wrapping)\s+(it|this|things)\s+up[.!]*\s*(please)?[.!]*$/i.test(t)) {
    return { kind: 'wrap' };
  }
  return null;
}
