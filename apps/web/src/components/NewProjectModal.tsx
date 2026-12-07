import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link2, GitBranch, GitMerge, CircleAlert, CircleCheck, LoaderCircle, Cpu, TriangleAlert } from 'lucide-react';
import type { ProviderStatus } from '#shared';
import { api, type RepoInspection } from '../api.ts';
import { defaultRoles, isRealProvider, ROLE_IDS, type RoleAssignment, type RoleId } from './defaultRoles.ts';
import { Modal, ModalFooter } from './Modal.tsx';
import { Badge, Button, Field, Input, Notice, Select } from './ui/index.ts';

const ROLE_LABEL: Record<RoleId, string> = {
  pm: 'Product Lead',
  architect: 'Architect',
  designer: 'Designer',
  orchestrator: 'Orchestrator',
  worker: 'Worker',
  reviewer: 'Reviewer',
};

type ProvidersState = { phase: 'loading' } | { phase: 'done'; providers: ProviderStatus[] } | { phase: 'error'; message: string };

const INSPECT_DEBOUNCE_MS = 400;

type InspectState =
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'done'; info: RepoInspection }
  | { phase: 'error'; message: string };

/**
 * Create-project dialog. As the repo path is typed it asks the server to inspect it
 * (`POST /api/projects/inspect-repo`) and previews what will be connected before anything is saved. The project
 * starts with real providers on its roles ({@link defaultRoles}); with none detected it says every role will run on
 * the offline simulator instead of doing so silently.
 */
export function NewProjectModal({
  open,
  onClose,
  onCreated,
  providers: knownProviders,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (projectId: string) => void;
  /**
   * Providers the app already detected, followed as they change. While none of them is a real, available provider the
   * dialog asks the server itself each time it opens (detection may have finished, or a CLI been installed, since).
   */
  providers?: ProviderStatus[];
}) {
  const [name, setName] = useState('');
  const [repoPath, setRepoPath] = useState('');
  const [inspect, setInspect] = useState<InspectState>({ phase: 'idle' });
  const [baseBranch, setBaseBranch] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const knownReady = (knownProviders ?? []).some(isRealProvider);
  const [fetched, setFetched] = useState<ProvidersState>({ phase: 'loading' });

  useEffect(() => {
    if (!open || knownReady) return;
    let active = true;
    setFetched({ phase: 'loading' });
    api
      .providers()
      .then((res) => active && setFetched({ phase: 'done', providers: res.providers }))
      .catch((e) => active && setFetched({ phase: 'error', message: (e as Error).message }));
    return () => {
      active = false;
    };
  }, [open, knownReady]);

  // Rule: the app's providers when one of them is ready, else what the dialog's own request found.
  const providersState = useMemo<ProvidersState>(
    () => (knownReady ? { phase: 'done', providers: knownProviders! } : fetched),
    [knownReady, knownProviders, fetched],
  );

  const roles = useMemo(
    () => (providersState.phase === 'done' ? defaultRoles(providersState.providers) : {}),
    [providersState],
  );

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
      const res = await api.createProject({ name: name.trim(), repoPath: repoPath.trim(), settings: { defaultBranch: baseBranch, roles } });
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

        <RolePreview state={providersState} roles={roles} />

        {error && (
          <Notice tone="danger" role="alert">
            <CircleAlert className="mt-px" />
            <span>{error}</span>
          </Notice>
        )}
        <ModalFooter>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !ready || baseBranch === null || !name.trim() || providersState.phase === 'loading'}
          >
            {busy ? 'Creating…' : 'Create Project'}
          </Button>
        </ModalFooter>
      </form>
    </Modal>
  );
}

/** Which provider each role starts on, or a plain warning that the offline simulator will run them. */
function RolePreview({ state, roles }: { state: ProvidersState; roles: Partial<Record<RoleId, RoleAssignment>> }) {
  if (state.phase === 'loading') {
    return (
      <div className="flex h-5 items-center gap-1.5 text-xs text-[var(--ink-3)]" aria-live="polite">
        <LoaderCircle className="size-3.5 animate-spin" />
        Detecting model providers…
      </div>
    );
  }
  const assigned = ROLE_IDS.filter((r) => roles[r]);
  if (assigned.length === 0) {
    return (
      <Notice tone="draft" role="status">
        <TriangleAlert className="mt-px" />
        <span>
          {state.phase === 'error' ? `Could not detect model providers (${state.message}). ` : 'No model provider is ready. '}
          Every role will run on the <strong>offline simulator</strong>: its output is canned, not from a real model.
          Install a CLI (Claude Code, Codex, …) or add an API key, then assign roles in Settings.
        </span>
      </Notice>
    );
  }
  const providers = state.phase === 'done' ? state.providers : [];
  const labelOf = (id: string) => providers.find((p) => p.id === id)?.label ?? id;
  return (
    <div className="rounded-lg border border-[var(--line)] bg-[var(--canvas)] px-3 py-2 text-xs">
      <div className="mb-1.5 flex items-center gap-1.5 font-medium text-[var(--ink-2)]">
        <Cpu className="size-3.5" />
        Models
        <span className="font-normal text-[var(--ink-3)]">· change any role later in Settings</span>
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[var(--ink-2)]">
        {assigned.map((r) => (
          <div key={r} className="contents">
            <dt className="text-[var(--ink-3)]">{ROLE_LABEL[r]}</dt>
            <dd className="min-w-0 truncate">
              {labelOf(roles[r]!.provider)} <span className="font-mono text-[var(--ink-3)]">{roles[r]!.model}</span>
            </dd>
          </div>
        ))}
      </dl>
    </div>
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
