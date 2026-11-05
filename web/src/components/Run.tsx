// Run the product (docs/ARCHITECTURE.md §9a; docs/DESIGN.md → Run): the owner clicks Run and sees the product working,
// without copying git commands (Conductor's Run panel).
//   RunControl  the page header's compact control on project pages: "▶ Run" idle; "● Running · Open ↗ · ■" running;
//               "Failed" in red (the error as its tooltip) — each opens the panel.
//   RunSheet    the Run panel: a right-side sheet with the reading panel's look (SplitView 'reading': 45px header with an
//               8px inset, 360–760px wide): target, state, the address with Open, Start / Stop / Restart, the live log and
//               the run configuration (view and edit, one field per configuration field; the server's refusal inline).
//   RunConfigSummary  a configuration as label/value rows (the panel, an agent's proposal in the Inbox).
// Nothing is guessed: the app never reads package.json or probes ports; the configuration is the owner's, or an agent's
// proposal the owner accepted.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api.ts';
import { attempt, loadInbox, toast, useStore } from '../store.ts';
import { closeRunPanel, loadLog, loadRun, openRunPanel, putStatus, setRunTarget, useRun } from '../runStore.ts';
import {
  LOG_STICK_PX, RUN_STATE_LABEL, argvText, formOf, formProblems, headerRun, isActive, runsPreview, targetLabel, toInput, type RunForm,
} from '../runModel.ts';
import type { ProductRunStatus, RunConfig, RunConfigProposal, RunTarget } from '../types.ts';
import { Banner, Button, Checkbox, EmptyState, Field, Icon, IconButton, Menu, MenuItem, Select, Status, confirmAction, cx, type StatusKind } from '../ui/index.ts';
import { useSidePane } from '../ui/useSidePane.ts';
import { CommitHash } from './CommitHash.tsx';
import { timeLabel } from '../lib.ts';

const STATE_KIND: Record<ProductRunStatus['state'], StatusKind> = {
  idle: 'neutral', setting_up: 'progress', starting: 'progress', running: 'approved', stopped: 'neutral', failed: 'error',
};

const openUrl = (url: string) => window.open(url, '_blank', 'noopener,noreferrer');

async function start(pid: string, target: RunTarget, forceSetup = false) {
  const r = await attempt(() => api.runStart(pid, target, { forceSetup }));
  if (r) putStatus(r.run);
}
async function stop(pid: string, target: RunTarget) {
  const r = await attempt(() => api.runStop(pid, target));
  if (r) putStatus(r.run);
}
async function restart(pid: string, target: RunTarget, forceSetup = false) {
  const r = await attempt(() => api.runRestart(pid, target, { forceSetup }));
  if (r) putStatus(r.run);
}
/** Removes the target's checkout (the recovery when it is broken); the next Start makes it again and runs setup. */
async function removeCheckout(pid: string, target: RunTarget) {
  if (!(await confirmAction({ title: 'Remove this checkout?', confirmLabel: 'Remove', danger: true,
    body: 'Its folder and installed dependencies are deleted. The next Start makes it again from the repository and runs setup.' }))) return;
  const r = await attempt(() => api.runRemoveCheckout(pid, target));
  if (r) { toast(r.removed ? 'Checkout removed' : 'No checkout to remove', 'info'); await loadRun(pid); }
}

