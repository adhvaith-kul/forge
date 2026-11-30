import { assert, type ProviderKind, type ProviderStatus } from '#shared';
import { AcpRuntime } from './acp-runtime.ts';
import { detectAllProviders, familyOfProvider, tierOfProvider } from './drivers.ts';
import { FakeRuntime, type FakeResponder } from './fake-runtime.ts';
import { PiAiRuntime } from './pi-runtime.ts';
import type { AgentRuntime, RuntimeRegistry, RuntimeTurnRequest, RuntimeTurnResult } from './types.ts';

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

  familyOf(provider: ProviderKind) {
    return familyOfProvider(provider);
  }

  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const rt = this.runtimes.find((r) => r.supports(req.provider));
    assert(rt, 'RUNTIME_NOT_FOUND', `No runtime registered for provider "${req.provider}"`);
    return rt.runTurn(req);
  }
}
