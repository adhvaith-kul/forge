// Typed contracts between the app and the agents it runs (docs/ORCHESTRATOR.md §3.7, §8 O3). Decisions are taken
// only from these structures: a reviewer's verdict arrives through the review_submit tool (Claude Code over MCP,
// OpenRouter as a function tool) or as a Codex turn's schema-constrained final message. Nothing is inferred from prose.
import type { ToolSpec } from '../providers/types.ts';

export interface Finding { file: string; line?: number; severity: 'blocker' | 'major' | 'minor' | 'nit'; summary: string }
export interface Verdict { verdict: 'approve' | 'request_changes'; findings: Finding[]; flag_for_owner: boolean; flag_reason?: string }
export interface WorkerReport { summary: string; tests_run: { command: string; result: string }[]; known_gaps: string[] }

const SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const;

export const VERDICT_SCHEMA = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['approve', 'request_changes'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: { file: { type: 'string' }, line: { type: ['integer', 'null'] }, severity: { type: 'string', enum: [...SEVERITIES] }, summary: { type: 'string' } },
        required: ['file', 'line', 'severity', 'summary'], additionalProperties: false,
      },
    },
    flag_for_owner: { type: 'boolean', description: 'True if the owner should look at this change before it is merged, whatever the verdict.' },
    flag_reason: { type: ['string', 'null'] },
  },
  required: ['verdict', 'findings', 'flag_for_owner', 'flag_reason'],
  additionalProperties: false,
};

export const REPORT_SCHEMA = {
  type: 'object',
  properties: {
    summary: { type: 'string', description: 'What changed in this output' },
    tests_run: { type: 'array', items: { type: 'object', properties: { command: { type: 'string' }, result: { type: 'string' } }, required: ['command', 'result'], additionalProperties: false } },
    known_gaps: { type: 'array', items: { type: 'string' } },
  },
  required: ['summary', 'tests_run', 'known_gaps'],
  additionalProperties: false,
};

export const REVIEW_SUBMIT: ToolSpec = {
  name: 'review_submit',
  description: 'Submit your verdict on this change. This is the only way your review counts; call it exactly once, at the end.',
  parameters: VERDICT_SCHEMA as unknown as Record<string, unknown>,
};

export const WORKER_REPORT: ToolSpec = {
  name: 'worker_report',
  description: 'Report this output when you finish your turn: what changed, the tests you ran and their results, and anything left undone.',
  parameters: REPORT_SCHEMA as unknown as Record<string, unknown>,
};

export class ContractError extends Error {}

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** Strict validation of a verdict object (no coercion, no defaults beyond optional nulls). */
export function validateVerdict(v: unknown): Verdict {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ContractError('The verdict must be an object.');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['verdict', 'findings', 'flag_for_owner', 'flag_reason'].includes(k)) throw new ContractError(`Unknown field "${k}".`);
  if (o.verdict !== 'approve' && o.verdict !== 'request_changes') throw new ContractError('verdict must be "approve" or "request_changes".');
  if (!Array.isArray(o.findings) || o.findings.length > 200) throw new ContractError('findings must be a list (at most 200).');
  if (typeof o.flag_for_owner !== 'boolean') throw new ContractError('flag_for_owner must be true or false.');
  if (o.flag_reason !== undefined && o.flag_reason !== null && !isStr(o.flag_reason, 2000)) throw new ContractError('flag_reason must be text.');
  if (o.flag_for_owner && !(typeof o.flag_reason === 'string' && o.flag_reason.trim())) throw new ContractError('flag_reason is required when flag_for_owner is true.');
  const findings: Finding[] = o.findings.map((f, i) => {
    if (!f || typeof f !== 'object') throw new ContractError(`findings[${i}] must be an object.`);
    const x = f as Record<string, unknown>;
    if (!isStr(x.file, 500)) throw new ContractError(`findings[${i}].file must be text.`);
    if (x.line !== undefined && x.line !== null && !(Number.isInteger(x.line) && (x.line as number) >= 0)) throw new ContractError(`findings[${i}].line must be a line number.`);
    if (!SEVERITIES.includes(x.severity as Finding['severity'])) throw new ContractError(`findings[${i}].severity must be one of ${SEVERITIES.join(', ')}.`);
    if (!isStr(x.summary, 4000) || !x.summary.trim()) throw new ContractError(`findings[${i}].summary must be text.`);
    return { file: x.file, ...(x.line !== undefined && x.line !== null ? { line: x.line as number } : {}), severity: x.severity as Finding['severity'], summary: x.summary };
  });
  if (o.verdict === 'request_changes' && !findings.length) throw new ContractError('request_changes needs at least one finding.');
  return { verdict: o.verdict, findings, flag_for_owner: o.flag_for_owner, ...(o.flag_for_owner ? { flag_reason: String(o.flag_reason) } : {}) };
}

export function validateReport(v: unknown): WorkerReport {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ContractError('The report must be an object.');
  const o = v as Record<string, unknown>;
  if (!isStr(o.summary, 8000)) throw new ContractError('summary must be text.');
  if (!Array.isArray(o.tests_run) || !Array.isArray(o.known_gaps)) throw new ContractError('tests_run and known_gaps must be lists.');
  const tests = o.tests_run.slice(0, 50).map((t, i) => {
    const x = (t ?? {}) as Record<string, unknown>;
    if (!isStr(x.command, 500) || !isStr(x.result, 2000)) throw new ContractError(`tests_run[${i}] needs command and result.`);
    return { command: x.command, result: x.result };
  });
  const gaps = o.known_gaps.slice(0, 50).map((g, i) => { if (!isStr(g, 2000)) throw new ContractError(`known_gaps[${i}] must be text.`); return g; });
  return { summary: o.summary, tests_run: tests, known_gaps: gaps };
}

/**
 * A Codex turn's final message under `outputSchema` is JSON by construction. It is accepted only if it is exactly one
 * JSON value that passes the same strict validation; anything else is a failed review (never a guessed verdict).
 */
export function verdictFromSchemaOutput(text: string): Verdict {
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new ContractError('The final message was not the JSON the output schema requires.'); }
  return validateVerdict(v);
}

export function findingLine(reviewer: string, f: Finding): string {
  return `${reviewer}: [${f.severity}] ${f.file}${f.line !== undefined ? `:${f.line}` : ''} — ${f.summary}`;
}
