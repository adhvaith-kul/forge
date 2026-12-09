// App-wide settings for the single owner (Settings page): appearance, and the defaults copied into new groups and
// new projects. Every value is validated against explicit lists and ranges; every change is logged with its
// before/after values. Defaults are copied at creation only: existing groups and projects never change with them.
import { json, nowIso, tx, type Db } from '../db/index.ts';
import { DEFAULT_MAX_TOOL_ROUNDS, DEFAULT_RESPONSE_STYLE, MAX_TOOL_ROUNDS_RANGE, RESPONSE_STYLES, type Mode, type ResponseStyle } from './store.ts';
import { applyOrchPatch, DEFAULT_SETTINGS as ORCH_DEFAULTS, SettingsError, type OrchSettings } from '../orchestrator/settings.ts';
import { checkCtoChoice, CtoError, DEFAULT_CTO_EFFORT, DEFAULT_CTO_MODEL } from '../orchestrator/cto/memory.ts';

// ------------------------------------------------------------------------------------------------ appearance

export const PALETTES = ['tokyonight', 'kanagawa', 'catppuccin'] as const;
export const COLOR_MODES = ['system', 'light', 'dark'] as const;
/** Bundled interface fonts (monospace), by id. The web app maps each id to its @fontsource package. */
export const UI_FONTS = ['jetbrains-mono', 'ibm-plex-mono', 'iosevka', 'fira-code', 'geist-mono', 'commit-mono'] as const;
/** Bundled document fonts (serif). */
export const DOC_FONTS = ['ibm-plex-serif', 'source-serif-4', 'literata', 'newsreader'] as const;
export const TEXT_SIZES = [90, 100, 110, 120] as const;
export const LINE_SPACINGS = ['tight', 'normal', 'relaxed'] as const;
/** Grid: the strict character grid (the default); Compact and Comfortable loosen it. */
export const DENSITIES = ['compact', 'comfortable'] as const;
export const MOTIONS = ['system', 'reduce', 'full'] as const;
/** A font installed on the Mac, by family name: letters, digits, spaces, dots, hyphens and underscores only. */
export const INSTALLED_FONT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;

export type FontChoice<Id extends string> = { kind: 'bundled'; id: Id } | { kind: 'installed'; name: string };
export interface AppearanceSettings {
  palette: typeof PALETTES[number];
  mode: typeof COLOR_MODES[number];
  uiFont: FontChoice<typeof UI_FONTS[number]>;
  docFont: FontChoice<typeof DOC_FONTS[number]>;
  /** Percent of the default text sizes. */
  textSize: typeof TEXT_SIZES[number];
  lineSpacing: typeof LINE_SPACINGS[number];
  density: typeof DENSITIES[number];
  /** 'system' follows the OS "reduce motion" setting. */
  motion: typeof MOTIONS[number];
}
export const DEFAULT_APPEARANCE: AppearanceSettings = {
  palette: 'tokyonight', mode: 'system', uiFont: { kind: 'bundled', id: 'jetbrains-mono' }, docFont: { kind: 'bundled', id: 'ibm-plex-serif' },
  textSize: 100, lineSpacing: 'normal', density: 'compact', motion: 'system',
};

// ------------------------------------------------------------------------------------------------ defaults

export const TEMPLATES = ['product', 'critical', 'blank'] as const;
export const MODEL_PROVIDERS = ['chatgpt', 'claude-cli', 'openrouter', 'gemini'] as const;
export const PARTICIPANT_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export interface ModelChoice { model: string; effort: string | null }
export interface RoomRoleProviders {
  pm: typeof MODEL_PROVIDERS[number];
  techLead: typeof MODEL_PROVIDERS[number];
}
export const DEFAULT_ROOM_PROVIDERS: RoomRoleProviders = { pm: 'chatgpt', techLead: 'claude-cli' };
export interface DiscussionDefaults {
  /** The participant template a new group starts from. */
  template: typeof TEMPLATES[number];
  mode: Mode;
  autoLimit: number;
  settleCeiling: number;
  /** Tool-call rounds per reply for new groups (GPT and OpenRouter). */
  maxToolRounds: number;
  /** Preferred verbosity/structure for chat replies and living documents in new rooms. */
  responseStyle: ResponseStyle;
  /** Model (and effort) a new participant on each provider starts with. Missing: the owner chooses each time. */
  models: Partial<Record<typeof MODEL_PROVIDERS[number], ModelChoice>>;
  /** Which provider each default room role (PM, Tech Lead) uses when a new room is created. */
  roleProviders: RoomRoleProviders;
  /** Ordered provider fallback priority when an agent hits a usage/rate limit (empty = pause instead of switching). */
  fallbackPriority: (typeof MODEL_PROVIDERS)[number][];
}
export const DEFAULT_DISCUSSIONS: DiscussionDefaults = {
  template: 'product', mode: 'manual', autoLimit: 4, settleCeiling: 12, maxToolRounds: DEFAULT_MAX_TOOL_ROUNDS, responseStyle: DEFAULT_RESPONSE_STYLE, models: {},
  roleProviders: { ...DEFAULT_ROOM_PROVIDERS },
  fallbackPriority: [],
};

