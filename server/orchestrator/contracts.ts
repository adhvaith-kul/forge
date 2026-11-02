// Typed contracts between the app and the agents it runs (docs/ORCHESTRATOR.md §3.7, §8 O3). Decisions are taken
// only from these structures: a reviewer's verdict arrives through the review_submit tool (Claude Code over MCP,
// OpenRouter as a function tool) or as a Codex turn's schema-constrained final message. Nothing is inferred from prose.
import type { ToolSpec } from '../providers/types.ts';

export interface Finding { file: string; line?: number; severity: 'blocker' | 'major' | 'minor' | 'nit' | SecuritySeverity; summary: string;
  /** The designer's review only: which part of the approved design the finding concerns. */
  area?: DesignArea;
  /** The security reviewer only: the kind of weakness (its severity is then low | medium | high | critical). */
  category?: SecurityCategory }
/** Security finding categories and severities (explicit enums in the security reviewer's review_submit schema). */
export const SECURITY_CATEGORIES = ['secrets', 'injection', 'auth', 'validation', 'dependency', 'network', 'data_exposure', 'config', 'other'] as const;
export type SecurityCategory = typeof SECURITY_CATEGORIES[number];
export const SECURITY_SEVERITIES = ['low', 'medium', 'high', 'critical'] as const;
export type SecuritySeverity = typeof SECURITY_SEVERITIES[number];
/** Explicit rule: a finding of these severities always flags the change for the owner (and so blocks a CTO merge). */
export const SECURITY_FLAG_SEVERITIES: SecuritySeverity[] = ['high', 'critical'];
/** Design-conformance areas a designer's finding is tagged with (explicit enum in its review_submit schema). */
export const DESIGN_AREAS = ['flow', 'layout', 'states', 'interaction', 'accessibility', 'responsive', 'copy', 'visual'] as const;
export type DesignArea = typeof DESIGN_AREAS[number];
export interface Verdict { verdict: 'approve' | 'request_changes'; findings: Finding[]; flag_for_owner: boolean; flag_reason?: string }
export interface WorkerReport { summary: string; tests_run: { command: string; result: string }[]; known_gaps: string[];
  /** Gaps in the spec, design or technical design the worker could not resolve from them (typed; passed to the CTO as data). */
  spec_gaps: SpecGap[] }
/** Which document a gap is in: the item's `spec`, `design` or `tech` link (docs/ORCHESTRATOR.md §2.2a). */
export const SPEC_GAP_TARGETS = ['spec', 'design', 'tech'] as const;
export type SpecGapTarget = typeof SPEC_GAP_TARGETS[number];
export interface SpecGap { item_id: string; target: SpecGapTarget; section: string | null; text: string }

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
    known_gaps: { type: 'array', items: { type: 'string' }, description: 'Anything left undone or other notes' },
    spec_gaps: {
      type: 'array',
      description: 'Only when the spec, design or technical design is missing, ambiguous or contradictory for this ticket and you could not resolve it from them. Empty otherwise.',
      items: {
        type: 'object',
        properties: {
          item_id: { type: 'string', description: 'The ticket\'s roadmap item id' },
          target: { type: 'string', enum: [...SPEC_GAP_TARGETS], description: 'Which document: the spec, the design or the technical design' },
          section: { type: ['string', 'null'], description: 'The section path in that document, when you know it' },
          text: { type: 'string', description: 'What is missing or unclear, and what you needed to know' },
        },
        required: ['item_id', 'target', 'section', 'text'], additionalProperties: false,
      },
    },
  },
  required: ['summary', 'tests_run', 'known_gaps', 'spec_gaps'],
  additionalProperties: false,
};

export const REVIEW_SUBMIT: ToolSpec = {
  name: 'review_submit',
  description: 'Submit your verdict on this change. This is the only way your review counts; call it exactly once, at the end.',
  parameters: VERDICT_SCHEMA as unknown as Record<string, unknown>,
};

/** The designer's verdict: the same contract, and every finding names the design area it concerns. */
export const DESIGN_VERDICT_SCHEMA = {
  ...VERDICT_SCHEMA,
  properties: {
    ...VERDICT_SCHEMA.properties,
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: { ...VERDICT_SCHEMA.properties.findings.items.properties, area: { type: 'string', enum: [...DESIGN_AREAS], description: 'Which part of the approved design this concerns' } },
        required: ['file', 'line', 'severity', 'summary', 'area'], additionalProperties: false,
      },
    },
  },
};

export const DESIGN_REVIEW_SUBMIT: ToolSpec = {
  name: 'review_submit',
  description: 'Submit your design review of this change. This is the only way your review counts; call it exactly once, at the end. Tag every finding with the design area it concerns.',
  parameters: DESIGN_VERDICT_SCHEMA as unknown as Record<string, unknown>,
};

