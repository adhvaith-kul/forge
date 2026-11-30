import { useEffect, useState, type FormEvent } from 'react';
import { Link2, GitBranch, GitMerge, CircleAlert, CircleCheck, LoaderCircle } from 'lucide-react';
import { api, type RepoInspection } from '../api.ts';
import { Modal, ModalFooter } from './Modal.tsx';
import { Badge, Button, Field, Input, Notice, Select } from './ui/index.ts';

const INSPECT_DEBOUNCE_MS = 400;

type InspectState =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'done'; info: RepoInspection }
  | { phase: 'error'; message: string };

/**
 * Create-project dialog. As the repo path is typed it asks the server to inspect it
 * (`POST /api/projects/inspect-repo`) and previews what will be connected before anything is saved.
 */
export function NewProjectModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (projectId: string) => void;
}) {
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [inspect, setInspect] = useState<InspectState>({ phase: 'idle' });
  const [baseBranch, setBaseBranch] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setName('');
      setRepoPath('');
      setInspect({ phase: 'idle' });
      setError(null);
    }
  }, [open]);

  // Debounced inspection; stale responses (an older path finishing late) are discarded.
  useEffect(() => {
    const path = repoPath.trim();
    setBaseBranch(null);
    if (!open || !path) {
      setInspect({ phase: 'idle' });
      return;
    }
    setInspect({ phase: 'checking' });
    let active = true;
    const timer = window.setTimeout(() => {
      api
        .inspectRepo(path)
        .then((info) => {
          if (!active) return;
          setInspect({ phase: 'done', info });
          setBaseBranch(info.defaultBranch);
        })
        .catch((e) => active && setInspect({ phase: 'error', message: (e as Error).message }));
    }, INSPECT_DEBOUNCE_MS);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [repoPath, open]);

  const ready = inspect.phase === 'done' && inspect.info.exists && inspect.info.isGitRepo;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return setError('Give the project a name.');
    if (!ready) return setError('Point to an existing local git repository first.');
    if (baseBranch === null) return setError('Choose the base branch.');
    setBusy(true);
    setError(null);
    try {
      const res = await api.createProject({ name: name.trim(), repoPath: repoPath.trim(), settings: { defaultBranch: baseBranch } });
      onCreated(res.project.id);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="New Project"
      description="Connect a local git repository. Nothing leaves your machine."
    >
      <form onSubmit={submit} className="space-y-4">
        <Field label="Project name">
          <Input
            size="lg"
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. PulseMetrics"
          />
        </Field>
        <div className="space-y-1">
          <Field label="Local repo path">
            <Input
              size="lg"
              mono
              value={repoPath}
              onChange={(e) => setRepoPath(e.target.value)}
              placeholder="/Users/you/code/app"
              spellCheck={false}
              aria-invalid={inspect.phase === 'error' || (inspect.phase === 'done' && !inspect.info.exists) || undefined}
            />
          </Field>
          <RepoStatus inspect={inspect} ready={ready} baseBranch={baseBranch} onBaseBranch={setBaseBranch} />
        </div>

        {error && (
          <Notice tone="danger" role="alert">
            <CircleAlert className="mt-px" />
            <span>{error}</span>
          </Notice>
        )}
        <ModalFooter>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || !ready || baseBranch === null || !name.trim()}>
            {busy ? 'Creating…' : 'Create Project'}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}

/** Compact inspection result under the path field. Renders nothing until a path is typed. */
function RepoStatus({
  inspect,
  ready,
  baseBranch,
  onBaseBranch,
}: {
  inspect: InspectState;
  ready: boolean;
  baseBranch: string | null;
  onBaseBranch: (branch: string) => void;
}) {
  if (inspect.phase === 'idle') return null;
  return (
    <div aria-live="polite" className="mt-1 text-xs">
      {inspect.phase === 'checking' && (
        <div className="flex h-5 items-center gap-1.5 text-[var(--ink-3)]">
          <LoaderCircle className="size-3.5 animate-spin" />
          Inspecting repository…
        </div>
      )}
      {inspect.phase === 'error' && (
        <div className="flex items-start gap-1.5 text-[var(--danger)]">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          {inspect.message}
        </div>
      )}
      {inspect.phase === 'done' && !inspect.info.exists && (
        <div className="flex items-start gap-1.5 text-[var(--danger)]">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          No folder exists at this path.
        </div>
      )}
      {inspect.phase === 'done' && inspect.info.exists && !inspect.info.isGitRepo && (
        <div className="flex items-start gap-1.5 text-[var(--draft)]">
          <CircleAlert className="mt-px size-3.5 shrink-0" />
          <span>
            This folder isn’t a git repository. Run <code className="font-mono">git init</code> there first; tasks build in git worktrees.
          </span>
        </div>
      )}
      {inspect.phase === 'done' && ready && (
        <div className="rounded-lg border border-[var(--line)] bg-[var(--canvas)] px-3 py-2">
          <div className="mb-1.5 flex items-center gap-1.5 font-medium text-[var(--approved)]">
            <CircleCheck className="size-3.5" />
            Git repository found
          </div>
          <dl className="grid grid-cols-[auto_1fr] items-center gap-x-3 gap-y-1 text-[var(--ink-2)]">
            <dt className="flex items-center gap-1 text-[var(--ink-3)]">
              <GitBranch className="size-3" /> Branch
            </dt>
            <dd className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 font-mono">
              <span>{inspect.info.currentBranch ?? 'detached HEAD'}</span>
              {inspect.info.dirty && <Badge tone="draft">uncommitted changes</Badge>}
            </dd>
            <dt className="flex items-center gap-1 text-[var(--ink-3)]">
              <GitMerge className="size-3" /> Base branch
            </dt>
            <dd className="min-w-0 font-mono">
              {inspect.info.branches.length > 1 ? (
                <Select
                  aria-label="Base branch"
                  size="sm"
                  mono
                  className="w-full"
                  placeholder="Choose a branch"
                  value={baseBranch}
                  onValueChange={onBaseBranch}
                  options={inspect.info.branches.map((b) => ({ value: b, label: b }))}
                />
              ) : (
                baseBranch
              )}
            </dd>
            <dt className="flex items-center gap-1 text-[var(--ink-3)]">
              <Link2 className="size-3" /> GitHub
            </dt>
            <dd className="min-w-0 break-all font-mono">
              {inspect.info.githubRepo ?? (
                <span className="font-sans text-[var(--ink-3)]">
                  {inspect.info.remoteUrl ? `non-GitHub remote (${inspect.info.remoteUrl})` : 'No remote: tasks merge locally'}
                </span>
              )}
            </dd>
          </dl>
        </div>
      )}
    </div>
  );
}
