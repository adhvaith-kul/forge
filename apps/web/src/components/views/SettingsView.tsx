import { useState } from 'react';
import { Check, CircleAlert, GitBranch } from 'lucide-react';
import type { Project, ProjectObservabilitySummary, ProviderStatus } from '#shared';
import { api } from '../../api.ts';
import { notifyProjectDeleted } from '../../shell/projectDeleted.ts';
import { FamilyIcon, familyOfProvider } from '../BrandIcons.tsx';
import { BaseBranchSettings } from '../BaseBranchSettings.tsx';
import { PreviewSettings } from '../PreviewSettings.tsx';
import { RoleSettings } from '../RoleSettings.tsx';
import { Modal, ModalFooter } from '../Modal.tsx';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import { Badge, Button, Input, SettingsSection, cn } from '../ui/index.ts';
import { ErrorNotice, useGuarded } from './common.tsx';

const API_KEY_FIELDS: Array<{ id: string; label: string }> = [
  { id: 'pi-anthropic', label: 'ANTHROPIC_API_KEY' },
  { id: 'pi-openai', label: 'OPENAI_API_KEY' },
  { id: 'pi-google', label: 'GEMINI_API_KEY' },
  { id: 'pi-openrouter', label: 'OPENROUTER_API_KEY' },
];

export function SettingsView({
  project,
  providers,
  github,
  observability,
  onRefresh,
}: {
  project: Project | null;
  providers: ProviderStatus[];
  github: { available: boolean; reason?: string };
  observability: ProjectObservabilitySummary | null;
  onRefresh: () => void;
}) {
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const hasKeys = Object.values(keys).some((v) => v.trim() !== '');

  async function handleSaveKeys() {
    setSaving(true);
    setNotice(null);
    try {
      await api.saveApiKeys(keys);
      setKeys({});
      setNotice({ ok: true, text: 'Saved locally in SQLite. Keys never leave this machine.' });
      onRefresh();
    } catch (e) {
      setNotice({ ok: false, text: (e as Error).message });
    } finally {
      setSaving(false);
    }
  }

  const stats = observability
    ? [
        { label: 'Turns', value: observability.totalTurns.toLocaleString() },
        { label: 'Cache hit ratio', value: `${(observability.cacheHitRatio * 100).toFixed(0)}%`, color: 'var(--approved)' },
        { label: 'Compiled handoffs', value: String(observability.handoffCount) },
        { label: 'Tokens pruned', value: observability.prunedTokensTotal.toLocaleString() },
      ]
    : [];
  const readyCount = providers.filter((p) => p.available).length;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ViewHeader breadcrumb={['Settings']} />
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[880px] px-6">
          {project && observability && (
            <SettingsSection title="Local observability" description="Recorded in SQLite on this machine. Zero telemetry.">
              <dl className="grid grid-cols-2 overflow-hidden rounded-lg border border-[var(--line)] sm:grid-cols-4">
                {stats.map((s, i) => (
                  <div
                    key={s.label}
                    className={cn(
                      'px-4 py-3',
                      i % 2 === 1 && 'border-l border-[var(--line)]',
                      i >= 2 && 'border-t border-[var(--line)] sm:border-t-0',
                      i === 2 && 'sm:border-l',
                    )}
                  >
                    <dt className="text-[11px] text-[var(--ink-3)]">{s.label}</dt>
                    <dd className="mt-1 font-mono text-lg font-semibold tabular-nums" style={s.color ? { color: s.color } : undefined}>
                      {s.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </SettingsSection>
          )}

          {project ? (
            <RoleSettings project={project} providers={providers} onRefresh={onRefresh} />
          ) : (
            <SettingsSection title="Roles & models">
              <p className="text-xs text-[var(--ink-3)]">Create a project to assign providers and models to its roles.</p>
            </SettingsSection>
          )}

          {project && <BaseBranchSettings key={`base:${project.id}`} project={project} onRefresh={onRefresh} />}
          {project && <PreviewSettings key={`preview:${project.id}`} project={project} onRefresh={onRefresh} />}

          <SettingsSection
            title="Agent runtimes"
            description={`Detected on this machine at startup · ${readyCount} of ${providers.length} ready.`}
            aside={
              <Badge tone={github.available ? 'approved' : 'draft'} title={github.reason}>
                <GitBranch />
                gh {github.available ? 'authenticated' : 'not signed in'}
              </Badge>
            }
          >
            <ul className="divide-y divide-[var(--line)] overflow-hidden rounded-lg border border-[var(--line)]">
              {providers.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-3 px-4 py-2.5 text-xs">
                  <div className="flex min-w-0 items-center gap-3">
                    <FamilyIcon family={familyOfProvider(p.id) ?? p.family} />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 font-medium text-[var(--ink)]">
                        {p.label}
                        <span className="font-mono text-[10.5px] font-normal text-[var(--ink-3)]">
                          {p.tier === 'owned' ? 'API · Full Control' : 'CLI · Handoff Control'}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--ink-3)]">{p.binaryPath || p.reason || p.defaultModel}</div>
                    </div>
                  </div>
                  <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px]" style={{ color: p.available ? 'var(--approved)' : 'var(--ink-3)' }}>
                    <span aria-hidden className="size-1.5 rounded-full" style={{ background: p.available ? 'var(--approved)' : 'var(--line-strong)' }} />
                    {p.available ? 'Ready' : 'Unavailable'}
                  </span>
                </li>
              ))}
            </ul>
          </SettingsSection>

          <SettingsSection title="API keys" description="Optional. Enables surgical context pruning through API · Full Control loops.">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {API_KEY_FIELDS.map(({ id, label }) => (
                <Input
                  key={id}
                  type="password"
                  mono
                  autoComplete="off"
                  value={keys[id] ?? ''}
                  onChange={(e) => setKeys({ ...keys, [id]: e.target.value })}
                  placeholder={label}
                  aria-label={label}
                />
              ))}
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-2">
              {notice ? (
                <span
                  role={notice.ok ? 'status' : 'alert'}
                  className="inline-flex items-center gap-1.5 text-xs"
                  style={{ color: notice.ok ? 'var(--approved)' : 'var(--danger)' }}
                >
                  {notice.ok ? <Check className="size-3.5" /> : <CircleAlert className="size-3.5" />}
                  {notice.text}
                </span>
              ) : (
                <span />
              )}
              <Button variant="primary" disabled={saving || !hasKeys} onClick={handleSaveKeys}>
                {saving ? 'Saving…' : 'Save API Keys'}
              </Button>
            </div>
          </SettingsSection>

          {project && <DeleteProjectSection key={`delete:${project.id}`} project={project} onRefresh={onRefresh} />}
        </div>
      </div>
    </div>
  );
}

