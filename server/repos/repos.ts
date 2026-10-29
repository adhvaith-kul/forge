// Connected repositories: a private clone per repo under <dataDir>/repos/<id>, checked out detached at
// origin/<branch>. The app never pushes, never stores credentials (git's own credential helper / gh is used),
// and models only ever get read access (repo tools here, or Claude's native Read/Grep/Glob in --restricted mode).
import fs from 'node:fs';
import path from 'node:path';
import { newId, nowIso, type Db } from '../db/index.ts';
import { git, gitOk, redact } from './git.ts';

export type RepoStatus = 'cloning' | 'syncing' | 'ready' | 'failed';

export interface Repo {
  id: string; projectId: string; name: string; remoteUrl: string | null; originKind: 'remote' | 'local';
  clonePath: string; branch: string | null; syncedSha: string | null; syncedAt: string | null;
  status: RepoStatus; error: string | null; githubRepo: string | null; createdAt: string;
}

type Row = Record<string, any>;
const mapRepo = (r: Row): Repo => ({
  id: r.id, projectId: r.project_id, name: r.name, remoteUrl: r.remote_url, originKind: r.origin_kind ?? 'remote',
  clonePath: r.clone_path, branch: r.branch, syncedSha: r.synced_sha, syncedAt: r.synced_at, status: r.status,
  error: r.error, githubRepo: r.github_repo ?? null, createdAt: r.created_at,
});

export class RepoError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const CLONE_TIMEOUT = 10 * 60_000;
const FETCH_TIMEOUT = 5 * 60_000;

/** Transport allow-lists: https only for remotes, the local transport only for local paths. */
const transport = (kind: 'remote' | 'local') => kind === 'remote'
  ? ['-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always']
  : ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always'];

