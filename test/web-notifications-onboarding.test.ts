import assert from 'node:assert/strict';
import test from 'node:test';
import type { InboxItem, Project, ProviderKind, ProviderReadiness, ProviderStatus } from '#shared';
import { shouldShowOnboarding } from '../apps/web/src/components/providers/onboarding.ts';
import { BUILD_ROLES, STUDIO_ROLES, unreadyRoleIssues } from '../apps/web/src/components/providers/roleIssues.ts';
import {
  badgeLabel,
  describeNotification,
  notificationPermission,
  observeInbox,
  planNotification,
  sacredOpen,
  showInboxNotification,
} from '../apps/web/src/shell/notifications.ts';
import { NOTIFICATION_MODES, notificationMode, onboardingDismissed } from '../apps/web/src/shell/prefs.ts';

const item = (id: string, kind: InboxItem['kind'] = 'decision', status: InboxItem['status'] = 'open', title = `Item ${id}`) =>
  ({ id, kind, status, title }) as InboxItem;

function provider(id: ProviderKind, readiness: ProviderReadiness, extra: Partial<ProviderStatus> = {}): ProviderStatus {
  return {
    id,
    label: id,
    tier: 'managed_cli',
    family: id === 'fake' ? 'fake' : 'claude',
    available: readiness === 'ready',
    defaultModel: 'm',
    models: [],
    installed: readiness !== 'install',
    readiness,
    ...extra,
  } as ProviderStatus;
}

const project = (roles: Record<string, { provider: ProviderKind; model: string }>) => ({ id: 'p1', settings: { roles } }) as unknown as Project;

// ---- observeInbox: seen set, dedupe ----------------------------------------------------------------------------

test('the first look at a project only seeds the seen set', () => {
  const r = observeInbox(null, 'p1', [item('a'), item('b', 'blocker')]);
  assert.deepEqual(r.fresh, []);
  assert.deepEqual([...r.seen.ids].sort(), ['a', 'b']);
});

test('a new open Sacred item is reported once', () => {
  const first = observeInbox(null, 'p1', [item('a')]);
  const second = observeInbox(first.seen, 'p1', [item('a'), item('b', 'signoff')]);
  assert.deepEqual(second.fresh.map((i) => i.id), ['b']);
  const third = observeInbox(second.seen, 'p1', [item('a'), item('b', 'signoff')]);
  assert.deepEqual(third.fresh, []);
});

test('resolved and dismissed items never notify, and an item already seen does not repeat after it closes and returns', () => {
  const first = observeInbox(null, 'p1', [item('a')]);
  const closed = observeInbox(first.seen, 'p1', [item('a', 'decision', 'resolved'), item('r', 'decision', 'resolved'), item('d', 'blocker', 'dismissed')]);
  assert.deepEqual(closed.fresh, []);
  // A refresh that briefly drops and returns `a` does not announce it again.
  const back = observeInbox(closed.seen, 'p1', [item('a')]);
  assert.deepEqual(back.fresh, []);
});

test('only decision, signoff and blocker kinds count', () => {
  const odd = { id: 'x', kind: 'memory_note', status: 'open', title: 't' } as unknown as InboxItem;
  assert.deepEqual(sacredOpen([item('a'), item('b', 'signoff'), item('c', 'blocker'), odd, item('d', 'decision', 'resolved')]).map((i) => i.id), ['a', 'b', 'c']);
  const first = observeInbox(null, 'p1', []);
  assert.deepEqual(observeInbox(first.seen, 'p1', [odd]).fresh, []);
});

test('a project switch reseeds instead of notifying, and switching back reseeds again', () => {
  const p1 = observeInbox(null, 'p1', [item('a')]);
  const p2 = observeInbox(p1.seen, 'p2', [item('z'), item('y', 'blocker')]);
  assert.deepEqual(p2.fresh, []);
  assert.equal(p2.seen.projectId, 'p2');
  assert.deepEqual([...p2.seen.ids].sort(), ['y', 'z']);
  const back = observeInbox(p2.seen, 'p1', [item('a'), item('n')]);
  assert.deepEqual(back.fresh, []);
});

test('several new items arrive together', () => {
  const first = observeInbox(null, 'p1', []);
  const r = observeInbox(first.seen, 'p1', [item('a'), item('b')]);
  assert.deepEqual(r.fresh.map((i) => i.id), ['a', 'b']);
  const unchanged = observeInbox(r.seen, 'p1', [item('a'), item('b')]);
  assert.equal(unchanged.seen, r.seen);
});