/** Removes the project from Assembly Line, after a confirmation. Its repository is never touched. */
function DeleteProjectSection({ project, onRefresh }: { project: Project; onRefresh: () => void }) {
  const [confirming, setConfirming] = useState(false);
  const { busy, error, setError, run } = useGuarded();

  function close() {
    if (busy) return;
    setConfirming(false);
    setError(null);
  }

  async function remove() {
    const deleted = await run(() => api.deleteProject(project.id));
    if (!deleted) return;
    setConfirming(false);
    notifyProjectDeleted(project.id);
    onRefresh();
  }

  return (
    <SettingsSection title="Danger zone" description="Delete this project from Assembly Line.">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--danger)] px-4 py-3">
        <div className="min-w-0 text-xs leading-relaxed text-[var(--ink-2)]">
          <div className="font-medium text-[var(--ink)]">Delete project</div>
          Removes {project.name} with its initiatives, tasks, side chats, context sessions and settings. The files in its repository stay as they are.
        </div>
        <Button variant="danger" onClick={() => setConfirming(true)}>
          Delete project…
        </Button>
      </div>
      <Modal open={confirming} onClose={close} title={`Delete ${project.name}?`} description="This cannot be undone.">
        <div className="space-y-3 text-sm text-[var(--ink-2)]">
          <p>
            This removes the project from Assembly Line: its initiatives, Blueprint, tasks, side chats, context sessions and stored attachments are
            deleted.
          </p>
          <p>
            Nothing on disk is deleted. The repository at <span className="font-mono text-xs text-[var(--ink)]">{project.repoPath}</span> and any
            branches, worktrees or pull requests stay as they are.
          </p>
          <p>A project with a task that is running cannot be deleted: stop the task first.</p>
          <ErrorNotice message={error} />
        </div>
        <ModalFooter>
          <Button disabled={busy} onClick={close}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy} onClick={() => void remove()}>
            {busy ? 'Deleting…' : 'Delete project'}
          </Button>
        </ModalFooter>
      </Modal>
    </SettingsSection>
  );
}
