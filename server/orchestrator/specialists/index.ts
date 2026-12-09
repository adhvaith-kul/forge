// The specialists (docs/ORCHESTRATOR.md §3.7b). Each role is enforced by the app, not by its title:
//
//   QA / test engineer   trigger: a new step ticket (or the CTO's qa_request), before any worker
//                        scope:   Edit/Write only under the test paths (permission rules) + an output path check
//                        input:   the step's acceptance criteria, linked approved spec (and design if it has a UI)
//                        output:  qa_report (every criterion covered or explained); the red check (tests fail on the base)
//                        then:    workers start from the QA commit and may not change its test files without the
//                                 CTO's audited approval (changes are undone and the worker told)
//   Security reviewer    a review rule (../reviewRules.ts): explicit path globs or the CTO's request; typed findings
//   Technical writer     trigger: merges of step tickets (batched); scope: docs paths only, no commands;
//                        output: docs_report citing the merges; its change is a docs ticket through check, review, merge
//
// Nothing here reads model prose: decisions come from typed reports, exit codes and git.
import { json, newId, nowIso, type Db } from '../../db/index.ts';
import type { Roadmap, Item as RoadmapItem } from '../../core/roadmap.ts';
import { untrusted } from '../../core/tools.ts';
import type { AgentStore } from '../store.ts';
import type { AgentSupervisor } from '../supervisor.ts';
import { SpawnRefused } from '../supervisor.ts';
import type { Tickets, Ticket, Attempt } from '../tickets.ts';
import type { TicketEvent } from '../attempts.ts';
import type { Worktrees, Worktree } from '../worktrees.ts';
import type { GateResult } from '../gating.ts';
import type { AgentNode, Harness, StoredEvent } from '../types.ts';
import type { OrchSettingsStore } from '../settings.ts';
import type { TicketController, OutputRow, SpecialistHooks } from '../controller.ts';
import type { CtoEventKind } from '../cto/memory.ts';
import { matchesAny } from '../glob.ts';
import { runSandboxed, sandboxAvailable, type CheckRun } from '../sandbox.ts';
import { DOCS_REPORT, DOCS_REPORT_SCHEMA, QA_REPORT, QA_REPORT_SCHEMA, validateDocsReport, validateQaReport, type DocsReport, type QaReport } from '../contracts.ts';
import { QA_SYSTEM_PROMPT, WRITER_SYSTEM_PROMPT } from './prompts.ts';

type J = Record<string, any>;

/** Turns a specialist gets to meet its contract (report missing or invalid, tests not failing) before its run fails. */
export const MAX_QA_TURNS = 3;
/** Times a worker's output may be undone for changing the QA tests (or a writer's for a missing report) before the attempt fails. */
export const MAX_GUARD_RESENDS = 3;
/** Merges landing within this window are documented by one writer run (the same fixed window as the CTO's batching). */
export const WRITER_BATCH_MS = 10_000;
const WRITER_DIFF_BYTES = 60_000;

export type QaStatus = 'running' | 'red' | 'satisfied' | 'failed' | 'cancelled' | 'skipped';
export interface QaRun {
  id: string; ticketId: string; projectId: string; status: QaStatus; nodeId: string | null; worktreePath: string | null; branch: string | null;
  gitDir: string | null; baseSha: string | null; commitSha: string | null; testFiles: string[]; report: QaReport | null;
  baseCheck: CheckRun[] | null; redCheck: CheckRun[] | null; turns: number; error: string | null; reason: string | null; createdAt: string; endedAt: string | null;
}
const mapRun = (r: J): QaRun => ({ id: r.id, ticketId: r.ticket_id, projectId: r.project_id, status: r.status, nodeId: r.node_id, worktreePath: r.worktree_path,
  branch: r.branch, gitDir: r.git_dir, baseSha: r.base_sha, commitSha: r.commit_sha, testFiles: json(r.test_files, []), report: json(r.report, null),
  baseCheck: json(r.base_check, null), redCheck: json(r.red_check, null), turns: r.turns, error: r.error, reason: r.reason, createdAt: r.created_at, endedAt: r.ended_at });
export interface TestChange { id: string; ticketId: string; paths: string[]; reason: string; approvedBy: string; turnId: string | null; createdAt: string }

export type WorkerGate = { ok: true; baseRef?: string; note?: string } | { ok: false; code: 'qa_pending' | 'qa_failed' | 'qa_missing'; message: string };
export type WriterResult = { ok: true; nodeId: string; attempt: number; branch: string; worktree: string } | { ok: false; code: string; message: string };

export interface SpecialistsOptions {
  db: Db;
  tickets: Tickets;
  roadmap: Roadmap;
  agents: AgentStore;
  supervisor: AgentSupervisor;
  worktrees: Worktrees;
  settings: OrchSettingsStore;
  dataDir: string;
  gate: (h: Harness) => GateResult;
  repoFor: (projectId: string) => { clonePath: string; syncedSha: string | null; branch: string | null } | undefined;
  controller: () => TicketController | undefined;
  notify: (projectId: string, kind: CtoEventKind, payload: Record<string, unknown>, dedupeKey: string) => void;
  /** The item's linked spec sections (approved versions), rendered for the QA engineer and the writer. */
  specContext: (item: RoadmapItem) => string;
  /** The item's approved design (document + bound mockups), for UI steps. */
  designContext: (item: RoadmapItem) => string;
  /** The writer's batching window (tests use a short one). */
  writerBatchMs?: number;
  /** Optional provider fallback when a specialist hits a usage or rate limit. */
  fallback?: (failed: Harness, tried: ReadonlySet<Harness>) => Promise<{ harness: Harness; model: string; effort: string | null } | null>;
}

