import { getModel, getModels, streamSimple, type Context, type Message, type Tool } from '@mariozechner/pi-ai';
import { LIMITS, assert, type ProviderKind } from '#shared';
import { PI_AI_PROVIDERS, familyOfProvider } from './drivers.ts';
import type { AgentRuntime, RuntimeTurnRequest, RuntimeTurnResult, TurnUsage } from './types.ts';

/**
 * Tier 1 Runtime: Owned message array powered by @mariozechner/pi-ai.
 * Enables surgical per-item context pruning, exact cache/cost telemetry, and seamless
 * cross-family handoffs across Anthropic, OpenAI, Google, and OpenRouter.
 */
export class PiAiRuntime implements AgentRuntime {
  readonly id = 'pi-ai';

  supports(provider: ProviderKind): boolean {
    return PI_AI_PROVIDERS.some((p) => p.id === provider);
  }

  tierOf() {
    return 'owned' as const;
  }

  async runTurn(req: RuntimeTurnRequest): Promise<RuntimeTurnResult> {
    const start = Date.now();
    const spec = PI_AI_PROVIDERS.find((p) => p.id === req.provider);
    assert(spec, 'PI_UNSUPPORTED_PROVIDER', `PiAiRuntime does not support ${req.provider}`);

    const apiKey = req.apiKeys?.[spec.id] || req.apiKeys?.[spec.envVar] || process.env[spec.envVar];
    assert(apiKey && apiKey.trim().length > 0, 'PI_MISSING_API_KEY', `Missing API key for ${spec.label} (${spec.envVar})`);

    const catalog = getModels(spec.piProvider);
    const model =
      catalog.find((m) => m.id === req.model) ??
      catalog.find((m) => m.id === spec.defaultModel) ??
      catalog[0] ??
      getModel(spec.piProvider, spec.defaultModel as never);
    assert(model, 'PI_MODEL_NOT_FOUND', `No model found for ${spec.piProvider}/${req.model}`);

    const toolsByName = new Map((req.tools ?? []).map((t) => [t.name, t]));
    const piTools: Tool[] = (req.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters as unknown as Tool['parameters'],
    }));

    const messages: Message[] = req.messages.map((m) =>
      m.role === 'user'
        ? { role: 'user', content: [{ type: 'text', text: m.content }], timestamp: Date.now() }
        : {
            role: 'assistant',
            content: [{ type: 'text', text: m.content }],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
            stopReason: 'stop',
            timestamp: Date.now(),
          },
    );

    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    const toolCalls: RuntimeTurnResult['toolCalls'] = [];
    const maxRounds = Math.min(req.maxToolRounds ?? LIMITS.MAX_TOOL_ROUNDS, LIMITS.MAX_TOOL_ROUNDS);
    let finalText = '';

    for (let round = 0; round < maxRounds; round++) {
      const ctx: Context = {
        systemPrompt: req.systemPrompt,
        messages,
        tools: piTools.length > 0 ? piTools : undefined,
      };
      const eventStream = streamSimple(model, ctx, {
        apiKey,
        signal: req.signal,
        cacheRetention: 'short',
      });

      let roundText = '';
      let doneMessage: Message | null = null;

      for await (const ev of eventStream) {
        if (ev.type === 'text_delta') {
          roundText += ev.delta;
          req.onTextDelta?.(ev.delta);
        } else if (ev.type === 'done') {
          doneMessage = ev.message;
          usage.inputTokens += ev.message.usage.input;
          usage.outputTokens += ev.message.usage.output;
          usage.cacheReadTokens += ev.message.usage.cacheRead;
          usage.cacheWriteTokens += ev.message.usage.cacheWrite;
          usage.costUsd += ev.message.usage.cost.total;
        } else if (ev.type === 'error') {
          throw new Error(ev.error.errorMessage || `Provider error (${ev.reason})`);
        }
      }

      if (!doneMessage || doneMessage.role !== 'assistant') {
        finalText = roundText;
        break;
      }

      messages.push(doneMessage);
      const calls = doneMessage.content.filter((c) => c.type === 'toolCall');
      if (calls.length === 0) {
        finalText = roundText || doneMessage.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
        break;
      }

      for (const call of calls) {
        const handler = toolsByName.get(call.name);
        const args = (call.arguments ?? {}) as Record<string, unknown>;
        req.onToolEvent?.({ phase: 'start', name: call.name, args });
        let resultText: string;
        let isError = false;
        try {
          resultText = handler ? await handler.execute(args) : `Unknown tool: ${call.name}`;
        } catch (err) {
          isError = true;
          resultText = `Tool error: ${(err as Error).message}`;
        }
        req.onToolEvent?.({ phase: 'end', name: call.name, args, result: resultText });
        toolCalls.push({ name: call.name, args, result: resultText });
        messages.push({
          role: 'toolResult',
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: 'text', text: resultText }],
          isError,
          timestamp: Date.now(),
        });
      }
    }

    return {
      text: finalText,
      provider: req.provider,
      model: model.id,
      tier: 'owned',
      family: familyOfProvider(req.provider),
      usage,
      toolCalls,
      durationMs: Date.now() - start,
    };
  }
}
