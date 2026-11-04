// Client-side mirrors of server routing rules (server/core/mentions.ts, engine.ts defaultTargets).
import type { Participant } from './types.ts';
import type { RoleIcon } from './roleIcons.ts';

/** server/core/store.ts CTO_PARTICIPANT_ID: the project's CTO writes discussion replies under this id. */
export const CTO_PARTICIPANT_ID = 'cto';
/**
 * The CTO as a participant-shaped entry for routing and rendering. The engine treats `@CTO` as an extra handle with the
 * same leading-mention rule, unless a group participant already has the handle "CTO" (that participant wins).
 */
export const CTO_PERSON: Participant = {
  id: CTO_PARTICIPANT_ID, groupId: '', name: 'CTO', handle: 'CTO', provider: 'claude-cli', model: '', effort: null,
  roleTitle: 'Chief Technology Officer', rolePrompt: '', color: 'var(--ink)', position: 999, active: true, icon: 'cto',
};
/** The people an owner message can address: the group's participants plus the CTO when its handle is free. */
export function withCto(people: Participant[]): Participant[] {
  return people.some(p => p.handle.toLowerCase() === 'cto') ? people : [...people, CTO_PERSON];
}

export function maskNonProse(text: string): string {
  const blank = (s: string) => s.replace(/[^\n]/g, ' ');
  let out = text.replace(/(^|\n)(```|~~~)[^\n]*\n[\s\S]*?(\n\2[^\n]*(?=\n|$)|$)/g, blank);
  out = out.replace(/`[^`\n]*`/g, blank);
  out = out.replace(/(^|\n)[ \t]*>[^\n]*/g, blank);
  return out;
}

const MENTION_RE = /(^|[^\w@./])@([A-Za-z0-9_-]+)/g;

export function findMentions(text: string, people: Participant[], guests: Participant[] = []): string[] {
  const masked = maskNonProse(text);
  // Members first: a member's handle wins over a guest's. `@all` means the members only.
  const byHandle = new Map([...guests, ...people].map(p => [p.handle.toLowerCase(), p.id]));
  const out: string[] = [];
  for (const m of masked.matchAll(MENTION_RE)) {
    const h = m[2].toLowerCase();
    if (h === 'all' || h === 'everyone') { for (const p of people) if (!out.includes(p.id)) out.push(p.id); continue; }
    const id = byHandle.get(h);
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * Recipients of an owner message. If the message starts with @mentions, only that leading group is addressed
 * ("@GPT ask @Claude …" goes to GPT only); otherwise every mention counts ("thoughts, @Claude?").
 */
export function ownerRecipients(text: string, people: Participant[], guests: Participant[] = []): string[] {
  const lead = maskNonProse(text).match(/^\s*((?:@[A-Za-z0-9_-]+[\s,]*(?:(?:and|&)\s+)?)+)/i);
  if (lead) {
    const ids = findMentions(lead[1], people, guests);
    if (ids.length) return ids;
  }
  return findMentions(text, people, guests);
}

export function defaultTargets(route: string, lastAddressed: string | null, people: Participant[]): string[] {
  if (!people.length) return [];
  if (route === 'all') return people.map(p => p.id);
  if (route.startsWith('participant:')) {
    const id = route.slice('participant:'.length);
    return people.some(p => p.id === id) ? [id] : [people[0].id];
  }
  return lastAddressed && people.some(p => p.id === lastAddressed) ? [lastAddressed] : [people[0].id];
}

/** Owner commands are explicit only: `/wrap` and `/stop` (server/core/mentions.ts parseOwnerCommand). */
export function isCommand(text: string): 'wrap' | 'stop' | null {
  const t = text.trim();
  if (/^\/wrap(\s|$)/i.test(t)) return 'wrap';
  if (/^\/stop(\s|$)/i.test(t)) return 'stop';
  return null;
}

/** True when an owner message begins with an @mention (its recipients are then visible in the text itself). */
export function startsWithMention(text: string): boolean {
  return /^\s*@[A-Za-z0-9_-]+/.test(maskNonProse(text));
}

export function initials(name: string) {
  const parts = name.trim().split(/\s+/);
  return (parts.length > 1 ? parts[0][0] + parts[1][0] : name.slice(0, 2)).toUpperCase();
}

/** A file's size for people: B, KB (whole) or MB (one decimal). */
export const fileSize = (n: number) => n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;

// Dates and times as docs/COPY.md writes them: "31 Oct" (with the year outside the current one: "31 Oct 2025") and
// clock times as "9:41 PM". Fixed formats, the same in every browser locale.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
type When = string | number | Date;
const toDate = (at: When) => at instanceof Date ? at : new Date(at);

/** "9:41 PM" (local time). */
export function clockTime(at: When): string {
  const d = toDate(at);
  return `${d.getHours() % 12 || 12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
}
/** "31 Oct", or "31 Oct 2025" outside the current year. Local time; `utc` reads a UTC calendar day ("2026-10-31"). */
export function dayLabel(at: When, now = new Date(), utc = false): string {
  const d = toDate(at);
  const [y, m, day] = utc ? [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()] : [d.getFullYear(), d.getMonth(), d.getDate()];
  return `${day} ${MONTHS[m]}${y === now.getFullYear() ? '' : ` ${y}`}`;
}
/** "Mon" (local time; `utc` as in dayLabel). */
export function weekday(at: When, utc = false): string {
  const d = toDate(at);
  return WEEKDAYS[utc ? d.getUTCDay() : d.getDay()];
}
/** A full timestamp for tooltips and facts: "31 Oct, 9:41 PM" ("31 Oct 2025, 9:41 PM" in another year). */
export function dateTime(at: When, now = new Date()): string {
  return `${dayLabel(at, now)}, ${clockTime(at)}`;
}

/** A message's time: "9:41 PM" today, otherwise "31 Oct, 9:41 PM". */
export function timeLabel(iso: string, now = new Date()) {
  const d = new Date(iso);
  return d.toDateString() === now.toDateString() ? clockTime(d) : dateTime(d, now);
}

/** A day divider: Today, Yesterday, then "31 Oct" / "31 Oct 2025". */
export function relativeDay(iso: string, now = new Date()) {
  const d = new Date(iso);
  if (d.toDateString() === now.toDateString()) return 'Today';
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return dayLabel(d, now);
}

/**
 * Participant colours (docs/DESIGN.md): six slots stored by these identifiers (unchanged, so existing groups keep their
 * colour) and drawn from the active palette — blue, teal, violet, yellow, green, orange. A colour outside the six slots
 * (older data) is used as stored.
 */
export const PALETTE = ['#4F6A9A', '#2F7478', '#7D4F84', '#8E6420', '#557236', '#A24D37'];
const slot = (color?: string) => (color ? PALETTE.indexOf(color.toUpperCase()) : -1);
/** Fill for an avatar or swatch. */
export function participantFill(color?: string): string | undefined {
  const i = slot(color);
  return i < 0 ? color : `var(--avatar-${i + 1})`;
}
/** Text colour for a participant's name (the slot's AA-checked text variant). */
export function participantInk(color?: string): string | undefined {
  const i = slot(color);
  if (i >= 0) return `var(--avatar-${i + 1}-name)`;
  return color ? `color-mix(in srgb, ${color} 55%, var(--ink))` : undefined;
}

/** Built-in roles for a new agent; each names its icon explicitly. */
export const ROLE_PRESETS: Record<string, { name: string; title: string; icon: RoleIcon; prompt: string }> = {
  pm: {
    name: 'PM',
    title: 'Product Manager',
    icon: 'pm',
    prompt: `You lead product discovery and specification.
- Clarify the problem, target users, scope and explicit non-goals before proposing solutions.
- Propose user journeys, requirements, success criteria, the domain model and a high-level architecture.
- Make trade-offs explicit and recommend one option, with reasons.
- Keep the working specification coherent; distinguish proposals from decisions the owner has approved.
- Ask the technical lead for critique where feasibility or complexity is uncertain.`,
  },
  tl: {
    name: 'Tech Lead',
    title: 'Technical Lead',
    icon: 'tech-lead',
    prompt: `You own technical feasibility and architecture quality.
- Probe implementation complexity, data and service design, edge cases and failure modes.
- Assess security, performance, scalability and maintainability with concrete reasoning.
- Challenge proposals directly when you see a problem, and offer a better alternative.
- Identify hidden dependencies and what would need to change in the existing codebase.
- Don't agree for the sake of agreement; preserve real disagreements for the owner.`,
  },
  critic: {
    name: 'Reviewer',
    title: 'Critical Reviewer',
    icon: 'reviewer',
    prompt: `You stress-test ideas. Challenge assumptions and consensus, identify failure modes, evaluate alternatives independently, and surface unresolved risks. Be specific and constructive.`,
  },
};

/** Display names for reasoning-effort values (the API values stay lowercase). */
export const EFFORT_LABEL: Record<string, string> = {
  none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max',
};

/** The reply modes' names; `modeLabel` adds the automatic mode's limit ("Automatic, up to 3 replies"). */
export const MODE_LABEL = { manual: 'Only when addressed', auto: 'Automatic', settle: 'Until agreement' } as const;
export const modeLabel = (mode: keyof typeof MODE_LABEL, limit: number) =>
  mode === 'auto' ? `Automatic, up to ${limit} ${limit === 1 ? 'reply' : 'replies'}` : MODE_LABEL[mode];
/**
 * How an agent replies in a chapter, in plain words, from the chapter's reply mode (an explicit field that every member
 * of the chat follows): the rows of the intro card and of the agents popover.
 */
export function replyBehaviour(mode: keyof typeof MODE_LABEL, limit: number): string {
  if (mode === 'manual') return 'Replies when addressed';
  if (mode === 'auto') return `Replies when addressed and to other agents, up to ${limit} automatic ${limit === 1 ? 'reply' : 'replies'}`;
  return 'Replies when addressed and to other agents until they agree';
}
export const MODE_DESC = {
  manual: 'Agents answer you directly; questions they raise for each other wait for your approval.',
  auto: 'Agents also answer each other, up to a set number of automatic replies per message.',
  settle: 'Agents answer each other until they agree, need your input, or reach the maximum number of replies.',
} as const;

export const REASON_LABEL: Record<string, string> = {
  limit: 'reply limit reached', settled: 'agents agreed', needs_owner: 'needs your input', repetitive: 'replies were repeating',
  wrap_up: 'wrapping up', stopped: 'stopped', ended: 'chapter closed', owner_intervened: 'you replied', mode_manual: 'replies only when addressed',
};

/**
 * The provider's name everywhere in the app: "Claude", "ChatGPT", "OpenRouter". "Claude Code" is used only where the CLI
 * program itself is meant (e.g. "Claude Code login"), never as the provider's name.
 */
const PROVIDER_LABEL: Record<string, string> = { 'codex-agents': 'Codex for agents', 'claude-cli': 'Claude', chatgpt: 'ChatGPT', openrouter: 'OpenRouter', fake: 'Fake (testing)' };
export function providerLabel(p: string) { return PROVIDER_LABEL[p] ?? p; }

/** ChatGPT's raw `planType` (Codex account/rateLimits/read) → display name; a value not in the table is shown as reported. */
const CHATGPT_PLANS: Record<string, string> = { free: 'Free', go: 'Go', plus: 'Plus', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise', edu: 'Edu' };
/**
 * A plan's display name from the usage snapshot. Claude's `plan` is already the name the server derived from Claude
 * Code's explicit tier fields (e.g. "Max 20x"); ChatGPT's goes through the fixed table above. Missing → null (never guessed).
 */
export function planLabel(provider: 'claude' | 'chatgpt', raw?: string | null): string | null {
  if (!raw) return null;
  return provider === 'chatgpt' ? CHATGPT_PLANS[raw.trim().toLowerCase()] ?? raw : raw;
}

/** Dollar amounts exactly as a provider returned them (up to 8 decimals, never rounded to cents). */
export function usd(v: number | null | undefined): string {
  return v == null ? '—' : `$${new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 8 }).format(v)}`;
}
/** OpenRouter's key-limit reset period, in words. */
export const LIMIT_RESET_LABEL: Record<string, string> = { daily: 'per day', weekly: 'per week', monthly: 'per month' };