export class Specialists implements SpecialistHooks {
  private readonly o: SpecialistsOptions;
  private readonly chains = new Map<string, Promise<unknown>>();
  /** QA run id → its validated report (the latest qa_report call). */
  private readonly qaReports = new Map<string, QaReport>();
  private readonly lastMessage = new Map<string, string>();
  /** `${ticketId}:${attempt}` → the writer's validated docs report for the current output. */
  private readonly docsReports = new Map<string, DocsReport>();
  /** `${ticketId}:${attempt}:${output}` → how many times the output was sent back by guardOutput. */
  private readonly resends = new Map<string, number>();
  /** projectId → merges waiting for the writer (one run per batch). */
  private readonly pendingMerges = new Map<string, { sources: { ticketId: string; mergeCommit: string }[]; timer: NodeJS.Timeout }>();
  /** ticketId → harnesses already tried in the current QA cycle (for failover). */
  private readonly qaTried = new Map<string, Set<Harness>>();
  private closed = false;

  constructor(o: SpecialistsOptions) {
    this.o = o;
    o.tickets.createListeners.push(t => { if (t.kind === 'step') this.chain(t.id, () => this.autoQa(t.id)); });
    o.tickets.effectListeners.push((t, _fx, event) => this.onTicketEvent(t, event));
    o.agents.eventListeners.push(ev => queueMicrotask(() => this.onAgentEvent(ev)));
  }

  close() { this.closed = true; for (const p of this.pendingMerges.values()) clearTimeout(p.timer); this.pendingMerges.clear(); }

  /** Waits for every queued step (tests). */
  async idle() { while (this.chains.size) await Promise.all([...this.chains.values()]); }

  private chain(key: string, fn: () => Promise<unknown> | unknown) {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(() => (this.closed ? undefined : fn())).catch(e => { if (!this.closed) this.problem(key, (e as Error).message); });
    this.chains.set(key, next);
    void next.finally(() => { if (this.chains.get(key) === next) this.chains.delete(key); });
    return next;
  }

  private problem(ticketId: string, message: string) {
    const t = this.o.tickets.get(ticketId);
    if (!t) return;
    const run = this.latestRun(ticketId);
    if (run?.status === 'running') this.endRun(run.id, 'failed', { error: `App error: ${message}` });
    this.o.notify(t.projectId, 'qa_failed', { ticketId, reason: `App error: ${message}` }, `qa_problem:${ticketId}:${newId('x')}`);
  }

  // ------------------------------------------------------------------------------------------- records

  runs(ticketId: string): QaRun[] { return this.o.db.prepare('SELECT * FROM qa_runs WHERE ticket_id=? ORDER BY created_at, rowid').all(ticketId).map(r => mapRun(r as J)); }
  run(id: string): QaRun | undefined { const r = this.o.db.prepare('SELECT * FROM qa_runs WHERE id=?').get(id); return r ? mapRun(r as J) : undefined; }
  latestRun(ticketId: string): QaRun | undefined { return this.runs(ticketId).at(-1); }
  /** The QA run whose tests the ticket's workers build on (the latest red or satisfied run). */
  activeTests(ticketId: string): QaRun | undefined { return this.runs(ticketId).filter(r => r.status === 'red' || r.status === 'satisfied').at(-1); }
  testChanges(ticketId: string): TestChange[] {
    return this.o.db.prepare('SELECT * FROM qa_test_changes WHERE ticket_id=? ORDER BY created_at, rowid').all(ticketId)
      .map((r: any) => ({ id: r.id, ticketId: r.ticket_id, paths: json(r.paths, []), reason: r.reason, approvedBy: r.approved_by, turnId: r.turn_id, createdAt: r.created_at }));
  }

  private updateRun(id: string, patch: Partial<Record<'status' | 'node_id' | 'worktree_path' | 'branch' | 'git_dir' | 'base_sha' | 'commit_sha' | 'test_files' | 'report' | 'base_check' | 'red_check' | 'turns' | 'error' | 'ended_at', unknown>>) {
    const keys = Object.keys(patch);
    if (!keys.length) return;
    this.o.db.prepare(`UPDATE qa_runs SET ${keys.map(k => `${k}=?`).join(', ')} WHERE id=?`).run(...keys.map(k => (patch as J)[k] as never), id);
  }

  private endRun(id: string, status: Exclude<QaStatus, 'running'>, extra: { error?: string } = {}) {
    this.updateRun(id, { status, ended_at: nowIso(), ...(extra.error ? { error: extra.error } : {}) });
  }

  // ------------------------------------------------------------------------------------------- QA: start

  /** A new step ticket: QA starts when the owner's setting has it on. */
  private async autoQa(ticketId: string) {
    const t = this.o.tickets.get(ticketId);
    if (!t) return;
    if (!this.o.settings.get(t.projectId).specialists.qa.enabled) return;
    const r = await this.startQa(t, 'auto');
    if (!r.ok) {
      // Recorded as a failed run so the gate and the CTO see why (the CTO can retry with qa_request or start without QA, with a reason).
      const id = newId('qa_');
      this.o.db.prepare('INSERT INTO qa_runs (id, ticket_id, project_id, status, error, created_at, ended_at) VALUES (?,?,?,?,?,?,?)')
        .run(id, t.id, t.projectId, 'failed', r.message, nowIso(), nowIso());
      this.o.notify(t.projectId, 'qa_failed', { ticketId: t.id, title: t.title, reason: r.message }, `qa_failed:${id}`);
    }
  }

  /** The CTO's explicit request (qa_request): a new QA run for a ticket that has no worker running. */
  requestQa(projectId: string, ticketId: string): Promise<{ ok: true; runId: string } | { ok: false; message: string }> {
    const t = this.o.tickets.get(ticketId);
    if (!t || t.projectId !== projectId) return Promise.resolve({ ok: false, message: `Ticket ${ticketId} not found in this project.` });
    return this.chain(t.id, () => this.startQa(t, 'cto')) as Promise<{ ok: true; runId: string } | { ok: false; message: string }>;
  }

