// Read-only GitHub issue/PR metadata through the owner's own `gh` login. GET requests only, never writes.
// Availability (`gh auth status`) is checked asynchronously and cached so per-run tool lists stay stable.
import { exec, toolEnv, type ExecResult } from './git.ts';

export type GhRunner = (args: string[]) => Promise<Pick<ExecResult, 'code' | 'stdout' | 'stderr'>>;

const defaultRunner: GhRunner = (args) => exec('gh', args, { timeoutMs: 30_000, maxStdout: 8 * 1024 * 1024, env: toolEnv() });

const SLUG = /^[\w.-]{1,100}\/[\w.-]{1,100}$/;
const BODY_CAP = 6000;
const COMMENT_CAP = 1500;

export class GitHub {
  private run: GhRunner;
  private status: boolean | undefined;
  private checkedAt = 0;
  constructor(run: GhRunner = defaultRunner) { this.run = run; }

  /** Cached result of the last `gh auth status` (undefined until checked). */
  available(): boolean { return this.status === true; }

  async refresh(force = false): Promise<boolean> {
    if (!force && this.status !== undefined && Date.now() - this.checkedAt < 10 * 60_000) return this.status;
    try {
      const r = await this.run(['auth', 'status', '--hostname', 'github.com']);
      this.status = r.code === 0;
    } catch {
      this.status = false;
    }
    this.checkedAt = Date.now();
    return this.status;
  }

  /** GET a REST path (built only from validated parts). */
  async get(pathAndQuery: string): Promise<any> {
    if (!/^repos\/[\w.-]+\/[\w.-]+\/[\w/]+(\?[\w=&]*)?$/.test(pathAndQuery)) throw new Error('invalid GitHub API path');
    const r = await this.run(['api', '--method', 'GET', '-H', 'Accept: application/vnd.github+json', pathAndQuery]);
    if (r.code !== 0) throw new Error(`gh api failed: ${(r.stderr || r.stdout).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
    return JSON.parse(r.stdout || 'null');
  }

  async listIssues(slug: string, state: string, limit: number): Promise<string> {
    checkSlug(slug);
    const items = (await this.get(`repos/${slug}/issues?state=${st(state)}&per_page=${lim(limit, 50)}`) as any[])
      .filter(i => !i.pull_request);
    if (!items.length) return `No ${st(state)} issues.`;
    return items.map(i => `#${i.number} [${i.state}] ${oneLine(i.title)} — @${i.user?.login ?? '?'}, ${i.comments ?? 0} comments, updated ${String(i.updated_at).slice(0, 10)}${labels(i)}`).join('\n');
  }

  async listPulls(slug: string, state: string, limit: number): Promise<string> {
    checkSlug(slug);
    const items = await this.get(`repos/${slug}/pulls?state=${st(state)}&per_page=${lim(limit, 50)}`) as any[];
    if (!items.length) return `No ${st(state)} pull requests.`;
    return items.map(p => `#${p.number} [${p.state}${p.draft ? ', draft' : ''}${p.merged_at ? ', merged' : ''}] ${oneLine(p.title)} — @${p.user?.login ?? '?'}, ${p.head?.ref ?? '?'} → ${p.base?.ref ?? '?'}, updated ${String(p.updated_at).slice(0, 10)}${labels(p)}`).join('\n');
  }

  async getIssue(slug: string, number: number): Promise<string> {
    checkSlug(slug);
    if (!Number.isInteger(number) || number < 1) throw new Error('number must be a positive integer');
    const i = await this.get(`repos/${slug}/issues/${number}`);
    const parts = [`#${i.number} ${i.pull_request ? 'Pull request' : 'Issue'} [${i.state}] ${oneLine(i.title)}`,
      `Author @${i.user?.login ?? '?'}, opened ${String(i.created_at).slice(0, 10)}, updated ${String(i.updated_at).slice(0, 10)}${labels(i)}`];
    if (i.pull_request) {
      const p = await this.get(`repos/${slug}/pulls/${number}`);
      parts.push(`Branch ${p.head?.ref ?? '?'} → ${p.base?.ref ?? '?'}; ${p.merged_at ? `merged ${String(p.merged_at).slice(0, 10)}` : p.draft ? 'draft' : 'not merged'}; ${p.changed_files ?? '?'} files, +${p.additions ?? '?'}/-${p.deletions ?? '?'}`);
    }
    parts.push('', cap(i.body ?? '(no description)', BODY_CAP));
    if (i.comments) {
      const comments = await this.get(`repos/${slug}/issues/${number}/comments?per_page=30`) as any[];
      parts.push('', `Comments (${comments.length}${i.comments > comments.length ? ` of ${i.comments}` : ''}):`);
      for (const c of comments) parts.push(`--- @${c.user?.login ?? '?'} ${String(c.created_at).slice(0, 10)}\n${cap(c.body ?? '', COMMENT_CAP)}`);
    }
    return parts.join('\n');
  }
}

function checkSlug(slug: string) { if (!SLUG.test(slug)) throw new Error('invalid repository'); }
const st = (s: string) => (s === 'closed' || s === 'all' ? s : 'open');
const lim = (n: number, max: number) => Math.max(1, Math.min(max, Math.floor(Number(n) || 20)));
const oneLine = (s: unknown) => String(s ?? '').replace(/\s+/g, ' ').slice(0, 200);
const labels = (i: any) => (Array.isArray(i.labels) && i.labels.length ? ` · labels: ${i.labels.map((l: any) => l.name).join(', ')}` : '');
const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…(truncated)` : s);
