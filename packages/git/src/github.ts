import { assert } from '#shared';
import { execBin } from './exec.ts';
import type { GitCommand } from './repo.ts';

export interface PullRequestResult {
  ok: boolean;
  number?: number;
  url?: string;
  error?: string;
}

export interface PullRequestStatus {
  state: 'OPEN' | 'MERGED' | 'CLOSED' | 'UNKNOWN';
  ciStatus: 'none' | 'pending' | 'passed' | 'failed';
  mergeable: string;
}

/** gh is a trusted binary that needs GH_TOKEN / SSH credentials. */
function gh(args: string[], opts: { cwd?: string; timeoutMs?: number } = {}) {
  return execBin('gh', args, { ...opts, allowGitCredentials: true });
}

export class GitHubClient {
  async isAuthenticated(): Promise<{ available: boolean; reason?: string }> {
    const res = await gh(['auth', 'status']);
    if (res.code === 0) return { available: true };
    return { available: false, reason: res.stderr.trim() || 'gh CLI not installed or not signed in' };
  }

  async createPullRequest(input: {
    cwd: string;
    title: string;
    body: string;
    base: string;
    head: string;
    draft?: boolean;
  }): Promise<PullRequestResult> {
    const args = ['pr', 'create', '--title', input.title, '--body', input.body, '--base', input.base, '--head', input.head];
    if (input.draft) args.push('--draft');
    const res = await gh(args, { cwd: input.cwd, timeoutMs: 60_000 });
    if (res.code !== 0) {
      return { ok: false, error: res.stderr.trim() || res.stdout.trim() };
    }
    const url = res.stdout.trim().split('\n').pop()?.trim() ?? '';
    const m = /\/pull\/(\d+)/.exec(url);
    return { ok: true, url, number: m?.[1] ? Number(m[1]) : undefined };
  }

  async getPullRequestStatus(cwd: string, prNumber: number): Promise<PullRequestStatus> {
    const res = await gh(['pr', 'view', String(prNumber), '--json', 'state,mergeable,statusCheckRollup'], { cwd });
    if (res.code !== 0) {
      return { state: 'UNKNOWN', ciStatus: 'none', mergeable: 'UNKNOWN' };
    }
    try {
      const data = JSON.parse(res.stdout) as {
        state?: string;
        mergeable?: string;
        statusCheckRollup?: Array<{ conclusion?: string; status?: string }>;
      };
      const checks = data.statusCheckRollup ?? [];
      let ciStatus: PullRequestStatus['ciStatus'] = 'none';
      if (checks.length > 0) {
        if (checks.some((c) => c.conclusion === 'FAILURE' || c.conclusion === 'ERROR' || c.conclusion === 'TIMED_OUT')) {
          ciStatus = 'failed';
        } else if (checks.some((c) => c.status !== 'COMPLETED')) {
          ciStatus = 'pending';
        } else {
          ciStatus = 'passed';
        }
      }
      const state = (data.state === 'OPEN' || data.state === 'MERGED' || data.state === 'CLOSED')
        ? data.state
        : 'UNKNOWN';
      return { state, ciStatus, mergeable: data.mergeable ?? 'UNKNOWN' };
    } catch {
      return { state: 'UNKNOWN', ciStatus: 'none', mergeable: 'UNKNOWN' };
    }
  }

  /** The PR's current head commit (`headRefOid`), base branch and state, straight from GitHub. */
  async getPullRequestHead(cwd: string, prNumber: number): Promise<{ ok: boolean; headSha?: string; baseBranch?: string; state?: string; error?: string }> {
    const res = await gh(['pr', 'view', String(prNumber), '--json', 'state,headRefOid,baseRefName,mergedAt'], { cwd });
    if (res.code !== 0) return { ok: false, error: res.stderr.trim() || res.stdout.trim() || 'gh pr view failed' };
    try {
      const data = JSON.parse(res.stdout) as { headRefOid?: unknown; baseRefName?: unknown; state?: unknown };
      if (typeof data.headRefOid !== 'string' || !/^[0-9a-f]{40}$/i.test(data.headRefOid)) {
        return { ok: false, error: 'gh pr view returned no headRefOid' };
      }
      const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
      return { ok: true, headSha: data.headRefOid, baseBranch: text(data.baseRefName), state: text(data.state) };
    } catch {
      return { ok: false, error: 'gh pr view returned invalid JSON' };
    }
  }

  /** Whether GitHub is going to merge an open PR by itself; null when it does not tell. */
  async getPendingMerge(cwd: string, prNumber: number): Promise<'queued' | 'auto' | 'none' | null> {
    const query =
      'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){isInMergeQueue autoMergeRequest{enabledAt}}}}';
    const res = await gh(['api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `number=${prNumber}`, '-f', `query=${query}`], { cwd });
    if (res.code !== 0) return null;
    try {
      const pr = (JSON.parse(res.stdout) as { data?: { repository?: { pullRequest?: { isInMergeQueue?: unknown; autoMergeRequest?: unknown } | null } | null } }).data?.repository?.pullRequest;
      if (!pr || typeof pr.isInMergeQueue !== 'boolean' || typeof pr.autoMergeRequest !== 'object') return null;
      return pr.isInMergeQueue ? 'queued' : pr.autoMergeRequest !== null ? 'auto' : 'none';
    } catch {
      return null;
    }
  }

  /**
   * The command that merges a PR. `matchHeadCommit` is REQUIRED: GitHub refuses the merge if the PR head moved past the
   * reviewed commit, so an unreviewed push can never ride along. No branch is deleted: gh would delete the local one
   * too, whatever it holds, and switch the checkout it runs in.
   */
  mergeCommand(cwd: string, prNumber: number, method: 'squash' | 'merge' | 'rebase', opts: { matchHeadCommit: string }): GitCommand {
    assert(/^[0-9a-f]{40}$/i.test(opts.matchHeadCommit), 'GIT_HEAD', `Invalid head commit "${opts.matchHeadCommit}"`);
    return { bin: 'gh', args: ['pr', 'merge', String(prNumber), `--${method}`, '--match-head-commit', opts.matchHeadCommit], cwd };
  }
}