  private async startQa(
    t0: Ticket,
    _by: 'auto' | 'cto',
    override?: { harness: Harness; model: string; effort: string | null; tried: Set<Harness> },
  ): Promise<{ ok: true; runId: string } | { ok: false; message: string }> {
    const t = this.o.tickets.get(t0.id)!;
    if (t.kind !== 'step') return { ok: false, message: 'QA writes acceptance tests for roadmap steps, not docs tickets.' };
    if (!['open', 'cto_revision'].includes(t.state.phase)) return { ok: false, message: `Ticket ${t.id} is ${t.state.phase.replace('_', ' ')}; QA runs before a worker starts (open, or after a failed attempt).` };
    if (this.latestRun(t.id)?.status === 'running') return { ok: false, message: 'A QA run is already in progress for this ticket.' };
    if (!override) this.qaTried.delete(t.id);
    const s = this.o.settings.get(t.projectId);
    const item = this.o.roadmap.item(t.roadmapItemId);
    if (!item?.acceptance.length) return { ok: false, message: `The roadmap step "${item?.title ?? t.title}" has no acceptance criteria, so there is nothing to test.` };
    if (!s.checkCommands.length) return { ok: false, message: 'No check commands are configured, so the app cannot run the tests (the red check needs them).' };
    const repo = this.o.repoFor(t.projectId);
    if (!repo?.syncedSha) return { ok: false, message: 'No project repository is set, or it was never cloned.' };
    const sb = sandboxAvailable();
    if (!sb.ok) return { ok: false, message: sb.reason };
    const tried = override?.tried ?? new Set<Harness>();
    let harness: Harness = override?.harness ?? (s.specialists.qa.kind === 'gpt' ? 'codex' : 'claude_code');
    let qaModel = override?.model ?? s.specialists.qa.model;
    let qaEffort = override ? (override.effort ?? undefined) : (s.specialists.qa.effort ?? undefined);
    const g = this.o.gate(harness);
    if (!g.allowed) {
      tried.add(harness);
      const fb = this.o.fallback ? await this.o.fallback(harness, tried).catch(() => null) : null;
      if (!fb) return { ok: false, message: `${harness === 'codex' ? 'ChatGPT' : 'Claude'} reports a usage limit: ${g.reason ?? ''}`.trim() };
      harness = fb.harness;
      qaModel = fb.model;
      qaEffort = fb.effort ?? undefined;
    }
    this.qaTried.set(t.id, tried);
    const controller = this.o.controller();
    if (!controller) return { ok: false, message: 'The ticket procedure is not available.' };
    let base = repo.syncedSha;
    try { base = (await controller.base(t.projectId))?.tip ?? repo.syncedSha; } catch { /* the synced commit */ }

    const id = newId('qa_');
    const n = this.runs(t.id).length + 1;
    this.o.db.prepare('INSERT INTO qa_runs (id, ticket_id, project_id, status, base_sha, created_at) VALUES (?,?,?,?,?,?)').run(id, t.id, t.projectId, 'running', base, nowIso());
    // 1. The check commands must pass on the base alone; otherwise "the new tests fail" would prove nothing.
    let baseCheck: CheckRun[];
    try {
      baseCheck = await this.o.worktrees.withScratch(repo.clonePath, t.projectId, `${id}-base`, base, dir => this.runChecks(t.projectId, dir));
    } catch (e) { this.endRun(id, 'failed', { error: `Could not check the base: ${(e as Error).message}` }); return { ok: false, message: `Could not check the base: ${(e as Error).message}` }; }
    this.updateRun(id, { base_check: JSON.stringify(baseCheck) });
    if (!passed(baseCheck)) {
      const bad = baseCheck.at(-1)!;
      const msg = `The check commands already fail on the base (${bad.command} exited with ${bad.exitCode ?? 'no code'}${bad.timedOut ? ', timed out' : ''}), so new tests cannot be shown to fail for the right reason. Fix the base first.`;
      this.endRun(id, 'failed', { error: msg });
      return { ok: false, message: msg };
    }
    // 2. The QA engineer's own worktree and branch, from the base the implementation will start from.
    let wt: Worktree;
    try { wt = await this.o.worktrees.createNamed({ repoPath: repo.clonePath, projectId: t.projectId, name: `${t.id}-qa-${n}`, baseRef: base }); }
    catch (e) { this.endRun(id, 'failed', { error: (e as Error).message }); return { ok: false, message: `Could not create the QA worktree: ${(e as Error).message}` }; }
    this.updateRun(id, { worktree_path: wt.path, branch: wt.branch, git_dir: wt.gitDir });
    const isTest = (p: string) => matchesAny(p, s.specialists.qa.testGlobs) !== undefined;
    const tools = harness === 'claude_code'
      ? controller.agentTools([QA_REPORT], async call => {
        if (call.name !== QA_REPORT.name) return { callId: call.id, output: `Unknown tool ${call.name}.`, isError: true };
        try { this.qaReports.set(id, validateQaReport(call.arguments, item.acceptance.length, isTest)); return { callId: call.id, output: 'Report recorded. End your turn; the app commits your tests and runs them.' }; }
        catch (e) { return { callId: call.id, output: `Not recorded: ${(e as Error).message}`, isError: true }; }
      })
      : null;
    const prompt = this.qaPrompt(t, item, s.checkCommands, s.specialists.qa.testGlobs, harness);
    let node: AgentNode;
    try {
      node = await this.o.supervisor.spawn({
        projectId: t.projectId, kind: 'worker', harness, name: `QA · ${t.id}`, role: 'qa', model: qaModel, effort: qaEffort,
        taskLabel: `Acceptance tests: ${t.title}`, ticketId: t.id, worktreePath: wt.path, branch: wt.branch, cwd: wt.path, prompt, profile: 'worktree_write',
        ...(harness === 'claude_code'
          ? {
            bashAllow: s.checkCommands.map(c => `Bash(${c})`),
            sandbox: controller.sandboxFor(t.projectId, wt.path),
            writeScope: s.specialists.qa.testGlobs,
            mcp: { configFile: tools!.configFile, tools: tools!.toolNames },
            maxTurns: s.workerMaxTurns ?? undefined,
            systemPrompt: `${QA_SYSTEM_PROMPT}\nThe commands you may run are exactly: ${s.checkCommands.map(c => `\`${c}\``).join(', ')}. Change files only with Edit and Write.`,
          }
          : {
            outputSchema: QA_REPORT_SCHEMA as J,
            systemPrompt: `${QA_SYSTEM_PROMPT}\nThe commands you may run are exactly: ${s.checkCommands.map(c => `\`${c}\``).join(', ')}.\nReturn your final answer as JSON matching the qa_report schema (tests, criteriaCovered, notCovered, alreadySatisfied).`,
          }),
        deferPrompt: true,
      });
    } catch (e) {
      tools?.cleanup();
      await this.o.worktrees.discard(repo.clonePath, wt).catch(() => {});
      const why = e instanceof SpawnRefused ? e.message : (e as Error).message;
      this.endRun(id, 'failed', { error: why });
      return { ok: false, message: `The QA engineer did not start: ${why}` };
    }
    tools?.track(node.id);
    this.updateRun(id, { node_id: node.id });
    if (node.state === 'failed' || !this.o.supervisor.send(node.id, prompt)) {
      this.endRun(id, 'failed', { error: node.error ?? 'The QA engineer ended before its first message.' });
      await this.removeWorktree(this.run(id)!);
      return { ok: false, message: `The QA engineer did not start: ${node.error ?? 'it ended before its first message'}` };
    }
    return { ok: true, runId: id };
  }

  private qaPrompt(t: Ticket, item: RoadmapItem, commands: string[], testGlobs: string[], harness: Harness): string {
    return [
      `# Acceptance tests for ticket ${t.id}: ${t.title}`,
      untrusted('roadmap', [`${item.level}: ${item.title}`, item.summary ? `Summary: ${item.summary}` : '', 'Acceptance criteria:',
        ...item.acceptance.map((a, i) => `${i + 1}. ${a}`)].filter(Boolean).join('\n')),
      `## The approved spec\n${this.o.specContext(item)}`,
      item.hasUi ? `## The approved design\n${this.o.designContext(item)}` : '',
      `## Rules\n- You may change only files matching: ${testGlobs.map(g => `\`${g}\``).join(', ')}.\n- Run: ${commands.map(c => `\`${c}\``).join(', ')}. Your new tests must fail on this code.\n- ${harness === 'codex' ? 'Finish with JSON matching the qa_report schema' : 'Finish with qa_report'}: criteria are numbered 1–${item.acceptance.length}.`,
    ].filter(Boolean).join('\n\n');
  }

  private async runChecks(projectId: string, dir: string): Promise<CheckRun[]> {
    const s = this.o.settings.get(projectId);
    const out: CheckRun[] = [];
    for (const c of s.checkCommands) {
      const r = await runSandboxed(c, { worktree: dir, dataDir: this.o.dataDir, readable: s.readablePaths });
      out.push(r);
      if (r.exitCode !== 0) break;
    }
    return out;
  }

  // ------------------------------------------------------------------------------------------- QA: the agent's turns

  private onAgentEvent(ev: StoredEvent) {
    if (this.closed) return;
    if (ev.type === 'codex' && ev.subtype === 'item/completed') {
      const it = (ev.payload.item ?? {}) as J;
      if (it.type === 'agentMessage' && typeof it.text === 'string') this.lastMessage.set(`${ev.rootId}:${ev.payload.threadId}`, it.text);
      return;
    }
    const turnEnd = ev.type === 'result' || (ev.type === 'codex' && ev.subtype === 'turn/completed');
    const exit = ev.type === 'al' && (ev.subtype === 'exit' || ev.subtype === 'failed');
    if (!turnEnd && !exit) return;
    const r = this.o.db.prepare("SELECT id, ticket_id FROM qa_runs WHERE node_id=? AND status='running'").get(ev.rootId) as { id: string; ticket_id: string } | undefined;
    if (!r) return;
    if (exit) { this.chain(r.ticket_id, () => this.qaExited(r.id)); return; }
    if (ev.type === 'codex') {
      const node = this.o.agents.node(ev.rootId);
      if (!node || ev.payload.threadId !== node.sessionId) return;
      const turn = (ev.payload.turn ?? {}) as J;
      if (turn.status === 'interrupted') return;
      if (turn.status === 'failed') {
        const msg = String(turn.error?.message ?? 'The QA engineer turn failed.');
        const isUsage = turn.error?.codexErrorInfo === 'usageLimitExceeded' || /usage limit|rate limit|429/i.test(msg);
        const why = isUsage ? 'ChatGPT reported a usage limit during the QA run.' : msg;
        this.chain(r.ticket_id, () => isUsage ? this.failoverOrFailQa(r.id, r.ticket_id, node.harness, why) : this.failRun(r.id, why));
        return;
      }
      const key = `${ev.rootId}:${ev.payload.threadId}`;
      const text = this.lastMessage.get(key) ?? '';
      this.lastMessage.delete(key);
      const t = this.o.tickets.get(r.ticket_id);
      const item = t ? this.o.roadmap.item(t.roadmapItemId) : undefined;
      const s = t ? this.o.settings.get(t.projectId) : undefined;
      if (t && item && s) {
        try {
          const isTest = (p: string) => matchesAny(p, s.specialists.qa.testGlobs) !== undefined;
          this.qaReports.set(r.id, validateQaReport(JSON.parse(text), item.acceptance.length, isTest));
        } catch {
          // qaTurnEnded will ask the agent to return a valid report.
        }
      }
      this.chain(r.ticket_id, () => this.qaTurnEnded(r.id));
      return;
    }
    const p = ev.payload as J;
    if (p.subtype !== 'success' && p.subtype !== 'error_max_turns') {
      const isUsage = p.api_error_status === 429;
      const why = isUsage ? 'Claude reported a usage limit during the QA run.' : `The QA engineer's turn ended with an error (${String(p.subtype ?? 'error')}).`;
      const node = this.o.agents.node(ev.rootId);
      this.chain(r.ticket_id, () => isUsage && node
        ? this.failoverOrFailQa(r.id, r.ticket_id, node.harness, why)
        : this.failRun(r.id, why));
      return;
    }
    this.chain(r.ticket_id, () => this.qaTurnEnded(r.id));
  }

