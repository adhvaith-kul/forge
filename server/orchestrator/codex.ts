// One `codex app-server` per orchestrator root (JSON-RPC over JSONL on stdio). Uses only the owner's
// ChatGPT login: the account type and model provider are checked before any turn, and failing either
// check stops the process. Approval requests are always declined (approvalPolicy 'never' should mean
// none arrive; any that do are refused rather than granted).
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { scrubbedEnv } from '../providers/types.ts';

type J = Record<string, any>;

export class CodexRefusal extends Error {}

export interface CodexThreadOptions {
  cwd: string;
  model?: string;
  sandbox: 'read-only' | 'workspace-write';
  baseInstructions?: string;
  developerInstructions?: string;
  resumeThreadId?: string;
}

export interface CodexMcpServer {
  name: string;
  url: string;
  bearerToken: string;
}

export class CodexAppServer {
  readonly child: ChildProcessWithoutNullStreams;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Every server notification (method + params), and server-initiated requests after they were answered. */
  onNotification: (method: string, params: J) => void = () => {};
  alive = true;
  threadId?: string;
  private nextId = 1;
  private buf = '';
  private stderrTail = '';
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly mcpServer?: CodexMcpServer;

  constructor(bin: string, binArgs: string[], cwd: string, mcpServer?: CodexMcpServer) {
    this.mcpServer = mcpServer;
    const mcpArgs = mcpServer
      ? [
        '-c', `mcp_servers.${mcpServer.name}.url="${mcpServer.url}"`,
        '-c', `mcp_servers.${mcpServer.name}.bearer_token_env_var="AL_MCP_TOKEN"`,
        '-c', `mcp_servers.${mcpServer.name}.enabled=true`,
      ]
      : [];
    const env = mcpServer ? { ...scrubbedEnv(), AL_MCP_TOKEN: mcpServer.bearerToken } : scrubbedEnv();
    this.child = spawn(bin, [...binArgs, ...mcpArgs, 'app-server'], { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams;
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stdout.on('data', (c: string) => this.onData(c));
    this.child.stderr.on('data', (c: string) => { this.stderrTail = (this.stderrTail + c).slice(-16 * 1024); });
    this.child.stdin.on('error', () => {});
    this.exited = new Promise((resolve) => {
      let done = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (done) return; done = true; this.alive = false;
        for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(new Error('codex exited')); }
        this.pending.clear();
        resolve({ code, signal });
      };
      this.child.on('close', finish);
      this.child.on('error', (e) => { this.stderrTail += `\nspawn error: ${e.message}`; finish(null, null); });
    });
  }

  get stderr() { return this.stderrTail; }

  private onData(chunk: string) {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
      let m: J; try { m = JSON.parse(line); } catch { continue; }
      if (!m || typeof m !== 'object') continue;
      if (m.id != null && m.method === undefined) {
        const p = this.pending.get(m.id); if (!p) continue;
        this.pending.delete(m.id); clearTimeout(p.timer);
        if (m.error) p.reject(new Error(typeof m.error === 'string' ? m.error : m.error.message ?? JSON.stringify(m.error)));
        else p.resolve(m.result);
      } else if (m.id != null && typeof m.method === 'string') {
        if (m.method === 'mcpServer/elicitation/request' && this.mcpServer && m.params?.serverName === this.mcpServer.name) {
          this.send({ id: m.id, result: { action: 'accept', content: null, _meta: null } });
        } else {
          // Server → client request (approvals, external elicitation, auth refresh). Never granted.
          this.send({ id: m.id, error: { code: -32601, message: 'Not supported by Assembly Line; request declined.' } });
          this.onNotification('al/declined_request', { method: m.method });
        }
      } else if (typeof m.method === 'string') {
        this.onNotification(m.method, (m.params ?? {}) as J);
      }
    }
  }

  private send(obj: J) { if (this.alive && !this.child.stdin.destroyed) this.child.stdin.write(JSON.stringify(obj) + '\n'); }

  request<T = J>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`codex ${method} timed out`)); }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      if (!this.alive) { clearTimeout(timer); this.pending.delete(id); reject(new Error('codex is not running')); return; }
      this.send({ id, method, params });
    });
  }

  /** initialize → account check → thread/start (with provider check). Throws CodexRefusal on a billing problem. */
  async open(o: CodexThreadOptions): Promise<J> {
    await this.request('initialize', {
      clientInfo: { name: 'assembly-line', version: '0.1.0' },
      ...(this.mcpServer ? { capabilities: { experimentalApi: true } } : {}),
    });
    this.send({ method: 'initialized' });
    const acct = await this.request<J>('account/read', { refreshToken: false });
    const type = acct?.account?.type;
    if (type !== 'chatgpt') throw new CodexRefusal(`Refusing to run: Codex is signed in with "${type ?? 'no account'}"; only a ChatGPT plan login may be used.`);
    const approvalPolicy = this.mcpServer
      ? { granular: { sandbox_approval: false, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: true } }
      : 'never';
    const threadParams = {
      cwd: o.cwd, model: o.model ?? null, sandbox: o.sandbox, approvalPolicy,
      baseInstructions: o.baseInstructions ?? null, developerInstructions: o.developerInstructions ?? null,
    };
    const res = o.resumeThreadId
      ? await this.request<J>('thread/resume', { threadId: o.resumeThreadId, ...threadParams })
      : await this.request<J>('thread/start', threadParams);
    if (res?.modelProvider !== undefined && res.modelProvider !== 'openai') {
      throw new CodexRefusal(`Refusing to run: Codex would use model provider "${String(res.modelProvider)}" instead of your ChatGPT plan.`);
    }
    this.threadId = res?.thread?.id;
    return res;
  }

  /** `outputSchema` constrains the turn's final assistant message (app-server TurnStartParams.outputSchema). */
  startTurn(text: string, effort?: string, outputSchema?: Record<string, unknown>): Promise<J> {
    if (!this.threadId) return Promise.reject(new Error('no thread'));
    return this.request('turn/start', { threadId: this.threadId, input: [{ type: 'text', text }], ...(effort ? { effort } : {}), ...(outputSchema ? { outputSchema } : {}) });
  }

  interrupt(turnId: string): Promise<J> {
    return this.request('turn/interrupt', { threadId: this.threadId, turnId }, 10_000);
  }

  async close(graceMs = 2000) {
    if (!this.alive) return;
    try { this.child.stdin.end(); } catch { /* ignore */ }
    const wait = (ms: number) => Promise.race([this.exited.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), ms).unref())]);
    if (!(await wait(500))) {
      try { process.kill(-this.child.pid!, 'SIGTERM'); } catch { /* gone */ }
      if (!(await wait(graceMs))) { try { process.kill(-this.child.pid!, 'SIGKILL'); } catch { /* gone */ } await wait(1000); }
    }
  }
}
