// Per-run repository tools. Offered only when the discussion has a connected repo:
// - repo_tree / repo_grep / repo_read for providers without native file tools (GPT). Claude CLI runs get its
//   native Read/Grep/Glob in --restricted mode inside the checkout instead (engine repoDir hook), so these are
//   skipped for participants whose provider is 'claude-cli'.
// - gh_list_issues / gh_list_prs / gh_get_issue for every provider, when the repo is on github.com and
//   `gh auth status` succeeded. GET only.
// Nothing here writes or executes anything in the repository. All output is stamped repo@sha and untrusted.
import { appToolName, callArgs, toolResult, untrusted, type AppTool, type ToolCtx } from '../core/tools.ts';
import { arg, join, label, quoted } from '../core/toolLabel.ts';

/** "lines 10–40" for a start/end line pair of arguments ('' when neither is given). */
export const lines = (start: unknown, end: unknown) => {
  const a = Number(start) || 0, b = Number(end) || 0;
  return a && b ? `lines ${a}–${b}` : a ? `from line ${a}` : b ? `lines 1–${b}` : '';
};
import type { ToolProvider } from '../core/engine.ts';
import type { Discussion, Participant, Run } from '../core/store.ts';
import type { ToolCall, ToolResult } from '../providers/types.ts';
import { repoGrep, repoRead, repoTree, RepoAccessError, stamp } from './access.ts';
import type { GitHub } from './gh.ts';
import type { Repo, Repos } from './repos.ts';

const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const S = (description: string) => ({ type: 'string', description });

/** Providers that read repositories with their own native, read-only tools. */
export const NATIVE_REPO_PROVIDERS = new Set(['claude-cli']);

