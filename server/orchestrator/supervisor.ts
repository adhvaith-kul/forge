// Starts, feeds and stops the app-owned agent processes (Claude Code CLI and Codex app-server) and streams
// every event they emit into the AgentStore. Every start is refused unless: work mode is on for the project,
// the owner's Work budget is not reached (usage/budgets.ts), the provider is not reporting a limit (gating), the CLI has every lockdown and event flag, and the login is
// the owner's subscription (never an API key or credits). There is deliberately no cap on agent count.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { newId } from '../db/index.ts';
import { ClaudeProcess } from '../providers/claude-cli/process.ts';
import { runCli } from '../providers/claude-cli/flags.ts';
import { isCreditModel, isIgnorableReportedModel, modelMatches } from '../providers/claude-cli/models.ts';
import { agentEnv, buildAgentArgs, checkAgentHelp, checkSandboxReport, type ToolProfile, type WorkerSandbox } from './claudeArgs.ts';
import { CodexAppServer, CodexRefusal } from './codex.ts';
import type { GateResult } from './gating.ts';
import type { AgentStore } from './store.ts';
import type { AgentNode, Harness, NodeKind } from './types.ts';

type J = Record<string, any>;

export class SpawnRefused extends Error {
  readonly code: string;
  constructor(code: string, message: string) { super(message); this.code = code; }
}

export interface SupervisorOptions {
  store: AgentStore;
  dataDir: string;
  claudeBin: string;
  claudeBinArgs?: string[];
  codexBin: string;
  codexBinArgs?: string[];
  /**
   * The app's own Codex profile (codexProfile.ts): every Codex process runs with CODEX_HOME = `home`, and a Codex agent
   * starts only when `refusal()` is undefined (the profile is signed in with ChatGPT). Never the owner's ~/.codex.
   */
  codexProfile: { home: string; refusal(): Promise<string | undefined> };
  /** Called when a Codex agent is refused because the app's profile is not signed in (the project's Inbox item). */
  onCodexSignedOut?: (projectId: string) => void;
  workModeOn: (projectId: string) => boolean;
  gate: (harness: Harness) => GateResult;
  /** The owner's Work budget for the project (usage/budgets.ts enforce): a refusal is `budget_exhausted`. */
  budget?: (projectId: string) => GateResult;
  /** Claude `rate_limit_event.rate_limit_info`, so gating sees stream-reported limits immediately. */
  onClaudeRateLimit?: (info: J) => void;
  initTimeoutMs?: number;
}

export interface SpawnRequest {
  projectId: string;
  kind: Exclude<NodeKind, 'subagent'>;
  harness: Harness;
  name: string;
  role?: string;
  model?: string;
  effort?: string;
  taskLabel: string;
  ticketId?: string;
  /** Workers and reviewers: the ticket attempt; reviewers also the output under review (shown in the org chart). */
  ticketAttempt?: number;
  ticketOutput?: number;
  worktreePath?: string;
  branch?: string;
  cwd: string;
  prompt: string;
  profile: ToolProfile;
  bashAllow?: string[];
  systemPrompt?: string;
  mcp?: { configFile: string; tools: string[] };
  /** Claude Code only: continue this existing session (--resume) instead of starting a new one. */
  resumeSessionId?: string;
  maxTurns?: number;
  /** Claude Code workers (worktree_write): the OS sandbox for their Bash commands. Required; checked live before the first message. */
  sandbox?: WorkerSandbox;
  /** Claude Code worktree_write only: Edit/Write limited to these project globs (QA: test paths; writer: docs paths). */
  writeScope?: string[];
  /** Codex only: JSON Schema constraining each turn's final message (typed reports and review verdicts). */
  outputSchema?: Record<string, unknown>;
  /**
   * Start the process but do not send `prompt`: the caller records the returned node first (so no event of the first
   * turn can arrive before the app knows whose process it is), then calls send(node.id, prompt).
   */
  deferPrompt?: boolean;
}

type Live =
  | { harness: 'claude_code'; projectId: string; proc: ClaudeProcess }
  | { harness: 'codex'; projectId: string; proc: CodexAppServer; turnId?: string; effort?: string; outputSchema?: Record<string, unknown> };

/** Who sent an agent a message. */
export type InputFrom = 'app' | 'cto' | 'owner';
/** Longest message text kept in an input event (the full text still goes to the agent). */
const MAX_INPUT_TEXT = 200_000;

