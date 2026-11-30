import { useEffect, useState } from 'react';
import { Check } from 'lucide-react';
import type { Project } from '#shared';
import { api, type RepoInspection } from '../api.ts';
import { requests, textDrafts, useRequest, useTextDraft } from '../pr/data.ts';
import { Button, Field, Select, SettingsSection } from './ui/index.ts';

/** The branch the project's tasks start from and merge into: one of the repo's. */
export function BaseBranchSettings({ project, onRefresh }: { project: Project; onRefresh: () => void }) {
  const saved = project.settings.defaultBranch;
  const keys = { branch: `base.branch:${project.id}`, request: `settings.base:${project.id}` };
  const branch = useTextDraft(keys.branch) ?? saved;
  const { pending, error } = useRequest(keys.request);
  const [repo, setRepo] = useState<RepoInspection | null>(null);
  const [unread, setUnread] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const unchanged = branch === saved;

  useEffect(() => {
    let active = true;
    api
      .inspectRepo(project.repoPath)
      .then((info) => {
        if (!active) return;
        setRepo(info);
        setUnread(info.isGitRepo ? null : 'The repository cannot be read.');
      })
      .catch((e) => active && setUnread((e as Error).message));
    return () => {
      active = false;
    };
  }, [project.repoPath, project.updatedAt]);

  // Picked again what the project has: no draft (any more).
  useEffect(() => {
    if (unchanged) textDrafts.drop(keys.branch);
  }, [unchanged, keys.branch]);

  function pick(next: string) {
    setDone(false);
    requests.dismiss(keys.request);
    textDrafts.set(keys.branch, next);
  }

  async function save() {
    if (!(await requests.run(keys.request, () => api.updateProject(project.id, { settings: { defaultBranch: branch } })))) return;
    setDone(true);
    onRefresh();
  }

  const branches = repo?.branches ?? [];
  const missing = repo?.isGitRepo === true && branches.length > 0 && !branches.includes(saved);
  const problem = error ?? unread ?? (missing && unchanged ? `There is no branch “${saved}” in the repository. Choose another one.` : null);
  return (
    <SettingsSection title="Base branch" description="Tasks start from this branch and merge into it.">
      <Field label="Branch">
        <Select
          aria-label="Base branch"
          mono
          className="w-full max-w-sm"
          value={branch}
          onValueChange={pick}
          disabled={pending || branches.length === 0}
          options={[...new Set([branch, ...branches])].sort().map((b) => ({ value: b, label: b, disabled: repo !== null && !branches.includes(b) }))}
        />
      </Field>
      <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
        {problem !== null ? (
          <span role="alert" className="min-w-0 text-xs text-[var(--danger)] [overflow-wrap:anywhere]">
            {problem}
          </span>
        ) : done && unchanged ? (
          <span role="status" className="inline-flex items-center gap-1 text-xs text-[var(--approved)]">
            <Check className="size-3.5" />
            Saved
          </span>
        ) : (
          <span />
        )}
        <Button disabled={pending || unchanged} onClick={() => void save()}>
          {pending ? 'Saving…' : 'Save Base Branch'}
        </Button>
      </div>
    </SettingsSection>
  );
}
