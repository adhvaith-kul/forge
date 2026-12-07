import { getModel, getModels, streamSimple, type Api, type Context, type ImageContent, type Message, type Model, type TextContent, type Tool } from '@mariozechner/pi-ai';
import { LIMITS, assert, type ProviderKind } from '#shared';
import { PI_AI_PROVIDERS, familyOfProvider } from './drivers.ts';
import { attachmentNotes } from './attachment-notes.ts';
import type { AgentRuntime, RuntimeMessage, RuntimeTurnRequest, RuntimeTurnResult, TurnUsage } from './types.ts';

/**
 * The model a pi-ai call with this provider and model id uses: the provider's catalog entry with that id, else the
 * provider's default model, else the catalog's first. Null for a provider pi-ai does not run. The runtime and the
 * prompt budget both resolve through this, so they never disagree.
 */
export function resolvePiModel(provider: ProviderKind, modelId: string): Model<Api> | null {
  const spec = PI_AI_PROVIDERS.find((p) => p.id === provider);
  if (!spec) return null;
  const catalog = getModels(spec.piProvider);
  return (
    catalog.find((m) => m.id === modelId) ??
    catalog.find((m) => m.id === spec.defaultModel) ??
    catalog[0] ??
    getModel(spec.piProvider, spec.defaultModel as never) ??
    null
  );
}

/**
 * The call's messages as pi-ai takes them. A user message is its text, then one block per attachment in order: an
 * image as itself when the model reads images (else a note saying it cannot), a text inside `<attachment>`, a PDF as a
 * note (only text and images are given to these models), a note as text. An image's bytes are read only when it is
 * sent as an image.
 */
export function toPiMessages(messages: readonly RuntimeMessage[], model: Pick<Model<Api>, 'id' | 'input' | 'api' | 'provider'>): Message[] {
  const readsImages = model.input.includes('image');
  return messages.map((m): Message => {
    if (m.role === 'user') {
      const content: Array<TextContent | ImageContent> = [{ type: 'text', text: m.content }];
      for (const a of m.attachments ?? []) {
        if (a.kind === 'image') {
          content.push(readsImages ? { type: 'image', data: a.data(), mimeType: a.mimeType } : { type: 'text', text: attachmentNotes.imageUnreadable(a.name, model.id) });
        } else if (a.kind === 'text') {
          content.push({ type: 'text', text: attachmentNotes.textBlock(a) });
        } else if (a.kind === 'note') {
          content.push({ type: 'text', text: a.text });
        } else {
          content.push({ type: 'text', text: attachmentNotes.pdfUnreadable(a) });
        }
      }
      return { role: 'user', content, timestamp: Date.now() };
    }
    return {
      role: 'assistant',
      content: [{ type: 'text', text: m.content }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop',
      timestamp: Date.now(),
    };
  });
}

/**
 * A turn's text when every tool round was used and the model was still calling tools: the last text it wrote (if
 * any), then a plain statement that it stopped without a final answer and the last tools it called. Never empty.
 */
export function roundsExhaustedText(maxRounds: number, lastText: string, toolCalls: RuntimeTurnResult['toolCalls']): string {
  const recent = toolCalls.slice(-5).map((c) => c.name);
  const note =
    `[Stopped after ${maxRounds} tool round${maxRounds === 1 ? '' : 's'} without a final answer: the model was still calling tools` +
    (recent.length ? ` (last: ${recent.join(', ')})` : '') +
    '. The work may be incomplete.]';
  const text = lastText.trim();
  return text ? `${text}\n\n${note}` : note;
}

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

    const model = resolvePiModel(req.provider, req.model);
    assert(model, 'PI_MODEL_NOT_FOUND', `No model found for ${spec.piProvider}/${req.model}`);

    const toolsByName = new Map((req.tools ?? []).map((t) => [t.name, t]));
    const piTools: Tool[] = (req.tools ?? []).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters as unknown as Tool['parameters'],
    }));

    const messages: Message[] = toPiMessages(req.messages, model);

    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    const toolCalls: RuntimeTurnResult['toolCalls'] = [];
    const maxRounds = Math.min(req.maxToolRounds ?? LIMITS.MAX_TOOL_ROUNDS, LIMITS.MAX_TOOL_ROUNDS);
    let finalText = '';
    /** The latest non-empty text the model wrote, kept for a turn that runs out of rounds. */
    let lastText = '';
    let finished = false;

    for (let round = 0; round < maxRounds; round++) {
      if (req.signal?.aborted) throw new Error('aborted');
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
        } else if (ev.type === 'thinking_delta') {
          if (ev.delta.length > 0) req.onThoughtDelta?.(ev.delta);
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
        finished = true;
        break;
      }

      messages.push(doneMessage);
      const messageText = roundText || doneMessage.content.filter((c) => c.type === 'text').map((c) => c.text).join('');
      if (messageText.trim()) lastText = messageText;
      const calls = doneMessage.content.filter((c) => c.type === 'toolCall');
      if (calls.length === 0) {
        finalText = messageText;
        finished = true;
        break;
      }

      for (const call of calls) {
        if (req.signal?.aborted) throw new Error('aborted');
        const handler = toolsByName.get(call.name);
        const args = (call.arguments ?? {}) as Record<string, unknown>;
        const detail = { id: call.id, input: args };
        req.onToolEvent?.({ phase: 'start', name: call.name, args, ...detail });
        let resultText: string;
        let isError = false;
        try {
          resultText = handler ? await handler.execute(args) : `Unknown tool: ${call.name}`;
        } catch (err) {
          if (req.signal?.aborted) {
            // Every call that starts also ends, on a stop too.
            req.onToolEvent?.({ phase: 'end', name: call.name, args, ...detail, status: 'cancelled' });
            throw err;
          }
          isError = true;
          resultText = `Tool error: ${(err as Error).message}`;
        }
        if (req.signal?.aborted) {
          req.onToolEvent?.({ phase: 'end', name: call.name, args, ...detail, status: 'cancelled' });
          throw new Error('aborted');
        }
        req.onToolEvent?.({ phase: 'end', name: call.name, args, result: resultText, ...detail, output: resultText, status: isError ? 'failed' : 'completed' });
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

    if (!finished) finalText = roundsExhaustedText(maxRounds, lastText, toolCalls);

    return {
      text: finalText,
      provider: req.provider,
      model: model.id,
      ...(req.model && model.id !== req.model
        ? { modelNote: `"${req.model}" is not in pi-ai's ${spec.piProvider} catalog; the turn ran on "${model.id}".` }
        : {}),
      tier: 'owned',
      family: familyOfProvider(req.provider, model.id),
      usage,
      toolCalls,
      durationMs: Date.now() - start,
    };
  }
}