/** Who asked for a stop. */
export type StopBy = 'owner' | 'cto' | 'app';

export class AgentSupervisor {
  private readonly o: SupervisorOptions;
  private readonly live = new Map<string, Live>();
  private help?: Promise<{ ok: boolean; missing: string[]; version?: string }>;

  constructor(o: SupervisorOptions) { this.o = o; }

  get store() { return this.o.store; }
  running(): string[] { return [...this.live.keys()]; }
  isRunning(rootId: string) { return this.live.has(rootId); }

  private refuseUnlessAllowed(req: SpawnRequest) {
    if (!this.o.workModeOn(req.projectId)) throw new SpawnRefused('work_mode_off', 'Work mode is off for this project.');
    const b = this.o.budget?.(req.projectId);
    if (b && !b.allowed) throw new SpawnRefused('budget_exhausted', b.reason ?? 'The Work budget for this project is reached.');
    const g = this.o.gate(req.harness);
    if (!g.allowed) throw new SpawnRefused('usage_gate', g.reason ?? 'The provider reports a usage limit.');
    if (req.harness === 'claude_code' && req.model && isCreditModel(req.model)) {
      throw new SpawnRefused('credit_model', `Model ${req.model} may bill usage credits; orchestrator agents never use it.`);
    }
    if (!fs.existsSync(req.cwd)) throw new SpawnRefused('bad_cwd', `Working directory does not exist: ${req.cwd}`);
    if (req.harness === 'claude_code' && req.profile === 'worktree_write' && !req.sandbox) throw new SpawnRefused('sandbox_unavailable', 'Workers run only inside the OS sandbox.');
  }

  async spawn(req: SpawnRequest): Promise<AgentNode> {
    this.refuseUnlessAllowed(req);
    return req.harness === 'claude_code' ? this.spawnClaude(req) : this.spawnCodex(req);
  }

  // ------------------------------------------------------------------------------------------- Claude Code

  private checkClaude() {
    this.help ??= (async () => {
      const bin = this.o.claudeBin; const args = this.o.claudeBinArgs ?? [];
      const [h, v] = await Promise.all([runCli(bin, [...args, '--help'], agentEnv()), runCli(bin, [...args, '--version'], agentEnv())]);
      if (h.code !== 0 || !h.stdout) return { ok: false, missing: [`could not run "${bin} --help"`] };
      return { ...checkAgentHelp(h.stdout), version: v.stdout.trim().split(/\s/)[0] || undefined };
    })();
    return this.help;
  }

  private runDir(rootId: string) {
    const d = path.join(this.o.dataDir, 'orchestrator', 'runs', rootId);
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  }