export function repoToolsFor(deps: { repos: Repos; gh?: GitHub }, participant: Pick<Participant, 'provider'>, discussionId: string): AppTool[] {
  const repo = deps.repos.forDiscussion(discussionId);
  if (!repo) return [];
  const current = (ctx: ToolCtx): Repo => {
    const r = deps.repos.forDiscussion(ctx.discussionId);
    if (!r) throw new RepoAccessError('This discussion no longer has a connected repository.');
    return r;
  };
  const wrap = (fn: (r: Repo) => string | Promise<string>) => async (ctx: ToolCtx) => {
    const r = current(ctx);
    try {
      const body = await fn(r);
      return `[${stamp(r)}]\n${untrusted('repository', body)}`;
    } catch (e) {
      if (e instanceof RepoAccessError) return `[${stamp(r)}] Refused: ${e.message}`;
      throw e;
    }
  };
  const tools: AppTool[] = [];
  if (!NATIVE_REPO_PROVIDERS.has(participant.provider)) {
    tools.push(
      {
        spec: {
          name: 'repo_tree',
          description: `List files and directories of the connected repository "${repo.name}" (read-only, at the synced commit). Cite answers as repo@sha.`,
          parameters: obj({ path: S('Directory relative to the repository root (default: root)'), depth: { type: 'integer', minimum: 1, maximum: 6, description: 'Levels to show (default 2)' } }),
        },
        run: (a, ctx) => wrap(r => repoTree(r, a))(ctx),
        describe: a => label('list', { noun: 'files in', object: arg(a.path) || 'repository root', mono: !!arg(a.path) }),
      },
      {
        spec: {
          name: 'repo_grep',
          description: 'Search the connected repository for a fixed string (not a regex). Returns path:line: text, capped.',
          parameters: obj({
            pattern: S('Literal text to find'), path: S('Optional directory or file to limit the search'),
            max: { type: 'integer', minimum: 1, maximum: 200, description: 'Maximum matches (default 50)' },
            ignore_case: { type: 'boolean' },
          }, ['pattern']),
        },
        run: (a, ctx) => wrap(r => repoGrep(r, a))(ctx),
        describe: a => label('search', { object: arg(a.path) || 'repository', mono: !!arg(a.path), detail: join('for', quoted(a.pattern)) }),
      },
      {
        spec: {
          name: 'repo_read',
          description: 'Read a text file from the connected repository with line numbers (default lines 1–400; output capped, follow the paging hint).',
          parameters: obj({ path: S('File path relative to the repository root'), start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } }, ['path']),
        },
        run: (a, ctx) => wrap(r => repoRead(r, a))(ctx),
        describe: a => label('read', { object: arg(a.path), mono: true, detail: lines(a.start_line, a.end_line) }),
      },
    );
  }
  if (repo.githubRepo && deps.gh?.available()) {
    const gh = deps.gh;
    const ghWrap = (fn: (slug: string) => Promise<string>) => async (ctx: ToolCtx) => {
      const r = current(ctx);
      if (!r.githubRepo) return 'This repository is not on github.com.';
      return `[GitHub ${r.githubRepo}, live data]\n${untrusted('github', await fn(r.githubRepo))}`;
    };
    const state = { type: 'string', enum: ['open', 'closed', 'all'] };
    tools.push(
      {
        spec: { name: 'gh_list_issues', description: `List GitHub issues of ${repo.githubRepo} (read-only).`,
          parameters: obj({ state, limit: { type: 'integer', minimum: 1, maximum: 50 } }) },
        run: (a, ctx) => ghWrap(slug => gh.listIssues(slug, String(a.state ?? 'open'), Number(a.limit) || 20))(ctx),
        describe: a => label('list', { object: 'GitHub issues', detail: `· ${arg(a.state) || 'open'}` }),
      },
      {
        spec: { name: 'gh_list_prs', description: `List GitHub pull requests of ${repo.githubRepo} (read-only).`,
          parameters: obj({ state, limit: { type: 'integer', minimum: 1, maximum: 50 } }) },
        run: (a, ctx) => ghWrap(slug => gh.listPulls(slug, String(a.state ?? 'open'), Number(a.limit) || 20))(ctx),
        describe: a => label('list', { object: 'GitHub pull requests', detail: `· ${arg(a.state) || 'open'}` }),
      },
      {
        spec: { name: 'gh_get_issue', description: `Read one GitHub issue or pull request of ${repo.githubRepo} with its comments (read-only).`,
          parameters: obj({ number: { type: 'integer', minimum: 1 } }, ['number']) },
        run: (a, ctx) => ghWrap(slug => gh.getIssue(slug, Number(a.number)))(ctx),
        describe(a, ctx) {
          const n = Number(a.number);
          const slug = deps.repos.forDiscussion(ctx.discussionId)?.githubRepo;
          // github.com/<owner>/<repo>/issues/<n> also opens pull requests.
          return label('read', { noun: 'issue', object: Number.isInteger(n) && n > 0 ? `#${n}` : arg(a.number), mono: true,
            link: slug && Number.isInteger(n) && n > 0 ? { kind: 'url', href: `https://github.com/${slug}/issues/${n}` } : undefined });
        },
      },
    );
  }
  return tools;
}

/** Wrap a ToolProvider so each run also gets tools computed for that run (e.g. repository tools). */
export function withRunTools(base: ToolProvider,
  extra: (c: { run: Run; discussion: Discussion; participant: Participant; projectId: string; imageResults?: boolean }) => AppTool[]): ToolProvider {
  return {
    forRun(c) {
      const inner = base.forRun(c);
      const added = extra(c);
      if (!added.length) return inner;
      const ctx: ToolCtx = { projectId: c.projectId, groupId: c.discussion.groupId, discussionId: c.discussion.id, participantId: c.participant.id, runId: c.run.id, runKind: c.run.kind, imageResults: c.imageResults };
      const byName = new Map(added.map(t => [t.spec.name, t]));
      return {
        tools: [...(inner?.tools ?? []), ...added.map(t => t.spec)],
        execute: async (call: ToolCall): Promise<ToolResult> => {
          const t = byName.get(appToolName(call.name));
          if (!t) {
            if (inner) return inner.execute(call);
            return { callId: call.id, output: `Unknown tool ${call.name}`, isError: true };
          }
          try {
            const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments || '{}') : call.arguments ?? {};
            return toolResult(call.id, await t.run(args, ctx));
          } catch (e) {
            return { callId: call.id, output: `Error: ${(e as Error).message}`, isError: true };
          }
        },
        describe: (call, outcome) => {
          const t = byName.get(appToolName(call.name));
          return t ? t.describe(callArgs(call), ctx, outcome) : inner?.describe?.(call, outcome);
        },
      };
    },
  };
}
