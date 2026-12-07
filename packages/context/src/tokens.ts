/** Deterministic token estimator for live /context budgeting (no external tokenizer dependency). */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  // Standard conservative approximation: ~3.8 chars per token for mixed English + code/JSON
  return Math.max(1, Math.ceil(text.length / 3.8));
}

const MODEL_WINDOWS: Array<[RegExp, number]> = [
  [/claude-.*(opus|sonnet|haiku)|claude-/i, 200_000],
  [/gemini-2\.5|gemini-3|gemini-4|gemini-/i, 1_000_000],
  [/gpt-5|gpt-6|o3|o4|codex/i, 256_000],
  [/gpt-4o|gpt-4\.1/i, 128_000],
  [/deepseek|qwen|llama|mistral/i, 128_000],
];

/**
 * The window a model is assumed to have when nothing better is known: neither the runtime (pi-ai's catalog) nor the
 * agent itself (an ACP `usage_update`) has said. Snapshots that use it are marked `usageSource: 'estimated'`, and a
 * window the agent reports replaces it (`ContextEngine.recordReportedUsage`).
 */
export function modelContextWindow(model: string): number {
  for (const [re, win] of MODEL_WINDOWS) {
    if (re.test(model)) return win;
  }
  return 200_000;
}
