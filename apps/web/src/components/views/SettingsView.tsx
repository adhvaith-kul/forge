import { useEffect, useState, useSyncExternalStore } from 'react';
import { Check, CircleAlert, GitBranch, RefreshCw } from 'lucide-react';
import type { Project, ProjectObservabilitySummary, ProviderStatus } from '#shared';
import { api, type LiveStatus } from '../../api.ts';
import { notificationPermission, playChime, requestNotificationPermission, showTestNotification, unlockAudio, type NotificationPermissionState } from '../../shell/notifications.ts';
import { notificationMode, type NotificationMode } from '../../shell/prefs.ts';
import { notifyProjectDeleted } from '../../shell/projectDeleted.ts';
import { BaseBranchSettings } from '../BaseBranchSettings.tsx';
import { ApiProviderList, ProviderCards } from '../providers/ProviderCards.tsx';
import { splitProviders } from '../providers/providerReadiness.ts';
import { PreviewSettings } from '../PreviewSettings.tsx';
import { RoleSettings } from '../RoleSettings.tsx';
import { Modal, ModalFooter } from '../Modal.tsx';
import { ViewHeader } from '../shell/ViewHeader.tsx';
import { Badge, Button, Input, Select, SettingsSection, cn } from '../ui/index.ts';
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
  live,
  onRefresh,
}: {
  project: Project | null;
  providers: ProviderStatus[];
  github: { available: boolean; reason?: string };
  observability: ProjectObservabilitySummary | null;
  /** The live event stream's state: provider cards check their sign-in and install again when it reopens. */
  live: LiveStatus;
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
      setNotice({ ok: true, text: 'Saved locally on this machine. Keys never leave it.' });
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
  const { subscriptions, apiKeys: apiProviders } = splitProviders(providers);
  const readyCount = subscriptions.filter((p) => p.available).length;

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

          <NotificationSettings />

          <SettingsSection
            title="Subscriptions"
            description={`Preferred: the vendors’ official CLIs, signed in with your own plan. ${readyCount} of ${subscriptions.length} ready.`}
            aside={
              <div className="flex items-center gap-2">
                <Badge tone={github.available ? 'approved' : 'draft'} title={github.reason}>
                  <GitBranch />
                  gh {github.available ? 'authenticated' : 'not signed in'}
                </Badge>
                <Button size="sm" variant="ghost" onClick={onRefresh} aria-label="Check providers again">
                  <RefreshCw />
                  Refresh
                </Button>
              </div>
            }
          >
            <ProviderCards providers={subscriptions} live={live} onRefresh={onRefresh} />
            <p className="mt-2 text-[11px] leading-relaxed text-[var(--ink-3)]">
              Sign-in runs each vendor’s own CLI. Assembly Line never reads or stores their credentials.
            </p>
          </SettingsSection>

          <SettingsSection
            title="API keys"
            description="Optional. Enables surgical context pruning through API · Full Control loops. Keys are stored in a local file on this machine and never leave it."
          >
            <ApiProviderList providers={apiProviders} />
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

const NOTIFICATION_OPTIONS: Array<{ value: NotificationMode; label: string }> = [
  { value: 'off', label: 'Off' },
  { value: 'notify', label: 'Notifications' },
  { value: 'sound', label: 'Sound' },
  { value: 'both', label: 'Notifications + Sound' },
];

/**
 * How a new Decision, Sign-off or Blocker reaches the owner outside the page. The browser's permission is asked for
 * only when the owner clicks "Enable browser notifications".
 */
function NotificationSettings() {
  const mode = useSyncExternalStore(notificationMode.subscribe, notificationMode.get);
  const [permission, setPermission] = useState<NotificationPermissionState>(notificationPermission);
  const [tested, setTested] = useState<string | null>(null);
  const wantsNotice = mode === 'notify' || mode === 'both';
  const wantsSound = mode === 'sound' || mode === 'both';

  // The owner changes the browser's site settings elsewhere; coming back to this page shows what they chose.
  useEffect(() => {
    const refresh = () => setPermission(notificationPermission());
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, []);

  function pick(next: NotificationMode) {
    notificationMode.set(next);
    setTested(null);
    // A click is what lets the browser play a chime later while the tab is in the background.
    if (next === 'sound' || next === 'both') void unlockAudio();
  }

  async function enable() {
    setPermission(await requestNotificationPermission());
  }

  async function test() {
    setPermission(notificationPermission());
    const outcome = wantsNotice ? showTestNotification() : null;
    if (wantsSound) {
      await unlockAudio();
      await playChime();
    }
    const chimed = wantsSound ? 'Played the chime. ' : '';
    setTested(
      outcome === 'shown'
        ? `${chimed}Test notification sent.`
        : outcome === 'blocked'
          ? notificationPermission() === 'denied'
            ? `${chimed}The browser notification is blocked in your browser’s site settings.`
            : `${chimed}The browser notification was not shown. Enable browser notifications first.`
          : outcome === 'unsupported'
            ? `${chimed}This browser does not support notifications.`
            : wantsSound
              ? 'Played the chime.'
              : 'Nothing to test while notifications are off.',
    );
  }

  return (
    <SettingsSection
      title="Notifications"
      description="Tell me when a Decision, Sign-off or Blocker opens in the Inbox. Only those three ever notify, and only while this page is in the background."
    >
      <div className="flex flex-wrap items-center gap-3">
        <Select
          aria-label="Notification mode"
          className="w-[220px]"
          value={mode}
          onValueChange={pick}
          options={NOTIFICATION_OPTIONS}
        />
        {permission === 'granted' ? (
          <Badge tone="approved">Browser notifications enabled</Badge>
        ) : permission === 'default' ? (
          <Button onClick={() => void enable()}>Enable browser notifications</Button>
        ) : permission === 'denied' ? (
          <Badge tone="draft">Blocked in your browser’s site settings</Badge>
        ) : (
          <Badge tone="draft">Not supported in this browser</Badge>
        )}
        <Button variant="ghost" onClick={() => void test()} disabled={mode === 'off'}>
          Test notification
        </Button>
      </div>
      {wantsNotice && permission === 'default' && (
        <p className="mt-2 text-[11px] text-[var(--ink-3)]">Notifications stay silent until you enable them for this site.</p>
      )}
      {tested && (
        <p role="status" className="mt-2 text-[11px] text-[var(--ink-3)]">
          {tested}
        </p>
      )}
    </SettingsSection>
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