export interface WorkDefaults extends OrchSettings { ctoHarness: 'claude_code' | 'codex'; ctoModel: string; ctoEffort: string }
export const DEFAULT_WORK: WorkDefaults = { ...ORCH_DEFAULTS, ctoHarness: 'claude_code', ctoModel: DEFAULT_CTO_MODEL, ctoEffort: DEFAULT_CTO_EFFORT };

export interface AllSettings { appearance: AppearanceSettings; defaults: { discussions: DiscussionDefaults; work: WorkDefaults } }
export type SettingsKey = 'appearance' | 'defaults.discussions' | 'defaults.work';
export interface AppSettingsLogEntry { seq: number; key: SettingsKey; before: unknown; after: unknown; at: string }

export class AppSettingsError extends Error {
  readonly status: number;
  constructor(message: string, status = 400) { super(message); this.status = status; }
}

const MODEL_ID = /^[A-Za-z0-9._:/[\]-]{1,120}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
function onlyKeys(patch: Record<string, unknown>, known: string[], what: string) {
  for (const k of Object.keys(patch)) if (!known.includes(k)) throw new AppSettingsError(`Unknown ${what} setting "${k}".`);
}
function oneOf<T>(v: unknown, list: readonly T[], name: string): T {
  if (!list.includes(v as T)) throw new AppSettingsError(`${name} must be one of ${list.join(', ')}.`);
  return v as T;
}
function intIn(v: unknown, name: string, min: number, max: number): number {
  if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new AppSettingsError(`${name} must be a whole number from ${min} to ${max}.`);
  return v as number;
}
function font<Id extends string>(v: unknown, ids: readonly Id[], name: string): FontChoice<Id> {
  if (!isObj(v)) throw new AppSettingsError(`${name} must be { kind: "bundled", id } or { kind: "installed", name }.`);
  if (v.kind === 'bundled') { onlyKeys(v, ['kind', 'id'], name); return { kind: 'bundled', id: oneOf(v.id, ids, `${name}.id`) }; }
  if (v.kind === 'installed') {
    onlyKeys(v, ['kind', 'name'], name);
    const n = typeof v.name === 'string' ? v.name.trim() : '';
    if (!INSTALLED_FONT_NAME.test(n)) throw new AppSettingsError(`${name}.name must be a font family name (letters, digits, spaces, . - _; up to 64 characters).`);
    return { kind: 'installed', name: n };
  }
  throw new AppSettingsError(`${name}.kind must be "bundled" or "installed".`);
}

export function applyAppearancePatch(before: AppearanceSettings, patch: Record<string, unknown>): AppearanceSettings {
  onlyKeys(patch, Object.keys(DEFAULT_APPEARANCE), 'appearance');
  const a = { ...before };
  if (patch.palette !== undefined) a.palette = oneOf(patch.palette, PALETTES, 'palette');
  if (patch.mode !== undefined) a.mode = oneOf(patch.mode, COLOR_MODES, 'mode');
  if (patch.uiFont !== undefined) a.uiFont = font(patch.uiFont, UI_FONTS, 'uiFont');
  if (patch.docFont !== undefined) a.docFont = font(patch.docFont, DOC_FONTS, 'docFont');
  if (patch.textSize !== undefined) a.textSize = oneOf(patch.textSize, TEXT_SIZES, 'textSize');
  if (patch.lineSpacing !== undefined) a.lineSpacing = oneOf(patch.lineSpacing, LINE_SPACINGS, 'lineSpacing');
  if (patch.density !== undefined) a.density = oneOf(patch.density === 'grid' ? 'compact' : patch.density, DENSITIES, 'density');
  if (patch.motion !== undefined) a.motion = oneOf(patch.motion, MOTIONS, 'motion');
  return a;
}

