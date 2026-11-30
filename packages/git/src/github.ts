import { execBin } from './exec.ts';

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

  /** The PR's current head commit (`headRefOid`) and state, straight from GitHub. */
  async getPullRequestHead(cwd: string, prNumber: number): Promise<{ ok: boolean; headSha?: string; state?: string; error?: string }> {
    const res = await gh(['pr', 'view', String(prNumber), '--json', 'state,headRefOid,mergedAt'], { cwd });
    if (res.code !== 0) return { ok: false, error: res.stderr.trim() || res.stdout.trim() || 'gh pr view failed' };
    try {
      const data = JSON.parse(res.stdout) as { headRefOid?: unknown; state?: unknown };
      if (typeof data.headRefOid !== 'string' || !/^[0-9a-f]{40}$/i.test(data.headRefOid)) {
        return { ok: false, error: 'gh pr view returned no headRefOid' };
      }
      return { ok: true, headSha: data.headRefOid, state: typeof data.state === 'string' ? data.state : undefined };
    } catch {
      return { ok: false, error: 'gh pr view returned invalid JSON' };
    }
  }

  /**
   * Merge a PR. `matchHeadCommit` is REQUIRED: GitHub refuses the merge if the PR head moved past the
   * reviewed commit, so an unreviewed push can never ride along. No branch is deleted: gh would delete the local one
   * too, whatever it holds, and switch the checkout it runs in.
   */
  async mergePullRequest(
    cwd: string,
    prNumber: number,
    method: 'squash' | 'merge' | 'rebase',
    opts: { matchHeadCommit: string },
  ): Promise<{ ok: boolean; error?: string }> {
    if (!/^[0-9a-f]{40}$/i.test(opts.matchHeadCommit)) {
      return { ok: false, error: `Invalid head commit "${opts.matchHeadCommit}"` };
    }
    const res = await gh(
      ['pr', 'merge', String(prNumber), `--${method}`, '--match-head-commit', opts.matchHeadCommit],
      { cwd, timeoutMs: 60_000 },
    );
    return res.code === 0 ? { ok: true } : { ok: false, error: res.stderr.trim() || res.stdout.trim() };
  }
}