  private async qaExited(runId: string) {
    const run = this.run(runId);
    if (run?.status === 'running') await this.failRun(runId, 'The QA engineer\'s process ended before it finished.');
  }

  private async qaTurnEnded(runId: string) {
    const run = this.run(runId);
    if (!run || run.status !== 'running' || !run.worktreePath || !run.gitDir || !run.baseSha) return;
    const t = this.o.tickets.get(run.ticketId)!;
    const s = this.o.settings.get(t.projectId);
    const wt = { path: run.worktreePath, gitDir: run.gitDir };
    const again = async (message: string, failure: string) => {
      const turns = run.turns + 1;
      this.updateRun(runId, { turns });
      if (turns >= MAX_QA_TURNS || !run.nodeId || !this.o.supervisor.send(run.nodeId, message)) return this.failRun(runId, failure);
    };
    // Scope: only test files may change (the permission rules allow nothing else; this is the app's own check).
    const changed = await this.o.worktrees.changedSince(wt, run.baseSha);
    const outside = changed.filter(p => matchesAny(p, s.specialists.qa.testGlobs) === undefined);
    if (outside.length) return this.failRun(runId, `The QA run changed files outside the test paths: ${outside.join(', ')}. Its work was discarded.`);
    const report = this.qaReports.get(runId);
    if (!report) return again('You ended your turn without a valid qa_report. Finish the tests, then call qa_report (every acceptance criterion covered or listed in notCovered).', 'The QA engineer ended without a valid qa_report.');
    const missing = [...new Set(report.tests.map(x => x.file))].filter(f => !changed.includes(f));
    if (missing.length) {
      return again(`Your report names test files you did not create or change: ${missing.join(', ')}. Write those tests, or correct the report, then call qa_report again.`,
        `The QA report names test files that were not written: ${missing.join(', ')}.`);
    }
    const sha = await this.o.worktrees.commitOutput(wt, `Assembly Line: acceptance tests for ticket ${t.id}`);
    // The red check: base + the new tests. They must fail, unless every covered criterion is reported as already satisfied.
    const red = await this.runChecks(t.projectId, run.worktreePath);
    this.updateRun(runId, { commit_sha: sha, report: JSON.stringify(report), red_check: JSON.stringify(red) });
    let status: 'red' | 'satisfied';
    if (!passed(red)) status = 'red';
    else if (report.criteriaCovered.length && report.criteriaCovered.every(c => report.alreadySatisfied.some(a => a.index === c))) status = 'satisfied';
    else {
      return again('Your tests pass on the current code, so they do not show the step is missing. Make them fail until the step is implemented as specified, or list criteria the code already meets in alreadySatisfied; then call qa_report again.',
        'The QA tests pass without any implementation (the red check failed) and no criterion was reported as already satisfied.');
    }
    const repo = this.o.repoFor(t.projectId);
    const testFiles = repo ? await this.o.worktrees.changedBetween(repo.clonePath, run.baseSha, sha) : changed;
    this.updateRun(runId, { status, test_files: JSON.stringify(testFiles), ended_at: nowIso() });
    this.qaReports.delete(runId);
    if (run.nodeId && this.o.supervisor.isRunning(run.nodeId)) await this.o.supervisor.stop(run.nodeId);
    await this.removeWorktree(this.run(runId)!);
    this.o.notify(t.projectId, 'qa_ready', {
      ticketId: t.id, title: t.title, status, commitSha: sha, testFiles, tests: report.tests.length, criteriaCovered: report.criteriaCovered,
      notCovered: report.notCovered, alreadySatisfied: report.alreadySatisfied,
      redCheck: red.map(r => ({ command: r.command, exitCode: r.exitCode })),
    }, `qa_ready:${runId}`);
  }

