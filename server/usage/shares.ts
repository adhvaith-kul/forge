// Per-project consumption with shares. Exact arithmetic on provider-reported counts only:
//   - a sum adds the reported values; a field nobody reported stays null ("not reported"), and `missing` counts the
//     requests that did not report it (so a partial sum is never shown as complete);
//   - a share is value / total of the same provider (or the same model) and the same token type, over all projects in
//     the window. There is no combined score and no total across providers, models or token types.

export const TOKEN_FIELDS = ['input', 'cached', 'output', 'reasoning', 'costUsd'] as const;
export type Field = (typeof TOKEN_FIELDS)[number];
export type Source = 'discussion' | 'work';

export interface Sums {
  runs: number;
  input: number | null; cached: number | null; output: number | null; reasoning: number | null; costUsd: number | null;
  /** Requests in this group that did not report the field. */
  missing: Record<Field, number>;
}
export type Shares = Record<Field, number | null>;
export interface Cell extends Sums { share: Shares }

/** One SQL group row: COUNT(*) AS runs, SUM(x) AS x, SUM(x IS NULL) AS xMissing for every field. */
export type SumsRow = Record<string, unknown>;

const n = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

export function sumsFromRow(r: SumsRow): Sums {
  const missing = {} as Record<Field, number>;
  for (const f of TOKEN_FIELDS) missing[f] = n(r[`${f}Missing`]) ?? 0;
  return { runs: n(r.runs) ?? 0, input: n(r.input), cached: n(r.cached), output: n(r.output), reasoning: n(r.reasoning), costUsd: n(r.costUsd), missing };
}

export function emptySums(): Sums {
  return { runs: 0, input: null, cached: null, output: null, reasoning: null, costUsd: null, missing: { input: 0, cached: 0, output: 0, reasoning: 0, costUsd: 0 } };
}

export function addSums(a: Sums, b: Sums): Sums {
  const out = emptySums();
  out.runs = a.runs + b.runs;
  for (const f of TOKEN_FIELDS) {
    out[f] = a[f] === null && b[f] === null ? null : (a[f] ?? 0) + (b[f] ?? 0);
    out.missing[f] = a.missing[f] + b.missing[f];
  }
  return out;
}

export function sharesOf(part: Sums, whole: Sums): Shares {
  const s = {} as Shares;
  for (const f of TOKEN_FIELDS) {
    const v = part[f], t = whole[f];
    s[f] = v === null || t === null || t === 0 ? null : v / t;
  }
  return s;
}

export interface ProjectModelRow { projectId: string; project: string; provider: string; model: string; source: Source; sums: Sums }

export interface ProjectShares {
  provider: string;
  /** This provider's totals over all projects in the window (the denominator of every project share below). */
  totals: Sums;
  projects: {
    projectId: string; project: string;
    all: Cell; discussion: Cell | null; work: Cell | null;
    /** Per model; each share is against that model's total over all projects. */
    models: { model: string; totals: Sums; all: Cell; discussion: Cell | null; work: Cell | null }[];
  }[];
}

const cell = (s: Sums, whole: Sums): Cell => ({ ...s, share: sharesOf(s, whole) });
const fold = (rows: ProjectModelRow[]) => rows.reduce((acc, r) => addSums(acc, r.sums), emptySums());

/** Builds the per-provider blocks from project × provider × model × source rows. */
export function projectShares(rows: ProjectModelRow[]): ProjectShares[] {
  const providers = [...new Set(rows.map(r => r.provider))].sort();
  return providers.map(provider => {
    const pr = rows.filter(r => r.provider === provider);
    const totals = fold(pr);
    const modelTotals = new Map<string, Sums>();
    for (const m of new Set(pr.map(r => r.model))) modelTotals.set(m, fold(pr.filter(r => r.model === m)));
    const projectIds = [...new Set(pr.map(r => r.projectId))];
    const projects = projectIds.map(projectId => {
      const rs = pr.filter(r => r.projectId === projectId);
      const part = (src: Source, within: ProjectModelRow[], whole: Sums) => {
        const xs = within.filter(r => r.source === src);
        return xs.length ? cell(fold(xs), whole) : null;
      };
      const models = [...new Set(rs.map(r => r.model))].sort().map(model => {
        const ms = rs.filter(r => r.model === model);
        const mt = modelTotals.get(model)!;
        return { model, totals: mt, all: cell(fold(ms), mt), discussion: part('discussion', ms, mt), work: part('work', ms, mt) };
      });
      return { projectId, project: rs[0].project, all: cell(fold(rs), totals), discussion: part('discussion', rs, totals), work: part('work', rs, totals), models };
    }).sort((a, b) => a.project.localeCompare(b.project));
    return { provider, totals, projects };
  });
}
