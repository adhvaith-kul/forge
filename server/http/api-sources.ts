// Routes for uploaded sources and connected repositories.
import fs from 'node:fs';
import { HttpError, type Router } from './server.ts';
import type { Store } from '../core/store.ts';
import { MAX_SOURCE_BYTES, Sources, type Source } from '../sources/sources.ts';
import { IMAGE_MIMES, isImageMime } from '../sources/extract.ts';
import type { Repos, Repo } from '../repos/repos.ts';
import type { GitHub } from '../repos/gh.ts';

export interface SourcesDeps { store: Store; sources: Sources; repos: Repos; gh?: GitHub; changed?: (projectId: string) => void }

/** Repo as shown to the UI (never includes credentials; the clone path is informational). */
export const repoView = (r: Repo) => ({ ...r, shortSha: r.syncedSha?.slice(0, 7) ?? null });

const DOWNLOAD_TYPES = new Set(['application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', ...IMAGE_MIMES]);

export function registerSourceRoutes(r: Router, deps: SourcesDeps) {
  const { store, sources, repos } = deps;
  const changed = (projectId: string) => deps.changed?.(projectId);
  const must = <T>(v: T | undefined, what: string): T => { if (!v) throw new HttpError(404, `${what} not found`); return v; };
  const wrap = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    try { return await fn(); } catch (e) { const s = (e as { status?: number }).status; throw s && !(e instanceof HttpError) ? new HttpError(s, (e as Error).message) : e; }
  };
  const header = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? '';
  const sourceView = (s: Source) => ({ ...s, storedPath: undefined });

  // ---------- sources ----------
  // Upload: raw bytes (Content-Type: application/octet-stream), X-Filename (URI-encoded), optional X-Group-Id / X-Title.
  r.postRaw('/projects/:id/sources', ({ params, req, body }) => wrap(async () => {
    must(store.project(params.id), 'project');
    let filename = header(req.headers['x-filename']);
    try { filename = decodeURIComponent(filename); } catch { /* use as-is */ }
    if (!filename) throw new HttpError(400, 'X-Filename header is required');
    let title = header(req.headers['x-title']);
    try { title = decodeURIComponent(title); } catch { /* use as-is */ }
    const groupId = header(req.headers['x-group-id']) || null;
    const res = await sources.ingest({ data: body as Buffer, filename, projectId: params.id, groupId, title: title || undefined });
    changed(params.id);
    return { source: sourceView(res.source), duplicate: res.duplicate };
  }), { maxBytes: MAX_SOURCE_BYTES, contentTypes: ['application/octet-stream'] });

  r.get('/projects/:id/sources', ({ params, query }) => {
    must(store.project(params.id), 'project');
    const g = query.get('group');
    return { sources: sources.list(params.id, g ? { groupId: g } : {}).map(sourceView) };
  });
  r.get('/projects/:id/sources/search', ({ params, query }) => {
    must(store.project(params.id), 'project');
    const q = query.get('q') ?? '';
    if (!q.trim() || q.length > 500) throw new HttpError(400, 'q is required (at most 500 characters)');
    const g = query.get('group');
    return { results: sources.search(params.id, q, { limit: 30, ...(g ? { groupId: g } : {}) })
      .map(h => ({ source: sourceView(h.source), chunk: h.chunk, snippet: h.snippet })) };
  });
  r.get('/sources/:id', ({ params }) => {
    const s = must(sources.get(params.id), 'source');
    return { source: sourceView(s), chunks: sources.outline(s.id) };
  });
  r.get('/sources/:id/chunks/:cid', ({ params }) => {
    const c = sources.chunk(params.cid);
    if (!c || c.sourceId !== params.id) throw new HttpError(404, 'Passage not found.');
    return c;
  });
  r.patch('/sources/:id', ({ params, body }) => wrap(() => {
    must(sources.get(params.id), 'source');
    if (body.title != null && (typeof body.title !== 'string' || body.title.length > 200)) throw new HttpError(400, 'title must be a string (≤200)');
    if (body.groupId !== undefined && body.groupId !== null && typeof body.groupId !== 'string') throw new HttpError(400, 'groupId must be a string or null');
    const updated = sources.update(params.id, { title: body.title ?? undefined, groupId: body.groupId });
    changed(updated.projectId);
    return sourceView(updated);
  }));
  r.get('/sources/:id/original', ({ params, res }) => {
    const s = must(sources.get(params.id), 'source');
    if (!fs.existsSync(s.storedPath)) throw new HttpError(410, 'The original file is missing.');
    const ascii = s.filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    res.writeHead(200, {
      'Content-Type': DOWNLOAD_TYPES.has(s.mime) ? s.mime : 'application/octet-stream',
      'Content-Length': String(fs.statSync(s.storedPath).size),
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(s.filename)}`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Cache-Control': 'no-store',
    });
    fs.createReadStream(s.storedPath).pipe(res);
  });
  // An image source shown in the app (thumbnails, the image viewer): inline, as its exact stored type; any other source 404s.
  r.get('/sources/:id/image', ({ params, res }) => {
    const s = must(sources.get(params.id), 'source');
    if (!isImageMime(s.mime)) throw new HttpError(404, 'This source is not an image.');
    if (!fs.existsSync(s.storedPath)) throw new HttpError(410, 'The image file is missing.');
    res.writeHead(200, {
      'Content-Type': s.mime,
      'Content-Length': String(fs.statSync(s.storedPath).size),
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "sandbox; default-src 'none'",
      // The file is content-addressed (named by its SHA-256), so it never changes under this id.
      'Cache-Control': 'private, max-age=86400',
    });
    fs.createReadStream(s.storedPath).pipe(res);
  });
  r.delete('/sources/:id', ({ params }) => {
    const src = must(sources.get(params.id), 'source');
    sources.delete(params.id);
    changed(src.projectId);
    return { ok: true };
  });

  // ---------- repositories ----------
  const settle = async (p: Promise<Repo>, wait: boolean, initial: Repo) => (wait ? repoView(await p) : repoView(initial));
  r.post('/projects/:id/repos', ({ params, body }) => wrap(async () => {
    must(store.project(params.id), 'project');
    const s = (v: unknown, n: string) => { if (v != null && typeof v !== 'string') throw new HttpError(400, `${n} must be a string`); return (v as string | undefined) || undefined; };
    const { repo, done } = repos.connect(params.id, { remoteUrl: s(body.remoteUrl, 'remoteUrl'), localPath: s(body.localPath, 'localPath'),
      name: s(body.name, 'name'), branch: s(body.branch, 'branch') });
    changed(params.id);
    done.then(() => deps.gh?.refresh().catch(() => {})).finally(() => changed(params.id));
    return settle(done, body.wait === true, repo);
  }));
  r.get('/projects/:id/repos', ({ params }) => {
    must(store.project(params.id), 'project');
    return { repos: repos.list(params.id).map(repoView), github: { ghAvailable: deps.gh?.available() ?? false } };
  });
  r.get('/repos/:id', ({ params }) => repoView(must(repos.get(params.id), 'repository')));
  r.post('/repos/:id/sync', ({ params, body }) => wrap(async () => {
    const before = must(repos.get(params.id), 'repository');
    const p = repos.sync(params.id);
    changed(before.projectId);
    p.finally(() => changed(before.projectId)).catch(() => {});
    return settle(p, body?.wait === true, repos.get(params.id)!);
  }));
  r.delete('/repos/:id', ({ params }) => wrap(() => {
    const repo = must(repos.get(params.id), 'repository');
    repos.delete(params.id);
    changed(repo.projectId);
    return { ok: true };
  }));
  r.get('/discussions/:id/repo', ({ params }) => {
    must(store.discussion(params.id), 'discussion');
    const id = repos.discussionRepoId(params.id);
    const repo = id ? repos.get(id) : undefined;
    return { repoId: id, repo: repo ? repoView(repo) : null };
  });
}

/** Hook for PATCH /discussions/:id {repoId} and the GET /discussions/:id view. */
export function discussionRepoHooks(repos: Repos) {
  return {
    patch(discussionId: string, body: any) {
      if (body?.repoId === undefined) return;
      if (body.repoId !== null && typeof body.repoId !== 'string') throw new HttpError(400, 'repoId must be a string or null');
      try { repos.setDiscussionRepo(discussionId, body.repoId || null); } catch (e) {
        const s = (e as { status?: number }).status;
        throw s ? new HttpError(s, (e as Error).message) : e;
      }
    },
    view(discussionId: string) {
      const id = repos.discussionRepoId(discussionId);
      const repo = id ? repos.get(id) : undefined;
      return { repoId: id, repo: repo ? repoView(repo) : null };
    },
  };
}
