// Localhost HTTP server: JSON API, SSE event stream, static UI, and the MCP endpoint mount.
// Security: 127.0.0.1 only, Host allow-list (DNS rebinding), Origin check, per-launch API token, strict CSP.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { EventBus, StampedEvent } from '../core/events.ts';

export class HttpError extends Error {
  readonly status: number;
  /** Optional typed reason, returned as `code` next to `error`. */
  readonly code?: string;
  constructor(status: number, message: string, code?: string) { super(message); this.status = status; if (code) this.code = code; }
}

export interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
}
export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;
/** A route that takes a raw (non-JSON) body, e.g. file uploads. Still requires the API token. */
export interface RawBodyOptions { maxBytes: number; contentTypes: string[] }
interface Route { method: string; parts: string[]; handler: Handler; raw?: RawBodyOptions }

export class Router {
  private routes: Route[] = [];
  add(method: string, pattern: string, handler: Handler, raw?: RawBodyOptions) {
    this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, raw });
    return this;
  }
  /** POST route whose body is delivered as a Buffer (only these content types, at most maxBytes). */
  postRaw(p: string, h: Handler, raw: RawBodyOptions) { return this.add('POST', p, h, raw); }
  get(p: string, h: Handler) { return this.add('GET', p, h); }
  post(p: string, h: Handler) { return this.add('POST', p, h); }
  patch(p: string, h: Handler) { return this.add('PATCH', p, h); }
  put(p: string, h: Handler) { return this.add('PUT', p, h); }
  delete(p: string, h: Handler) { return this.add('DELETE', p, h); }
  match(method: string, pathname: string): { handler: Handler; params: Record<string, string>; raw?: RawBodyOptions } | undefined {
    const segs = pathname.split('/').filter(Boolean);
    for (const r of this.routes) {
      if (r.method !== method || r.parts.length !== segs.length) continue;
      const params: Record<string, string> = {};
      let ok = true;
      for (let i = 0; i < segs.length; i++) {
        if (r.parts[i].startsWith(':')) params[r.parts[i].slice(1)] = decodeURIComponent(segs[i]);
        else if (r.parts[i] !== segs[i]) { ok = false; break; }
      }
      if (ok) return { handler: r.handler, params, raw: r.raw };
    }
    return undefined;
  }
}

export interface ServerOptions {
  port: number;
  bus: EventBus;
  router: Router;
  staticDir?: string;
  /** Raw handler for /mcp (authenticates itself with per-session bearer tokens). */
  mcp?: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>;
  /** Fixed token for tests; random per launch otherwise. */
  token?: string;
  /**
   * A mockup preview page for a short-lived link (/mockup-frame/<ticket>; server/core/mockups.ts MockupFrames), served
   * with its own sandboxing policy so it never inherits the app's. Undefined = no such link.
   */
  mockupFrame?: { page: (ticket: string) => string | undefined; csp: string };
  maxBodyBytes?: number;
}

export const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob:",
  "font-src 'self' data:", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'", "object-src 'none'",
].join('; ');