/** The header's control (one per project page). Loads the project's run view; the SSE events keep it current. */
export function RunControl() {
  const pid = useStore(s => s.activeProjectId);
  const view = useRun(s => (s.projectId === pid ? s.view : null));
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (pid) void loadRun(pid); }, [pid]);
  if (!pid || !view) return null;
  const run = headerRun(view.targets);
  const target = run?.target ?? 'main';
  const ticket = run?.kind === 'ticket';
  if (!view.config || !run || !(isActive(run.state) || run.state === 'failed')) {
    // Idle: Run starts Main; with no configuration it opens the panel's empty state (Set up).
    const go = async () => {
      if (!view.config) { openRunPanel('main'); return; }
      setBusy(true); await start(pid, 'main'); setBusy(false);
    };
    return (
      <span className="run-ctl">
        <Button size="sm" loading={busy} onClick={() => void go()} aria-label="Run"
          data-tip={view.config ? 'Run the product from main (the run configuration)' : 'Set up how the product runs'}>
          <Icon name="play" size={12} /><span className="run-ctl-label">Run</span>{view.proposals.length > 0 && !view.config ? <span className="run-ctl-dot" aria-label="an agent proposed a run configuration" /> : null}
        </Button>
        {view.config && <IconButton size="sm" icon="terminal" label="Run panel" onClick={() => openRunPanel('main')} />}
      </span>
    );
  }
  if (run.state === 'failed') {
    return (
      <span className="run-ctl">
        <Button size="sm" className="run-ctl-failed" onClick={() => openRunPanel(target)} aria-label={ticket ? 'Ticket run failed' : 'Run failed'}
          data-tip={run.error ?? 'The run failed; open the panel for the log'}>
          <Icon name="failed" size={12} /><span className="run-ctl-label">{ticket ? 'Ticket run failed' : 'Failed'}</span>
        </Button>
      </span>
    );
  }
  const url = run.url ?? view.config.url;
  const state = run.state === 'running' ? 'Running' : `${RUN_STATE_LABEL[run.state]}…`;
  const label = ticket ? `Ticket ${state.toLowerCase()}` : state;
  return (
    <span className="run-ctl" role="status">
      <Button size="sm" onClick={() => openRunPanel(target)} aria-label={label} data-tip={`${targetLabel(target)} · open the Run panel`}>
        <span className={cx('run-ctl-live', run.state !== 'running' && 'is-starting')} aria-hidden="true" /><span className="run-ctl-label">{label}</span>
      </Button>
      {run.state === 'running' && url && <Button size="sm" onClick={() => openUrl(url)} aria-label="Open" data-tip={url}><span className="run-ctl-label">Open</span><Icon name="external" size={12} /></Button>}
      <IconButton size="sm" icon="stop" label={`Stop (${targetLabel(target)})`} onClick={() => void stop(pid, target)} />
    </span>
  );
}

/** The Run panel, while open (App renders it on project pages). */
export function RunSheet() {
  const pid = useStore(s => s.activeProjectId);
  const open = useRun(s => s.panel.open && s.projectId === pid);
  const ref = useRef<HTMLElement>(null);
  useSidePane({ open, pane: ref, onClose: closeRunPanel, onReturnFocus: closeRunPanel, full: false, onToggleFull: () => {} });
  if (!open || !pid) return null;
  return (
    <>
      <div className="sv-scrim run-scrim" onClick={closeRunPanel} aria-hidden="true" />
      <aside className="sv-panel run-sheet" aria-label="Run" ref={ref}>
        <header className="sv-panel-head">
          <div className="sv-panel-title"><span className="pane-title">Run</span></div>
          <IconButton icon="close" size="sm" label="Close the Run panel (Esc)" onClick={closeRunPanel} />
        </header>
        <div className="sv-panel-body run-body"><RunPanel pid={pid} /></div>
      </aside>
    </>
  );
}

function RunPanel({ pid }: { pid: string }) {
  const view = useRun(s => s.view);
  const target = useRun(s => s.panel.target);
  const tickets = useStore(s => s.work?.tickets ?? null);
  const [editing, setEditing] = useState(false);
  if (!view) return <p className="hint run-pad">Loading…</p>;
  const title = (id: string) => tickets?.find(t => t.id === id)?.title;
  if (!view.config && !editing) return <NoConfig proposals={view.proposals} onSetUp={() => setEditing(true)} />;
  if (editing) return <RunConfigForm pid={pid} config={view.config} onDone={() => setEditing(false)} />;
  const status = view.targets.find(t => t.target === target);
  // Targets: Main, every target with a run, and the one asked for (a ticket's "Run this ticket").
  const targets = [...new Set<RunTarget>(['main', ...view.targets.map(t => t.target), target])];
  return (
    <div className="run-panel">
      <div className="run-pad run-top">
        <div className="run-line">
          <Select size="sm" label="Run target" value={target} onChange={v => setRunTarget(v)}
            options={targets.map(t => ({ value: t, label: targetLabel(t, title), text: targetLabel(t, title) }))} />
          <Status kind={STATE_KIND[status?.state ?? 'idle']} dot>{RUN_STATE_LABEL[status?.state ?? 'idle']}</Status>
          {status?.commitSha && <CommitHash sha={status.commitSha} />}
        </div>
        <RunActions pid={pid} target={target} status={status} url={status?.url ?? view.config!.url} />
        {status?.state === 'failed' && status.error && <Banner tone="danger">{status.error}</Banner>}
        {status && (status.startedAt || status.endedAt) && (
          <p className="hint run-facts">
            {status.startedAt && <>Started {timeLabel(status.startedAt)}</>}
            {status.pid !== null && <> · pid <span className="num">{status.pid}</span></>}
            {status.setupRan && <> · setup ran</>}
            {status.endedAt && <> · ended {timeLabel(status.endedAt)}{status.exitCode !== null ? ` (exit ${status.exitCode})` : status.signal ? ` (${status.signal})` : ''}</>}
          </p>
        )}
        {target !== 'main' && <p className="hint">This runs code a worker wrote, on your computer: look at the change before running it.</p>}
      </div>
      <RunLog target={target} />
      <section className="run-pad run-config" aria-label="Run configuration">
        <div className="run-line">
          <h3 className="subhead">Run configuration</h3>
          <span className="spacer" />
          <Button size="sm" onClick={() => setEditing(true)}>Edit</Button>
        </div>
        <RunConfigSummary config={view.config!} />
      </section>
    </div>
  );
}

