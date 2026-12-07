import type { Project, ProviderKind, ProviderStatus } from '#shared';
import type { RoleId } from '../defaultRoles.ts';
import { readinessOf } from './providerReadiness.ts';

/** The roles each view runs, so each banner names only the roles that view needs. */
export const STUDIO_ROLES: readonly RoleId[] = ['pm', 'architect', 'designer'];
export const BUILD_ROLES: readonly RoleId[] = ['worker', 'reviewer', 'orchestrator'];

const ROLE_LABEL: Record<RoleId, string> = {
  pm: 'Product Lead',
  architect: 'Architect',
  designer: 'Designer',
  orchestrator: 'Orchestrator',
  worker: 'Worker',
  reviewer: 'Reviewer',
};

/** One configured role whose provider cannot run now. */
export interface RoleIssue {
  role: RoleId;
  roleLabel: string;
  provider: ProviderKind;
  providerLabel: string;
  /** What is wrong, as the owner reads it. */
  status: string;
}

function statusText(provider: ProviderStatus | undefined): string {
  if (!provider) return 'Provider not found';
  switch (readinessOf(provider)) {
    case 'install':
      return 'CLI not installed';
    case 'signIn':
      return provider.tier === 'owned' ? 'API key missing' : 'Sign in required';
    case 'attention':
      return 'Needs attention';
    case 'ready':
      return 'Ready';
  }
}

/**
 * The roles among `roleIds` that the project assigns to a real provider that is not ready, in `roleIds` order. By
 * explicit rule: an unassigned role, or one on the offline simulator (`fake`), is never reported (Settings already says
 * a role runs on the simulator); a role whose provider is missing from the list is reported, but only once the list
 * has loaded (an empty list means "not loaded yet", not "everything is missing").
 */
export function unreadyRoleIssues(
  project: Pick<Project, 'settings'>,
  providers: readonly ProviderStatus[],
  roleIds: readonly RoleId[],
): RoleIssue[] {
  if (providers.length === 0) return [];
  const issues: RoleIssue[] = [];
  for (const role of roleIds) {
    const assigned = project.settings.roles?.[role];
    if (!assigned || assigned.provider === 'fake') continue;
    const provider = providers.find((p) => p.id === assigned.provider);
    if (provider && (provider.family === 'fake' || readinessOf(provider) === 'ready')) continue;
    issues.push({
      role,
      roleLabel: ROLE_LABEL[role],
      provider: assigned.provider,
      providerLabel: provider?.label ?? assigned.provider,
      status: statusText(provider),
    });
  }
  return issues;
}
