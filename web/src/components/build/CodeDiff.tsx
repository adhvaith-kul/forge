// Build › Tickets › Changes: the real diff of a ticket's change, file by file (GET /tickets/:id/diff, then each file's
// patch on its own). Explicit rules only:
// - Which commit and against what: the server's rule (three-dot against the base it lands on; ticketDiff.ts).
// - Protected files are listed first, then git's order. A file opens by default when it is text and has at most
//   AUTO_OPEN_LINES changed lines and is among the first AUTO_OPEN_FILES; every other file loads when the owner opens it.
// - A patch the server cut at its byte limit says so at the top and where it stops; nothing partial looks complete.
// - A reviewer's finding sits under the line it names: an exact lookup of its explicit file and new-file line. Findings
//   whose line is not in the shown hunks are listed at the top of their file; findings on other files after the files.
// Layout (GitHub's "Files changed"): a 44px bar; the file tree (320px, 32px rows, files grouped under their directory)
// beside the files when the ticket is at least 960px wide (an explicit container query); narrower, a Files toggle in the
// bar opens it over the diff from the left (picking a file closes it); each file's header sticks at
// the top while its diff scrolls (44px); diff rows are 24px of 12px mono.
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api.ts';
import type { OutputTimelineEntry, ReviewFinding, TicketDiff, TicketDiffFile } from '../../types.ts';
import { parsePatch, shownNewLines, type ParsedPatch } from '../../unifiedDiff.ts';
import { Banner, EmptyState, IconButton, MetaLine, RowButton, Select, Tag, Twisty, cx } from '../../ui/index.ts';
import { CommitHash } from '../CommitHash.tsx';
import { REVIEWER_LABEL } from '../Merge.tsx';
import { REVIEW_ROLE_LABEL, type ReviewRole, type ReviewerKind } from '../../types.ts';

export const AUTO_OPEN_LINES = 400;
export const AUTO_OPEN_FILES = 12;
const STATUS_WORD: Record<TicketDiff['files'][number]['status'], string> = { added: 'added', modified: 'modified', deleted: 'deleted', type_changed: 'type changed', other: 'changed' };

export interface PlacedFinding extends ReviewFinding { who: string }

/** A finding's author, by the reviewer's explicit role or kind. */
export const findingAuthor = (r: { reviewer: string; role: string | null }) =>
  r.role && r.role in REVIEW_ROLE_LABEL ? REVIEW_ROLE_LABEL[r.role as ReviewRole] : `${REVIEWER_LABEL[r.reviewer as ReviewerKind] ?? r.reviewer} reviewer`;