function RunActions({ pid, target, status, url }: { pid: string; target: RunTarget; status?: ProductRunStatus; url: string | null }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [setup, setSetup] = useState(false);
  const act = (name: string, fn: () => Promise<void>) => async () => { setBusy(name); await fn(); setBusy(null); };
  const active = isActive(status?.state);
  return (
    <div className="run-line run-actions">
      {!active && <Button size="sm" variant="primary" loading={busy === 'start'} onClick={() => void act('start', () => start(pid, target, setup))()}>
        <Icon name="play" size={12} /> Start</Button>}
      {active && <Button size="sm" loading={busy === 'stop'} onClick={() => void act('stop', () => stop(pid, target))()}><Icon name="stop" size={12} /> Stop</Button>}
      {active && <Button size="sm" loading={busy === 'restart'} onClick={() => void act('restart', () => restart(pid, target, setup))()}><Icon name="retry" size={12} /> Restart</Button>}
      <Checkbox label="Run setup first" checked={setup} onChange={e => setSetup(e.target.checked)}
        description={undefined} title="Run the setup command even when the commit and setup have not changed" />
      <span className="spacer" />
      {url && (
        <span className="run-url">
          <code data-tip={url}>{url}</code>
          <Button size="sm" disabled={status?.state !== 'running'} onClick={() => openUrl(url)}
            data-tip={status?.state === 'running' ? 'Open in a new tab' : 'Available while the product runs'}>Open <Icon name="external" size={12} /></Button>
        </span>
      )}
      <Menu label="Run actions" placement="bottom-end" trigger={({ triggerProps }) => <IconButton {...triggerProps} icon="more" size="sm" label="Run actions" />}>
        {() => {
          // Why it is unavailable, if it is; a disabled item is not shown in the danger colour.
          const why = active ? 'Stop the run first' : !status?.hasCheckout ? 'There is no checkout yet' : undefined;
          return <MenuItem danger={!why} disabled={!!why} description={why} onSelect={() => void removeCheckout(pid, target)}>Remove this checkout…</MenuItem>;
        }}
      </Menu>
    </div>
  );
}

/**
 * The live log: monospace; stdout in ink, stderr in ink-2 after a small "stderr" tag (Node writes warnings there; it is
 * not an error by itself), the app's own lines in ink-3, and only the app's lines that report the failure (`failure`) in
 * red. Follows new lines unless the owner scrolled up.
 */
