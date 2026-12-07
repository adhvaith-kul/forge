import { stripVTControlCharacters } from 'node:util';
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
/** Bounds on what CI logs and review threads are read (TigerStyle: nothing unbounded). */
export const GITHUB_CI_LIMITS = {
  /** Last lines kept of each failing run's log, by default and at most. */
  defaultTailLines: 200,
  maxTailLines: 1_000,
  /** Characters kept of all failing logs together. */
  maxLogChars: 120_000,
  /** Failing runs read, or rerun, by one call. */
  maxRuns: 5,
  /** Review threads read per page, and pages read at most (250 threads). */
  threadsPerPage: 50,
  maxThreadPages: 5,
  maxCommentsPerThread: 20,
  maxReplyChars: 8_000,
  /** Characters kept of what gh printed when it failed. */
  maxFailureChars: 2_000,
} as const;

/** A check's link to a GitHub Actions run, on github.com only: `…/actions/runs/<id>` (then `/job/<id>` or nothing). */
const ACTIONS_RUN_LINK = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/actions\/runs\/(\d{1,20})(?:[/?#]|$)/;
/** A GraphQL node id, as GitHub gives them (`PRRT_kwDO…`). */
const NODE_ID = /^[A-Za-z0-9_=-]{1,128}$/;
/** `gh pr checks` ends with 1 when a check failed and 8 while one is pending; the JSON it printed is the answer then too. */
const CHECKS_EXIT_CODES: ReadonlySet<number> = new Set([0, 1, 8]);

const PrChecksAnswerSchema = z.array(
  z.object({
    name: z.string(),
    state: z.string().nullish(),
    bucket: z.string().nullish(),
    link: z.string().nullish(),
  }),
);
const REVIEW_THREADS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$number){reviewThreads(first:${GITHUB_CI_LIMITS.threadsPerPage},after:$after){pageInfo{hasNextPage endCursor}nodes{id isResolved isOutdated path line comments(first:${GITHUB_CI_LIMITS.maxCommentsPerThread}){nodes{id body createdAt url author{login}}}}}}}}`;
const THREAD_OWNER_QUERY =
  'query($thread:ID!){node(id:$thread){... on PullRequestReviewThread{id pullRequest{number repository{nameWithOwner}}}}}';
const REPLY_MUTATION =
  'mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){comment{id url}}}';
const ReviewThreadsAnswerSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
          nodes: z.array(
            z.object({
              id: z.string().regex(NODE_ID),
              isResolved: z.boolean(),
              isOutdated: z.boolean(),
              path: z.string(),
              line: z.number().int().nullable(),
              comments: z.object({
                nodes: z.array(
                  z.object({
                    id: z.string().min(1),
                    body: z.string(),
                    createdAt: z.string(),
                    url: z.string(),
                    // A deleted account is `null` ("ghost").
                    author: z.object({ login: z.string() }).nullable(),
                  }),
                ),
              }),
            }),
          ),
        }),
      }),
    }),
  }),
});
const ThreadOwnerAnswerSchema = z.object({
  data: z.object({
    // Null when no node has the id; `{}` when the node is something else than a review thread.
    node: z
      .object({
        id: z.string().optional(),
        pullRequest: z.object({ number: z.number().int(), repository: z.object({ nameWithOwner: z.string() }) }).optional(),
      })
      .nullable(),
  }),
});
const ReplyAnswerSchema = z.object({
  data: z.object({ addPullRequestReviewThreadReply: z.object({ comment: z.object({ id: z.string().min(1), url: z.string() }) }) }),
});

export interface FailingCi {
  ok: true;
  /** The failing runs' logs, last lines of each, headed by the run; bounded by `GITHUB_CI_LIMITS.maxLogChars`. */
  logs: string;
  runIds: string[];
  /** The failing checks those runs are for, and failing checks that are no Actions run (their logs are not GitHub's to give). */
  checkNames: string[];
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  comments: Array<{ id: string; author: string | null; body: string; createdAt: string; url: string }>;
}

type Failure = { ok: false; error: string };

/** The last `lines` lines of `text`, without terminal sequences (colours, cursor moves, OSC links and titles). */
function tailOf(text: string, lines: number): string {
  const all = stripVTControlCharacters(text).replace(/\r\n?/g, '\n').trimEnd().split('\n');
  return (all.length > lines ? [`…[${all.length - lines} earlier lines left out]`, ...all.slice(-lines)] : all).join('\n');
}

const RefusalSchema = z.object({ message: z.string().optional(), errors: z.array(z.object({ message: z.string() })).optional().catch(undefined) });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** What gh printed when it failed, without terminal sequences, at most `GITHUB_CI_LIMITS.maxFailureChars`. */
function failureOf(res: ExecResult): string {
  const text = stripVTControlCharacters(res.stderr.trim() || res.stdout.trim()) || 'gh could not be run, or not to its end';
  return text.length <= GITHUB_CI_LIMITS.maxFailureChars ? text : `${text.slice(0, GITHUB_CI_LIMITS.maxFailureChars)}…[truncated]`;
}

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
function gh(args: string[], opts: { cwd?: string; timeoutMs?: number; maxBuffer?: number } = {}) {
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

  /**
   * The failing checks of a PR (only the one named `check` exactly, when given) and the GitHub Actions runs they are
   * on, read from `gh pr checks`. A run is only what a check links to on github.com, as a number.
   */
  /**
   * The failing checks of a PR and the Actions runs behind them (at most `GITHUB_CI_LIMITS.maxRuns`). With `repo`
   * (`owner/name`), a run of another repository (a third-party check linking its own Actions) is not one of them.
   */
  private async failingRuns(
    cwd: string,
    prNumber: number,
    check?: string,
    repo?: string | null,
  ): Promise<{ ok: true; runIds: string[]; checkNames: string[] } | Failure> {
    assert(Number.isSafeInteger(prNumber) && prNumber > 0, 'PR_NUMBER', `Invalid PR number ${prNumber}`);
    const res = await gh(['pr', 'checks', String(prNumber), '--json', 'name,state,bucket,link'], { cwd, timeoutMs: 30_000 });
    const answer = CHECKS_EXIT_CODES.has(res.code) ? PrChecksAnswerSchema.safeParse(parseJson(res.stdout)) : null;
    if (!answer?.success) return { ok: false, error: res.code === 0 ? 'gh answered something else than was asked' : failureOf(res) };
    const failing = answer.data.filter((c) => (c.bucket === 'fail' || c.bucket === 'cancel') && (check === undefined || c.name === check));
    const runIds: string[] = [];
    for (const c of failing) {
      const link = ACTIONS_RUN_LINK.exec(c.link ?? '');
      if (!link) continue;
      const [, owner, run] = link as unknown as [string, string, string];
      if (repo && owner.toLowerCase() !== repo.toLowerCase()) continue;
      if (!runIds.includes(run) && runIds.length < GITHUB_CI_LIMITS.maxRuns) runIds.push(run);
    }
    return { ok: true, runIds, checkNames: [...new Set(failing.map((c) => c.name))] };
  }

  /**
   * The logs of the failed jobs of a PR's failing GitHub Actions runs (`gh run view --log-failed`): the last
   * `tailLines` lines of each (default 200, at most 1000), all of them together at most `GITHUB_CI_LIMITS.maxLogChars`.
   */
  async getFailingCiLogs(
    cwd: string,
    prNumber: number,
    opts: { check?: string; tailLines?: number; repo?: string | null } = {},
  ): Promise<FailingCi | Failure> {
    const asked = opts.tailLines !== undefined && Number.isFinite(opts.tailLines) ? opts.tailLines : GITHUB_CI_LIMITS.defaultTailLines;
    const lines = Math.min(Math.max(Math.trunc(asked), 1), GITHUB_CI_LIMITS.maxTailLines);
    const failing = await this.failingRuns(cwd, prNumber, opts.check, opts.repo);
    if (!failing.ok) return failing;
    const parts: string[] = [];
    for (const runId of failing.runIds) {
      const res = await gh(['run', 'view', runId, '--log-failed'], { cwd, timeoutMs: 60_000, maxBuffer: 32 * 1024 * 1024 });
      parts.push(`=== Run ${runId} ===\n${res.code === 0 ? tailOf(res.stdout, lines) || '(no failed-job log)' : `Could not read its log: ${failureOf(res)}`}`);
    }
    let logs = parts.join('\n\n');
    if (logs.length > GITHUB_CI_LIMITS.maxLogChars) logs = `…[earlier output left out]\n${logs.slice(-GITHUB_CI_LIMITS.maxLogChars)}`;
    return { ok: true, logs, runIds: failing.runIds, checkNames: failing.checkNames };
  }

  /** Reruns the failed jobs of a PR's failing GitHub Actions runs (at most `GITHUB_CI_LIMITS.maxRuns`). */
  async rerunFailedCi(
    cwd: string,
    prNumber: number,
    opts: { check?: string; repo?: string | null } = {},
  ): Promise<{ ok: true; rerunIds: string[] } | Failure> {
    const failing = await this.failingRuns(cwd, prNumber, opts.check, opts.repo);
    if (!failing.ok) return failing;
    if (failing.runIds.length === 0) return { ok: false, error: `No failing GitHub Actions run on PR #${prNumber} to rerun` };
    const rerunIds: string[] = [];
    const errors: string[] = [];
    for (const runId of failing.runIds) {
      const res = await gh(['run', 'rerun', runId, '--failed'], { cwd, timeoutMs: 30_000 });
      if (res.code === 0) rerunIds.push(runId);
      else errors.push(`run ${runId}: ${failureOf(res)}`);
    }
    return rerunIds.length > 0 ? { ok: true, rerunIds } : { ok: false, error: errors.join('; ') };
  }

  /**
   * The review threads of a PR on github.com: unresolved ones only, unless `includeResolved`. Read a page of
   * `GITHUB_CI_LIMITS.threadsPerPage` at a time, at most `maxThreadPages` pages.
   */
  async listReviewThreads(cwd: string, prNumber: number, opts: { includeResolved?: boolean } = {}): Promise<{ ok: true; threads: ReviewThread[] } | Failure> {
    assert(Number.isSafeInteger(prNumber) && prNumber > 0, 'PR_NUMBER', `Invalid PR number ${prNumber}`);
    const threads: ReviewThread[] = [];
    let after: string | null = null;
    for (let page = 0; page < GITHUB_CI_LIMITS.maxThreadPages; page++) {
      const args = [...API, 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-F', `number=${prNumber}`];
      // `-f`: the cursor is sent as the string it is.
      if (after !== null) args.push('-f', `after=${after}`);
      const res = await gh([...args, '-f', `query=${REVIEW_THREADS_QUERY}`], { cwd, timeoutMs: 30_000 });
      if (res.code !== 0) return { ok: false, error: failureOf(res) };
      const answer = ReviewThreadsAnswerSchema.safeParse(parseJson(res.stdout));
      if (!answer.success) return { ok: false, error: 'GitHub answered something else than was asked' };
      const { nodes, pageInfo } = answer.data.data.repository.pullRequest.reviewThreads;
      for (const t of nodes) {
        if (opts.includeResolved !== true && t.isResolved) continue;
        threads.push({
          id: t.id,
          isResolved: t.isResolved,
          isOutdated: t.isOutdated,
          path: t.path,
          line: t.line,
          comments: t.comments.nodes.map((c) => ({ id: c.id, author: c.author?.login ?? null, body: c.body, createdAt: c.createdAt, url: c.url })),
        });
      }
      if (!pageInfo.hasNextPage || pageInfo.endCursor === null) break;
      after = pageInfo.endCursor;
    }
    return { ok: true, threads };
  }

  /**
   * The PR a review thread belongs to on github.com (its number and `owner/name`); null when no review thread has the
   * id. One lookup, however many threads the PR has.
   */
  async reviewThreadOwner(cwd: string, threadId: string): Promise<{ ok: true; owner: { prNumber: number; repo: string } | null } | Failure> {
    assert(NODE_ID.test(threadId), 'PR_THREAD_ID', 'Invalid review thread id');
    const res = await gh([...API, 'graphql', '-f', `thread=${threadId}`, '-f', `query=${THREAD_OWNER_QUERY}`], { cwd, timeoutMs: 30_000 });
    // GitHub answers an id that names nothing with an error and `node: null`: no thread, not a failure.
    const answer = ThreadOwnerAnswerSchema.safeParse(parseJson(res.stdout));
    if (answer.success && answer.data.data.node === null) return { ok: true, owner: null };
    if (res.code !== 0) return { ok: false, error: failureOf(res) };
    if (!answer.success) return { ok: false, error: 'GitHub answered something else than was asked' };
    const node = answer.data.data.node;
    if (!node?.pullRequest || node.id !== threadId) return { ok: true, owner: null };
    return { ok: true, owner: { prNumber: node.pullRequest.number, repo: node.pullRequest.repository.nameWithOwner } };
  }

  /** True when `threadId` is a review thread of PR `prNumber` of `repo` (`owner/name`, any case). */
  async reviewThreadBelongsToPr(cwd: string, threadId: string, prNumber: number, repo: string): Promise<{ ok: true; belongs: boolean } | Failure> {
    const res = await this.reviewThreadOwner(cwd, threadId);
    if (!res.ok) return res;
    return { ok: true, belongs: res.owner !== null && res.owner.prNumber === prNumber && res.owner.repo.toLowerCase() === repo.toLowerCase() };
  }

  /** Replies to a review thread on github.com. */
  async replyToReviewThread(cwd: string, threadId: string, body: string): Promise<{ ok: true; commentId: string; url: string } | Failure> {
    assert(NODE_ID.test(threadId), 'PR_THREAD_ID', 'Invalid review thread id');
    assert(body.trim().length > 0 && body.length <= GITHUB_CI_LIMITS.maxReplyChars, 'PR_REPLY_BODY', `A reply is 1 to ${GITHUB_CI_LIMITS.maxReplyChars} characters`);
    // `-f` sends the body as it is: `-F` would read a file for a body starting with `@`.
    const res = await gh([...API, 'graphql', '-f', `thread=${threadId}`, '-f', `body=${body}`, '-f', `query=${REPLY_MUTATION}`], { cwd, timeoutMs: 30_000 });
    if (res.code !== 0) return { ok: false, error: failureOf(res) };
    const answer = ReplyAnswerSchema.safeParse(parseJson(res.stdout));
    if (!answer.success) return { ok: false, error: 'GitHub answered something else than was asked' };
    const { id, url } = answer.data.data.addPullRequestReviewThreadReply.comment;
    return { ok: true, commentId: id, url };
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
