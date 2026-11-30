import { LIMITS } from '#shared';
import type { Store, VaultReader } from '#store';

export interface VaultCaptureResult {
  inlineText: string;
  vaulted: boolean;
  handle: string | null;
  byteLength: number;
}

/**
 * context-mode inspired output isolator: keeps oversized raw tool outputs, test logs,
 * and file dumps out of the active LLM context window by storing them in SQLite FTS5
 * behind a compact query handle.
 */
export class ContextVault {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  captureIfLarge(input: {
    projectId: string;
    sessionId?: string | null;
    sourceTool: string;
    label: string;
    rawContent: string;
    inlineLimit?: number;
  }): VaultCaptureResult {
    const limit = input.inlineLimit ?? LIMITS.MAX_INLINE_TOOL_CHARS;
    const raw = input.rawContent.slice(0, LIMITS.MAX_VAULT_ENTRY_BYTES);
    const byteLength = Buffer.byteLength(raw, 'utf8');

    if (raw.length <= limit) {
      return { inlineText: raw, vaulted: false, handle: null, byteLength };
    }

    const lines = raw.split('\n');
    const head = lines.slice(0, 12).join('\n').slice(0, 800);
    const tail = lines.length > 20 ? lines.slice(-8).join('\n').slice(0, 600) : '';
    const summary = `${input.label} (${lines.length} lines, ${(byteLength / 1024).toFixed(1)} KB)`;

    const entry = this.store.putVaultEntry({
      projectId: input.projectId,
      sessionId: input.sessionId ?? null,
      sourceTool: input.sourceTool,
      label: input.label,
      summary,
      rawContent: raw,
    });

    const inlineParts = [
      `[Vaulted output: ${entry.handle} · ${summary}]`,
      'Preview (head):',
      head,
    ];
    if (tail) {
      inlineParts.push('...', 'Preview (tail):', tail);
    }
    inlineParts.push(
      `Use context_query(handle="${entry.handle}", query="..." or startLine/endLine) to inspect specific parts without bloating context.`,
    );

    return {
      inlineText: inlineParts.join('\n'),
      vaulted: true,
      handle: entry.handle,
      byteLength,
    };
  }

  /** Reads or searches the vault as a session of `sideChatId` (null: of no side chat), which decides what is there. */
  query(
    projectId: string,
    params: { handle?: string; query?: string; startLine?: number; endLine?: number },
    sideChatId: string | null = null,
  ): string {
    const asking: VaultReader = { projectId, sideChatId };
    if (params.handle) {
      const entry = this.store.getVaultEntry(params.handle, asking);
      if (!entry) {
        return `Vault handle "${params.handle}" not found in this project.`;
      }
      const lines = entry.rawContent.split('\n');
      if (params.query) {
        const needle = params.query.toLowerCase();
        const hits: string[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]!.toLowerCase().includes(needle)) {
            hits.push(`${i + 1}: ${lines[i]}`);
            if (hits.length >= 40) break;
          }
        }
        return hits.length
          ? `Matches in ${entry.handle} (${entry.label}):\n${hits.join('\n')}`
          : `No lines matching "${params.query}" in ${entry.handle} (${lines.length} lines).`;
      }
      const start = Math.max(1, params.startLine ?? 1);
      const end = Math.min(lines.length, params.endLine ?? start + 79);
      const slice = lines.slice(start - 1, end).map((l, idx) => `${start + idx}: ${l}`);
      return `Lines ${start}-${end} of ${lines.length} (${entry.handle} · ${entry.label}):\n${slice.join('\n')}`;
    }

    if (params.query) {
      const hits = this.store.searchVault(asking, params.query, 8);
      if (!hits.length) return `No vaulted outputs matched "${params.query}".`;
      return hits.map((h) => `- ${h.handle} (${h.label}): ${h.snippet}`).join('\n');
    }

    return 'Provide either a vault handle or a search query.';
  }
}