  private async spawnClaude(req: SpawnRequest): Promise<AgentNode> {
    const help = await this.checkClaude();
    if (!help.ok) throw new SpawnRefused('cli_unsupported', `Claude Code lacks required flags: ${help.missing.join(', ')}`);
    const rootId = newId('ag_');
    const sessionId = req.resumeSessionId ?? crypto.randomUUID();
    let systemPromptFile: string | undefined;
    if (req.systemPrompt) {
      systemPromptFile = path.join(this.runDir(rootId), 'system.md');
      fs.writeFileSync(systemPromptFile, req.systemPrompt, { mode: 0o600 });
    }
    const store = this.o.store;
    const node = store.begin({
      id: rootId, projectId: req.projectId, kind: req.kind, harness: 'claude_code', name: req.name, role: req.role ?? null,
      modelRequested: req.model ?? null, effortRequested: req.effort ?? null, taskLabel: req.taskLabel, ticketId: req.ticketId ?? null, ticketAttempt: req.ticketAttempt ?? null, ticketOutput: req.ticketOutput ?? null,
      worktreePath: req.worktreePath ?? null, branch: req.branch ?? null, cwd: req.cwd, sessionId,
    });
    const args = buildAgentArgs({
      sessionId, name: req.name, model: req.model, effort: req.effort, profile: req.profile, bashAllow: req.bashAllow,
      systemPromptFile, resume: !!req.resumeSessionId, maxTurns: req.maxTurns, mcpConfigFile: req.mcp?.configFile, mcpTools: req.mcp?.tools,
      sandbox: req.sandbox, writeScope: req.writeScope,
    });
    const proc = new ClaudeProcess(this.o.claudeBin, [...(this.o.claudeBinArgs ?? []), ...args], { cwd: req.cwd, env: agentEnv() });
    const l: Live = { harness: 'claude_code', projectId: req.projectId, proc };
    this.live.set(rootId, l);
    const fail = (error: string) => { store.ingest(rootId, req.projectId, 'al', 'failed', { error }); proc.kill(); };

    proc.onMessage = (m) => {
      store.ingestClaude(rootId, req.projectId, m);
      if (m.type === 'system' && m.subtype === 'init') {
        if (m.apiKeySource !== undefined && m.apiKeySource !== 'none') return fail(`Refusing to run: Claude Code reported apiKeySource "${String(m.apiKeySource)}"; only your Claude subscription may be used.`);
        if (req.model && typeof m.model === 'string' && !modelMatches(req.model, m.model)) return fail(`Claude Code started ${m.model} instead of the requested ${req.model}.`);
      }
      if (m.type === 'system' && m.subtype === 'model_refusal_fallback') return fail('Claude Code attempted a model fallback; stopped.');
      if (m.type === 'assistant') {
        const model = (m.message as J | undefined)?.model;
        if (!isIgnorableReportedModel(model) && isCreditModel(String(model))) return fail(`An agent used ${String(model)}, which may bill usage credits; stopped.`);
      }
      if (m.type === 'rate_limit_event') {
        const info = (m.rate_limit_info ?? {}) as J;
        this.o.onClaudeRateLimit?.(info);
        if (info.isUsingOverage === true || info.overageInUse === true) fail('Claude reported usage drawing on extra-usage credits; stopped.');
      }
    };
    void proc.exited.then(({ code, signal }) => {
      this.live.delete(rootId);
      store.ingest(rootId, req.projectId, 'al', 'exit', { code, signal, stderrTail: proc.stderr.slice(-2000) });
      store.forget(rootId);
    });

    // Preflight: initialize is a local control request (no model call). It proves every flag was accepted
    // and shows the billing source before the first user message is written.
    try {
      const init = await proc.control({ subtype: 'initialize' }, this.o.initTimeoutMs ?? 30_000);
      const account = (init.account ?? {}) as J;
      if ((account.apiKeySource !== undefined && account.apiKeySource !== 'none') || (account.apiProvider !== undefined && account.apiProvider !== 'firstParty')) {
        fail(`Refusing to run: Claude Code would bill via ${String(account.apiKeySource ?? account.apiProvider)} instead of your Claude subscription.`);
        return store.node(rootId)!;
      }
    } catch {
      await Promise.race([proc.exited, new Promise(r => setTimeout(r, 1000).unref())]);
      fail(`claude did not start: ${proc.stderr.trim().split('\n')[0] || 'no output'}`);
      return store.node(rootId)!;
    }
    // Workers: prove the OS sandbox is running with no unsandboxed fallback before any command can run (fail closed).
    if (req.profile === 'worktree_write') {
      let report: Record<string, any> | undefined;
      try { report = await proc.control({ subtype: 'get_sandbox_dialog' }, this.o.initTimeoutMs ?? 30_000) as Record<string, any>; } catch { report = undefined; }
      const ok = checkSandboxReport(report);
      store.ingest(rootId, req.projectId, 'al', 'sandbox', { ok: ok.ok, reason: ok.ok ? null : ok.reason });
      if (!ok.ok) {
        fail(`Refusing to run: ${ok.reason}`);
        throw new SpawnRefused('sandbox_unavailable', ok.reason);
      }
    }
    if (!req.deferPrompt) this.send(rootId, req.prompt);
    return store.node(rootId) ?? node;
  }

  // ------------------------------------------------------------------------------------------- Codex

