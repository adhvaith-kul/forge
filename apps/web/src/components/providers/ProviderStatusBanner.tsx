import { useState } from 'react';
import { TriangleAlert, X } from 'lucide-react';
import type { Project, ProviderStatus } from '#shared';
import type { RoleId } from '../defaultRoles.ts';
import { Button, Notice } from '../ui/index.ts';
import { describeIssueGroup, forgetResolved, groupRoleIssues, issueSignature, unreadyRoleIssues } from './roleIssues.ts';

export { BUILD_ROLES, STUDIO_ROLES, unreadyRoleIssues, type RoleIssue } from './roleIssues.ts';

/** Banners the owner closed this visit, by what they said: a different problem shows again. */
const closed = new Set<string>();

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
  const sig = issues.length === 0 ? null : issueSignature(project.id, issues);
  // A problem that went away is forgotten, so it shows again if it comes back.
  forgetResolved(closed, project.id, sig);
  if (sig === null || closed.has(sig)) return null;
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
          {groupRoleIssues(issues).map((g, n) => (
            <span key={`${g.provider}:${g.status}`}>
              {n > 0 && ' · '}
              {describeIssueGroup(g)}
            </span>
          ))}
        </span>
      </Notice>
    </div>
  );
}
