// propose_run_config (docs/ARCHITECTURE.md §9a): the Tech Lead (in the Engineering room) or the CTO proposes how to run
// the product. Nothing is applied: the proposal becomes an owner decision through the existing mechanisms — a decision
// request in the Inbox for a room agent (core/decisions.ts), a question for the CTO (cto/memory.ts) — with exactly two
// options. Option 1, "Use this run configuration", applies it; any other answer (the other option, a dismissal, or a
// free-text answer to the CTO's question without option 1) rejects it.
import type { AppTool } from '../core/tools.ts';
import type { Store } from '../core/store.ts';
import type { Decisions, DecisionRequest } from '../core/decisions.ts';
import type { CtoTool } from '../orchestrator/cto/tools.ts';
import type { CtoMemory, Question } from '../orchestrator/cto/memory.ts';
import { label, clip, arg } from '../core/toolLabel.ts';
import { describeRunConfig, parseRunConfig, RUN_LIMITS, RunConfigError, type RunConfigProposal, type RunConfigStore } from './config.ts';

export const ACCEPT_LABEL = 'Use this run configuration';
export const REJECT_LABEL = 'Don\'t use it';

const S = (description: string) => ({ type: 'string', description });
const ARGV = (description: string) => ({ type: 'array', items: { type: 'string' }, minItems: 1, description });

const DESCRIPTION = `Propose how the owner runs this product locally (the Run button: start the app from the app's own checkout and open it). `
  + `Nothing is applied: the owner gets a decision with your configuration and either uses it or not. Propose only what the `
  + `repository states explicitly (its README, package.json scripts, Makefile, docs); never guess a port or a command. `
  + `command and setup are argument lists (e.g. ["npm", "run", "dev", "--", "--port", "5173"]); no shell runs, so no `
  + `pipes, &&, quotes or $VARIABLES. One proposal waits at a time.`;

const PARAMS = {
  type: 'object', additionalProperties: false, required: ['command', 'reason'],
  properties: {
    command: ARGV('The program and its arguments, e.g. ["npm", "run", "dev"]'),
    cwd: S('Optional: the folder to run in, relative to the repository root (e.g. "web")'),
    env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Optional: environment variables the command needs, e.g. {"PORT": "5173"}. Never secrets.' },
    url: S('The address to open once it runs, e.g. http://127.0.0.1:5173 (must match what the command serves)'),
    setup: ARGV('Optional: run before starting when the commit changed, e.g. ["npm", "ci"]'),
    health_url: S('Optional: a local address that answers 2xx once the app is ready'),
    health_timeout_sec: { type: 'integer', minimum: 1, maximum: RUN_LIMITS.healthTimeoutSec.max, description: 'Optional: seconds to wait for health_url (default 60)' },
    setup_timeout_sec: { type: 'integer', minimum: 1, maximum: RUN_LIMITS.setupTimeoutSec.max, description: 'Optional: seconds setup may take (default 600)' },
    reason: S(`Where this comes from (e.g. "README › Development; package.json scripts.dev"), ≤ ${RUN_LIMITS.reason} characters`),
  },
};

/** Validates the tool's arguments into a configuration and a reason; returns an error text instead of throwing. */
function fromArgs(a: Record<string, unknown>): { config: ReturnType<typeof parseRunConfig>; reason: string } | string {
  const reason = String(a.reason ?? '').trim();
  if (!reason) return 'Error: reason is required (where in the repository this configuration comes from).';
  if (reason.length > RUN_LIMITS.reason) return `Error: reason is longer than ${RUN_LIMITS.reason} characters.`;
  try {
    const config = parseRunConfig({
      command: a.command, cwd: a.cwd ?? null, env: a.env ?? {}, url: a.url ?? null, setup: a.setup ?? null,
      healthUrl: a.health_url ?? null, healthTimeoutSec: a.health_timeout_sec ?? undefined, setupTimeoutSec: a.setup_timeout_sec ?? undefined,
    });
    return { config, reason };
  } catch (e) { if (e instanceof RunConfigError) return `Error: ${e.message}`; throw e; }
}

const already = (p: RunConfigProposal) => `A run configuration proposal is already waiting for the owner (${p.id}); it was not proposed twice. Wait for their answer.`;

