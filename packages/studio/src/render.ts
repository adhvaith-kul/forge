import { assert, type ArchitectureDraft, type ProposedTask, type ScopeBrief, type SimplicityCut, type TurnReceipt } from '#shared';
import type { RuntimeTurnResult } from '#runtime';
import { bullets } from './parse.ts';

/** Deterministic rendering and validation of studio records; no I/O, no state. */

/** Distinct tool names one receipt lists. */
const MAX_RECEIPT_TOOLS = 100;

/** Builds the per-turn usage & activity receipt stored on every agent StudioMessage. */
export function buildTurnReceipt(result: RuntimeTurnResult, sessionId: string, note?: string): TurnReceipt {
  const counts = new Map<string, number>();
  for (const { name } of result.toolCalls) {
    if (counts.has(name) || counts.size < MAX_RECEIPT_TOOLS) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const combinedNote = [note, result.modelNote].filter((s): s is string => Boolean(s && s.trim())).join(' · ');
  return {
    provider: result.provider,
    model: result.model,
    tier: result.tier,
    sessionId,
    inputTokens: Math.max(0, Math.round(result.usage.inputTokens)),
    outputTokens: Math.max(0, Math.round(result.usage.outputTokens)),
    cacheReadTokens: Math.max(0, Math.round(result.usage.cacheReadTokens)),
    costUsd: Math.max(0, result.usage.costUsd),
    durationMs: Math.max(0, Math.round(result.durationMs)),
    toolsUsed: [...counts.keys()],
    toolCounts: Object.fromEntries(counts),
    ...(combinedNote ? { note: combinedNote } : {}),
  };
}

/** Markdown rendering of a Scope Brief, carried forward as context to later phases (the chat shows `chatReply`, not this). */
export function renderScopeBrief(brief: ScopeBrief): string {
  const sections: string[] = [`### Scope\n${brief.summary}`];
  if (brief.directions.length) sections.push(`**Directions**\n${bullets(brief.directions)}`);
  if (brief.flaws.length) sections.push(`**Flaws & blind spots**\n${bullets(brief.flaws)}`);
  sections.push(
    `**Open-source check**\n${brief.ossTools.length ? bullets(brief.ossTools.map((t) => `${t.name}: ${t.why}`)) : '- None worth adding.'}`,
  );
  sections.push(`**v1**\n${bullets(brief.priorities.v1)}`);
  if (brief.priorities.defer.length) sections.push(`**Deferred**\n${bullets(brief.priorities.defer)}`);
  if (brief.assumptions.length) sections.push(`**Assumptions**\n${bullets(brief.assumptions)}`);
  if (brief.openQuestions.length) {
    sections.push(
      `**Open questions**\n${bullets(brief.openQuestions.map((q) => `${q.question}${q.decisionId ? ' (Decision in Inbox)' : ''}`))}`,
    );
  }
  return sections.join('\n\n');
}

/**
 * The locked spec written to `.assembly-line/`: the architect's markdown plus the user's current
 * Verification, enabled build modules, and simplicity-cut toggles. Deterministic in the draft.
 */
export function composeSpecMarkdown(draft: ArchitectureDraft): string {
  const parts = [draft.specMarkdown.trim(), `## Verification\n${draft.verification}`];
  const enabled = draft.proposedTasks.filter((t) => t.enabled);
  if (enabled.length) {
    parts.push(
      `## Build Modules\n${bullets(enabled.map((t) => `${t.moduleTag ? `[${t.moduleTag}] ` : ''}${t.title}${t.verification ? ` (verify: ${t.verification})` : ''}`))}`,
    );
  }
  const applied = draft.simplicityCuts.filter((c) => c.applied);
  if (applied.length) parts.push(`## Simplicity Cuts (out of scope)\n${bullets(applied.map((c) => (c.rationale ? `${c.text} (${c.rationale})` : c.text)))}`);
  // An architect cut the user restored is back in scope; an un-applied Second Opinion cut is only a suggestion.
  const restored = draft.simplicityCuts.filter((c) => !c.applied && c.source === 'architect');
  if (restored.length) parts.push(`## Restored (back in scope)\n${bullets(restored.map((c) => c.text))}`);
  return parts.join('\n\n');
}

/** Proposed tasks must have unique ids and depend only on EARLIER tasks (lower-triangular build order). */
export function assertProposedTaskOrder(tasks: readonly ProposedTask[]): void {
  const seen = new Set<string>();
  for (const t of tasks) {
    assert(!seen.has(t.id), 'ARCH_TASK_DUPLICATE', `Duplicate proposed task id "${t.id}"`);
    for (const dep of t.dependsOn) {
      assert(seen.has(dep), 'ARCH_TASK_ORDER', `Task "${t.id}" depends on "${dep}", which is not an earlier task`);
    }
    seen.add(t.id);
  }
}

export function assertUniqueCutIds(cuts: readonly SimplicityCut[]): void {
  const ids = new Set(cuts.map((c) => c.id));
  assert(ids.size === cuts.length, 'ARCH_CUT_DUPLICATE', 'Simplicity cut ids must be unique');
}