export function applyDiscussionPatch(before: DiscussionDefaults, patch: Record<string, unknown>): DiscussionDefaults {
  onlyKeys(patch, Object.keys(DEFAULT_DISCUSSIONS), 'discussion default');
  const d: DiscussionDefaults = { ...before, models: { ...before.models }, roleProviders: { ...DEFAULT_ROOM_PROVIDERS, ...before.roleProviders } };
  if (patch.template !== undefined) d.template = oneOf(patch.template, TEMPLATES, 'template');
  if (patch.mode !== undefined) d.mode = oneOf(patch.mode, ['manual', 'auto', 'settle'] as const, 'mode');
  if (patch.autoLimit !== undefined) d.autoLimit = intIn(patch.autoLimit, 'autoLimit', 0, 50);
  if (patch.settleCeiling !== undefined) d.settleCeiling = intIn(patch.settleCeiling, 'settleCeiling', 1, 100);
  if (patch.maxToolRounds !== undefined) d.maxToolRounds = intIn(patch.maxToolRounds, 'maxToolRounds', MAX_TOOL_ROUNDS_RANGE[0], MAX_TOOL_ROUNDS_RANGE[1]);
  if (patch.responseStyle !== undefined) d.responseStyle = oneOf(patch.responseStyle, RESPONSE_STYLES, 'responseStyle');
  if (patch.models !== undefined) {
    if (!isObj(patch.models)) throw new AppSettingsError('models must be an object keyed by provider.');
    for (const [provider, choice] of Object.entries(patch.models)) {
      const p = oneOf(provider, MODEL_PROVIDERS, 'models provider');
      // null removes the default: the owner chooses the model each time.
      if (choice === null) { delete d.models[p]; continue; }
      if (!isObj(choice)) throw new AppSettingsError(`models.${p} must be { model, effort } or null.`);
      onlyKeys(choice, ['model', 'effort'], `models.${p}`);
      if (typeof choice.model !== 'string' || !MODEL_ID.test(choice.model)) throw new AppSettingsError(`models.${p}.model must be a model id.`);
      const effort = choice.effort === undefined || choice.effort === null ? null : oneOf(choice.effort, PARTICIPANT_EFFORTS, `models.${p}.effort`);
      d.models[p] = { model: choice.model, effort };
    }
  }
  if (patch.roleProviders !== undefined) {
    if (!isObj(patch.roleProviders)) throw new AppSettingsError('roleProviders must be an object.');
    onlyKeys(patch.roleProviders, ['pm', 'techLead'], 'roleProviders');
    if (patch.roleProviders.pm !== undefined) d.roleProviders.pm = oneOf(patch.roleProviders.pm, MODEL_PROVIDERS, 'roleProviders.pm');
    if (patch.roleProviders.techLead !== undefined) d.roleProviders.techLead = oneOf(patch.roleProviders.techLead, MODEL_PROVIDERS, 'roleProviders.techLead');
  }
  if (patch.fallbackPriority !== undefined) {
    if (!Array.isArray(patch.fallbackPriority)) throw new AppSettingsError('fallbackPriority must be a list of providers.');
    const seen = new Set<typeof MODEL_PROVIDERS[number]>();
    for (const raw of patch.fallbackPriority) {
      const p = oneOf(raw, MODEL_PROVIDERS, 'fallbackPriority entry');
      if (seen.has(p)) throw new AppSettingsError(`Duplicate provider "${p}" in fallbackPriority.`);
      seen.add(p);
    }
    d.fallbackPriority = [...seen];
  }
  return d;
}