/** The security reviewer's verdict: every finding names its category and a security severity. */
export const SECURITY_VERDICT_SCHEMA = {
  ...VERDICT_SCHEMA,
  properties: {
    ...VERDICT_SCHEMA.properties,
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          file: { type: 'string' }, line: { type: ['integer', 'null'] },
          severity: { type: 'string', enum: [...SECURITY_SEVERITIES] },
          category: { type: 'string', enum: [...SECURITY_CATEGORIES] },
          summary: { type: 'string', description: 'The weakness, how it could be exploited, and the fix' },
        },
        required: ['file', 'line', 'severity', 'category', 'summary'], additionalProperties: false,
      },
    },
  },
};

export const SECURITY_REVIEW_SUBMIT: ToolSpec = {
  name: 'review_submit',
  description: 'Submit your security review of this change. This is the only way your review counts; call it exactly once, at the end. Every finding needs a category and a severity (low, medium, high, critical); a high or critical finding always sends the change to the owner.',
  parameters: SECURITY_VERDICT_SCHEMA as unknown as Record<string, unknown>,
};

export const WORKER_REPORT: ToolSpec = {
  name: 'worker_report',
  description: 'Report this output when you finish your turn: what changed, the tests you ran and their results, anything left undone (known_gaps), and any gap in the spec, design or technical design you could not resolve (spec_gaps; empty when there is none).',
  parameters: REPORT_SCHEMA as unknown as Record<string, unknown>,
};

export class ContractError extends Error {}

const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

/** Strict validation of a verdict object (no coercion, no defaults beyond optional nulls). `designAreas`: the designer's contract. */
export function validateVerdict(v: unknown, opts: { designAreas?: boolean; security?: boolean } = {}): Verdict {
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
    const sev: readonly string[] = opts.security ? SECURITY_SEVERITIES : SEVERITIES;
    if (!sev.includes(x.severity as string)) throw new ContractError(`findings[${i}].severity must be one of ${sev.join(', ')}.`);
    if (!isStr(x.summary, 4000) || !x.summary.trim()) throw new ContractError(`findings[${i}].summary must be text.`);
    const allowed = ['file', 'line', 'severity', 'summary', ...(opts.designAreas ? ['area'] : []), ...(opts.security ? ['category'] : [])];
    for (const k of Object.keys(x)) if (!allowed.includes(k)) throw new ContractError(`findings[${i}] has an unknown field "${k}".`);
    if (opts.designAreas && !DESIGN_AREAS.includes(x.area as DesignArea)) throw new ContractError(`findings[${i}].area must be one of ${DESIGN_AREAS.join(', ')}.`);
    if (opts.security && !SECURITY_CATEGORIES.includes(x.category as SecurityCategory)) throw new ContractError(`findings[${i}].category must be one of ${SECURITY_CATEGORIES.join(', ')}.`);
    return { file: x.file, ...(x.line !== undefined && x.line !== null ? { line: x.line as number } : {}), severity: x.severity as Finding['severity'], summary: x.summary,
      ...(opts.designAreas ? { area: x.area as DesignArea } : {}), ...(opts.security ? { category: x.category as SecurityCategory } : {}) };
  });
  if (o.verdict === 'request_changes' && !findings.length) throw new ContractError('request_changes needs at least one finding.');
  const out: Verdict = { verdict: o.verdict, findings, flag_for_owner: o.flag_for_owner, ...(o.flag_for_owner ? { flag_reason: String(o.flag_reason) } : {}) };
  // Explicit rule: a high or critical security finding always goes to the owner, whatever the reviewer set.
  if (opts.security) {
    const severe = findings.filter(f => SECURITY_FLAG_SEVERITIES.includes(f.severity as SecuritySeverity));
    if (severe.length && !out.flag_for_owner) {
      out.flag_for_owner = true;
      out.flag_reason = `Security: ${severe.length} ${severe.length === 1 ? 'finding' : 'findings'} of high or critical severity (${severe.map(f => f.category).join(', ')}).`;
    }
  }
  return out;
}

/**
 * Strict validation of a worker report. `spec_gaps` may be absent (reports written before it existed: none); when
 * `itemId` is given, every gap must name exactly that roadmap item (the ticket's).
 */