  private async failoverOrFailQa(runId: string, ticketId: string, failedHarness: Harness, reason: string) {
    const run = this.run(runId);
    if (!run || run.status !== 'running') return;
    if (this.o.fallback) {
      const tried = this.qaTried.get(ticketId) ?? new Set<Harness>();
      tried.add(failedHarness);
      this.qaTried.set(ticketId, tried);
      const fb = await this.o.fallback(failedHarness, tried).catch(() => null);
      if (fb) {
        this.endRun(runId, 'cancelled', { error: reason });
        this.qaReports.delete(runId);
        if (run.nodeId && this.o.supervisor.isRunning(run.nodeId)) await this.o.supervisor.stop(run.nodeId);
        const repo = this.o.repoFor(run.projectId);
        if (repo && run.worktreePath && run.branch) await this.o.worktrees.discard(repo.clonePath, { path: run.worktreePath, branch: run.branch, baseSha: run.baseSha ?? '' }).catch(() => {});
        const t = this.o.tickets.get(ticketId);
        if (t) {
          const restarted = await this.startQa(t, 'auto', { harness: fb.harness, model: fb.model, effort: fb.effort, tried });
          if (restarted.ok) return;
        }
      }
    }
    await this.failRun(runId, reason);
  }

  private async failRun(runId: string, reason: string) {
    const run = this.run(runId);
    if (!run || run.status !== 'running') return;
    this.endRun(runId, 'failed', { error: reason });
    this.qaReports.delete(runId);
    if (run.nodeId && this.o.supervisor.isRunning(run.nodeId)) await this.o.supervisor.stop(run.nodeId);
    const repo = this.o.repoFor(run.projectId);
    if (repo && run.worktreePath && run.branch) await this.o.worktrees.discard(repo.clonePath, { path: run.worktreePath, branch: run.branch, baseSha: run.baseSha ?? '' }).catch(() => {});
    const t = this.o.tickets.get(run.ticketId);
    this.o.notify(run.projectId, 'qa_failed', { ticketId: run.ticketId, title: t?.title, reason }, `qa_failed:${runId}`);
  }

  private async removeWorktree(run: QaRun) {
    const repo = this.o.repoFor(run.projectId);
    if (repo && run.worktreePath) await this.o.worktrees.remove(repo.clonePath, run.worktreePath).catch(() => {});
  }

  // ------------------------------------------------------------------------------------------- QA: the worker gate and the tests' protection