  private async spawnCodex(req: SpawnRequest): Promise<AgentNode> {
    // The app's Codex profile must be signed in with ChatGPT; otherwise the agent does not start (no fallback to ~/.codex).
    const why = await this.o.codexProfile.refusal();
    if (why) { this.o.onCodexSignedOut?.(req.projectId); throw new SpawnRefused('codex_signed_out', why); }
    const rootId = newId('ag_');
    const store = this.o.store;
    const node = store.begin({
      id: rootId, projectId: req.projectId, kind: req.kind, harness: 'codex', name: req.name, role: req.role ?? null,
      modelRequested: req.model ?? null, effortRequested: req.effort ?? null, taskLabel: req.taskLabel, ticketId: req.ticketId ?? null, ticketAttempt: req.ticketAttempt ?? null, ticketOutput: req.ticketOutput ?? null,
      worktreePath: req.worktreePath ?? null, branch: req.branch ?? null, cwd: req.cwd,
    });
    const proc = new CodexAppServer(this.o.codexBin, this.o.codexBinArgs ?? [], req.cwd, this.o.codexProfile.home);
    const l: Live = { harness: 'codex', projectId: req.projectId, proc, effort: req.effort, outputSchema: req.outputSchema };
    this.live.set(rootId, l);
    proc.onNotification = (method, params) => {
      store.ingest(rootId, req.projectId, 'codex', method, params);
      if (method === 'turn/started' && params.threadId === proc.threadId) l.turnId = params.turn?.id;
      if (method === 'turn/completed' && params.threadId === proc.threadId) l.turnId = undefined;
    };
    void proc.exited.then(({ code, signal }) => {
      this.live.delete(rootId);
      store.ingest(rootId, req.projectId, 'al', 'exit', { code, signal, stderrTail: proc.stderr.slice(-2000) });
      store.forget(rootId);
    });
    try {
      const res = await proc.open({
        cwd: req.cwd, model: req.model, sandbox: req.profile === 'worktree_write' ? 'workspace-write' : 'read-only',
        developerInstructions: req.systemPrompt,
      });
      store.ingest(rootId, req.projectId, 'al', 'session', { sessionId: res?.thread?.id ?? null, model: res?.model ?? null, reasoningEffort: res?.reasoningEffort ?? null });
      if (!req.deferPrompt) {
        store.ingest(rootId, req.projectId, 'al', 'input', { from: 'app', text: req.prompt.length > MAX_INPUT_TEXT ? `${req.prompt.slice(0, MAX_INPUT_TEXT)}\n… (truncated)` : req.prompt });
        await proc.startTurn(req.prompt, req.effort, req.outputSchema);
      }
    } catch (e) {
      const msg = e instanceof CodexRefusal ? e.message : `codex did not start: ${(e as Error).message}${proc.stderr ? ` (${proc.stderr.trim().split('\n')[0]})` : ''}`;
      store.ingest(rootId, req.projectId, 'al', 'failed', { error: msg });
      await proc.close();
    }
    return store.node(rootId) ?? node;
  }

  // ------------------------------------------------------------------------------------------- control

  /**
   * Sends the next user message to a running root, recorded first as an `al`/`input` event (who sent it and the
   * text) so the transcript shows exactly what each agent was told. `from`: the app (briefs, findings, review
   * requests), the CTO (worker_message), or the owner (a message from the Work screen).
   */
  send(rootId: string, text: string, from: InputFrom = 'app'): boolean {
    const l = this.live.get(rootId);
    if (!l) return false;
    this.o.store.ingest(rootId, l.projectId, 'al', 'input', { from, text: text.length > MAX_INPUT_TEXT ? `${text.slice(0, MAX_INPUT_TEXT)}\n… (truncated)` : text });
    if (l.harness === 'claude_code') {
      return l.proc.write({ type: 'user', session_id: '', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text }] } });
    }
    void l.proc.startTurn(text, l.effort, l.outputSchema).catch(e => this.o.store.ingest(rootId, l.projectId, 'al', 'error', { error: (e as Error).message }));
    return true;
  }

  /** A Codex root with a turn in progress cannot take another message until it ends. */
  busy(rootId: string): boolean { const l = this.live.get(rootId); return !!l && l.harness === 'codex' && !!l.turnId; }

  /**
   * Stop: recorded first (with who asked), so the exit is read as 'stopped' (never as a failure). `owner` and `cto`
   * stops pause the agent's ticket in any active phase; the app's own housekeeping stops (`app`) do not.
   */
  async stop(rootId: string, by: StopBy = 'app'): Promise<boolean> {
    const l = this.live.get(rootId);
    if (!l) return false;
    this.o.store.ingest(rootId, l.projectId, 'al', 'stop_requested', { by });
    if (l.harness === 'claude_code') {
      try { await l.proc.control({ subtype: 'interrupt' }, 3000); } catch { /* closing anyway */ }
      await l.proc.close();
    } else {
      if (l.turnId) { try { await l.proc.interrupt(l.turnId); } catch { /* closing anyway */ } }
      await l.proc.close();
    }
    await (l.proc.exited);
    return true;
  }

  async stopAll(by: StopBy = 'app') { await Promise.all([...this.live.keys()].map(id => this.stop(id, by))); }
}
