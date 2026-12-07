// How attachments are described in text: sizes and line counts, the same way the chat UI (@namay-foundry/chat) shows them.

/** A byte count as "512 B", "1.5 KB", "12 MB". */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  if (unit === 0) return `${Math.round(value)} B`;
  const rounded = value >= 10 ? Math.round(value) : Math.round(value * 10) / 10;
  return `${rounded} ${units[unit]}`;
}

/** Lines of a text: 0 for "", else the parts between line breaks, a break at the very end not starting another. */
export function countLines(text: string): number {
  if (text === '') return 0;
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}

/** The line an attachment is named by where its content is not given: `[Attached: name (type, size)]`. */
export function attachmentReference(a: { name: string; mimeType: string; sizeBytes: number }): string {
  return `[Attached: ${a.name} (${a.mimeType}, ${formatBytes(a.sizeBytes)})]`;
}