// ---- planNotification: mode, permission, focus -----------------------------------------------------------------

const fresh = [item('a')];
const plan = (mode: Parameters<typeof planNotification>[0]['mode'], permission: Parameters<typeof planNotification>[0]['permission'], away: boolean, f = fresh) =>
  planNotification({ mode, permission, away, fresh: f });

test('off never notifies or chimes', () => {
  assert.deepEqual(plan('off', 'granted', true), { notify: [], chime: false });
});

test('notify needs permission and an away page; it never chimes', () => {
  assert.equal(plan('notify', 'granted', true).notify.length, 1);
  assert.equal(plan('notify', 'granted', true).chime, false);
  assert.equal(plan('notify', 'granted', false).notify.length, 0);
  assert.equal(plan('notify', 'default', true).notify.length, 0);
  assert.equal(plan('notify', 'denied', true).notify.length, 0);
  assert.equal(plan('notify', 'unsupported', true).notify.length, 0);
});

test('sound chimes without needing permission and never shows a notification', () => {
  assert.deepEqual(plan('sound', 'granted', true), { notify: [], chime: true });
  assert.deepEqual(plan('sound', 'default', false), { notify: [], chime: true });
});

test('both does each part by its own rule', () => {
  assert.deepEqual(plan('both', 'granted', true).notify.length, 1);
  assert.equal(plan('both', 'granted', true).chime, true);
  assert.deepEqual(plan('both', 'denied', true), { notify: [], chime: true });
  assert.deepEqual(plan('both', 'granted', false), { notify: [], chime: true });
});

test('nothing new means nothing happens in every mode', () => {
  for (const mode of NOTIFICATION_MODES) assert.deepEqual(plan(mode, 'granted', true, []), { notify: [], chime: false });
});

test('the notification text names one item, or counts several', () => {
  assert.deepEqual(describeNotification([item('a', 'blocker', 'open', 'CI is red')]), { title: 'Blocker needs you', body: 'CI is red', tag: 'al-inbox-a' });
  const many = describeNotification([item('a', 'decision', 'open', 'One'), item('b', 'signoff', 'open', 'Two')]);
  assert.equal(many.title, '2 items need you');
  assert.equal(many.body, 'One · Two');
});

test('the badge label caps at 9+', () => {
  assert.equal(badgeLabel(3), '3');
  assert.equal(badgeLabel(9), '9');
  assert.equal(badgeLabel(10), '9+');
});

// ---- browser notification effect (fakes) -----------------------------------------------------------------------

test('a clicked notification focuses the window and opens the item', () => {
  const g = globalThis as Record<string, unknown>;
  const saved = { Notification: g.Notification, window: g.window };
  const shown: Array<{ title: string; opts: unknown; onclick?: () => void; closed: boolean }> = [];
  let focused = 0;
  g.window = { focus: () => focused++ };
  g.Notification = class {
    static permission = 'granted';
    onclick?: () => void;
    closed = false;
    title: string;
    opts: unknown;
    constructor(title: string, opts: unknown) {
      this.title = title;
      this.opts = opts;
      shown.push(this as never);
    }
    close() {
      this.closed = true;
    }
  };
  try {
    assert.equal(notificationPermission(), 'granted');
    const opened: string[] = [];
    assert.equal(showInboxNotification([item('a', 'decision', 'open', 'Pick a DB')], (i) => opened.push(i.id)), true);
    assert.equal(shown.length, 1);
    shown[0]!.onclick!();
    assert.deepEqual(opened, ['a']);
    assert.equal(focused, 1);
    // Without permission nothing is shown.
    (g.Notification as { permission: string }).permission = 'default';
    assert.equal(showInboxNotification([item('b')], () => {}), false);
    assert.equal(shown.length, 1);
  } finally {
    g.Notification = saved.Notification;
    g.window = saved.window;
  }
});

test('without the Notification API everything degrades quietly', () => {
  assert.equal(notificationPermission(), 'unsupported');
  assert.equal(showInboxNotification([item('a')], () => {}), false);
});

// ---- preferences ------------------------------------------------------------------------------------------------

test('preferences default sensibly without browser storage', () => {
  assert.equal(notificationMode.get(), 'notify');
  assert.equal(onboardingDismissed.get(), '');
});

// ---- shouldShowOnboarding ---------------------------------------------------------------------------------------

