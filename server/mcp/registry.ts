// Minimal MCP "Streamable HTTP" server for app tools, hand-rolled (no MCP SDK).
//
// Dual-era (see MCP spec 2026-07-28, basic/versioning):
//  - Modern (2026-07-28): stateless; every request carries _meta protocolVersion and the
//    MCP-Protocol-Version / Mcp-Method / Mcp-Name headers. server/discover is implemented.
//  - Legacy (2025-11-25 .. 2025-03-26): initialize handshake, notifications/initialized, ping.
//    We never mint Mcp-Session-Id: the per-session bearer token already scopes everything.
// Always answers with application/json (never SSE). GET/DELETE → 405.
//
// Auth: an unguessable per-session token, either as `Authorization: Bearer <token>` or as the
// last path segment (`/mcp/<token>`). Tokens are looked up by SHA-256 digest.

import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ToolExecutor, ToolSpec } from '../providers/types.ts';

export const MODERN_VERSIONS = ['2026-07-28'];
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_SERVER_INFO = 'io.modelcontextprotocol/serverInfo';

export interface McpSessionTools {
  tools: ToolSpec[];
  execute: ToolExecutor;
  /** Optional server instructions surfaced to the model. */
  instructions?: string;
}

export interface McpRegistryOptions {
  serverName?: string;
  serverVersion?: string;
  maxBodyBytes?: number;
  toolTimeoutMs?: number;
  /** Allowed Host header hostnames (DNS-rebinding guard). `null` disables the check. */
  allowedHostnames?: string[] | null;
}

export interface McpRegistry {
  register(token: string, session: McpSessionTools): void;
  update(token: string, patch: Partial<McpSessionTools>): void;
  unregister(token: string): void;
  has(token: string): boolean;
  /** Mount at `/mcp` and `/mcp/<token>`. Always fully answers the request. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
}

/** 256-bit url-safe random token. */
export function newMcpToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

const digest = (t: string) => crypto.createHash('sha256').update(t).digest('hex');

type Json = Record<string, unknown>;
type RpcId = string | number | null;

class HttpReply {
  status: number; body?: Json; headers: Record<string, string>;
  constructor(status: number, body?: Json, headers: Record<string, string> = {}) {
    this.status = status; this.body = body; this.headers = headers;
  }
}
const rpcError = (status: number, id: RpcId, code: number, message: string, data?: unknown) =>
  new HttpReply(status, { jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } });
const rpcResult = (id: RpcId, result: Json) => new HttpReply(200, { jsonrpc: '2.0', id, result });

function decodeHeaderValue(v: string): string {
  const m = /^=\?base64\?(.*)\?=$/.exec(v);
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : v;
}

