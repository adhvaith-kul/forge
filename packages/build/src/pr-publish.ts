/**
 * The end of a successful run: the reviewed commit is pushed and a GitHub PR is opened (or the existing one updated),
 * and the founder's Inbox sign-off (or the blocker, when the reviewer asked for changes) is raised.
 * The task's final status is set by the orchestrator between the two.
 */
import type { Diffmap, InboxItem, Project, ReviewVerdict, Task } from '#shared';
import { pushBranch } from '#git';
import type { RunDeps } from './run-context.ts';
import type { RunLog } from './run-log.ts';

export interface PrState {
  prNumber: number | null;
  prUrl: string | null;
  ciStatus: Task['ciStatus'];
}

/**
 * Pushes the branch and opens (or updates) the real GitHub PR when a remote and `gh` auth exist; otherwise the PR
 * state the task already has is returned as it is. A run stopped meanwhile keeps what the push and the PR changed on
 * the task, so the next run pushes to that PR instead of opening another; then `checkpoint` throws.
 */
export async function publishPullRequest(
  deps: RunDeps,
  args: {
    project: Project;
    task: Task;
    /** The repo is a git repository with a GitHub remote, and the run has a branch, a worktree and a commit. */
    publishable: { branch: string; worktreePath: string; headSha: string } | null;
    diffmap: Diffmap;
    review: ReviewVerdict;
    runLog: RunLog;
    signal: AbortSignal;
    checkpoint: () => void;
  },
): Promise<PrState> {
  const { project, task, publishable, diffmap, review, runLog, signal, checkpoint } = args;
  const log = runLog.log.bind(runLog);
  let prNumber = task.prNumber;
  let prUrl = task.prUrl;
  let ciStatus = task.ciStatus;
  if (publishable) {
    const { branch, worktreePath, headSha } = publishable;
    const ghAuth = await deps.github.isAuthenticated();
    checkpoint();
    if (!ghAuth.available) {
      log(`GitHub CLI not authenticated; PR not opened (${ghAuth.reason ?? 'unknown'}). Merging will fail until it is.`, 'warn');
    } else {
      const pushed = await pushBranch(worktreePath, branch, headSha);
      if (pushed.ok && signal.aborted) {
        // Stopped while pushing: a PR it has is at the new commit now (its CI is not known); none is opened.
        if (prNumber) deps.store.updateTask(task.id, { ciStatus: 'pending' });
        checkpoint();
      }
      if (!pushed.ok) {
        log(`git push failed: ${pushed.error}`, 'warn');
      } else if (prNumber) {
        ciStatus = 'pending';
        runLog.write({ kind: 'pr', text: `Pushed to PR #${prNumber}`, data: { action: 'pushed', number: prNumber, url: prUrl } });
        log(`Pushed ${headSha?.slice(0, 7) ?? 'HEAD'} to existing PR #${prNumber}.`);
      } else {
        const prBody = [
          `## Summary`,
          diffmap.summary,
          '',
          `## Goals`,
          ...diffmap.goals.map((g) => `- ${g}`),
          '',
          `## Cross-Model Review (${review.reviewerFamily} · ${review.reviewerModel})`,
          `- **Verdict:** \`${review.verdict}\` · Intent ${review.intentScore}/5 · Simplicity ${review.simplicityScore}/5`,
          `- ${review.summary}`,
          '',
          `\`\`\`mermaid\n${diffmap.mermaidDiagram}\n\`\`\``,
        ].join('\n');
        const pr = await deps.github.createPullRequest({
          cwd: worktreePath,
          title: `${task.title}`,
          body: prBody,
          base: project.settings.defaultBranch,
          head: branch,
        });
        if (pr.ok && pr.number) {
          prNumber = pr.number;
          prUrl = pr.url ?? null;
          ciStatus = 'pending';
          // Kept also when the run was cancelled meanwhile: the next run pushes to this PR instead of opening another.
          if (signal.aborted) deps.store.updateTask(task.id, { prNumber, prUrl, ciStatus });
          runLog.write({ kind: 'pr', text: `Opened PR #${pr.number}`, data: { action: 'opened', number: pr.number, url: prUrl } });
          log(`Opened GitHub PR #${pr.number}: ${pr.url}`);
        } else {
          log(`gh pr create failed: ${pr.error ?? 'unknown error'}`, 'warn');
        }
      }
    }
    checkpoint();
  }
  return { prNumber, prUrl, ciStatus };
}

/**
 * Surfaces the Sacred Inbox sign-off, or the blocker when the reviewer requested changes, for the task as it was just
 * moved to `pr_open` / `blocked`.
 */
export function raiseSignoff(
  deps: RunDeps,
  args: { project: Project; task: Task; diffmap: Diffmap; review: ReviewVerdict; prNumber: number | null; prUrl: string | null; runLog: RunLog },
): InboxItem {
  const { project, task, diffmap, review, prNumber, prUrl, runLog } = args;
  const inboxItem = deps.store.createInboxItem({
    projectId: project.id,
    kind: review.verdict === 'request_changes' ? 'blocker' : 'signoff',
    title:
      review.verdict === 'request_changes'
        ? `Reviewer requested changes on "${task.title}"`
        : `Ready to merge: "${task.title}"${prNumber ? ` (PR #${prNumber})` : ''}`,
    body: [
      diffmap.summary,
      '',
      `**Cross-model review (${review.reviewerFamily}):** ${review.summary} (Intent ${review.intentScore}/5 · Simplicity ${review.simplicityScore}/5)`,
      ...review.findings.filter((f) => f.severity !== 'info').map((f) => `- **${f.severity}** (${f.category}): ${f.message}`),
      prUrl ? `\nPR: ${prUrl}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
    entityType: prNumber ? 'pr' : 'task',
    entityId: task.id,
    options:
      review.verdict === 'request_changes'
        ? [
            { id: 'rework', label: 'Send findings back to worker', consequence: 'Re-runs worker with reviewer findings', recommended: true },
            { id: 'override_merge', label: 'Override and merge anyway', consequence: 'Merges PR despite reviewer objections' },
          ]
        : [
            { id: 'merge', label: 'Approve & Merge', consequence: 'Merges the reviewed commit, cleans up worktree, and updates Codebase Map', recommended: true },
            { id: 'request_changes', label: 'Request changes', consequence: 'Re-runs the worker on the same branch with your note as feedback' },
          ],
    requestedBy: `agent:reviewer:${review.reviewerFamily}`,
  });
  runLog.write({
    kind: 'signoff',
    level: inboxItem.kind === 'blocker' ? 'warn' : 'info',
    text: inboxItem.title,
    data: { inboxId: inboxItem.id, itemKind: inboxItem.kind === 'blocker' ? 'blocker' : 'signoff' },
  });
  deps.hooks.onInboxUpdated?.(project.id);
  return inboxItem;
}
