// A ticket's code changes for the owner (Build › Tickets › Changes). Fixed rules, no guessing:
//
//   which commit   the `commit` asked for (must be one of the ticket's recorded outputs), else the undecided merge
//                  candidate's commit, else the newest merged candidate's commit, else the newest output.
//   against what   three-dot: the merge base of the commit with the base it lands on —
//                    not merged yet  → the project's base branch tip now ("current main")
//                    merged          → the base branch just before that merge (the merge commit's first parent)
//                  A two-dot diff against the attempt's stored base_sha would show everything merged into main since
//                  then as deletions (seen in the live demo); `git diff main...commit` shows only what the change does.
//   per file       the file list comes first (git diff --numstat/--name-status -z, a fixed format); each file's patch is
//                  loaded on its own and cut at FILE_DIFF_LIMIT bytes with an explicit `truncated` flag.

/** Each file's patch is cut at this many bytes (the owner's view says so explicitly; nothing partial looks complete). */
export const FILE_DIFF_LIMIT = 256_000;

export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'type_changed' | 'other';
export interface DiffFileEntry {
  path: string;
  status: DiffFileStatus;
  /** Lines added / removed (null for binary files, which git reports as "-"). */
  additions: number | null;
  deletions: number | null;
  binary: boolean;
}

const STATUS: Record<string, DiffFileStatus> = { A: 'added', M: 'modified', D: 'deleted', T: 'type_changed' };

/**
 * Parses `git diff --no-renames --numstat -z` ("added\tdeleted\tpath\0" per file; "-\t-\t" for binary files) and
 * `git diff --no-renames --name-status -z` ("M\0path\0" per file) into one entry per file, in git's order.
 */
export function parseDiffFiles(numstatZ: string, nameStatusZ: string): DiffFileEntry[] {
  const status = new Map<string, DiffFileStatus>();
  const ns = nameStatusZ.split('\0');
  for (let i = 0; i + 1 < ns.length; i += 2) {
    const code = ns[i];
    if (!code) break;
    status.set(ns[i + 1], STATUS[code[0]] ?? 'other');
  }
  const out: DiffFileEntry[] = [];
  for (const rec of numstatZ.split('\0')) {
    if (!rec) continue;
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(rec);
    if (!m) continue;
    const binary = m[1] === '-' && m[2] === '-';
    out.push({ path: m[3], status: status.get(m[3]) ?? 'other', additions: binary ? null : Number(m[1]), deletions: binary ? null : Number(m[2]), binary });
  }
  return out;
}

export interface DiffOutput { attempt: number; output: number; commitSha: string }
export interface DiffMerge { commitSha: string; status: string; mergeCommit: string | null }
export type DiffTarget =
  | { ok: true; commitSha: string; attempt: number; output: number; mergedAs: string | null }
  | { ok: false; status: number; message: string };

const UNDECIDED = ['awaiting_owner', 'ready_to_merge', 'merging'];
const LANDED = ['merged', 'reverted'];

/** Which commit the Changes view shows, and the merge it landed as (if any). Explicit records only (see the header). */
export function diffTarget(o: { outputs: DiffOutput[]; merges: DiffMerge[]; commit?: string | null }): DiffTarget {
  if (!o.outputs.length) return { ok: false, status: 404, message: 'This ticket has no output yet.' };
  const byCommit = (sha: string) => o.outputs.filter(x => x.commitSha === sha).at(-1);
  let out: DiffOutput | undefined;
  if (o.commit) {
    out = byCommit(o.commit);
    if (!out) return { ok: false, status: 404, message: 'That commit is not one of this ticket\'s outputs.' };
  } else {
    const pending = o.merges.filter(m => UNDECIDED.includes(m.status)).at(-1);
    const landed = o.merges.filter(m => LANDED.includes(m.status) && m.mergeCommit).at(-1);
    out = (pending && byCommit(pending.commitSha)) ?? (landed && byCommit(landed.commitSha))
      ?? [...o.outputs].sort((a, b) => a.attempt - b.attempt || a.output - b.output).at(-1)!;
  }
  const landedAs = o.merges.filter(m => LANDED.includes(m.status) && m.mergeCommit && m.commitSha === out!.commitSha).at(-1);
  return { ok: true, commitSha: out.commitSha, attempt: out.attempt, output: out.output, mergedAs: landedAs?.mergeCommit ?? null };
}