  /**
   * Before a worker starts on a step ticket: with QA on, the acceptance tests must be ready (red or satisfied) and the
   * worker starts from their commit. The CTO may start without them only with an explicit reason (recorded).
   */
  workerGate(t: Ticket, withoutQaReason?: string): WorkerGate {
    const tests = this.activeTests(t.id);
    const latest = this.latestRun(t.id);
    if (latest?.status === 'running') return { ok: false, code: 'qa_pending', message: 'The QA engineer is still writing this ticket\'s acceptance tests. You are woken with qa_ready when they are done.' };
    if (tests?.commitSha) return { ok: true, baseRef: tests.commitSha, note: `The worker starts from the QA tests (${tests.testFiles.length} files, ${tests.status}).` };
    // QA off: workers start as before (an explicit qa_request's tests are still used when they exist, above).
    if (!this.o.settings.get(t.projectId).specialists.qa.enabled) return { ok: true };
    if (withoutQaReason?.trim()) {
      this.o.db.prepare('INSERT INTO qa_runs (id, ticket_id, project_id, status, reason, created_at, ended_at) VALUES (?,?,?,?,?,?,?)')
        .run(newId('qa_'), t.id, t.projectId, 'skipped', withoutQaReason.trim().slice(0, 2000), nowIso(), nowIso());
      return { ok: true, note: 'Started without QA tests (your reason is recorded).' };
    }
    if (latest?.status === 'failed') return { ok: false, code: 'qa_failed', message: `QA failed for this ticket: ${latest.error ?? 'unknown reason'} Retry with qa_request, or pass without_qa_reason to start the worker without acceptance tests.` };
    return { ok: false, code: 'qa_missing', message: 'This ticket has no QA tests yet. Start them with qa_request, or pass without_qa_reason to start the worker without them.' };
  }