export function CodeDiff({ ticketId, outputs, stamp }: { ticketId: string; outputs: OutputTimelineEntry[]; stamp: string }) {
  const [commit, setCommit] = useState<string | undefined>(undefined);
  const [d, setD] = useState<TicketDiff | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jump, setJump] = useState({ path: '', seq: 0 });
  // Below 960px the tree is hidden until the owner opens it (the toggle exists only there; CSS container query).
  const [tree, setTree] = useState(false);
  useEffect(() => {
    let live = true;
    setError(null);
    api.ticketDiff(ticketId, commit).then(r => { if (live) setD(r); }, e => { if (live) { setD(null); setError((e as Error).message); } });
    return () => { live = false; };
  }, [ticketId, commit, stamp]);
  const withCommit = outputs.filter(o => o.commit);
  // The findings of the shown output's reviews, by file (explicit file and line from each reviewer's structured verdict).
  const findings = useMemo(() => {
    const o = d ? outputs.find(x => x.commit === d.commit) : undefined;
    const by = new Map<string, PlacedFinding[]>();
    for (const r of o?.reviews ?? []) for (const f of r.findings) {
      const list = by.get(f.file) ?? [];
      list.push({ ...f, who: findingAuthor(r) });
      by.set(f.file, list);
    }
    return by;
  }, [d, outputs]);

  if (error) return <EmptyState inline title="No changes to show">{error}</EmptyState>;
  if (!d) return <p className="hint">Loading the changes…</p>;
  const files = [...d.files].sort((a, b) => Number(b.protected) - Number(a.protected));
  const add = d.files.reduce((n, f) => n + (f.additions ?? 0), 0);
  const del = d.files.reduce((n, f) => n + (f.deletions ?? 0), 0);
  const elsewhere = [...findings.entries()].filter(([file]) => !d.files.some(f => f.path === file));
  return (
    <div className={cx('cd', tree && 'is-tree-open')}>
      <div className="cd-bar">
        {files.length > 0 && <IconButton size="sm" icon="files" className="cd-tree-toggle" pressed={tree}
          label={tree ? 'Hide the changed files' : 'Show the changed files'} onClick={() => setTree(v => !v)} />}
        {withCommit.length > 1 ? (
          <Select size="sm" label="Output to show" value={d.commit} onChange={(c: string) => setCommit(c)}
            options={withCommit.map(o => ({ value: o.commit!, label: `Attempt ${o.attempt} · output ${o.output}`, secondary: o.commit!.slice(0, 8) }))} />
        ) : <span>Attempt {d.attempt} · output {d.output}</span>}
        <MetaLine tone="meta">
          <CommitHash sha={d.commit} />
          <span data-tip={`git diff ${d.base.sha.slice(0, 12)}...${d.commit.slice(0, 12)} — against the merge base ${d.mergeBase.slice(0, 12)}`}>
            {d.base.kind === 'current' ? `against ${d.base.branch} now` : `against ${d.base.branch} before the merge`}</span>
          <span className="num">{d.files.length} file{d.files.length === 1 ? '' : 's'} · <span className="cd-add">+{add}</span> <span className="cd-del">−{del}</span></span>
        </MetaLine>
      </div>
      <div className="cd-main">
        {files.length > 0 && <FileTree files={files} findings={findings} onPick={path => { setJump(j => ({ path, seq: j.seq + 1 })); setTree(false); }} />}
        <div className="cd-scroll">
          {d.files.length === 0 ? <EmptyState inline title="No file changes">This output changes no files against {d.base.branch}.</EmptyState> : (
            <ul className="cd-files">
              {files.map((f, i) => (
                <DiffFile key={`${d.commit}:${f.path}`} ticketId={ticketId} commit={d.commit} f={f} limit={d.limit} findings={findings.get(f.path) ?? []}
                  jump={jump.path === f.path ? jump.seq : 0}
                  open={!f.binary && (f.additions ?? 0) + (f.deletions ?? 0) <= AUTO_OPEN_LINES && i < AUTO_OPEN_FILES} />
              ))}
            </ul>
          )}
          {elsewhere.length > 0 && (
            <section className="cd-elsewhere" aria-label="Findings on files outside this change">
              <h3 className="subhead">Findings on files outside this change</h3>
              <ul className="cd-findings">{elsewhere.flatMap(([file, fs]) => fs.map((f, k) => <FindingRow key={`${file}:${k}`} f={f} where />))}</ul>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}

/** A file's directory ("" at the root) and its name: the path split at its last "/". */
const splitPath = (p: string) => { const i = p.lastIndexOf('/'); return { dir: i < 0 ? '' : p.slice(0, i), name: p.slice(i + 1) }; };

/** GitHub's file tree, one level: each directory (in the files' order) with its files under it. Choosing a file opens it and scrolls to it. */
function FileTree({ files, findings, onPick }: { files: TicketDiff['files']; findings: Map<string, PlacedFinding[]>; onPick: (path: string) => void }) {
  const dirs: { dir: string; files: TicketDiff['files'] }[] = [];
  for (const f of files) {
    const { dir } = splitPath(f.path);
    const g = dirs.find(x => x.dir === dir);
    if (g) g.files.push(f); else dirs.push({ dir, files: [f] });
  }
  return (
    <nav className="cd-tree" aria-label="Changed files">
      <ul>
        {dirs.map(g => (
          <li key={g.dir}>
            {g.dir && <span className="cd-tree-dir" data-tip={g.dir}>{g.dir}/</span>}
            <ul>{g.files.map(f => {
              const n = findings.get(f.path)?.length ?? 0;
              return (
                <li key={f.path}>
                  <RowButton className={cx('cd-tree-file', !!g.dir && 'is-nested')} onClick={() => onPick(f.path)} data-tip={f.path}>
                    <span className="cd-tree-name">{splitPath(f.path).name}</span>
                    {n > 0 && <span className="cd-tree-findings" aria-label={`${n} finding${n === 1 ? '' : 's'}`}>{n}</span>}
                    {f.binary ? <span className="hint">bin</span> : <span className="num cd-counts"><span className="cd-add">+{f.additions}</span> <span className="cd-del">−{f.deletions}</span></span>}
                  </RowButton>
                </li>
              );
            })}</ul>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function DiffFile({ ticketId, commit, f, limit, findings, open: initial, jump }: {
  ticketId: string; commit: string; f: TicketDiff['files'][number]; limit: number; findings: PlacedFinding[]; open: boolean;
  /** Changes each time the file tree picks this file: open it and scroll it to the top. */
  jump: number;
}) {
  const [open, setOpen] = useState(initial);
  const ref = useRef<HTMLLIElement>(null);
  useEffect(() => { if (jump) { setOpen(true); ref.current?.scrollIntoView({ block: 'start' }); } }, [jump]);
  const [file, setFile] = useState<TicketDiffFile | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open || file || f.binary) return;
    let live = true;
    api.ticketDiffFile(ticketId, f.path, commit).then(r => { if (live) setFile(r); }, e => { if (live) setError((e as Error).message); });
    return () => { live = false; };
  }, [open, ticketId, commit, f.path, f.binary, file]);
  const parsed = useMemo(() => (file ? parsePatch(file.patch, file.truncated) : null), [file]);
  const lines = (f.additions ?? 0) + (f.deletions ?? 0);
  return (
    <li className={cx('cd-file', f.protected && 'is-protected')} ref={ref}>
      <RowButton className="cd-file-head" expanded={open} onClick={() => setOpen(v => !v)}>
        <Twisty open={open} />
        <code className="cd-path">{f.path}</code>
        {f.protected && <Tag tone="warn" tip="Matches one of your protected-path rules">protected</Tag>}
        {f.status !== 'modified' && <Tag>{STATUS_WORD[f.status]}</Tag>}
        {findings.length > 0 && <Tag tip="Reviewer findings on this file">{findings.length} finding{findings.length === 1 ? '' : 's'}</Tag>}
        <span className="spacer" />
        {f.binary ? <span className="hint">binary</span> : <span className="num cd-counts"><span className="cd-add">+{f.additions}</span> <span className="cd-del">−{f.deletions}</span></span>}
      </RowButton>
      {open && (
        <div className="cd-file-body">
          {f.binary ? <p className="hint cd-pad">Binary file; no text diff.</p>
            : error ? <p className="is-error cd-pad">Could not load this file: {error}</p>
              : !parsed ? <p className="hint cd-pad">Loading {lines.toLocaleString()} changed line{lines === 1 ? '' : 's'}…</p>
                : <Patch parsed={parsed} truncated={!!file?.truncated} limit={limit} findings={findings} />}
        </div>
      )}
    </li>
  );
}

function Patch({ parsed, truncated, limit, findings }: { parsed: ParsedPatch; truncated: boolean; limit: number; findings: PlacedFinding[] }) {
  const shown = shownNewLines(parsed);
  const at = new Map<number, PlacedFinding[]>();
  const loose: PlacedFinding[] = [];
  for (const f of findings) {
    if (f.line != null && shown.has(f.line)) at.set(f.line, [...(at.get(f.line) ?? []), f]);
    else loose.push(f);
  }
  const kb = Math.round(limit / 1000);
  return (
    <>
      {truncated && (
        <Banner tone="warn">This file's diff is larger than {kb} KB. Only its first {kb} KB are shown below; open the file in your editor to read the rest.</Banner>
      )}
      {loose.length > 0 && <ul className="cd-findings cd-pad">{loose.map((f, i) => <FindingRow key={i} f={f} />)}</ul>}
      {parsed.binary && <p className="hint cd-pad">Binary file; no text diff.</p>}
      <table className="cd-table">
        <tbody>
          {parsed.hunks.map((h, hi) => [
            <tr key={`h${hi}`} className="cd-hunk"><td colSpan={3}><code>{h.head}</code></td></tr>,
            ...h.lines.flatMap((l, li) => {
              const row = (
                <tr key={`${hi}:${li}`} className={`cd-line is-${l.kind}`}>
                  <td className="cd-no num">{l.oldNo ?? ''}</td>
                  <td className="cd-no num">{l.newNo ?? ''}</td>
                  <td className="cd-code"><code><span className="cd-mark" aria-hidden="true">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>{l.text}</code></td>
                </tr>
              );
              const here = l.newNo !== null && l.kind !== 'del' ? at.get(l.newNo) : undefined;
              if (here && l.newNo !== null) at.delete(l.newNo);
              return here ? [row, <tr key={`${hi}:${li}:f`} className="cd-finding-row"><td colSpan={3}><ul className="cd-findings">{here.map((f, k) => <FindingRow key={k} f={f} />)}</ul></td></tr>] : [row];
            }),
          ])}
        </tbody>
      </table>
      {truncated && <p className="cd-cut">The diff is cut here at {kb} KB — the rest of this file's changes are not shown.</p>}
    </>
  );
}

function FindingRow({ f, where }: { f: PlacedFinding; where?: boolean }) {
  return (
    <li className="cd-finding">
      <Tag tone={['blocker', 'critical', 'high', 'major'].includes(f.severity) ? 'warn' : undefined}>{f.severity}</Tag>
      {(f.area || f.category) && <Tag>{f.area ?? f.category}</Tag>}
      <span className="cd-finding-who">{f.who}</span>
      {(where || f.line != null) && <code className="hint">{where ? f.file : ''}{f.line != null ? `${where ? ':' : 'line '}${f.line}` : ''}</code>}
      <span className="cd-finding-text">{f.summary}</span>
    </li>
  );
}

