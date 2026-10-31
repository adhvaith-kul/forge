// A commit hash as a machine fact: the first 7 characters, the full hash in the tooltip, and a click copies it.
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