const claudeSignedOut = provider('claude-acp', 'signIn');
const fake = provider('fake', 'ready');

test('onboarding shows on a true first run', () => {
  assert.equal(shouldShowOnboarding({ projects: [], providers: [claudeSignedOut, fake], dismissed: false }), true);
});

test('a project, a ready real provider, or a dismissal each end onboarding', () => {
  assert.equal(shouldShowOnboarding({ projects: [{ id: 'p' }], providers: [claudeSignedOut, fake], dismissed: false }), false);
  assert.equal(shouldShowOnboarding({ projects: [], providers: [provider('claude-acp', 'ready'), fake], dismissed: false }), false);
  assert.equal(shouldShowOnboarding({ projects: [], providers: [claudeSignedOut, fake], dismissed: true }), false);
});

test('the offline simulator being ready is not a real provider', () => {
  assert.equal(shouldShowOnboarding({ projects: [], providers: [fake], dismissed: false }), true);
});

test('a provider list that has not loaded is never first run', () => {
  assert.equal(shouldShowOnboarding({ projects: [], providers: [], dismissed: false }), false);
});

test('an API-key provider that is ready counts as a real provider', () => {
  const key = provider('pi-anthropic', 'ready', { tier: 'owned' });
  assert.equal(shouldShowOnboarding({ projects: [], providers: [claudeSignedOut, key], dismissed: false }), false);
});

// ---- unreadyRoleIssues ------------------------------------------------------------------------------------------

test('a role on a ready provider has no issue', () => {
  const p = project({ pm: { provider: 'claude-acp', model: 'm' } });
  assert.deepEqual(unreadyRoleIssues(p, [provider('claude-acp', 'ready')], STUDIO_ROLES), []);
});

test('a signed-out CLI is a sign-in issue naming role, provider and status', () => {
  const p = project({ pm: { provider: 'claude-acp', model: 'm' } });
  const [issue, ...rest] = unreadyRoleIssues(p, [claudeSignedOut], STUDIO_ROLES);
  assert.equal(rest.length, 0);
  assert.deepEqual(issue, { role: 'pm', roleLabel: 'Product Lead', provider: 'claude-acp', providerLabel: 'claude-acp', status: 'Sign in required' });
});

test('a missing CLI is an install issue; a failing one needs attention; a missing API key says so', () => {
  const p = project({
    worker: { provider: 'codex-acp', model: 'm' },
    reviewer: { provider: 'opencode-acp', model: 'm' },
    orchestrator: { provider: 'pi-openai', model: 'm' },
  });
  const issues = unreadyRoleIssues(
    p,
    [provider('codex-acp', 'install'), provider('opencode-acp', 'attention'), provider('pi-openai', 'signIn', { tier: 'owned' })],
    BUILD_ROLES,
  );
  assert.deepEqual(
    issues.map((i) => [i.role, i.status]),
    [
      ['worker', 'CLI not installed'],
      ['reviewer', 'Needs attention'],
      ['orchestrator', 'API key missing'],
    ],
  );
});

test('only the roles asked about are checked', () => {
  const p = project({ pm: { provider: 'claude-acp', model: 'm' }, worker: { provider: 'codex-acp', model: 'm' } });
  const providers = [claudeSignedOut, provider('codex-acp', 'install')];
  assert.deepEqual(unreadyRoleIssues(p, providers, STUDIO_ROLES).map((i) => i.role), ['pm']);
  assert.deepEqual(unreadyRoleIssues(p, providers, BUILD_ROLES).map((i) => i.role), ['worker']);
});

test('the simulator, unassigned roles and a not-yet-loaded list are never reported', () => {
  const sim = project({ pm: { provider: 'fake', model: 'sim' } });
  assert.deepEqual(unreadyRoleIssues(sim, [provider('fake', 'attention')], STUDIO_ROLES), []);
  assert.deepEqual(unreadyRoleIssues(project({}), [claudeSignedOut], STUDIO_ROLES), []);
  assert.deepEqual(unreadyRoleIssues(project({ pm: { provider: 'claude-acp', model: 'm' } }), [], STUDIO_ROLES), []);
});

test('a role whose provider is absent from a loaded list is reported as not found', () => {
  const p = project({ architect: { provider: 'codex-acp', model: 'm' } });
  const [issue] = unreadyRoleIssues(p, [claudeSignedOut], STUDIO_ROLES);
  assert.equal(issue?.status, 'Provider not found');
  assert.equal(issue?.providerLabel, 'codex-acp');
});
