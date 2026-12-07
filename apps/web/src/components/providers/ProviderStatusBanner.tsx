import { useState } from 'react';
import { TriangleAlert, X } from 'lucide-react';
import type { Project, ProviderStatus } from '#shared';
import type { RoleId } from '../defaultRoles.ts';
import { Button, Notice } from '../ui/index.ts';
import { type RoleIssue, unreadyRoleIssues } from './roleIssues.ts';

export { BUILD_ROLES, STUDIO_ROLES, unreadyRoleIssues, type RoleIssue } from './roleIssues.ts';

/** Banners the owner closed this visit, by what they said: a different problem shows again. */
const closed = new Set<string>();

function signature(projectId: string, issues: readonly RoleIssue[]): string {
  return `${projectId}|${issues.map((i) => `${i.role}:${i.provider}:${i.status}`).join(',')}`;
}

/**
 * A quiet one-line notice above a view when a role it needs is assigned to a provider that is not ready, with a way to
 * Settings. Closing it hides it for the rest of the visit, until what is wrong changes.
 */
export function ProviderStatusBanner({
  project,
  providers,
  roleIds,
  onOpenSettings,
}: {
  project: Project;
  providers: ProviderStatus[];
  roleIds: readonly RoleId[];
  onOpenSettings: () => void;
}) {
  const [, rerender] = useState(0);
  const issues = unreadyRoleIssues(project, providers, roleIds);
  if (issues.length === 0) return null;
  const sig = signature(project.id, issues);
  if (closed.has(sig)) return null;
  return (
    <div className="shrink-0 border-b border-[var(--line)] px-3 py-2">
      <Notice
        tone="draft"
        role="status"
        action={
          <div className="-my-1 flex shrink-0 items-center gap-1">
            <Button variant="ghost" size="sm" className="h-6" onClick={onOpenSettings}>
              Open Settings
            </Button>
            <Button
              variant="ghost"
              size="icon-sm"
              className="h-6 w-6"
              aria-label="Dismiss"
              onClick={() => {
                closed.add(sig);
                rerender((n) => n + 1);
              }}
            >
              <X />
            </Button>
          </div>
        }
      >
        <TriangleAlert className="mt-px" />
        <span>
          {issues.map((i, n) => (
            <span key={i.role}>
              {n > 0 && ' · '}
              <span className="font-medium">{i.roleLabel}</span> runs on {i.providerLabel}: {i.status}
            </span>
          ))}
        </span>
      </Notice>
    </div>
  );
}
