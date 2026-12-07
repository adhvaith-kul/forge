import type { AgentRoleConfig, ModelFamily, ProviderKind, ProviderStatus } from '#shared';

export type RoleId = AgentRoleConfig['role'];
export type RoleAssignment = { provider: ProviderKind; model: string };

/** Every role a project assigns, in the order Settings lists them. */
export const ROLE_IDS: readonly RoleId[] = ['pm', 'architect', 'designer', 'orchestrator', 'worker', 'reviewer'];

/** Roles that check another role's work: they get the second family, so the check is cross-family. */
const CHECKING_ROLES: ReadonlySet<RoleId> = new Set<RoleId>(['architect', 'reviewer']);

/** A provider that runs a real model now: detected as available, and not the offline simulator. */
export function isRealProvider(p: ProviderStatus): boolean {
  return p.available && p.family !== 'fake' && p.id !== 'fake';
}

/** A multi-family gateway's model ids name the family that serves them: `<vendor>/<model>`. */
const GATEWAY_VENDOR_FAMILY: Readonly<Record<string, ModelFamily>> = { anthropic: 'claude', openai: 'openai', google: 'gemini' };
const GATEWAY_PROVIDERS: ReadonlySet<ProviderKind> = new Set<ProviderKind>(['pi-openrouter']);

/**
 * The family a provider's default model actually belongs to: for a gateway (OpenRouter) the family its default
 * model's vendor prefix names (`anthropic/…` → claude, `openai/…` → openai, `google/…` → gemini), else (another
 * vendor) the gateway's own family; for every other provider, its family.
 */
export function effectiveFamily(p: ProviderStatus): ModelFamily {
  if (!GATEWAY_PROVIDERS.has(p.id)) return p.family;
  const vendor = p.defaultModel.split('/')[0] ?? '';
  return GATEWAY_VENDOR_FAMILY[vendor] ?? p.family;
}

/**
 * The roles a new project starts with, by an explicit rule:
 *  1. Candidates are the real, available providers: subscription CLIs (`managed_cli`) before API-key providers
 *     (`owned`, which bill per token), each in the order the server lists them.
 *  2. The primary is the first candidate; the secondary is the first candidate of another model family, if any,
 *     families compared by {@link effectiveFamily} (OpenRouter serving `anthropic/…` is Claude, not another family).
 *  3. Architect and reviewer take the secondary (cross-family against product lead and worker); every other role,
 *     and every role when only one family is available, takes the primary. Each uses its provider's default model.
 * With no real provider it is `{}`: every role runs on the offline simulator, and the caller must say so.
 */
export function defaultRoles(providers: readonly ProviderStatus[]): Partial<Record<RoleId, RoleAssignment>> {
  const real = providers.filter(isRealProvider);
  const candidates = [...real.filter((p) => p.tier === 'managed_cli'), ...real.filter((p) => p.tier !== 'managed_cli')];
  const primary = candidates[0];
  if (!primary) return {};
  const secondary = candidates.find((p) => effectiveFamily(p) !== effectiveFamily(primary)) ?? primary;
  const out: Partial<Record<RoleId, RoleAssignment>> = {};
  for (const role of ROLE_IDS) {
    const p = CHECKING_ROLES.has(role) ? secondary : primary;
    out[role] = { provider: p.id, model: p.defaultModel };
  }
  return out;
}
