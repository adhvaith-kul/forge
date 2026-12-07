import { assert, type ProviderKind, type ProviderStatus } from '#shared';
import { AcpRuntime } from './acp-runtime.ts';
import { detectAllProviders, familyOfProvider, tierOfProvider } from './drivers.ts';
import { FakeRuntime, type FakeResponder } from './fake-runtime.ts';
import { PiAiRuntime, resolvePiModel } from './pi-runtime.ts';
import type { AgentRuntime, ModelInput, RuntimeRegistry, RuntimeTurnRequest, RuntimeTurnResult } from './types.ts';

export class DefaultRuntimeRegistry implements RuntimeRegistry {
  private readonly runtimes: AgentRuntime[];

  constructor(opts: { runtimes?: AgentRuntime[]; fakeResponder?: FakeResponder } = {}) {
    this.runtimes = opts.runtimes ?? [
      new PiAiRuntime(),
      new AcpRuntime(),
      new FakeRuntime(opts.fakeResponder),
    ];
  }

  detectProviders(apiKeys?: Partial<Record<string, string>>): Promise<ProviderStatus[]> {
    return detectAllProviders(apiKeys);
  }

  tierOf(provider: ProviderKind) {
    return tierOfProvider(provider);
  }

  familyOf(provider: ProviderKind, model?: string) {
    const resolvedModel = model ? (resolvePiModel(provider, model)?.id ?? model) : undefined;
    return familyOfProvider(provider, resolvedModel);
  }

  /** For a pi-ai provider, the window of the model `PiAiRuntime` resolves to (`resolvePiModel`); else null. */
  contextWindowOf(provider: ProviderKind, model: string): number | null {
    return resolvePiModel(provider, model)?.contextWindow ?? null;
  }

  /** For a pi-ai provider, the resolved model's id and whether its input takes images; else null (ACP knows only at `initialize`). */
  modelInputOf(provider: ProviderKind, model: string): ModelInput | null {
    const resolved = resolvePiModel(provider, model);
    return resolved ? { modelId: resolved.id, images: resolved.input.includes('image') } : null;
  }

  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const rt = this.runtimes.find((r) => r.supports(req.provider));
    assert(rt, 'RUNTIME_NOT_FOUND', `No runtime registered for provider "${req.provider}"`);
    return rt.runTurn(req);
  }
}