  /** The CTO lets a worker change specific QA test files (audited, with a reason). */
  approveTestChange(projectId: string, ticketId: string, paths: string[], reason: string, by: 'cto' | 'owner', turnId: string | null): string {
    const t = this.o.tickets.get(ticketId);
    if (!t || t.projectId !== projectId) throw new Error(`Ticket ${ticketId} not found in this project.`);
    const tests = this.activeTests(t.id);
    if (!tests) throw new Error('This ticket has no QA tests.');
    if (!reason.trim()) throw new Error('A reason is required.');
    const unknown = paths.filter(p => !tests.testFiles.includes(p));
    if (!paths.length || unknown.length) throw new Error(`Only the QA test files can be approved: ${tests.testFiles.join(', ')}${unknown.length ? ` (not QA files: ${unknown.join(', ')})` : ''}.`);
    this.o.db.prepare('INSERT INTO qa_test_changes (id, ticket_id, paths, reason, approved_by, turn_id, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(newId('qtc_'), t.id, JSON.stringify(paths), reason.trim().slice(0, 2000), by, turnId, nowIso());
    return `The worker may now change ${paths.join(', ')} (recorded with your reason).`;
  }

  async guardOutput(t: Ticket, a: Attempt): Promise<{ action: 'ok' } | { action: 'resend'; message: string } | { action: 'fail'; reason: string }> {
    if (!a.worktreePath || !a.gitDir || !a.baseSha) return { action: 'ok' };
    const wt = { path: a.worktreePath, gitDir: a.gitDir };
    const key = `${t.id}:${a.number}:${t.state.output}`;
    const resend = (message: string, failure: string): { action: 'resend'; message: string } | { action: 'fail'; reason: string } => {
      const n = (this.resends.get(key) ?? 0) + 1;
      this.resends.set(key, n);
      return n >= MAX_GUARD_RESENDS ? { action: 'fail', reason: failure } : { action: 'resend', message };
    };
    if (t.kind === 'docs') {
      const s = this.o.settings.get(t.projectId);
      const changed = await this.o.worktrees.changedSince(wt, a.baseSha);
      const outside = changed.filter(p => matchesAny(p, s.specialists.writer.docsGlobs) === undefined);
      if (outside.length) return { action: 'fail', reason: `The writer changed files outside the documentation paths: ${outside.join(', ')}.` };
      if (!this.docsReports.get(`${t.id}:${a.number}`) && a.workerNodeId) {
        const node = this.o.agents.node(a.workerNodeId);
        if (node?.harness === 'codex') {
          const rows = this.o.db.prepare("SELECT payload FROM agent_events WHERE root_id=? AND type='codex' AND subtype='item/completed' ORDER BY seq DESC LIMIT 20")
            .all(a.workerNodeId) as { payload: string }[];
          for (const row of rows) {
            const p = json(row.payload, {} as J);
            if (p.threadId === node.sessionId && p.item?.type === 'agentMessage' && typeof p.item?.text === 'string') {
              try {
                const merges = t.docsSources.map(x => x.mergeCommit);
                const isDocs = (path: string) => matchesAny(path, s.specialists.writer.docsGlobs) !== undefined;
                this.docsReports.set(`${t.id}:${a.number}`, validateDocsReport(JSON.parse(p.item.text), merges, isDocs));
              } catch { /* resend below */ }
              break;
            }
          }
        }
      }
      if (!this.docsReports.get(`${t.id}:${a.number}`)) {
        return resend('You ended your turn without a valid docs_report. Call docs_report with the files you changed and the merge commits they describe, then end your turn.',
          'The writer ended its turns without a valid docs_report.');
      }
      return { action: 'ok' };
    }
    const tests = this.activeTests(t.id);
    if (!tests?.commitSha || !tests.testFiles.length) return { action: 'ok' };
    const approved = new Set(this.testChanges(t.id).flatMap(c => c.paths));
    const touched = (await this.o.worktrees.differFrom(wt, tests.commitSha, tests.testFiles)).filter(p => !approved.has(p));
    if (!touched.length) return { action: 'ok' };
    await this.o.worktrees.restorePaths(wt, tests.commitSha, touched);
    this.o.notify(t.projectId, 'qa_tests_protected', { ticketId: t.id, attempt: a.number, output: t.state.output, paths: touched }, `qa_protected:${key}:${newId('x')}`);
    return resend(`Your changes to the QA acceptance tests were undone: ${touched.join(', ')}. These tests define the step; make the implementation pass them as written. If a test is wrong, say so in your report and the CTO can approve a change. Then end your turn.`,
      `The worker kept changing the QA acceptance tests (${touched.join(', ')}) without approval.`);
  }

  outputRecorded(t: Ticket, out: OutputRow) {
    this.resends.delete(`${t.id}:${out.attempt}:${out.output}`);
    if (t.kind !== 'docs') return;
    const key = `${t.id}:${out.attempt}`;
    const report = this.docsReports.get(key);
    this.docsReports.delete(key);
    this.o.notify(t.projectId, 'writer_done', { ticketId: t.id, attempt: out.attempt, output: out.output, commitSha: out.commitSha, files: report?.files ?? [], citesCommits: report?.citesCommits ?? [] },
      `writer_done:${t.id}:${out.attempt}:${out.output}`);
  }

  // ------------------------------------------------------------------------------------------- the technical writer

  private onTicketEvent(t: Ticket, event: TicketEvent) {
    if (this.closed || event.type !== 'merged' || t.kind !== 'step') return; // docs merges never start the writer again
    const w = this.o.settings.get(t.projectId).specialists.writer;
    if (!w.enabled || !w.docsGlobs.length) return;
    const pending = this.pendingMerges.get(t.projectId);
    if (pending) { pending.sources.push({ ticketId: t.id, mergeCommit: event.mergeCommit }); return; }
    const timer = setTimeout(() => {
      const p = this.pendingMerges.get(t.projectId);
      this.pendingMerges.delete(t.projectId);
      if (p) this.chain(`writer:${t.projectId}`, () => this.startWriter(t.projectId, p.sources));
    }, this.o.writerBatchMs ?? WRITER_BATCH_MS);
    this.pendingMerges.set(t.projectId, { sources: [{ ticketId: t.id, mergeCommit: event.mergeCommit }], timer });
  }

  private async startWriter(projectId: string, sources: { ticketId: string; mergeCommit: string }[]) {
    const titles = sources.map(x => this.o.tickets.get(x.ticketId)?.title ?? x.ticketId);
    const t = this.o.tickets.createDocs(projectId, sources, `Docs: ${titles.join('; ')}`);
    const r = await this.writerAttempt(t, { type: 'start' }, 'app');
    if (!r.ok) {
      this.o.tickets.apply(t.id, { type: 'cancel' }, 'app');
      this.o.notify(projectId, 'writer_done', { ticketId: t.id, skipped: true, reason: r.message, merges: sources }, `writer_skipped:${t.id}`);
    }
  }

  /** Starts (attempt 1) or restarts after a failed attempt (the CTO's worker_spawn on a docs ticket) the writer on a docs ticket. */
  async writerAttempt(t0: Ticket, event: Extract<TicketEvent, { type: 'start' } | { type: 'cto_revised' }>, by: string): Promise<WriterResult> {
    const t = this.o.tickets.get(t0.id)!;
    if (t.kind !== 'docs') return { ok: false, code: 'invalid', message: 'Not a docs ticket.' };
    const s = this.o.settings.get(t.projectId);
    const repo = this.o.repoFor(t.projectId);
    const controller = this.o.controller();
    if (!repo?.syncedSha || !controller) return { ok: false, code: 'no_repository', message: 'No project repository is set, or it was never cloned.' };
    const sb = sandboxAvailable();
    if (!sb.ok) return { ok: false, code: 'sandbox_unavailable', message: sb.reason };
    let harness: Harness = s.specialists.writer.kind === 'gpt' ? 'codex' : 'claude_code';
    let writerModel = s.specialists.writer.model;
    let writerEffort = s.specialists.writer.effort ?? undefined;
    const g = this.o.gate(harness);
    if (!g.allowed) {
      const fb = this.o.fallback ? await this.o.fallback(harness, new Set([harness])).catch(() => null) : null;
      if (!fb) return { ok: false, code: 'rate_limited', message: g.reason ?? `${harness === 'codex' ? 'ChatGPT' : 'Claude'} reports a usage limit.` };
      harness = fb.harness;
      writerModel = fb.model;
      writerEffort = fb.effort ?? undefined;
    }
    const attempt = event.type === 'start' ? 1 : t.state.attempt + 1;
    let base = repo.syncedSha;
    try { base = (await controller.base(t.projectId))?.tip ?? repo.syncedSha; } catch { /* the synced commit */ }
    let wt: Worktree;
    try { wt = await this.o.worktrees.create({ repoPath: repo.clonePath, projectId: t.projectId, ticketId: t.id, attempt, baseRef: base }); }
    catch (e) { return { ok: false, code: 'invalid', message: `Could not create the worktree: ${(e as Error).message}` }; }
    const discard = () => this.o.worktrees.discard(repo.clonePath, wt).catch(() => {});
    const prompt = await this.writerPrompt(t, repo.clonePath, s.specialists.writer.docsGlobs, harness);
    const profile = this.workerProfile(t, attempt, wt, harness)!;
    const { cleanup, ...fields } = profile.fields;
    let node: AgentNode;
    try {
      node = await this.o.supervisor.spawn({
        projectId: t.projectId, kind: 'worker', harness, name: profile.name, role: profile.role, model: writerModel,
        effort: writerEffort, ticketAttempt: attempt, taskLabel: t.title, ticketId: t.id, worktreePath: wt.path, branch: wt.branch, cwd: wt.path,
        prompt, profile: 'worktree_write', systemPrompt: profile.systemPrompt, ...fields, deferPrompt: true,
      });
    } catch (e) { cleanup(); await discard(); return { ok: false, code: e instanceof SpawnRefused ? e.code : 'invalid', message: (e as Error).message }; }
    if (node.state === 'failed') { cleanup(); await discard(); return { ok: false, code: 'invalid', message: `The writer did not start: ${node.error ?? 'unknown error'}` }; }
    try {
      this.o.tickets.apply(t.id, event, by);
      this.o.tickets.recordAttempt(t.id, attempt, { workerNodeId: node.id, worktreePath: wt.path, branch: wt.branch, baseSha: wt.baseSha });
      controller.workerStarted(t.id, attempt, node, wt, { harness, model: writerModel, effort: writerEffort, prompt }, fields);
      if (!this.o.supervisor.send(node.id, prompt)) throw new Error('The writer ended before its first message.');
    } catch (e) {
      await this.o.supervisor.stop(node.id);
      await discard();
      return { ok: false, code: 'ticket_locked', message: (e as Error).message };
    }
    return { ok: true, nodeId: node.id, attempt, branch: wt.branch, worktree: wt.path };
  }

  workerProfile(t: Ticket, attempt: number, wt: { path: string }, harnessOverride?: Harness) {
    if (t.kind !== 'docs') return undefined;
    const s = this.o.settings.get(t.projectId);
    const controller = this.o.controller()!;
    const merges = t.docsSources.map(x => x.mergeCommit);
    const isDocs = (p: string) => matchesAny(p, s.specialists.writer.docsGlobs) !== undefined;
    const harness: Harness = harnessOverride ?? (s.specialists.writer.kind === 'gpt' ? 'codex' : 'claude_code');
    const key = `${t.id}:${attempt}`;
    if (harness === 'codex') {
      return {
        name: `Writer · ${t.id}-${attempt}`, role: 'writer',
        systemPrompt: `${WRITER_SYSTEM_PROMPT}\nYou may change only files matching: ${s.specialists.writer.docsGlobs.map(g => `\`${g}\``).join(', ')}.\nReturn your final answer as JSON matching the docs_report schema (files, citesCommits).`,
        fields: { outputSchema: DOCS_REPORT_SCHEMA as J, cleanup: () => {} },
      };
    }
    const tools = controller.agentTools([DOCS_REPORT], async call => {
      if (call.name !== DOCS_REPORT.name) return { callId: call.id, output: `Unknown tool ${call.name}.`, isError: true };
      try { this.docsReports.set(key, validateDocsReport(call.arguments, merges, isDocs)); return { callId: call.id, output: 'Report recorded. End your turn; the app commits your changes.' }; }
      catch (e) { return { callId: call.id, output: `Not recorded: ${(e as Error).message}`, isError: true }; }
    });
    return {
      name: `Writer · ${t.id}-${attempt}`, role: 'writer',
      systemPrompt: `${WRITER_SYSTEM_PROMPT}\nYou may change only files matching: ${s.specialists.writer.docsGlobs.map(g => `\`${g}\``).join(', ')}.`,
      fields: {
        bashAllow: [] as string[], sandbox: controller.sandboxFor(t.projectId, wt.path), writeScope: s.specialists.writer.docsGlobs,
        mcp: { configFile: tools.configFile, tools: tools.toolNames }, maxTurns: s.workerMaxTurns ?? undefined, cleanup: tools.cleanup,
      },
    };
  }

  private async writerPrompt(t: Ticket, clonePath: string, docsGlobs: string[], harness: Harness = 'claude_code'): Promise<string> {
    const parts: string[] = [`# Documentation update: ${t.title}`, `Ticket ${t.id}. Update the docs (${docsGlobs.map(g => `\`${g}\``).join(', ')}) for these merged changes:`];
    for (const src of t.docsSources) {
      const st = this.o.tickets.get(src.ticketId);
      const item = st ? this.o.roadmap.item(st.roadmapItemId) : undefined;
      let diff = '';
      try { diff = (await this.o.worktrees.diffText(clonePath, `${src.mergeCommit}^1`, src.mergeCommit, WRITER_DIFF_BYTES)).text; }
      catch (e) { diff = `(The diff could not be read: ${(e as Error).message})`; }
      parts.push([
        `## Merge ${src.mergeCommit} — ${st?.title ?? src.ticketId}`,
        item ? untrusted('roadmap', [`${item.level}: ${item.title}`, item.summary ? `Summary: ${item.summary}` : '', ...item.acceptance.map(a => `Acceptance: ${a}`)].filter(Boolean).join('\n')) : '',
        item ? `### Spec\n${this.o.specContext(item)}` : '',
        `### The change\n${untrusted('diff', diff)}`,
      ].filter(Boolean).join('\n\n'));
    }
    parts.push(`Finish each turn with ${harness === 'codex' ? 'JSON matching the docs_report schema' : 'docs_report'}, citing the merge commits above (${t.docsSources.map(s => s.mergeCommit.slice(0, 12)).join(', ')}).`);
    return parts.join('\n\n');
  }
}

const passed = (runs: CheckRun[]) => runs.length > 0 && runs.every(r => r.exitCode === 0);

/** The item's spec links rendered for a specialist: the linked document's approved version (the recorded one), and the section. */
export function renderSpecContext(item: { links: { type: string; ref: string; section?: string; version?: number }[] },
  deps: { get: (id: string) => { id: string; title: string; approvedVersionId: string | null } | undefined;
    versionByNumber: (id: string, n: number) => { number: number; status: string; content: string } | undefined;
    version: (id: string) => { number: number; status: string; content: string } | undefined;
    section: (md: string, path: string) => { path: string; text: string } | undefined }): string {
  const links = item.links.filter(l => l.type === 'spec');
  if (!links.length) return 'This step has no spec link; work from its acceptance criteria.';
  const out: string[] = [];
  for (const l of links) {
    const d = deps.get(l.ref);
    if (!d) { out.push(`(Spec document ${l.ref} no longer exists.)`); continue; }
    const v = l.version ? deps.versionByNumber(d.id, l.version) : d.approvedVersionId ? deps.version(d.approvedVersionId) : undefined;
    if (!v) { out.push(`(Spec "${d.title}" has no approved version.)`); continue; }
    const sec = l.section ? deps.section(v.content, l.section) : undefined;
    out.push(untrusted('spec', `"${d.title}" v${v.number}${sec ? ` — section "${sec.path}"` : ''}\n\n${(sec ? sec.text : v.content).slice(0, 30_000)}`));
  }
  return out.join('\n\n');
}