export function createMcpRegistry(opts: McpRegistryOptions = {}): McpRegistry {
  const sessions = new Map<string, McpSessionTools>();
  const serverInfo = { name: opts.serverName ?? 'assembly-line', version: opts.serverVersion ?? '0.1.0' };
  const maxBody = opts.maxBodyBytes ?? 1024 * 1024;
  const toolTimeoutMs = opts.toolTimeoutMs ?? 120_000;
  const allowedHostnames = opts.allowedHostnames === undefined ? ['127.0.0.1', 'localhost', '[::1]'] : opts.allowedHostnames;

  function toolList(s: McpSessionTools) {
    return s.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: { type: 'object', ...t.parameters },
    }));
  }

  async function callTool(s: McpSessionTools, id: RpcId, params: Json): Promise<HttpReply | Json> {
    const name = params.name;
    if (typeof name !== 'string' || !s.tools.some((t) => t.name === name)) {
      return rpcError(200, id, -32602, `Unknown tool: ${String(name)}`);
    }
    const callId = `mcp_${crypto.randomBytes(6).toString('hex')}`;
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        s.execute({ id: callId, name, arguments: params.arguments ?? {} }),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('tool timed out')), toolTimeoutMs); }),
      ]);
      // MCP image content (base64 + mimeType): Claude Code hands it to the model as an image.
      const images = (result.images ?? []).map((im) => ({ type: 'image', data: im.base64, mimeType: im.mime }));
      return { content: [{ type: 'text', text: String(result.output ?? '') }, ...images], isError: !!result.isError };
    } catch (err) {
      return { content: [{ type: 'text', text: `Tool "${name}" failed: ${(err as Error)?.message ?? 'error'}` }], isError: true };
    } finally {
      clearTimeout(timer);
    }
  }

  async function dispatch(req: IncomingMessage, s: McpSessionTools, msg: Json): Promise<HttpReply> {
    const method = msg.method as string;
    const isNotification = !('id' in msg);
    const id = (isNotification ? null : msg.id) as RpcId;
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Json;
    const meta = (params._meta && typeof params._meta === 'object' ? params._meta : {}) as Json;
    const metaVer = typeof meta[META_VERSION] === 'string' ? (meta[META_VERSION] as string) : undefined;
    const hdrVer = header(req, 'mcp-protocol-version');
    const modern = method !== 'initialize' && (metaVer !== undefined || (hdrVer !== undefined && hdrVer >= MODERN_VERSIONS[0]));

    if (isNotification) return new HttpReply(202);

    if (modern) {
      if (metaVer === undefined || hdrVer !== metaVer) {
        return rpcError(400, id, -32020, 'Header mismatch: MCP-Protocol-Version header must match _meta protocolVersion');
      }
      if (!MODERN_VERSIONS.includes(metaVer)) {
        return rpcError(400, id, -32022, 'Unsupported protocol version',
          { supported: [...MODERN_VERSIONS, ...LEGACY_VERSIONS], requested: metaVer });
      }
      const hMethod = header(req, 'mcp-method');
      if (hMethod !== method) return rpcError(400, id, -32020, 'Header mismatch: Mcp-Method');
      if (method === 'tools/call') {
        const hName = header(req, 'mcp-name');
        if (hName === undefined || decodeHeaderValue(hName) !== params.name) {
          return rpcError(400, id, -32020, 'Header mismatch: Mcp-Name');
        }
      }
      const wrap = (r: Json) => rpcResult(id, { resultType: 'complete', ...r, _meta: { [META_SERVER_INFO]: serverInfo } });
      switch (method) {
        case 'server/discover':
          return wrap({
            supportedVersions: [...MODERN_VERSIONS, ...LEGACY_VERSIONS],
            capabilities: { tools: {} },
            ...(s.instructions ? { instructions: s.instructions } : {}),
            ttlMs: 0, cacheScope: 'private',
          });
        case 'tools/list':
          return wrap({ tools: toolList(s), ttlMs: 0, cacheScope: 'private' });
        case 'tools/call': {
          const r = await callTool(s, id, params);
          return r instanceof HttpReply ? r : wrap(r);
        }
        default:
          return rpcError(404, id, -32601, `Method not found: ${method}`);
      }
    }

    switch (method) {
      case 'initialize': {
        const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
        return rpcResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo,
          ...(s.instructions ? { instructions: s.instructions } : {}),
        });
      }
      case 'ping':
        return rpcResult(id, {});
      case 'tools/list':
        return rpcResult(id, { tools: toolList(s) });
      case 'tools/call': {
        const r = await callTool(s, id, params);
        return r instanceof HttpReply ? r : rpcResult(id, r);
      }
      default:
        return rpcError(200, id, -32601, `Method not found: ${method}`);
    }
  }

  function lookup(req: IncomingMessage): McpSessionTools | undefined {
    const auth = header(req, 'authorization');
    const bearer = auth && /^Bearer\s+(\S+)$/i.exec(auth)?.[1];
    const pathTok = /\/mcp\/([A-Za-z0-9_-]{16,})\/?(?:\?.*)?$/.exec(req.url ?? '')?.[1];
    if (bearer && pathTok && bearer !== pathTok) return undefined;
    const tok = bearer || pathTok;
    return tok ? sessions.get(digest(tok)) : undefined;
  }

  async function handleInner(req: IncomingMessage): Promise<HttpReply> {
    if (req.method !== 'POST') return new HttpReply(405, undefined, { Allow: 'POST' });
    if (header(req, 'origin') !== undefined) {
      return rpcError(403, null, -32000, 'Forbidden: browser origins are not allowed');
    }
    if (allowedHostnames) {
      const host = header(req, 'host') ?? '';
      const hostname = host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.split(':')[0];
      if (!allowedHostnames.includes(hostname)) return rpcError(403, null, -32000, 'Forbidden: bad Host');
    }
    const s = lookup(req);
    if (!s) return rpcError(401, null, -32000, 'Unauthorized');

    const ct = header(req, 'content-type') ?? '';
    if (!/^application\/json\b/i.test(ct)) return rpcError(415, null, -32700, 'Content-Type must be application/json');
    let raw: string;
    try { raw = await readBody(req, maxBody); } catch { return rpcError(413, null, -32600, 'Request body too large'); }
    let msg: unknown;
    try { msg = JSON.parse(raw); } catch { return rpcError(400, null, -32700, 'Parse error'); }
    if (Array.isArray(msg)) return rpcError(400, null, -32600, 'Batch requests are not supported');
    if (!msg || typeof msg !== 'object' || (msg as Json).jsonrpc !== '2.0' || typeof (msg as Json).method !== 'string') {
      // Responses from the client (no method) are not part of this server's protocol.
      return rpcError(400, null, -32600, 'Invalid Request');
    }
    return dispatch(req, s, msg as Json);
  }

  return {
    register(token, session) {
      if (!token || token.length < 16) throw new Error('MCP token too short');
      sessions.set(digest(token), { ...session, tools: [...session.tools] });
    },
    update(token, patch) {
      const k = digest(token);
      const cur = sessions.get(k);
      if (!cur) throw new Error('unknown MCP token');
      sessions.set(k, { ...cur, ...patch, tools: patch.tools ? [...patch.tools] : cur.tools });
    },
    unregister(token) { sessions.delete(digest(token)); },
    has(token) { return sessions.has(digest(token)); },
    async handle(req, res) {
      let reply: HttpReply;
      try { reply = await handleInner(req); } catch { reply = rpcError(500, null, -32603, 'Internal error'); }
      if (res.headersSent || res.writableEnded) return;
      const headers: Record<string, string> = { 'Cache-Control': 'no-store', ...reply.headers };
      if (reply.body) {
        const body = JSON.stringify(reply.body);
        res.writeHead(reply.status, { ...headers, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) });
        res.end(body);
      } else {
        res.writeHead(reply.status, headers);
        res.end();
      }
    },
  };
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) { chunks.length = 0; reject(new Error('too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