/** The room agents' tool (Engineering room only: the Tech Lead's room). */
export function proposeRunConfigTool(deps: { store: Store; decisions: Decisions; configs: RunConfigStore; changed: (projectId: string) => void }): AppTool {
  return {
    spec: { name: 'propose_run_config', description: DESCRIPTION, parameters: PARAMS },
    describe: a => label('propose', { noun: 'run configuration', object: clip(arg(Array.isArray(a.command) ? a.command.join(' ') : a.command)) }),
    run(a, ctx) {
      if (ctx.runKind !== 'reply') return 'Run configurations can only be proposed in a reply.';
      if (deps.store.group(ctx.groupId)?.stage !== 'plan') return 'Run configurations are proposed in the Engineering room (or by the CTO), not here.';
      const v = fromArgs(a);
      if (typeof v === 'string') return v;
      const open = deps.configs.proposals(ctx.projectId, 'open')[0];
      if (open) return already(open);
      const p = deps.configs.createProposal({ projectId: ctx.projectId, config: v.config, reason: v.reason, proposedBy: 'agent', participantId: ctx.participantId });
      let d: DecisionRequest;
      try {
        d = deps.decisions.create({
          projectId: ctx.projectId, groupId: ctx.groupId, discussionId: ctx.discussionId, participantId: ctx.participantId, runId: ctx.runId,
          question: `Use this run configuration? ${v.config.command.join(' ')}`.slice(0, 500),
          options: [
            { label: ACCEPT_LABEL, consequence: `${describeRunConfig(v.config)}\nWhy: ${v.reason}` },
            { label: REJECT_LABEL, consequence: 'Nothing changes; the current run configuration (if any) stays.' },
          ],
          recommended: 0, documentId: null, section: null,
        });
      } catch (e) { deps.configs.discard(p.id); throw e; }
      deps.configs.link(p.id, { decisionId: d.id });
      deps.changed(ctx.projectId);
      return `Proposed (proposal ${p.id}, decision ${d.id}). It is in the owner's Inbox; it applies only if they choose "${ACCEPT_LABEL}". Continue without waiting.`;
    },
  };
}

/** The CTO's tool: the proposal becomes one of its questions to the owner. */
export function proposeRunConfigCtoTool(deps: { memory: CtoMemory; configs: RunConfigStore; changed: (projectId: string) => void; questionsChanged: (projectId: string) => void }): CtoTool {
  return {
    act: true,
    describe: a => label('propose', { noun: 'run configuration', object: clip(arg(Array.isArray(a.command) ? a.command.join(' ') : a.command)) }),
    spec: { name: 'propose_run_config', description: DESCRIPTION, parameters: PARAMS as never },
    run(a, ctx) {
      const v = fromArgs(a);
      if (typeof v === 'string') return v;
      const open = deps.configs.proposals(ctx.projectId, 'open')[0];
      if (open) return already(open);
      const p = deps.configs.createProposal({ projectId: ctx.projectId, config: v.config, reason: v.reason, proposedBy: 'cto', participantId: null });
      let q: Question;
      try {
        q = deps.memory.ask(ctx.projectId, { text: `Proposed run configuration:\n${describeRunConfig(v.config)}\nWhy: ${v.reason}`, options: [ACCEPT_LABEL, REJECT_LABEL], turnId: ctx.turnId });
      } catch (e) { deps.configs.discard(p.id); throw e; }
      deps.configs.link(p.id, { questionId: q.id });
      deps.questionsChanged(ctx.projectId);
      deps.changed(ctx.projectId);
      return `Proposed (proposal ${p.id}, question ${q.id}). It applies only if the owner chooses "${ACCEPT_LABEL}"; their answer wakes you.`;
    },
  };
}

/**
 * The owner resolved a decision request or a CTO question: if it carries a run configuration proposal, decide it.
 * `option` is the chosen option's index (0 = "Use this run configuration"), or null for a dismissal or a free-text answer.
 */
export function resolveProposal(configs: RunConfigStore, proposal: RunConfigProposal | undefined, option: number | null): RunConfigProposal | undefined {
  if (!proposal || proposal.status !== 'open') return undefined;
  return configs.decide(proposal.id, option === 0);
}
