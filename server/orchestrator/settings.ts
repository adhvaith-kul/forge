// Per-project orchestrator settings the owner controls (docs/ORCHESTRATOR.md §6): reviewers, merge policy, protected
// paths, check commands, worker limits and the sandbox's network allowance. Every change is validated and logged
// with its before/after values.
import { nowIso, json, tx, type Db } from '../db/index.ts';
import { DEFAULT_PROTECTED_GLOBS, type MergePolicy } from './mergePolicy.ts';
import { isCreditModel } from '../providers/claude-cli/models.ts';
import { DEFAULT_READABLE_PATHS, readablePathProblem } from './sandbox.ts';

export type ReviewerKind = 'gpt' | 'claude' | 'openrouter';
/** One selected reviewer. `gpt` runs on Codex (ChatGPT plan), `claude` on Claude Code, `openrouter` on the owner's OpenRouter key. */
export interface ReviewerSetting { kind: ReviewerKind; model: string; effort?: string }

export interface OrchSettings {
  /** Every selected reviewer must approve an output (§6.4). Empty = not configured: no worker starts. */
  reviewers: ReviewerSetting[];
  mergePolicy: MergePolicy;
  protectedGlobs: string[];
  /** Exact commands, run in the attempt's worktree under the OS sandbox before each review; workers may run exactly these. */
  checkCommands: string[];
  /** --max-turns for each worker turn (null = none). The CTO's per-spawn max_turns overrides it. */
  workerMaxTurns: number | null;
  /** Domains Claude Code workers' sandboxed commands may reach (Claude's sandbox proxy). Check commands never get network. */
  allowedDomains: string[];
  /**
   * Paths inside the owner's home that sandboxed commands (check commands, Claude workers' Bash) may read, e.g. a
   * toolchain's cache. Everything else in home is unreadable; credential stores and the app's data never are.
   */
  readablePaths: string[];
  /**
   * The UI/UX designer (Claude Code): the Design stage's preset participant and, by the explicit rule "the ticket's roadmap
   * item has a UI", a required reviewer of every output in Build (review rules, ./reviewRules.ts).
   */
  designer: { model: string; effort: string | null };
}

export const DEFAULT_SETTINGS: OrchSettings = {
  reviewers: [], mergePolicy: 'owner_approves_all', protectedGlobs: [...DEFAULT_PROTECTED_GLOBS], checkCommands: [], workerMaxTurns: null, allowedDomains: [],
  readablePaths: [...DEFAULT_READABLE_PATHS],
  designer: { model: 'claude-opus-5-5', effort: 'high' },
};

export interface SettingsLogEntry { seq: number; before: OrchSettings; after: OrchSettings; at: string }

export class SettingsError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

const MODEL_ID = /^[A-Za-z0-9._:/[\]-]{1,120}$/;
const EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
/** A command becomes the permission rule `Bash(<command>)`, so it may not contain parentheses or line breaks. */
const COMMAND = /^[^()\n\r\0]{1,300}$/;
const DOMAIN = /^(\*\.)?[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d{1,5})?$/;

export class OrchSettingsStore {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  get(projectId: string): OrchSettings {
    const r = this.db.prepare('SELECT settings FROM orch_settings WHERE project_id=?').get(projectId) as { settings: string } | undefined;
    return { ...DEFAULT_SETTINGS, ...(r ? json(r.settings, {}) : {}) };
  }

  log(projectId: string): SettingsLogEntry[] {
    return this.db.prepare('SELECT * FROM orch_settings_log WHERE project_id=? ORDER BY seq').all(projectId)
      .map((r: any) => ({ seq: r.seq, before: json(r.before, DEFAULT_SETTINGS), after: json(r.after, DEFAULT_SETTINGS), at: r.at }));
  }

  /** Validates and applies a partial update. `openrouterReady` says whether the owner's OpenRouter key is set. */
  update(projectId: string, patch: Record<string, unknown>, ctx: { openrouterReady: boolean; dataDir?: string }): OrchSettings {
    return tx(this.db, () => {
      const before = this.get(projectId);
      const after = applyOrchPatch(before, patch, ctx);
      const now = nowIso();
      this.db.prepare('INSERT INTO orch_settings (project_id, settings, updated_at) VALUES (?,?,?) ON CONFLICT(project_id) DO UPDATE SET settings=excluded.settings, updated_at=excluded.updated_at')
        .run(projectId, JSON.stringify(after), now);
      this.db.prepare('INSERT INTO orch_settings_log (project_id, before, after, at) VALUES (?,?,?,?)').run(projectId, JSON.stringify(before), JSON.stringify(after), now);
      return after;
    });
  }
}

