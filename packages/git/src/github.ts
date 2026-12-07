import { z } from 'zod';
import { assert } from '#shared';
import { execBin, type ExecResult } from './exec.ts';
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
  /** The PR's head commit the checks are on; null when GitHub did not say. */
  headSha: string | null;
}

/** Everything a merge asks about a PR, from one answer: nothing can happen between two parts of it. */
export interface PullRequestSnapshot {
  /** Its id in GitHub's GraphQL API. */
  id: string;
  state: 'OPEN' | 'MERGED' | 'CLOSED';
  headSha: string;
  baseBranch: string;
  /** The commit its base branch is at now; null when that branch is gone. Not `baseRefOid`: that stays what it was when the PR was opened. */
  baseSha: string | null;
  /** In the merge queue of its base branch, which has one when `hasQueue`. */
  queued: boolean;
  hasQueue: boolean;
  autoMerge: boolean;
}

const SHA = /^[0-9a-f]{40}$/i;
/** `gh api` would ask the host that is configured first; PRs are only opened on this one (see `parseGitHubSlug`). */
const API = ['api', '--hostname', 'github.com'];
const PR_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){id state merged headRefOid baseRefName baseRef{target{oid}} isInMergeQueue isMergeQueueEnabled autoMergeRequest{enabledAt}}}}';
const ENQUEUE = 'mutation($id:ID!,$head:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$id,expectedHeadOid:$head}){mergeQueueEntry{id}}}';

const OidSchema = z.string().regex(SHA);
const PrAnswerSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        id: z.string().min(1),
        state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
        merged: z.boolean(),
        headRefOid: OidSchema,
        baseRefName: z.string().min(1),
        baseRef: z.object({ target: z.object({ oid: OidSchema }).nullable() }).nullable(),
        isInMergeQueue: z.boolean(),
        isMergeQueueEnabled: z.boolean(),
        autoMergeRequest: z.object({}).nullable(),
      }),
    }),
  }),
});
/** Check-run conclusions and commit-status states that fail a PR's checks. */
const FAILED_CHECKS: ReadonlySet<string> = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
/** Check-run conclusions and commit-status states that pass. Anything else (`STALE`, one GitHub adds later) is pending, as gh counts it. */
const PASSED_CHECKS: ReadonlySet<string> = new Set(['SUCCESS', 'NEUTRAL', 'SKIPPED']);
const PrStatusAnswerSchema = z.object({
  state: z.enum(['OPEN', 'MERGED', 'CLOSED']),
  mergeable: z.string().nullish(),
  headRefOid: OidSchema.nullish().catch(null),
  statusCheckRollup: z
    .array(z.object({ status: z.string().nullish(), conclusion: z.string().nullish(), state: z.string().nullish() }))
    .nullish()
    .transform((checks) => checks ?? []),
});
const RefusalSchema = z.object({ message: z.string().optional(), errors: z.array(z.object({ message: z.string() })).optional().catch(undefined) });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const failureOf = (res: ExecResult): string => res.stderr.trim() || res.stdout.trim() || 'gh could not be run, or not to its end';

/** What GitHub answered, as `gh api --include` prints it: status line, headers, an empty line, body. Null when it did not. */
function answerIn(stdout: string): { status: number; body: string } | null {
  const match = /^HTTP\/[\d.]+ (\d{3})\b[^\n]*\n(?:[^\r\n][^\n]*\n)*\r?\n([\s\S]*)$/.exec(stdout);
  return match && { status: Number(match[1]), body: match[2]! };
}

/**
 * Why GitHub refused what a failed `gh api --include` asked it to do, in its own words. Null when it did not answer
 * that it refuses (it was not reached, it answered with an error of its own, the command was ended): then it may have
 * been done.
 */
