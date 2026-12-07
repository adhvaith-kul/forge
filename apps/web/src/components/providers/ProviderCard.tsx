import { useState } from 'react';
import { ExternalLink, LogOut, RefreshCw } from 'lucide-react';
import type { ProviderAuthState, ProviderInstallState, ProviderInstallTarget, ProviderStatus } from '#shared';
import { api } from '../../api.ts';
import { FamilyIcon, familyOfProvider } from '../BrandIcons.tsx';
import { CopyButton } from '../CopyButton.tsx';
import { Modal, ModalFooter } from '../Modal.tsx';
import { Badge, Button, Input } from '../ui/index.ts';
import { ErrorNotice, useGuarded } from '../views/common.tsx';
import { READINESS_BADGE, isAuthActive, isInstallRunning, primaryAction, providerDetail, readinessOf } from './providerReadiness.ts';

/**
 * One subscription provider: its status (Ready / Sign in / Install / Needs attention), CLI version, account and pinned
 * adapter, and one primary action. Install always shows the exact command and runs it only after the user confirms;
 * sign-in shows the vendor's own link (and a box for the code its page gives, or the device code to enter).
 */
export function ProviderCard({
  provider,
  auth,
  install,
  onRefresh,
}: {
  provider: ProviderStatus;
  auth: ProviderAuthState | null;
  install: ProviderInstallState | null;
  onRefresh: () => void;
}) {
  const { busy, error, setError, run } = useGuarded();
  const [confirm, setConfirm] = useState<{ target: ProviderInstallTarget; command: string } | null>(null);
  const readiness = readinessOf(provider);
  const badge = READINESS_BADGE[readiness];
  const action = primaryAction(provider, auth, install);
  const detail = providerDetail(provider);
  const authActive = isAuthActive(auth);
  const installRunning = isInstallRunning(install);

  const startSignIn = (method?: 'browser' | 'deviceCode') => void run(() => api.startProviderAuth(provider.id, method));
  const cancelSignIn = () => void run(() => api.cancelProviderAuth(provider.id, auth?.flowId ?? undefined));

  function askInstall(target: ProviderInstallTarget) {
    const command = target === 'cli' ? provider.setup?.installCommand : provider.setup?.adapterInstallCommand;
    if (command) setConfirm({ target, command });
  }

  async function runInstall() {
    if (!confirm) return;
    const ok = await run(() => api.installProvider(provider.id, confirm.target));
    if (ok) setConfirm(null);
  }

  const primary = (() => {
    switch (action) {
      case 'install':
        return (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => askInstall('cli')}>
            Install…
          </Button>
        );
      case 'installAdapter':
        return (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => askInstall('adapter')}>
            Install adapter…
          </Button>
        );
      case 'signIn':
        return (
          <Button variant="primary" size="sm" disabled={busy} onClick={() => startSignIn()}>
            Sign in
          </Button>
        );
      case 'cancelSignIn':
        return (
          <Button size="sm" disabled={busy} onClick={cancelSignIn}>
            Cancel sign-in
          </Button>
        );
      case 'cancelInstall':
        return (
          <Button size="sm" disabled={busy} onClick={() => void run(() => api.cancelProviderInstall(provider.id))}>
            Stop install
          </Button>
        );
      case 'refresh':
        return (
          <Button size="sm" disabled={busy} onClick={onRefresh}>
            <RefreshCw />
            Refresh
          </Button>
        );
    }
  })();

  return (
    <li className="px-4 py-3 text-xs">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="mt-0.5">
            <FamilyIcon family={familyOfProvider(provider.id) ?? provider.family} />
          </span>
          <div className="min-w-0">
            <div className="font-medium text-[var(--ink)]">{provider.label}</div>
            {detail && <div className="mt-0.5 truncate font-mono text-[11px] text-[var(--ink-3)]">{detail}</div>}
            {readiness !== 'ready' && provider.reason && <div className="mt-0.5 text-[11.5px] text-[var(--ink-2)]">{provider.reason}</div>}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Badge tone={badge.tone}>{badge.label}</Badge>
        </div>
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-2 pl-7">
        {primary}
        {action === 'signIn' && provider.id === 'codex-acp' && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => startSignIn('deviceCode')}>
            Use a device code
          </Button>
        )}
        {readiness === 'ready' && provider.setup?.canLogout && !authActive && provider.auth?.status === 'authenticated' && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(() => api.logoutProvider(provider.id))}>
            <LogOut />
            Sign out
          </Button>
        )}
        {readiness === 'ready' && provider.setup?.canAuthenticate && !authActive && provider.auth?.status !== 'authenticated' && (
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => startSignIn()}>
            Sign in
          </Button>
        )}
        {readiness === 'ready' &&
          provider.setup?.adapterPackage &&
          provider.setup.adapterSource === 'npx' &&
          provider.setup.adapterInstallCommand &&
          !installRunning && (
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => askInstall('adapter')}>
              Install pinned adapter…
            </Button>
          )}
      </div>

      {auth && auth.phase !== 'idle' && <SignInPanel provider={provider} auth={auth} />}
      {install && install.phase !== 'idle' && <InstallPanel install={install} />}
      <ErrorNotice className="mt-2 ml-7" message={error} onDismiss={() => setError(null)} />

      <Modal
        open={confirm !== null}
        onClose={() => !busy && setConfirm(null)}
        title={confirm?.target === 'adapter' ? 'Install the pinned adapter?' : `Install ${provider.label.split(' (')[0]}?`}
        description="This exact command runs on this machine. Nothing else is installed."
        wide
      >
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded-md border border-[var(--line)] bg-[var(--surface-elevated)] px-3 py-2 font-mono text-[11.5px] text-[var(--ink)]">
          {confirm?.command}
        </pre>
        <p className="mt-3 text-xs text-[var(--ink-2)]">
          {confirm?.target === 'adapter'
            ? 'npm installs this exact version into Assembly Line’s tools folder.'
            : 'This is the vendor’s official install script. It downloads the CLI from the vendor’s own site.'}
        </p>
        <ModalFooter>
          <Button disabled={busy} onClick={() => setConfirm(null)}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy} onClick={() => void runInstall()}>
            {busy ? 'Starting…' : 'Run command'}
          </Button>
        </ModalFooter>
      </Modal>
    </li>
  );
}