/** Validates a partial update against `before` and returns the result (pure; throws SettingsError). */
export function applyOrchPatch(before: OrchSettings, patch: Record<string, unknown>, ctx: { openrouterReady: boolean; dataDir?: string }): OrchSettings {
  const known = ['reviewers', 'mergePolicy', 'protectedGlobs', 'checkCommands', 'workerMaxTurns', 'allowedDomains', 'readablePaths', 'designer'];
  for (const k of Object.keys(patch)) if (!known.includes(k)) throw new SettingsError(`Unknown setting "${k}".`);
  const after: OrchSettings = { ...before };
  if (patch.reviewers !== undefined) after.reviewers = validateReviewers(patch.reviewers, ctx);
  if (patch.mergePolicy !== undefined) {
    if (patch.mergePolicy !== 'owner_approves_all' && patch.mergePolicy !== 'cto_merges_eligible') throw new SettingsError('mergePolicy must be owner_approves_all or cto_merges_eligible.');
    after.mergePolicy = patch.mergePolicy;
  }
  if (patch.protectedGlobs !== undefined) after.protectedGlobs = stringList(patch.protectedGlobs, 'protectedGlobs', 200, s => s.length <= 300 && !s.includes('\n'));
  if (patch.checkCommands !== undefined) after.checkCommands = stringList(patch.checkCommands, 'checkCommands', 10, s => COMMAND.test(s));
  if (patch.workerMaxTurns !== undefined) {
    const n = patch.workerMaxTurns;
    if (n !== null && !(Number.isInteger(n) && (n as number) >= 1 && (n as number) <= 1000)) throw new SettingsError('workerMaxTurns must be an integer from 1 to 1000, or null.');
    after.workerMaxTurns = n as number | null;
  }
  if (patch.allowedDomains !== undefined) after.allowedDomains = stringList(patch.allowedDomains, 'allowedDomains', 50, s => DOMAIN.test(s));
  if (patch.readablePaths !== undefined) {
    after.readablePaths = stringList(patch.readablePaths, 'readablePaths', 50, s => s.length <= 300 && !s.includes('\n'));
    for (const p of after.readablePaths) { const why = readablePathProblem(p, ctx.dataDir); if (why) throw new SettingsError(`Readable path "${p}" ${why}.`); }
  }
  if (patch.designer !== undefined) {
    const d = patch.designer as Record<string, unknown> | null;
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new SettingsError('designer must be { model, effort }.');
    for (const k of Object.keys(d)) if (k !== 'model' && k !== 'effort') throw new SettingsError(`Unknown designer setting "${k}".`);
    if (typeof d.model !== 'string' || !MODEL_ID.test(d.model)) throw new SettingsError('The designer needs an explicit Claude model id.');
    if (isCreditModel(d.model)) throw new SettingsError(`Model ${d.model} may bill usage credits; it cannot be the designer.`);
    if (d.effort !== null && d.effort !== undefined && (typeof d.effort !== 'string' || !EFFORTS.includes(d.effort))) throw new SettingsError(`designer effort must be one of ${EFFORTS.join(', ')}, or null.`);
    after.designer = { model: d.model, effort: (d.effort as string | null | undefined) ?? null };
  }
  return after;
}

function stringList(v: unknown, name: string, max: number, ok: (s: string) => boolean): string[] {
  if (!Array.isArray(v) || v.length > max) throw new SettingsError(`${name} must be a list of at most ${max} entries.`);
  const out = v.map(x => (typeof x === 'string' ? x.trim() : ''));
  for (const s of out) if (!s || !ok(s)) throw new SettingsError(`Invalid entry in ${name}: "${s}".`);
  return [...new Set(out)];
}

function validateReviewers(v: unknown, ctx: { openrouterReady: boolean }): ReviewerSetting[] {
  if (!Array.isArray(v)) throw new SettingsError('reviewers must be a list.');
  const out: ReviewerSetting[] = [];
  for (const r of v as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') throw new SettingsError('Each reviewer is an object with kind and model.');
    const kind = r.kind;
    if (kind !== 'gpt' && kind !== 'claude' && kind !== 'openrouter') throw new SettingsError('Reviewer kind must be gpt, claude or openrouter.');
    if (out.some(x => x.kind === kind)) throw new SettingsError(`Only one ${kind} reviewer can be selected.`);
    if (typeof r.model !== 'string' || !MODEL_ID.test(r.model)) throw new SettingsError(`The ${kind} reviewer needs an explicit model id.`);
    if (kind === 'claude' && isCreditModel(r.model)) throw new SettingsError(`Model ${r.model} may bill usage credits; it cannot review.`);
    if (kind === 'openrouter' && !ctx.openrouterReady) throw new SettingsError('Add your OpenRouter key before selecting an OpenRouter reviewer.', 409);
    if (kind === 'openrouter' && !r.model.includes('/')) throw new SettingsError('OpenRouter model ids look like "provider/model".');
    if (r.effort !== undefined && (typeof r.effort !== 'string' || !EFFORTS.includes(r.effort))) throw new SettingsError(`effort must be one of ${EFFORTS.join(', ')}.`);
    if (kind === 'openrouter' && r.effort !== undefined) throw new SettingsError('OpenRouter reviewers take no effort setting.');
    out.push({ kind, model: r.model, ...(r.effort ? { effort: r.effort as string } : {}) });
  }
  return out;
}