/** Accept https URLs (no embedded credentials), `github.com/o/r` and `git@github.com:o/r.git` (rewritten to https). */
export function normalizeRemote(input: string): string {
  let u = input.trim();
  const scp = u.match(/^git@github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/);
  if (scp) u = `https://github.com/${scp[1]}/${scp[2]}.git`;
  else if (/^github\.com\//i.test(u)) u = `https://${u}`;
  let url: URL;
  try { url = new URL(u); } catch { throw new RepoError(400, 'remoteUrl must be an https:// URL (or github.com/owner/repo)'); }
  if (url.protocol !== 'https:') throw new RepoError(400, 'Only https:// remotes are supported; use localPath for a repository on this Mac');
  if (url.username || url.password) throw new RepoError(400, 'Do not put credentials in the URL; git uses your existing credential helper (e.g. gh auth setup-git)');
  if (url.search || url.hash) throw new RepoError(400, 'remoteUrl must not contain a query or fragment');
  return url.toString();
}

export function githubSlug(remote: string | null | undefined): string | null {
  if (!remote) return null;
  const m = remote.trim().match(/^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  return m ? `${m[1]}/${m[2]}` : null;
}

export function validBranch(b: string): boolean {
  return /^[\w][\w./-]{0,199}$/.test(b) && !b.includes('..') && !b.endsWith('/') && !b.endsWith('.lock') && !b.includes('//');
}

export class Repos {
  readonly db: Db;
  readonly root: string;
  private busy = new Map<string, Promise<Repo>>();

  constructor(db: Db, dataDir: string) {
    this.db = db;
    this.root = path.join(dataDir, 'repos');
  }

  /** At startup: clones interrupted by a crash failed; interrupted syncs keep their last good checkout. */
  recover() {
    for (const r of (this.db.prepare(`SELECT * FROM repos WHERE status IN ('cloning', 'syncing')`).all() as Row[]).map(mapRepo)) {
      if (r.status === 'syncing' && r.syncedSha) {
        this.db.prepare(`UPDATE repos SET status='ready', error='Last sync was interrupted' WHERE id=?`).run(r.id);
      } else {
        this.db.prepare(`UPDATE repos SET status='failed', error='Clone was interrupted; remove and connect again' WHERE id=?`).run(r.id);
        try { this.removeDir(r.clonePath); } catch { /* leave it */ }
      }
    }
  }

  get(id: string): Repo | undefined {
    const r = this.db.prepare('SELECT * FROM repos WHERE id=?').get(id);
    return r ? mapRepo(r) : undefined;
  }
  list(projectId: string): Repo[] {
    return (this.db.prepare('SELECT * FROM repos WHERE project_id=? ORDER BY created_at').all(projectId) as Row[]).map(mapRepo);
  }

  /**
   * Register and clone a repository. Returns at once with status 'cloning'; `done` settles when the clone
   * finished (resolves with the repo either 'ready' or 'failed' — it never rejects).
   */
  connect(projectId: string, input: { remoteUrl?: string; localPath?: string; name?: string; branch?: string }): { repo: Repo; done: Promise<Repo> } {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new RepoError(404, 'project not found');
    if (!!input.remoteUrl === !!input.localPath) throw new RepoError(400, 'Give exactly one of remoteUrl or localPath');
    const branch = input.branch?.trim() || null;
    if (branch && !validBranch(branch)) throw new RepoError(400, 'Invalid branch name');

    let source: string, kind: 'remote' | 'local', slug: string | null = null;
    if (input.remoteUrl) {
      source = normalizeRemote(input.remoteUrl);
      kind = 'remote';
      slug = githubSlug(source);
    } else {
      const p = input.localPath!.trim();
      if (!path.isAbsolute(p)) throw new RepoError(400, 'localPath must be an absolute path');
      let real: string;
      try { real = fs.realpathSync(p); } catch { throw new RepoError(400, 'localPath does not exist'); }
      if (!fs.statSync(real).isDirectory()) throw new RepoError(400, 'localPath is not a directory');
      const rel = path.relative(fs.realpathSync(path.dirname(this.root)), real);
      if (!rel.startsWith('..') && !path.isAbsolute(rel)) throw new RepoError(400, 'localPath must not be inside the app data directory');
      source = real;
      kind = 'local';
    }
    const name = (input.name?.trim() || path.basename(source).replace(/\.git$/, '') || 'repo').slice(0, 100);
    const id = newId('repo_');
    const clonePath = path.join(this.root, id);
    this.db.prepare(`INSERT INTO repos (id, project_id, name, remote_url, clone_path, branch, status, origin_kind, github_repo, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'cloning', ?, ?, ?)`).run(id, projectId, name, source, clonePath, branch, kind, slug, nowIso());
    const done = this.lock(id, () => this.cloneNow(id, source, kind, branch));
    return { repo: this.get(id)!, done };
  }

  private async cloneNow(id: string, source: string, kind: 'remote' | 'local', branch: string | null): Promise<Repo> {
    const repo = this.get(id)!;
    try {
      fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
      if (kind === 'local') {
        // Read-only probes of the owner's working copy (no hooks; fsmonitor off) — it is never modified.
        await gitOk(['-C', source, 'rev-parse', '--git-dir'], { timeoutMs: 15_000 });
        const origin = await git(['-C', source, 'config', '--get', 'remote.origin.url'], { timeoutMs: 15_000 });
        const slug = githubSlug(origin.stdout.trim());
        if (slug) this.db.prepare('UPDATE repos SET github_repo=? WHERE id=?').run(slug, id);
      }
      const args = [...transport(kind), 'clone', '--no-hardlinks', '--no-checkout', '--no-recurse-submodules', '--origin', 'origin'];
      if (branch) args.push('--branch', branch);
      args.push('--', source, repo.clonePath);
      await gitOk(args, { timeoutMs: CLONE_TIMEOUT });
      let b = branch;
      if (!b) {
        const head = await git(['-C', repo.clonePath, 'symbolic-ref', '--short', 'HEAD'], { timeoutMs: 15_000 });
        b = head.stdout.trim();
        if (!b || !validBranch(b)) throw new Error('could not determine the default branch; pass a branch name');
        this.db.prepare('UPDATE repos SET branch=? WHERE id=?').run(b, id);
      }
      const sha = await this.checkout(repo.clonePath, b);
      this.db.prepare(`UPDATE repos SET status='ready', error=NULL, synced_sha=?, synced_at=? WHERE id=?`).run(sha, nowIso(), id);
    } catch (e) {
      this.db.prepare(`UPDATE repos SET status='failed', error=? WHERE id=?`).run(redact((e as Error).message).slice(0, 1000), id);
      this.removeDir(repo.clonePath);
    }
    return this.get(id)!;
  }

  /** Detached checkout of origin/<branch>; returns the commit SHA. */
  private async checkout(dir: string, branch: string): Promise<string> {
    const ref = `refs/remotes/origin/${branch}`;
    await gitOk(['-C', dir, 'checkout', '--quiet', '--force', '--detach', ref], { timeoutMs: FETCH_TIMEOUT });
    return (await gitOk(['-C', dir, 'rev-parse', '--verify', 'HEAD^{commit}'], { timeoutMs: 15_000 })).trim();
  }

  /** Fetch and move the detached checkout to the latest origin/<branch>. Never rejects. */
  sync(id: string): Promise<Repo> {
    const repo = this.get(id);
    if (!repo) throw new RepoError(404, 'repository not found');
    const running = this.busy.get(id);
    if (running) return running;
    if (!repo.syncedSha || !repo.branch || !fs.existsSync(repo.clonePath)) throw new RepoError(409, 'Repository was never cloned successfully; remove and connect it again');
    this.db.prepare(`UPDATE repos SET status='syncing' WHERE id=?`).run(id);
    return this.lock(id, async () => {
      try {
        const branch = repo.branch!;
        await gitOk([...transport(repo.originKind), '-C', repo.clonePath, 'fetch', '--quiet', '--prune', '--no-tags', '--no-recurse-submodules', 'origin',
          `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeoutMs: FETCH_TIMEOUT });
        const sha = await this.checkout(repo.clonePath, branch);
        this.db.prepare(`UPDATE repos SET status='ready', error=NULL, synced_sha=?, synced_at=? WHERE id=?`).run(sha, nowIso(), id);
      } catch (e) {
        // Keep the last good checkout usable; just record why the sync failed.
        this.db.prepare(`UPDATE repos SET status='ready', error=? WHERE id=?`).run(`Last sync failed: ${redact((e as Error).message)}`.slice(0, 1000), id);
      }
      return this.get(id)!;
    });
  }

  isBusy(id: string) { return this.busy.has(id); }

  private lock(id: string, fn: () => Promise<Repo>): Promise<Repo> {
    const p = fn().finally(() => this.busy.delete(id));
    this.busy.set(id, p);
    return p;
  }

  /** Remove the repository and its clone directory (only ever a direct child of <dataDir>/repos). */
  delete(id: string): boolean {
    const repo = this.get(id);
    if (!repo) return false;
    if (this.busy.has(id)) throw new RepoError(409, 'Repository is cloning or syncing; try again when it finishes');
    this.removeDir(repo.clonePath);
    this.db.prepare('DELETE FROM repos WHERE id=?').run(id);
    return true;
  }

  private removeDir(dir: string) {
    const abs = path.resolve(dir);
    const root = path.resolve(this.root);
    if (path.dirname(abs) !== root || !/^repo_[0-9a-z]+$/.test(path.basename(abs))) {
      throw new RepoError(500, `Refusing to delete ${abs}: not a clone directory under ${root}`);
    }
    fs.rmSync(abs, { recursive: true, force: true });
  }

  // ---------- discussion ↔ repo ----------

  setDiscussionRepo(discussionId: string, repoId: string | null) {
    const d = this.db.prepare('SELECT g.project_id FROM discussions d JOIN groups g ON g.id = d.group_id WHERE d.id=?').get(discussionId) as Row | undefined;
    if (!d) throw new RepoError(404, 'discussion not found');
    if (repoId) {
      const r = this.get(repoId);
      if (!r || r.projectId !== d.project_id) throw new RepoError(400, 'repository not found in this project');
    }
    this.db.prepare('UPDATE discussions SET repo_id=? WHERE id=?').run(repoId, discussionId);
  }

  discussionRepoId(discussionId: string): string | null {
    const r = this.db.prepare('SELECT repo_id FROM discussions WHERE id=?').get(discussionId) as Row | undefined;
    return r?.repo_id ?? null;
  }

  /** The repo a discussion's runs may read, if it has one with a usable checkout. */
  forDiscussion(discussionId: string): Repo | undefined {
    const id = this.discussionRepoId(discussionId);
    const r = id ? this.get(id) : undefined;
    return r && r.syncedSha && (r.status === 'ready' || r.status === 'syncing') && fs.existsSync(r.clonePath) ? r : undefined;
  }
}