/** The running (or last) sign-in: the vendor link, the code box or device code, and how it ended. */
function SignInPanel({ provider, auth }: { provider: ProviderStatus; auth: ProviderAuthState }) {
  const { busy, error, setError, run } = useGuarded();
  const [code, setCode] = useState('');
  const interaction = auth.interaction;
  const ended = auth.phase === 'succeeded' || auth.phase === 'failed' || auth.phase === 'cancelled';

  async function sendCode() {
    if (!auth.flowId || code.trim() === '') return;
    const ok = await run(() => api.respondProviderAuth(provider.id, auth.flowId!, code));
    if (ok) setCode('');
  }

  const tone = auth.phase === 'succeeded' ? 'var(--approved)' : auth.phase === 'failed' ? 'var(--danger)' : 'var(--ink-2)';
  return (
    <div className="mt-2.5 ml-7 space-y-2 rounded-md border border-[var(--line)] bg-[var(--surface-elevated)] px-3 py-2.5">
      <div className="text-[11.5px]" style={{ color: tone }} role={auth.phase === 'failed' ? 'alert' : 'status'}>
        {auth.message ?? (auth.phase === 'starting' ? 'Starting the sign-in…' : auth.phase === 'verifying' ? 'Confirming the sign-in…' : '')}
      </div>
      {!ended && interaction?.kind === 'browser' && (
        <>
          <VendorLink url={interaction.url} />
          {interaction.codeUrl && (
            <div className="text-[11px] text-[var(--ink-3)]">
              Browser on another computer? Use <VendorLink url={interaction.codeUrl} compact /> and paste the code it shows.
            </div>
          )}
          {interaction.acceptsCode && (
            <form
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                void sendCode();
              }}
            >
              <Input
                mono
                type="password"
                autoComplete="one-time-code"
                spellCheck={false}
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="Paste the code from the sign-in page"
                aria-label="Sign-in code"
              />
              <Button type="submit" size="sm" variant="primary" disabled={busy || code.trim() === ''}>
                Send code
              </Button>
            </form>
          )}
        </>
      )}
      {!ended && interaction?.kind === 'deviceCode' && (
        <div className="space-y-1.5">
          <VendorLink url={interaction.url} />
          <div className="flex items-center gap-2">
            <span className="text-[11px] text-[var(--ink-3)]">Code</span>
            <span className="rounded border border-[var(--line-strong)] px-2 py-0.5 font-mono text-sm font-semibold tracking-widest text-[var(--ink)]">
              {interaction.userCode}
            </span>
            <CopyButton text={interaction.userCode} label="Copy device code" />
          </div>
        </div>
      )}
      {!ended && interaction?.kind === 'command' && (
        <div className="flex items-center gap-2">
          <code className="font-mono text-[11.5px] text-[var(--ink)]">{interaction.command}</code>
          <CopyButton text={interaction.command} label="Copy command" />
        </div>
      )}
      <ErrorNotice message={error} onDismiss={() => setError(null)} />
    </div>
  );
}

/** A vendor sign-in link (the server only sends `https:` links on the vendor's own hosts). */
function VendorLink({ url, compact = false }: { url: string; compact?: boolean }) {
  let host = url;
  try {
    host = new URL(url).host;
  } catch {
    // shown as is
  }
  if (compact) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer" className="font-medium text-[var(--info)] underline">
        {host}
      </a>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1.5 rounded-md bg-[var(--ink)] px-2.5 py-1 text-xs font-semibold text-[var(--canvas)]"
      >
        <ExternalLink className="size-3.5" />
        Open {host}
      </a>
      <CopyButton text={url} label="Copy sign-in link" />
    </div>
  );
}

function InstallPanel({ install }: { install: ProviderInstallState }) {
  const tone = install.phase === 'succeeded' ? 'var(--approved)' : install.phase === 'failed' ? 'var(--danger)' : 'var(--ink-2)';
  return (
    <div className="mt-2.5 ml-7 space-y-1.5 rounded-md border border-[var(--line)] bg-[var(--surface-elevated)] px-3 py-2.5">
      <div className="text-[11.5px]" style={{ color: tone }} role={install.phase === 'failed' ? 'alert' : 'status'}>
        {install.message}
      </div>
      {install.command && <div className="truncate font-mono text-[11px] text-[var(--ink-3)]">$ {install.command}</div>}
      {install.outputTail && (
        <pre className="max-h-40 overflow-y-auto whitespace-pre-wrap break-all font-mono text-[10.5px] leading-snug text-[var(--ink-3)]">
          {install.outputTail.split('\n').slice(-12).join('\n')}
        </pre>
      )}
    </div>
  );
}
