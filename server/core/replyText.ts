// A reply's text, split by the stream's own structure (docs/ARCHITECTURE.md §6.4a): the text a model writes between tool
// calls ("Now the subfeatures…") is progress narration, kept as activity entries; the message body is the text after the
// last tool call. The boundary is the provider's `tool_call` event — both adapters (Claude Code's stream, GPT's
// responses loop) emit their text deltas and tool calls in stream order — never anything read from the words.

export class ReplySegments {
  /** Text streamed since the last tool call (or since the start). */
  private current = '';
  /** The most recent non-blank segment that a tool call closed. */
  private lastClosed = '';
  private tools = false;

  text(delta: string) { this.current += delta; }

  /**
   * A tool call starts: the segment before it is closed. Returns that segment when it has any non-whitespace text (the
   * caller records it as a narration activity entry), else undefined.
   */
  toolCall(): string | undefined {
    const seg = this.current;
    this.current = '';
    this.tools = true;
    if (!seg.trim()) return undefined;
    this.lastClosed = seg;
    return seg.trim();
  }

  get usedTools() { return this.tools; }

  /**
   * The message body. Without tool calls: the provider's whole text (`providerText`), unchanged. With tool calls: the
   * text after the last one; when the model wrote nothing after its last call, the last segment it did write (so a reply
   * that ends with a tool call is not empty); when nothing was streamed at all, the provider's text.
   */
  body(providerText: string): string {
    if (!this.tools) return providerText;
    if (this.current.trim()) return this.current.trim();
    if (this.lastClosed) return this.lastClosed.trim();
    return providerText;
  }
}