export function validateReport(v: unknown, opts: { itemId?: string } = {}): WorkerReport {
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
  if (o.spec_gaps !== undefined && !Array.isArray(o.spec_gaps)) throw new ContractError('spec_gaps must be a list.');
  const specGaps = ((o.spec_gaps ?? []) as unknown[]).slice(0, 20).map((g, i): SpecGap => {
    const x = (g ?? {}) as Record<string, unknown>;
    if (!isStr(x.item_id, 100) || !x.item_id.trim()) throw new ContractError(`spec_gaps[${i}].item_id must be the roadmap item id.`);
    if (opts.itemId && x.item_id !== opts.itemId) throw new ContractError(`spec_gaps[${i}].item_id must be this ticket's roadmap item (${opts.itemId}).`);
    if (!SPEC_GAP_TARGETS.includes(x.target as SpecGapTarget)) throw new ContractError(`spec_gaps[${i}].target must be one of ${SPEC_GAP_TARGETS.join(', ')}.`);
    if (x.section !== undefined && x.section !== null && !isStr(x.section, 500)) throw new ContractError(`spec_gaps[${i}].section must be text or null.`);
    if (!isStr(x.text, 4000) || !x.text.trim()) throw new ContractError(`spec_gaps[${i}].text must say what is missing.`);
    return { item_id: x.item_id, target: x.target as SpecGapTarget, section: typeof x.section === 'string' && x.section.trim() ? x.section.trim() : null, text: x.text.trim() };
  });
  return { summary: o.summary, tests_run: tests, known_gaps: gaps, spec_gaps: specGaps };
}

/**
 * A Codex turn's final message under `outputSchema` is JSON by construction. It is accepted only if it is exactly one
 * JSON value that passes the same strict validation; anything else is a failed review (never a guessed verdict).
 */
export function verdictFromSchemaOutput(text: string, opts: { designAreas?: boolean; security?: boolean } = {}): Verdict {
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new ContractError('The final message was not the JSON the output schema requires.'); }
  return validateVerdict(v, opts);
}

// ------------------------------------------------------------------------------------------- specialists (S4)

export interface QaReport {
  tests: { file: string; name: string; criterion: number }[];
  criteriaCovered: number[];
  notCovered: { index: number; reason: string }[];
  /** Criteria the base already meets (so their tests pass before any implementation); shown to the CTO and the owner. */
  alreadySatisfied: { index: number; reason: string }[];
}

export const QA_REPORT_SCHEMA = {
  type: 'object',
  properties: {
    tests: { type: 'array', description: 'Every test you wrote, with the acceptance criterion (1-based index) it checks',
      items: { type: 'object', properties: { file: { type: 'string' }, name: { type: 'string' }, criterion: { type: 'integer' } }, required: ['file', 'name', 'criterion'], additionalProperties: false } },
    criteriaCovered: { type: 'array', items: { type: 'integer' }, description: '1-based indexes of the criteria your tests check' },
    notCovered: { type: 'array', description: 'Criteria you could not turn into tests, each with the reason',
      items: { type: 'object', properties: { index: { type: 'integer' }, reason: { type: 'string' } }, required: ['index', 'reason'], additionalProperties: false } },
    alreadySatisfied: { type: 'array', description: 'Criteria the current code already meets, so their tests pass before any implementation',
      items: { type: 'object', properties: { index: { type: 'integer' }, reason: { type: 'string' } }, required: ['index', 'reason'], additionalProperties: false } },
  },
  required: ['tests', 'criteriaCovered', 'notCovered', 'alreadySatisfied'],
  additionalProperties: false,
};

export const QA_REPORT: ToolSpec = {
  name: 'qa_report',
  description: 'Report the acceptance tests you wrote. Every acceptance criterion must be either covered by a test or listed in notCovered with a reason. Call it once, at the end.',
  parameters: QA_REPORT_SCHEMA as unknown as Record<string, unknown>,
};

const idx = (v: unknown, n: number, where: string) => {
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > n) throw new ContractError(`${where} must be a criterion number from 1 to ${n}.`);
  return v as number;
};