export function startServer(opts: ServerOptions): Promise<{ server: http.Server; token: string; port: number; close: () => Promise<void> }> {
  const token = opts.token ?? randomBytes(24).toString('base64url');
  const tokenBuf = Buffer.from(token);
  const sseClients = new Set<http.ServerResponse>();
  let port = opts.port;

  const allowedHosts = () => new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  const tokenOk = (t: string | null | undefined) => {
    if (!t) return false;
    const b = Buffer.from(t);
    return b.length === tokenBuf.length && timingSafeEqual(b, tokenBuf);
  };

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      if (!allowedHosts().has(req.headers.host ?? '')) throw new HttpError(421, 'Unrecognized Host header');
      const origin = req.headers.origin;
      if (origin && !allowedOrigins().has(origin)) throw new HttpError(403, 'Cross-origin request rejected');
      // Browsers mark cross-site requests; reject them even without an Origin header.
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Cross-site request rejected');

      const url = new URL(req.url ?? '/', `http://${req.headers.host}`);
      if (url.pathname === '/mcp' || url.pathname.startsWith('/mcp/')) {
        if (!opts.mcp) throw new HttpError(404, 'Not found');
        return await opts.mcp(req, res);
      }
      if (url.pathname.startsWith('/mockup-frame/')) {
        if (req.method !== 'GET' || !opts.mockupFrame) throw new HttpError(404, 'Not found');
        const html = opts.mockupFrame.page(url.pathname.slice('/mockup-frame/'.length));
        if (html === undefined) throw new HttpError(404, 'This preview link expired. Reload the design.');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': opts.mockupFrame.csp, 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }
      if (url.pathname === '/api/events') {
        if (!tokenOk(url.searchParams.get('token'))) throw new HttpError(401, 'Bad token');
        return sse(req, res, url);
      }
      if (url.pathname.startsWith('/api/')) {
        const started = Date.now();
        const method = req.method ?? 'GET';
        const logHttp = (status: number, errMsg?: string) => {
          if (process.env.AL_LOG === '0') return;
          if (process.env.NODE_TEST_CONTEXT && process.env.AL_LOG !== '1') return;
          if (status < 400 && method === 'GET' && process.env.AL_LOG !== 'verbose') return;
          const ts = new Date().toTimeString().slice(0, 8);
          const ms = Date.now() - started;
          console.log(`${ts} [http]     ${method.padEnd(6)} ${url.pathname} -> ${status} (${ms}ms)`);
          if (errMsg) {
            const clean = errMsg.replace(/\s+/g, ' ').trim();
            console.log(`                    └─ ${clean}`);
          }
        };
        try {
          if (!tokenOk(req.headers['x-al-token'] as string | undefined)) throw new HttpError(401, 'Bad token');
          const m = opts.router.match(method, url.pathname.slice(4));
          if (!m) throw new HttpError(404, 'Not found');
          const body = method === 'GET' || method === 'HEAD' ? undefined
            : m.raw ? await readRaw(req, m.raw) : await readJson(req, opts.maxBodyBytes ?? 2_000_000);
          const out = await m.handler({ req, res, params: m.params, query: url.searchParams, body });
          logHttp(res.headersSent ? res.statusCode : 200);
          if (res.headersSent || res.writableEnded) return;
          sendJson(res, 200, out ?? { ok: true });
          return;
        } catch (err) {
          const code = (err as { code?: unknown }).code;
          const status = err instanceof HttpError ? err.status : (err as { status?: number }).status ?? (typeof code === 'string' && !/^E[A-Z]/.test(code) ? 409 : 500);
          logHttp(status, (err as Error).message);
          throw err;
        }
      }
      return serveStatic(req, res, url.pathname);
    } catch (e) {
      // Provider errors carry a string `code` (e.g. 'auth', 'usage_limit'): report them as client-visible 409s.
      const code = (e as { code?: unknown }).code;
      const status = e instanceof HttpError ? e.status : (e as { status?: number }).status ?? (typeof code === 'string' && !/^E[A-Z]/.test(code) ? 409 : 500);
      const message = status >= 500 ? 'Internal error' : (e as Error).message;
      if (status >= 500) console.error('[http]', e);
      if (!res.headersSent) sendJson(res, status, { error: message, code: status < 500 && typeof code === 'string' ? code : undefined, detail: status >= 500 ? (e as Error).message : undefined });
      else res.end();
    }
  });

  function sse(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
    const last = Number(req.headers['last-event-id'] ?? url.searchParams.get('lastEventId') ?? NaN);
    const write = (e: StampedEvent) => res.write(`id: ${e.id}\nevent: ${e.event.type}\ndata: ${JSON.stringify(e.event)}\n\n`);
    if (Number.isFinite(last)) {
      const missed = opts.bus.since(last);
      if (missed === null) res.write(`event: resync\ndata: {}\n\n`);
      else missed.forEach(write);
    }
    res.write(`event: hello\ndata: ${JSON.stringify({ lastId: opts.bus.lastId })}\n\n`);
    const unsub = opts.bus.subscribe(write);
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    sseClients.add(res);
    req.on('close', () => { unsub(); clearInterval(ping); sseClients.delete(res); });
  }

  function serveStatic(req: http.IncomingMessage, res: http.ServerResponse, pathname: string) {
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    const dir = opts.staticDir;
    if (!dir || !fs.existsSync(dir)) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Assembly Line server is running. The UI has not been built yet (npm run build:web).');
      return;
    }
    const rel = path.normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, '');
    let file = path.join(dir, rel);
    if (!file.startsWith(path.resolve(dir))) throw new HttpError(403, 'Forbidden');
    if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(dir, 'index.html'); // SPA fallback
    const ext = path.extname(file);
    const type = MIME[ext] ?? 'application/octet-stream';
    const headers: Record<string, string> = { 'Content-Type': type };
    if (ext === '.html') {
      headers['Content-Security-Policy'] = CSP;
      headers['Cache-Control'] = 'no-store';
      const html = fs.readFileSync(file, 'utf8').replace('</head>', `<meta name="al-token" content="${token}"></head>`);
      res.writeHead(200, headers);
      res.end(html);
      return;
    }
    headers['Cache-Control'] = rel.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache';
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  }

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => {
      port = (server.address() as { port: number }).port;
      resolve({
        server, token, port,
        close: () => new Promise<void>(r => {
          for (const c of sseClients) c.end();
          server.closeAllConnections();
          server.close(() => r());
        }),
      });
    });
  });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.woff2': 'font/woff2', '.map': 'application/json',
};

export function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req: http.IncomingMessage, max: number): Promise<any> {
  return new Promise((resolve, reject) => {
    const ct = req.headers['content-type'] ?? '';
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) { reject(new HttpError(413, 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!size) return resolve({});
      if (!ct.includes('application/json')) return reject(new HttpError(415, 'Expected application/json'));
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

/** Read a raw body for routes that opted in. The content type must be on the route's list (blocks form CSRF). */
function readRaw(req: http.IncomingMessage, o: RawBodyOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const ct = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (!o.contentTypes.includes(ct)) { reject(new HttpError(415, `Expected ${o.contentTypes.join(' or ')}`)); req.resume(); return; }
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > o.maxBytes) { reject(new HttpError(413, 'Request body too large')); req.resume(); return; }
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > o.maxBytes) { reject(new HttpError(413, 'Request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
