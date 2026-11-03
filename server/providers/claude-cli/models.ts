import type { Effort, ModelInfo } from '../types.ts';
import { CLI_EFFORTS } from './flags.ts';

export const FAMILY_ALIASES = ['opus', 'sonnet', 'haiku', 'fable'] as const;
export const CREDIT_NOTE = 'may bill usage credits';
/** Every Claude model takes image input (Anthropic's vision docs); the CLI's initialize rows don't say, so it is fixed here. */
export const CLAUDE_IMAGE_INPUT = true;

const ONE_M = /\[1m\]$/i;
const DATE_SUFFIX = /[-@]\d{8}$/;

/** Lowercase and drop a trailing date stamp (`-20261001` / `@20261001`), keeping a `[1m]` tag. */
export function normalizeModelId(id: string): string {
  let s = id.trim().toLowerCase();
  const oneM = ONE_M.test(s);
  if (oneM) s = s.replace(ONE_M, '');
  s = s.replace(DATE_SUFFIX, '');
  return oneM ? `${s}[1m]` : s;
}

export function modelFamily(id: string): string | undefined {
  const m = /(?:^|[-_.])(opus|sonnet|haiku|fable)(?:$|[-_.\[])/i.exec(id);
  return m?.[1].toLowerCase();
}

/** True for models that can bill usage credits without asking (Fable, 1M-context variants). */
export function isCreditModel(id: string): boolean {
  return ONE_M.test(id.trim()) || modelFamily(id) === 'fable' || /fable/i.test(id);
}

/** Synthetic/local markers the CLI uses for messages it generated itself. */
export function isIgnorableReportedModel(m: unknown): boolean {
  return typeof m !== 'string' || m === '' || m === '<synthetic>';
}

/**
 * Does `reported` satisfy `requested`? Exact match after date normalization, or via the catalog's
 * alias → resolved id map, or (for bare family aliases like `opus`) same family. `[1m]` must agree.
 */
export function modelMatches(requested: string, reported: string, resolved?: ReadonlyMap<string, string>): boolean {
  const r = normalizeModelId(requested);
  const p = normalizeModelId(reported);
  if (r === p) return true;
  const res = resolved?.get(requested) ?? resolved?.get(r);
  if (res && normalizeModelId(res) === p) return true;
  if ((FAMILY_ALIASES as readonly string[]).includes(r)) {
    return !ONE_M.test(p) && modelFamily(p) === r;
  }
  return false;
}

/** Map the CLI's initialize `models` rows (SDK ModelInfo shape) to our ModelInfo. */
export function mapCliModels(rows: unknown, includeCredit: boolean): { models: ModelInfo[]; aliases: Map<string, string> } {
  const out: ModelInfo[] = [];
  const aliases = new Map<string, string>();
  const seen = new Set<string>();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const value = typeof r.value === 'string' ? r.value : undefined;
    if (!value) continue;
    const resolvedModel = typeof r.resolvedModel === 'string' ? r.resolvedModel : undefined;
    if (resolvedModel) aliases.set(value, resolvedModel);
    const id = resolvedModel ?? value;
    if (seen.has(id)) continue;
    const credit = isCreditModel(id) || isCreditModel(value);
    if (credit && !includeCredit) continue;
    seen.add(id);
    const levels = Array.isArray(r.supportedEffortLevels)
      ? (r.supportedEffortLevels as unknown[]).filter((e): e is Effort => CLI_EFFORTS.includes(e as Effort))
      : undefined;
    const efforts = r.supportsEffort === false ? [] : levels;
    const notes: string[] = [];
    if (credit) notes.push(CREDIT_NOTE);
    if (typeof r.description === 'string' && r.description) notes.push(r.description);
    if (resolvedModel && resolvedModel !== value) notes.push(`alias: ${value}`);
    out.push({
      id,
      displayName: typeof r.displayName === 'string' && r.displayName ? r.displayName : id,
      ...(efforts ? { efforts } : {}),
      ...(notes.length ? { notes } : {}),
      imageInput: CLAUDE_IMAGE_INPUT,
    });
  }
  return { models: out, aliases };
}

/** Used only when the CLI cannot be asked. Efforts unknown until probed. */
export function staticModels(includeCredit: boolean): ModelInfo[] {
  const base: ModelInfo[] = [
    { id: 'opus', displayName: 'Opus (latest, CLI alias)' },
    { id: 'sonnet', displayName: 'Sonnet (latest, CLI alias)' },
    { id: 'haiku', displayName: 'Haiku (latest, CLI alias)' },
  ];
  if (includeCredit) base.push({ id: 'fable', displayName: 'Fable (CLI alias)', notes: [CREDIT_NOTE] });
  return base.map((m) => ({ ...m, imageInput: CLAUDE_IMAGE_INPUT }));
}
