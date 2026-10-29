// Server-sent events parsing shared by the HTTP streaming adapters (ChatGPT Responses, OpenRouter chat completions).

/** Minimal SSE parser yielding parsed JSON `data:` payloads. */
export async function* sseEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>> {
  const decoder = new TextDecoder();
  let buf = '';
  let data: string[] = [];
  const reader = body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n')) >= 0) {
        let line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          if (data.length) {
            const payload = data.join('\n');
            data = [];
            if (payload === '[DONE]') continue;
            try { yield JSON.parse(payload) as Record<string, unknown>; } catch { /* ignore malformed */ }
          }
          continue;
        }
        if (line.startsWith(':')) continue;
        if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (data.length) {
      const payload = data.join('\n');
      if (payload !== '[DONE]') { try { yield JSON.parse(payload) as Record<string, unknown>; } catch { /* ignore */ } }
    }
  } finally {
    reader.releaseLock();
  }
}
