// The effort an agent actually runs at when none is set: the model's default, as its harness reports it. Only explicit
// reports count — never an assumed default:
//  - Codex app-server `model/list` (no turn, no tokens): per model `defaultReasoningEffort` and `supportedReasoningEfforts`.
//  - Claude Code `initialize` reports each model's supported effort levels but no default, so a Claude agent without an
//    effort shows "not reported".
import type { Effort, ModelCatalog, ModelInfo } from '../providers/types.ts';

/** Effort values the app accepts; a harness may report others (listed separately, never offered). */
export const KNOWN_EFFORTS: readonly Effort[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const known = (v: unknown): v is Effort => typeof v === 'string' && (KNOWN_EFFORTS as readonly string[]).includes(v);

export interface CodexModelEfforts {
  model: string;
  /** The reported default, or null when the report has none (or names a value the app does not accept). */
  defaultEffort: Effort | null;
  /** Reported supported values the app accepts. */
  supported: Effort[];
  /** Reported values the app does not accept yet (shown nowhere as options; kept for diagnostics). */
  other: string[];
}

/** Parses a Codex `model/list` result (explicit fields only). Exported for tests. */
export function codexEffortsFromList(result: unknown): CodexModelEfforts[] {
  const r = result as Record<string, unknown> | null;
  const rows = Array.isArray(r?.data) ? r!.data : Array.isArray(r?.models) ? r!.models : Array.isArray(result) ? result : [];
  const out: CodexModelEfforts[] = [];
  for (const row of rows as Record<string, unknown>[]) {
    const model = typeof row?.id === 'string' ? row.id : typeof row?.model === 'string' ? row.model : null;
    if (!model) continue;
    const listed = (Array.isArray(row.supportedReasoningEfforts) ? row.supportedReasoningEfforts : [])
      .map(e => (typeof e === 'string' ? e : (e as Record<string, unknown>)?.reasoningEffort))
      .filter((e): e is string => typeof e === 'string');
    out.push({
      model,
      defaultEffort: known(row.defaultReasoningEffort) ? row.defaultReasoningEffort : null,
      supported: listed.filter(known),
      other: listed.filter(e => !known(e)),
    });
  }
  return out;
}

/** The default an agent runs at when it was started without an effort, and where that fact came from. */
export interface EffortDefault { value: Effort | null; source: 'codex model/list' | 'not reported' }

export class ModelEffortCatalog {
  private codex = new Map<string, CodexModelEfforts>();
  fetchedAt: string | null = null;
  error: string | null = null;

  setCodex(rows: CodexModelEfforts[], at = new Date().toISOString()) {
    this.codex = new Map(rows.map(r => [r.model, r]));
    this.fetchedAt = at; this.error = null;
  }
  setError(message: string) { this.error = message; }
  codexFor(model: string): CodexModelEfforts | undefined { return this.codex.get(model); }

  /** For an agent node with no requested or observed effort: the reported default for its harness and model. */
  effortDefault(harness: string, model: string | null): EffortDefault {
    if (harness === 'codex' && model) {
      const d = this.codex.get(model)?.defaultEffort;
      if (d) return { value: d, source: 'codex model/list' };
    }
    return { value: null, source: 'not reported' };
  }

  /** ChatGPT models gain what Codex reports for them (Codex runs the app's GPT reviewers and workers). */
  decorate(catalog: ModelCatalog): ModelCatalog {
    if (catalog.provider !== 'chatgpt' || this.codex.size === 0) return catalog;
    return { ...catalog, models: catalog.models.map((m): ModelInfo => {
      const c = this.codex.get(m.id);
      return c ? { ...m, codexDefaultEffort: c.defaultEffort, codexEfforts: c.supported } : m;
    }) };
  }
}
