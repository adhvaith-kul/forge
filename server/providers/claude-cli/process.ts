// One `claude -p --input-format stream-json` child: JSONL framing, control requests, group kill.

import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';

export type Json = Record<string, unknown>;

export interface ClaudeProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Max bytes of one stdin line we will write. */
  maxInputLineBytes?: number;
  /** Max bytes of one stdout line we will parse; longer lines are dropped. */
  maxOutputLineBytes?: number;
}

export class ClaudeProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  /** Receives every non-control stdout message. */
  onMessage: (msg: Json) => void = () => {};
  onWarning: (msg: string) => void = () => {};
  alive = true;
  private buf = '';
  private skipping = false;
  private stderrTail = '';
  private readonly pending = new Map<string, { resolve: (v: Json) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private readonly maxIn: number;
  private readonly maxOut: number;

  constructor(bin: string, args: string[], opts: ClaudeProcessOptions) {
    this.maxIn = opts.maxInputLineBytes ?? 4 * 1024 * 1024;
    this.maxOut = opts.maxOutputLineBytes ?? 32 * 1024 * 1024;
    this.child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout!.setEncoding('utf8');
    this.child.stderr!.setEncoding('utf8');
    this.child.stdout!.on('data', (c: string) => this.onData(c));
    this.child.stderr!.on('data', (c: string) => { this.stderrTail = (this.stderrTail + c).slice(-16 * 1024); });
    this.child.stdin!.on('error', () => {});
    this.exited = new Promise((resolve) => {
      let done = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null) => {
        if (done) return;
        done = true;
        this.alive = false;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error('process exited')); }
        this.pending.clear();
        resolve({ code, signal });
      };
      // 'close' fires after stdout/stderr are drained; 'exit' + a short fallback covers stragglers
      // that keep the pipes open.
      this.child.on('close', (code, signal) => finish(code, signal));
      this.child.on('exit', (code, signal) => { setTimeout(() => finish(code, signal), 1000).unref(); });
      this.child.on('error', (err) => { this.stderrTail += `\nspawn error: ${err.message}`; finish(null, null); });
    });
  }

  get pid(): number | undefined { return this.child.pid; }
  get stderr(): string { return this.stderrTail; }

  private onData(chunk: string) {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl);
      this.buf = this.buf.slice(nl + 1);
      if (this.skipping) { this.skipping = false; continue; }
      this.onLine(line);
    }
    if (this.buf.length > this.maxOut) {
      this.onWarning(`dropped oversized stdout line (> ${this.maxOut} bytes)`);
      this.buf = '';
      this.skipping = true;
    }
  }

  private onLine(line: string) {
    const t = line.trim();
    if (!t) return;
    let msg: unknown;
    try { msg = JSON.parse(t); } catch { return; } // non-JSON noise
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    const m = msg as Json;
    if (m.type === 'control_response') {
      const r = (m.response ?? {}) as Json;
      const p = this.pending.get(String(r.request_id));
      if (!p) return;
      this.pending.delete(String(r.request_id));
      clearTimeout(p.timer);
      if (r.subtype === 'success') p.resolve((r.response ?? {}) as Json);
      else p.reject(new Error(String(r.error ?? 'control request failed')));
      return;
    }
    if (m.type === 'control_request') {
      // The CLI asking us something (e.g. can_use_tool). We never grant anything here.
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: m.request_id, error: 'not supported by host' } });
      return;
    }
    if (m.type === 'control_cancel_request' || m.type === 'keep_alive') return;
    this.onMessage(m);
  }

  /** Write one JSON line. Returns false if the line is too large or the process is gone. */
  write(obj: Json): boolean {
    if (!this.alive || !this.child.stdin || this.child.stdin.destroyed) return false;
    const line = JSON.stringify(obj) + '\n';
    if (Buffer.byteLength(line) > this.maxIn) return false;
    this.child.stdin.write(line);
    return true;
  }

  control(request: Json, timeoutMs: number): Promise<Json> {
    const request_id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(request_id); reject(new Error(`control ${String(request.subtype)} timed out`)); }, timeoutMs);
      this.pending.set(request_id, { resolve, reject, timer });
      if (!this.write({ type: 'control_request', request_id, request })) {
        clearTimeout(timer);
        this.pending.delete(request_id);
        reject(new Error('cannot write to claude process'));
      }
    });
  }

  signalGroup(sig: NodeJS.Signals) {
    if (!this.alive || !this.child.pid) return;
    try { process.kill(-this.child.pid, sig); } catch { try { this.child.kill(sig); } catch { /* gone */ } }
  }

  /** End stdin, then SIGTERM, then SIGKILL the whole process group. */
  async close(graceMs = 2000): Promise<void> {
    if (!this.alive) return;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    const wait = (ms: number) => Promise.race([this.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms).unref())]);
    if (!(await wait(Math.min(500, graceMs)))) {
      this.signalGroup('SIGTERM');
      if (!(await wait(graceMs))) {
        this.signalGroup('SIGKILL');
        await wait(1000);
      }
    }
    this.reapGroup();
  }

  /** Kill any stragglers left in the group after the leader exited. */
  reapGroup() {
    if (!this.child.pid) return;
    try { process.kill(-this.child.pid, 'SIGKILL'); } catch { /* none left */ }
  }

  kill() { this.signalGroup('SIGKILL'); }
}