export function githubRefusal(stdout: string): string | null {
  const answer = answerIn(stdout);
  if (answer === null || answer.status >= 500) return null;
  const { message, errors } = RefusalSchema.safeParse(parseJson(answer.body)).data ?? {};
  if (answer.status >= 400) return message ?? `HTTP ${answer.status}`;
  return errors && errors.length > 0 ? errors.map((e) => e.message).join('; ') : null;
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

  /**
   * The PR's state, its head, and the combined state of the checks on that head: `failed` when any check failed (or
   * was cancelled or timed out), else `pending` while any has not finished or ended in anything but a pass (`STALE`, a
   * conclusion not known here), else `passed`; `none` without checks. Check runs report a `status` and a `conclusion`,
   * commit statuses a `state`. An answer that cannot be read is `UNKNOWN`.
   */
  async getPullRequestStatus(cwd: string, prNumber: number): Promise<PullRequestStatus> {
    const unknown: PullRequestStatus = { state: 'UNKNOWN', ciStatus: 'none', mergeable: 'UNKNOWN', headSha: null };
    const res = await gh(['pr', 'view', String(prNumber), '--json', 'state,mergeable,headRefOid,statusCheckRollup'], { cwd });
    if (res.code !== 0) return unknown;
    const answer = PrStatusAnswerSchema.safeParse(parseJson(res.stdout));
    if (!answer.success) return unknown;
    const { state, mergeable, headRefOid, statusCheckRollup: checks } = answer.data;
    const outcomes = checks.map((c) => {
      // A check run's `conclusion` is empty until it completes; a commit status has only a `state`.
      const result = (c.conclusion || c.state || '').toUpperCase();
      if (FAILED_CHECKS.has(result)) return 'failed';
      if (c.status !== undefined && c.status !== null && c.status.toUpperCase() !== 'COMPLETED') return 'pending';
      return PASSED_CHECKS.has(result) ? 'passed' : 'pending';
    });
    const ciStatus: PullRequestStatus['ciStatus'] =
      outcomes.length === 0 ? 'none' : outcomes.includes('failed') ? 'failed' : outcomes.includes('pending') ? 'pending' : 'passed';
    return { state, ciStatus, mergeable: mergeable ?? 'UNKNOWN', headSha: headRefOid?.toLowerCase() ?? null };
  }

  /** The PR as it is now. */
  async getPullRequest(cwd: string, prNumber: number): Promise<{ ok: true; pr: PullRequestSnapshot } | { ok: false; error: string }> {
    const res = await gh([...API, 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `number=${prNumber}`, '-f', `query=${PR_QUERY}`], { cwd });
    if (res.code !== 0) return { ok: false, error: failureOf(res) };
    const answer = PrAnswerSchema.safeParse(parseJson(res.stdout));
    const pr = answer.success ? answer.data.data.repository.pullRequest : null;
    if (pr === null || pr.merged !== (pr.state === 'MERGED')) return { ok: false, error: 'GitHub answered something else than was asked' };
    return {
      ok: true,
      pr: {
        id: pr.id,
        state: pr.state,
        headSha: pr.headRefOid,
        baseBranch: pr.baseRefName,
        baseSha: pr.baseRef?.target?.oid ?? null,
        queued: pr.isInMergeQueue,
        hasQueue: pr.isMergeQueueEnabled,
        autoMerge: pr.autoMergeRequest !== null,
      },
    };
  }

  /** Whether `commit` has `sha` in its history, on GitHub. */
  async containsCommit(cwd: string, commit: string, sha: string): Promise<{ ok: true; contained: boolean } | { ok: false; error: string }> {
    const res = await gh([...API, '--include', `repos/{owner}/{repo}/compare/${commit}...${sha}`, '--jq', '.status'], { cwd });
    const answer = answerIn(res.stdout);
    if (answer?.status === 404) return { ok: true, contained: false }; // it does not have one of the two
    if (answer?.status !== 200 || res.code !== 0) return { ok: false, error: failureOf(res) };
    return { ok: true, contained: ['behind', 'identical'].includes(answer.body.trim()) };
  }

  /**
   * The command that merges a PR now, exactly at `headSha`: GitHub refuses when its head is another one. Never
   * `gh pr merge`, which can turn on auto-merge: that merges whatever is pushed later. No branch is deleted: gh would
   * delete the local one too, whatever it holds, and switch the checkout it runs in.
   */
  mergeCommand(cwd: string, prNumber: number, headSha: string): GitCommand {
    assert(SHA.test(headSha), 'GIT_HEAD', `Invalid head commit "${headSha}"`);
    return { bin: 'gh', args: [...API, '--include', '--method', 'PUT', `repos/{owner}/{repo}/pulls/${prNumber}/merge`, '-f', `sha=${headSha}`, '-f', 'merge_method=squash'], cwd };
  }

  /** The command that puts a PR into the merge queue of its base branch, exactly at `headSha`. */
  enqueueCommand(cwd: string, id: string, headSha: string): GitCommand {
    assert(SHA.test(headSha), 'GIT_HEAD', `Invalid head commit "${headSha}"`);
    return { bin: 'gh', args: [...API, '--include', 'graphql', '-f', `id=${id}`, '-f', `head=${headSha}`, '-f', `query=${ENQUEUE}`], cwd };
  }
}
