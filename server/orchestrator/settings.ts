// Per-project orchestrator settings the owner controls (docs/ORCHESTRATOR.md §6): reviewers, merge policy, protected
// paths, check commands, worker limits and the sandbox's network allowance. Every change is validated and logged
// with its before/after values.
import { nowIso, json, tx, type Db } from '../db/index.ts';
import { DEFAULT_PROTECTED_GLOBS, type MergePolicy } from './mergePolicy.ts';
import { isCreditModel } from '../providers/claude-cli/models.ts';
import { DEFAULT_READABLE_PATHS, readablePathProblem } from './sandbox.ts';

export type ReviewerKind = 'gpt' | 'claude' | 'openrouter' | 'gemini';
/** One selected reviewer. `gpt` runs on Codex (ChatGPT plan), `claude` on Claude Code, `openrouter` on OpenRouter, `gemini` on Gemini API. */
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
   * The UI/UX designer (defaults to Claude Code): the Design stage's preset participant and, by the explicit rule "the ticket's roadmap
   * item has a UI", a required reviewer of every output in Build (review rules, ./reviewRules.ts).
   */
  designer: { kind?: ReviewerKind; model: string; effort: string | null };
  /**
   * The specialists (docs/ORCHESTRATOR.md §3.7b). Each is enforced by the app: what it may write, when it runs, what it is
   * given and the typed report it must return. See ./specialists/.
   */
  specialists: Specialists;
}

export interface Specialists {
  /** QA / test engineer: writes acceptance tests (test files only) before the worker starts; the tests must fail on the base. */
  qa: { enabled: boolean; kind?: 'claude' | 'gpt'; model: string; effort: string | null; testGlobs: string[] };
  /**
   * Security reviewer: a required reviewer when the output changes a path matching securityGlobs (or the CTO asked).
   * `reviewer` null = the default: the selected GPT reviewer's model if GPT is selected, else Claude (the designer's model).
   */
  security: { enabled: boolean; reviewer: ReviewerSetting | null; securityGlobs: string[] };
  /** Technical writer: after merges, updates docs (docsGlobs only) as a docs ticket that is checked, reviewed and merged. */
  writer: { enabled: boolean; kind?: 'claude' | 'gpt'; model: string; effort: string | null; docsGlobs: string[] };
}

export const DEFAULT_TEST_GLOBS = ['test/**', 'tests/**', '**/*.test.*', '**/*.spec.*'];
export const DEFAULT_SECURITY_GLOBS = [
  '**/auth/**', '**/payments/**', '**/billing/**', '**/crypto/**', '**/security/**',
  'package.json', '**/package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'Cargo.toml', 'Cargo.lock', 'go.mod', 'go.sum',
  'requirements*.txt', 'pyproject.toml', 'poetry.lock', '**/.env*', '**/*.env', '.github/**', '.gitlab-ci.yml', '**/Dockerfile*',
  '**/docker-compose*.yml', '**/migrations/**',
];
export const DEFAULT_DOCS_GLOBS = ['README.md', 'docs/**', 'CHANGELOG.md'];

export const DEFAULT_SPECIALISTS: Specialists = {
  qa: { enabled: true, model: 'claude-sonnet-5-5', effort: 'medium', testGlobs: [...DEFAULT_TEST_GLOBS] },
  security: { enabled: true, reviewer: null, securityGlobs: [...DEFAULT_SECURITY_GLOBS] },
  writer: { enabled: false, model: 'claude-sonnet-5-5', effort: 'low', docsGlobs: [...DEFAULT_DOCS_GLOBS] },
};

