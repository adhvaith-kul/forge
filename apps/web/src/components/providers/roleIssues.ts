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

/** Roles that share a provider and a problem, read as one line. */
export interface RoleIssueGroup {
  roleLabels: string[];
  provider: ProviderKind;
  providerLabel: string;
  status: string;
}

/** Groups issues by (provider, status), in the order each group first appears. */
export function groupRoleIssues(issues: readonly RoleIssue[]): RoleIssueGroup[] {
  const groups: RoleIssueGroup[] = [];
  for (const i of issues) {
    const group = groups.find((g) => g.provider === i.provider && g.status === i.status);
    if (group) group.roleLabels.push(i.roleLabel);
    else groups.push({ roleLabels: [i.roleLabel], provider: i.provider, providerLabel: i.providerLabel, status: i.status });
  }
  return groups;
}

/** "Architect and Designer run on Claude Code: Sign in required" (one role: "runs"). */
export function describeIssueGroup(g: RoleIssueGroup): string {
  const names = g.roleLabels.length > 2 ? `${g.roleLabels.slice(0, -1).join(', ')} and ${g.roleLabels.at(-1)}` : g.roleLabels.join(' and ');
  return `${names} ${g.roleLabels.length === 1 ? 'runs' : 'run'} on ${g.providerLabel}: ${g.status}`;
}

/** What a closed banner remembers: this project's problem as it was. A different problem has a different signature. */
export function issueSignature(projectId: string, issues: readonly RoleIssue[]): string {
  return `${projectId}|${issues.map((i) => `${i.role}:${i.provider}:${i.status}`).join(',')}`;
}

/**
 * Forgets what the owner closed for `projectId` that is no longer the current problem (`current` is its signature, or
 * null when nothing is wrong), so the same problem coming back later is shown again.
 */
export function forgetResolved(closed: Set<string>, projectId: string, current: string | null): void {
  for (const sig of closed) if (sig.startsWith(`${projectId}|`) && sig !== current) closed.delete(sig);
}
