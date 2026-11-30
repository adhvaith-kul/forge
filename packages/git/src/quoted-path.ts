import { InvariantError } from '#shared';

/** The single-character escapes git's C-style quoting uses; any other byte is written as three octal digits. */
const ESCAPED_BYTES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
const QUOTED = /"((?:[^"\\]|\\[abtnvfr"\\]|\\[0-3][0-7]{2})*)"/y;
const PIECE = /\\([0-7]{3})|\\(.)|[^\\]+/g;

/**
 * Reads git's C-quoted path that starts at `start` (a double quote): its real name, and where the text after it
 * begins. Escapes stand for bytes, so the name is decoded as UTF-8 only once all of them are known.
 */
export function readQuotedPath(text: string, start = 0): { path: string; end: number } {
  QUOTED.lastIndex = start;
  const match = QUOTED.exec(text);
  if (!match) throw new InvariantError('GIT_DIFF_PARSE', `Not a quoted path: ${text.slice(start, start + 200)}`);
  const bytes: Buffer[] = [];
  for (const [piece, octal, escape] of match[1]!.matchAll(PIECE)) {
    if (octal !== undefined) bytes.push(Buffer.from([Number.parseInt(octal, 8)]));
    else if (escape !== undefined) bytes.push(Buffer.from([ESCAPED_BYTES[escape]!]));
    else bytes.push(Buffer.from(piece, 'utf8'));
  }
  return { path: Buffer.concat(bytes).toString('utf8'), end: QUOTED.lastIndex };
}

/** The path of a `--- `, `+++ `, `rename to ` (…) line, which git quotes only when it has to. */
export function readDiffPath(text: string): string {
  // git ends an unquoted name that contains a space with a tab; a tab inside a name is always quoted.
  return text.startsWith('"') ? readQuotedPath(text).path : text.replace(/\t$/, '');
}

/**
 * The path of a `diff --git a/<path> b/<path>` line whose two names are the same. Only a rename or copy has two
 * different ones, and those are spelled out in lines of their own.
 */
export function readDiffGitPath(line: string): string {
  const names = line.slice('diff --git '.length);
  let a: string;
  let b: string;
  if (names.startsWith('"')) {
    const first = readQuotedPath(names);
    a = first.path;
    b = readDiffPath(names.slice(first.end + 1));
  } else {
    const middle = (names.length - 1) / 2;
    a = names.slice(0, middle);
    b = names.slice(middle + 1);
  }
  if (!a.startsWith('a/') || b !== `b/${a.slice(2)}`) {
    throw new InvariantError('GIT_DIFF_PARSE', `Cannot tell the file of: ${line.slice(0, 200)}`);
  }
  return a.slice(2);
}