export const DEFAULT_SETTINGS: OrchSettings = {
  reviewers: [], mergePolicy: 'owner_approves_all', protectedGlobs: [...DEFAULT_PROTECTED_GLOBS], checkCommands: [], workerMaxTurns: null, allowedDomains: [],
  readablePaths: [...DEFAULT_READABLE_PATHS],
  designer: { model: 'claude-opus-5-5', effort: 'high' },
  specialists: DEFAULT_SPECIALISTS,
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
    const stored = (r ? json(r.settings, {}) : {}) as Partial<OrchSettings>;
    const sp = (stored.specialists ?? {}) as Partial<Specialists>;
    return { ...DEFAULT_SETTINGS, ...stored, specialists: {
      qa: { ...DEFAULT_SPECIALISTS.qa, ...(sp.qa ?? {}) },
      security: { ...DEFAULT_SPECIALISTS.security, ...(sp.security ?? {}) },
      writer: { ...DEFAULT_SPECIALISTS.writer, ...(sp.writer ?? {}) },
    } };
  }

  log(projectId: string): SettingsLogEntry[] {
    return this.db.prepare('SELECT * FROM orch_settings_log WHERE project_id=? ORDER BY seq').all(projectId)
      .map((r: any) => ({ seq: r.seq, before: json(r.before, DEFAULT_SETTINGS), after: json(r.after, DEFAULT_SETTINGS), at: r.at }));
  }

  /** Validates and applies a partial update. `openrouterReady` / `geminiReady` say whether those keys are set. */
  update(projectId: string, patch: Record<string, unknown>, ctx: { openrouterReady: boolean; geminiReady?: boolean; dataDir?: string }): OrchSettings {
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
export function applyOrchPatch(before: OrchSettings, patch: Record<string, unknown>, ctx: { openrouterReady: boolean; geminiReady?: boolean; dataDir?: string }): OrchSettings {
  const known = ['reviewers', 'mergePolicy', 'protectedGlobs', 'checkCommands', 'workerMaxTurns', 'allowedDomains', 'readablePaths', 'designer', 'specialists'];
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
    if (!d || typeof d !== 'object' || Array.isArray(d)) throw new SettingsError('designer must be { kind?, model, effort }.');
    for (const k of Object.keys(d)) if (k !== 'kind' && k !== 'model' && k !== 'effort') throw new SettingsError(`Unknown designer setting "${k}".`);
    const kind = (d.kind ?? before.designer?.kind ?? 'claude') as ReviewerKind;
    if (kind !== 'gpt' && kind !== 'claude' && kind !== 'openrouter' && kind !== 'gemini') {
      throw new SettingsError('designer kind must be gpt, claude, openrouter or gemini.');
    }
    if (kind === 'openrouter' && !ctx.openrouterReady) throw new SettingsError('Add an OpenRouter API key in Providers before selecting an OpenRouter designer.', 409);
    if (kind === 'gemini' && !ctx.geminiReady) throw new SettingsError('Add a Gemini API key in Providers before selecting a Gemini designer.', 409);
    if (typeof d.model !== 'string' || !MODEL_ID.test(d.model)) throw new SettingsError('The designer needs an explicit model id.');
    if (kind === 'claude' && isCreditModel(d.model)) throw new SettingsError(`Model ${d.model} may bill usage credits; it cannot be the designer.`);
    if (d.effort !== null && d.effort !== undefined && (typeof d.effort !== 'string' || !EFFORTS.includes(d.effort))) throw new SettingsError(`designer effort must be one of ${EFFORTS.join(', ')}, or null.`);
    after.designer = { ...(kind !== 'claude' ? { kind } : {}), model: d.model, effort: (d.effort as string | null | undefined) ?? null };
  }
  if (patch.specialists !== undefined) after.specialists = applySpecialists(before.specialists ?? DEFAULT_SPECIALISTS, patch.specialists, ctx);
  return after;
}

const GLOB = (s: string) => s.length <= 300 && !/[\n(),]/.test(s) && !s.startsWith('/') && !s.split('/').includes('..');
const obj = (v: unknown, name: string): Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new SettingsError(`${name} must be an object.`);
  return v as Record<string, unknown>;
};
const onlyKeys = (o: Record<string, unknown>, keys: string[], name: string) => { for (const k of Object.keys(o)) if (!keys.includes(k)) throw new SettingsError(`Unknown ${name} setting "${k}".`); };
const bool = (v: unknown, name: string) => { if (typeof v !== 'boolean') throw new SettingsError(`${name} must be true or false.`); return v; };
function claudeModel(v: unknown, who: string): string {
  if (typeof v !== 'string' || !MODEL_ID.test(v)) throw new SettingsError(`The ${who} needs an explicit Claude model id.`);
  if (isCreditModel(v)) throw new SettingsError(`Model ${v} may bill usage credits; it cannot be the ${who}.`);
  return v;
}
function effortOrNull(v: unknown, who: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string' || !EFFORTS.includes(v)) throw new SettingsError(`${who} effort must be one of ${EFFORTS.join(', ')}, or null.`);
  return v;
}

