import type { ModelFamily, ProviderKind } from './types.ts';

/**
 * The model family behind a provider. OpenRouter serves several families, so its model's `vendor/` prefix decides when
 * a model is given; a provider with no explicit rule is `open`.
 */
export function familyOfProvider(provider: ProviderKind, model?: string): ModelFamily {
  if (provider === 'claude-acp' || provider === 'pi-anthropic') return 'claude';
  if (provider === 'codex-acp' || provider === 'pi-openai') return 'openai';
  if (provider === 'antigravity-acp' || provider === 'pi-google') return 'gemini';
  if (provider === 'fake') return 'fake';
  if (provider === 'pi-openrouter' && model) {
    const prefix = model.trim().toLowerCase().split('/')[0];
    if (prefix === 'anthropic') return 'claude';
    if (prefix === 'openai') return 'openai';
    if (prefix === 'google') return 'gemini';
  }
  return 'open';
}