/** Strict validation of a QA report against the step's `criteria` count: every criterion covered or explained, tests in `isTestPath` files. */
export function validateQaReport(v: unknown, criteria: number, isTestPath: (p: string) => boolean): QaReport {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ContractError('The QA report must be an object.');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['tests', 'criteriaCovered', 'notCovered', 'alreadySatisfied'].includes(k)) throw new ContractError(`Unknown field "${k}".`);
  if (!Array.isArray(o.tests) || !Array.isArray(o.criteriaCovered) || !Array.isArray(o.notCovered) || !Array.isArray(o.alreadySatisfied)) {
    throw new ContractError('tests, criteriaCovered, notCovered and alreadySatisfied must be lists.');
  }
  const tests = o.tests.slice(0, 500).map((t, i) => {
    const x = (t ?? {}) as Record<string, unknown>;
    if (!isStr(x.file, 500) || !x.file.trim() || !isStr(x.name, 500) || !x.name.trim()) throw new ContractError(`tests[${i}] needs file and name.`);
    if (!isTestPath(x.file)) throw new ContractError(`tests[${i}].file "${x.file}" is not a test path of this project.`);
    return { file: x.file, name: x.name, criterion: idx(x.criterion, criteria, `tests[${i}].criterion`) };
  });
  const covered = [...new Set(o.criteriaCovered.map((c, i) => idx(c, criteria, `criteriaCovered[${i}]`)))].sort((a, b) => a - b);
  const reasons = (list: unknown[], name: string) => list.map((n, i) => {
    const x = (n ?? {}) as Record<string, unknown>;
    if (!isStr(x.reason, 2000) || !x.reason.trim()) throw new ContractError(`${name}[${i}] needs a reason.`);
    return { index: idx(x.index, criteria, `${name}[${i}].index`), reason: x.reason };
  });
  const notCovered = reasons(o.notCovered, 'notCovered');
  const alreadySatisfied = reasons(o.alreadySatisfied, 'alreadySatisfied');
  for (const c of covered) if (!tests.some(t => t.criterion === c)) throw new ContractError(`Criterion ${c} is listed as covered but no test names it.`);
  for (const a of alreadySatisfied) if (!covered.includes(a.index)) throw new ContractError(`Criterion ${a.index} is listed as already satisfied but is not covered by a test.`);
  const missing: number[] = [];
  for (let c = 1; c <= criteria; c++) if (!covered.includes(c) && !notCovered.some(n => n.index === c)) missing.push(c);
  if (missing.length) throw new ContractError(`Every acceptance criterion must be covered by a test or listed in notCovered: missing ${missing.join(', ')}.`);
  if (!tests.length && criteria > 0 && notCovered.length < criteria) throw new ContractError('No tests were reported.');
  return { tests, criteriaCovered: covered, notCovered, alreadySatisfied };
}

export interface DocsReport { files: { path: string; summary: string }[]; citesCommits: string[] }

export const DOCS_REPORT_SCHEMA = {
  type: 'object',
  properties: {
    files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, summary: { type: 'string' } }, required: ['path', 'summary'], additionalProperties: false } },
    citesCommits: { type: 'array', items: { type: 'string' }, description: 'The merge commits (full or abbreviated SHAs) your changes describe' },
  },
  required: ['files', 'citesCommits'],
  additionalProperties: false,
};

export const DOCS_REPORT: ToolSpec = {
  name: 'docs_report',
  description: 'Report the documentation you changed and the merge commits it describes. Call it once, at the end of each turn. A report that cites none of the merges you were given is rejected.',
  parameters: DOCS_REPORT_SCHEMA as unknown as Record<string, unknown>,
};

/** Strict validation of a docs report: files inside the docs paths, and at least one of `merges` cited (by a prefix of 7+ characters). */
export function validateDocsReport(v: unknown, merges: string[], isDocsPath: (p: string) => boolean): DocsReport {
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ContractError('The docs report must be an object.');
  const o = v as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['files', 'citesCommits'].includes(k)) throw new ContractError(`Unknown field "${k}".`);
  if (!Array.isArray(o.files) || !Array.isArray(o.citesCommits)) throw new ContractError('files and citesCommits must be lists.');
  const files = o.files.slice(0, 200).map((f, i) => {
    const x = (f ?? {}) as Record<string, unknown>;
    if (!isStr(x.path, 500) || !x.path.trim() || !isStr(x.summary, 2000) || !x.summary.trim()) throw new ContractError(`files[${i}] needs path and summary.`);
    if (!isDocsPath(x.path)) throw new ContractError(`files[${i}].path "${x.path}" is outside the documentation paths.`);
    return { path: x.path, summary: x.summary };
  });
  const cites = o.citesCommits.map((c, i) => { if (!isStr(c, 64) || !/^[0-9a-f]{7,64}$/.test(c)) throw new ContractError(`citesCommits[${i}] must be a commit SHA.`); return c; });
  const matched = cites.filter(c => merges.some(m => m.startsWith(c)));
  if (!matched.length) throw new ContractError(`The report must cite at least one of the merge commits it describes: ${merges.map(m => m.slice(0, 12)).join(', ')}.`);
  return { files, citesCommits: cites };
}

export function findingLine(reviewer: string, f: Finding): string {
  return `${reviewer}: [${f.severity}${f.area ? ` · ${f.area}` : ''}${f.category ? ` · ${f.category}` : ''}] ${f.file}${f.line !== undefined ? `:${f.line}` : ''} — ${f.summary}`;
}
