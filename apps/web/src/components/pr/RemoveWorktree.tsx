import { useEffect, type ReactNode } from 'react';
import type { WorktreeContents } from '#shared';
import { actionKey, removeWorktree, requests, useLoaded, useRequest, worktrees } from '../../pr/data.ts';
import { Modal, ModalFooter } from '../Modal.tsx';
import { Badge, Button } from '../ui/index.ts';
import { ErrorNotice, plural } from '../views/common.tsx';
import { LoadFailed } from './LoadFailed.tsx';

/** Asks before a merged task's worktree is removed, with what would be lost. */
export function RemoveWorktree({ taskId, onClose }: { taskId: string; onClose: () => void }) {
  const { value, loading, error: loadError } = useLoaded(worktrees, taskId);
  const key = actionKey('worktree', taskId);
  const { pending, error } = useRequest(key);
  // What it holds now, not when it was last looked at.
  useEffect(() => {
    requests.dismiss(key);
    void worktrees.load(taskId);
  }, [taskId, key]);

  const contents = value === 'gone' || value === null ? null : value;

  async function remove(fingerprint: string) {
    if (await removeWorktree(taskId, fingerprint)) onClose();
  }

  return (
    <Modal
      open
      onClose={onClose}
      wide
      title="Remove worktree?"
      description={contents?.problem == null ? 'Everything in it is deleted, also files the repo ignores. This can’t be undone.' : undefined}
    >
      <div className="space-y-4">
        {loadError !== null && <LoadFailed message={loadError} onRetry={() => void worktrees.load(taskId)} />}
        {contents === null ? (
          loadError === null && <p className="text-xs text-[var(--ink-3)]">{value === 'gone' ? 'This task has no worktree any more.' : 'Looking at what it holds…'}</p>
        ) : (
          <Contents contents={contents} />
        )}
        <ErrorNotice message={error} />
        <ModalFooter>
          <Button onClick={onClose}>Cancel</Button>
          {contents?.problem == null && (
            <Button variant="danger" disabled={pending || loading || contents === null} onClick={() => contents && void remove(contents.fingerprint)}>
              {pending ? 'Removing…' : 'Remove worktree'}
            </Button>
          )}
        </ModalFooter>
      </div>
    </Modal>
  );
}

function Contents({ contents: { files, fileCount, commits, commitCount, missing, problem } }: { contents: WorktreeContents }) {
  if (missing) return <p className="text-xs text-[var(--ink-3)]">Its folder is gone already; only its record is left.</p>;
  if (problem !== null) return <p className="text-xs text-[var(--draft)] [overflow-wrap:anywhere]">It can’t be removed from here: {problem}</p>;
  if (fileCount + commitCount === 0) return <p className="text-xs text-[var(--ink-3)]">Nothing in it would be lost.</p>;
  return (
    <>
      {fileCount > 0 && (
        <Lost title={plural(fileCount, 'uncommitted file')} more={fileCount - files.length}>
          {files.map((f) => (
            <li key={f.path} className="flex items-center gap-2 px-3 py-1">
              {/* Cut at its start: the file's name is at the end. */}
              <span className="min-w-0 flex-1 truncate text-left font-mono text-[11.5px] [direction:rtl]" title={f.path}>
                <bdi>{f.path}</bdi>
              </span>
              <Badge>{f.state === 'untracked' ? 'New' : 'Changed'}</Badge>
            </li>
          ))}
        </Lost>
      )}
      {commitCount > 0 && (
        <Lost title={`${plural(commitCount, 'commit')} not merged`} more={commitCount - commits.length}>
          {commits.map((c) => (
            <li key={c.sha} className="flex items-center gap-2 px-3 py-1">
              <span className="shrink-0 font-mono text-[11.5px] text-[var(--ink-3)]">{c.sha.slice(0, 7)}</span>
              <span className="min-w-0 truncate text-xs">{c.subject}</span>
            </li>
          ))}
        </Lost>
      )}
    </>
  );
}

function Lost({ title, more, children }: { title: string; more: number; children: ReactNode }) {
  return (
    <section aria-label={title}>
      <h3 className="mb-1.5 text-xs font-medium text-[var(--ink)]">{title}</h3>
      <ul className="max-h-48 overflow-y-auto rounded-lg border border-[var(--line)] py-1">
        {children}
        {more > 0 && <li className="px-3 py-1 text-[11px] text-[var(--ink-3)]">and {more} more</li>}
      </ul>
    </section>
  );
}
