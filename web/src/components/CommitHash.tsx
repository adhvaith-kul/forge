// Machine facts the owner may need to paste somewhere (a terminal, a search): a commit hash (the first 7 characters, the
// full hash in the tooltip) and any other id shown whole (a branch, a ticket id). A click copies the full value.
import { toast } from '../store.ts';
import { LinkButton } from '../ui/index.ts';

export const SHORT_SHA = 7;

export function CommitHash({ sha }: { sha: string | null | undefined }) {
  if (!sha) return null;
  const copy = () => void navigator.clipboard?.writeText(sha).then(() => toast('Commit hash copied', 'info'), () => toast('Could not copy', 'error'));
  return (
    <LinkButton look="block" className="commit-hash" data-tip={`${sha} · click to copy`} aria-label={`Commit ${sha.slice(0, SHORT_SHA)}, copy the full hash`} onClick={copy}>
      <code>{sha.slice(0, SHORT_SHA)}</code>
    </LinkButton>
  );
}

/** A machine value shown whole (a branch name, a ticket id) in mono; a click copies it. `what` names it in the toast. */
export function CopyText({ value, what }: { value: string; what: string }) {
  const copy = () => void navigator.clipboard?.writeText(value).then(() => toast(`${what} copied`, 'info'), () => toast('Could not copy', 'error'));
  return (
    <LinkButton look="block" className="commit-hash copy-text" data-tip="Click to copy" aria-label={`${what} ${value}, copy it`} onClick={copy}>
      <code>{value}</code>
    </LinkButton>
  );
}