function RunLog({ target }: { target: RunTarget }) {
  const lines = useRun(s => s.logs[target]);
  const box = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  useEffect(() => { void loadLog(target); stick.current = true; }, [target]);
  useLayoutEffect(() => {
    const el = box.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [lines]);
  const onScroll = () => {
    const el = box.current;
    if (el) stick.current = el.scrollHeight - el.scrollTop - el.clientHeight <= LOG_STICK_PX;
  };
  return (
    <div className="run-log" ref={box} onScroll={onScroll} role="log" aria-label="Run log" aria-live="off" tabIndex={0}>
      {!lines?.length ? <p className="run-log-empty">No output yet.</p>
        : lines.map(l => (
          <div key={l.seq} className={cx('run-log-line', `is-${l.stream}`, l.failure && 'is-failure')}>
            {l.stream === 'stderr' && <span className="run-log-tag">stderr</span>}{l.text || ' '}
          </div>
        ))}
    </div>
  );
}

/** A run configuration as label/value rows (explicit fields; env values are shown as the owner set them). */
export function RunConfigSummary({ config }: { config: RunConfig }) {
  const env = Object.entries(config.env);
  return (
    <dl className="run-dl">
      <dt>Command</dt><dd><code>{argvText(config.command)}</code></dd>
      <dt>Folder</dt><dd>{config.cwd ? <code>{config.cwd}</code> : 'the repository root'}</dd>
      <dt>Address</dt><dd>{config.url ? <code>{config.url}</code> : 'none'}</dd>
      <dt>Setup</dt><dd>{config.setup ? <><code>{argvText(config.setup)}</code> <span className="hint">(up to {config.setupTimeoutSec} s)</span></> : 'none'}</dd>
      <dt>Health check</dt><dd>{config.healthUrl ? <><code>{config.healthUrl}</code> <span className="hint">(up to {config.healthTimeoutSec} s)</span></> : 'none: running once started'}</dd>
      <dt>Environment</dt><dd>{env.length ? env.map(([k, v]) => <div key={k}><code>{k}={v}</code></div>) : 'none'}</dd>
    </dl>
  );
}

/** No configuration yet: what it is, Set up, and an agent's open proposal with the two answers. */
function NoConfig({ proposals, onSetUp }: { proposals: RunConfigProposal[]; onSetUp: () => void }) {
  return (
    <div className="run-pad run-empty">
      <EmptyState icon="play" title="How should the product run?"
        action={<Button variant={proposals.length ? 'secondary' : 'primary'} size="sm" onClick={onSetUp}>Set up…</Button>}>
        Give the command that starts it, the folder it runs in, its environment and the address to open. Assembly Line runs it
        from its own copy of the repository (Main, or a ticket's change) — nothing is guessed from the code.
      </EmptyState>
      {proposals.map(p => <ProposalCard key={p.id} p={p} />)}
    </div>
  );
}

const proposer = (p: RunConfigProposal) => (p.proposedBy === 'cto' ? 'The CTO' : 'An agent in the Engineering chat');

/** An agent's proposal: who, why, the configuration, and "Use this run configuration" / "Don't use it". */
export function ProposalCard({ p }: { p: RunConfigProposal }) {
  const [busy, setBusy] = useState<number | null>(null);
  const answer = async (option: 0 | 1) => {
    setBusy(option);
    const r = await attempt(async () => {
      if (p.decisionId) return api.answerDecision(p.decisionId, option);
      if (p.questionId) return api.answerQuestion(p.questionId, { option });
      throw new Error('This proposal has no decision to answer.');
    });
    setBusy(null);
    if (r) { toast(option === 0 ? 'Run configuration set' : 'Proposal declined', 'info'); void loadInbox().catch(() => {}); }
  };
  return (
    <section className="run-proposal" aria-label="Proposed run configuration">
      <p><strong>{proposer(p)} proposed a run configuration</strong> <span className="hint">· {timeLabel(p.createdAt)}</span></p>
      {p.reason && <p className="hint">{p.reason}</p>}
      <RunConfigSummary config={p.config} />
      <div className="run-line">
        <span className="spacer" />
        <Button size="sm" loading={busy === 1} disabled={busy !== null} onClick={() => void answer(1)}>Don't use it</Button>
        <Button size="sm" variant="primary" loading={busy === 0} disabled={busy !== null} onClick={() => void answer(0)}>Use this run configuration</Button>
      </div>
    </section>
  );
}

/**
 * "Runs: npm run dev in web" — what a command field and the folder make, live and read-only (runModel.runsPreview); the
 * setup command's says "Runs first:".
 */
function RunsPreview({ command, cwd, label = 'Runs' }: { command: string; cwd: string; label?: string }) {
  const p = runsPreview(command, cwd);
  if (!p) return null;
  return (
    <output className="run-preview" aria-label={`What ${label === 'Runs' ? 'runs' : 'runs first'}`}>
      {label}: <code>{p.command}</code> in {p.folder ? <code>{p.folder}</code> : 'the repository root'}
    </output>
  );
}

/** The configuration form: one field per configuration field; the server's validation message is shown above Save. */
function RunConfigForm({ pid, config, onDone }: { pid: string; config: RunConfig | null; onDone: () => void }) {
  const [f, setF] = useState<RunForm>(() => formOf(config));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tried, setTried] = useState(false);
  const problems = useMemo(() => formProblems(f), [f]);
  const set = (patch: Partial<RunForm>) => { setF(v => ({ ...v, ...patch })); setError(null); };
  const save = async () => {
    setTried(true);
    if (Object.keys(problems).length) return;
    setBusy(true);
    try {
      await api.setRunConfig(pid, toInput(f));
      toast('Run configuration saved', 'info');
      await loadRun(pid);
      onDone();
    } catch (e) { setError((e as Error).message); }
    setBusy(false);
  };
  const clear = async () => {
    if (!(await confirmAction({ title: 'Clear the run configuration?', confirmLabel: 'Clear', danger: true,
      body: 'Run stays unavailable until you set it up again. Runs in progress keep running until stopped.' }))) return;
    const r = await attempt(() => api.clearRunConfig(pid));
    if (r) { await loadRun(pid); onDone(); }
  };
  const err = (k: keyof RunForm) => (tried ? problems[k] : undefined);
  return (
    <form className="run-pad run-form" onSubmit={e => { e.preventDefault(); void save(); }}>
      <h3 className="subhead">{config ? 'Edit the run configuration' : 'Set up the run configuration'}</h3>
      <Field label="Command" error={err('command')} hint="One argument per line, the program first (looked up on PATH). No shell runs: no quotes, pipes or $VARIABLES.">
        <textarea className="control mono" rows={3} value={f.command} onChange={e => set({ command: e.target.value })} placeholder={'npm\nrun\ndev'} spellCheck={false} />
      </Field>
      <RunsPreview command={f.command} cwd={f.cwd} />
      <Field label="Folder" hint="Inside the repository, e.g. web; empty = the repository root.">
        <input className="control mono" value={f.cwd} onChange={e => set({ cwd: e.target.value })} spellCheck={false} />
      </Field>
      <Field label="Address to open" hint="http or https; shown with Open, never probed.">
        <input className="control mono" value={f.url} onChange={e => set({ url: e.target.value })} placeholder="http://localhost:5173" spellCheck={false} />
      </Field>
      <div className="field">
        <span className="field-label">Environment</span>
        {f.env.map((r, i) => (
          <div className="run-env-row" key={i}>
            <input className="control mono" aria-label={`Variable ${i + 1} name`} value={r.name} placeholder="NAME" spellCheck={false}
              onChange={e => set({ env: f.env.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)) })} />
            <input className="control mono" aria-label={`Variable ${i + 1} value`} value={r.value} placeholder="value" spellCheck={false}
              onChange={e => set({ env: f.env.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)) })} />
            <IconButton size="sm" icon="close" label={`Remove variable ${i + 1}`} onClick={() => set({ env: f.env.filter((_, j) => j !== i) })} />
          </div>
        ))}
        <div><Button size="sm" onClick={() => set({ env: [...f.env, { name: '', value: '' }] })}><Icon name="plus" size={12} /> Add variable</Button></div>
        {err('env') ? <span className="field-error" role="alert">{err('env')}</span>
          : <span className="field-hint">Only these, plus PATH, HOME, USER, SHELL, TMPDIR, LANG and TZ — never Assembly Line's own keys.</span>}
      </div>
      <Field label="Setup command (optional)" hint="One argument per line; runs before start when the commit or the setup changed (e.g. npm, install).">
        <textarea className="control mono" rows={2} value={f.setup} onChange={e => set({ setup: e.target.value })} spellCheck={false} />
      </Field>
      <RunsPreview command={f.setup} cwd={f.cwd} label="Runs first" />
      <Field label="Setup time limit (seconds)" error={err('setupTimeoutSec')}>
        <input className="control num" inputMode="numeric" value={f.setupTimeoutSec} onChange={e => set({ setupTimeoutSec: e.target.value })} />
      </Field>
      <Field label="Health check address (optional)" hint="On this computer only (localhost). The run counts as running once it answers 2xx.">
        <input className="control mono" value={f.healthUrl} onChange={e => set({ healthUrl: e.target.value })} placeholder="http://127.0.0.1:5173/health" spellCheck={false} />
      </Field>
      <Field label="Health check time limit (seconds)" error={err('healthTimeoutSec')}>
        <input className="control num" inputMode="numeric" value={f.healthTimeoutSec} onChange={e => set({ healthTimeoutSec: e.target.value })} />
      </Field>
      {error && <Banner tone="danger">Not saved: {error}</Banner>}
      <div className="run-line">
        {config && <Button size="sm" variant="danger" onClick={() => void clear()}>Clear…</Button>}
        <span className="spacer" />
        <Button size="sm" onClick={onDone}>Cancel</Button>
        <Button size="sm" variant="primary" type="submit" loading={busy}>Save</Button>
      </div>
    </form>
  );
}