/** Validates a partial update of the specialists (each section is merged into the current one). */
function applySpecialists(before: Specialists, patch: unknown, ctx: { openrouterReady: boolean; geminiReady?: boolean }): Specialists {
  const p = obj(patch, 'specialists');
  onlyKeys(p, ['qa', 'security', 'writer'], 'specialists');
  const out: Specialists = { qa: { ...before.qa }, security: { ...before.security }, writer: { ...before.writer } };
  if (p.qa !== undefined) {
    const q = obj(p.qa, 'specialists.qa'); onlyKeys(q, ['enabled', 'kind', 'model', 'effort', 'testGlobs'], 'QA');
    if (q.enabled !== undefined) out.qa.enabled = bool(q.enabled, 'QA enabled');
    if (q.kind !== undefined) {
      if (q.kind !== 'claude' && q.kind !== 'gpt') throw new SettingsError('QA kind must be claude or gpt.');
      if (q.kind === 'gpt') out.qa.kind = 'gpt'; else delete out.qa.kind;
    }
    const qaKind = out.qa.kind ?? 'claude';
    if (q.model !== undefined) {
      if (qaKind === 'claude') out.qa.model = claudeModel(q.model, 'QA engineer');
      else {
        if (typeof q.model !== 'string' || !MODEL_ID.test(q.model)) throw new SettingsError('QA engineer needs an explicit model id.');
        out.qa.model = q.model;
      }
    }
    if (q.effort !== undefined) out.qa.effort = effortOrNull(q.effort, 'QA');
    if (q.testGlobs !== undefined) out.qa.testGlobs = stringList(q.testGlobs, 'testGlobs', 50, GLOB);
    if (!out.qa.testGlobs.length) throw new SettingsError('QA needs at least one test path pattern.');
  }
  if (p.security !== undefined) {
    const q = obj(p.security, 'specialists.security'); onlyKeys(q, ['enabled', 'reviewer', 'securityGlobs'], 'security');
    if (q.enabled !== undefined) out.security.enabled = bool(q.enabled, 'Security enabled');
    if (q.reviewer !== undefined) out.security.reviewer = q.reviewer === null ? null : validateReviewers([q.reviewer], ctx)[0];
    if (q.securityGlobs !== undefined) out.security.securityGlobs = stringList(q.securityGlobs, 'securityGlobs', 200, GLOB);
  }
  if (p.writer !== undefined) {
    const q = obj(p.writer, 'specialists.writer'); onlyKeys(q, ['enabled', 'kind', 'model', 'effort', 'docsGlobs'], 'writer');
    if (q.enabled !== undefined) out.writer.enabled = bool(q.enabled, 'Writer enabled');
    if (q.kind !== undefined) {
      if (q.kind !== 'claude' && q.kind !== 'gpt') throw new SettingsError('Writer kind must be claude or gpt.');
      if (q.kind === 'gpt') out.writer.kind = 'gpt'; else delete out.writer.kind;
    }
    const writerKind = out.writer.kind ?? 'claude';
    if (q.model !== undefined) {
      if (writerKind === 'claude') out.writer.model = claudeModel(q.model, 'technical writer');
      else {
        if (typeof q.model !== 'string' || !MODEL_ID.test(q.model)) throw new SettingsError('Technical writer needs an explicit model id.');
        out.writer.model = q.model;
      }
    }
    if (q.effort !== undefined) out.writer.effort = effortOrNull(q.effort, 'Writer');
    if (q.docsGlobs !== undefined) out.writer.docsGlobs = stringList(q.docsGlobs, 'docsGlobs', 50, GLOB);
  }
  return out;
}

/** The security reviewer actually used: the owner's choice, else the selected GPT reviewer's model, else Claude (the designer's model). */
export function securityReviewer(s: OrchSettings): ReviewerSetting {
  const set = s.specialists.security.reviewer;
  if (set) return set;
  const gpt = s.reviewers.find(r => r.kind === 'gpt');
  if (gpt) return { kind: 'gpt', model: gpt.model, ...(gpt.effort ? { effort: gpt.effort } : {}) };
  return { kind: s.designer.kind ?? 'claude', model: s.designer.model, ...(s.designer.effort ? { effort: s.designer.effort } : {}) };
}

function stringList(v: unknown, name: string, max: number, ok: (s: string) => boolean): string[] {
  if (!Array.isArray(v) || v.length > max) throw new SettingsError(`${name} must be a list of at most ${max} entries.`);
  const out = v.map(x => (typeof x === 'string' ? x.trim() : ''));
  for (const s of out) if (!s || !ok(s)) throw new SettingsError(`Invalid entry in ${name}: "${s}".`);
  return [...new Set(out)];
}

function validateReviewers(v: unknown, ctx: { openrouterReady: boolean; geminiReady?: boolean }): ReviewerSetting[] {
  if (!Array.isArray(v)) throw new SettingsError('reviewers must be a list.');
  const out: ReviewerSetting[] = [];
  for (const r of v as Record<string, unknown>[]) {
    if (!r || typeof r !== 'object') throw new SettingsError('Each reviewer is an object with kind and model.');
    const kind = r.kind;
    if (kind !== 'gpt' && kind !== 'claude' && kind !== 'openrouter' && kind !== 'gemini') throw new SettingsError('Reviewer kind must be gpt, claude, openrouter or gemini.');
    if (out.some(x => x.kind === kind)) throw new SettingsError(`Only one ${kind} reviewer can be selected.`);
    if (typeof r.model !== 'string' || !MODEL_ID.test(r.model)) throw new SettingsError(`The ${kind} reviewer needs an explicit model id.`);
    if (kind === 'claude' && isCreditModel(r.model)) throw new SettingsError(`Model ${r.model} may bill usage credits; it cannot review.`);
    if (kind === 'openrouter' && !ctx.openrouterReady) throw new SettingsError('Add your OpenRouter key before selecting an OpenRouter reviewer.', 409);
    if (kind === 'gemini' && ctx.geminiReady === false) throw new SettingsError('Add your Gemini API key before selecting a Gemini reviewer.', 409);
    if (kind === 'openrouter' && !r.model.includes('/')) throw new SettingsError('OpenRouter model ids look like "provider/model".');
    if (r.effort !== undefined && (typeof r.effort !== 'string' || !EFFORTS.includes(r.effort))) throw new SettingsError(`effort must be one of ${EFFORTS.join(', ')}.`);
    if (kind === 'openrouter' && r.effort !== undefined) throw new SettingsError('OpenRouter reviewers take no effort setting.');
    out.push({ kind, model: r.model, ...(r.effort ? { effort: r.effort as string } : {}) });
  }
  return out;
}