export function applyWorkPatch(before: WorkDefaults, patch: Record<string, unknown>, ctx: { openrouterReady: boolean; geminiReady?: boolean }): WorkDefaults {
  const { ctoHarness, ctoModel, ctoEffort, ...orch } = patch;
  try {
    if (ctoHarness !== undefined && typeof ctoHarness !== 'string') throw new CtoError('ctoHarness must be a string.');
    if ((ctoModel !== undefined && typeof ctoModel !== 'string') || (ctoEffort !== undefined && typeof ctoEffort !== 'string')) throw new CtoError('ctoModel and ctoEffort must be strings.');
    const nextHarness = (ctoHarness as 'claude_code' | 'codex' | undefined) ?? before.ctoHarness ?? 'claude_code';
    checkCtoChoice({ harness: nextHarness, model: ctoModel as string | undefined, effort: ctoEffort as string | undefined });
    const { ctoHarness: _h, ctoModel: m, ctoEffort: e, ...beforeOrch } = before;
    const after = applyOrchPatch(beforeOrch, orch, ctx);
    return { ...after, ctoHarness: nextHarness, ctoModel: (ctoModel as string | undefined) ?? m, ctoEffort: (ctoEffort as string | undefined) ?? e };
  } catch (err) {
    if (err instanceof SettingsError || err instanceof CtoError) throw new AppSettingsError(err.message, err.status);
    throw err;
  }
}

// ------------------------------------------------------------------------------------------------ store

export class AppSettings {
  readonly db: Db;
  constructor(db: Db) { this.db = db; }

  private read<T extends object>(key: SettingsKey, d: T): T {
    const r = this.db.prepare('SELECT value FROM app_settings WHERE key=?').get(key) as { value: string } | undefined;
    // Stored values were validated on write; defaults fill fields added in later versions.
    return { ...d, ...(r ? json(r.value, {}) : {}) } as T;
  }
  private write(key: SettingsKey, before: unknown, after: unknown) {
    const now = nowIso();
    this.db.prepare('INSERT INTO app_settings (key, value, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at')
      .run(key, JSON.stringify(after), now);
    this.db.prepare('INSERT INTO app_settings_log (key, before, after, at) VALUES (?,?,?,?)').run(key, JSON.stringify(before), JSON.stringify(after), now);
  }

  appearance(): AppearanceSettings {
    const a = this.read('appearance', DEFAULT_APPEARANCE);
    // 'grid' (the retired strict density) is stored as Compact from now on.
    return (a.density as string) === 'grid' ? { ...a, density: 'compact' } : a;
  }
  discussions(): DiscussionDefaults {
    const d = this.read('defaults.discussions', DEFAULT_DISCUSSIONS);
    return {
      ...d,
      roleProviders: { ...DEFAULT_ROOM_PROVIDERS, ...(d.roleProviders ?? {}) },
      fallbackPriority: Array.isArray(d.fallbackPriority) ? d.fallbackPriority : [],
    };
  }
  work(): WorkDefaults { return this.read('defaults.work', DEFAULT_WORK); }
  all(): AllSettings { return { appearance: this.appearance(), defaults: { discussions: this.discussions(), work: this.work() } }; }

  updateAppearance(patch: unknown): AppearanceSettings {
    if (!isObj(patch)) throw new AppSettingsError('Send the settings to change as an object.');
    return tx(this.db, () => { const b = this.appearance(); const a = applyAppearancePatch(b, patch); this.write('appearance', b, a); return a; });
  }
  updateDiscussions(patch: unknown): DiscussionDefaults {
    if (!isObj(patch)) throw new AppSettingsError('Send the settings to change as an object.');
    return tx(this.db, () => { const b = this.discussions(); const a = applyDiscussionPatch(b, patch); this.write('defaults.discussions', b, a); return a; });
  }
  updateWork(patch: unknown, ctx: { openrouterReady: boolean; geminiReady?: boolean }): WorkDefaults {
    if (!isObj(patch)) throw new AppSettingsError('Send the settings to change as an object.');
    return tx(this.db, () => { const b = this.work(); const a = applyWorkPatch(b, patch, ctx); this.write('defaults.work', b, a); return a; });
  }

  log(limit = 200): AppSettingsLogEntry[] {
    return (this.db.prepare('SELECT * FROM app_settings_log ORDER BY seq DESC LIMIT ?').all(limit) as any[])
      .map(r => ({ seq: r.seq, key: r.key, before: json(r.before, null), after: json(r.after, null), at: r.at }));
  }
}
