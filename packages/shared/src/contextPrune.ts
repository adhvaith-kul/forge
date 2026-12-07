import type { ContextItem } from './types.ts';

/** Tool outputs older than the newest this many unpruned ones are stale. */
const FRESH_TOOL_ITEMS = 4;
/** Below this many tokens a stale tool output is not worth folding. */
const MIN_PRUNABLE_TOKENS = 120;

/**
 * What an epoch prune folds into vault pointers, in order: superseded reads of a file and stale tool outputs, never
 * pinned items, system prompts or Blueprint docs. The one rule of both `ContextEngine.runEpochPrune` and the Prune Stale
 * button's enabled state. Pure.
 */
export function prunableItems<T extends Pick<ContextItem, 'id' | 'category' | 'filePath' | 'pinned' | 'pruned' | 'tokens'>>(
  items: readonly T[],
): Array<{ item: T; reason: 'superseded file read' | 'folded stale tool output' }> {
  const latestOfFile = new Map<string, string>();
  for (const item of items) if (item.filePath && !item.pruned) latestOfFile.set(item.filePath, item.id);
  const tools = items.filter((i) => i.category === 'tools' && !i.pruned);
  const stale = new Set(tools.slice(0, Math.max(0, tools.length - FRESH_TOOL_ITEMS)).map((i) => i.id));
  const found: Array<{ item: T; reason: 'superseded file read' | 'folded stale tool output' }> = [];
  for (const item of items) {
    if (item.pruned || item.pinned || item.category === 'system' || item.category === 'blueprint') continue;
    if (item.filePath && latestOfFile.get(item.filePath) !== item.id) found.push({ item, reason: 'superseded file read' });
    else if (stale.has(item.id) && item.tokens > MIN_PRUNABLE_TOKENS) found.push({ item, reason: 'folded stale tool output' });
  }
  return found;
}
